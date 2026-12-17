#!/bin/bash
# Reader of scripts/config/cloud-run-jobs.conf (D-90). CLOUD_RUN_JOBS_FILE overrides the path (tests).
#   jobs_following <service>   one row per job that reuses that service's image:
#                              <job> <image> <service> <script> <pin var> [args]
CLOUD_RUN_JOBS_FILE="${CLOUD_RUN_JOBS_FILE:-${RETENTION_JOBS_FILE:-$(dirname "${BASH_SOURCE[0]}")/../config/cloud-run-jobs.conf}}"
jobs_following() {
    [ -r "${CLOUD_RUN_JOBS_FILE}" ] || { echo "[JOBS] cannot read ${CLOUD_RUN_JOBS_FILE}" >&2; return 1; }
    grep -v '^[[:space:]]*#' "${CLOUD_RUN_JOBS_FILE}" | awk -v s="$1" 'NF && $3 == s'
}
