'use strict';
/**
 * Operator tool for the authorization outbox (D-40 §3.2.2): what to do when the relay alert fires.
 *
 *   node scripts/authz_outbox_admin.js status                  counts, oldest waiting row, alert state
 *   node scripts/authz_outbox_admin.js pending                 rows still waiting: id, operation, attempts, last error
 *   node scripts/authz_outbox_admin.js retry                   run the relay now (same code as the scheduled run)
 *   node scripts/authz_outbox_admin.js abandon <id> --by <you> --reason "<why it can never succeed>"
 *                                                              dead-letter ONE row so it stops blocking the queue
 * Order of work: status → pending (read last_error) → fix the cause (e.g. Permify down, wrong credentials) → retry.
 * Abandon only a row that can never succeed; it is kept with who/why/when, never deleted.
 * Env: the engine settings in config/authz_engine.json ("env"), DB_* (Cloud SQL Auth Proxy). On Cloud Run: run it as a step of
 * the maintenance job (see documents/cloud-run-traffic-runbook.md §2.2).
 */
const permify = require('../utils/authz_engine');
permify.initFromEnv();   // spicedb mode: shared ZedToken store from REDIS_URL, before configured(); no-op in permify mode
const db = require('../utils/db');
const { createAuthzOutbox } = require('../utils/authz_outbox');

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };

(async () => {
    const outbox = createAuthzOutbox({ db, permify });
    const cmd = process.argv[2] || 'status';
    if (cmd === 'status') {
        const s = await outbox.stats();
        console.log(`[AUTHZ-OUTBOX] waiting=${s.unsent} oldest_waiting_s=${s.oldest_unsent_s} failed_5x=${s.stuck} alert=${s.alert}`);
    } else if (cmd === 'pending') {
        const rows = await outbox.pending();
        if (!rows.length) console.log('[AUTHZ-OUTBOX] nothing waiting');
        for (const r of rows) {
            console.log(`#${r.id} ${r.op} ${r.entity_type}:${r.entity_id}#${r.relation}@${r.subject_type}:${r.subject_id}` +
                `${r.subject_relation ? '#' + r.subject_relation : ''} reason=${r.reason} ref=${r.ref || '-'} ` +
                `created=${new Date(r.created_at).toISOString()} attempts=${r.attempts} last_error=${(r.last_error || '-').slice(0, 160)}`);
        }
    } else if (cmd === 'retry') {
        let sent = 0, failed = 0;
        for (;;) { const r = await outbox.relay(); sent += r.sent; failed = r.failed; if (r.failed || !r.sent) break; }
        const s = await outbox.stats();
        console.log(`[AUTHZ-OUTBOX] retry: sent=${sent} ${failed ? 'stopped at a failing row' : 'queue drained'}; waiting=${s.unsent}`);
        process.exitCode = s.alert ? 1 : 0;
    } else if (cmd === 'abandon') {
        const id = Number(process.argv[3]);
        if (!Number.isInteger(id)) throw new Error('usage: abandon <id> --by <you> --reason "<why>"');
        const ok = await outbox.abandon(id, { by: arg('--by'), reason: arg('--reason') });
        console.log(ok ? `[AUTHZ-OUTBOX] row ${id} set aside (dead-letter). Run "retry" to continue the queue.`
                       : `[AUTHZ-OUTBOX] row ${id} is not waiting (already sent or set aside); nothing changed`);
    } else {
        throw new Error(`unknown command "${cmd}" (status | pending | retry | abandon)`);
    }
})().then(() => process.exit(process.exitCode || 0)).catch(e => { console.error('[AUTHZ-OUTBOX] FAILED:', e.message); process.exit(1); });
