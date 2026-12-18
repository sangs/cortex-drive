#!/bin/bash
# Is `main` equal to what is live? (S2-114, D-113.) READ-ONLY: it never pushes, deploys or changes a service.
#
#   source scripts/cloud-env.sh
#   bash scripts/check_main_matches_live.sh                 report; exit 1 on any mismatch, 2 when it cannot decide
#   bash scripts/check_main_matches_live.sh --plan []   (promote.sh) also print the command that brings main to the newest live commit
#   bash scripts/check_main_matches_live.sh --plan --sync-main          push it, but ONLY a pure fast-forward; refuses (exit 1) otherwise
#   --assume <service>=<commit>   use this commit for a revision deployed before the git-commit label existed (repeatable)
#
# The commit each service serves is the `git-commit` label of its serving revision (scripts/lib/git-commit.sh). Rule: the
# newest live commit must contain every other live commit (services are promoted at different times), `main` must contain
# every live commit, and main's TREE must equal the newest live commit's tree.
# Exit codes: 0 equal; 1 a real mismatch (main differs from what is live); 2 undecidable (a service's commit unknown: no label, dirty, bad value,
# describe failed, split traffic, commit missing from this clone; fetch failed). Undecidable is decided BEFORE any plan or push: the newest commit is never computed from partial data.
# Env: MAIN_SYNC_REMOTE (default origin), MAIN_SYNC_BRANCH (default main), MAIN_SYNC_SERVICES_CONF, MAIN_SYNC_NO_FETCH=1 (tests).
set -uo pipefail
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?}"
REPO="${REPO:-$(cd "$(dirname "$0")/.." && pwd)}"
# shellcheck source=lib/cloud-run-traffic.sh
. "$(dirname "$0")/lib/cloud-run-traffic.sh"
# shellcheck source=lib/git-commit.sh
. "$(dirname "$0")/lib/git-commit.sh"
REMOTE="${MAIN_SYNC_REMOTE:-origin}"; BRANCH="${MAIN_SYNC_BRANCH:-main}"
CONF="${MAIN_SYNC_SERVICES_CONF:-$(dirname "$0")/config/main-sync-services.conf}"
PLAN=0; SYNC=0; ASSUME=()
while [ $# -gt 0 ]; do case "$1" in
    --plan) PLAN=1;; --sync-main) SYNC=1; PLAN=1;; --assume) ASSUME+=("${2:?svc=commit}"); shift;;
    *) echo "[MAIN-SYNC] unknown argument: $1" >&2; exit 2;; esac; shift; done
unknown() { echo "[MAIN-SYNC] UNDECIDABLE: $*" >&2; undecided=1; }
g() { git -C "$REPO" "$@"; }
rc=0; undecided=0; bad() { echo "[MAIN-SYNC] MISMATCH: $*" >&2; rc=1; }
command -v jq >/dev/null || { echo "[MAIN-SYNC] jq is required" >&2; exit 2; }
SERVICES=$(grep -v '^[[:space:]]*\(#\|$\)' "$CONF") || { echo "[MAIN-SYNC] no services in $CONF" >&2; exit 2; }
if [ "${MAIN_SYNC_NO_FETCH:-0}" != 1 ]; then g fetch --quiet "$REMOTE" || { echo "[MAIN-SYNC] git fetch $REMOTE failed; cannot compare against $REMOTE/$BRANCH" >&2; exit 2; }; fi
MAIN=$(g rev-parse --verify "$REMOTE/$BRANCH^{commit}" 2>/dev/null) || { echo "[MAIN-SYNC] $REMOTE/$BRANCH not found" >&2; exit 2; }

commit_of() {   # <service>: prints the commit, or returns 1 with the reason on stderr
    local svc="$1" a rev json sha dirty
    for a in "${ASSUME[@]+"${ASSUME[@]}"}"; do
        if [ "${a%%=*}" = "$svc" ]; then is_commit_sha "${a#*=}" || { echo "--assume value '${a#*=}' is not a 40-hex commit" >&2; return 1; }; echo "${a#*=}"; return 0; fi
    done
    rev=$(serving_revision "$svc") || return 1
    json=$(gcloud run revisions describe "$rev" --region "$REGION" --project "$PROJECT_ID" --format=json) || { echo "cannot describe revision $rev" >&2; return 1; }
    sha=$(printf '%s' "$json" | jq -r --arg l "$GIT_COMMIT_LABEL" '.metadata.labels[$l] // ""')
    dirty=$(printf '%s' "$json" | jq -r --arg l "$GIT_DIRTY_LABEL" '.metadata.labels[$l] // ""')
    [ -n "$sha" ] || { echo "revision $rev has no $GIT_COMMIT_LABEL label (deployed before S2-114; redeploy it, or pass --assume $svc=<commit>)" >&2; return 1; }
    is_commit_sha "$sha" || { echo "revision $rev has $GIT_COMMIT_LABEL='$sha', not a 40-hex commit" >&2; return 1; }
    [ "$dirty" != true ] || { echo "revision $rev was deployed from a dirty tree: its commit label does not describe its code" >&2; return 1; }
    echo "$sha"
}

NAMES=(); SHAS=(); ERR=$(mktemp); trap 'rm -f "$ERR"' EXIT
for svc in $SERVICES; do
    if sha=$(commit_of "$svc" 2>"$ERR"); then
        full=$(g rev-parse --verify "${sha}^{commit}" 2>/dev/null) || { unknown "$svc serves commit $sha, which this clone does not have (git fetch, or the commit was never pushed)"; continue; }
        NAMES+=("$svc"); SHAS+=("$full"); echo "[MAIN-SYNC] $svc serves ${full:0:12}"
    else unknown "$svc: $(cat "$ERR")"; fi
done
[ "$undecided" = 0 ] && [ "${#SHAS[@]}" -gt 0 ] || { echo "[MAIN-SYNC] cannot decide: not every listed service has a known live commit; no plan, nothing pushed (exit 2)" >&2; exit 2; }

# the newest live commit: the one that contains all the others
NEWEST=""
for c in "${SHAS[@]}"; do
    ok=1; for o in "${SHAS[@]}"; do g merge-base --is-ancestor "$o" "$c" || { ok=0; break; }; done
    [ "$ok" = 1 ] && { NEWEST="$c"; break; }
done
if [ -z "$NEWEST" ]; then
    bad "live commits are not on one line of history (no commit contains all the others): $(for i in "${!NAMES[@]}"; do printf '%s=%s ' "${NAMES[$i]}" "${SHAS[$i]:0:12}"; done)"
    exit 1
fi
echo "[MAIN-SYNC] newest live commit ${NEWEST:0:12}"
for i in "${!NAMES[@]}"; do g merge-base --is-ancestor "${SHAS[$i]}" "$MAIN" || bad "$REMOTE/$BRANCH does not contain ${NAMES[$i]}'s commit ${SHAS[$i]:0:12}"; done
SAME_TREE=0
[ "$(g rev-parse "$MAIN^{tree}")" = "$(g rev-parse "$NEWEST^{tree}")" ] && SAME_TREE=1
[ "$SAME_TREE" = 1 ] || bad "$REMOTE/$BRANCH tree (${MAIN:0:12}) differs from the newest live commit's tree (${NEWEST:0:12})"
[ "$rc" = 0 ] && echo "[MAIN-SYNC] OK: $REMOTE/$BRANCH (${MAIN:0:12}) equals what is live"

if [ "$PLAN" = 1 ] && [ "$SAME_TREE" = 0 ]; then
    if g merge-base --is-ancestor "$MAIN" "$NEWEST"; then
        CMD="git fetch $REMOTE && git push $REMOTE ${NEWEST}:${BRANCH}"; FF=1
    else   # main has commits the live commit lacks (or is ahead): a merge commit with the live commit's exact tree, parents main and live; never a force
        PAR=(-p "$MAIN"); g merge-base --is-ancestor "$NEWEST" "$MAIN" || PAR+=(-p "$NEWEST")
        CMD="git fetch $REMOTE && git push $REMOTE \$(git commit-tree ${NEWEST}^{tree} ${PAR[*]} -m 'Merge production commit ${NEWEST:0:12} into ${BRANCH} (tree = production)'):${BRANCH}"; FF=0
    fi
    if [ "$SYNC" = 1 ]; then
        if [ "$FF" != 1 ]; then echo "[MAIN-SYNC] --sync-main refuses: not a pure fast-forward. Run by hand:  $CMD" >&2; exit 1; fi
        echo "[MAIN-SYNC] --sync-main: fast-forwarding $REMOTE/$BRANCH to ${NEWEST:0:12}"
        g push "$REMOTE" "${NEWEST}:refs/heads/${BRANCH}" || { echo "[MAIN-SYNC] push failed" >&2; exit 1; }
        again=(); for a in "${ASSUME[@]+"${ASSUME[@]}"}"; do again+=(--assume "$a"); done
        exec bash "$0" "${again[@]+"${again[@]}"}"   # verify the result; its exit code is ours
    fi
    echo "[MAIN-SYNC] To bring $BRANCH to what is live (run it yourself; nothing was pushed):"; echo "  $CMD"
fi
exit "$rc"
