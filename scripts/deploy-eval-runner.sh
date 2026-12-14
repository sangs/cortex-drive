#!/bin/bash
# Deploy the paid-evaluation runner: Cloud Run JOB cortex-eval-runner (design documents/architecture/eval-runner-job-design-2026-12-14.md
# §Revision 2 item 1, review 2 B2-B4). OWNER runs this; the agent identity cannot (no run.jobs.update, no actAs on cortex-eval@).
# DRY RUN unless --apply: prints the exact gcloud commands.
#
#   source scripts/cloud-env.sh
#   bash scripts/deploy-eval-runner.sh <registry>/cortex-eval-runner@sha256:<64 hex> <preset> [--apply]
#
# Build the image first (owner, cortex-build@; see scripts/build-flags.sh):
#   gcloud builds submit --config ... with  docker build -f cortex-gateway/Dockerfile.eval  (context: project root)
# and take the digest it prints. The job is pinned by DIGEST, never a tag; EXPECTED_DIGEST is set to the same digest and
# the entrypoint refuses to run if the live execution's image differs.
#
# Fixed at deploy time (nothing can be overridden by the agent: run.jobs.runWithOverrides is not granted and is denied):
#   --tasks 1 --parallelism 1 --max-retries 0, task timeout, service account cortex-eval@, no command/args (the image's
#   entrypoint refuses any argument), env EVAL_PRESET, secrets only as secret references of the keys the preset names.
# One preset per deploy: to run another preset, redeploy (owner) with that preset.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/eval-runner-env.sh"

POS=(); for a in "$@"; do [ "${a}" = "--apply" ] || POS+=("${a}"); done
IMAGE="${POS[0]:-}"; PRESET="${POS[1]:-${EVAL_PRESET:-}}"
[ -n "${IMAGE}" ] && [ -n "${PRESET}" ] || { echo "usage: deploy-eval-runner.sh <registry>/${EVAL_IMAGE_NAME}@sha256:<digest> <preset> [--apply]" >&2; exit 64; }
[[ "${IMAGE}" =~ ^${REGISTRY}/${EVAL_IMAGE_NAME}@(sha256:[0-9a-f]{64})$ ]] || { echo "image must be ${REGISTRY}/${EVAL_IMAGE_NAME}@sha256:<64 hex> (a digest, never a tag)" >&2; exit 64; }
DIGEST="${BASH_REMATCH[1]}"

# The preset must exist in the baked config; the secrets to mount are the ones that preset names (least privilege).
SECRET_REFS="$(node -e '
const p = require(process.argv[1]).presets[process.argv[2]];
if (!p) { console.error("unknown preset: " + process.argv[2]); process.exit(1); }
console.log(Object.values(p.secrets).map(v => `${v}=${v}:latest`).join(","));' "${EVAL_PRESETS_JSON}" "${PRESET}")"
echo "preset ${PRESET}: mounts ${SECRET_REFS}"
for ref in ${SECRET_REFS//,/ }; do
    secret="${ref%%=*}"
    gcloud secrets describe "${secret}" --project "${PROJECT_ID}" >/dev/null 2>&1 \
        || { echo "secret ${secret} does not exist: create it first (metadata check only; no value read)" >&2; [ "${APPLY}" = 1 ] && exit 1; }
done

echo "=== ${EVAL_JOB}: deploy (pinned ${DIGEST:0:19}...)"
run gcloud run jobs deploy "${EVAL_JOB}" \
    --image "${IMAGE}" \
    --region "${REGION}" --project "${PROJECT_ID}" \
    --service-account "${EVAL_SA}" \
    --tasks 1 --parallelism 1 --max-retries 0 \
    --task-timeout "${TASK_TIMEOUT}" --memory "${EVAL_MEMORY}" \
    --set-env-vars "EVAL_PRESET=${PRESET},EXPECTED_DIGEST=${DIGEST},EVAL_PROJECT_ID=${PROJECT_ID},EVAL_REGION=${REGION}" \
    --set-secrets "${SECRET_REFS}" \
    --clear-cloudsql-instances --clear-vpc-connector

echo "=== ${EVAL_JOB}: cortex-eval@ may read ITS OWN executions (digest check at job start); nothing else"
for role in ${EVAL_JOB_ROLES}; do
    run gcloud run jobs add-iam-policy-binding "${EVAL_JOB}" --region "${REGION}" --project "${PROJECT_ID}" \
        --member "serviceAccount:${EVAL_SA}" --role "${role}"
done
echo "No execution is started and no one is granted run.jobs.run here: scripts/approve-eval-run.sh grants it per run."
echo "Idle cost: USD 0 (a job with no execution has no running instance)."
