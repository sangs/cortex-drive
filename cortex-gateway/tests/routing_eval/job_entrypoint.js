'use strict';
/**
 * Entrypoint of the Cloud Run job `cortex-eval-runner` (design documents/architecture/eval-runner-job-design-2026-12-14.md,
 * revision 2 + review 2 B2-B6). Runs ONE paid evaluation preset and reports to Cloud Logging only (owner 2026-12-14).
 *
 *  - Refuses any command-line argument: the preset is the EVAL_PRESET env set by the owner's deploy, read from
 *    config/eval_presets.json (fixed arguments and cost ceiling are data there). Overrides need run.jobs.runWithOverrides,
 *    which the agent identity does not hold (and is denied).
 *  - Checks the running image digest (Cloud Run Admin API, this execution's template) against EXPECTED_DIGEST before any
 *    paid call; an unresolvable or different digest refuses the run.
 *  - Gives the harness only the *_EVAL keys the preset names, mapped to the variable the harness reads, plus a fixed
 *    minimal environment. The harness's stdout/stderr are never forwarded.
 *  - Logs JSON lines (one object per line; Cloud Run turns them into jsonPayload) with a fixed, whitelisted schema:
 *    run_id, preset, cost, digest, metrics; per-item tables (label ids only) are split under max_log_line_bytes.
 *    Keys, headers, response bodies and question text are never logged; every line is scanned for the key values before it
 *    is written and a hit aborts the run with a content-free "redaction failure" line.
 * Exit codes: 0 ok, 2 refused (bad argv/preset/secret/digest/cost), 1 run failed.
 * Offline test: tests/verify_eval_entrypoint.js.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const APP_DIR = path.join(__dirname, '..', '..');
const PRESETS_PATH = path.join(APP_DIR, 'config', 'eval_presets.json');
const TAG = 'EVAL';
const EXIT = Object.freeze({ OK: 0, FAILED: 1, REFUSED: 2 });
const DIGEST_RE = /sha256:[0-9a-f]{64}/;
const SAFE_STRING_RE = /^[A-Za-z0-9._:\- ]{0,64}$/;       // ids, model names, mode names; no free text
const SECRET_LIKE_RE = /(sk-[A-Za-z0-9]|bearer\s|authorization|api[_-]?key|secret)/i;
const MIN_SECRET_LEN = 8;                                  // shorter values are not scanned for (would match anything)
const ESTIMATE_PRICE_PER_MILLION = { embeddings: 0.02 };   // fallback only; the estimator reads the harness's own constant

class Refusal extends Error { constructor(msg) { super(msg); this.name = 'Refusal'; } }

const loadPresets = (file = PRESETS_PATH) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Typed whitelist copy: unknown keys dropped, wrong types -> null, free-looking strings -> throws (never logged). */
function pick(value, spec, where = 'report') {
    if (spec === 'num') return typeof value === 'number' && Number.isFinite(value) ? value : null;
    if (spec === 'bool') return typeof value === 'boolean' ? value : null;
    if (spec === 'str') {
        if (value === null || value === undefined) return null;
        if (typeof value !== 'string' || !SAFE_STRING_RE.test(value) || SECRET_LIKE_RE.test(value)) throw new Refusal(`unsafe string at ${where}`);
        return value;
    }
    if (Array.isArray(spec)) return Array.isArray(value) ? value.map((v, i) => pick(v, spec[0], `${where}[${i}]`)) : [];
    if (spec && spec['*']) {            // map with safe keys
        const out = {};
        for (const [k, v] of Object.entries(value && typeof value === 'object' ? value : {})) {
            pick(k, 'str', `${where}.<key>`);
            out[k] = pick(v, spec['*'], `${where}.${k}`);
        }
        return out;
    }
    const out = {};
    for (const [k, s] of Object.entries(spec)) out[k] = pick(value ? value[k] : undefined, s, `${where}.${k}`);
    return out;
}

const SPLIT = { b: 'num', c: 'num', p: 'num' };
const PROVIDER_SPEC = {
    name: 'str', model_version: 'str', n: 'num', errors: 'num', scores_domains: 'bool',
    exact: 'num', mode_accuracy: 'num', bridge_vs_other_accuracy: 'num', escalation_rate: 'num', accepted_exact: 'num',
    per_mode: { '*': { n: 'num', tp: 'num', fp: 'num', fn: 'num', precision: 'num', recall: 'num', exact: 'num' } },
    calibration: { ece: 'num', table: [{ lo: 'num', hi: 'num', n: 'num', conf: 'num', acc: 'num' }] },
    latency_ms: { p50: 'num', p95: 'num' },
    input_tokens: 'num', cost_usd: 'num', cost_per_question_usd: 'num',
};
const ROW_SPEC = { id: 'str', want: 'str', got: 'str', conf: 'num', exact: 'bool', accepted: 'bool' };
const MCNEMAR_SPEC = { baseline: 'str', other: 'str', exact: SPLIT, bridge: SPLIT };

/** { metrics (no rows), tables: [{provider, rows}], cost_usd } from a provider_compare JSON report. */
function summariseReport(report) {
    const providers = (report && Array.isArray(report.providers)) ? report.providers : [];
    const metrics = { n: pick(report && report.n, 'num'), providers: providers.map(p => pick(p, PROVIDER_SPEC)), mcnemar: pick(report && report.mcnemar, [MCNEMAR_SPEC]) };
    const tables = providers.filter(p => Array.isArray(p.rows)).map(p => ({ provider: pick(p.name, 'str'), rows: pick(p.rows, [ROW_SPEC]) }));
    return { metrics, tables, cost_usd: metrics.providers.reduce((a, p) => a + (p.cost_usd || 0), 0) };
}

/** Splits rows into chunks whose JSON line stays under maxBytes (header overhead included). */
function chunkRows(rows, header, maxBytes) {
    const overhead = Buffer.byteLength(JSON.stringify({ ...header, part: 9999, parts: 9999, rows: [] }));
    const chunks = [];
    let cur = [], size = overhead;
    for (const r of rows) {
        const len = Buffer.byteLength(JSON.stringify(r)) + 1;
        if (cur.length && size + len > maxBytes) { chunks.push(cur); cur = []; size = overhead; }
        cur.push(r); size += len;
    }
    if (cur.length || !chunks.length) chunks.push(cur);
    return chunks;
}

/** Writes one JSON line; throws RedactionFailure content-free if a secret value appears in it. */
function makeEmitter(sink, secrets) {
    const needles = secrets.filter(s => typeof s === 'string' && s.length >= MIN_SECRET_LEN);
    return function emit(severity, event, fields) {
        const line = JSON.stringify({ severity, message: `[${TAG}] ${event}`, tag: TAG, event, ...fields });
        if (needles.some(n => line.includes(n))) {
            sink(JSON.stringify({ severity: 'ERROR', message: `[${TAG}] redaction_failure`, tag: TAG, event: 'eval.redaction_failure', run_id: fields.run_id }));
            throw new Refusal('redaction failure: a secret value would have been logged');
        }
        sink(line);
    };
}

/** Short, single-line harness error text, or a fixed marker when it could carry a secret. */
function safeText(text, secrets) {
    const t = String(text || '').split('\n').find(l => l.trim()) || '';
    if (SECRET_LIKE_RE.test(t) || secrets.some(s => s && s.length >= MIN_SECRET_LEN && t.includes(s))) return '[withheld]';
    return t.slice(0, 200);
}

/** Digest of the image this execution runs, from the Cloud Run Admin API (needs run.executions.get on the job). */
async function resolveRunningDigest(env, doFetch = globalThis.fetch) {
    const need = ['EVAL_PROJECT_ID', 'EVAL_REGION', 'CLOUD_RUN_JOB', 'CLOUD_RUN_EXECUTION'];
    const missing = need.filter(k => !env[k]);
    if (missing.length) throw new Refusal(`cannot resolve the running image digest: ${missing.join(', ')} not set`);
    const tokenRes = await doFetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } });
    if (!tokenRes.ok) throw new Refusal(`metadata token: HTTP ${tokenRes.status}`);
    const token = (await tokenRes.json()).access_token;
    const url = `https://run.googleapis.com/v2/projects/${env.EVAL_PROJECT_ID}/locations/${env.EVAL_REGION}/jobs/${env.CLOUD_RUN_JOB}/executions/${env.CLOUD_RUN_EXECUTION}`;
    const res = await doFetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Refusal(`executions.get: HTTP ${res.status}`);
    const image = (((await res.json()).template || {}).containers || [])[0]?.image || '';
    const m = DIGEST_RE.exec(image);
    if (!m) throw new Refusal('the running image is not pinned by digest');
    return m[0];
}

const ESTIMATORS = {
    /** Embedding cost from the harness's own text collection and price (no call). */
    embeddings() {
        const e = require('./own/compute_embeddings.js');
        const texts = e.collectTexts();
        const tokens = texts.reduce((a, t) => a + Math.ceil(t.length / 4), 0);
        return tokens * (e.PRICE_PER_MILLION_TOKENS || ESTIMATE_PRICE_PER_MILLION.embeddings) / 1e6;
    },
};

function validatePreset(name, presets) {
    const p = presets.presets && Object.prototype.hasOwnProperty.call(presets.presets, name) ? presets.presets[name] : null;
    if (!p) throw new Refusal(`unknown preset "${String(name).slice(0, 40)}" (known: ${Object.keys(presets.presets || {}).join(', ')})`);
    if (!(p.max_cost_usd > 0)) throw new Refusal(`preset ${name} has no cost ceiling`);
    const flat = (p.steps || []).flatMap(s => s.args || []);
    if (flat.includes('--allow-names-egress') || flat.join(' ').includes('--delex off')) throw new Refusal(`preset ${name} would send names (needs its own reviewed preset)`);
    return p;
}

/**
 * @param {{argv?:string[], env?:object, sink?:Function, spawn?:Function, fetch?:Function, presets?:object, tmpRoot?:string}} io
 * @returns {Promise<number>} exit code
 */
async function main(io = {}) {
    const argv = io.argv || process.argv.slice(2);
    const env = io.env || process.env;
    const sink = io.sink || (l => process.stdout.write(`${l}\n`));
    const spawn = io.spawn || spawnSync;
    const runId = env.CLOUD_RUN_EXECUTION || crypto.randomUUID();
    const preset = env.EVAL_PRESET || '';
    const presets = io.presets || loadPresets();
    let secrets = [];
    let emit = makeEmitter(sink, secrets);
    const tmp = fs.mkdtempSync(path.join(io.tmpRoot || os.tmpdir(), 'eval-'));
    try {
        if (argv.length) throw new Refusal('arguments are not accepted; the preset comes from EVAL_PRESET');
        const p = validatePreset(preset, presets);
        const childEnv = { PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: tmp, ...presets.child_env };
        for (const [harnessVar, mounted] of Object.entries(p.secrets || {})) {
            if (!env[mounted]) throw new Refusal(`required secret variable ${mounted} is not mounted`);
            childEnv[harnessVar] = env[mounted];
            secrets.push(env[mounted]);
        }
        emit = makeEmitter(sink, secrets);
        if (!env.EXPECTED_DIGEST || !DIGEST_RE.test(env.EXPECTED_DIGEST)) throw new Refusal('EXPECTED_DIGEST is not set to a sha256 digest');
        const digest = await resolveRunningDigest(env, io.fetch);
        if (digest !== env.EXPECTED_DIGEST) throw new Refusal(`image digest mismatch (running ${digest.slice(0, 19)}..., expected ${env.EXPECTED_DIGEST.slice(0, 19)}...)`);
        const base = { run_id: runId, preset, digest };
        emit('NOTICE', 'eval.started', { ...base, max_cost_usd: p.max_cost_usd, steps: p.steps.map(s => s.id) });

        let cost = 0, summary = null;
        for (const step of p.steps) {
            if (step.estimate) {
                const est = ESTIMATORS[step.estimate]();
                if (est > p.max_cost_usd) throw new Refusal(`estimated cost USD ${est.toFixed(4)} exceeds the preset ceiling USD ${p.max_cost_usd}`);
                cost += est;
            }
            const reportPath = path.join(tmp, `${step.id}.json`);
            const args = step.args.map(a => a.replace('{max_cost}', String(p.max_cost_usd)).replace('{report}', reportPath).replace('{tmp}', tmp));
            const r = spawn(process.execPath, [path.join(APP_DIR, step.script), ...args], {
                cwd: APP_DIR, env: childEnv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
                timeout: (presets.child_timeout_seconds || 1500) * 1000, stdio: ['ignore', 'pipe', 'pipe'],
            });
            if (r.status !== 0) {
                emit('ERROR', 'eval.step_failed', { ...base, step: step.id, exit_code: r.status, signal: r.signal || null, detail: safeText(r.stderr, secrets) });
                emit('ERROR', 'eval.finished', { ...base, ok: false, cost_usd: cost });
                return EXIT.FAILED;
            }
            if (step.report) {
                summary = summariseReport(JSON.parse(fs.readFileSync(reportPath, 'utf8')));
                cost += summary.cost_usd;
            }
            emit('INFO', 'eval.step_done', { ...base, step: step.id });
        }
        if (summary) {
            emit('NOTICE', 'eval.metrics', { ...base, metrics: summary.metrics });
            for (const t of summary.tables) {
                const header = { ...base, provider: t.provider };
                const chunks = chunkRows(t.rows, { ...header, severity: 'INFO', message: `[${TAG}] eval.items`, tag: TAG, event: 'eval.items' }, presets.max_log_line_bytes || 200000);
                chunks.forEach((rows, i) => emit('INFO', 'eval.items', { ...header, part: i + 1, parts: chunks.length, rows }));
            }
        }
        emit('NOTICE', 'eval.finished', { ...base, ok: true, cost_usd: Math.round(cost * 1e6) / 1e6 });
        return EXIT.OK;
    } catch (e) {
        if (e instanceof Refusal) {
            try { emit('ERROR', 'eval.refused', { run_id: runId, preset: SAFE_STRING_RE.test(preset) ? preset : null, reason: e.message.slice(0, 200) }); } catch (_) { /* already reported */ }
            return EXIT.REFUSED;
        }
        try { emit('ERROR', 'eval.error', { run_id: runId, preset: SAFE_STRING_RE.test(preset) ? preset : null, detail: e.name }); } catch (_) { /* nothing more to say */ }
        return EXIT.FAILED;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

module.exports = { main, summariseReport, chunkRows, makeEmitter, safeText, resolveRunningDigest, validatePreset, loadPresets, Refusal, EXIT, DIGEST_RE };

if (require.main === module) main().then(code => { process.exitCode = code; });
