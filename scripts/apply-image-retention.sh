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
gcloud artifacts repositories set-cleanup-policies "$REPO" --location "$REGION" --project "$PROJECT_ID" \
    --policy "$POLICY" $MODE --quiet >/dev/null
echo "[IMAGE-RETENTION] cleanup policy set on $REPO ($([ "$MODE" = --dry-run ] && echo 'DRY RUN: nothing deleted' || echo ENFORCED))"
gcloud artifacts repositories describe "$REPO" --location "$REGION" --project "$PROJECT_ID" 2>&1 \
    | grep -E "Repository Size|cleanupPolicyDryRun" | sed 's/^/[IMAGE-RETENTION] /'
echo "[IMAGE-RETENTION] Dry-run results appear in Cloud Audit Logs within about a day (what WOULD be deleted); review, then --apply."
