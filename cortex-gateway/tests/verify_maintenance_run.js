'use strict';
// scripts/maintenance_run.js (budget spec rev 4 s.5): one dedicated lock connection, DB_POOL_MAX=1 children, daily polls, the others try once,
// a new step joins by a config row. Fakes only: no database, no child process.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { main, validateConfig, pollTimeoutS, CONFIG_PATH } = require('../scripts/maintenance_run');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const cfg = validateConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));

// every configured script exists; the lock id is one number
for (const [n, s] of Object.entries(cfg.steps)) ok(fs.existsSync(path.join(__dirname, '..', s.script)), `step ${n} script exists`);
ok(fs.existsSync(path.join(__dirname, '..', cfg.modes.admin.passthrough)), 'admin passthrough exists');
ok(Number.isInteger(cfg.lock.id), 'one numeric lock id');
ok(pollTimeoutS(cfg) > 0 && pollTimeoutS(cfg) + cfg.work_budget_s === cfg.task_timeout_s, 'the lock wait is the task timeout minus the work budget (one config)');
ok(cfg.log.held.startsWith('[MAINTENANCE-LOCK]'), 'the held message carries the [MAINTENANCE-LOCK] prefix');

const sweep = cfg.modes.offboarding_sweep;
ok(sweep && sweep.steps.length === 1 && sweep.steps[0] === 'reconcile_offboarding' && sweep.poll === true && sweep.markers === false, 'the deploy offboarding sweep is a maintenance mode (same lock, polls when applying)');

function rig({ held = 0, stepRc = {}, env = {}, connectError = null } = {}) {
    const r = { logs: [], steps: [], clients: [], tries: 0, sleeps: 0, t: 0, connectError };
    r.createClient = async () => {
        if (r.connectError) throw new Error(r.connectError);
        const c = { open: true, query: async () => { r.tries++; return { rows: [{ got: r.tries > held }] }; }, end: async () => { c.open = false; } };
        r.clients.push(c); return c;
    };
    r.runStep = async (script, args, e) => { r.steps.push({ script, args, pool: e.DB_POOL_MAX, lockOpen: r.clients.some(c => c.open) }); return stepRc[script] || 0; };
    r.log = s => r.logs.push(s);
    r.sleep = async ms => { r.sleeps++; r.t += ms; };
    r.now = () => r.t;
    r.run = (argv, c = cfg) => main({ argv, env, cfg: c, createClient: r.createClient, runStep: r.runStep, log: r.log, sleep: r.sleep, now: r.now });
    return r;
}

(async () => {
    // daily --apply: lock first, steps in config order with pool 1 while the lock connection is open, markers, lock released
    let r = rig({ env: { MAINTENANCE_FLAG: '--apply', MAINTENANCE_MAX_RETRIES: '1', CLOUD_RUN_TASK_ATTEMPT: '0' } });
    eq(await r.run(['--mode=daily']), 0, 'daily ok exits 0');
    eq(r.steps.map(s => s.script), ['scripts/retention_purge.js', 'scripts/reconcile_offboarding.js', 'scripts/sweep_expired_shares.js'], 'daily steps in config order');
    ok(r.steps.every(s => s.pool === '1' && s.lockOpen && s.args[0] === '--apply'), 'children: DB_POOL_MAX=1, lock connection still open, --apply passed');
    eq(r.logs, ['[MAINTENANCE-DAILY] started', '[MAINTENANCE-DAILY] ok'], 'daily markers');
    ok(r.clients.every(c => !c.open), 'every connection closed at the end');

    // a failing step does not skip the others; failed marker only on the last attempt
    r = rig({ stepRc: { 'scripts/reconcile_offboarding.js': 1 }, env: { MAINTENANCE_FLAG: '--apply', MAINTENANCE_MAX_RETRIES: '1', CLOUD_RUN_TASK_ATTEMPT: '0' } });
    eq(await r.run(['--mode=daily']), 1, 'a failed step makes the run fail');
    eq(r.steps.length, 3, 'later steps still run');
    ok(!r.logs.includes('[MAINTENANCE-DAILY] failed'), 'no failed marker before the last attempt');
    r = rig({ stepRc: { 'scripts/reconcile_offboarding.js': 1 }, env: { MAINTENANCE_FLAG: '--apply', MAINTENANCE_MAX_RETRIES: '1', CLOUD_RUN_TASK_ATTEMPT: '1' } });
    await r.run(['--mode=daily']);
    ok(r.logs.includes('[MAINTENANCE-DAILY] failed') && !r.logs.includes('[MAINTENANCE-DAILY] ok'), 'failed marker on the last attempt');
    r = rig({ stepRc: { 'scripts/retention_purge.js': 1 }, env: { MAINTENANCE_FLAG: '--apply' } });
    await r.run(['--mode=daily']);
    ok(r.logs.some(l => l === cfg.markers.warning) && r.logs.includes('[MAINTENANCE-DAILY] failed'), 'unset retries warns and still prints failed');

    // daily dry run: no --apply, no markers, tries once
    r = rig({ held: 1, env: { MAINTENANCE_FLAG: '' } });
    eq(await r.run(['--mode=daily']), 1, 'dry run with the lock held exits non-zero');
    ok(r.logs[0].includes('maintenance running, retry') && r.sleeps === 0, 'dry run tries once and says retry');
    r = rig({ env: { MAINTENANCE_FLAG: '' } });
    await r.run(['--mode=daily']);
    ok(r.steps.every(s => s.args.length === 0) && r.logs.length === 0, 'dry run passes no flag and prints no markers');

    r = rig({ held: 2, env: { MAINTENANCE_FLAG: '--apply' } });
    eq(await r.run(['--mode=offboarding_sweep']), 0, 'offboarding sweep waits for the lock');
    eq(r.steps.map(s => [s.script, s.args, s.pool, s.lockOpen]), [['scripts/reconcile_offboarding.js', ['--apply'], '1', true]], 'sweep runs under the lock with pool 1 and --apply');
    r = rig({ env: { MAINTENANCE_FLAG: '' } });
    await r.run(['--mode=offboarding_sweep']);
    eq(r.steps[0].args, [], 'sweep dry run passes no flag');

    // daily --apply polls on fresh connections, closing between tries, then wins
    r = rig({ held: 3, env: { MAINTENANCE_FLAG: '--apply', MAINTENANCE_MAX_RETRIES: '1' } });
    eq(await r.run(['--mode=daily']), 0, 'daily waits for the lock and runs');
    eq([r.tries, r.sleeps], [4, 3], 'three failed tries with sleeps, then the lock');
    eq(r.clients.filter(c => c.open).length, 0, 'poll connections were closed between tries');
    // poll timeout: loud failure with the failed marker on the last attempt
    r = rig({ held: 1e9, env: { MAINTENANCE_FLAG: '--apply', MAINTENANCE_MAX_RETRIES: '0', CLOUD_RUN_TASK_ATTEMPT: '0' } });
    eq(await r.run(['--mode=daily']), 1, 'poll timeout fails');
    ok(r.logs.some(l => l.startsWith('[MAINTENANCE-LOCK] timeout')) && r.logs.includes('[MAINTENANCE-DAILY] failed') && r.steps.length === 0, 'timeout is logged, marked failed, runs nothing');
    ok(r.sleeps >= pollTimeoutS(cfg) / cfg.lock.poll_interval_s - 1 && r.clients.every(c => !c.open), 'polled until the timeout, nothing left open');

    // frequent: once; held = skipped, exit 0
    r = rig({ held: 1 });
    eq(await r.run(['--mode=frequent']), 0, 'frequent skips with exit 0');
    ok(r.logs[0].startsWith('[MAINTENANCE-LOCK] skipped') && r.steps.length === 0 && r.sleeps === 0, 'frequent logs skipped, no steps, no polling');
    r = rig();
    await r.run(['--mode=frequent']);
    eq(r.steps.map(s => [s.script, s.args]), [['scripts/relay_authz_outbox.js', []], ['scripts/sweep_expired_shares.js', ['--apply']], ['scripts/check_link_copy_freshness.js', []]], 'frequent steps: relay (no flag), sweep --apply, link-copy freshness (SQL only, no flag)');

    // admin: passthrough with the arguments; held = non-zero "maintenance running, retry"
    r = rig();
    eq(await r.run(['--mode=admin', '--', 'retry']), 0, 'admin runs');
    eq(r.steps.map(s => [s.script, s.args, s.pool]), [['scripts/authz_outbox_admin.js', ['retry'], '1']], 'admin passes its args through with pool 1');
    r = rig({ held: 1 });
    eq(await r.run(['--mode=admin', '--', 'retry']), 1, 'admin with the lock held exits 1');
    ok(r.logs[0].includes('maintenance running, retry') && r.steps.length === 0, 'admin says retry and runs nothing');

    // connect/query errors ("too many clients") while polling count as held: retried to the deadline, then a loud failed marker; once-modes fail loudly
    r = rig({ connectError: 'sorry, too many clients already', env: { MAINTENANCE_FLAG: '--apply', MAINTENANCE_MAX_RETRIES: '0', CLOUD_RUN_TASK_ATTEMPT: '0' } });
    eq(await r.run(['--mode=daily']), 1, 'daily with a database that refuses connections fails after the poll timeout');
    ok(r.logs.some(l => l.startsWith(cfg.log.error) && l.includes('too many clients') && l.includes('treated as held')), 'the connect error is logged and treated as held');
    ok(r.logs.some(l => l.startsWith(cfg.log.timeout)) && r.logs.includes(cfg.markers.failed) && r.steps.length === 0, 'timeout, failed marker, nothing run');
    ok(r.sleeps > 10, 'it kept polling instead of exiting on the first error');
    r = rig({ connectError: 'sorry, too many clients already', env: { MAINTENANCE_FLAG: '--apply', MAINTENANCE_MAX_RETRIES: '0' } });
    r.createClient = (orig => async () => { if (r.sleeps >= 2) r.connectError = null; return orig(); })(r.createClient);
    eq(await r.run(['--mode=daily']), 0, 'a transient connect error while polling still ends in a successful run');
    r = rig({ connectError: 'sorry, too many clients already' });
    eq(await r.run(['--mode=frequent']), 1, 'frequent: a database error is a failure, never a silent skip');
    ok(r.logs[0].startsWith(cfg.log.error) && !r.logs.some(l => l.startsWith(cfg.log.skipped)), 'it says error, not skipped');
    r = rig({ held: 1, env: { MAINTENANCE_FLAG: '--apply', MAINTENANCE_MAX_RETRIES: '0', CLOUD_RUN_TASK_ATTEMPT: '0' } });
    r.runStep = async () => { throw new Error('step exploded'); };
    eq(await r.run(['--mode=daily']), 1, 'an exception in the work exits non-zero');
    ok(r.logs.includes(cfg.markers.failed), 'and still prints the failed marker');

    // usage and config validation fail loudly
    r = rig();
    eq(await r.run(['--mode=nope']), 2, 'unknown mode exits 2');
    assert.throws(() => validateConfig({ modes: { x: { steps: ['ghost'] } }, steps: {}, task_timeout_s: 9, work_budget_s: 1 }), /unknown step ghost/); passed++;
    assert.throws(() => validateConfig({ modes: {}, steps: {}, task_timeout_s: 900, work_budget_s: 900 }), /task_timeout_s must be larger/); passed++;

    // a new step joins by a config row only (refresh_link_snapshots from the guest-grouped-view branch)
    const cfg2 = JSON.parse(JSON.stringify(cfg));
    cfg2.steps.refresh_link_snapshots = { script: 'scripts/refresh_link_snapshots.js', apply_flag: true };
    cfg2.modes.daily.steps.push('refresh_link_snapshots');
    r = rig({ env: { MAINTENANCE_FLAG: '--apply' } });
    await r.run(['--mode=daily'], validateConfig(cfg2));
    eq(r.steps[r.steps.length - 1].script, 'scripts/refresh_link_snapshots.js', 'a config row adds a step with no code change');

    console.log(`verify_maintenance_run: ${passed} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
