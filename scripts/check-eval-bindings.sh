#!/bin/bash
# Read-only nightly check: no cortexEvalJobRunner binding may remain on any Cloud Run job or on the project
# (approve-eval-run.sh removes its binding in a trap; this catches a crash or a killed terminal; an expired conditional
# binding that is still listed also counts as leftover). Exit 1 = leftover found, 2 = could not check. Never changes anything.
#   source scripts/cloud-env.sh && bash scripts/check-eval-bindings.sh
set -euo pipefail
EVAL_QUIET=1
source "$(dirname "${BASH_SOURCE[0]}")/eval-runner-env.sh"
LEFT=0
FILTER="bindings.role=${EVAL_ROLE}"
show() { gcloud "$@" --flatten=bindings --filter="${FILTER}" --format='value(bindings.members,bindings.condition.title,bindings.condition.expression)'; }

JOBS="$(gcloud run jobs list --region "${REGION}" --project "${PROJECT_ID}" --format='value(metadata.name)')" || { echo "cannot list jobs" >&2; exit 2; }
for job in ${JOBS}; do
    OUT="$(show run jobs get-iam-policy "${job}" --region "${REGION}" --project "${PROJECT_ID}")" || { echo "cannot read policy of job ${job}" >&2; exit 2; }
    if [ -n "${OUT}" ]; then echo "LEFTOVER on job ${job}: ${OUT}"; LEFT=1; fi
done
OUT="$(show projects get-iam-policy "${PROJECT_ID}")" || { echo "cannot read project policy" >&2; exit 2; }
if [ -n "${OUT}" ]; then echo "LEFTOVER on project ${PROJECT_ID}: ${OUT}"; LEFT=1; fi
if [ "${LEFT}" = 0 ]; then echo "OK: no ${EVAL_ROLE_ID} binding on any job or on the project."; fi
exit "${LEFT}"
