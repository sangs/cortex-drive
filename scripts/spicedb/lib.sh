#!/bin/bash
# Shared by scripts/spicedb/provision.sh and scripts/build-deploy-spicedb.sh (sourced). Loads scripts/config/spicedb.conf and defines the
# helpers both use. Nothing here changes anything.
if [ -z "${PROJECT_ID:-}" ] || [ -z "${REGION:-}" ]; then
    echo "ERROR: PROJECT_ID and REGION are not set. Run: source scripts/cloud-env.sh  (from project root)" >&2
    exit 1
fi
_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPICEDB_CONF="${SPICEDB_CONF:-${_LIB_DIR}/../config/spicedb.conf}"
# shellcheck disable=SC1090
source "$SPICEDB_CONF"

die() { echo "❌ $*" >&2; exit 1; }
sa_email() { echo "${1}@${PROJECT_ID}.iam.gserviceaccount.com"; }
SPICEDB_SA="$(sa_email "$SPICEDB_SA_ID")"
SQL_CONN="${PROJECT_ID}:${REGION}:${SPICEDB_SQL_INSTANCE}"
SPICEDB_IMAGE="${SPICEDB_IMAGE:-${REGISTRY:?run: source scripts/cloud-env.sh}/${SPICEDB_IMAGE_NAME}@${SPICEDB_DIGEST}}"
