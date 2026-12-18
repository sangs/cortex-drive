#!/bin/bash
# On-demand refresh of the saved guest-link copies (guest-grouped design 30, 36.3; owner decision D-103: no schedule, no
# recurring cost). Runs the existing cortex-maintenance Cloud Run job with an --args override that executes ONLY
# scripts/refresh_link_snapshots.js (run.jobsExecutorWithOverrides is already granted on the job by deploy-maintenance-job.sh).
#
#   source scripts/cloud-env.sh && bash scripts/refresh-link-copies.sh            dry run: counts links with a missing/old copy
#   source scripts/cloud-env.sh && bash scripts/refresh-link-copies.sh --apply    refresh them (probe first; graph paused -> skipped, exit 0)
#
# The step never wakes Neo4j: resume the graph first if copies are missing. It also backfills links created before copies
# existed (a missing row counts as stale). Prints the step's log lines ([LINK-SNAPSHOT-REFRESH], [SHARE-LINK]).
set -euo pipefail
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?}"
JOB=cortex-maintenance
FLAG=""
case "${1:-}" in
    "") ;;
    --apply) FLAG="--apply" ;;
    *) echo "usage: bash scripts/refresh-link-copies.sh [--apply]" >&2; exit 2 ;;
esac
echo "=== ${JOB}: link-copy refresh (${FLAG:-dry run}) ==="
EXEC=$(gcloud run jobs execute "${JOB}" --region "${REGION}" --project "${PROJECT_ID}" \
    --args="-c,node scripts/refresh_link_snapshots.js ${FLAG}" --wait --format='value(metadata.name)')
echo "execution ${EXEC}"
gcloud logging read "resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"${JOB}\" AND labels.\"run.googleapis.com/execution_name\"=\"${EXEC}\"" \
    --project "${PROJECT_ID}" --limit 200 --order asc --format='value(textPayload)' | grep -E '^\[(LINK-SNAPSHOT-REFRESH|SHARE-LINK)\]' || true
