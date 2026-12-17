#!/bin/bash
# Artifact Registry retention for cortex-images (owner 2026-12-10; cost handover step 5).
# Policy (scripts/config/image-retention-policy.json): KEEP images tagged live / rollback / latest (live = what each
# service serves, rollback = the one previous version, latest = a tag the jobs' images may carry), KEEP the 3 most recent versions
# of each image (covers a candidate under test), DELETE everything else older than 7 days. Keep rules win over delete.
# With scale to zero a deleted serving image would break the next cold start, so `live` must always be tagged:
# scripts/promote.sh moves live/rollback on every promotion.
#
#   source scripts/cloud-env.sh
#   bash scripts/apply-image-retention.sh            dry run: Artifact Registry only reports what it would delete
#   bash scripts/apply-image-retention.sh --apply    enforce
set -euo pipefail
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?}"
REPO=cortex-images
POLICY="$(dirname "$0")/config/image-retention-policy.json"
MODE=--dry-run; [ "${1:-}" = "--apply" ] && MODE=--no-dry-run
SERVICES_FILE="${RETENTION_SERVICES_FILE:-$(dirname "$0")/config/cloud-run-services.conf}"
SERVICES=$(grep -v '^[[:space:]]*#' "$SERVICES_FILE" | grep -v '^[[:space:]]*$') || { echo "no services in $SERVICES_FILE" >&2; exit 1; }

# RC-2: the policy keeps only images tagged `live`; refuse to enforce unless every service's SERVING digest carries it.
# Dry run prints the same check. Fix a failure with: bash scripts/promote.sh <service> --tag-only
# shellcheck source=lib/cloud-run-traffic.sh
. "$(dirname "$0")/lib/cloud-run-traffic.sh"
JOBS_FILE="${RETENTION_JOBS_FILE:-$(dirname "$0")/config/cloud-run-jobs.conf}"
JOBS=$(grep -v '^[[:space:]]*#' "$JOBS_FILE" | grep -v '^[[:space:]]*$') || { echo "no jobs in $JOBS_FILE (a missing list would skip the job-image check)" >&2; exit 1; }
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }
# Kept tags come from the retention policy itself (one list, two readers).
KEEP_TAGS=$(jq -r '.[] | select(.action.type == "Keep") | .condition.tagPrefixes[]?' "$POLICY") && [ -n "$KEEP_TAGS" ] || { echo "no kept tags in $POLICY" >&2; exit 1; }
# Prints the tag when it starts with a kept prefix (the policy's tagPrefixes are PREFIXES), else fails.
kept_by_prefix() { local k; for k in $KEEP_TAGS; do case "$1" in "$k"*) echo "$1"; return 0;; esac; done; return 1; }
check_live_tags() {
    local bad=0 svc revs rev serving live
    for svc in $SERVICES; do
        # every revision with traffic > 0 must be the live digest (shared helper, --format=json)
        revs=$(serving_revisions "$svc") || revs=""
        live=$(gcloud artifacts docker images describe "${REGISTRY:?}/${svc}:live" --format='value(image_summary.digest)' 2>/dev/null | sed 's/.*@//') || live=""
        if [ -z "$revs" ]; then echo "[IMAGE-RETENTION] check FAILED: ${svc} has no revision with traffic"; bad=1; continue; fi
        for rev in $revs; do
            serving=$(gcloud run revisions describe "$rev" --region "$REGION" --project "$PROJECT_ID" --format='value(status.imageDigest)' | sed 's/.*@//') || serving=""
            if [ -n "$serving" ] && [ "$serving" = "$live" ]; then
                echo "[IMAGE-RETENTION] check ok: ${svc} ${rev} serving ${serving:0:19} carries the live tag"
            else
                echo "[IMAGE-RETENTION] check FAILED: ${svc} ${rev} serving '${serving:-unknown}' but live tag is '${live:-missing}'"; bad=1
            fi
        done
    done
    # L1: a job's image must stay kept. Pinned by digest -> that digest must carry live/rollback/latest. Referenced by a
    # TAG -> that tag must itself be one the policy keeps (live/rollback/latest). A tag is never compared with a digest.
    local job img jimage jdigest kept t base tags_err tags_json
    while read -r job img _rest; do
        [ -z "$job" ] && continue
        jimage=$(gcloud run jobs describe "$job" --region "$REGION" --project "$PROJECT_ID" --format=json \
            | jq -r '.spec.template.spec.template.spec.containers[0].image // empty') || jimage=""
        kept=""; jdigest=""
        # Registry path of the reference without tag or digest (also handles name:tag@sha256:...).
        base="${jimage%%@*}"; case "${base##*/}" in *:*) base="${base%:*}";; esac
        # The image must be this registry's image for this job. A digest: one of ITS tags must match a kept prefix. A tag
        # (no tag means :latest): the tag itself must match a kept prefix. Cloud Run's job API shows no resolved digest
        # field (docs, 2026-12-16), so a tag reference is trusted only because the tag is kept and is pulled at start.
        if [ "$base" = "${REGISTRY}/${img}" ]; then
            case "$jimage" in
                *@sha256:*) jdigest="sha256:${jimage##*@sha256:}"
                    tags_err=$(mktemp)
                    if ! tags_json=$(gcloud artifacts docker tags list "${REGISTRY}/${img}" --format=json 2>"$tags_err"); then
                        echo "[IMAGE-RETENTION] check FAILED: job ${job}: 'tags list' failed: $(head -c 300 "$tags_err")"; rm -f "$tags_err"; bad=1; continue
                    fi
                    rm -f "$tags_err"
                    for t in $(printf '%s' "$tags_json" | jq -r --arg d "$jdigest" '.[] | select((.version // "") | endswith($d)) | .tag | split("/") | last'); do
                        kept=$(kept_by_prefix "$t") && break
                    done ;;
                *) t="latest"; case "${jimage##*/}" in *:*) t="${jimage##*:}";; esac
                    kept=$(kept_by_prefix "$t") || kept="" ;;
            esac
        fi
        if [ -n "$kept" ]; then echo "[IMAGE-RETENTION] check ok: job ${job} image ${jimage:-?} kept by tag ${kept}"
        else echo "[IMAGE-RETENTION] check FAILED: job ${job} image '${jimage:-unknown}' is not this registry's image kept by a retention tag (promote the service it follows with scripts/promote.sh, which redeploys it, or redeploy it pinned: GATEWAY_IMAGE / FINOPS_IMAGE; jobs: scripts/config/cloud-run-jobs.conf)"; bad=1; fi
    done <<< "$JOBS"
    return $bad
}
if ! check_live_tags; then
    if [ "$MODE" = --no-dry-run ]; then echo "[IMAGE-RETENTION] refusing --apply: run scripts/promote.sh <service> --tag-only for each failed service" >&2; exit 1; fi
    echo "[IMAGE-RETENTION] WARNING: --apply would be refused until the live tags match"
fi
gcloud artifacts repositories set-cleanup-policies "$REPO" --location "$REGION" --project "$PROJECT_ID" \
    --policy "$POLICY" $MODE --quiet >/dev/null
echo "[IMAGE-RETENTION] cleanup policy set on $REPO ($([ "$MODE" = --dry-run ] && echo 'DRY RUN: nothing deleted' || echo ENFORCED))"
gcloud artifacts repositories describe "$REPO" --location "$REGION" --project "$PROJECT_ID" 2>&1 \
    | grep -E "Repository Size|cleanupPolicyDryRun" | sed 's/^/[IMAGE-RETENTION] /'
echo "[IMAGE-RETENTION] Dry-run results appear in Cloud Audit Logs within about a day (what WOULD be deleted); review, then --apply."
