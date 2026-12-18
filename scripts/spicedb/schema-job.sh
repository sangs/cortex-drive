#!/bin/bash
# The SpiceDB schema job (owner decision 2026-12-18: a Cloud Run job; no person holds the preshared key). Design: documents/security/spicedb-migration-design-2026-12-16.md
# section 8 P2 addendum. scripts/spicedb/write_schema.sh (zed) cannot reach SpiceDB on Cloud Run: Cloud Run IAM and SpiceDB both read Authorization, so this job
# sends the ID token in X-Serverless-Authorization through the gateway's own SpiceDB client (cortex-gateway/scripts/spicedb_schema.js).
# Usage: source scripts/cloud-env.sh && bash scripts/spicedb/schema-job.sh --deploy | --image-only | --run [--apply]
#   --deploy      validate the schema (zed validate truth table; a skipped validation is a failure), then create/update job spicedb-schema from the Git file:
#                 its text, git commit and sha256 are set on the job. Refuses a schema file that differs from HEAD. Needs provision.sh --apply first (the identity).
#   --image-only  only the image of an existing job (scripts/promote.sh runs this after each cortex-gateway promotion; no job yet = a note, exit 0).
#   --run         execute the job as a DRY RUN: reads the live schema, prints the diff against Git, writes NOTHING.
#   --run --apply the same, then WriteSchema. Rollback = check out the previous Git version of the schema, --deploy, --run --apply.
# One log line per run: [SPICEDB-SCHEMA] mode=dry_run|apply changed=yes|no commit=<sha> schema_sha256=<x>. A failed run exits non-zero: the existing "job failed" alert covers it.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
source "${REPO:?run: source scripts/cloud-env.sh}/scripts/lib/image-digest.sh"   # deploy by digest, never :latest (D-88)
source "${REPO}/scripts/lib/git-commit.sh"
source "${REPO}/scripts/lib/audited_override.sh"
PROJ=(--project "$PROJECT_ID")
SCHEMA_SA="$(sa_email "$SPICEDB_SCHEMA_SA_ID")"

MODE=""; APPLY=0
for a in "$@"; do case "$a" in
    --deploy) MODE=deploy ;; --image-only) MODE=image-only ;; --run) MODE=run ;; --apply) APPLY=1 ;;
    *) die "usage: schema-job.sh --deploy | --image-only | --run [--apply]" ;; esac; done
[ -n "$MODE" ] || die "usage: schema-job.sh --deploy | --image-only | --run [--apply]"
[ "$APPLY" = 0 ] || [ "$MODE" = run ] || die "--apply goes with --run only"

job_image() {   # the gateway image by digest: GATEWAY_IMAGE pins one, else what the serving gateway revision runs
    assert_digest_ref "${GATEWAY_IMAGE:-$(service_image_digest "$SPICEDB_SCHEMA_GATEWAY_SERVICE")}"
}

if [ "$MODE" = image-only ]; then
    if ! gc_exists gcloud run jobs describe "$SPICEDB_SCHEMA_JOB" --region "$REGION" "${PROJ[@]}"; then
        echo "NOTE: job ${SPICEDB_SCHEMA_JOB} is not deployed yet: nothing to update (first: bash scripts/spicedb/schema-job.sh --deploy)"; exit 0
    fi
    IMAGE="$(job_image)"
    echo "=== ${SPICEDB_SCHEMA_JOB}: image -> ${IMAGE} ==="
    gcloud run jobs update "$SPICEDB_SCHEMA_JOB" --image "$IMAGE" --region "$REGION" "${PROJ[@]}"
    exit 0
fi

if [ "$MODE" = run ]; then
    gc_exists gcloud run jobs describe "$SPICEDB_SCHEMA_JOB" --region "$REGION" "${PROJ[@]}" || die "job ${SPICEDB_SCHEMA_JOB} does not exist: run --deploy first"
    # The stored job must carry NO apply variable at all: apply is decided per execution only, so a stored value can never make a "dry run" write.
    need_python
    gcloud run jobs describe "$SPICEDB_SCHEMA_JOB" --region "$REGION" "${PROJ[@]}" --format json > "${TMPDIR:-/tmp}/schema-job-describe.$$" || die "cannot describe job ${SPICEDB_SCHEMA_JOB}"
    STORED="$("$SPICEDB_PY" -c '
import json, sys
def names(o):
    if isinstance(o, dict):
        for k, v in o.items():
            if k == "env" and isinstance(v, list):
                for e in v:
                    if isinstance(e, dict) and "name" in e: yield e["name"]
            else: yield from names(v)
    elif isinstance(o, list):
        for v in o: yield from names(v)
print(sys.argv[2] in set(names(json.load(open(sys.argv[1])))))' "${TMPDIR:-/tmp}/schema-job-describe.$$" "$SPICEDB_SCHEMA_ENV_APPLY")"; rm -f "${TMPDIR:-/tmp}/schema-job-describe.$$"
    [ "$STORED" = False ] || die "ABORTING: job ${SPICEDB_SCHEMA_JOB} has ${SPICEDB_SCHEMA_ENV_APPLY} in its stored env (or the env could not be read). Redeploy it (--deploy replaces the whole env set)."
    ARGS=(--region "$REGION" "${PROJ[@]}" --wait --format 'value(metadata.name)')
    # the apply value is ALWAYS passed as a per-execution override (dry run = 0, apply = 1), never stored on the job
    ARGS+=(--update-env-vars "${SPICEDB_SCHEMA_ENV_APPLY}=$([ "$APPLY" = 1 ] && echo "$SPICEDB_SCHEMA_APPLY_VALUE" || echo "$SPICEDB_SCHEMA_DRY_VALUE")")
    echo "=== ${SPICEDB_SCHEMA_JOB}: $([ "$APPLY" = 1 ] && echo APPLY || echo 'dry run (writes nothing)') ==="
    rc=0; EXEC="$(gcloud run jobs execute "$SPICEDB_SCHEMA_JOB" "${ARGS[@]}")" || rc=$?
    echo "execution ${EXEC:-<none>}"
    if [ -n "$EXEC" ]; then   # the whole log (a diff and one line), also for a failed run
        gcloud logging read "resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"${SPICEDB_SCHEMA_JOB}\" AND labels.\"run.googleapis.com/execution_name\"=\"${EXEC}\"" \
            "${PROJ[@]}" --limit 200 --order asc --format 'value(textPayload)' | grep -v '^$' || true
    fi
    [ "$rc" = 0 ] || die "${SPICEDB_SCHEMA_JOB} FAILED (exit ${rc}); nothing is assumed written: read the log above"
    exit 0
fi

# --- deploy ---------------------------------------------------------------------------------------------------------------------------------
need_python
FILE="${REPO}/${SPICEDB_SCHEMA_FILE}"
[ -r "$FILE" ] || die "ABORTING: ${FILE} is not readable"
# The version written must be traceable: the file must be exactly what HEAD has (a dirty or untracked schema has no commit to log).
DIRTY="$(git -C "$REPO" status --porcelain -- "$SPICEDB_SCHEMA_FILE")" || die "ABORTING: git status failed"
[ -z "$DIRTY" ] || die "ABORTING: ${SPICEDB_SCHEMA_FILE} differs from HEAD (commit it first, so the log can name the commit): ${DIRTY}"
COMMIT="$(git -C "$REPO" rev-parse --verify HEAD)" || die "ABORTING: cannot read HEAD"
is_commit_sha "$COMMIT" || die "ABORTING: HEAD '${COMMIT}' is not a 40-hex SHA-1"
# What is written must be what was reviewed and merged: HEAD must be on the integration branch deploys come from (D-113), unless audited-overridden.
REL="origin/${SPICEDB_SCHEMA_RELEASE_BRANCH}"
if ! git -C "$REPO" merge-base --is-ancestor HEAD "$REL" 2>/dev/null; then
    audited_override "$SPICEDB_SCHEMA_BRANCH_OVERRIDE" scripts/spicedb/schema-job.sh "HEAD ${COMMIT:0:12} is not reachable from ${REL} (or ${REL} is missing; fetch it)" \
        || die "ABORTING: HEAD ${COMMIT:0:12} is not reachable from ${REL} (git fetch, merge first), or set ${SPICEDB_SCHEMA_BRANCH_OVERRIDE}=true ${SPICEDB_SCHEMA_BRANCH_OVERRIDE}_REASON=\"<15+ characters>\" (audited)."
fi
MAXB="$("$SPICEDB_PY" -c 'import json,sys; print(json.load(open(sys.argv[1]))["max_schema_bytes"])' "${REPO}/${SPICEDB_SCHEMA_CONTRACT}")"
[ "$(wc -c < "$FILE" | tr -d ' ')" -le "$MAXB" ] || die "ABORTING: ${SPICEDB_SCHEMA_FILE} is larger than ${MAXB} bytes (the schema travels in a Cloud Run env var)"
SHA256="$("$SPICEDB_PY" -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$FILE")"
B64="$("$SPICEDB_PY" -c 'import base64,sys; print(base64.b64encode(open(sys.argv[1],"rb").read()).decode())' "$FILE")"
# the truth table must pass before anything is deployed; validate_schema.sh SKIPS (exit 0) without zed or Docker, which is not a pass here
VAL="$(bash "$(dirname "${BASH_SOURCE[0]}")/validate_schema.sh" 2>&1)" || { printf '%s\n' "$VAL" >&2; die "ABORTING: the schema truth table failed"; }
case "$VAL" in *SKIP*) die "ABORTING: the schema validation was skipped (no zed or Docker here); run it where one is available";; esac
echo "✓ truth table passed for ${SPICEDB_SCHEMA_FILE} (commit ${COMMIT:0:12}, sha256 ${SHA256})"

gc_list_nonempty gcloud iam service-accounts list --filter "email=${SCHEMA_SA}" --format "value(email)" "${PROJ[@]}" \
    || die "ABORTING: service account ${SCHEMA_SA} does not exist: run scripts/spicedb/provision.sh --apply (it creates it, grants invoker and the preshared key, nothing else)"
gc_try gcloud run services describe "$SPICEDB_SERVICE" --region "$REGION" "${PROJ[@]}" --format 'value(status.url)' \
    || die "ABORTING: service ${SPICEDB_SERVICE} does not exist: run scripts/build-deploy-spicedb.sh first"
URL="$GC_OUT"; [ -n "$URL" ] || die "ABORTING: service ${SPICEDB_SERVICE} has no URL"
ENDPOINT="${URL#https://}:${SPICEDB_SCHEMA_ENDPOINT_PORT}"
IMAGE="$(job_image)"

echo "=== ${SPICEDB_SCHEMA_JOB}: deploy ${IMAGE} as ${SCHEMA_SA} ==="
# Full authoritative env set (--set-env-vars replaces the live set); no credential in it: the preshared key is a secret reference.
gcloud run jobs deploy "$SPICEDB_SCHEMA_JOB" --image "$IMAGE" --region "$REGION" "${PROJ[@]}" \
    --service-account "$SCHEMA_SA" \
    --command "$SPICEDB_SCHEMA_COMMAND" --args "$SPICEDB_SCHEMA_ENTRY" \
    --set-env-vars "NODE_ENV=production,AUTHZ_ENGINE_URL=${ENDPOINT},${SPICEDB_SCHEMA_ENV_B64}=${B64},${SPICEDB_SCHEMA_ENV_SHA256}=${SHA256},${SPICEDB_SCHEMA_ENV_COMMIT}=${COMMIT}" \
    --set-secrets "SPICEDB_PRESHARED_KEY=${SPICEDB_PSK_SECRET}:latest" \
    --max-retries "$SPICEDB_SCHEMA_MAX_RETRIES" --task-timeout "${SPICEDB_SCHEMA_TASK_TIMEOUT_S}s"
echo "✓ ${SPICEDB_SCHEMA_JOB} deployed. Next: bash scripts/spicedb/schema-job.sh --run   (dry run, prints the diff); then --run --apply."
