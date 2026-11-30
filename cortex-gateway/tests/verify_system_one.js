'use strict';
/**
 * System One routing interface (S1-1) and delexicaliser (S1-2). Design:
 * documents/architecture/system-one-routing-design-2026-11-30.md §2, §2.1.
 * No network: providers are in-memory fakes. Run: node tests/verify_system_one.js (npm test).
 */
process.env.ENABLE_DOCUMENT_DOMAIN = 'true';
process.env.LOG_EVENT_STRICT = '1';
const assert = require('assert');
const s1 = require('../utils/system_one');
const { delexicalise } = require('../utils/delexicalise');
const { buildRoutingLookups } = require('../utils/intent_classifier.js');
const CFG = require('../config/system_one.json');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };
const C = s1.CONFIG;
const cfg = over => ({ ...C, ...over, escalation: { ...C.escalation, ...(over && over.escalation) } });
const modes = top => Object.fromEntries(C.modes.map(m => [m, top[m] || 0]));

(async () => {
    // ── Config ──────────────────────────────────────────────────────────────────────────────
    ok(s1.validateConfig(C), 'shipped config is valid');
    eq(C.provider, 'off', 'provider is off by default (no behaviour change)');
    for (const bad of [{ provider: 'gpt' }, { audience: 'guests' }, { accept: 1.5 }, { min_margin: -0.1 },
                       { timeout_ms: 0 }, { escalation: { bridge: 'guess' } }, { placeholders: { person: '{person}' } }]) {
        assert.throws(() => s1.validateConfig(cfg(bad)), /system_one\.json/, JSON.stringify(bad)); passed++;
    }

    // ── Confidence rule boundaries ──────────────────────────────────────────────────────────
    const rule = (m, d, c = C) => s1.confidenceRule({ mode: modes(m), domains: d }, c);
    let r = rule({ single: C.accept, cross: C.accept - C.min_margin }, { career: 0.9 });
    eq([r.action, r.mode, r.domains], ['accept', 'single', ['career']], 'exactly at accept and min_margin → accept');
    r = rule({ single: C.accept - 0.01, discovery: 0 }, { career: 0.9 });
    eq(r.action, C.escalation.single, 'just under accept → escalation for single');
    r = rule({ bridge: 0.75, cross: 0.6 }, { career: 0.8, podcast: 0.7 });
    eq([r.action, r.mode], [C.escalation.bridge, 'bridge'], 'likely but not clearly ahead → escalation for bridge');
    r = rule({ single: 0.9 }, { career: 0.8, podcast: C.domain_include });
    eq([r.action, r.mode, r.domains], ['cross', 'cross', ['career', 'podcast']], 'single with two likely domains → cross');
    r = rule({ single: 0.9 }, { career: 0.8, podcast: C.domain_include - 0.01 });
    eq(r.domains, ['career'], 'domain just under domain_include is not searched');
    ok(Math.abs(rule({ bridge: 0.8, single: 0.3 }, { career: 1 }).margin - 0.5) < 1e-9, 'margin = top − second');

    // ── Output checks ───────────────────────────────────────────────────────────────────────
    eq(s1.checkOutput({ mode: { single: 0.9 }, domains: { career: 0.8 } }) !== null, true, 'well-formed output accepted');
    eq(s1.checkOutput({ mode: { teleport: 0.9 }, domains: {} }), null, 'unknown mode rejected');
    eq(s1.checkOutput({ mode: { single: 1.2 }, domains: {} }), null, 'probability above 1 rejected');
    eq(s1.checkOutput({ mode: { single: 0.9 }, domains: { mars: 0.5 } }), null, 'unknown domain rejected');
    eq(s1.checkOutput(null), null, 'nothing rejected');

    // ── decide(): fallback on off / audience / timeout / error / bad output ─────────────────
    const logs = [];
    const log = line => logs.push(JSON.parse(line));
    const ROUTE = { mode: 'single', domains: ['career'] };
    const fake = out => ({ own: { decide: async () => out } });
    const on = cfg({ provider: 'own', audience: 'owner', timeout_ms: 30 });

    r = await s1.decide({ text: 'x' }, { fallbackRoute: ROUTE, isOwner: true, log });
    eq([r.source, r.action, r.reason, r.route], ['fallback', 'fallback_v2', 'off', ROUTE], 'off → routing v2 route');
    r = await s1.decide({ text: 'x' }, { cfg: on, providers: fake({}), fallbackRoute: ROUTE, isOwner: false, log });
    eq(r.reason, 'not_in_audience', 'audience owner: non-owner falls back');
    r = await s1.decide({ text: 'x' }, { cfg: on, providers: { own: { decide: () => new Promise(res => setTimeout(res, 200)) } }, isOwner: true, log });
    eq([r.source, r.reason], ['fallback', 'timeout'], 'slow provider → timeout fallback');
    r = await s1.decide({ text: 'x' }, { cfg: on, providers: { own: { decide: async () => { throw new Error('boom'); } } }, isOwner: true, log });
    eq(r.reason, 'error', 'provider error → fallback, never thrown');
    r = await s1.decide({ text: 'x' }, { cfg: on, isOwner: true, log });
    eq(r.reason, 'error', 'stub provider (not built) → fallback');
    r = await s1.decide({ text: 'x' }, { cfg: on, providers: fake({ mode: { single: 2 }, domains: {} }), isOwner: true, log });
    eq(r.reason, 'invalid_output', 'malformed output → fallback');
    r = await s1.decide({ text: 'x' }, { cfg: on, providers: fake({ mode: modes({ single: 0.95 }), domains: {} }), isOwner: true, log });
    eq(r.reason, 'no_domain', 'accepted search mode with no likely domain → fallback');
    r = await s1.decide({ text: 'How did {person}\'s {kind} influence {title}?' },
                        { cfg: cfg({ provider: 'own', audience: 'all', timeout_ms: 30 }), log, userType: 'org_member',
                          providers: fake({ mode: modes({ bridge: 0.9, cross: 0.05 }), domains: { career: 0.9, podcast: 0.6 }, model_version: 'v0' }) });
    eq([r.source, r.action, r.mode, r.domains, r.model_version], ['system_one', 'accept', 'bridge', ['career', 'podcast'], 'v0'],
       'audience all + confident provider → accept');
    ok(logs.length === 8 && logs.every(l => l.tag === 'SYSTEM1' && l.event === 'system_one.decided'), 'every decision logs one SYSTEM1 event');
    ok(logs.every(l => !JSON.stringify(l).includes('{person}') && !('text' in l)), 'question text is never logged');

    // ── Delexicaliser ───────────────────────────────────────────────────────────────────────
    const CATALOG = { entries: [
        { name: 'Sangeetha Ramadurai', domain: 'person', node_id: 'p1', tier: 'PUBLIC', work_domains: ['career'] },
        { name: 'David Hughes', domain: 'person', node_id: 'p2', tier: 'org', work_domains: ['podcast'] },
        { name: 'David Soria Parra', domain: 'person', node_id: 'p3', tier: 'org', work_domains: ['podcast'] },
        { name: 'Cortex-Drive', domain: 'career', node_id: 'c1', tier: 'PUBLIC' },
        { name: 'Software Engineering Daily', domain: 'podcast', node_id: 'c2', tier: 'org' },
        { name: 'Software', domain: 'topic', node_id: 't1', tier: 'SYSTEM' },
        { name: 'Kafka', domain: 'topic', node_id: 't2', tier: 'SYSTEM' },
        { name: 'Falcon Initiative', domain: 'career', node_id: 'x9', tier: 'org' },   // Private: not visible to a member
    ] };
    const owner = buildRoutingLookups(CATALOG, { isOwner: true, allowedIds: [] });
    const member = buildRoutingLookups(CATALOG, { isOwner: false, allowedIds: ['p2', 'p3', 'c2'] });
    const dx = (q, lk = owner) => delexicalise(q, lk).text;

    eq(dx("How did Sangeetha's talks influence Cortex-Drive?"), "How did {person}'s {kind:career} influence {title}?", 'possessive person, typed kind word (D-18), title');
    eq(dx('What do Sangeetha Ramadurai and David Hughes say about Kafka?'), 'What do {person} and {person} say about {topic}?', 'two people and a topic');
    eq(dx('What has David said about Kafka?'), 'What has {person} said about {topic}?', 'shared first name is still a person');
    eq(dx('Episodes of Software Engineering Daily on Software'), '{kind:podcast} of {title} on {topic}', 'overlap: the longer title wins over the topic inside it');
    eq(dx('Tell me about Falcon Initiative', member), 'Tell me about Falcon Initiative', 'a name outside the asker\'s lookups stays literal (AP-30)');
    ok(dx('Tell me about Falcon Initiative', owner).includes('{title}'), 'the same name is replaced for an asker who can open it');
    eq(dx('Hello there'), 'Hello there', 'no names → unchanged');
    eq(dx('Kafka or Kafka Streams? Sangeetha and Sangeetha'), '{topic} or {topic} Streams? {person} and {person}', 'every occurrence of a repeated name is replaced');
    const { findAll } = require('../utils/routing_v2.js');
    const topics = new Map([['kafka', 'Kafka']]);
    eq(findAll('Kafka and Kafka', topics).length, 1, 'routing\'s default findAll still returns the first occurrence only');
    eq(findAll('Kafka and Kafka', topics, { all: true }).length, 2, 'findAll { all: true } returns every occurrence');
    eq(dx(''), '', 'empty input');
    // D-18: the kind placeholder keeps the domain clue; an ambiguous word lists every domain, sorted
    eq(dx('Which papers discuss Kafka?'), 'Which {kind:document} discuss {topic}?', 'typed kind: document');
    eq(dx('Which articles mention Kafka?'), 'Which {kind:career|document|website} mention {topic}?', 'ambiguous kind word: all its domains');
    eq(delexicalise('Which papers discuss Kafka?', owner).slots.find(x => x.role === 'kind').domains, ['document'], 'slot carries its domains');
    eq(delexicalise('Which papers discuss Kafka?', owner, { ...CFG, typed_roles: [] }).text, 'Which {kind} discuss {topic}?',
       'typing is config: typed_roles [] gives the bare placeholder');

    console.log(`verify_system_one: ${passed} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
