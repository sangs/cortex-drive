'use strict';
/**
 * Direction-aware bridge answers (design 2026-12-15 §3.1-§3.3, §11 steps 1-4).
 * - config loader fails loudly (pattern, groups, wording, roles); BRIDGE_RE parity with the routes_bridge rows;
 * - phrasing set: active / passive / neutral-claim / neutral, with from/to spans and the claim flag;
 * - "led to" and "influenced by" without an anchor never route a question to bridge;
 * - checkDirection: supported, reverse, same item on both sides, neither, topics (no role);
 * - resolvePerson: named, "my" with and without a link, two people, shared name part (clarify, hidden person not offered);
 * - Phase R matches against titles: wholly outside counts; running into a title counts only with an anchor inside the match
 * - runBridgeMode end to end with fakes: premise line, no reads without a claim, unverifiable on a failed read;
 * - never causal wording: every template and every produced answer against the denylist.
 * No network, no LLM. Run: node tests/verify_bridge_direction.js (npm test).
 */
process.env.ENABLE_DOCUMENT_DOMAIN = 'true';
const assert = require('assert');
const D = require('../utils/bridge_direction_config');
const RAW = require('../config/bridge_direction.json');
const ROLES = require('../config/relationship_sets.json');
const { buildRoutingLookups } = require('../utils/intent_classifier.js');
const { sides, ownershipRequest, itemNames } = require('../utils/bridge_plan.js');
const { routeQuestion, BRIDGE_RE } = require('../utils/routing_v2.js');
const { claimOf, resolvePerson, checkDirection, directionLine, OUTCOME, PERSON_STATUS } = require('../utils/bridge_direction.js');
const { runBridgeMode } = require('../utils/bridge_mode.js');
const { resolvePersonPicks, PicksError } = require('../utils/person_picks.js');

const LOOKUPS_HOLDER = {};
let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };
const throws = (fn, re, m) => { assert.throws(fn, re, m); passed++; };

// ── Loader fails loudly ─────────────────────────────────────────────────────────────────────────────────
const clone = o => JSON.parse(JSON.stringify(o));
const bad = (mut, re, m) => { const r = clone(RAW); mut(r); throws(() => D.load(r, ROLES.DIRECTION_ROLES), re, m); };
bad(r => { r.patterns[0].source = '(?<from>x'; }, /pattern passive_influence/, 'malformed pattern');
bad(r => { r.patterns[0].source = '(?<from>.+)'; }, /named groups from and to/, 'missing named group');
bad(r => { r.patterns[0].unknown = 1; }, /unknown key/, 'unknown pattern key');
bad(r => { r.nonsense = 1; }, /unknown key/, 'unknown top-level key');
bad(r => { delete r.wording.reverse; }, /wording.reverse/, 'missing wording line');
bad(r => { r.patterns[1].id = r.patterns[0].id; }, /duplicated/, 'duplicate id');
bad(r => { r.patterns[0].claim = 'yes'; }, /claim must be true or false/, 'flag type');
throws(() => D.load(clone(RAW), { influencer: { include: ['A'] } }), /DIRECTION_ROLES.influenced/, 'roles missing from relationship_sets.json');

// ── One list, two readers: BRIDGE_RE is the routes_bridge rows ──────────────────────────────────────────
const routingSources = D.routing.map(p => p.re.source);
eq(BRIDGE_RE.slice(-routingSources.length).map(re => re.source), routingSources, 'BRIDGE_RE ends with exactly the routes_bridge rows');
ok(!BRIDGE_RE.some(re => D.anchored.some(p => p.re.source === re.source)), 'claim-only rows are not in BRIDGE_RE');
eq(require('../config/intent_keywords.js').bridgeDirectionPatternSources, undefined, 'the old list is gone from intent_keywords.js');

// ── Phrasing set ────────────────────────────────────────────────────────────────────────────────────────
const span = (q, key) => { const s = sides(q); return q.slice(...s[key]).replace(/[?.]$/, ''); };
const PHRASING = [
    ['How did my work influence the episodes?', true, 'my work', 'the episodes'],
    ['How did Sangeetha inspire the Cortex-Drive project?', true, 'Sangeetha', 'the Cortex-Drive project'],
    ['Was Cortex-Drive influenced by the KuzuDB episode?', true, 'the KuzuDB episode', 'Cortex-Drive'],
    ['Has my talk been shaped by the graph episodes?', true, 'the graph episodes', 'my talk'],
    ['Did the KuzuDB episode lead to my architecture talk?', true, 'the KuzuDB episode', 'my architecture talk'],
    ['The KuzuDB episode led to my architecture talk', true, 'The KuzuDB episode', 'my architecture talk'],
    ['How do the KuzuDB episode and my talk connect to each other?', false, null, null],
    ['Trace the idea from the KuzuDB episode to my talk', false, 'the KuzuDB episode', 'my talk'],
    ['What is the relation between my talk and the episodes?', false, 'my talk', 'the episodes'],
    ['How does my talk connect to the episodes?', false, 'my talk', 'the episodes'],
];
for (const [q, claim, from, to] of PHRASING) {
    const s = sides(q);
    if (from === null) { ok(!s || !s.claim, `no claim: ${q}`); continue; }
    ok(s, `sides found: ${q}`);
    eq(s.claim, claim, `claim flag: ${q}`);
    eq([span(q, 'from'), span(q, 'to')], [from, to], `from/to spans: ${q}`);
    eq(Boolean(claimOf(q)), claim, `claimOf: ${q}`);
}
eq(claimOf('Tell me about Cortex-Drive'), null, 'no pattern, no claim');

// ── Routing: anchor rule ────────────────────────────────────────────────────────────────────────────────
const CATALOG = {
    entries: [
        { name: 'Sangeetha Ramadurai', domain: 'person', node_id: 'p1', tier: 'PUBLIC', owner_id: 'user_founder', work_domains: ['career'] },
        { name: 'Ada Lovelace', domain: 'person', node_id: 'p2', tier: 'org', owner_id: 'user_m', work_domains: ['podcast'] },
        { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'user_founder' },
        { name: 'Graphs With KuzuDB', domain: 'podcast', type: 'Episode', node_id: 'e1', tier: 'org', owner_id: 'user_owner' },
        { name: 'Platform Talk', domain: 'career', type: 'ThoughtLeadership', node_id: 'tl1', tier: 'PUBLIC', owner_id: 'user_founder' },
    ],
};
const lookups = buildRoutingLookups(CATALOG, { isOwner: true, userId: 'user_owner', allowedIds: ['p2'] });
LOOKUPS_HOLDER.lookups = lookups;
const rp_ = (q, opts = {}, lk = null) => resolvePerson(q, lk || LOOKUPS_HOLDER.lookups, opts);
(async () => {
    const NO_ANCHOR = ['What led to the 2008 financial crash?', 'What led to the rise of graph databases?', 
        'Which factors led to higher latency?', 'The outage led to a rollback', 
        'What has led to growth in podcasts?', 'Does the podcast have information on Apache Iceberg?', 'Does caffeine affect sleep?',
        'Did Sangeetha write about the impact of AI on jobs?', 'Her decision led to nothing'];
    for (const q of NO_ANCHOR) ok((await routeQuestion(q, lookups, {})).mode !== 'bridge', `no anchor, not a bridge: ${q}`);
    for (const q of ['Was Cortex-Drive influenced by Sangeetha Ramadurai?', 'Did the KuzuDB episode lead to my talk?', 'My talk was influenced by the KuzuDB episode']) {
        eq((await routeQuestion(q, lookups, {})).mode, 'bridge', `anchored claim routes bridge: ${q}`);
    }
    eq((await routeQuestion('How did Sangeetha influence Cortex-Drive?', lookups, {})).mode, 'bridge', 'active influence still routes bridge');

    {   // a topic word inside a title does not cancel bridge phrasing outside it
        const SD = buildRoutingLookups({ entries: [{ name: 'System Design Interview', domain: 'podcast', type: 'Episode', node_id: 'sd1', tier: 'org', owner_id: 'u' }] }, { isOwner: true, userId: 'u', allowedIds: ['sd1'] });
        eq((await routeQuestion('What was the impact of my podcast on the System Design Interview episode?', SD, {})).mode, 'bridge', 'bridge verb outside the title still routes bridge');
    }
    {   // Phase R matches that run into / start inside titles
        const PT = buildRoutingLookups({ entries: [
            { name: 'Platform Engineering Podcast', domain: 'podcast', type: 'Podcast', node_id: 'pp1', tier: 'org', owner_id: 'u' },
            { name: 'The Shape of Data', domain: 'podcast', type: 'Episode', node_id: 'sh1', tier: 'org', owner_id: 'u' },
            { name: 'Influence Without Authority', domain: 'podcast', type: 'Episode', node_id: 'ia1', tier: 'org', owner_id: 'u' }] }, { isOwner: true, userId: 'u', allowedIds: ['pp1', 'sh1', 'ia1'] });
        for (const q of ['List episodes from 2021 to 2023 of the Platform Engineering Podcast', 'How did you rate The Shape of Data episode?'])
            ok((await routeQuestion(q, PT, {})).mode !== 'bridge', `title words do not make a bridge: ${q}`);
        ok((await routeQuestion('List my episodes from 2021 to 2023 of the Platform Engineering Podcast', PT, {})).mode !== 'bridge', 'a "my" elsewhere in the question is not the anchor of a match that runs into a title');
        const SM = buildRoutingLookups({ entries: [
            { name: 'Samir Lee', domain: 'person', node_id: 'sl', tier: 'org', owner_id: 'u', work_domains: ['podcast'] },
            { name: 'Samir Park', domain: 'person', node_id: 'sp', tier: 'org', owner_id: 'u', work_domains: ['podcast'] },
            { name: 'System Design Interview', domain: 'podcast', type: 'Episode', node_id: 'sd1', tier: 'org', owner_id: 'u' }] }, { isOwner: true, userId: 'u', allowedIds: ['sl', 'sp', 'sd1'] });
        const picked1 = resolvePersonPicks({ kind: 'source', node_id: 'sd1', person_names: ['Samir Lee'] }, SM);
        eq((await routeQuestion('What was the impact of Samir on the System Design Interview episode?', SM, { resolvedPersons: picked1.names })).mode, 'bridge', 'a name part settled by a clarify choice anchors the match: the follow-up stays bridge');
        const MY = buildRoutingLookups({ entries: [{ name: 'My Platform Story', domain: 'podcast', type: 'Episode', node_id: 'mp1', tier: 'org', owner_id: 'u' },
            { name: 'Platform Engineering Podcast', domain: 'podcast', type: 'Podcast', node_id: 'pp1', tier: 'org', owner_id: 'u' }] }, { isOwner: true, userId: 'u', allowedIds: ['mp1', 'pp1'] });
        ok((await routeQuestion('List episodes from 2021 to 2023 of My Platform Story', MY, {})).mode !== 'bridge', 'a "My" inside a title is not an anchor');
        eq((await routeQuestion('Summarize Influence Without Authority and how it influenced my podcast', PT, {})).mode, 'bridge', 'a later match outside the title still routes bridge');
    }
    {   // a word inside a catalog title is not bridge phrasing
        const T = buildRoutingLookups({ entries: [{ name: 'Influence Without Authority', domain: 'podcast', type: 'Episode', node_id: 'ia1', tier: 'org', owner_id: 'u' }] }, { isOwner: true, userId: 'u', allowedIds: ['ia1'] });
        ok((await routeQuestion('Summarize the Influence Without Authority episode', T, {})).mode !== 'bridge', 'title word "influence" does not route bridge');
    }

    // ── sides(): masked titles, whole-question structural patterns first ────────────────────────────────
    {
        const G = buildRoutingLookups({ entries: [
            { name: 'Google Drive', domain: 'website', type: 'WebsiteSource', node_id: 'g1', tier: 'PUBLIC', owner_id: 'u' },
            { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'u' }] }, { isOwner: true, userId: 'u', allowedIds: [] });
        const { names } = itemNames(G);
        const q1 = 'How did Google Drive shape my thinking?';
        const s1 = sides(q1, names);
        eq([q1.slice(...s1.from), q1.slice(...s1.to).replace('?', '')], ['Google Drive', 'my thinking'], 'a verb inside a catalog title never ends a side');
        const q2 = 'How does the episode that led to my project connect to Cortex-Drive?';
        const s2 = sides(q2, names);
        eq([s2.claim, q2.slice(...s2.from)], [false, 'the episode that led to my project'], 'a whole-question connect pattern is not a claim');
        eq(claimOf(q2, G), null, 'so claimOf finds none');
        const q3 = 'How did my talk influence the way Cortex-Drive connects to Neo4j?';
        const s3 = sides(q3, names);
        eq([s3.claim, q3.slice(...s3.from)], [true, 'my talk'], 'an explicit "how did X influence Y" beats a structural pattern wrapped around it');
        const q4 = 'How does my podcast connect to the talk that inspired Cortex-Drive?';
        const s4 = sides(q4, names);
        eq([s4.claim, q4.slice(...s4.from)], [false, 'my podcast'], 'a claim verb inside the structural to-side is not the main verb');
        const q5 = 'How does the talk that inspired Cortex-Drive connect to my podcast?';
        eq(sides(q5, names).claim, false, 'a claim verb inside a relative clause on the from-side is not the main verb');
        const q6 = 'How did the episode that inspired my talk shape Cortex-Drive?';
        const s6 = sides(q6, names);
        eq([s6.claim, q6.slice(...s6.from), q6.slice(...s6.to).replace('?', '')], [true, 'the episode that inspired my talk', 'Cortex-Drive'], 'the main verb is found after a relative clause');
        eq([sides('How did that influence my podcast?', names), sides('How has that shaped Cortex-Drive?', names)].map(x => x && x.claim), [true, true], 'a from-side that is only a pronoun is not a relative clause');
        const q7 = 'How did the episode, which inspired my talk, shape Cortex-Drive?';
        const s7 = sides(q7, names);
        eq([s7.claim, q7.slice(...s7.to).replace('?', '')], [true, 'Cortex-Drive'], 'a relative pronoun after a comma is a relative clause too');
        eq([sides('How did the talk ... that influence my podcast?', names), sides('How did the talk ...that influence my podcast?', names)].map(x => x && x.claim), [true, true], 'a pronoun after an ellipsis is not a relative clause');
        eq(sides('How did "the talk" that influence my podcast?', names).claim, true, 'a quoted phrase and a pronoun with no later verb: still a claim');
        const qq = 'How did the episode "Scaling Data" that inspired my talk shape Cortex-Drive?';
        const sq = sides(qq, names);
        eq([sq.claim, qq.slice(...sq.to)], [true, 'Cortex-Drive?'], 'a quoted title before a relative clause: the later main verb is used');
        for (const q of ['How did the talk (2021) that inspired my talk shape Cortex-Drive?', 'How did the episode \u2014 which inspired my talk \u2014 shape Cortex-Drive?']) {
            const sx = sides(q, names);
            eq([sx.claim, q.slice(...sx.to).replace('?', '')], [true, 'Cortex-Drive'], `relative clause after ) or a dash is skipped: ${q}`);
        }
        eq(Boolean(claimOf('did the kuzudb episode influence what i built?', G)), true, 'lower-case i claim question');
        eq((await routeQuestion('How did Google Drive shape my thinking?', G, {})).mode, 'bridge', 'routing tests the title-masked question too');
    }

    // ── first-person word: capital I only as a word of its own; not in a title ───────────────────────────
    ok(D.hasFirstPerson('Can I see it') && D.hasFirstPerson("I'm sure") && D.hasFirstPerson('my talk'), 'my / I / I\'m');
    ok(!D.hasFirstPerson('Part I.') && !D.hasFirstPerson('Chapter I2') && !D.hasFirstPerson('what is i/o'), 'I. / I2 / i/o are not first person');
    ok(D.hasFirstPerson('did the kuzudb episode influence what i built?'), 'a lower-case standalone i is first person');
    ok(!D.hasFirstPerson("What led to Hawai'i tourism?") && !D.hasFirstPerson('compare (i) graphs and (ii) tables') && !D.hasFirstPerson('options a) and i) here'), "Hawai'i and (i) / i) list markers are not first person");
    ok(!D.widerClaimVerbs.test('leadership talk') && D.widerClaimVerbs.test('what led to it') && D.widerClaimVerbs.test('it shaped me'), 'wider verbs are whole words');

    // ── same-name people: the asker is carried by node id ───────────────────────────────────────────────
    {
        const JS = buildRoutingLookups({ entries: [
            { name: 'John Smith', domain: 'person', node_id: 'j1', tier: 'org', owner_id: 'u', work_domains: ['career'] },
            { name: 'John Smith', domain: 'person', node_id: 'j2', tier: 'org', owner_id: 'u', work_domains: ['career'] },
            { name: 'Platform Talk', domain: 'career', type: 'ThoughtLeadership', node_id: 'tl1', tier: 'org', owner_id: 'u' }] },
            { isOwner: true, userId: 'u', allowedIds: ['j1', 'j2'] });
        const asker = { status: 'linked', node_id: 'j1', name: 'John Smith' };
        const req = ownershipRequest('How did my work influence the episodes?', JS, { askerPerson: asker });
        eq(req.person_ids, ['j1'], 'only the asker node id, never the other John Smith');
        eq(rp_('How did my work influence the episodes?', { askerPerson: asker }, JS).person.ids, ['j1'], 'resolvePerson: asker by id');
        eq(rp_('How did John Smith influence Platform Talk?', {}, JS).status, PERSON_STATUS.ambiguous, 'a name that maps to two nodes asks, never a guess or a silent none');
    }

    // ── checkDirection ──────────────────────────────────────────────────────────────────────────────────
    const own = [{ node_id: 'talk', rel_types: ['CONTRIBUTED_TO'] }];
    const cons = [{ node_id: 'ep', rel_types: ['LEARNING_FROM'] }];
    eq(checkDirection({ sourceIds: ['ep'], targetIds: ['talk'], own, consumption: cons }),
       { outcome: 'supported', a: 'ep', b: 'talk', relA: 'LEARNING_FROM', relB: 'CONTRIBUTED_TO' }, 'learned from A, made B: supported');
    eq(checkDirection({ sourceIds: ['talk'], targetIds: ['ep'], own, consumption: cons }),
       { outcome: 'reverse', a: 'talk', b: 'ep', relA: 'CONTRIBUTED_TO', relB: 'LEARNING_FROM' }, 'the opposite: reverse');
    eq(checkDirection({ sourceIds: ['x'], targetIds: ['y'], own, consumption: cons }).outcome, 'neither', 'no path either way');
    eq(checkDirection({ sourceIds: ['both'], targetIds: ['both'], own: [{ node_id: 'both' }], consumption: [{ node_id: 'both' }] }).outcome, 'supported', 'the same item on both sides is supported');
    eq(checkDirection({ sourceIds: ['ep'], targetIds: [], own, consumption: cons }).wording, 'neither_topics', 'a side with no item: topics have no role');
    eq(checkDirection({ sourceIds: [], targetIds: ['talk'], own, consumption: cons }).outcome, 'neither', 'never a guess');

    // ── resolvePerson ───────────────────────────────────────────────────────────────────────────────────
    const LINKED = { status: 'linked', node_id: 'p1', name: 'Sangeetha Ramadurai' };
    const rp = rp_;
    eq(rp('How did my work influence the episodes?', { askerPerson: LINKED }).person, { name: 'Sangeetha Ramadurai', ids: ['p1'], asker: true }, 'my = the linked person');
    eq(rp('How did my work influence the episodes?', { askerPerson: { status: 'none' } }).status, PERSON_STATUS.noLink, 'no link: topical only plus the hint');
    eq(rp('How did Ada Lovelace influence Cortex-Drive?').person.ids, ['p2'], 'a named person');
    eq(rp('How did Ada Lovelace influence my work?', { askerPerson: LINKED }).status, PERSON_STATUS.twoPeople, 'two different people: unverifiable');
    eq(rp('How did the episodes influence Cortex-Drive?').status, PERSON_STATUS.none, 'no person: unverifiable');
    const TWO = buildRoutingLookups({ entries: [
        { name: 'David Alpha', domain: 'person', node_id: 'd1', tier: 'org', owner_id: 'u', work_domains: ['career'] },
        { name: 'David Beta', domain: 'person', node_id: 'd2', tier: 'org', owner_id: 'u', work_domains: ['career'] },
        { name: 'David Hidden', domain: 'person', node_id: 'd3', tier: 'org', owner_id: 'other', work_domains: ['career'] },
        { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC' }] }, { isOwner: false, userId: 'u', allowedIds: ['d1', 'd2'] });
    const amb = rp("How did David's talks influence my work?", { askerPerson: LINKED }, TWO);
    eq([amb.status, amb.options], [PERSON_STATUS.ambiguous, ['David Alpha', 'David Beta']], 'two visible Davids ask; the hidden one is not offered (AP-30)');
    eq(rp("How did David's talks influence Cortex-Drive?", { chosenPersons: ['David Beta'] }, TWO).person.ids, ['d2'], 'the chosen David settles it');

    // ── runBridgeMode end to end ────────────────────────────────────────────────────────────────────────
    const chain = (fromId, from, toId, to) => ({ nodes: [
        { element_id: 'n1', node_id: fromId, name: from, type: 'Episode' },
        { element_id: 'n2', node_id: toId, name: to, type: 'ThoughtLeadership', bridge_reason: 'shared topic', requested_target: true }],
        virtual_links: [{ source: 'n1', target: 'n2', type: 'VIRTUAL_BRIDGE', discovery_reason: 'via shared topic' }] });
    function tools({ ownItems, consItems, readError = false, chainResult }) {
        const calls = [];
        return { calls, callTool: async (tool, args) => {
            calls.push({ tool, args });
            if (tool === 'person_work_items') {
                if (readError && args.mode === 'consumption') return { error: 'down' };
                return { items: (args.mode === 'consumption' ? consItems : ownItems) };
            }
            return chainResult;
        } };
    }
    const Q = 'Did the KuzuDB episode influence my talk?';
    const ASK = { askerPerson: LINKED };
    const KU = buildRoutingLookups({ entries: [
        { name: 'Sangeetha Ramadurai', domain: 'person', node_id: 'p1', tier: 'PUBLIC', owner_id: 'user_founder', work_domains: ['career'] },
        { name: 'Graphs With KuzuDB', domain: 'podcast', type: 'Episode', node_id: 'e1', tier: 'org', owner_id: 'user_owner' },
        { name: 'Platform Talk', domain: 'career', type: 'ThoughtLeadership', node_id: 'tl1', tier: 'PUBLIC', owner_id: 'user_founder' }] },
        { isOwner: true, userId: 'user_owner', allowedIds: [] });
    const run = async (q, t, extra = {}) => runBridgeMode({ question: q, lookups: KU, callTool: t.callTool, ...extra });
    const ownItems = [{ node_id: 'tl1', name: 'Platform Talk', rel_types: ['CONTRIBUTED_TO'] }];
    const consItems = [{ node_id: 'e1', name: 'Graphs With KuzuDB', rel_types: ['LEARNING_FROM'] }];
    const answers = [];
    {   // supported
        const t = tools({ ownItems, consItems, chainResult: chain('e1', 'Graphs With KuzuDB', 'tl1', 'Platform Talk') });
        const r = await run("Did the KuzuDB episode influence Sangeetha Ramadurai's Platform Talk?", t);
        eq(r.direction, { claim: 'active_influence', outcome: 'supported', person_id: 'p1' }.claim ? r.direction : null, 'direction reported');
        eq(r.direction.outcome, 'supported', 'supported');
        ok(r.answer.includes('**Sangeetha Ramadurai** learned from **Graphs With KuzuDB** (`LEARNING_FROM`)') && r.answer.includes('`CONTRIBUTED_TO`'), 'premise from tool results');
        eq(t.calls.filter(c => c.tool === 'person_work_items').map(c => c.args.mode).sort(), ['consumption', 'own_work'], 'two read-only reads, one per role');
        answers.push(r.answer);
    }
    {   // "my" with a linked profile: the premise says "your linked profile"
        const t = tools({ ownItems, consItems, chainResult: chain('e1', 'Graphs With KuzuDB', 'tl1', 'Platform Talk') });
        const r = await run('How did the Graphs With KuzuDB episode influence my Platform Talk?', t, ASK);
        eq(r.direction.outcome, 'supported', 'my: supported');
        ok(r.answer.includes('your linked profile **Sangeetha Ramadurai** learned from'), 'asker wording');
        answers.push(r.answer);
    }
    {   // reverse: the owner's real case (learned from the episode, the claim is the other way round)
        const t = tools({ ownItems, consItems, chainResult: chain('tl1', 'Platform Talk', 'e1', 'Graphs With KuzuDB') });
        const r = await run("Did Platform Talk influence Sangeetha Ramadurai's Graphs With KuzuDB episode?", t);
        eq(r.direction.outcome, 'reverse', 'reverse');
        ok(r.answer.startsWith('No evidence that **Platform Talk** influenced **Graphs With KuzuDB**.'), 'premise corrected first');
        ok(r.answer.includes('learned from **Graphs With KuzuDB**'), 'the reverse is stated');
        answers.push(r.answer);
    }
    {   // neither
        const t = tools({ ownItems: [], consItems: [], chainResult: chain('e1', 'Graphs With KuzuDB', 'tl1', 'Platform Talk') });
        const r = await run("Did the KuzuDB episode influence Sangeetha Ramadurai's Platform Talk?", t);
        eq(r.direction.outcome, 'neither', 'neither');
        ok(r.answer.includes('no evidence of influence in either direction'), 'topical wording');
        answers.push(r.answer);
    }
    {   // no link
        const t = tools({ ownItems, consItems, chainResult: chain('e1', 'Graphs With KuzuDB', 'tl1', 'Platform Talk') });
        const r = await run('Did the KuzuDB episode influence my talk?', t, { askerPerson: { status: 'none' } });
        eq(r.direction.outcome, 'no_link', 'no link');
        ok(r.answer.includes('Link your profile to a person in Settings → Profile'), 'the hint');
        ok(!t.calls.some(c => c.tool === 'person_work_items' && c.args.mode), 'no direction reads without a person');
        answers.push(r.answer);
    }
    {   // a failed read is unverifiable, never a guess
        const t = tools({ ownItems, consItems, readError: true, chainResult: chain('e1', 'Graphs With KuzuDB', 'tl1', 'Platform Talk') });
        const r = await run("Did the KuzuDB episode influence Sangeetha Ramadurai's Platform Talk?", t);
        eq(r.direction.outcome, 'unverifiable', 'failed read');
        answers.push(r.answer);
    }
    {   // no claim: today's behaviour, no direction reads
        const t = tools({ ownItems, consItems, chainResult: chain('e1', 'Graphs With KuzuDB', 'tl1', 'Platform Talk') });
        const r = await run('How does the KuzuDB episode connect to Platform Talk?', t, ASK);
        eq(r.direction, null, 'no claim, no direction');
        ok(!t.calls.some(c => c.tool === 'person_work_items'), 'no reads');
        ok(!/linked profile|No evidence|either direction/.test(r.answer), 'no premise line');
    }
    {   // an ambiguous person asks first
        const t = tools({ ownItems, consItems, chainResult: chain('e1', 'x', 'tl1', 'y') });
        const r = await runBridgeMode({ question: "How did David's talks influence Cortex-Drive?", lookups: TWO, callTool: t.callTool });
        eq([r.kind, r.clarify.kind, r.clarify.options.map(o => o.label)], ['clarify', 'bridge_person', ['David Alpha', 'David Beta']], 'one clarify with visible people only');
        ok(t.calls.length === 0, 'nothing searched before the question is answered');
    }

    {   // the Query Correctness Contract question: the same person made items on both sides → same_person, never a denial
        const CQ = "How did Sangeetha's thought leadership influence Cortex-Drive?";
        const KC = buildRoutingLookups({ entries: [
            { name: 'Sangeetha Ramadurai', domain: 'person', node_id: 'p1', tier: 'PUBLIC', owner_id: 'f', work_domains: ['career'] },
            { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'f' },
            { name: 'Ignite Talk', domain: 'career', type: 'ThoughtLeadership', node_id: 'tl1', tier: 'PUBLIC', owner_id: 'f' }] }, { isOwner: true, userId: 'o', allowedIds: [] });
        const t = tools({ ownItems: [{ node_id: 'tl1', name: 'Ignite Talk', rel_types: ['AUTHORED'] }, { node_id: 'c1', name: 'Cortex-Drive', rel_types: ['CONTRIBUTED_TO'] }],
                          consItems: [], chainResult: chain('tl1', 'Ignite Talk', 'c1', 'Cortex-Drive') });
        const r = await runBridgeMode({ question: CQ, lookups: KC, callTool: t.callTool });
        eq(r.direction.outcome, 'same_person', 'one person made both sides');
        ok(!/no evidence/i.test(r.answer) && r.answer.includes("Both are among **Sangeetha Ramadurai**'s own work"), 'no denial, no causal claim');
        answers.push(r.answer);
        // two visible people with the same name: the one whose work matches the sides, else one clarify (never a silent none)
        const SAME = work => buildRoutingLookups({ entries: [
            { name: 'Sangeetha Ramadurai', domain: 'person', node_id: 'sa1', tier: 'org', owner_id: 'o', work_domains: work[0] },
            { name: 'Sangeetha Ramadurai', domain: 'person', node_id: 'sa2', tier: 'org', owner_id: 'o', work_domains: work[1] },
            { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'f' },
            { name: 'Ignite Talk', domain: 'career', type: 'ThoughtLeadership', node_id: 'tl1', tier: 'PUBLIC', owner_id: 'f' }] }, { isOwner: true, userId: 'o', allowedIds: ['sa1', 'sa2'] });
        const one = resolvePerson(CQ, SAME([['career'], ['podcast']]), {});
        eq([one.status, one.person.ids], ['person', ['sa1']], 'the same-name node whose work matches the sides is used');
        const both = await runBridgeMode({ question: CQ, lookups: SAME([['career'], ['career']]), callTool: t.callTool });
        eq([both.kind, both.clarify.kind, both.clarify.options.map(o => o.entity.node_id)], ['clarify', 'bridge_person', ['sa1', 'sa2']], 'otherwise one clarify listing both');
        ok(both.clarify.options.every(o => /\(…sa[12]\)/.test(o.label)), 'options carry a disambiguator');
        const first = await runBridgeMode({ question: CQ, lookups: SAME([['career'], ['podcast']]), callTool: t.callTool });
        eq(t.calls.filter(c => c.tool === 'person_work_items').slice(-3).map(c => c.args.person_node_ids), [['sa1'], ['sa1'], ['sa1']], 'the plan and both direction reads use the one node picked by work domain');
        ok(first.kind === 'answer', 'answers without asking');
        // a named same-name person is resolved on a question without a claim too; options are sorted and never silently cut
        const MANY = buildRoutingLookups({ entries: [
            ...Array.from({ length: 8 }, (_, i) => ({ name: 'Sam Lee', domain: 'person', node_id: `sl${i}xxxxxx`, tier: 'org', owner_id: 'o', work_domains: ['career'] })),
            { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'f' }] },
            { isOwner: true, userId: 'o', allowedIds: Array.from({ length: 8 }, (_, i) => `sl${i}xxxxxx`) });
        const many = await runBridgeMode({ question: 'How does Sam Lee connect to Cortex-Drive?', lookups: MANY, callTool: t.callTool });
        eq(many.kind, 'clarify', 'no claim needed to ask which same-name person');
        const labels = many.clarify.options.map(o => o.label);
        eq(labels, [...labels].sort((a, b) => a.localeCompare(b)), 'options are sorted');
        eq(many.clarify.options.length, 8, 'identical full names are all listed: they cannot be told apart by typing');
        ok(!many.clarify.question.includes('type the full name'), 'no "type the full name" for identical names');
        const DANA = buildRoutingLookups({ entries: [
            ...Array.from({ length: 8 }, (_, i) => ({ name: `Dana Person${String.fromCharCode(65 + i)}`, domain: 'person', node_id: `dn${i}`, tier: 'org', owner_id: 'o', work_domains: ['career'] })),
            { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'f' }] },
            { isOwner: true, userId: 'o', allowedIds: Array.from({ length: 8 }, (_, i) => `dn${i}`) });
        const part = await runBridgeMode({ question: 'How does Dana connect to Cortex-Drive?', lookups: DANA, callTool: t.callTool });
        ok(part.clarify.options.length === 5 && part.clarify.question.includes('type the full name'), 'a shared name PART is capped, and says so');
        // two-step flow: the picked person travels with the next clarify; the second question is not asked again
        const EP = buildRoutingLookups({ entries: [
            { name: 'Sam Lee', domain: 'person', node_id: 'sa', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Sam Lee', domain: 'person', node_id: 'sb', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            ...Array.from({ length: 8 }, (_, i) => ({ name: `Graphs Talk ${i}`, domain: 'podcast', type: 'Episode', node_id: `e${i}`, tier: 'org', owner_id: 'o' })),
            { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'f' }] },
            { isOwner: true, userId: 'o', allowedIds: ['sa', 'sb', ...Array.from({ length: 8 }, (_, i) => `e${i}`)] });
        const QQ = 'How does the graphs episode with Sam Lee connect to Cortex-Drive?';
        const step1 = await runBridgeMode({ question: QQ, lookups: EP, callTool: t.callTool });
        eq(step1.clarify.kind, 'bridge_person', 'step 1 asks which Sam Lee');
        const step2 = await runBridgeMode({ question: QQ, lookups: EP, callTool: t.callTool, clarifyChoice: { kind: 'person_node', node_id: 'sb' } });
        ok(step2.kind === 'clarify' && step2.clarify.kind !== 'bridge_person' && step2.clarify.options.every(o => o.entity.person_node_id === 'sb'), 'step 2 (which episode) carries the person pick');
        // loop ends: shared part → two nodes of one name → a later question; nothing is asked twice
        const LP = buildRoutingLookups({ entries: [
            { name: 'Samir Lee', domain: 'person', node_id: 'l1', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Samir Lee', domain: 'person', node_id: 'l2', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Samir Park', domain: 'person', node_id: 'pk', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            ...Array.from({ length: 8 }, (_, i) => ({ name: `Graphs Talk ${i}`, domain: 'podcast', type: 'Episode', node_id: `e${i}`, tier: 'org', owner_id: 'o' })),
            { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'f' }] },
            { isOwner: true, userId: 'o', allowedIds: ['l1', 'l2', 'pk', ...Array.from({ length: 8 }, (_, i) => `e${i}`)] });
        const LQ = 'How does the graphs episode with Samir connect to Cortex-Drive?';
        const l1 = await runBridgeMode({ question: LQ, lookups: LP, callTool: t.callTool });
        eq(l1.clarify.options.map(o => o.label), ['Samir Lee', 'Samir Park'], 'step 1: the shared part');
        const l2 = await runBridgeMode({ question: LQ, lookups: LP, callTool: t.callTool, clarifyChoice: { kind: 'person', name: 'Samir Lee' } });
        eq(l2.clarify.options.map(o => o.entity.node_id), ['l1', 'l2'], 'step 2: two nodes of that name');
        const l3 = await runBridgeMode({ question: LQ, lookups: LP, callTool: t.callTool, clarifyChoice: l2.clarify.options[0].entity });
        ok(l3.kind === 'clarify' && l3.clarify.kind !== 'bridge_person' && l3.clarify.options.every(o => o.entity.person_node_id === 'l1' && o.entity.person_name === 'Samir Lee'), 'step 3: the source question carries both picks');
        const l4 = await runBridgeMode({ question: LQ, lookups: LP, callTool: t.callTool, clarifyChoice: l3.clarify.options[0].entity });
        ok(l4.kind !== 'clarify' || l4.clarify.kind !== 'bridge_person', 'step 4: no person question again');
        // too many identical names: said plainly, no hint the code cannot honour
        const BIG = buildRoutingLookups({ entries: Array.from({ length: 30 }, (_, i) => ({ name: 'Alex Kim', domain: 'person', node_id: `ak${i}`, tier: 'org', owner_id: 'o', work_domains: ['podcast'] })).concat([{ name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'f' }]) },
            { isOwner: true, userId: 'o', allowedIds: Array.from({ length: 30 }, (_, i) => `ak${i}`) });
        const big = await runBridgeMode({ question: 'How does Alex Kim connect to Cortex-Drive?', lookups: BIG, callTool: t.callTool });
        ok(big.kind === 'clarify' && big.clarify.options.length === 0 && big.clarify.question === 'Too many people share this name to list.', 'above the cap: a plain message, no remedy');
        // two shared first names (two Samirs, two Alexes): each is asked once, the first pick travels on the second question
        const FN = buildRoutingLookups({ entries: [
            { name: 'Samir Lee', domain: 'person', node_id: 'fa', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Samir Park', domain: 'person', node_id: 'fb', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Alex Kim', domain: 'person', node_id: 'fc', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Alex Cho', domain: 'person', node_id: 'fd', tier: 'org', owner_id: 'o', work_domains: ['podcast'] }] },
            { isOwner: true, userId: 'o', allowedIds: ['fa', 'fb', 'fc', 'fd'] });
        const FQ = 'How did Samir influence Alex?';
        const f1 = await runBridgeMode({ question: FQ, lookups: FN, callTool: t.callTool });
        eq(f1.clarify.options.map(o => o.label), ['Samir Lee', 'Samir Park'], 'asks Samir first');
        const f2 = await runBridgeMode({ question: FQ, lookups: FN, callTool: t.callTool, clarifyChoice: f1.clarify.options[0].entity });
        eq(f2.clarify.options.map(o => o.label), ['Alex Cho', 'Alex Kim'], 'then Alex');
        ok(f2.clarify.options.every(o => o.entity.person_names.includes('Samir Lee')), 'the Samir pick travels on the Alex options');
        const f3 = await runBridgeMode({ question: FQ, lookups: FN, callTool: t.callTool, clarifyChoice: f2.clarify.options[0].entity });
        ok(f3.kind !== 'clarify', 'each shared first name was asked once');
        // a node pick and a name pick are both kept (two different people)
        const mixed = resolvePersonPicks({ kind: 'person_node', node_id: 'fc', person_names: ['Samir Lee'] }, FN);
        eq(mixed.names.sort(), ['Alex Kim', 'Samir Lee'], 'node-picked names are unioned with name picks');
        const CR = buildRoutingLookups({ entries: [
            { name: 'Samir Lee', domain: 'person', node_id: 'cs', tier: 'org', owner_id: 'o', work_domains: ['career'] },
            { name: 'Alex Kim', domain: 'person', node_id: 'ck', tier: 'org', owner_id: 'o', work_domains: ['career'] }] }, { isOwner: true, userId: 'o', allowedIds: ['cs', 'ck'] });
        const crPicks = resolvePersonPicks({ kind: 'person_node', node_id: 'ck', person_names: ['Samir Lee'] }, CR);
        const crRoute = await routeQuestion('How did Samir influence Alex?', CR, { resolvedPersons: crPicks.names });
        ok([...crRoute.domains].includes('career'), 'Samir + Alex Kim picks keep the career domain');
        // a node pick brings the domains of THAT node, not the name-keyed pool (two Alex Kims: career and podcast, podcast last)
        const AK = buildRoutingLookups({ entries: [
            { name: 'Samir Lee', domain: 'person', node_id: 'sm', tier: 'org', owner_id: 'o', work_domains: [] },
            { name: 'Alex Kim', domain: 'person', node_id: 'k1', tier: 'org', owner_id: 'o', work_domains: ['career'] },
            { name: 'Alex Kim', domain: 'person', node_id: 'k2', tier: 'org', owner_id: 'o', work_domains: ['podcast'] }] },
            { isOwner: true, userId: 'o', allowedIds: ['sm', 'k1', 'k2'] });
        const akPicks = resolvePersonPicks({ kind: 'person_node', node_id: 'k1', person_names: ['Samir Lee'] }, AK);
        const akRoute = await routeQuestion('How did Samir influence Alex Kim?', AK, { resolvedPersons: akPicks.names, resolvedNodeIds: akPicks.nodeIds });
        eq([...akRoute.domains], ['career'], 'the picked node decides the domain: career, not the last same-name entry');
        // stop characters are single code points
        throws(() => D.load({ ...clone(RAW), quote_chars: [] }, ROLES.DIRECTION_ROLES), /quote_chars must be a non-empty list/, 'quote_chars: non-empty list of strings');
        throws(() => D.load({ ...clone(RAW), relative_clause_stop_chars: ['..'] }, ROLES.DIRECTION_ROLES), /single characters/, 'a multi-character stop char fails the boot check');
        // picks: one helper, capped lists, visible people only
        const pk = resolvePersonPicks({ kind: 'source', node_id: 'x', person_names: ['Samir Lee', 'Nobody Here'], person_node_ids: ['fa', 'zz'] }, FN);
        eq([pk.names, pk.nodeIds], [['Samir Lee'], ['fa']], 'only people this asker can open');
        let capped = false;
        try { resolvePersonPicks({ kind: 'source', node_id: 'x', person_names: Array.from({ length: 11 }, (_, i) => `P${i}`) }, FN); } catch (e) { capped = e instanceof PicksError && e.status === 400; }
        ok(capped, 'a carried list over the cap is a 400');
        // two people to settle (a shared part, then two nodes of one name): each is asked once
        const TP = buildRoutingLookups({ entries: [
            { name: 'Samir Lee', domain: 'person', node_id: 'sl', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Samir Park', domain: 'person', node_id: 'sp', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Alex Kim', domain: 'person', node_id: 'k1', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Alex Kim', domain: 'person', node_id: 'k2', tier: 'org', owner_id: 'o', work_domains: ['podcast'] }] },
            { isOwner: true, userId: 'o', allowedIds: ['sl', 'sp', 'k1', 'k2'] });
        const TQ = 'How did Samir influence Alex Kim?';
        const tp1 = await runBridgeMode({ question: TQ, lookups: TP, callTool: t.callTool });
        eq(tp1.clarify.options.map(o => o.label), ['Samir Lee', 'Samir Park'], 'asks Samir first');
        const tp2 = await runBridgeMode({ question: TQ, lookups: TP, callTool: t.callTool, clarifyChoice: tp1.clarify.options[0].entity });
        eq(tp2.clarify.options.map(o => o.entity.node_id), ['k1', 'k2'], 'then which Alex Kim');
        ok(tp2.clarify.options.every(o => o.entity.person_names.includes('Samir Lee')), 'the Samir pick travels on the Alex options');
        const tp3 = await runBridgeMode({ question: TQ, lookups: TP, callTool: t.callTool, clarifyChoice: tp2.clarify.options[1].entity });
        ok(tp3.kind !== 'clarify', 'each person was asked once');
        // the same for a name-part pick (person_name)
        const SP = buildRoutingLookups({ entries: [
            { name: 'Samir Lee', domain: 'person', node_id: 'sl', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            { name: 'Samir Park', domain: 'person', node_id: 'sp', tier: 'org', owner_id: 'o', work_domains: ['podcast'] },
            ...Array.from({ length: 8 }, (_, i) => ({ name: `Graphs Talk ${i}`, domain: 'podcast', type: 'Episode', node_id: `e${i}`, tier: 'org', owner_id: 'o' })),
            { name: 'Cortex-Drive', domain: 'career', type: 'Project', node_id: 'c1', tier: 'PUBLIC', owner_id: 'f' }] },
            { isOwner: true, userId: 'o', allowedIds: ['sl', 'sp', ...Array.from({ length: 8 }, (_, i) => `e${i}`)] });
        const SQ = 'How does the graphs episode with Samir connect to Cortex-Drive?';
        const n1 = await runBridgeMode({ question: SQ, lookups: SP, callTool: t.callTool });
        eq(n1.clarify.kind, 'bridge_person', 'a shared name part asks first');
        const n2 = await runBridgeMode({ question: SQ, lookups: SP, callTool: t.callTool, clarifyChoice: { kind: 'person', name: 'Samir Lee' } });
        ok(n2.kind === 'clarify' && n2.clarify.options.every(o => o.entity.person_name === 'Samir Lee'), 'the name pick travels with the next question');
        const n3 = await runBridgeMode({ question: SQ, lookups: SP, callTool: t.callTool, clarifyChoice: { ...n2.clarify.options[0].entity } });
        ok(n3.kind !== 'clarify' || n3.clarify.kind !== 'bridge_person', 'and the person is not asked again');
        const step3 = await runBridgeMode({ question: QQ, lookups: EP, callTool: t.callTool, clarifyChoice: { ...step2.clarify.options[0].entity } });
        ok(step3.kind !== 'clarify' || step3.clarify.kind !== 'bridge_person', 'step 3 never asks which person again');
        const picked = await runBridgeMode({ question: CQ, lookups: SAME([['career'], ['career']]), callTool: t.callTool, clarifyChoice: { kind: 'person_node', node_id: 'sa2' } });
        eq(t.calls.filter(c => c.tool === 'person_work_items').pop().args.person_node_ids, ['sa2'], 'the chosen node settles the reads');
        ok(picked.kind === 'answer', 'then it answers');
        // a linked asker: same_person says "your linked profile"
        const mine = await runBridgeMode({ question: 'How did my thought leadership influence Cortex-Drive?', lookups: KC, callTool: t.callTool, askerPerson: LINKED });
        ok(mine.answer.includes('Both are your own work (linked profile **Sangeetha Ramadurai**)'), 'same_person wording for the asker');
        // a failed link lookup is said, even when no claim is made, and never cached
        const nc = await runBridgeMode({ question: 'How does my talk connect to Cortex-Drive?', lookups: KC, callTool: t.callTool, askerPerson: { status: 'unavailable' } });
        ok(nc.direction === null && nc.uncacheable === true && nc.answer.includes('could not be checked just now'), 'link_unavailable premise without a claim');
        const ncNone = await runBridgeMode({ question: 'How does my talk connect to Cortex-Drive?', lookups: KC, callTool: tools({ ownItems: [], consItems: [], chainResult: { nodes: [], virtual_links: [] } }).callTool, askerPerson: { status: 'unavailable' } });
        ok(ncNone.answer.includes('could not be checked just now') && !ncNone.answer.includes('connections below'), 'without chains the premise does not point at connections below');
        // a failed link lookup is said and never cached
        const u = tools({ ownItems, consItems, chainResult: chain('e1', 'Graphs With KuzuDB', 'tl1', 'Platform Talk') });
        const ru = await run('How did the Graphs With KuzuDB episode influence my Platform Talk?', u, { askerPerson: { status: 'unavailable' } });
        eq([ru.direction.outcome, ru.uncacheable], ['link_unavailable', true], 'unavailable lookup: stated, not cacheable');
        answers.push(ru.answer);
    }

    // ── Never causal wording ────────────────────────────────────────────────────────────────────────────
    const lower = s => s.toLowerCase();
    for (const [key, text] of Object.entries(D.wording)) {
        ok(!D.causalDenylist.some(p => lower(text).includes(p)), `template ${key} has no causal phrase`);
    }
    for (const a of answers) ok(!D.causalDenylist.some(p => lower(a).includes(p)), 'a produced answer has no causal phrase');
    ok(D.causalDenylist.includes('because of') && D.causalDenylist.length >= 8, 'denylist is data and not empty');
    throws(() => directionLine({ outcome: 'nonsense' }), /no wording/, 'an unknown outcome fails loudly');

    console.log(`verify_bridge_direction: ${passed} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
