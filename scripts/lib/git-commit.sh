#!/bin/bash
# Stamps the git commit a Cloud Run revision was deployed from (S2-114, D-113). One helper, one label name, two readers:
# scripts/deploy-candidate.sh adds the label to every deploy; scripts/check_main_matches_live.sh reads it back.
#   deploy_commit_flags   echoes the `gcloud run deploy` flag: --update-labels=git-commit=<40 hex>[,git-dirty=true]
# git-dirty=true means tracked files differed from HEAD at deploy time: the label then does NOT describe the code, and the
# main-sync check reports it instead of trusting it.
GIT_COMMIT_LABEL="git-commit"
GIT_DIRTY_LABEL="git-dirty"
deploy_commit_flags() {
    local repo="${REPO:?run: source scripts/cloud-env.sh}" sha labels
    sha="$(git -C "$repo" rev-parse --verify HEAD 2>/dev/null)" || { echo "[GIT-COMMIT] cannot read HEAD of $repo; refusing to deploy an unstamped revision" >&2; return 1; }
    labels="${GIT_COMMIT_LABEL}=${sha}"
    if ! git -C "$repo" diff --quiet HEAD -- 2>/dev/null; then labels="${labels},${GIT_DIRTY_LABEL}=true"; fi
    echo "--update-labels=${labels}"
}
