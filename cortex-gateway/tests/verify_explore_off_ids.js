'use strict';
/**
 * Regression (release check 2026-12-16): with "explore further" OFF, node_details for a node IN the view answered 403
 * because the page sends the Neo4j elementId ("4:<uuid>:<n>") while the view/layout is keyed by node_id (UUID).
 * Fixtures are REAL-shaped: every node has both `node_id` (UUID) and `id`/`element_id` (elementId), as
 * ExpertTools._shared_view_node returns them. The Bento fake applies the same rules as ExpertTools.node_adjacent
 * (either id form matches the node and the candidates; in_view / adjacent / canonical node_id are returned).
 *   node tests/verify_explore_off_ids.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createShareLinks, LINK_TYPES } = require('../utils/share_links');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };
const quiet = { log() {}, error() {}, warn() {} };
const LINK = '11111111-2222-3333-4444-555555555555';

const N = {   // the graph: person -- project (in view); project -- tech (direct neighbour of the view); far (no edge to the view)
    person:  { node_id: '71d3da73-0000-4000-8000-000000000001', id: '4:a90eaf7d-022e-4717-affe-f53c867f3b8f:26', name: 'Person' },
    project: { node_id: '71d3da73-0000-4000-8000-000000000002', id: '4:a90eaf7d-022e-4717-affe-f53c867f3b8f:27', name: 'Cortex-Drive' },
    tech:    { node_id: '71d3da73-0000-4000-8000-000000000003', id: '4:a90eaf7d-022e-4717-affe-f53c867f3b8f:28', name: 'Neo4j' },
    far:     { node_id: '71d3da73-0000-4000-8000-000000000004', id: '4:a90eaf7d-022e-4717-affe-f53c867f3b8f:99', name: 'Elsewhere' },
};
for (const n of Object.values(N)) n.element_id = n.id;
const EDGES = [['person', 'project'], ['project', 'tech']];
const byAnyId = id => Object.values(N).find(n => n.node_id === id || n.element_id === id);

/** What Bento's node_adjacent returns for these fixtures (same rules as the Cypher). */
function bentoNodeAdjacent(id, candidates) {
    const c = byAnyId(id);
    if (!c) return { visible: false, in_view: false, adjacent: false, node_id: null };
    const cand = new Set(candidates);
    const inCand = n => cand.has(n.node_id) || cand.has(n.element_id);
    const key = Object.keys(N).find(k => N[k] === c);
    const adjacent = EDGES.some(([a, b]) => (a === key && inCand(N[b])) || (b === key && inCand(N[a])));
    return { visible: true, in_view: inCand(c), adjacent, node_id: c.node_id };
}

function make(type, layoutKeys) {
    const calls = [];
    const link = { link_id: LINK, org_id: 'org', link_type: type, capabilities: { expand: false }, layout_node_ids: layoutKeys.map(k => N[k].node_id) };
    const viewKeys = type === LINK_TYPES.PROFILE ? ['person', 'project'] : layoutKeys;
    const bento = {
        async profileGraph() { calls.push('profileGraph'); return { nodes: viewKeys.map(k => ({ ...N[k] })), links: [] }; },
        async nodesByIds(ids) { calls.push('nodesByIds'); return { nodes: ids.map(i => byAnyId(i)).filter(Boolean), links: [] }; },
        async nodeAdjacent(id, org, principal, candidates) { calls.push('adj:' + id); return bentoNodeAdjacent(id, candidates); },
    };
    return { calls, link, links: createShareLinks({ db: {}, permify: {}, bento, redis: {}, secret: 'x'.repeat(40), frontendUrl: 'https://a', log: quiet }) };
}

(async () => {
    for (const [label, type, layout] of [['graph link', LINK_TYPES.GRAPH, ['person', 'project']], ['live profile link', LINK_TYPES.PROFILE, ['person']]]) {
        const { link, links, calls } = make(type, layout);
        // in the view, asked by elementId (what the page sends) and by node_id: allowed, canonical node_id returned
        for (const key of ['person', 'project']) {
            for (const form of ['id', 'node_id']) {
                const r = await links.authorizeNodeDetails(link, { nodeId: N[key][form] });
                eq([r.ok, r.nodeId], [true, N[key].node_id], `${label}: in-view node ${key} asked by ${form} is allowed (canonical node_id returned)`);
            }
        }
        // a direct neighbour of the view, either form
        for (const form of ['id', 'node_id']) {
            const r = await links.authorizeNodeDetails(link, { nodeId: N.tech[form] });
            eq([r.ok, r.nodeId], [true, N.tech.node_id], `${label}: direct neighbour asked by ${form} is allowed`);
        }
        // far node, either form: refused
        for (const form of ['id', 'node_id']) {
            const r = await links.authorizeNodeDetails(link, { nodeId: N.far[form] });
            eq([r.ok, r.status], [false, 403], `${label}: far node asked by ${form} is refused (403)`);
        }
        eq((await links.authorizeNodeDetails(link, { nodeId: '4:no:such:node' })).status, 403, `${label}: unknown id refused`);
        eq(await links.authorizeNodeDetails(link, { nodeName: 'cortex-drive' }), { ok: true, nodeId: N.project.node_id }, `${label}: name only resolves to the canonical node_id`);
        ok(calls.length > 0, `${label}: exercised`);
    }
    {   // the old failure: elementId of an in-view node of a GRAPH link must not depend on the layout holding elementIds
        const { link, links } = make(LINK_TYPES.GRAPH, ['person']);
        eq((await links.authorizeNodeDetails(link, { nodeId: N.person.id })).ok, true, 'regression: graph link, elementId of a layout node → allowed');
    }
    {   // expand ON: the elementId is passed through unchanged and Bento's get_node_details matches either form (see source check)
        const { link, links } = make(LINK_TYPES.GRAPH, ['person']);
        link.capabilities = { expand: true };
        eq(await links.authorizeNodeDetails(link, { nodeId: N.far.id }), { ok: true, nodeId: N.far.id }, 'expand on: any id form is passed on to Bento');
    }
    {   // a node with no node_id is answered with its elementId (Bento resolves both), on every path; no error
        const errors = [];
        const lone = { id: '4:e:7', element_id: '4:e:7', name: 'Lone' };   // no node_id
        const links = createShareLinks({ db: {}, permify: {}, redis: {}, secret: 'x'.repeat(40), frontendUrl: 'https://a', log: { ...quiet, error: m => errors.push(m) },
                                         bento: { async nodeAdjacent() { return { visible: true, in_view: false, adjacent: true, node_id: '4:e:7' }; },
                                                  async profileGraph() { return { nodes: [lone], links: [] }; },
                                                  async nodesByIds() { return { nodes: [lone], links: [] }; } } });
        const graph = { link_id: LINK, org_id: 'org', link_type: LINK_TYPES.GRAPH, capabilities: { expand: false }, layout_node_ids: ['x'] };
        eq(await links.authorizeNodeDetails(graph, { nodeId: '4:e:7' }), { ok: true, nodeId: '4:e:7' }, 'adjacent node without node_id: its elementId is forwarded');
        const profile = { ...graph, link_type: LINK_TYPES.PROFILE };
        eq(await links.authorizeNodeDetails(profile, { nodeId: '4:e:7' }), { ok: true, nodeId: '4:e:7' }, 'profile in-view node without node_id: elementId forwarded');
        eq(await links.authorizeNodeDetails(graph, { nodeName: 'Lone' }), { ok: true, nodeId: '4:e:7' }, 'name-only: the view node\'s elementId when it has no node_id');
        eq((await links.authorizeNodeDetails(graph, { nodeName: 'Nobody' })).status, 403, 'name-only, not in the view: refused, never a name lookup outside the view');
        eq(errors.length, 0, 'no error log for a node without node_id');
    }
    {   // profile layout sends one id per node (node_id), so batches are not doubled
        const sent = [];
        const links = createShareLinks({ db: {}, permify: {}, redis: {}, secret: 'x'.repeat(40), frontendUrl: 'https://a', log: quiet,
            bento: { async profileGraph() { return { nodes: [{ ...N.person }, { ...N.project }], links: [] }; },
                     async nodeAdjacent(id, o, p, cands) { sent.push(cands); return bentoNodeAdjacent(id, cands); } } });
        await links.authorizeNodeDetails({ link_id: LINK, org_id: 'org', link_type: LINK_TYPES.PROFILE, capabilities: { expand: false }, layout_node_ids: [N.person.node_id] }, { nodeId: N.tech.id });
        eq(sent, [[N.person.node_id, N.project.node_id]], 'profile candidates: node_ids only');
    }
    {   // saved copy (paused graph) matches either id form too, and finds members by the FOUND node's node_id
        const snap = { graph: { nodes: [{ ...N.person }], links: [] }, members: { [N.person.node_id]: [{ name: 'Member' }] }, captured_at: 't' };
        const links = createShareLinks({ db: {}, permify: {}, bento: {}, redis: {}, secret: 'x'.repeat(40), frontendUrl: 'https://a', log: quiet,
                                         snapshots: { readCopy: async () => snap, notifyPaused() {} } });
        const saved = await links.savedDetails({ link_id: LINK }, N.person.id);
        eq([!!saved && saved.saved, saved.members], [true, [{ name: 'Member' }]], 'paused: the saved card is found by elementId, with the members stored under its node_id');
    }

    // Bento side: the same id handling for expand, grouper members and adjacency (source checks; offline Python tests cover the Cypher)
    const py = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'mcp_server', 'expert_tools.py'), 'utf8');
    ok(/MATCH \(c\) WHERE \{self\._id_pred\('c', node_id\)\}/.test(py) && /MATCH \(g\) WHERE \{self\._id_pred\('g', node_id\)\}/.test(py) && /THEN """ \+ self\._id_pred\('n', node_id, 'node_id'\)/.test(py),
       'graph_neighbourhood (expand), node_adjacent and group_members all select by either id form');
    console.log(`verify_explore_off_ids: ${passed} checks passed`);
})().catch(e => { console.error('verify_explore_off_ids FAILED:', e.stack || e.message); process.exit(1); });
