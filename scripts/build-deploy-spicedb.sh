#!/bin/bash
# Deploy cortex-spicedb (authorization engine) to Cloud Run. Design: documents/security/spicedb-migration-design-2026-12-16.md section 3; owner D-87.
# Usage: source scripts/cloud-env.sh && bash scripts/build-deploy-spicedb.sh [--check | --migrate-job]
#   (no flag)       copy the image if needed, run `spicedb migrate head` (job spicedb-migrate), THEN deploy the service. SpiceDB reports NOT_SERVING
#                   until the datastore is at head, so a deploy before the migration never becomes ready: the order here is fixed.
#   --check         run every guard and compare with the live service; changes nothing (reads only).
#   --migrate-job   copy the image if needed, then only create/update and EXECUTE the job spicedb-migrate.
#   CANDIDATE_TAG=<tag>  deploy with no traffic, tag URL only (scripts/deploy-candidate.sh).
# Needs SPICEDB_DB_LOCKDOWN_DONE=1 for anything that migrates (the required manual SQL step, scripts/spicedb/lockdown.sql, printed by provision.sh).
#
# Runtime identity: cortex-spicedb@ (Cloud SQL client + its two secrets). The service and spicedb-migrate share it.
# No build step: the image is the official authzed/spicedb copied into the project registry and pinned by DIGEST (config SPICEDB_DIGEST), never
# a moving tag, like cortex-permify. To upgrade, change the pin in scripts/config/spicedb.conf deliberately and test.
# Run scripts/spicedb/provision.sh --apply first (service account, secrets, database); run it again after the first deploy (invoker bindings).
# The image ref is always ${REGISTRY}/${SPICEDB_IMAGE_NAME}@${SPICEDB_DIGEST} (no override), and exactly that ref is verified and deployed.
# Job row: scripts/config/cloud-run-jobs.conf (spicedb-migrate, own pinned image, not redeployed by promote.sh: the digest comes from SPICEDB_DIGEST, no override).
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/spicedb/lib.sh"

MODE="deploy"
case "${1:-}" in
    "") MODE="deploy" ;;
    --check) MODE="check" ;;
    --migrate-job) MODE="migrate" ;;
    *) die "usage: build-deploy-spicedb.sh [--check | --migrate-job]" ;;
esac

# Plain env vars (full authoritative set; --set-env-vars replaces the live set) and secrets (the only place a credential may be).
NEW_ENV_VARS="SPICEDB_DATASTORE_ENGINE=postgres,SPICEDB_TELEMETRY_ENDPOINT="
NEW_SECRETS="SPICEDB_DATASTORE_CONN_URI=${SPICEDB_URI_SECRET}:latest,SPICEDB_GRPC_PRESHARED_KEY=${SPICEDB_PSK_SECRET}:latest"
ARGS="serve,--telemetry-endpoint=,--datastore-conn-pool-read-max-open=${SPICEDB_POOL_READ_MAX},--datastore-conn-pool-write-max-open=${SPICEDB_POOL_WRITE_MAX},--datastore-conn-pool-read-min-open=${SPICEDB_POOL_READ_MIN_OPEN},--datastore-conn-pool-write-min-open=${SPICEDB_POOL_WRITE_MIN_OPEN}"

# --- Guard 0: the image is the pinned digest in our registry, never a tag ----------------------------------------------------------
[ "$SPICEDB_IMAGE" = "${REGISTRY}/${SPICEDB_IMAGE_NAME}@${SPICEDB_DIGEST}" ] || die "ABORTING: the image must be exactly ${REGISTRY}/${SPICEDB_IMAGE_NAME}@${SPICEDB_DIGEST}."
case "$SPICEDB_IMAGE" in *:latest*) die "ABORTING: a :latest image reference is forbidden." ;; esac
echo "✓ Image pinned by digest: ${SPICEDB_IMAGE}"

# --- Guard 1: Cloud SQL connection budget (shared registry, every scenario, live max instances; S2-32) ----------------------------------
if [ "$MODE" = migrate ]; then CSQ_DEPLOYING="$SPICEDB_MIGRATE_JOB"; else CSQ_DEPLOYING="$SPICEDB_SERVICE"; fi
# A full deploy migrates first (checked as the migrate scenario); a CANDIDATE_TAG deploy of an existing service does not migrate (below).
if [ "$MODE" = deploy ] && [ -z "${CANDIDATE_TAG:-}" ]; then CSQ_MIGRATE="$SPICEDB_MIGRATE_JOB"; fi
check_cloud_sql_budget
refuse_candidate_on_create "$SPICEDB_SERVICE"   # before the copy and the migration: a candidate of a service that does not exist cannot be deployed
SPICEDB_MAX_INSTANCES="$(cloud_sql_client_max "$SPICEDB_SERVICE")"   # from the registry, assigned before anything runs

# --- Guard 2: no credentials in plain env vars (S2-34 lesson) ------------------------------------------------------------------------
if echo "$NEW_ENV_VARS" | grep -qiE "postgres(ql)?://[^,]*:[^,@]+@|PASSWORD=|PRESHARED_KEY=|CONN_URI="; then
    die "ABORTING: a plain env var contains a credential. Database URIs and the preshared key go in --set-secrets."
fi
echo "✓ No credentials in plain env vars."

# --- shared step: the image in our registry, verified, for BOTH the job and the service ---------------------------------------------------
ensure_image() {   # copy when absent (not in --check), then verify EXACTLY the ref that --image will receive
    # `Image not found.` names nothing: it counts as absent only after the repository itself was described (gcloud-notfound.conf)
    gc_exists gcloud artifacts repositories describe "${REGISTRY##*/}" --location "$REGION" --project "$PROJECT_ID" || die "ABORTING: the Artifact Registry repository ${REGISTRY##*/} does not exist."
    local GC_CONTEXT=repo-verified
    if gc_try gcloud artifacts docker images describe "$SPICEDB_IMAGE" --project "$PROJECT_ID" --format='value(image_summary.digest)'; then
        [ "$GC_OUT" = "$SPICEDB_DIGEST" ] || die "ABORTING: ${SPICEDB_IMAGE} resolves to ${GC_OUT}, not the pinned ${SPICEDB_DIGEST}."
        echo "✓ Image is in the registry with the pinned digest."; return 0
    fi
    if [ "$MODE" = "check" ]; then echo "  Image is not in the registry yet: the deploy copies ${SPICEDB_UPSTREAM_IMAGE}@${SPICEDB_DIGEST} first."; return 0; fi
    echo "=== copy ${SPICEDB_UPSTREAM_IMAGE}@${SPICEDB_DIGEST} -> ${REGISTRY}/${SPICEDB_IMAGE_NAME}:${SPICEDB_VERSION} ==="
    docker buildx imagetools create --tag "${REGISTRY}/${SPICEDB_IMAGE_NAME}:${SPICEDB_VERSION}" "${SPICEDB_UPSTREAM_IMAGE}@${SPICEDB_DIGEST}"
    gc_try gcloud artifacts docker images describe "$SPICEDB_IMAGE" --project "$PROJECT_ID" --format='value(image_summary.digest)' \
        || die "ABORTING: after the copy, ${SPICEDB_IMAGE} is not in the registry."
    [ "$GC_OUT" = "$SPICEDB_DIGEST" ] || die "ABORTING: the copied image has digest ${GC_OUT}, not the pinned ${SPICEDB_DIGEST}."
    echo "✓ Image copied; digest verified."
}

# --- shared step: migrate head (the budget scenario for this job was checked above) --------------------------------------------------------
run_migrate_job() {
    if gc_exists gcloud run jobs describe "$SPICEDB_MIGRATE_JOB" --region "$REGION" --project "$PROJECT_ID"; then VERB=update; else VERB=create; fi
    echo "=== ${SPICEDB_MIGRATE_JOB}: ${VERB} and execute ${SPICEDB_IMAGE} ==="
    gcloud run jobs "$VERB" "$SPICEDB_MIGRATE_JOB" --image "$SPICEDB_IMAGE" --service-account "$SPICEDB_SA" \
        --region "$REGION" --project "$PROJECT_ID" --args "migrate,head" --max-retries "$SPICEDB_MIGRATE_MAX_RETRIES" --task-timeout "${SPICEDB_TIMEOUT_S}s" \
        --set-cloudsql-instances "$SQL_CONN" --set-env-vars "SPICEDB_DATASTORE_ENGINE=postgres" \
        --set-secrets "SPICEDB_DATASTORE_CONN_URI=${SPICEDB_URI_SECRET}:latest"
    gcloud run jobs execute "$SPICEDB_MIGRATE_JOB" --region "$REGION" --project "$PROJECT_ID" --wait
    echo "✓ ${SPICEDB_MIGRATE_JOB} ran ${SPICEDB_IMAGE} as ${SPICEDB_SA}: the datastore is at head."
}

if [ "$MODE" != "check" ] && [ "${SPICEDB_DB_LOCKDOWN_DONE:-}" != "1" ]; then
    die "ABORTING: the required manual database step is not confirmed. This is a MANUAL CONTROL (the scripts cannot open a postgres session non-interactively to verify it): run scripts/spicedb/lockdown.sql as postgres (provision.sh prints it), run its checks, then export SPICEDB_DB_LOCKDOWN_DONE=1."
fi
# The confirmation alone proves nothing: the automated check connects as the spicedb user to every other database and fails if it can read or create anything.
[ "$MODE" = "check" ] || spicedb_check_lockdown

if [ "$MODE" = "migrate" ]; then
    ensure_image
    run_migrate_job
    exit 0
fi

# --- Guard 3: env-var / secret drift against the live service (only NOT_FOUND counts as "no live service"; any other error aborts) ---
need_python
if gc_try gcloud run services describe "$SPICEDB_SERVICE" --region "$REGION" --project "$PROJECT_ID" --format=json; then LIVE_JSON="$GC_OUT"; SERVICE_EXISTS=true; else LIVE_JSON='{}'; SERVICE_EXISTS=false; fi
DRIFT=$(echo "$LIVE_JSON" | "$SPICEDB_PY" -c '
import json, sys
live = json.loads(sys.stdin.read() or "{}")
c = (live.get("spec", {}).get("template", {}).get("spec", {}).get("containers", [{}]) or [{}])[0]
env = c.get("env", []) or []
live_plain = {e["name"] for e in env if "value" in e}
live_secret = {e["name"] for e in env if "valueFrom" in e}
new_plain = {kv.split("=", 1)[0] for kv in sys.argv[1].split(",") if kv}
new_secret = {kv.split("=", 1)[0] for kv in sys.argv[2].split(",") if kv}
for n in sorted(live_plain - new_plain): print(f"plain env var {n} is live but not in this script")
for n in sorted(live_secret - new_secret): print(f"secret {n} is live but not in this script")
for n in sorted(live_plain & new_secret): print(f"{n} is a PLAIN env var live; this script deploys it as a secret (good, but confirm the secret exists)")
' "$NEW_ENV_VARS" "$NEW_SECRETS")
if [ -n "$DRIFT" ]; then
    echo "⚠️  Differences from the live service:"; echo "$DRIFT" | sed 's/^/     - /'
    if echo "$DRIFT" | grep -q "is live but not in this script" && [ "${ALLOW_ENV_VAR_DROP:-false}" != "true" ]; then
        die "ABORTING: this deploy would drop live settings. Add them above, or set ALLOW_ENV_VAR_DROP=true if intended."
    fi
else
    echo "✓ No env-var or secret drift."
fi
LIVE_ARGS=$(echo "$LIVE_JSON" | "$SPICEDB_PY" -c 'import json,sys; d=json.loads(sys.stdin.read() or "{}"); print(",".join(((d.get("spec",{}).get("template",{}).get("spec",{}).get("containers",[{}]) or [{}])[0].get("args") or [])))')
echo "  args live:   ${LIVE_ARGS:-<none>}"
echo "  args deploy: ${ARGS}"
echo "  startup probe: ${SPICEDB_STARTUP_PROBE}"

ensure_image
if [ "$MODE" = "check" ]; then
    echo "✓ --check: all guards passed; nothing deployed."
    exit 0
fi

# Migrate BEFORE the first deploy: until the datastore is at head SpiceDB is NOT_SERVING and the revision never becomes ready.
# A candidate (CANDIDATE_TAG) of an EXISTING service must not migrate the shared datastore: that is an explicit, separate step.
if [ -n "${CANDIDATE_TAG:-}" ] && [ "$SERVICE_EXISTS" = true ]; then
    echo "⚠️  CANDIDATE_TAG set and ${SPICEDB_SERVICE} exists: the shared datastore is NOT migrated. If this version needs a migration, run it explicitly first:"
    echo "      bash scripts/build-deploy-spicedb.sh --migrate-job"
else
    run_migrate_job
fi

# Candidate deploy: CANDIDATE_TAG=<tag> → no traffic, tag URL only (shared with the other services).
CANDIDATE_SERVICE="$SPICEDB_SERVICE"
COMMIT_STAMP_SKIP=1   # upstream image: not this repo's code (S2-114), no commit label
source "${REPO:?run: source scripts/cloud-env.sh}/scripts/deploy-candidate.sh"

echo "=== ${SPICEDB_SERVICE}: deploy ${SPICEDB_IMAGE} ==="
# shellcheck disable=SC2086  # CANDIDATE_FLAGS is intentionally word-split
gcloud run deploy "$SPICEDB_SERVICE" ${CANDIDATE_FLAGS} \
    --image "$SPICEDB_IMAGE" \
    --region "$REGION" \
    --project "$PROJECT_ID" \
    --no-allow-unauthenticated \
    --use-http2 \
    --ingress "$SPICEDB_INGRESS" \
    --service-account "$SPICEDB_SA" \
    --port "$SPICEDB_PORT" \
    --cpu "$SPICEDB_CPU" \
    --memory "$SPICEDB_MEMORY" \
    --concurrency "$SPICEDB_CONCURRENCY" \
    --timeout "$SPICEDB_TIMEOUT_S" \
    --min-instances "$SPICEDB_MIN_INSTANCES" \
    --max-instances "$SPICEDB_MAX_INSTANCES" \
    --add-cloudsql-instances "$SQL_CONN" \
    --startup-probe "$SPICEDB_STARTUP_PROBE" \
    --args "$ARGS" \
    --set-env-vars "$NEW_ENV_VARS" \
    --set-secrets "$NEW_SECRETS"

echo "✓ ${SPICEDB_SERVICE} deployed: $(gcloud run services describe "$SPICEDB_SERVICE" --region "$REGION" --project "$PROJECT_ID" --format='value(status.latestReadyRevisionName)')"
echo "  Next: bash scripts/spicedb/provision.sh --apply (the invoker bindings need the service), then the P1 exit tests."
