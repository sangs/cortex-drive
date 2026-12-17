#!/bin/bash
# Reader of scripts/config/cloud-run-jobs.conf (D-90). CLOUD_RUN_JOBS_FILE overrides the path (tests).
#   jobs_following <service>   one row per job that reuses that service's image:
#                              <job> <image> <service> <script> <pin var> [args]
CLOUD_RUN_JOBS_FILE="${CLOUD_RUN_JOBS_FILE:-${RETENTION_JOBS_FILE:-$(dirname "${BASH_SOURCE[0]}")/../config/cloud-run-jobs.conf}}"
jobs_following() {
    [ -r "${CLOUD_RUN_JOBS_FILE}" ] || { echo "[JOBS] cannot read ${CLOUD_RUN_JOBS_FILE}" >&2; return 1; }
    grep -v '^[[:space:]]*#' "${CLOUD_RUN_JOBS_FILE}" | awk -v s="$1" 'NF && $3 == s'
}

# gcloud_not_found <stderr-file> <resource-name>
# True only when gcloud's error is the API NOT_FOUND ("NOT_FOUND" or "Cannot find ...") for THAT resource. Any other error
# (PERMISSION_DENIED, a network failure, a number such as 404 inside a project id) is not "does not exist".
gcloud_not_found() { grep -E 'NOT_FOUND|Cannot find' "$1" 2>/dev/null | grep -qF -- "$2"; }

# require_candidate_when_followed <service>   (D-90, review 2026-12-16)
# A direct deploy that takes traffic at once would leave the jobs that follow the service on the old image and the `live`
# tag stale. So a service with following jobs is deployed as a candidate (CANDIDATE_TAG=<tag>: no traffic) and promoted
# with scripts/promote.sh, which moves live/rollback and redeploys the jobs in one place. Refuses (non-zero) otherwise.
# Allowed, with the follow-up steps printed: the service does not exist yet (gcloud rejects --no-traffic for a new service;
# only a NOT_FOUND answer counts, any other describe error fails), or ALLOW_DIRECT_DEPLOY=true (explicit, logged override).
require_candidate_when_followed() {
    local svc="${1:?service}" rows err
    rows="$(jobs_following "${svc}")" || return 1
    if [ -z "${rows}" ] || [ -n "${CANDIDATE_TAG:-}" ]; then return 0; fi
    local jobs; jobs="$(printf '%s\n' "${rows}" | awk '{print $1}' | paste -sd, -)"
    if [ "${ALLOW_DIRECT_DEPLOY:-false}" = "true" ]; then
        echo "WARNING: ALLOW_DIRECT_DEPLOY=true: deploying ${svc} straight to traffic although jobs follow it (${jobs})." >&2
        echo "  Afterwards run: bash scripts/promote.sh ${svc} --tag-only   (moves the live tag), then redeploy the jobs listed in scripts/config/cloud-run-jobs.conf at the serving digest." >&2
        return 0
    fi
    err="$(mktemp)"
    if gcloud run services describe "${svc}" --region "${REGION:?}" --project "${PROJECT_ID:?}" --format='value(metadata.name)' >/dev/null 2>"${err}" </dev/null; then
        rm -f "${err}"
    elif gcloud_not_found "${err}" "${svc}"; then
        rm -f "${err}"
        echo "NOTE: ${svc} does not exist yet: first deploy goes straight to traffic. Afterwards run: bash scripts/promote.sh ${svc} --tag-only, then deploy the following jobs (${jobs}) through scripts/config/cloud-run-jobs.conf." >&2
        return 0
    else
        echo "ERROR: cannot tell whether ${svc} exists: $(head -c 300 "${err}")" >&2; rm -f "${err}"; return 1
    fi
    echo "ERROR: ${svc} has jobs that follow it (${jobs}); a direct deploy would leave them on the old image." >&2
    echo "  Deploy a candidate:  CANDIDATE_TAG=<tag> bash scripts/<deploy script>   then   bash scripts/promote.sh ${svc} <tag>   (emergency: ALLOW_DIRECT_DEPLOY=true)" >&2
    return 1
}
