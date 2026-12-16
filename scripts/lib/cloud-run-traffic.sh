#!/bin/bash
# Shared by promote.sh and apply-image-retention.sh (RC-2): the revisions that serve traffic NOW, i.e. every
# status.traffic entry with percent > 0 (a split or a canary is not "traffic[0]"). Needs PROJECT_ID and REGION.
#   serving_revisions <service>     one revision name per line
serving_revisions() {
    command -v jq >/dev/null || { echo "[TRAFFIC] jq is required" >&2; return 1; }
    gcloud run services describe "$1" --region "$REGION" --project "$PROJECT_ID" --format=json \
        | jq -r '[.status.traffic[]? | select((.percent // 0) > 0 and (.revisionName // "") != "") | .revisionName] | unique | .[]'
}
# serving_revision <service>: the single serving revision; fails (non-zero, message on stderr) when traffic is split.
serving_revision() {
    local revs; revs=$(serving_revisions "$1") || return 1
    if [ "$(printf '%s\n' "$revs" | grep -c .)" -ne 1 ]; then
        echo "[TRAFFIC] $1 serves traffic from $(printf '%s\n' "$revs" | grep -c .) revisions (split or none): $(echo $revs)" >&2; return 1
    fi
    printf '%s\n' "$revs"
}
