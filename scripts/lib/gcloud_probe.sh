#!/bin/bash
# Read-only existence probes for deploy/provision scripts (sourced). A probe distinguishes "not found" from every other failure: only a PROVEN
# NOT_FOUND means absent; a 403, a network error, a missing project, another resource's name or an unexpected status aborts. Failing open here would
# turn an outage or a permission problem into "create it" or "no drift".
# The decision is ONE implementation with its messages as data: scripts/lib/gcloud_notfound.py + scripts/config/gcloud-notfound.conf (spec rev 4 s.6).
# Needs die() (defined by the caller; scripts/spicedb/lib.sh does).
_GCP_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The repo interpreter (project rule: never the system python3). PYTHON overrides it (tests).
_gc_py() {
    local py="${PYTHON:-${REPO:-.}/.venv/bin/python}"
    [ -x "$py" ] || { echo "ABORTING: the repo python ${py} is missing (create .venv, or set PYTHON)." >&2; return 1; }
    printf '%s' "$py"
}
# gcloud_not_found <stderr-file> <gcloud command words...>   (exit code 1 is implied: every probe failure this decides on is exit 1)
# 0 only when the first ERROR line is the proven NOT_FOUND of the resource that command probed (GC_CONTEXT=repo-verified for registry image probes).
gcloud_not_found() {
    local errf="$1" py; shift
    py="$(_gc_py)" || return 1
    "$py" "${_GCP_LIB_DIR}/gcloud_notfound.py" --exit 1 --stderr-file "$errf" --context "${GC_CONTEXT:-}" -- "$@"
}
# gcloud_permission_denied <stderr-file> <exit code>: 0 only for a CLASSIFIED permission denial (scripts/config/gcloud-denied.conf); a network error, timeout
# or any other failure is not a denial. For checks where "denied" is the good answer.
gcloud_permission_denied() {
    local py; py="$(_gc_py)" || return 1
    "$py" "${_GCP_LIB_DIR}/gcloud_notfound.py" --denied --exit "$2" --stderr-file "$1"
}
GC_OUT=""
# gc_try <command...>: stdout in GC_OUT. Returns 0 on success, 1 on a proven NOT_FOUND (GC_OUT empty); any other failure aborts with gcloud's own message.
gc_try() {
    local errf rc
    command -v "$1" >/dev/null 2>&1 || die "ABORTING: '$1' is not installed or not on PATH."
    errf="$(mktemp)"
    GC_OUT="$("$@" 2>"$errf")" && rc=0 || rc=$?   # (set -e safe)
    if [ "$rc" -eq 0 ]; then rm -f "$errf"; return 0; fi
    local py; py="$(_gc_py)" || { rm -f "$errf"; die "ABORTING: cannot decide whether a probe failed with NOT_FOUND."; }
    if "$py" "${_GCP_LIB_DIR}/gcloud_notfound.py" --exit "$rc" --stderr-file "$errf" --context "${GC_CONTEXT:-}" -- "$@"; then
        GC_OUT=""; rm -f "$errf"; return 1
    fi
    cat "$errf" >&2; rm -f "$errf"
    die "ABORTING: a read-only probe failed for a reason other than a proven NOT_FOUND (exit ${rc}): $*"
}
# gc_exists <command...>: 0 present, 1 absent (proven NOT_FOUND), abort otherwise.
gc_exists() { gc_try "$@" >/dev/null; }
# gc_nonempty <command...>: 0 when the command printed something, 1 when it printed nothing or the resource is absent; abort otherwise.
gc_nonempty() { gc_try "$@" || return 1; [ -n "$GC_OUT" ]; }
# gc_list_nonempty <list command...>: for `list --filter=... --format=value(...)` probes (service accounts, sql databases): exit 0 and empty = absent.
gc_list_nonempty() { gc_try "$@" || die "ABORTING: a list probe reported NOT_FOUND: $*"; [ -n "$GC_OUT" ]; }
# refuse_candidate_on_create <service>: gcloud rejects --no-traffic for a service that does not exist yet, so a CANDIDATE_TAG deploy of an absent
# service would fail AFTER the earlier steps (a SpiceDB migration, a build). Refuse up front, before any state change (budget spec rev 4 s.7).
refuse_candidate_on_create() {
    [ -n "${CANDIDATE_TAG:-}" ] || return 0
    if gc_exists gcloud run services describe "${1:?service}" --region "$REGION" --project "$PROJECT_ID"; then return 0; fi
    die "ABORTING: CANDIDATE_TAG=${CANDIDATE_TAG} but ${1} does not exist yet: the first creation goes straight to traffic (gcloud rejects --no-traffic for a new service). Unset CANDIDATE_TAG, deploy, then run scripts/promote.sh ${1} --tag-only."
}
