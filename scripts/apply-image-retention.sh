#!/bin/bash
# Artifact Registry retention for cortex-images (owner 2026-12-10; cost handover step 5).
# Policy (scripts/config/image-retention-policy.json): KEEP images tagged live / rollback / latest (live = what each
# service serves, rollback = the one previous version, latest = what the jobs run), KEEP the 3 most recent versions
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
SERVICES="${RETENTION_SERVICES:-cortex-gateway cortex-mcp cortex-bento cortex-ui}"   # Cloud Run service = image name

# RC-2: the policy keeps only images tagged `live`; refuse to enforce unless every service's SERVING digest carries it.
# Dry run prints the same check. Fix a failure with: bash scripts/promote.sh <service> --tag-only
check_live_tags() {
    local bad=0 svc rev serving live
    for svc in $SERVICES; do
        rev=$(gcloud run services describe "$svc" --region "$REGION" --project "$PROJECT_ID" --format='value(status.traffic[0].revisionName)') || rev=""
        serving=""; [ -n "$rev" ] && serving=$(gcloud run revisions describe "$rev" --region "$REGION" --project "$PROJECT_ID" --format='value(status.imageDigest)' | sed 's/.*@//') || true
        live=$(gcloud artifacts docker images describe "${REGISTRY:?}/${svc}:live" --format='value(image_summary.digest)' 2>/dev/null | sed 's/.*@//') || live=""
        if [ -n "$serving" ] && [ "$serving" = "$live" ]; then
            echo "[IMAGE-RETENTION] check ok: ${svc} serving ${serving:0:19} carries the live tag"
        else
            echo "[IMAGE-RETENTION] check FAILED: ${svc} serving '${serving:-unknown}' but live tag is '${live:-missing}'"; bad=1
        fi
    done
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
