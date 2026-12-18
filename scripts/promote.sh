#!/bin/bash
# Promote a tested candidate and move the image tags that the retention policy keeps (owner 2026-12-10).
#
#   source scripts/cloud-env.sh
#   bash scripts/promote.sh <service> <candidate-tag>      e.g. bash scripts/promote.sh cortex-ui d40custom
#   bash scripts/promote.sh <service> --tag-only            tag what serves now as `live` (first-time setup)
#   bash scripts/promote.sh <service> --rollback <revision> send 100% to that revision, then steps 3-4 as for a promotion
#   add --sync-main to push `main` to the promoted commit when that is a pure fast-forward (otherwise the command is only printed)
#   add --check to any form: print the plan (including the job redeploys) and change nothing
#
# 1. Records the revision serving now (it becomes the rollback).
# 2. Sends 100% traffic to the candidate tag, then removes the tag.
# 3. Tags the new serving image `live` and the previous one `rollback` in Artifact Registry (tags move; one each).
# 4. (D-90) Redeploys every Cloud Run job that follows this service (scripts/config/cloud-run-jobs.conf) at the digest now
#    serving, pinned through the job's deploy script; any failed job redeploy makes this script exit non-zero. A
#    rollback (--rollback <revision>) redeploys them at the rollback digest. --tag-only moves no traffic and no job.
# 5. (S2-114, D-113) Prints the command that brings `main` to the newest live commit (scripts/check_main_matches_live.sh --plan);
#    nothing is pushed. `--sync-main` pushes it, only when it is a pure fast-forward; it refuses (exit 1) otherwise.
# Rollback: bash scripts/promote.sh <service> --rollback <previous revision> (printed below).
set -euo pipefail
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?}" "${REGISTRY:?}"
CHECK=0; SYNC_MAIN=0; ARGS=()
for a in "$@"; do case "$a" in --check) CHECK=1;; --sync-main) SYNC_MAIN=1;; *) ARGS+=("$a");; esac; done
SVC="${ARGS[0]:?service}"; TAG="${ARGS[1]:?candidate tag, --tag-only or --rollback <revision>}"; ROLLBACK_REV="${ARGS[2]:-}"
if [ "$TAG" = --rollback ] && [ -z "$ROLLBACK_REV" ]; then echo "[PROMOTE] --rollback needs a revision name" >&2; exit 1; fi
SCRIPTS_DIR="${PROMOTE_SCRIPTS_DIR:-$(dirname "$0")}"
# shellcheck source=lib/cloud-run-traffic.sh
. "$(dirname "$0")/lib/cloud-run-traffic.sh"
# shellcheck source=lib/cloud-run-jobs.sh
. "$(dirname "$0")/lib/cloud-run-jobs.sh"
serving() { serving_revision "$SVC"; }   # refuses split traffic: `live`/`rollback` must name one revision
digest() { gcloud run revisions describe "$1" --region "$REGION" --project "$PROJECT_ID" --format='value(status.imageDigest)' | sed 's/.*@//'; }
tag_image() { gcloud artifacts docker tags add "${REGISTRY}/${SVC}@$1" "${REGISTRY}/${SVC}:$2" --quiet >/dev/null; echo "[PROMOTE] ${SVC}:$2 → ${1:0:19}"; }

# D-90: jobs that reuse this service's image follow its promotions and rollbacks. $1 = digest (sha256:...) or "" in --check.
redeploy_jobs() {
    local dg="$1" rows job img src script pin args ref failed=()
    rows=$(jobs_following "$SVC") || { echo "[PROMOTE] cannot read the jobs list; not redeploying jobs" >&2; return 1; }
    [ -n "$rows" ] || { echo "[PROMOTE] no jobs follow $SVC"; return 0; }
    while read -r job img src script pin args; do
        [ "$args" = - ] && args=""
        ref="${REGISTRY}/${img}@${dg:-<digest of the promoted revision>}"
        if [ "$CHECK" = 1 ]; then echo "[PROMOTE] --check: would redeploy job $job: $pin=$ref bash scripts/$script $args"; continue; fi
        echo "[PROMOTE] redeploying job $job at ${dg:0:19}"
        # shellcheck disable=SC2086  # args is a word list from the conf
        # </dev/null: a job script must not drain the row list this loop reads
        if ! env "$pin=$ref" bash "${SCRIPTS_DIR}/${script}" $args </dev/null; then failed+=("$job"); fi
    done <<< "$rows"
    if [ "${#failed[@]}" -gt 0 ]; then echo "[PROMOTE] FAILED: job redeploy failed for: ${failed[*]} ($SVC itself is already promoted; fix and rerun the job script with the pin above)" >&2; return 1; fi
}

# --rollback target must be safe BEFORE any change: a revision of this service, Ready, whose image still exists.
verify_rollback_target() {
    local json belongs ready dg err
    command -v jq >/dev/null || { echo "[PROMOTE] jq is required" >&2; return 1; }
    json=$(gcloud run revisions describe "$ROLLBACK_REV" --region "$REGION" --project "$PROJECT_ID" --format=json) \
        || { echo "[PROMOTE] refusing: cannot describe revision $ROLLBACK_REV" >&2; return 1; }
    belongs=$(printf '%s' "$json" | jq -r '.metadata.labels["serving.knative.dev/service"] // ""')
    [ "$belongs" = "$SVC" ] || { echo "[PROMOTE] refusing: revision $ROLLBACK_REV belongs to '${belongs:-no service}', not $SVC" >&2; return 1; }
    ready=$(printf '%s' "$json" | jq -r '[.status.conditions[]? | select(.type == "Ready") | .status][0] // ""')
    [ "$ready" = True ] || { echo "[PROMOTE] refusing: revision $ROLLBACK_REV is not Ready (Ready=${ready:-unknown})" >&2; return 1; }
    dg=$(printf '%s' "$json" | jq -r '.status.imageDigest // ""' | sed 's/.*@//')
    [ -n "$dg" ] || { echo "[PROMOTE] refusing: revision $ROLLBACK_REV records no image digest" >&2; return 1; }
    err=$(mktemp)
    if ! gcloud artifacts docker images describe "${REGISTRY}/${SVC}@${dg}" >/dev/null 2>"$err"; then
        # `Image not found.` names nothing, so it counts only after the repository itself was described (gcloud-notfound.conf, context repo-verified)
        if gcloud artifacts repositories describe "${REGISTRY##*/}" --location "$REGION" --project "$PROJECT_ID" >/dev/null 2>&1 \
            && GC_CONTEXT=repo-verified gcloud_not_found "$err" gcloud artifacts docker images describe "${REGISTRY}/${SVC}@${dg}"; then echo "[PROMOTE] refusing: image ${REGISTRY}/${SVC}@${dg} of $ROLLBACK_REV no longer exists in Artifact Registry" >&2
        else echo "[PROMOTE] refusing: cannot check image ${REGISTRY}/${SVC}@${dg}: $(head -c 300 "$err")" >&2; fi
        rm -f "$err"; return 1
    fi
    rm -f "$err"
}
if [ "$TAG" = --rollback ]; then verify_rollback_target || exit 1; fi
# Cloud SQL budget (spec rev 4 s.3 check 4): a rollback target can be a revision with a larger max instances or pool than the registry allows; check it
# BEFORE traffic moves (also with --check). A promotion of a candidate needs no check: the candidate is a tagged revision, already counted by the guard.
if [ "$TAG" = --rollback ]; then
    die() { echo "[PROMOTE] $*" >&2; exit 1; }
    # shellcheck source=lib/cloud_sql_budget.sh
    . "$(dirname "$0")/lib/cloud_sql_budget.sh"
    reg_rc=0; cloud_sql_registered "$SVC" || reg_rc=$?
    case "$reg_rc" in   # 0 registered: check; 3 not registered: nothing to check; anything else (unreadable registry) aborts
        0) CSQ_DEPLOYING="$SVC" CSQ_ROLLBACK_REV="$ROLLBACK_REV" check_cloud_sql_budget ;;
        "$CSQ_NOT_REGISTERED") ;;
        *) die "refusing: cannot read the Cloud SQL registry (exit $reg_rc); see above" ;;
    esac
fi

PREV=$(serving) || { echo "[PROMOTE] refusing: $SVC traffic is split or empty; set 100% on one revision first" >&2; exit 1; }
if [ "$CHECK" = 1 ]; then
    case "$TAG" in
        --tag-only) echo "[PROMOTE] --check: would tag $PREV as live; no traffic change, no job redeploy";;
        --rollback) echo "[PROMOTE] --check: would send 100% to $ROLLBACK_REV (now $PREV), tag live/rollback"; redeploy_jobs "$(digest "$ROLLBACK_REV")";;
        *) echo "[PROMOTE] --check: would send 100% to tag $TAG (now $PREV), tag live/rollback"; redeploy_jobs "";;
    esac
    exit 0
fi
case "$TAG" in
    --tag-only) ;;
    --rollback) gcloud run services update-traffic "$SVC" --region "$REGION" --project "$PROJECT_ID" --to-revisions="$ROLLBACK_REV=100" --quiet >/dev/null;;
    *) gcloud run services update-traffic "$SVC" --region "$REGION" --project "$PROJECT_ID" --to-tags="$TAG=100" --quiet >/dev/null
       gcloud run services update-traffic "$SVC" --region "$REGION" --project "$PROJECT_ID" --remove-tags="$TAG" --quiet >/dev/null;;
esac
NOW=$(serving) || { echo "[PROMOTE] refusing: $SVC traffic is split after the change" >&2; exit 1; }
echo "[PROMOTE] $SVC serving $NOW (was $PREV)"
tag_image "$(digest "$NOW")" live
if [ "$PREV" != "$NOW" ]; then
    tag_image "$(digest "$PREV")" rollback
    echo "[PROMOTE] rollback: bash scripts/promote.sh $SVC --rollback $PREV"
fi
JOBS_RC=0
if [ "$TAG" != --tag-only ]; then redeploy_jobs "$(digest "$NOW")" || JOBS_RC=$?; fi
# S2-114: main must follow production. Only for services whose code is in this repo (scripts/config/main-sync-services.conf).
MAIN_SYNC_CONF="${MAIN_SYNC_SERVICES_CONF:-$(dirname "$0")/config/main-sync-services.conf}"
[ -r "$MAIN_SYNC_CONF" ] || { echo "[PROMOTE] cannot read $MAIN_SYNC_CONF; promotion of $SVC succeeded, main sync not done" >&2; exit 1; }
if [ "$TAG" = --tag-only ]; then
    [ "$SYNC_MAIN" = 0 ] || echo "[PROMOTE] --sync-main ignored: --tag-only moves no traffic, so main has nothing new to follow"
elif sed 's/[[:space:]]*$//;s/^[[:space:]]*//' "$MAIN_SYNC_CONF" | grep -qxF "$SVC"; then
    sync_args=(--plan); [ "$SYNC_MAIN" = 1 ] && sync_args+=(--sync-main)
    sync_rc=0; bash "${SCRIPTS_DIR}/check_main_matches_live.sh" "${sync_args[@]}" || sync_rc=$?
    if [ "$sync_rc" != 0 ]; then
        echo "[PROMOTE] promotion succeeded; main sync failed (exit $sync_rc)" >&2
        [ "$SYNC_MAIN" = 1 ] && exit "$sync_rc"
    fi
else
    echo "[PROMOTE] $SVC is not in $MAIN_SYNC_CONF (upstream image or not this repo's code): main sync skipped$([ "$SYNC_MAIN" = 1 ] && echo '; --sync-main ignored for it')"
fi
exit "$JOBS_RC"
