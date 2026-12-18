#!/bin/bash
# Stamps the git commit a Cloud Run revision was deployed from (S2-114, D-113). One helper, one label name, two readers:
# each build script calls `compute_commit_stamp <build-context paths>` BEFORE its build (an unreadable HEAD fails before any build);
# scripts/deploy-candidate.sh puts the result on the `gcloud run deploy` line; scripts/check_main_matches_live.sh reads it back.
#   compute_commit_stamp <path>...   sets COMMIT_STAMP_FLAG = --update-labels=git-commit=<40 hex>,git-dirty=<true|false>
#   git-dirty is ALWAYS written (a clean deploy overwrites an earlier dirty one); readers test == "true".
#   Dirty = `git status --porcelain` (tracked AND untracked) limited to the given paths (the service's build context).
#   A dirty deploy is recorded, warned about on stderr, and not blocked: the check later refuses to trust that label.
# Upstream images (Permify, SpiceDB) set COMMIT_STAMP_SKIP=1 before sourcing deploy-candidate.sh; nothing else may skip.
GIT_COMMIT_LABEL="git-commit"
GIT_DIRTY_LABEL="git-dirty"
GIT_COMMIT_RE='^[0-9a-f]{40}$'   # SHA-1 only; a 64-char SHA-256 repo is refused loudly, never truncated
is_commit_sha() { [[ "${1:-}" =~ $GIT_COMMIT_RE ]]; }
compute_commit_stamp() {
    local repo="${REPO:?run: source scripts/cloud-env.sh}" sha dirty=false
    sha="$(git -C "$repo" rev-parse --verify HEAD 2>/dev/null)" || { echo "[GIT-COMMIT] cannot read HEAD of $repo; refusing to deploy an unstamped revision" >&2; return 1; }
    is_commit_sha "$sha" || { echo "[GIT-COMMIT] HEAD '$sha' is not a 40-hex SHA-1; refusing to deploy" >&2; return 1; }
    [ "$#" -gt 0 ] || { echo "[GIT-COMMIT] compute_commit_stamp needs the build-context paths" >&2; return 1; }
    local st; st="$(git -C "$repo" status --porcelain -- "$@")" || { echo "[GIT-COMMIT] git status failed; refusing to deploy" >&2; return 1; }
    if [ -n "$st" ]; then
        dirty=true
        echo "[GIT-COMMIT] WARNING: build-context paths differ from HEAD ${sha:0:12} (label ${GIT_DIRTY_LABEL}=true; main will not match this deploy):" >&2
        printf '%s\n' "$st" | head -10 | sed 's/^/    /' >&2
    fi
    COMMIT_STAMP_FLAG="--update-labels=${GIT_COMMIT_LABEL}=${sha},${GIT_DIRTY_LABEL}=${dirty}"
}
