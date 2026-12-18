#!/bin/bash
# Audited deploy-gate override: the ONE override contract of every gate, the SKIP_* switches AND the Cloud SQL budget guard
# (CSQ_OVERRIDE, scripts/lib/cloud_sql_budget.sh). PYTHON overrides the interpreter (tests).
#
#   audited_override <NAME> <script> "<what failed>"
#
# NAME is the override switch, e.g. SKIP_DEADLINE_ORDER_CHECK. The override is taken only when ${NAME}=true AND ${NAME}_REASON
# holds a reason of at least 15 characters. It then writes a structured Cloud Logging entry (log cortex-deploy-override,
# severity WARNING: override name, reason, operator = gcloud account, script, revision), and aborts if that write fails.
# The operator account goes to Cloud Logging only and is never printed. A log-match alert in scripts/alerts.json mails on it.
# Returns 0 = override applied (caller proceeds); 1 = not requested, or refused (caller aborts).
AUDITED_OVERRIDE_MIN_REASON=15
AUDITED_OVERRIDE_LOG="cortex-deploy-override"   # Cloud Logging log name; scripts/alerts.json has the alert on it

audited_override() {
    local name="$1" script="$2" what="$3"
    local flag="${!name:-false}" reason_var="${name}_REASON"
    local reason
    reason="$(printf '%s' "${!reason_var:-}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    [ "$flag" = "true" ] || return 1
    if [ "${#reason}" -lt "$AUDITED_OVERRIDE_MIN_REASON" ]; then
        echo "   ${name}=true needs ${reason_var}=\"<reason of at least ${AUDITED_OVERRIDE_MIN_REASON} characters>\": not overridden."
        return 1
    fi
    local account revision payload
    account="$(gcloud config get-value account 2>/dev/null || true)"
    revision="$(git -C "${REPO:-.}" rev-parse --short HEAD 2>/dev/null || echo unknown)"
    payload="$(NAME="$name" REASON="$reason" ACCOUNT="${account:-unknown}" SCRIPT="$script" REVISION="$revision" WHAT="$what" "${PYTHON:-${REPO:?}/.venv/bin/python}" -c '
import json, os, time
print(json.dumps({"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": "deploy_override", "override": os.environ["NAME"],
                  "reason": os.environ["REASON"], "gcloud_account": os.environ["ACCOUNT"], "script": os.environ["SCRIPT"],
                  "revision": os.environ["REVISION"], "failed_check": os.environ["WHAT"]}))')"
    if ! gcloud logging write "$AUDITED_OVERRIDE_LOG" "$payload" --payload-type=json --severity=WARNING \
            --project "${PROJECT_ID:?source scripts/cloud-env.sh first}" </dev/null; then
        echo "❌ ABORTING: the ${name} audit entry could not be written (gcloud logging write failed): the override is not applied."
        return 1
    fi
    echo "   OVERRIDE ${name} audited (log ${AUDITED_OVERRIDE_LOG}): ${reason}"
    return 0
}
