'use strict';
/**
 * D-40 step 3: scheduled authorization-outbox relay (retries anything the inline relay could not apply) and health.
 * Runs as a step of the maintenance job's 15-minute entry. Exit 1 when stats() raises an alert (stuck or too old).
 *   node scripts/relay_authz_outbox.js
 * Env: the engine settings (config/authz_engine.json), DB_* (Cloud SQL). Does nothing harmful when the table is empty or the switch is off.
 */
const permify = require('../utils/authz_engine');
permify.initFromEnv();   // spicedb mode: shared ZedToken store from REDIS_URL, before configured(); no-op in permify mode
const db = require('../utils/db');
const { createAuthzOutbox } = require('../utils/authz_outbox');

(async () => {
    const outbox = createAuthzOutbox({ db, permify });
    let total = 0;
    for (;;) {   // drain in batches; stop on the first failure (relay keeps order)
        const r = await outbox.relay();
        total += r.sent;
        if (r.failed || r.sent === 0) break;
    }
    const s = await outbox.stats();
    console.log(`[AUTHZ-OUTBOX] relay: sent=${total} unsent=${s.unsent} oldest_unsent_s=${s.oldest_unsent_s} stuck=${s.stuck}${s.alert ? ' ALERT' : ''}`);
    process.exitCode = s.alert ? 1 : 0;
})().then(() => process.exit(process.exitCode || 0)).catch(e => { console.error('[AUTHZ-OUTBOX] relay FAILED:', e.message); process.exit(1); });
