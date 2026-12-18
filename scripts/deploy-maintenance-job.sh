#!/bin/bash
# Daily maintenance job (S2-50 build 2c, 2026-11-23; design documents/security/offboarding-and-retention-design-2026-11-20.md
# §5 steps 3-4): retention purge (scripts/retention_purge.js), then the orphan sweep (scripts/reconcile_offboarding.js),
# so a missed Clerk webhook is caught within a day instead of at the next deploy; then the share-expiry sweep
# (scripts/sweep_expired_shares.js, D-40: removes Permify access of expired shares/links, marks the records expired, and
# deletes the saved copies of revoked/expired links). The saved-copy refresh (scripts/refresh_link_snapshots.js) is NOT in
# this chain: owner decision D-103, it runs on demand through scripts/refresh-link-copies.sh (config
# snapshot_refresh_schedule = on_demand; a value of 'daily' would add it here, documented but not built).
# A second scheduler entry, `cortex-share-expiry-15min`, runs the SAME job every 15 minutes with only the sweep
# (container args override), so access ends within 15 minutes of expiry (owner 2026-12-09). No new job or secret.
# That chain also runs scripts/check_link_copy_freshness.js: SQL only (no Bento, no Neo4j), raises link_snapshot.refresh_stale
# for an old or missing saved copy. The heavy refresh stays on demand (D-103). The daily chain does not repeat the check.
#
#   source scripts/cloud-env.sh && bash scripts/deploy-maintenance-job.sh
#
# 1. Creates/updates Cloud Run job `cortex-maintenance` from the gateway image (same code, service account, Cloud SQL
#    socket and secrets as the gateway; no new secret).
# 2. Runs it once as a DRY RUN and prints its log (counts only) — nothing is deleted by this step.
# 3. Creates/updates Cloud Scheduler `cortex-maintenance-daily` (default 03:30 UTC) calling the job with --apply.
#    MAINTENANCE_SCHEDULE overrides the cron; SKIP_SCHEDULE=1 stops after step 2.
# The job's service account may run only this job (roles/run.invoker on the job, not the project).
# Daily-run markers (RC-6), printed only by the daily chain and only with --apply: `[MAINTENANCE-DAILY] started` first (a
# log-based metric + absence alert: the chain did not start), `[MAINTENANCE-DAILY] ok` last when every step succeeded, and
# `[MAINTENANCE-DAILY] failed` when any step failed on the LAST attempt (CLOUD_RUN_TASK_ATTEMPT >= MAINTENANCE_MAX_RETRIES; a retry that succeeds is no incident; a log-match alert, so a failed daily chain is its own incident, apart
# from the generic `job failed` alert). The 15-minute share-expiry runs print none of them.
# RC-7 (retro 2026-12-16): the job's steps run independently (a failed purge no longer skips the sweeps, a failed
# relay no longer hides behind the sweep's exit code) and each run exits non-zero if ANY step failed, so Cloud Run
# marks the execution failed and the failure alerts fire.
# Budget spec rev 4 s.5: every run (daily, */15, this dry run, authz-outbox.sh) goes through cortex-gateway/scripts/maintenance_run.js, which holds an advisory
# lock so only ONE maintenance run exists (registry max 1). Its steps are DATA (cortex-gateway/config/maintenance.json); the step logic, the markers
# above and the step-independence rule (RC-7) live there and are tested by cortex-gateway/tests/verify_maintenance_run.js. DB_POOL_MAX=1 is set explicitly.
set -euo pipefail
: "${PROJECT_ID:?run: source scripts/cloud-env.sh}" "${REGION:?}" "${REGISTRY:?}" "${GATEWAY_SA:?}" "${CLOUD_SQL_CONN:?}" "${BENTO_URL:?}"
JOB=cortex-maintenance
SCHEDULER_JOB=cortex-maintenance-daily
SCHEDULE="${MAINTENANCE_SCHEDULE:-30 3 * * *}"
EXPIRY_SCHEDULER_JOB=cortex-share-expiry-15min
EXPIRY_SCHEDULE="${SHARE_EXPIRY_SCHEDULE:-*/15 * * * *}"
source "$(dirname "${BASH_SOURCE[0]}")/lib/image-digest.sh"   # deploy by digest, never :latest (D-88)
# The gateway image by digest: GATEWAY_IMAGE=<repo>@sha256:<digest> to pin one, else what cortex-gateway's revision serving 100% of traffic
# revision runs (scripts/promote.sh pins it after a promotion or rollback, D-90). Fails loudly if neither gives a digest.
# --image-only: deploy the job and stop (no dry run, no scheduler change), as promote.sh does.
IMAGE="$(assert_digest_ref "${GATEWAY_IMAGE:-$(service_image_digest cortex-gateway)}")"
MAX_RETRIES=1   # also passed to the job as MAINTENANCE_MAX_RETRIES: `failed` is printed only on the last attempt

# Cloud SQL budget: the maintenance job is a registered client (scripts/config/cloud-sql-clients.conf)
die() { echo "❌ $*" >&2; exit 1; }
source "${REPO:?run: source scripts/cloud-env.sh}/scripts/lib/gcloud_probe.sh"
source "${REPO}/scripts/lib/cloud_sql_budget.sh"
CSQ_DEPLOYING=cortex-maintenance   # without it every gateway promote.sh redeploy_jobs would abort on the empty name
check_cloud_sql_budget

# ONE entry text for the job command and both scheduler bodies (scripts/config/maintenance_entry.sh): it runs the single entry with the advisory lock when the
# image has scripts/maintenance_run.js and the legacy chain when it does not (a rollback to an older digest), so no image/command mismatch is possible.
ENTRY="$(cat "${REPO}/scripts/config/maintenance_entry.sh")"
TASK_TIMEOUT="$("${PYTHON:-${REPO}/.venv/bin/python}" -c "import json,sys; print(json.load(open(sys.argv[1]))['task_timeout_s'])" "${REPO}/cortex-gateway/config/maintenance.json")"   # one source with the lock wait
URI="https://run.googleapis.com/v2/projects/${PROJECT_ID}/locations/${REGION}/jobs/${JOB}:run"
# the scheduler body for one mode: container args override (-c <entry> maintenance --mode=<mode>), built as JSON so quoting can never break it
scheduler_body() { "${PYTHON:-${REPO}/.venv/bin/python}" -c 'import json,sys; print(json.dumps({"overrides":{"containerOverrides":[{"args":["-c",sys.argv[1],"maintenance","--mode="+sys.argv[2]]}]}}))' "${ENTRY}" "$1"; }
upsert_scheduler() {   # name schedule body
    local verb=create hdr=--headers
    if gcloud scheduler jobs describe "$1" --location "${REGION}" --project "${PROJECT_ID}" >/dev/null 2>&1; then verb=update; hdr=--update-headers; fi
    gcloud scheduler jobs "${verb}" http "$1" --location "${REGION}" --project "${PROJECT_ID}" \
        --schedule "$2" --time-zone UTC --uri "${URI}" --http-method POST \
        "${hdr}" "Content-Type=application/json" --message-body "$3" \
        --oauth-service-account-email "${GATEWAY_SA}" >/dev/null
}

# The scheduler identity must be allowed to run the job BEFORE a scheduler body can fire it (review 2026-12-18). The job's grants need the job: when it
# exists they come first; on the very first creation the job is deployed first (nothing schedules it yet), then the grants, then the bodies.
JOB_EXISTS=false
gc_exists gcloud run jobs describe "${JOB}" --region "${REGION}" --project "${PROJECT_ID}" && JOB_EXISTS=true
grant_job_access() {
    gcloud run jobs add-iam-policy-binding "${JOB}" --region "${REGION}" --project "${PROJECT_ID}" \
        --member "serviceAccount:${GATEWAY_SA}" --role roles/run.invoker >/dev/null
    # D-40: a run WITH overrides (the */15 body) needs run.jobsExecutorWithOverrides (not in run.invoker): granted on this job only.
    gcloud run jobs add-iam-policy-binding "${JOB}" --region "${REGION}" --project "${PROJECT_ID}" \
        --member "serviceAccount:${GATEWAY_SA}" --role roles/run.jobsExecutorWithOverrides >/dev/null
}

# 1. BOTH scheduler bodies (after the grants), before the job command changes, in every path (also --image-only, which promote.sh runs): they fit the old and the new job command, so a failure
#    further down never leaves a scheduler body that fails against the job (the share-expiry sweep must not stop, AP-31).
write_scheduler_bodies() {
if [ "${SKIP_SCHEDULE:-0}" != "1" ]; then
    echo "=== ${SCHEDULER_JOB} (daily '${SCHEDULE}') and ${EXPIRY_SCHEDULER_JOB} ('${EXPIRY_SCHEDULE}') UTC: scheduler bodies ==="
    upsert_scheduler "${SCHEDULER_JOB}" "${SCHEDULE}" "$(scheduler_body daily)"
    upsert_scheduler "${EXPIRY_SCHEDULER_JOB}" "${EXPIRY_SCHEDULE}" "$(scheduler_body frequent)"
fi
}

# 2. the job: command sh + the same entry text
deploy_job() {
echo "=== ${JOB}: deploy from ${IMAGE} ==="
gcloud run jobs deploy "${JOB}" \
    --image "${IMAGE}" \
    --region "${REGION}" \
    --project "${PROJECT_ID}" \
    --service-account "${GATEWAY_SA}" \
    --set-cloudsql-instances "${CLOUD_SQL_CONN}" \
    --command sh \
    --args="^~^-c~${ENTRY}~maintenance~--mode=daily" \
    --set-env-vars "AUTHZ_ENGINE_MODE=${AUTHZ_ENGINE_MODE_PIN:?run: source scripts/cloud-env.sh},NODE_ENV=production,DB_POOL_MAX=1,MAINTENANCE_FLAG=--apply,MAINTENANCE_MAX_RETRIES=${MAX_RETRIES},CLOUD_SQL_INSTANCE=${CLOUD_SQL_CONN},DB_NAME=cortexdrive_app,DB_USER=cortex-app-user,BENTO_SERVER_URL=${BENTO_URL},PERMIFY_TENANT_ID=cortex-drive,OWNER_CLERK_SUBS=${OWNER_CLERK_SUBS:-user_3LFIHAyUMoFU4p7J321fqf5mDzo}" \
    --set-secrets "CLERK_SECRET_KEY=CLERK_SECRET_KEY:latest,TENANT_ID=TENANT_ID:latest,OWNER_USER_ID=OWNER_USER_ID:latest,REDIS_URL=REDIS_URL:latest,PERMIFY_API_URL=PERMIFY_API_URL:latest,DB_PASSWORD=CORTEX_APP_DB_PASSWORD:latest" \
    --max-retries "${MAX_RETRIES}" \
    --task-timeout "${TASK_TIMEOUT}"
}

if [ "${JOB_EXISTS}" = true ]; then grant_job_access; write_scheduler_bodies; deploy_job
else deploy_job; grant_job_access; write_scheduler_bodies; fi   # first creation: the job must exist before it can be granted; nothing schedules it yet
if [ "${1:-}" = "--image-only" ]; then echo "--image-only: job image and scheduler bodies updated; no dry run."; exit 0; fi

echo "=== ${JOB}: dry run (nothing deleted) ==="
EXEC=$(gcloud run jobs execute "${JOB}" --region "${REGION}" --project "${PROJECT_ID}" \
    --update-env-vars MAINTENANCE_FLAG= --wait --format='value(metadata.name)')
echo "execution ${EXEC}"
gcloud logging read "resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"${JOB}\" AND labels.\"run.googleapis.com/execution_name\"=\"${EXEC}\"" \
    --project "${PROJECT_ID}" --limit 50 --order asc --format='value(textPayload)' | grep -E '^\[(RETENTION|OFFBOARD-SWEEP|SHARE-EXPIRY|MAINTENANCE|LINK-FRESHNESS)' || true
echo "✓ ${JOB} runs daily at '${SCHEDULE}' UTC and the share-expiry sweep every '${EXPIRY_SCHEDULE}' UTC (D-40); both go through scripts/config/maintenance_entry.sh."
