# The maintenance job's command body: `sh -c "$(cat this file)" maintenance --mode=<daily|frequent|admin> [-- <admin args>]`.
# ONE text, three readers (scripts/deploy-maintenance-job.sh for the job and the */15 scheduler body, scripts/authz-outbox.sh --cloud), so the job command and
# every scheduler body fit EVERY gateway image: a promote, a rollback to an older digest or a failed dry run can never leave them out of step.
# New image: the single entry with the advisory lock (budget spec rev 4 s.5). Image older than the entry (scripts/maintenance_run.js missing): the legacy
# chain below, WITHOUT the lock, with a loud line; it exists only so a rollback to an older digest keeps the share-expiry sweep running (AP-31).
if [ -f scripts/maintenance_run.js ]; then exec node scripts/maintenance_run.js "$@"; fi
echo "[MAINTENANCE] WARNING this image has no scripts/maintenance_run.js (older gateway digest): legacy chain, no advisory lock"
mode=daily; admin=0
for a in "$@"; do
  if [ "$admin" = 1 ]; then break; fi
  case "$a" in --mode=*) mode="${a#--mode=}" ;; --) admin=2; break ;; esac
done
rc=0
if [ "$mode" = admin ]; then
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done; shift
  exec node scripts/authz_outbox_admin.js "$@"
fi
if [ "$mode" = frequent ]; then
  node scripts/relay_authz_outbox.js || rc=1
  node scripts/sweep_expired_shares.js --apply || rc=1
  node scripts/check_link_copy_freshness.js || rc=1
  exit $rc
fi
[ "$MAINTENANCE_FLAG" = --apply ] && echo "[MAINTENANCE-DAILY] started"
node scripts/retention_purge.js $MAINTENANCE_FLAG || rc=1
node scripts/reconcile_offboarding.js $MAINTENANCE_FLAG || rc=1
node scripts/sweep_expired_shares.js $MAINTENANCE_FLAG || rc=1
if [ $rc -ne 0 ] && [ "$MAINTENANCE_FLAG" = --apply ]; then
  case "$MAINTENANCE_MAX_RETRIES" in
    ""|*[!0-9]*) echo "[MAINTENANCE-DAILY] WARNING MAINTENANCE_MAX_RETRIES unset or not a number"; echo "[MAINTENANCE-DAILY] failed" ;;
    *) [ "${CLOUD_RUN_TASK_ATTEMPT:-0}" -ge "$MAINTENANCE_MAX_RETRIES" ] && echo "[MAINTENANCE-DAILY] failed" ;;
  esac
fi
[ $rc -eq 0 ] && [ "$MAINTENANCE_FLAG" = --apply ] && echo "[MAINTENANCE-DAILY] ok"
exit $rc
