#!/bin/bash
# Cloud SQL connection budget (S2-32), shared by every script that adds, resizes or promotes a Cloud SQL client. Source it, then
#   CSQ_DEPLOYING=<registry client> [CSQ_MIGRATE=<migrate job>] [CSQ_ROLLBACK_REV=<revision>] check_cloud_sql_budget
#   cloud_sql_client_max <name>      max instances/executions of a registry row;   cloud_sql_instance   the Cloud SQL instance name
# All logic is in scripts/lib/cloud_sql_budget.py (spec documents/architecture/cloud-sql-budget-check-spec-2026-12-17.md rev 4); the registry is
# scripts/config/cloud-sql-clients.conf (CLOUD_SQL_CLIENTS_CONF overrides it for tests). Needs die() and gcloud_probe.sh (for _gc_py), PROJECT_ID, REGION.
#   * Empty CSQ_DEPLOYING aborts (a caller bug). `python scripts/lib/cloud_sql_budget.py report` shows every client without blocking.
#   * CSQ_OVERRIDE="<reason>" overrides only a budget violation, audited with `gcloud logging write` (the deploy aborts if the audit fails).
_CSQ_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${_CSQ_LIB_DIR}/gcloud_probe.sh"
_csq() { local py; py="$(_gc_py)" || die "ABORTING: cannot run the Cloud SQL budget check."; "$py" "${_CSQ_LIB_DIR}/cloud_sql_budget.py" "$@"; }
cloud_sql_instance() { _csq get instance; }
cloud_sql_client_max() { _csq get max "$1"; }
cloud_sql_client_k() { _csq get k "$1"; }
check_cloud_sql_budget() {
    local args=(check --deploying "${CSQ_DEPLOYING:-}")
    [ -z "${CSQ_MIGRATE:-}" ] || args+=(--migrate "$CSQ_MIGRATE")
    [ -z "${CSQ_ROLLBACK_REV:-}" ] || args+=(--rollback-revision "$CSQ_ROLLBACK_REV")
    _csq "${args[@]}" || die "ABORTING: the Cloud SQL budget guard refused this ${CSQ_DEPLOYING:-unnamed} deploy (see above)."
}
# check_cloud_sql_budget_nonclient <name>: for a deploy script of something that is not a Cloud SQL client (bento, mcp, ui, worker, finops): the completeness
# check only (any Cloud Run service/job naming the instance must be a registry row).
check_cloud_sql_budget_nonclient() { _csq check --non-client --deploying "${1:?name}" || die "ABORTING: the Cloud SQL completeness check refused this $1 deploy (see above)."; }
# cloud_sql_registered <name>: 0 registered, 3 not registered (CSQ_NOT_REGISTERED); any other code means the registry could not be read: the caller aborts.
CSQ_NOT_REGISTERED=3
cloud_sql_registered() { _csq get registered "$1"; }
