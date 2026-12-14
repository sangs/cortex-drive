'use strict';
/**
 * System One provider comparison harness (design documents/architecture/system-one-routing-design-2026-11-30.md §7,
 * task S1-6). Runs any registered provider (providers/index.js) on the same labelled questions and reports, per
 * provider: per-mode precision / recall / exact, mode accuracy, ECE with a reliability table, escalation rate, latency
 * p50 / p95, input tokens and cost per question; and exact McNemar of every provider against the first one.
 * Built, NOT wired into the gateway (D-13). Free providers run offline; a paid provider refuses without its guards.
 *
 *   node tests/routing_eval/provider_compare.js --providers routing_v2,own [--set eval|round2|round3] [--limit N]
 *        [--json out.json] [--dry-run] [--delex on|off] [--allow-paid] [--allow-names-egress] [--max-cost USD] [--rows]
 *        [--own-model f] [--own-embeddings f] [--jev-model jev-1.14.0]
 *
 * --dry-run calls nothing: prints question count and the estimated cost of each paid provider.
 * The first provider is the baseline for McNemar. Round 3 is a DRAFT until the owner reviews the labels.
 */
const fs = require('fs');
const path = require('path');
const M = require('./provider_metrics.js');
const { confidenceRule, checkOutput, CONFIG } = require('../../utils/system_one.js');

const SETS = Object.freeze({
    eval: { file: 'routing_eval_set.json', pick: j => j.cases },
    round2: { file: 'heldout_round2_set.json', pick: j => j.routing },
    round3: { file: 'heldout_round3_draft.json', pick: j => j.cases, draft: true },
});
/** Evaluation labels that System One folds into one of its six modes (design §2: small talk is out of scope here). */
const MODE_MAP = Object.freeze({ small_talk: 'out_of_scope', overview: 'discovery' });
// R4-Q1 (D-58, owner 2026-12-14): clarify is answered by asking the user, so its domains are not scored.
const NO_DOMAIN_MODES = new Set(['discovery', 'out_of_scope', 'clarify']);
const BRIDGE = 'bridge';
const CHARS_PER_TOKEN = 4;

const mapMode = m => MODE_MAP[m] || m;
const sameSet = (a, b) => [...a].sort().join() === [...b].sort().join();

/** Provider output → mapped modes; null when malformed. */
function normalise(out) {
    if (!out || !out.mode) return null;
    const mode = {};
    for (const [k, p] of Object.entries(out.mode)) mode[mapMode(k)] = (mode[mapMode(k)] || 0) + p;
    return checkOutput({ ...out, mode, domains: out.domains || {} });
}

/**
 * @param {Array<object>} providers  prepared instances { name, decide(item), price_per_million_input_tokens, scores_domains? }
 * @param {Array<{id,q,text,mode,domains}>} items
 * @param {{now?: Function, cfg?: object}} [opts]
 */
async function compare(providers, items, opts = {}) {
    const now = opts.now || (() => performance.now());
    const cfg = opts.cfg || CONFIG;
    const results = [];
    for (const prov of providers) {
        const rows = [];
        let errors = 0, firstError = null, tokens = 0, escalated = 0;
        const latencies = [];
        for (const it of items) {
            const want = mapMode(it.mode);
            const t0 = now();
            let out = null;
            try { out = normalise(await prov.decide(it)); if (!out) throw new Error('malformed provider output'); }
            catch (e) { errors++; firstError = firstError || e.message; }
            latencies.push(now() - t0);
            if (!out) { rows.push({ id: it.id, want, got: null, conf: 0, exact: false }); continue; }
            const v = confidenceRule(out, cfg);
            if (v.action !== 'accept') escalated++;
            const used = Number.isFinite(out.input_tokens) ? out.input_tokens
                : prov.price_per_million_input_tokens > 0 ? Math.ceil(String(it.text || it.q).length / CHARS_PER_TOKEN) : 0;
            tokens += used;
            const domainsScored = prov.scores_domains !== false && !NO_DOMAIN_MODES.has(want);
            const exact = v.mode === want && (!domainsScored || sameSet(v.domains, it.domains || []));
            rows.push({ id: it.id, want, got: v.mode, conf: v.top_p, exact, accepted: v.action === 'accept',
                        want_domains: it.domains || [], got_domains: v.domains || [],
                        mode_p: out.mode, domain_p: out.domains });   // label ids and probabilities only, no question text (for threshold fitting)
        }
        const scored = rows.filter(r => r.got !== null);
        const accepted = rows.filter(r => r.accepted);
        const cost = M.costUsd(tokens, prov.price_per_million_input_tokens || 0);
        const bridgeRows = rows.map(r => ({ ...r, want: r.want === BRIDGE ? BRIDGE : 'other', got: r.got === BRIDGE ? BRIDGE : 'other' }));
        results.push({
            name: prov.name, model_version: prov.model_version || null, n: items.length, errors, first_error: firstError,
            scores_domains: prov.scores_domains !== false,
            exact: rows.filter(r => r.exact).length / items.length,
            mode_accuracy: rows.filter(r => r.got === r.want).length / items.length,
            bridge_vs_other_accuracy: bridgeRows.filter(r => r.got === r.want).length / items.length,
            per_mode: M.perMode(scored, cfg.modes),
            calibration: M.ece(scored),
            escalation_rate: escalated / items.length,
            accepted_exact: accepted.length ? accepted.filter(r => r.exact).length / accepted.length : null,
            latency_ms: { p50: M.percentile(latencies, 50), p95: M.percentile(latencies, 95) },
            input_tokens: tokens, cost_usd: cost, cost_per_question_usd: cost / items.length,
            _rows: rows,
        });
    }
    const baseline = results[0];
    const mcnemar = results.slice(1).map(r => ({
        baseline: baseline.name, other: r.name,
        exact: M.mcnemar(baseline._rows.map(x => x.exact), r._rows.map(x => x.exact)),
        bridge: M.mcnemar(baseline._rows.map(x => x.got === x.want), r._rows.map(x => x.got === x.want)),
    }));
    // keepRows (job mode, --rows): per-item table {id,want,got,conf,exact,accepted} (label ids only, never question text)
    for (const r of results) { if (opts.keepRows) r.rows = r._rows; delete r._rows; }
    return { n: items.length, providers: results, mcnemar };
}

const pct = x => (x === null || x === undefined ? '  n/a' : `${(100 * x).toFixed(1)}%`);

function print(report) {
    console.log(`\n=== provider comparison: ${report.n} questions ===`);
    for (const r of report.providers) {
        console.log(`\n-- ${r.name} (${r.model_version}) --  errors ${r.errors}${r.first_error ? ` (first: ${r.first_error})` : ''}`);
        console.log(`exact ${pct(r.exact)}${r.scores_domains ? '' : ' (mode only, domains not scored)'}   mode ${pct(r.mode_accuracy)}   bridge-vs-other ${pct(r.bridge_vs_other_accuracy)}   escalation ${pct(r.escalation_rate)}   accepted-exact ${pct(r.accepted_exact)}`);
        console.log(`latency p50 ${r.latency_ms.p50 === null ? 'n/a' : r.latency_ms.p50.toFixed(1)} ms, p95 ${r.latency_ms.p95 === null ? 'n/a' : r.latency_ms.p95.toFixed(1)} ms   tokens ${r.input_tokens}   cost USD ${r.cost_usd.toFixed(5)} (USD ${(r.cost_per_question_usd * 1000).toFixed(4)} per 1k questions)`);
        console.log(`ECE ${r.calibration.ece === null ? 'n/a' : r.calibration.ece.toFixed(3)} (design target <= 0.05)`);
        for (const b of r.calibration.table) console.log(`   conf ${b.lo.toFixed(1)}-${b.hi.toFixed(1)}  n ${String(b.n).padStart(4)}  mean conf ${b.conf.toFixed(2)}  accuracy ${b.acc.toFixed(2)}`);
        console.log('   mode          n  precision  recall  exact');
        for (const [m, s] of Object.entries(r.per_mode)) console.log(`   ${m.padEnd(12)} ${String(s.n).padStart(3)}  ${pct(s.precision).padStart(8)}  ${pct(s.recall).padStart(6)}  ${pct(s.exact).padStart(6)}`);
    }
    for (const t of report.mcnemar) {
        console.log(`\nMcNemar ${t.baseline} vs ${t.other}: exact discordant ${t.exact.b}/${t.exact.c}, p = ${t.exact.p.toFixed(4)}; mode discordant ${t.bridge.b}/${t.bridge.c}, p = ${t.bridge.p.toFixed(4)} (p < 0.05 = real difference)`);
    }
}

function loadItems(setName, limit) {
    const s = SETS[setName];
    if (!s) throw new Error(`unknown --set "${setName}" (${Object.keys(SETS).join(', ')})`);
    const file = path.join(__dirname, s.file);
    if (!fs.existsSync(file)) throw new Error(`set file missing: ${s.file}`);
    const items = s.pick(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (s.draft) console.log(`NOTE: ${setName} is a DRAFT; labels await owner review (D-53).`);
    return Number.isInteger(limit) ? items.slice(0, limit) : items;
}

function parseArgs(argv) {
    const get = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
    const num = n => (get(n) === undefined ? undefined : Number(get(n)));
    return {
        providers: get('--providers', 'routing_v2').split(',').filter(Boolean), set: get('--set', 'eval'), limit: num('--limit'),
        json: get('--json'), dryRun: argv.includes('--dry-run'), delex: get('--delex', 'on'),
        allowPaid: argv.includes('--allow-paid'), allowNamesEgress: argv.includes('--allow-names-egress'),
        rows: argv.includes('--rows'), maxCost: num('--max-cost'), ownModel: get('--own-model'), ownEmbeddings: get('--own-embeddings'), jevModel: get('--jev-model'),
    };
}

async function main(argv = process.argv.slice(2), env = process.env) {
    const o = parseArgs(argv);
    const { REGISTRY } = require('./providers/index.js');
    for (const n of o.providers) if (!REGISTRY[n]) throw new Error(`unknown provider "${n}" (${Object.keys(REGISTRY).join(', ')})`);
    const { delexItems } = require('./delex_items.js');
    const items = delexItems(loadItems(o.set, o.limit));
    if (o.dryRun) {
        console.log(`${items.length} questions from set "${o.set}"`);
        for (const n of o.providers) {
            const p = REGISTRY[n];
            const tokens = p.estimateTokens ? items.reduce((a, it) => a + p.estimateTokens(o.delex === 'off' ? it.q : it.text), 0) : 0;
            const price = p.price_per_million_input_tokens || 0;
            console.log(`  ${n}: ${p.paid ? 'PAID' : 'free'}, ~${tokens} input tokens, ~USD ${M.costUsd(tokens, price).toFixed(4)}`);
        }
        return null;
    }
    const prepared = [];
    for (const n of o.providers) prepared.push(await REGISTRY[n].prepare(o, env));
    const report = await compare(prepared, items, { keepRows: o.rows });
    print(report);
    if (o.json) fs.writeFileSync(o.json, JSON.stringify(report, null, 1));
    return report;
}

module.exports = { compare, normalise, mapMode, parseArgs, main, SETS, MODE_MAP };

if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
