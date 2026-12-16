#!/bin/bash
# Promote a tested candidate and move the image tags that the retention policy keeps (owner 2026-12-10).
#
#   source scripts/cloud-env.sh
#   bash scripts/promote.sh <service> <candidate-tag>      e.g. bash scripts/promote.sh cortex-ui d40custom
#   bash scripts/promote.sh <service> --tag-only            tag what serves now as `live` (first-time setup)
#
# 1. Records the revision serving now (it becomes the rollback).
# 2. Sends 100% traffic to the candidate tag, then removes the tag.
# 3. Tags the new serving image `live` and the previous one `rollback` in Artifact Registry (tags move; one each).
# Rollback: gcloud run services update-traffic <service> --to-revisions=<previous>=100 (printed below).
set -euo pipefail
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?}" "${REGISTRY:?}"
SVC="${1:?service}"; TAG="${2:?candidate tag or --tag-only}"
# shellcheck source=lib/cloud-run-traffic.sh
. "$(dirname "$0")/lib/cloud-run-traffic.sh"
serving() { serving_revision "$SVC"; }   # refuses split traffic: `live`/`rollback` must name one revision
digest() { gcloud run revisions describe "$1" --region "$REGION" --project "$PROJECT_ID" --format='value(status.imageDigest)' | sed 's/.*@//'; }
tag_image() { gcloud artifacts docker tags add "${REGISTRY}/${SVC}@$1" "${REGISTRY}/${SVC}:$2" --quiet >/dev/null; echo "[PROMOTE] ${SVC}:$2 → ${1:0:19}"; }

PREV=$(serving) || { echo "[PROMOTE] refusing: $SVC traffic is split or empty; set 100% on one revision first" >&2; exit 1; }
if [ "$TAG" != "--tag-only" ]; then
    gcloud run services update-traffic "$SVC" --region "$REGION" --project "$PROJECT_ID" --to-tags="$TAG=100" --quiet >/dev/null
    gcloud run services update-traffic "$SVC" --region "$REGION" --project "$PROJECT_ID" --remove-tags="$TAG" --quiet >/dev/null
fi
NOW=$(serving) || { echo "[PROMOTE] refusing: $SVC traffic is split after the change" >&2; exit 1; }
echo "[PROMOTE] $SVC serving $NOW (was $PREV)"
tag_image "$(digest "$NOW")" live
if [ "$PREV" != "$NOW" ]; then
    tag_image "$(digest "$PREV")" rollback
    echo "[PROMOTE] rollback: gcloud run services update-traffic $SVC --region $REGION --to-revisions=$PREV=100"
fi
