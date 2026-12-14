'use strict';
/**
 * Evaluation-runner job entrypoint (design eval-runner-job-design-2026-12-14.md, review 2 B4-B6). Offline: fake spawn,
 * fake Cloud Run API, fake key. No network, no real key. Run: node tests/verify_eval_entrypoint.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const E = require('./routing_eval/job_entrypoint.js');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };

const FAKE_KEY = 'fake-eval-key-0123456789-not-real';
const OTHER_KEY = 'other-fake-openai-key-9876543210';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const presets = E.loadPresets();
const BASE_ENV = {
    PATH: '/usr/bin', EVAL_PRESET: 'jev-trial-2', TYPESAFE_API_KEY_EVAL: FAKE_KEY, EXPECTED_DIGEST: DIGEST,
    EVAL_PROJECT_ID: 'p', EVAL_REGION: 'r', CLOUD_RUN_JOB: 'cortex-eval-runner', CLOUD_RUN_EXECUTION: 'exec-1',
    SOME_UNRELATED_SECRET: 'must-not-reach-the-harness',
};

/** Fake metadata server + Cloud Run Admin API returning the given image string. */
const fakeFetch = image => async url => (String(url).includes('metadata.google.internal')
    ? { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) }
    : { ok: true, status: 200, json: async () => ({ template: { containers: [{ image }] } }) });

const row = i => ({ id: `q${i}`, want: 'single', got: 'single', conf: 0.9, exact: true, accepted: true });
const report = (extra = {}) => ({
    n: 2, mcnemar: [{ baseline: 'routing_v2', other: 'jev', exact: { b: 1, c: 2, p: 0.5 }, bridge: { b: 0, c: 0, p: 1 } }],
    providers: [{ name: 'jev', model_version: 'jev-1.14.0', n: 2, errors: 0, scores_domains: true, exact: 0.5, mode_accuracy: 0.5,
        bridge_vs_other_accuracy: 1, escalation_rate: 0, accepted_exact: 0.5, per_mode: { single: { n: 2, tp: 1, fp: 0, fn: 1, precision: 1, recall: 0.5, exact: 0.5 } },
        calibration: { ece: 0.1, table: [{ lo: 0.8, hi: 0.9, n: 2, conf: 0.85, acc: 0.5 }] }, latency_ms: { p50: 1, p95: 2 }, input_tokens: 100,
        cost_usd: 0.0123, cost_per_question_usd: 0.006, rows: [row(1), row(2)], ...extra }],
});

/** Fake child: writes the report to the --json path and records the call. */
function makeSpawn(rep, calls, { status = 0, stderr = '' } = {}) {
    return (cmd, args, opts) => {
        calls.push({ args, env: opts.env });
        const j = args.indexOf('--json');
        if (j >= 0 && status === 0) fs.writeFileSync(args[j + 1], JSON.stringify(rep));
        return { status, stderr, stdout: `harness stdout with ${FAKE_KEY} must never be forwarded` };
    };
}

async function run(overrides = {}) {
    const lines = [], calls = [];
    const code = await E.main({
        argv: [], env: { ...BASE_ENV, ...(overrides.env || {}) }, sink: l => lines.push(l), fetch: fakeFetch(`img@${DIGEST}`),
        spawn: makeSpawn(overrides.report || report(), calls, overrides.spawn), presets, ...(overrides.io || {}),
    });
    return { code, lines, calls, events: lines.map(l => JSON.parse(l)) };
}

(async () => {
    // --- configuration is data and safe
    for (const [name, p] of Object.entries(presets.presets)) {
        ok(p.max_cost_usd > 0 && p.max_cost_usd <= 1, `${name}: cost ceiling set and small`);
        eq(E.validatePreset(name, presets), p, `${name}: valid`);
        for (const s of p.steps) ok(fs.existsSync(path.join(__dirname, '..', s.script)), `${name}/${s.id}: script exists`);
        const flat = p.steps.flatMap(s => s.args).join(' ');
        ok(!flat.includes('--allow-names-egress') && !flat.includes('--delex off'), `${name}: never sends names`);
        ok(Object.values(p.secrets).every(v => v.endsWith('_EVAL')), `${name}: only *_EVAL secrets`);
    }
    eq(Object.keys(presets.presets).sort(), ['compare-eval', 'compare-round3', 'embeddings-round3', 'jev-trial-2'], 'the four presets');

    // --- refusals: nothing paid is called
    let r = await run({ io: { argv: ['--allow-paid'] } });
    eq(r.code, E.EXIT.REFUSED, 'any argv is refused'); eq(r.calls.length, 0, 'no harness started');
    r = await run({ env: { EVAL_PRESET: 'not-a-preset' } });
    eq(r.code, E.EXIT.REFUSED, 'unknown preset refused'); eq(r.calls.length, 0, 'no harness');
    r = await run({ env: { EVAL_PRESET: '' } });
    eq(r.code, E.EXIT.REFUSED, 'missing preset refused');
    r = await run({ env: { TYPESAFE_API_KEY_EVAL: '' } });
    eq(r.code, E.EXIT.REFUSED, 'missing key refused'); ok(r.lines.join('').includes('TYPESAFE_API_KEY_EVAL'), 'names the variable');
    r = await run({ env: { EXPECTED_DIGEST: `sha256:${'b'.repeat(64)}` } });
    eq(r.code, E.EXIT.REFUSED, 'digest mismatch refused'); eq(r.calls.length, 0, 'no harness on mismatch');
    r = await run({ env: { EXPECTED_DIGEST: '' } });
    eq(r.code, E.EXIT.REFUSED, 'no expected digest refused');
    r = await run({ io: { fetch: fakeFetch('img:latest') } });
    eq(r.code, E.EXIT.REFUSED, 'image not pinned by digest refused');
    r = await run({ env: { CLOUD_RUN_EXECUTION: '' } });
    eq(r.code, E.EXIT.REFUSED, 'digest unresolvable -> fail closed');
    r = await run({ io: { fetch: async () => ({ ok: false, status: 403 }) } });
    eq(r.code, E.EXIT.REFUSED, 'API denied -> fail closed');
    ok(![r].some(x => x.lines.join('').includes(FAKE_KEY)), 'refusal lines carry no key');
    const names = JSON.parse(JSON.stringify(presets));
    names.presets['jev-trial-2'].steps[0].args.push('--allow-names-egress');
    r = await run({ io: { presets: names } });
    eq(r.code, E.EXIT.REFUSED, 'a preset that sends names is refused');
    const cheap = JSON.parse(JSON.stringify(presets));
    cheap.presets['embeddings-round3'].max_cost_usd = 1e-9;
    r = await run({ env: { EVAL_PRESET: 'embeddings-round3', OPENAI_API_KEY_EVAL: OTHER_KEY }, io: { presets: cheap } });
    eq(r.code, E.EXIT.REFUSED, 'estimate above the ceiling refused'); eq(r.calls.length, 0, 'no paid call');

    // --- happy path: schema, cost, digest, minimal child env
    r = await run();
    eq(r.code, E.EXIT.OK, 'run ok');
    eq(r.events.map(e => e.event), ['eval.started', 'eval.step_done', 'eval.metrics', 'eval.items', 'eval.finished'], 'event sequence');
    for (const e of r.events) { eq(e.run_id, 'exec-1', 'run_id'); eq(e.preset, 'jev-trial-2', 'preset'); eq(e.digest, DIGEST, 'digest'); }
    const fin = r.events.at(-1);
    eq(fin.cost_usd, 0.0123, 'cost logged'); eq(fin.ok, true, 'ok flag');
    eq(r.events[2].metrics.providers[0].exact, 0.5, 'metrics logged');
    eq(r.events[3].rows.length, 2, 'per-item rows');
    const env = r.calls[0].env;
    eq(env.TYPESAFE_API_KEY, FAKE_KEY, 'harness gets the key under its own variable name');
    ok(!('SOME_UNRELATED_SECRET' in env) && !('EXPECTED_DIGEST' in env) && !('TYPESAFE_API_KEY_EVAL' in env), 'child env is minimal');
    ok(r.calls[0].args.includes('--max-cost') && r.calls[0].args[r.calls[0].args.indexOf('--max-cost') + 1] === '0.3', 'preset cost ceiling passed');
    ok(!r.lines.join('\n').includes(FAKE_KEY), 'key never logged');
    ok(!r.lines.join('\n').includes('harness stdout'), 'harness stdout never forwarded');

    // --- redaction (B5): key inside a whitelisted field aborts content-free; unknown fields and question text are dropped
    r = await run({ report: report({ name: FAKE_KEY }) });
    ok(r.code !== E.EXIT.OK, 'a key in a logged field fails the run');
    ok(!r.lines.join('\n').includes(FAKE_KEY), 'key-bearing line is never written');
    r = await run({ report: report({ model_version: `Bearer ${FAKE_KEY}` }) });
    ok(r.code !== E.EXIT.OK && !r.lines.join('\n').includes(FAKE_KEY), 'bearer-looking string rejected');
    r = await run({ report: report({ q: 'Tell me about Sangeetha Ramadurai career', headers: { authorization: FAKE_KEY }, first_error: FAKE_KEY }) });
    eq(r.code, E.EXIT.OK, 'unknown fields are dropped, not fatal');
    ok(!r.lines.join('\n').includes('Sangeetha') && !r.lines.join('\n').includes(FAKE_KEY), 'question text / headers / errors never logged');
    const rep = report(); rep.providers[0].rows[0].q = 'free question text about a person'; rep.providers[0].rows[0].text = 'delexicalised text';
    r = await run({ report: rep });
    ok(!r.lines.join('\n').includes('free question') && !r.lines.join('\n').includes('delexicalised text'), 'per-item rows carry label ids only (B6)');
    r = await run({ spawn: { status: 1, stderr: `Error: request failed with Authorization: Bearer ${FAKE_KEY}` } });
    eq(r.code, E.EXIT.FAILED, 'harness failure -> exit 1');
    ok(!r.lines.join('\n').includes(FAKE_KEY), 'harness stderr with a key is withheld');
    r = await run({ spawn: { status: 1, stderr: 'jev: HTTP 429' } });
    ok(r.lines.join('\n').includes('jev: HTTP 429'), 'a plain harness error is kept for diagnosis');
    eq(E.safeText(`x ${FAKE_KEY}`, [FAKE_KEY]), '[withheld]', 'safeText withholds secrets');

    // --- per-item tables split under the limit (B5: 256 KB entry limit, here 200 KB)
    const big = report(); big.providers[0].rows = Array.from({ length: 9000 }, (_, i) => row(i));
    r = await run({ report: big });
    const items = r.events.filter(e => e.event === 'eval.items');
    ok(items.length > 1, 'large table split into several lines');
    ok(r.lines.every(l => Buffer.byteLength(l) < 200000), 'every line under 200 KB');
    eq(items.reduce((a, e) => a + e.rows.length, 0), 9000, 'no rows lost'); eq(items[0].parts, items.length, 'parts count');
    eq(E.chunkRows([], { a: 1 }, 1000), [[]], 'empty table gives one empty chunk');

    // --- the entrypoint really is argv-free when run as a process
    const { spawnSync } = require('child_process');
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'routing_eval', 'job_entrypoint.js'), '--allow-paid'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    eq(proc.status, E.EXIT.REFUSED, 'process with argv exits 2');
    ok(proc.stdout.includes('arguments are not accepted'), 'says why');

    console.log(`verify_eval_entrypoint: ${passed} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
