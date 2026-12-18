#!/bin/bash
# Shared by scripts/spicedb/provision.sh and scripts/build-deploy-spicedb.sh (sourced). Loads scripts/config/spicedb.conf and the shared libs, and
# defines the helpers both use. Nothing here changes anything.
if [ -z "${PROJECT_ID:-}" ] || [ -z "${REGION:-}" ]; then
    echo "ERROR: PROJECT_ID and REGION are not set. Run: source scripts/cloud-env.sh  (from project root)" >&2
    exit 1
fi
_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPICEDB_CONF="${SPICEDB_CONF:-${_LIB_DIR}/../config/spicedb.conf}"
# shellcheck disable=SC1090
source "$SPICEDB_CONF"

die() { echo "❌ $*" >&2; exit 1; }
# shellcheck disable=SC1091
source "${_LIB_DIR}/../lib/gcloud_probe.sh"
# shellcheck disable=SC1091
source "${_LIB_DIR}/../lib/cloud_sql_budget.sh"

sa_email() { echo "${1}@${PROJECT_ID}.iam.gserviceaccount.com"; }
SPICEDB_SA="$(sa_email "$SPICEDB_SA_ID")"
SPICEDB_SQL_INSTANCE="$(cloud_sql_instance)"            # one source: scripts/config/cloud-sql-clients.conf
[ -n "$SPICEDB_SQL_INSTANCE" ] || die "no 'instance' row in scripts/config/cloud-sql-clients.conf"
SQL_CONN="${PROJECT_ID}:${REGION}:${SPICEDB_SQL_INSTANCE}"
# The image is ALWAYS the pinned digest in our registry: there is no override (run_local_live_tests.sh has its own SPICEDB_IMAGE, a different thing).
SPICEDB_IMAGE="${REGISTRY:?run: source scripts/cloud-env.sh}/${SPICEDB_IMAGE_NAME}@${SPICEDB_DIGEST}"
# The repo interpreter (project rule: never the system python3). PYTHON overrides it for tests.
SPICEDB_PY="${PYTHON:-${REPO:-.}/.venv/bin/python}"
need_python() { [ -x "$SPICEDB_PY" ] || die "ABORTING: the repo python ${SPICEDB_PY} is missing (create .venv, or set PYTHON)."; }

# The IAM condition of the runtime identity's project roles (spicedb.conf): ONE text for the existence check, the grant and the teardown.
SPICEDB_SA_ROLE_CONDITION_EXPRESSION="${SPICEDB_SA_ROLE_CONDITION_EXPR//@PROJECT@/$PROJECT_ID}"
SPICEDB_SA_ROLE_CONDITION_EXPRESSION="${SPICEDB_SA_ROLE_CONDITION_EXPRESSION//@INSTANCE@/$SPICEDB_SQL_INSTANCE}"
SPICEDB_SA_ROLE_CONDITION="expression=${SPICEDB_SA_ROLE_CONDITION_EXPRESSION},title=${SPICEDB_SA_ROLE_CONDITION_TITLE}"

# spicedb_check_lockdown: AUTOMATED proof that the spicedb database user is isolated (scripts/spicedb/check_lockdown.js), on top of the manual
# SPICEDB_DB_LOCKDOWN_DONE=1 confirmation, which alone proves nothing. Reads the URI secret into memory only (never an argument, never printed) and
# connects through the Cloud SQL Auth Proxy with the operator's own access (same pattern as scripts/build-deploy-gateway.sh); no new standing access.
spicedb_check_lockdown() {
    command -v node >/dev/null 2>&1 || die "ABORTING: node is needed for the lockdown check (scripts/spicedb/check_lockdown.js)."
    command -v cloud-sql-proxy >/dev/null 2>&1 || die "ABORTING: cloud-sql-proxy is not installed (needed for the lockdown check)."
    # A DEDICATED port, and never an existing listener: whatever already listens there could be a proxy to another instance, and the proof would then prove nothing.
    if lsof -i ":${SPICEDB_LOCKDOWN_PROXY_PORT}" >/dev/null 2>&1; then
        die "ABORTING: something already listens on 127.0.0.1:${SPICEDB_LOCKDOWN_PROXY_PORT} (SPICEDB_LOCKDOWN_PROXY_PORT in spicedb.conf). Stop it; the lockdown check starts its own proxy."
    fi
    local uri proxy_pid rc=0
    uri="$(gcloud secrets versions access latest --secret "$SPICEDB_URI_SECRET" --project "$PROJECT_ID")" || die "ABORTING: cannot read ${SPICEDB_URI_SECRET} for the lockdown check."
    cloud-sql-proxy "$SQL_CONN" --port "$SPICEDB_LOCKDOWN_PROXY_PORT" >/dev/null 2>&1 &
    proxy_pid=$!
    trap 'kill "'"$proxy_pid"'" 2>/dev/null || true' EXIT   # also on die/exit; cleared below once the proxy is stopped on the normal path
    sleep "$SPICEDB_LOCKDOWN_PROXY_WAIT_S"
    # the password goes to node on STDIN (printf is a builtin: no argument), never in an environment variable (visible with `ps eww`)
    printf '%s' "$uri" | SPICEDB_DB="$SPICEDB_DB" SPICEDB_PROXY_PORT="$SPICEDB_LOCKDOWN_PROXY_PORT" SPICEDB_LOCKDOWN_PLATFORM_DBS="$SPICEDB_LOCKDOWN_PLATFORM_DBS" node "${_LIB_DIR}/check_lockdown.js" || rc=$?
    unset uri
    kill "$proxy_pid" 2>/dev/null || true; wait "$proxy_pid" 2>/dev/null || true; trap - EXIT
    [ "$rc" -eq 0 ] || die "ABORTING: the lockdown check did not pass (exit ${rc}: 1 = the spicedb user is not isolated, 2 = it could not be verified; see above). Fix scripts/spicedb/lockdown.sql or the connection, then re-run."
    echo "✓ lockdown proven: ${SPICEDB_DB_USER} cannot reach any other database"
}
