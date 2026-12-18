#!/bin/bash
# Shared by the Cloud Run deploy scripts (gateway, MCP, Bento). Source it, then put ${CANDIDATE_FLAGS} on the
# `gcloud run deploy` line.
#
# CANDIDATE_TAG=<tag> deploys a revision with NO traffic, reachable only at https://<tag>---<service url host>,
# so it can be checked before users see it (2026-10-29; MCP and Bento since RV-15 part 1, 2026-11-17).
# Promote ONLY with: bash scripts/promote.sh <service> <tag>   (RC-2, retro 2026-12-16)
# It sends traffic, removes the tag and moves the `live`/`rollback` image tags that scripts/apply-image-retention.sh
# relies on. A bare `gcloud run services update-traffic --to-latest` skips the tags, so retention could delete the
# serving image; never promote that way.
# Runbook: documents/cloud-run-traffic-runbook.md
# The deploy script sets CANDIDATE_SERVICE=<service> before sourcing this: a CANDIDATE_TAG deploy of a service that does not exist is refused here
# (refuse_candidate_on_create, scripts/lib/gcloud_probe.sh). The Cloud SQL guard has already run in every deploy script that sources this.
if [ -n "${CANDIDATE_SERVICE:-}" ] && [ "$(type -t refuse_candidate_on_create)" = function ]; then refuse_candidate_on_create "$CANDIDATE_SERVICE"; fi
# S2-114 (D-113): every revision records the git commit it was deployed from, so `main` can be kept equal to what is live
# (scripts/check_main_matches_live.sh, printed by promote.sh). The build script calls compute_commit_stamp BEFORE its build; a
# build script that did not, fails here. Upstream images (Permify, SpiceDB) set COMMIT_STAMP_SKIP=1 before sourcing this file.
# The skip is refused for a service whose commit `main` must track (an exported COMMIT_STAMP_SKIP=1 left from a Permify session
# must not ship an unlabelled gateway/Bento/MCP/UI). Same list as the check: scripts/config/main-sync-services.conf.
if [ "${COMMIT_STAMP_SKIP:-0}" = 1 ] && [ -n "${CANDIDATE_SERVICE:-}" ] \
   && sed -e 's/#.*//' -e 's/[[:space:]]//g' "$(dirname "${BASH_SOURCE[0]}")/config/main-sync-services.conf" | grep -qxF "${CANDIDATE_SERVICE}"; then
    echo "[GIT-COMMIT] COMMIT_STAMP_SKIP=1 is refused for ${CANDIDATE_SERVICE}: it is in scripts/config/main-sync-services.conf (unset it)" >&2; exit 1
fi
if [ "${COMMIT_STAMP_SKIP:-0}" = 1 ]; then CANDIDATE_FLAGS=""
elif [ -n "${COMMIT_STAMP_FLAG:-}" ]; then CANDIDATE_FLAGS="${COMMIT_STAMP_FLAG}"
else echo "[GIT-COMMIT] no commit stamp: the build script must call compute_commit_stamp before the build (or set COMMIT_STAMP_SKIP=1 for an upstream image)" >&2; exit 1; fi
if [ -n "${CANDIDATE_TAG:-}" ]; then
    CANDIDATE_FLAGS="${CANDIDATE_FLAGS} --no-traffic --tag ${CANDIDATE_TAG}"
    echo "Candidate deploy: no traffic, tag ${CANDIDATE_TAG}"
fi
