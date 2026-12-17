#!/bin/bash
# Deploy cortex-spicedb (authorization engine) to Cloud Run. Design: documents/security/spicedb-migration-design-2026-12-16.md section 3; owner D-87.
# Usage: source scripts/cloud-env.sh && bash scripts/build-deploy-spicedb.sh [--check | --migrate-job]
#   --check         run every guard and compare with the live service; changes nothing (reads only).
#   --migrate-job   create/update the Cloud Run job spicedb-migrate (`spicedb migrate head`) and EXECUTE it, only when the budget guard passes.
#   CANDIDATE_TAG=<tag>  deploy with no traffic, tag URL only (scripts/deploy-candidate.sh).
#
# Runtime identity: cortex-spicedb@ (Cloud SQL client + its two secrets). The service and spicedb-migrate share it.
# No build step: the image is the official authzed/spicedb copied into the project registry and pinned by DIGEST (config SPICEDB_DIGEST), never
# a moving tag, like cortex-permify. To upgrade, change the pin in scripts/config/spicedb.conf deliberately and test.
# Run scripts/spicedb/provision.sh --apply first (service account, secrets, database); run it again after the first deploy (invoker bindings).
# TODO(after rebasing onto deploy-by-digest, D-88): add the row `spicedb-migrate - scripts/build-deploy-spicedb.sh` to scripts/config/cloud-run-jobs.conf.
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
ARGS="serve,--telemetry-endpoint=,--datastore-conn-pool-read-max-open=${SPICEDB_POOL_READ_MAX},--datastore-conn-pool-write-max-open=${SPICEDB_POOL_WRITE_MAX}"

# --- Guard 0: the image is a pinned digest, never a tag ----------------------------------------------------------------------------
case "$SPICEDB_IMAGE" in
    *@sha256:*) ;;
    *) die "ABORTING: the image must be pinned by digest (got ${SPICEDB_IMAGE})." ;;
esac
case "$SPICEDB_IMAGE" in *:latest*) die "ABORTING: a :latest image reference is forbidden." ;; esac
echo "✓ Image pinned by digest: ${SPICEDB_IMAGE}"

# --- Guard 1: connection budget (S2-32) ---------------------------------------------------------------------------------------------
live_max() {   # <service> -> max instances from the live service; empty when unknown
    gcloud run services describe "$1" --region "$REGION" --project "$PROJECT_ID" \
        --format='value(spec.template.metadata.annotations."autoscaling.knative.dev/maxScale")' 2>/dev/null || true
}
GW_MAX="$(live_max "$GATEWAY_SERVICE")"; PF_MAX="$(live_max "$PERMIFY_SERVICE")"
[[ "$GW_MAX" =~ ^[0-9]+$ ]] || die "ABORTING: cannot read the max instances of ${GATEWAY_SERVICE} (fail closed: an unknown budget is not a passing budget)."
[[ "$PF_MAX" =~ ^[0-9]+$ ]] || die "ABORTING: cannot read the max instances of ${PERMIFY_SERVICE} (fail closed)."
[ "$GW_MAX" -le "$GATEWAY_MAX_INSTANCES_LIMIT" ] || die "ABORTING: ${GATEWAY_SERVICE} allows ${GW_MAX} instances; the dual run needs <= ${GATEWAY_MAX_INSTANCES_LIMIT}. Lower it first."
SPICEDB_CONNS=$(( (SPICEDB_POOL_READ_MAX + SPICEDB_POOL_WRITE_MAX) * SPICEDB_MAX_INSTANCES ))
TOTAL=$(( GW_MAX * GATEWAY_CONNECTIONS_PER_INSTANCE + SPICEDB_CONNS + PF_MAX * PERMIFY_CONNECTIONS_PER_INSTANCE ))
BUDGET_MSG="gateway ${GW_MAX}x${GATEWAY_CONNECTIONS_PER_INSTANCE} + SpiceDB ${SPICEDB_CONNS} + Permify ${PF_MAX}x${PERMIFY_CONNECTIONS_PER_INSTANCE} = ${TOTAL}"
[ "$TOTAL" -le "$DB_CONNECTION_BUDGET" ] || die "ABORTING: connection budget exceeded: ${BUDGET_MSG} > ${DB_CONNECTION_BUDGET} (reduce Permify to max 1, or take the db-g1-small option, D-71)."
echo "✓ Connection budget: ${BUDGET_MSG} <= ${DB_CONNECTION_BUDGET}."

# --- Guard 2: no credentials in plain env vars (S2-34 lesson) ------------------------------------------------------------------------
if echo "$NEW_ENV_VARS" | grep -qiE "postgres(ql)?://[^,]*:[^,@]+@|PASSWORD=|PRESHARED_KEY=|CONN_URI="; then
    die "ABORTING: a plain env var contains a credential. Database URIs and the preshared key go in --set-secrets."
fi
echo "✓ No credentials in plain env vars."

# --- migrate job: same image digest and identity as the service ------------------------------------------------------------------------
if [ "$MODE" = "migrate" ]; then
    MIG_TOTAL=$(( TOTAL + SPICEDB_MIGRATE_CONNECTIONS ))
    [ "$MIG_TOTAL" -le "$DB_CONNECTION_BUDGET" ] || die "ABORTING: the migrate job would exceed the budget: ${TOTAL} + ${SPICEDB_MIGRATE_CONNECTIONS} > ${DB_CONNECTION_BUDGET}."
    echo "✓ Budget with the migrate job running: ${MIG_TOTAL} <= ${DB_CONNECTION_BUDGET}."
    if gcloud run jobs describe "$SPICEDB_MIGRATE_JOB" --region "$REGION" --project "$PROJECT_ID" >/dev/null 2>&1; then VERB=update; else VERB=create; fi
    echo "=== ${SPICEDB_MIGRATE_JOB}: ${VERB} and execute ${SPICEDB_IMAGE} ==="
    gcloud run jobs "$VERB" "$SPICEDB_MIGRATE_JOB" --image "$SPICEDB_IMAGE" --service-account "$SPICEDB_SA" \
        --region "$REGION" --project "$PROJECT_ID" --args "migrate,head" --max-retries 0 --task-timeout "${SPICEDB_TIMEOUT_S}s" \
        --set-cloudsql-instances "$SQL_CONN" --set-env-vars "SPICEDB_DATASTORE_ENGINE=postgres" \
        --set-secrets "SPICEDB_DATASTORE_CONN_URI=${SPICEDB_URI_SECRET}:latest"
    gcloud run jobs execute "$SPICEDB_MIGRATE_JOB" --region "$REGION" --project "$PROJECT_ID" --wait
    echo "✓ ${SPICEDB_MIGRATE_JOB} ran ${SPICEDB_IMAGE} as ${SPICEDB_SA}."
    exit 0
fi

# --- Guard 3: env-var / secret drift against the live service -------------------------------------------------------------------------
LIVE_JSON=$(gcloud run services describe "$SPICEDB_SERVICE" --region "$REGION" --project "$PROJECT_ID" --format=json 2>/dev/null || echo '{}')
DRIFT=$(echo "$LIVE_JSON" | python3 -c '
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
LIVE_ARGS=$(echo "$LIVE_JSON" | python3 -c 'import json,sys; d=json.loads(sys.stdin.read() or "{}"); print(",".join(((d.get("spec",{}).get("template",{}).get("spec",{}).get("containers",[{}]) or [{}])[0].get("args") or [])))')
echo "  args live:   ${LIVE_ARGS:-<none>}"
echo "  args deploy: ${ARGS}"
echo "  startup probe: ${SPICEDB_STARTUP_PROBE}"

# --- image present in our registry with the pinned digest ---------------------------------------------------------------------------
IMAGE_PRESENT=false
gcloud artifacts docker images describe "$SPICEDB_IMAGE" --project "$PROJECT_ID" >/dev/null 2>&1 && IMAGE_PRESENT=true

if [ "$MODE" = "check" ]; then
    [ "$IMAGE_PRESENT" = true ] && echo "✓ Image is in the registry." || echo "  Image is not in the registry yet: the deploy copies ${SPICEDB_UPSTREAM_IMAGE}@${SPICEDB_DIGEST} first."
    echo "✓ --check: all guards passed; nothing deployed."
    exit 0
fi

if [ "$IMAGE_PRESENT" = false ]; then
    echo "=== copy ${SPICEDB_UPSTREAM_IMAGE}@${SPICEDB_DIGEST} -> ${REGISTRY}/${SPICEDB_IMAGE_NAME}:${SPICEDB_VERSION} ==="
    docker buildx imagetools create --tag "${REGISTRY}/${SPICEDB_IMAGE_NAME}:${SPICEDB_VERSION}" "${SPICEDB_UPSTREAM_IMAGE}@${SPICEDB_DIGEST}"
    GOT="$(gcloud artifacts docker images describe "${REGISTRY}/${SPICEDB_IMAGE_NAME}:${SPICEDB_VERSION}" --project "$PROJECT_ID" --format='value(image_summary.digest)')"
    [ "$GOT" = "$SPICEDB_DIGEST" ] || die "ABORTING: the copied image has digest ${GOT}, not the pinned ${SPICEDB_DIGEST}."
    echo "✓ Image copied; digest verified."
fi

# Candidate deploy: CANDIDATE_TAG=<tag> → no traffic, tag URL only (shared with the other services).
source "${REPO:?run: source scripts/cloud-env.sh}/scripts/deploy-candidate.sh"

echo "=== ${SPICEDB_SERVICE}: deploy ${SPICEDB_IMAGE} ==="
# shellcheck disable=SC2086  # CANDIDATE_FLAGS is intentionally word-split
gcloud run deploy "$SPICEDB_SERVICE" ${CANDIDATE_FLAGS} \
    --image "$SPICEDB_IMAGE" \
    --region "$REGION" \
    --project "$PROJECT_ID" \
    --no-allow-unauthenticated \
    --use-http2 \
    --ingress all \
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
echo "  Next: bash scripts/spicedb/provision.sh --apply (invoker bindings), then bash scripts/build-deploy-spicedb.sh --migrate-job."
