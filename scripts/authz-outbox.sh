#!/bin/bash
# Authorization outbox, operator entry point (same pattern as keep-warm.sh / hibernate.sh). D-40 §3.2.2 step 4a;
# procedure: documents/cloud-run-traffic-runbook.md §2.2.
#
#   source scripts/cloud-env.sh
#   bash scripts/authz-outbox.sh status | pending | retry                       run from this laptop
#   bash scripts/authz-outbox.sh abandon <id> --by <you> --reason "<why>"
#   bash scripts/authz-outbox.sh <command> ... --cloud                          run as a one-off of the maintenance job
#
# Thin wrapper: the logic is cortex-gateway/scripts/authz_outbox_admin.js, which reuses the gateway's outbox module
# (one relay implementation, never copied into shell). Locally it starts the Cloud SQL Auth Proxy if needed and reads
# the DB password from Secret Manager into this process only (never printed, never written to disk).
# status and pending only read; retry applies waiting rows (what the scheduled run does); abandon needs who and why.
set -euo pipefail
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?}" "${CLOUD_SQL_CONN:?}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
CLOUD=0; ARGS=()
for a in "$@"; do if [ "$a" = "--cloud" ]; then CLOUD=1; else ARGS+=("$a"); fi; done
[ "${#ARGS[@]}" -gt 0 ] || ARGS=(status)
case "${ARGS[0]}" in status|pending|retry|abandon) ;; *) echo "usage: authz-outbox.sh status|pending|retry|abandon <id> --by <you> --reason \"<why>\" [--cloud]" >&2; exit 2 ;; esac

if [ "$CLOUD" = 1 ]; then
    # Same code inside the gateway image, with the job's identity (no laptop credentials involved). Through maintenance_run.js --mode=admin:
    # it takes the maintenance advisory lock (budget spec rev 4 s.5), tries ONCE and exits non-zero "maintenance running, retry" when held.
    # The job command is `sh -c <entry>` (scripts/config/maintenance_entry.sh, the same text the deploy script uses), args override = -c <entry> maintenance --mode=admin -- <args>.
    # gcloud arg delimiter ^~^ so an argument may contain commas. --max-retries 0: an admin run is never retried behind the operator's back.
    JOINED="-c~$(cat "$REPO_ROOT/scripts/config/maintenance_entry.sh")~maintenance~--mode=admin~--"
    for a in "${ARGS[@]}"; do JOINED+="~${a}"; done
    # The execute status is captured WITHOUT set -e: a held lock makes the execution fail (exit 1, "[MAINTENANCE-LOCK] maintenance running, retry"),
    # and the operator must still see the logs.
    set +e
    OUT=$(gcloud run jobs execute cortex-maintenance --region "$REGION" --project "$PROJECT_ID" --wait --max-retries 0 \
        --args="^~^${JOINED}" --format='value(metadata.name)' 2>&1)
    RC=$?
    set -e
    EXEC=$(printf '%s\n' "$OUT" | grep -oE 'cortex-maintenance-[a-z0-9]+' | tail -1 || true)
    [ -n "$EXEC" ] || EXEC=$(gcloud run jobs executions list --job cortex-maintenance --region "$REGION" --project "$PROJECT_ID" --limit 1 --format='value(name)')
    gcloud logging read "resource.type=\"cloud_run_job\" AND labels.\"run.googleapis.com/execution_name\"=\"${EXEC}\"" \
        --project "$PROJECT_ID" --limit 100 --order asc --format='value(textPayload)' | grep -E '^\[AUTHZ-OUTBOX\]|^\[MAINTENANCE-LOCK\]|^#[0-9]' || true
    if [ "$RC" -ne 0 ]; then echo "authz-outbox: the cloud run failed (exit $RC, execution ${EXEC}); see the lines above, e.g. '[MAINTENANCE-LOCK] maintenance running, retry' means another maintenance run holds the lock" >&2; fi
    exit "$RC"
fi

lsof -i :5432 >/dev/null 2>&1 || { nohup cloud-sql-proxy "$CLOUD_SQL_CONN" --port 5432 >/dev/null 2>&1 & sleep 4; }
export DB_HOST=127.0.0.1 DB_PORT=5432 DB_NAME=cortexdrive_app DB_USER=cortex-app-user
DB_PASSWORD="$(gcloud secrets versions access latest --secret=CORTEX_APP_DB_PASSWORD --project "$PROJECT_ID")"; export DB_PASSWORD
PERMIFY_API_URL="$(gcloud run services describe cortex-permify --region "$REGION" --project "$PROJECT_ID" --format='value(status.url)')"; export PERMIFY_API_URL
PERMIFY_API_TOKEN="$(gcloud auth print-identity-token)"; export PERMIFY_API_TOKEN
# Laptop path: also through maintenance_run.js (the advisory lock makes it mutually exclusive with the job, so it stays inside the maintenance
# registry row, k = 3, and needs no row of its own); DB_POOL_MAX=1 explicitly.
cd "$REPO_ROOT/cortex-gateway" && DB_POOL_MAX=1 node scripts/maintenance_run.js --mode=admin -- "${ARGS[@]}"
