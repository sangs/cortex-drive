#!/bin/bash
# Read-only existence probes for deploy/provision scripts (sourced). A probe distinguishes "not found" from every other failure: only NOT_FOUND
# means absent; a 403, a network error, a missing project or an unexpected status aborts. Failing open here would turn an outage or a permission problem into
# "create it" or "no drift".
# Needs die() (defined by the caller; scripts/spicedb/lib.sh does).
GC_OUT=""
# gc_try <command...>: stdout in GC_OUT. Returns 0 on success, 1 on NOT_FOUND (GC_OUT empty); any other failure aborts with gcloud's own message.
gc_try() {
    local errf rc
    command -v "$1" >/dev/null 2>&1 || die "ABORTING: '$1' is not installed or not on PATH."
    errf="$(mktemp)"
    GC_OUT="$("$@" 2>"$errf")" && rc=0 || rc=$?   # (set -e safe)
    if [ "$rc" -eq 0 ]; then rm -f "$errf"; return 0; fi
    # Only STRUCTURED not-found markers mean absent. A missing project, a missing binary or a bare "not found" word never do.
    if ! grep -qiE 'command not found|project[^.]*(not found|does not exist|could not be found|was not found)' "$errf" \
        && grep -qE 'NOT_FOUND:|HTTPError 404|Cannot find [A-Za-z -]+ \[[^]]+\]|\[[^]]+\] could not be found' "$errf"; then
        GC_OUT=""; rm -f "$errf"; return 1
    fi
    cat "$errf" >&2; rm -f "$errf"
    die "ABORTING: a read-only probe failed for a reason other than a structured not-found (exit ${rc}): $*"
}
# gc_exists <command...>: 0 present, 1 absent (NOT_FOUND), abort otherwise.
gc_exists() { gc_try "$@" >/dev/null; }
# gc_nonempty <command...>: 0 when the command printed something, 1 when it printed nothing or the resource is absent; abort otherwise.
gc_nonempty() { gc_try "$@" || return 1; [ -n "$GC_OUT" ]; }
