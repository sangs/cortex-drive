'use strict';
/**
 * The ONE entry of the maintenance job (budget spec rev 4 s.5, documents/architecture/cloud-sql-budget-check-spec-2026-12-17.md).
 *   node scripts/maintenance_run.js --mode=daily|frequent|admin [-- <args for the admin tool>]
 * It takes pg_try_advisory_lock(config.lock.id) on ONE dedicated connection that it holds for the whole run, then runs the mode's steps
 * (config/maintenance.json) one after another, each as a node child with DB_POOL_MAX=1 (so a run holds 1 lock + 1 step connection; a daily
 * run that waits holds one more short poll connection: registry k = 3). A session advisory lock dies with its connection, so a crashed run never
 * leaves it held. Registry max concurrency 1 is enforced HERE, not assumed.
 *   daily (--apply)  polls: retries on a fresh connection every poll_interval_s until poll_timeout_s, then fails loudly.
 *   frequent         tries once; held = log [MAINTENANCE-LOCK] skipped, exit 0.
 *   admin / the deploy's dry run / authz-outbox.sh   try once; held = "maintenance running, retry", exit 1.
 * Env: MAINTENANCE_FLAG (daily: --apply or empty = dry run), MAINTENANCE_MAX_RETRIES, CLOUD_RUN_TASK_ATTEMPT, DB_* / CLOUD_SQL_INSTANCE.
 */
const path = require('path');
const { spawn } = require('child_process');

const CONFIG_PATH = path.join(__dirname, '..', 'config', 'maintenance.json');
const GATEWAY_DIR = path.join(__dirname, '..');

/** Fails loudly when a mode names a step that is not defined, or the lock timing does not fit the task timeout. */
function validateConfig(cfg) {
    for (const [mode, m] of Object.entries(cfg.modes)) {
        if (m.passthrough) continue;
        for (const s of m.steps || []) if (!cfg.steps[s]) throw new Error(`maintenance config: mode ${mode} names unknown step ${s}`);
    }
    if (!(pollTimeoutS(cfg) > 0)) throw new Error('maintenance config: task_timeout_s must be larger than work_budget_s');
    return cfg;
}

/** How long the daily run may wait for the lock: what is left of the task timeout after the work budget (one source: this config). */
function pollTimeoutS(cfg) { return cfg.task_timeout_s - cfg.work_budget_s; }

function runChild(script, args, env) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, [script, ...args], { cwd: GATEWAY_DIR, env, stdio: 'inherit' });
        child.on('error', () => resolve(1));
        child.on('close', code => resolve(code === null ? 1 : code));
    });
}

/** Take the lock: true with `client` kept open, or false with the connection closed (a poller never lingers). */
async function tryLock(createClient, id) {
    const client = await createClient();
    try {
        const r = await client.query('SELECT pg_try_advisory_lock($1) AS got', [id]);
        if (r.rows[0].got === true) return { got: true, client };
    } catch (e) {
        await client.end().catch(() => {});
        throw e;
    }
    await client.end().catch(() => {});
    return { got: false, client: null };
}

async function main({ argv, env, cfg, createClient, runStep, log, sleep, now }) {
    const modeArg = (argv.find(a => a.startsWith('--mode=')) || '').slice('--mode='.length);
    const m = cfg.modes[modeArg];
    if (!m) { log(`usage: maintenance_run.js --mode=${Object.keys(cfg.modes).join('|')} [-- args]`); return 2; }
    const dash = argv.indexOf('--');
    const extra = dash >= 0 ? argv.slice(dash + 1) : [];
    const applyFlag = m.force_apply ? '--apply' : (m.apply_from_env ? (env[m.apply_from_env] || '') : '');
    const apply = applyFlag === '--apply';
    const polling = !!m.poll && (apply || !m.apply_from_env);
    const mk = cfg.markers;
    const attempt = parseInt(env[mk.attempt_env] || '0', 10);
    const maxRetries = env[mk.retries_env];
    const lastAttempt = /^[0-9]+$/.test(maxRetries || '') && attempt >= parseInt(maxRetries, 10);
    // Every non-zero exit of a daily --apply run prints the failed marker (a log-match alert), on the last attempt (or when retries are unset).
    const failedMarker = () => {
        if (!m.markers || !apply) return;
        if (!/^[0-9]+$/.test(maxRetries || '')) { log(mk.warning); log(mk.failed); } else if (lastAttempt) log(mk.failed);
    };
    const fail = code => { if (code !== 0) failedMarker(); return code; };

    let lock = null;
    try {
        // --- the lock: ONE dedicated connection, held to the end. A connect/query error (e.g. "too many clients") is "held" while polling. ---
        const deadline = now() + pollTimeoutS(cfg) * 1000;
        for (;;) {
            let err = null;
            try { lock = await tryLock(createClient, cfg.lock.id); } catch (e) { err = e; lock = { got: false }; }
            if (lock.got) break;
            if (err) log(`${cfg.log.error} (mode=${modeArg}): ${err.message}${polling ? '; treated as held, retrying' : ''}`);
            if (!polling) {
                if (!err && m.skip_exit === 0) { log(`${cfg.log.skipped} (mode=${modeArg}): another maintenance run holds the lock`); return 0; }
                if (!err) log(`${cfg.log.held}: another maintenance run holds the lock (mode=${modeArg})`);
                return fail(1);
            }
            if (now() >= deadline) {
                log(`${cfg.log.timeout} (mode=${modeArg}): the lock was not taken within ${pollTimeoutS(cfg)}s: a hung maintenance run would stop the share-expiry sweep`);
                return fail(1);
            }
            await sleep(cfg.lock.poll_interval_s * 1000);
        }

        // --- the work ---
        const childEnv = { ...env, ...cfg.child_env };
        let rc = 0;
        if (m.passthrough) {
            rc = await runStep(m.passthrough, extra, childEnv);
        } else {
            if (m.markers && apply) log(mk.started);
            for (const name of m.steps) {
                const s = cfg.steps[name];
                const args = s.apply_flag && applyFlag ? [applyFlag] : [];
                if ((await runStep(s.script, args, childEnv)) !== 0) rc = 1;
            }
            if (rc === 0 && m.markers && apply) log(mk.ok);
        }
        return fail(rc);
    } catch (e) {
        log(`[MAINTENANCE] ${e.message}`);
        return fail(1);
    } finally {
        if (lock && lock.client) await lock.client.end().catch(() => {});
    }
}

module.exports = { main, validateConfig, pollTimeoutS, tryLock, CONFIG_PATH };

if (require.main === module) {
    const db = require('../utils/db');
    const cfg = validateConfig(require(CONFIG_PATH));
    main({
        argv: process.argv.slice(2), env: process.env, cfg, createClient: db.createDedicatedClient,
        runStep: (script, args, env) => runChild(script, args, env), log: s => console.log(s),
        sleep: ms => new Promise(r => setTimeout(r, ms)), now: Date.now,
    }).then(code => { process.exitCode = code; }, err => { console.error(`[MAINTENANCE] ${err.message}`); process.exitCode = 1; });
}
