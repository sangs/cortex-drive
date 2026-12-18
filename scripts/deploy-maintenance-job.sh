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

echo "=== ${JOB}: deploy from ${IMAGE} ==="
gcloud run jobs deploy "${JOB}" \
    --image "${IMAGE}" \
    --region "${REGION}" \
    --project "${PROJECT_ID}" \
    --service-account "${GATEWAY_SA}" \
    --set-cloudsql-instances "${CLOUD_SQL_CONN}" \
    --command sh \
    --args='-c,rc=0; [ "$MAINTENANCE_FLAG" = --apply ] && echo "[MAINTENANCE-DAILY] started"; node scripts/retention_purge.js $MAINTENANCE_FLAG || rc=1; node scripts/reconcile_offboarding.js $MAINTENANCE_FLAG || rc=1; node scripts/sweep_expired_shares.js $MAINTENANCE_FLAG || rc=1; if [ $rc -ne 0 ] && [ "$MAINTENANCE_FLAG" = --apply ]; then case "$MAINTENANCE_MAX_RETRIES" in ""|*[!0-9]*) echo "[MAINTENANCE-DAILY] WARNING MAINTENANCE_MAX_RETRIES unset or not a number";echo "[MAINTENANCE-DAILY] failed";; *) [ "${CLOUD_RUN_TASK_ATTEMPT:-0}" -ge "$MAINTENANCE_MAX_RETRIES" ] && echo "[MAINTENANCE-DAILY] failed";; esac; fi; [ $rc -eq 0 ] && [ "$MAINTENANCE_FLAG" = --apply ] && echo "[MAINTENANCE-DAILY] ok"; exit $rc' \
    --set-env-vars "NODE_ENV=production,MAINTENANCE_FLAG=--apply,MAINTENANCE_MAX_RETRIES=${MAX_RETRIES},CLOUD_SQL_INSTANCE=${CLOUD_SQL_CONN},DB_NAME=cortexdrive_app,DB_USER=cortex-app-user,BENTO_SERVER_URL=${BENTO_URL},PERMIFY_TENANT_ID=cortex-drive,OWNER_CLERK_SUBS=${OWNER_CLERK_SUBS:-user_3LFIHAyUMoFU4p7J321fqf5mDzo}" \
    --set-secrets "CLERK_SECRET_KEY=CLERK_SECRET_KEY:latest,TENANT_ID=TENANT_ID:latest,OWNER_USER_ID=OWNER_USER_ID:latest,REDIS_URL=REDIS_URL:latest,PERMIFY_API_URL=PERMIFY_API_URL:latest,DB_PASSWORD=CORTEX_APP_DB_PASSWORD:latest" \
    --max-retries "${MAX_RETRIES}" \
    --task-timeout 900

if [ "${1:-}" = "--image-only" ]; then echo "--image-only: job image updated; no dry run, scheduler untouched."; exit 0; fi

echo "=== ${JOB}: dry run (nothing deleted) ==="
EXEC=$(gcloud run jobs execute "${JOB}" --region "${REGION}" --project "${PROJECT_ID}" \
    --update-env-vars MAINTENANCE_FLAG= --wait --format='value(metadata.name)')
echo "execution ${EXEC}"
gcloud logging read "resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"${JOB}\" AND labels.\"run.googleapis.com/execution_name\"=\"${EXEC}\"" \
    --project "${PROJECT_ID}" --limit 50 --order asc --format='value(textPayload)' | grep -E '^\[(RETENTION|OFFBOARD-SWEEP|SHARE-EXPIRY|LINK-FRESHNESS)\]' || true

if [ "${SKIP_SCHEDULE:-0}" = "1" ]; then echo "SKIP_SCHEDULE=1 — not scheduling."; exit 0; fi

echo "=== ${SCHEDULER_JOB}: daily at '${SCHEDULE}' UTC ==="
gcloud run jobs add-iam-policy-binding "${JOB}" --region "${REGION}" --project "${PROJECT_ID}" \
    --member "serviceAccount:${GATEWAY_SA}" --role roles/run.invoker >/dev/null
URI="https://run.googleapis.com/v2/projects/${PROJECT_ID}/locations/${REGION}/jobs/${JOB}:run"
if gcloud scheduler jobs describe "${SCHEDULER_JOB}" --location "${REGION}" --project "${PROJECT_ID}" >/dev/null 2>&1; then
    gcloud scheduler jobs update http "${SCHEDULER_JOB}" --location "${REGION}" --project "${PROJECT_ID}" \
        --schedule "${SCHEDULE}" --time-zone UTC --uri "${URI}" --http-method POST \
        --oauth-service-account-email "${GATEWAY_SA}" >/dev/null
else
    gcloud scheduler jobs create http "${SCHEDULER_JOB}" --location "${REGION}" --project "${PROJECT_ID}" \
        --schedule "${SCHEDULE}" --time-zone UTC --uri "${URI}" --http-method POST \
        --oauth-service-account-email "${GATEWAY_SA}" >/dev/null
fi
echo "✓ ${JOB} runs daily at '${SCHEDULE}' UTC (purge, offboarding sweep, share-expiry sweep, with --apply)."

# D-40: the share-expiry sweep alone, every 15 minutes, on the same job (args override; still --apply).
# Running a job WITH overrides needs run.jobs.runWithOverrides (not in run.invoker): granted on this job only.
gcloud run jobs add-iam-policy-binding "${JOB}" --region "${REGION}" --project "${PROJECT_ID}" \
    --member "serviceAccount:${GATEWAY_SA}" --role roles/run.jobsExecutorWithOverrides >/dev/null
EXPIRY_BODY='{"overrides":{"containerOverrides":[{"args":["-c","rc=0; node scripts/relay_authz_outbox.js || rc=1; node scripts/sweep_expired_shares.js --apply || rc=1; node scripts/check_link_copy_freshness.js || rc=1; exit $rc"]}]}}'
if gcloud scheduler jobs describe "${EXPIRY_SCHEDULER_JOB}" --location "${REGION}" --project "${PROJECT_ID}" >/dev/null 2>&1; then
    gcloud scheduler jobs update http "${EXPIRY_SCHEDULER_JOB}" --location "${REGION}" --project "${PROJECT_ID}" \
        --schedule "${EXPIRY_SCHEDULE}" --time-zone UTC --uri "${URI}" --http-method POST \
        --update-headers "Content-Type=application/json" --message-body "${EXPIRY_BODY}" \
        --oauth-service-account-email "${GATEWAY_SA}" >/dev/null
else
    gcloud scheduler jobs create http "${EXPIRY_SCHEDULER_JOB}" --location "${REGION}" --project "${PROJECT_ID}" \
        --schedule "${EXPIRY_SCHEDULE}" --time-zone UTC --uri "${URI}" --http-method POST \
        --headers "Content-Type=application/json" --message-body "${EXPIRY_BODY}" \
        --oauth-service-account-email "${GATEWAY_SA}" >/dev/null
fi
echo "✓ ${EXPIRY_SCHEDULER_JOB} runs the share-expiry sweep every '${EXPIRY_SCHEDULE}' UTC (D-40)."

