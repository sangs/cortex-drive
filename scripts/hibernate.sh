#!/bin/bash
# Hibernate / resume Cortex-Drive by hand (operator fallback; the /finops buttons will run the same steps).
# Design: documents/architecture/finops-runtime-controls-design-2026-12-10.md §4.4 (D-39, D-41).
#
#   source scripts/cloud-env.sh
#   bash scripts/hibernate.sh status
#   bash scripts/hibernate.sh hibernate [--apply]     stop what bills while idle; the app is DOWN until resume
#   bash scripts/hibernate.sh resume    [--apply]     start it again (Cloud SQL takes ~1-5 min, Aura a few minutes)
# Without --apply: prints each step it would take (dry run).
#
# Hibernate order (nothing still running depends on something already stopped):
#   1. refuse if a document ingest is running (owner 2026-12-10: refuse, with a message)
#   2. pause the scheduled jobs   3. pause Neo4j Aura   4. stop Cloud SQL (activation policy NEVER)
# Resume is the reverse: Cloud SQL ALWAYS (wait until RUNNABLE) → Aura resume → scheduled jobs.
# Gateway and UI keep running (they scale to zero by themselves), so /finops and this script's resume always work.
# Aura is paused/resumed through the Aura API when its OAuth client is in Secret Manager (AURA_API_CLIENT_ID /
# AURA_API_CLIENT_SECRET, pending-manual-steps.md §K); until then the script stops at that step and says what to do
# in the Aura console, exit code 3 ("partly done"). Exit 2 = refused (ingest running). Every step is idempotent.
set -euo pipefail
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?}" "${CLOUD_SQL_CONN:?}"
SQL_INSTANCE="${CLOUD_SQL_CONN##*:}"
SCHEDULER_JOBS="${HIBERNATE_SCHEDULER_JOBS:-cortex-maintenance-daily cortex-share-expiry-15min cortex-finops-push-daily}"
INGEST_JOB="${INGEST_JOB:-cortex-ingest-worker}"
AURA_INSTANCE_ID="${AURA_INSTANCEID:-$(grep -s '^AURA_INSTANCEID=' "$(git rev-parse --show-toplevel)/.env" | cut -d= -f2 | tr -d '"')}"
ACTION="${1:-status}"; APPLY=0; [ "${2:-}" = "--apply" ] && APPLY=1

say() { echo "[HIBERNATE] $*"; }
run() { if [ "$APPLY" = 1 ]; then "$@" >/dev/null; say "done: ${*:0:6}"; else say "would run: ${*:0:6} …"; fi; }

sql_state() { gcloud sql instances describe "$SQL_INSTANCE" --project "$PROJECT_ID" --format='value(state,settings.activationPolicy)'; }
ingest_running() {
    gcloud run jobs executions list --job "$INGEST_JOB" --region "$REGION" --project "$PROJECT_ID" --limit 20 \
        --format='value(metadata.name,status.completionTime)' | awk -F'\t' '$2 == "" {print $1}'
}
aura_token() {
    local id secret
    id=$(gcloud secrets versions access latest --secret=AURA_API_CLIENT_ID --project "$PROJECT_ID" 2>/dev/null) || return 1
    secret=$(gcloud secrets versions access latest --secret=AURA_API_CLIENT_SECRET --project "$PROJECT_ID" 2>/dev/null) || return 1
    curl -s -u "${id}:${secret}" -d grant_type=client_credentials https://api.neo4j.io/oauth/token \
        | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])'
}
aura() {   # aura pause|resume
    if [ -z "$AURA_INSTANCE_ID" ]; then say "Aura: instance id unknown (AURA_INSTANCEID)"; return 3; fi
    local tok
    if ! tok=$(aura_token); then
        say "Aura: NO API credential in Secret Manager (pending-manual-steps.md §K)."
        say "Aura: do it by hand: console.neo4j.io → Instances → ${AURA_INSTANCE_ID} → $1."
        return 3
    fi
    if [ "$APPLY" = 1 ]; then
        curl -sf -X POST -H "Authorization: Bearer ${tok}" "https://api.neo4j.io/v1/instances/${AURA_INSTANCE_ID}/$1" >/dev/null
        say "done: Aura $1 requested (${AURA_INSTANCE_ID})"
    else say "would run: Aura API $1 (${AURA_INSTANCE_ID})"; fi
}
status() {
    say "Cloud SQL ${SQL_INSTANCE}: $(sql_state | tr '\t' ' ')"
    for j in $SCHEDULER_JOBS; do say "scheduler ${j}: $(gcloud scheduler jobs describe "$j" --location "$REGION" --project "$PROJECT_ID" --format='value(state)' 2>/dev/null || echo missing)"; done
    local r; r=$(ingest_running); say "document ingest running: ${r:-none}"
    say "Aura ${AURA_INSTANCE_ID:-?}: check console.neo4j.io (status via API once §K credentials exist)"
}

case "$ACTION" in
    status) status ;;
    hibernate)
        RUNNING=$(ingest_running)
        if [ -n "$RUNNING" ]; then
            say "REFUSED: a document ingest is running (${RUNNING}). Hibernating now would cut it off. Try again when it finishes."
            exit 2
        fi
        say "The app will be DOWN until: bash scripts/hibernate.sh resume --apply"
        for j in $SCHEDULER_JOBS; do run gcloud scheduler jobs pause "$j" --location "$REGION" --project "$PROJECT_ID" --quiet; done
        AURA_RC=0; aura pause || AURA_RC=$?
        run gcloud sql instances patch "$SQL_INSTANCE" --project "$PROJECT_ID" --activation-policy=NEVER --quiet
        [ "$APPLY" = 1 ] && status
        exit "$AURA_RC" ;;
    resume)
        run gcloud sql instances patch "$SQL_INSTANCE" --project "$PROJECT_ID" --activation-policy=ALWAYS --quiet
        if [ "$APPLY" = 1 ]; then
            for i in $(seq 1 40); do [ "$(sql_state | cut -f1)" = RUNNABLE ] && break; sleep 15; done
            say "Cloud SQL: $(sql_state | tr '\t' ' ')"
        fi
        AURA_RC=0; aura resume || AURA_RC=$?
        for j in $SCHEDULER_JOBS; do run gcloud scheduler jobs resume "$j" --location "$REGION" --project "$PROJECT_ID" --quiet; done
        [ "$APPLY" = 1 ] && status
        exit "$AURA_RC" ;;
    *) echo "usage: hibernate.sh status | hibernate [--apply] | resume [--apply]" >&2; exit 2 ;;
esac
