'use strict';
/**
 * Unified shares phase 2 (2026-10-29): "Shared with me" + suggested questions.
 * - every suggested-question template routes to the shared item's domain for a recipient who can
 *   open that item (classifyDomain with the recipient's routing lookups, AP-30);
 * - the list keeps only items the user can still open, de-duplicates direct + group, names the sharer.
 * Run: node tests/verify_received_shares.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createReceivedShares, suggestedQuestions, RECEIVED_SQL, RECEIVED_SHARES_LIMITS } = require('../utils/received_shares');
const { classifyDomain, buildRoutingLookups } = require('../utils/intent_classifier');
const SUGGESTED = require('../config/suggested_questions.json');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const quiet = fn => async (...a) => {
    const l = console.log, w = console.warn; console.log = () => {}; console.warn = () => {};
    try { return await fn(...a); } finally { console.log = l; console.warn = w; }
};

// Node type → the domain its catalog entry has (entity_catalog.py) and a realistic title.
const ITEMS = {
    DocumentSource: ['document', 'BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding'],
    WebsiteSource: ['website', 'Graph database - Wikipedia'],
    Project: ['career', 'Cortex-Drive'],
    Company: ['career', 'JPMorgan Chase'],
    ThoughtLeadership: ['career', 'InfoQ: Architectural Shifts for Platform Engineers in the Age of AI'],
    Hackathon: ['career', 'Open-Source AI Agents Contribution @ JPMC'],
    Episode: ['podcast', 'Anthropic And Model Context Protocol (MCP) With David Soria Parra'],
    Podcast: ['podcast', 'The Data Exchange'],
};

(async () => {
    // ── templates ─────────────────────────────────────────────────────────────────────────────
    eq(Object.keys(SUGGESTED.by_type).sort(), Object.keys(ITEMS).sort(), 'every configured type is covered by this test');
    eq(suggestedQuestions('Project', 'Cortex-Drive'), ['What was built in Cortex-Drive?', 'Which technologies were used in Cortex-Drive?'],
       'templates filled with the exact title');
    eq(suggestedQuestions('Unknown', 'X'), ['Tell me about X.'], 'unknown type: the default template');
    eq(suggestedQuestions('Project', ''), [], 'no title: no questions');
    ok(suggestedQuestions('DocumentSource', 'D').length <= SUGGESTED.max_per_item, 'at most max_per_item');

    process.env.ENABLE_DOCUMENT_DOMAIN = 'true';
    const classify = quiet(classifyDomain);
    for (const [type, [domain, title]] of Object.entries(ITEMS)) {
        const catalog = { entries: [{ name: title, domain, node_id: `n-${type}`, tier: 'org' }], bridge_entities: {} };
        const recipient = buildRoutingLookups(catalog, { isOwner: false, allowedIds: [`n-${type}`] });
        for (const q of suggestedQuestions(type, title)) {
            eq((await classify(q, null, recipient)).domain, domain, `${type}: "${q}" → ${domain}`);
        }
    }
    delete process.env.ENABLE_DOCUMENT_DOMAIN;

    // ── list ──────────────────────────────────────────────────────────────────────────────────
    const rows = [
        { grant_id: 'g1', root_node_id: 'doc', grant_type: 'node', node_count: 300, issued_by: 'owner', issued_at: 't2', assignee_type: 'user' },
        { grant_id: 'g1', root_node_id: 'doc', grant_type: 'node', node_count: 300, issued_by: 'owner', issued_at: 't2', assignee_type: 'group', group_name: 'Core' },
        { grant_id: 'g2', root_node_id: 'gone', grant_type: 'node', node_count: 1, issued_by: 'owner', issued_at: 't1', assignee_type: 'user' },
        { grant_id: 'g3', root_node_id: 'proj', grant_type: 'graph_island', node_count: 4, issued_by: 'admin', issued_at: 't0', assignee_type: 'group', group_name: 'Core' },
    ];
    let asked = null;
    const shares = createReceivedShares({
        db: { async query(sql, params) { assert.strictEqual(params[0], 'me'); return { rows }; } },
        bento: { async nodesByIds(ids, tenant, principal) { asked = { ids, tenant, principal };
            return { nodes: [{ node_id: 'doc', name: 'BERT', type: 'DocumentSource' }, { node_id: 'proj', name: 'Cortex-Drive', type: 'Project' }] }; } },
        userName: async sub => ({ owner: 'Sangeetha R', admin: '' }[sub]),
        log: { log() {} },
    });
    const listed = await shares.list({ userId: 'me', tenantId: 'personal:me' });
    const items = listed.items;
    eq([listed.total, listed.shown, listed.truncated], [2, 2, false], 'total/shown reported, not truncated');
    eq(asked, { ids: ['doc', 'gone', 'proj'], tenant: 'personal:me', principal: 'me' }, "roots are checked under the user's OWN permissions");
    eq(items.map(i => i.grantId), ['g1', 'g3'], 'a root the user can no longer open is not listed; a grant reaching them twice is listed once');
    eq(items[0].via, { direct: true }, 'direct share wins over the same grant through a group');
    eq(items[1].via, { group: 'Core' }, 'group share names the group');
    eq([items[0].sharedBy, items[1].sharedBy], ['Sangeetha R', 'Someone'], 'sharer named; unknown name → "Someone"');
    eq(items[0].questions[0], 'Summarise BERT.', 'suggested questions attached');
    eq(items[0].nodeCount, 300, 'node count from the grant');
    eq(await createReceivedShares({ db: { async query() { return { rows: [] }; } }, bento: {}, log: { log() {} } }).list({ userId: 'me' }), { items: [], total: 0, shown: 0, truncated: false },
       'nothing shared: empty list, no Bento call');

    {   // A4-M2: chunk by the Bento cap (mirrored from schema_guard), report total vs shown, never drop silently
        const py = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'mcp_server', 'schema_guard.py'), 'utf8');
        const resolve = name => { const v = new RegExp(`^${name}\\s*=\\s*(\\w+)`, 'm').exec(py)[1]; return /^\d+$/.test(v) ? Number(v) : resolve(v); };
        const pyMax = resolve('NODES_BY_IDS_MAX_IDS');
        eq(RECEIVED_SHARES_LIMITS.nodes_by_ids_max_ids, pyMax, 'config mirrors schema_guard.NODES_BY_IDS_MAX_IDS');
        const CAP = RECEIVED_SHARES_LIMITS.nodes_by_ids_max_ids, MAXR = RECEIVED_SHARES_LIMITS.max_roots;
        const many = n => Array.from({ length: n }, (_, i) => ({ grant_id: `G${i}`, root_node_id: `r${i}`, grant_type: 'node', node_count: 1,
                                                              issued_by: 'o', issued_at: 't', assignee_type: 'user' }));
        const run = async n => {
            const calls = [];
            const s = createReceivedShares({
                db: { async query() { return { rows: many(n) }; } },
                bento: { async nodesByIds(ids) { calls.push(ids.length); return { nodes: ids.map(id => ({ node_id: id, name: id, type: 'Project' })) }; } },
                log: { log() {}, warn() {} },
            });
            return { r: await s.list({ userId: 'me', tenantId: 't' }), calls };
        };
        const a = await run(CAP + 5);
        eq([a.calls, a.r.shown, a.r.total, a.r.truncated], [[CAP, 5], CAP + 5, CAP + 5, false], 'more than the cap: chunked calls, nothing lost');
        const b = await run(MAXR + 7);
        eq([b.r.shown, b.r.total, b.r.truncated, Math.max(...b.calls) <= CAP], [MAXR, MAXR + 7, true, true], 'beyond max_roots: truncated, total vs shown reported');
    }

    ok(/sg\.issued_by <> \$1/.test(RECEIVED_SQL), 'never lists your own shares');
    ok(/group_members WHERE user_sub = \$1/.test(RECEIVED_SQL), 'includes shares to groups the user belongs to');
    ok(/sg\.expires_at IS NULL OR sg\.expires_at > now\(\)/.test(RECEIVED_SQL) && /ra\.status = 'active' AND sg\.status = 'active'/.test(RECEIVED_SQL),
       'only active, unexpired grants and assignments');

    const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    ok(/app\.get\('\/api\/share\/received', authMiddleware,/.test(src), 'endpoint is behind authMiddleware');
    ok(/receivedShares\.list\(\{ userId: req\.headers\['x-user-id'\]/.test(src), 'lists for the gateway-assigned user only (AP-23)');

    console.log(`verify_received_shares: ${passed} checks passed`);
})().catch(err => { console.error('FAIL:', err.message); process.exit(1); });
