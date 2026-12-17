#!/bin/bash
# Reader of scripts/config/cloud-run-jobs.conf (D-90). CLOUD_RUN_JOBS_FILE overrides the path (tests).
#   jobs_following <service>   one row per job that reuses that service's image:
#                              <job> <image> <service> <script> <pin var> [args]
CLOUD_RUN_JOBS_FILE="${CLOUD_RUN_JOBS_FILE:-${RETENTION_JOBS_FILE:-$(dirname "${BASH_SOURCE[0]}")/../config/cloud-run-jobs.conf}}"
jobs_following() {
    [ -r "${CLOUD_RUN_JOBS_FILE}" ] || { echo "[JOBS] cannot read ${CLOUD_RUN_JOBS_FILE}" >&2; return 1; }
    grep -v '^[[:space:]]*#' "${CLOUD_RUN_JOBS_FILE}" | awk -v s="$1" 'NF && $3 == s'
}

# require_candidate_when_followed <service>   (D-90, review 2026-12-16)
# A direct deploy that takes traffic at once would leave the jobs that follow the service on the old image and the `live`
# tag stale. So a service with following jobs is deployed as a candidate (CANDIDATE_TAG=<tag>: no traffic) and promoted
# with scripts/promote.sh, which moves live/rollback and redeploys the jobs in one place. Refuses (non-zero) otherwise.
require_candidate_when_followed() {
    local svc="${1:?service}" rows
    rows="$(jobs_following "${svc}")" || return 1
    if [ -n "${rows}" ] && [ -z "${CANDIDATE_TAG:-}" ]; then
        echo "ERROR: ${svc} has jobs that follow it ($(printf '%s\n' "${rows}" | awk '{print $1}' | paste -sd, -)); a direct deploy would leave them on the old image." >&2
        echo "  Deploy a candidate:  CANDIDATE_TAG=<tag> bash scripts/<deploy script>   then   bash scripts/promote.sh ${svc} <tag>" >&2
        return 1
    fi
}
