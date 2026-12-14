'use strict';
/**
 * Provider comparison harness (S1-6), round-3 draft (S1-4) and own classifier (S1-5). Offline: fake providers, a fake
 * fetch, synthetic vectors. No network, no key read from the real environment. Run: node tests/verify_provider_compare.js
 */
process.env.ENABLE_DOCUMENT_DOMAIN = 'true';
process.env.LOG_EVENT_STRICT = '1';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const M = require('./routing_eval/provider_metrics.js');
const { compare, main } = require('./routing_eval/provider_compare.js');
const { REGISTRY } = require('./routing_eval/providers/index.js');
const jev = require('./routing_eval/providers/jev.js');
const own = require('./routing_eval/own/system_one_own.js');
const emb = require('./routing_eval/own/compute_embeddings.js');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };
const near = (a, b, m) => { assert.ok(Math.abs(a - b) < 1e-9, `${m}: ${a} vs ${b}`); passed++; };
const rejects = async (fn, re, m) => { await assert.rejects(fn, re, m); passed++; };

const FAKE_KEY = 'unit-test-key-not-real';
const ITEMS = [
    { id: 'a', q: 'q a', text: 'q a', mode: 'single', domains: ['podcast'] },
    { id: 'b', q: 'q b', text: 'q b', mode: 'cross', domains: ['career', 'podcast'] },
    { id: 'c', q: 'q c', text: 'q c', mode: 'bridge', domains: ['career', 'podcast'] },
    { id: 'd', q: 'q d', text: 'q d', mode: 'small_talk', domains: [] },
];
const byId = Object.fromEntries(ITEMS.map(i => [i.id, i]));
const certain = (mode, domains) => ({ mode: { [mode]: 1 }, domains: Object.fromEntries(domains.map(d => [d, 1])) });
const perfect = { name: 'perfect', price_per_million_input_tokens: 0, async decide(it) { return certain(it.mode, it.domains); } };
const wrongBridge = { name: 'wrongBridge', price_per_million_input_tokens: 1, async decide(it) {
    return { ...(it.id === 'c' ? certain('single', ['career']) : certain(it.mode, it.domains)), input_tokens: 500000 }; } };
const flaky = { name: 'flaky', price_per_million_input_tokens: 0, async decide(it) { if (it.id === 'a') throw new Error('boom'); return certain(it.mode, it.domains); } };

(async () => {
    // ── Metrics ─────────────────────────────────────────────────────────────────────────────
    eq(M.percentile([5, 1, 3, 2, 4], 50), 3, 'p50');
    eq(M.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10, 'p95 nearest rank');
    eq(M.percentile([], 50), null, 'empty percentile');
    near(M.mcnemarExact(0, 5).p, 0.0625, 'McNemar 0/5');
    near(M.mcnemarExact(1, 9).p, 2 * 11 / 1024, 'McNemar 1/9');
    near(M.mcnemarExact(0, 0).p, 1, 'McNemar no discordance');
    near(M.mcnemarExact(7, 7).p, 1, 'McNemar balanced capped at 1');
    eq(M.mcnemar([true, true, false, false], [true, false, true, true]).b, 1, 'McNemar b');
    assert.throws(() => M.mcnemar([true], []), /aligned/); passed++;
    const cal = M.ece([{ conf: 0.95, got: 'a', want: 'a' }, { conf: 0.95, got: 'a', want: 'b' }]);
    near(cal.ece, 0.45, 'ECE overconfident');
    near(M.ece([{ conf: 1, got: 'a', want: 'a' }]).ece, 0, 'ECE perfect');
    near(M.costUsd(2e6, 0.042), 0.084, 'cost');

    // ── Comparison ──────────────────────────────────────────────────────────────────────────
    let t = 0;
    const clock = () => (t += 10);
    const r = await compare([perfect, wrongBridge, flaky], ITEMS, { now: clock });
    const [p, w, f] = r.providers;
    eq([p.exact, p.mode_accuracy, p.errors], [1, 1, 0], 'perfect provider');
    eq(w.exact, 0.75, 'one wrong of four');
    eq(w.per_mode.bridge.recall, 0, 'bridge missed');
    eq(w.per_mode.single.precision, 0.5, 'single over-predicted once');
    near(w.bridge_vs_other_accuracy, 0.75, 'bridge-vs-other');
    eq(w.input_tokens, 2000000, 'tokens: as reported by the provider');
    near(w.cost_usd, 2, 'cost from price and tokens');
    near(w.cost_per_question_usd, 0.5, 'cost per question');
    eq([f.errors, f.first_error, f.exact], [1, 'boom', 0.75], 'a failing call counts as wrong and is reported');
    eq(p.latency_ms.p50, 10, 'latency from the injected clock');
    eq(r.mcnemar.length, 2, 'McNemar against the first provider');
    eq([r.mcnemar[0].exact.b, r.mcnemar[0].exact.c], [1, 0], 'discordant pairs');
    // mapped labels: small_talk is scored as out_of_scope, with no domain scoring
    eq(w.per_mode.out_of_scope.recall, 1, 'small_talk folds into out_of_scope');
    // a provider that cannot score domains is compared on mode only
    const modeOnly = { name: 'modeOnly', scores_domains: false, price_per_million_input_tokens: 0, async decide(it) { return { mode: { [it.mode === 'small_talk' ? 'out_of_scope' : it.mode]: 1 }, domains: {} }; } };
    const m = (await compare([modeOnly], ITEMS)).providers[0];
    eq(m.exact, 1, 'mode-only provider is exact on modes');
    // malformed output
    const bad = { name: 'bad', async decide() { return { mode: { nonsense: 1 }, domains: {} }; } };
    eq((await compare([bad], ITEMS)).providers[0].errors, 4, 'unknown mode is an error, never a silent default');

    // ── Registry and the routing v2 baseline ─────────────────────────────────────────────────
    eq(Object.keys(REGISTRY).sort(), ['jev', 'own', 'routing_v2'], 'registry rows');
    eq([REGISTRY.jev.paid, REGISTRY.routing_v2.paid, REGISTRY.own.paid], [true, false, false], 'only jev is paid');
    const v2 = await REGISTRY.routing_v2.prepare();
    const live = await compare([v2], [{ id: 'x', q: 'Hello', text: 'Hello', mode: 'small_talk', domains: [] }]);
    eq(live.providers[0].errors, 0, 'routing v2 baseline runs offline');

    // ── Jev guard: paid, key, names ──────────────────────────────────────────────────────────
    await rejects(() => jev.prepare({}, { TYPESAFE_API_KEY: FAKE_KEY }), /--allow-paid/, 'refuses without --allow-paid');
    await rejects(() => jev.prepare({ allowPaid: true }, {}), /TYPESAFE_API_KEY/, 'refuses without the key');
    await rejects(() => jev.prepare({ allowPaid: true, delex: 'off' }, { TYPESAFE_API_KEY: FAKE_KEY }), /allow-names-egress/, 'names need their own approval');
    await rejects(() => main(['--providers', 'jev', '--limit', '2'], {}), /--allow-paid/, 'CLI refuses a paid provider by default');
    await rejects(() => main(['--providers', 'nope'], {}), /unknown provider/, 'unknown provider is loud');
    const body = jev.buildRequest('How did {person} influence {title}?');
    eq(Object.keys(body.questions).sort(), ['domain_career', 'domain_document', 'domain_podcast', 'domain_website', 'mode'], 'one choice + one yes/no per domain');
    ok(!JSON.stringify(body).includes(FAKE_KEY), 'request body carries no credential');
    const answer = (mode, tokens = 40) => ({ ok: true, status: 200, async json() { return {
        model: 'jev-1.14.0', usage: { input_tokens: tokens, output_tokens: 3 },
        answers: { mode: { type: 'choice', choice: mode, confidence: 0.9, probabilities: { single: 0.9, cross: 0.02, bridge: 0.02, clarify: 0.02, discovery: 0.02, out_of_scope: 0.02 } },
                   domain_career: { type: 'noul', noul: 0.1 }, domain_podcast: { type: 'noul', noul: 0.9 }, domain_website: { type: 'noul', noul: 0.1 }, domain_document: { type: 'noul', noul: 0.1 } } }; } });
    const calls = [];
    const fakeFetch = async (url, init) => { calls.push({ url, init }); return answer('single'); };
    const J = await jev.prepare({ allowPaid: true, fetch: fakeFetch, delex: 'on' }, { TYPESAFE_API_KEY: FAKE_KEY });
    const jr = await compare([J], [{ id: 'j', q: 'Which episodes cover kafka?', text: 'Which {kind:podcast} cover {topic}?', mode: 'single', domains: ['podcast'] }]);
    eq(jr.providers[0].exact, 1, 'Jev answer parsed into a route');
    eq(calls[0].url, 'https://api.typesafe.ai/v1/systemone', 'documented endpoint');
    eq(calls[0].init.headers.Authorization, `Bearer ${FAKE_KEY}`, 'key goes only in the Authorization header');
    ok(JSON.parse(calls[0].init.body).state === 'Which {kind:podcast} cover {topic}?', 'delexicalised text is what is sent');
    ok(!JSON.stringify(jr).includes(FAKE_KEY), 'report never contains the key');
    eq(jr.providers[0].input_tokens, 40, 'billed tokens come from the response');
    const N = await jev.prepare({ allowPaid: true, allowNamesEgress: true, delex: 'off', fetch: fakeFetch }, { TYPESAFE_API_KEY: FAKE_KEY });
    await compare([N], [{ id: 'j', q: 'RAW QUESTION', text: 'masked', mode: 'single', domains: ['podcast'] }]);
    eq(JSON.parse(calls[1].init.body).state, 'RAW QUESTION', 'names variant sends the raw question only when approved');
    const C = await jev.prepare({ allowPaid: true, fetch: fakeFetch, maxCost: 0.00001 }, { TYPESAFE_API_KEY: FAKE_KEY });
    eq((await compare([C], [ITEMS[0]])).providers[0].errors, 1, 'cost ceiling stops the run');
    const http500 = await jev.prepare({ allowPaid: true, fetch: async () => ({ ok: false, status: 500 }) }, { TYPESAFE_API_KEY: FAKE_KEY });
    eq((await compare([http500], [ITEMS[0]])).providers[0].first_error, 'jev: HTTP 500', 'HTTP error never echoes headers or body');
    assert.throws(() => jev.parseResponse({ answers: {} }), /malformed/); passed++;

    // ── Own classifier on synthetic vectors ──────────────────────────────────────────────────
    const modes = ['single', 'cross', 'bridge'];
    const unit = (k, jitter) => { const v = [0, 0, 0]; v[k] = 1; v[(k + 1) % 3] = jitter; return v; };
    const examples = [];
    for (let i = 0; i < 30; i++) modes.forEach((mm, k) => examples.push({ x: unit(k, (i % 5) / 20), y: mm }));
    const model = own.train(examples, modes);
    eq(Object.keys(own.predict(model, [1, 0, 0]).mode), modes, 'prediction covers every mode');
    ok(own.predict(model, [1, 0.1, 0]).mode.single > 0.5, 'learns the first class');
    ok(own.predict(model, [0.1, 0, 1]).mode.bridge > 0.5, 'learns the third class');
    near(Object.values(own.predict(model, [0, 1, 0]).mode).reduce((a, b) => a + b, 0), 1, 'probabilities sum to 1');
    assert.throws(() => own.train(examples.filter(e => e.y !== 'bridge'), modes), /no examples/); passed++;
    assert.throws(() => own.predict(model, [1, 0]), /expects 3/); passed++;
    const emap = own.loadEmbeddings({ model: 'fake', dim: 3, vectors: { known: [1, 0, 0] } });
    const prov = own.createProvider(model, emap);
    ok((await prov.decide({ text: 'known' })).mode.single > 0.5, 'provider uses the precomputed vector');
    await rejects(() => prov.decide({ text: 'unknown' }), /no precomputed embedding/, 'a missing vector is never embedded on the fly');
    assert.throws(() => own.loadEmbeddings({ dim: 3, vectors: { x: [1] } }), /bad vector/); passed++;
    await rejects(() => REGISTRY.own.prepare({ ownModel: '/nonexistent/m.json' }), /not found/, 'own provider fails loudly before its files exist');

    // ── Embeddings plan (dry, no call) ───────────────────────────────────────────────────────
    eq(emb.expandKinds('Which {kind} cover {topic}?').length, 4, 'a kind placeholder expands into each typed form');
    eq(emb.expandKinds('No kind here'), ['No kind here'], 'no placeholder, no expansion');
    ok(emb.collectTexts().length > 300, 'collects drafts and evaluation questions');
    const texts = emb.collectTexts();
    ok(texts.every(x => !/Sangeetha|Ramadurai/i.test(x)), 'no owner name in the text to embed (delexicalised)');
    const posted = [];
    const v = await emb.embed(['a', 'b'], 'k', async (u, init) => { posted.push(JSON.parse(init.body)); return { ok: true, async json() { return { data: [{ embedding: [1] }, { embedding: [2] }] }; } }; });
    eq([v.a, v.b, posted[0].model], [[1], [2], 'text-embedding-3-small'], 'embedding request shape');

    // ── Round 3 draft ────────────────────────────────────────────────────────────────────────
    const r3 = JSON.parse(fs.readFileSync(path.join(__dirname, 'routing_eval', 'heldout_round3_draft.json'), 'utf8'));
    const six = ['single', 'cross', 'bridge', 'clarify', 'discovery', 'out_of_scope'];
    for (const mode of six) ok(r3.cases.filter(c => c.mode === mode).length >= 60, `round 3 has >= 60 ${mode}`);
    ok(r3.cases.filter(c => c.mode === 'bridge').length >= 72, 'round 3 has >= 72 bridge (design §7.2)');
    ok(r3.cases.filter(c => c.mode !== 'bridge').length >= 72, 'round 3 has >= 72 non-bridge');
    ok(r3.cases.every(c => c.status === 'draft — needs owner review'), 'every entry awaits owner review');
    eq(new Set(r3.cases.map(c => c.id)).size, r3.cases.length, 'unique ids');
    eq(new Set(r3.cases.map(c => c.q.toLowerCase())).size, r3.cases.length, 'unique questions');
    const used = new Set([...require('./routing_eval/routing_eval_set.json').cases.map(c => c.q), ...require('./routing_eval/system_one_label_drafts.json').cases.map(c => c.q),
        ...require('./routing_eval/heldout_round2_set.json').routing.map(c => c.q)].map(x => x.toLowerCase()));
    ok(r3.cases.every(c => !used.has(c.q.toLowerCase())), 'round 3 shares no question with evaluation, training or round 2');
    ok(r3.cases.every(c => six.includes(c.mode) && Array.isArray(c.domains)), 'valid modes and domain lists');
    ok(r3.cases.every(c => !/Sangeetha|Ramadurai/i.test(c.q)), 'no personal names');

    console.log(`provider comparison: ${passed} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
