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
