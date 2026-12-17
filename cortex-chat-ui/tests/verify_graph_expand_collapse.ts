/**
 * Graph view: expand → collapse (2026-10-28). Run: `npm test` (node, TypeScript type stripping).
 *
 * Reproduces the production report: career map with 6 nodes (person + 5 career categories);
 * double-clicking "Open Source & Independent Ventures" fetched 2 neighbours, and the merge regrouped
 * the WHOLE graph (7a3f525, 2026-09-17), folding all 5 categories, the expanded one included, into
 * "Categories (5)": 6 → 3 nodes, nothing left to collapse. Also: auto-fit zoom bounds (S2-58 follow-up).
 * Pure functions only (utils/graphConstants.ts); the collapse step mirrors handleNodeDoubleClick.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    finalizeGraphForRender, mergeFragmentNodes, clampZoom,
    GRAPH_AUTOFIT_MIN_ZOOM, GRAPH_AUTOFIT_MAX_ZOOM,
    snapshotGraph, pushBounded, applyAffordanceFlags, GRAPH_UNDO_STACK_LIMIT,
    collapsePlan, applyCollapse, linkNodeExpandable, NODE_SINGLE_CLICK_DELAY_MS, deduplicateNodes,
} from '../utils/graphConstants.ts';

let passed = 0;
const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); passed++; };
const eq = (a: unknown, b: unknown, msg: string) => { assert.deepEqual(a, b, msg); passed++; };

const CATEGORIES = ['Open Source & Independent Ventures', 'Professional Experience', 'Thought Leadership',
    'Education & Continuous Learning', 'Hackathons'];
function careerMap() {
    const nodes: any[] = [{ id: 'p', node_id: 'n-p', name: 'Sangeetha Ramadurai', type: 'Person' }]
        .concat(CATEGORIES.map((name, i) => ({ id: `c${i}`, node_id: `n-c${i}`, name, type: 'Category' })));
    const links: any[] = CATEGORIES.map((_, i) => ({ source: 'p', target: `c${i}`, type: 'HAS_PORTFOLIO' }));
    return { nodes, links };
}

// The expansion merge as parseDataToGraph does it (fragment branch), then finalize.
function expand(prev: { nodes: any[]; links: any[] }, fragment: { nodes: any[]; links: any[] }, keep: boolean) {
    const nodes = [...prev.nodes], links = [...prev.links];
    const onScreen = new Set<string>(nodes.map(n => n.id));
    const remap = mergeFragmentNodes(nodes, fragment.nodes);
    const id = (x: string) => remap.get(x) || x;
    fragment.links.forEach(l => links.push({ ...l, source: id(l.source), target: id(l.target) }));
    return finalizeGraphForRender(nodes, links, false, undefined, keep ? onScreen : undefined);
}

// The server returns the expanded category under a DIFFERENT id (elementId vs on-screen id) with
// the same node_id, plus two Project neighbours.
const fragment = {
    nodes: [
        { id: '4:abc:677', node_id: 'n-c0', name: CATEGORIES[0], type: 'Category' },
        { id: 'x1', node_id: 'n-x1', name: 'Cortex-Drive', type: 'Project' },
        { id: 'x2', node_id: 'n-x2', name: 'Side Project', type: 'Project' },
    ],
    links: [{ source: '4:abc:677', target: 'x1', type: 'CONTAINS' }, { source: '4:abc:677', target: 'x2', type: 'CONTAINS' }],
};

// ── the bug, as it was (no keepIds) ─────────────────────────────────────────────────────────────
{
    const before = careerMap();
    const after = expand(before, fragment, false);
    ok(!after.nodes.some(n => n.id === 'c0'), 'old behaviour reproduced: the expanded category is folded into a grouper');
    ok(after.nodes.some(n => String(n.name).startsWith('Categories (')), 'old behaviour reproduced: "Categories (n)" appears');
}

// ── fixed ───────────────────────────────────────────────────────────────────────────────────────
{
    const before = careerMap();
    const after = expand(before, fragment, true);
    const ids = new Set(after.nodes.map(n => n.id));
    ok(before.nodes.every(n => ids.has(n.id)), 'every node already on screen survives the expansion with its id');
    ok(!after.nodes.some(n => n.id === '4:abc:677'), 'the fetched copy of the expanded node merged into the on-screen one');
    ok(after.links.some(l => l.source === 'c0' && !before.nodes.some(b => b.id === l.target)),
       'fetched links are re-pointed at the on-screen node (to the new neighbours or their grouper)');
    const contributed = new Set(after.nodes.map(n => n.id).filter(id => !before.nodes.some(b => b.id === id)));
    ok(contributed.size > 0, 'the expansion added nodes');

    // collapse (handleNodeDoubleClick's collapse branch)
    const nodes = after.nodes.filter(n => !contributed.has(n.id));
    const links = after.links.filter(l => nodes.some(n => n.id === l.source) && nodes.some(n => n.id === l.target));
    eq(new Set(nodes.map(n => n.id)), new Set(before.nodes.map(n => n.id)), 'collapse restores exactly the original nodes');
    eq(links.length, before.links.length, 'collapse restores exactly the original links');

    // expand again → same result; two different categories one after the other both stay
    const again = expand({ nodes, links }, fragment, true);
    eq(again.nodes.length, after.nodes.length, 'expand → collapse → expand gives the same graph');
    const second = expand(after, { nodes: [{ id: 'y1', node_id: 'n-y1', name: 'Hack 1', type: 'Hackathon' },
        { id: 'y2', node_id: 'n-y2', name: 'Hack 2', type: 'Hackathon' }],
        links: [{ source: 'c4', target: 'y1' }, { source: 'c4', target: 'y2' }] }, true);
    ok(after.nodes.every(n => second.nodes.some(m => m.id === n.id)), 'a second expansion leaves the first one intact');
}

// ── merge keeps ids, fills fields ───────────────────────────────────────────────────────────────
{
    const nodes: any[] = [{ id: 'a', node_id: 'N1', name: 'A', type: 'Topic' }];
    const remap = mergeFragmentNodes(nodes, [{ id: 'elem-1', node_id: 'N1', name: 'A', type: 'Topic', description: 'd' } as any,
        { id: 'b', name: 'B', type: 'Topic' } as any]);
    eq(nodes.map(n => n.id), ['a', 'b'], 'matched node keeps its id; new node appended');
    eq((nodes[0] as any).description, 'd', 'fetched fields are taken over');
    eq([...remap], [['elem-1', 'a']], 'remap returned for the fetched id');
}

// ── merge never overwrites what the on-screen node already has (2026-11-03) ──────────────────────
{
    const nodes: any[] = [{ id: 'a', node_id: 'N1', name: 'Graph RAG', type: 'Project', description: 'full text',
        is_bento_eligible: true, relevance_tier: 'related' }];
    // An intermediate node of a bridge path arrives thin: no description, is_bento_eligible false.
    mergeFragmentNodes(nodes, [{ id: 'elem-1', node_id: 'N1', name: 'Graph RAG', type: 'Project', description: '',
        is_bento_eligible: false, is_bridge: true, has_federated_bridge: true, relevance_tier: 'structural' } as any]);
    eq(nodes[0].description, 'full text', 'description kept');
    eq(nodes[0].is_bento_eligible, true, 'is_bento_eligible kept');
    eq(nodes[0].is_bridge, true, 'missing field filled');
    eq(nodes[0].has_federated_bridge, true, 'bridge annotation added');
    eq(nodes[0].relevance_tier, 'structural', 'per-run bridge field refreshed');
    eq(nodes[0].id, 'a', 'id kept');
}

// ── undo: snapshots are isolated from later merges; the stack is bounded ─────────────────────────
{
    const live = careerMap();
    const snap = snapshotGraph(live);
    applyAffordanceFlags(live.nodes, live.links);              // sets flags on live node objects in place
    mergeFragmentNodes(live.nodes, [{ id: 'z', node_id: 'n-z', name: 'Z', type: 'Topic' } as any]);
    eq(snap.nodes.length, 6, 'snapshot keeps the pre-merge node count');
    ok(snap.nodes.every(n => (n as any).isExpandable === undefined), 'in-place flag writes do not reach the snapshot');
    let stack: number[] = [];
    for (let i = 0; i < GRAPH_UNDO_STACK_LIMIT + 3; i++) stack = pushBounded(stack, i);
    eq(stack.length, GRAPH_UNDO_STACK_LIMIT, 'stack capped at GRAPH_UNDO_STACK_LIMIT');
    eq(stack[0], 3, 'oldest entries dropped first');
}

// ── undo is pushed before every bridge/expand/collapse merge and cleared on redraw ───────────────
{
    const src = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
    const pushes = src.split('pushUndo();').length - 1;
    ok(pushes >= 6, `pushUndo called at the bridge, collapse and four expand paths (found ${pushes})`);
    const parts = src.split('pushUndo();').slice(1);
    ok(parts.every(p => /^\s*(const newGraph = parseDataToGraph\(results, graphData\);\s*|const bloom = bloomGrouper\([^;]*;\s*)?setGraphData\(/.test(p)),
       'each pushUndo is immediately followed by the setGraphData it protects');
    eq(src.split('setLastBridge(null);').length, src.split('setUndoStack([]);').length,
       'every place that resets the last bridge also clears the undo stack');
}

// ── auto-fit zoom bounds ────────────────────────────────────────────────────────────────────────
eq(clampZoom(6, GRAPH_AUTOFIT_MIN_ZOOM, GRAPH_AUTOFIT_MAX_ZOOM), 1, 'small graph: never zoomed in past normal size');
eq(clampZoom(0.08, GRAPH_AUTOFIT_MIN_ZOOM, GRAPH_AUTOFIT_MAX_ZOOM), 0.35, 'large graph: never below the readable floor');
eq(clampZoom(0.6, GRAPH_AUTOFIT_MIN_ZOOM, GRAPH_AUTOFIT_MAX_ZOOM), 0.6, 'in range: unchanged');

// ── collapse reads its refs before scheduling the state update (event-order loophole) ───────────
{
    const src = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
    const start = src.indexOf('if (expandedNodes.current.has(nodeKey)) {');
    const block = src.slice(start, src.indexOf('clearKeys.forEach(', start));
    ok(start > 0 && block.indexOf('collapseCascade(') > 0 && block.indexOf('collapseCascade(') < block.indexOf('setGraphData('),
       'collapse computes what to remove before setGraphData (its updater may run after the refs are cleared)');
    ok(src.indexOf('if (expandedNodes.current.has(nodeKey)) {') < src.indexOf('if (!freshNode.isGrouper && !freshNode.isExpandable)'),
       'collapse is checked before the expandability check');
}

// Shared expand/collapse for the dashboard and the share-link page (2026-12-01).
{
    const exp = new Set(['a', 'b']);
    const contrib = new Map([['a', new Set(['x', 'y'])], ['b', new Set(['y', 'z'])]]);
    eq([...collapsePlan('a', exp, contrib)], ['x'], 'collapse keeps a node another expansion also added');
    const g = { nodes: [{ id: 'a', isExpanded: true }, { id: 'x' }, { id: 'y' }], links: [{ source: 'a', target: 'x' }, { source: 'a', target: 'y' }] };
    const after = applyCollapse(g, 'a', new Set(['x']));
    eq(after.nodes.map(n => n.id), ['a', 'y'], 'collapsed node stays, its own additions go');
    eq(after.nodes[0].isExpanded, false, 'no longer marked expanded');
    eq(after.links.length, 1, 'links to removed nodes go');
    const links = [{ source: 'p', target: 'c' }];
    ok(linkNodeExpandable({ id: 'c', neighbours: 3 }, links, true), '⊕ when the link can show more than is on screen');
    ok(!linkNodeExpandable({ id: 'c', neighbours: 1 }, links, true), 'no ⊕ when everything next to it is already shown');
    ok(!linkNodeExpandable({ id: 'c', neighbours: 9 }, links, false), 'no ⊕ when the link does not allow exploring');
    ok(!linkNodeExpandable({ id: 'c' }, links, true), 'no ⊕ without a server count');
    ok(NODE_SINGLE_CLICK_DELAY_MS >= 200, 'single click waits long enough for a double-click to cancel it');
    const page = readFileSync(new URL('../app/graph-view/[token]/page.tsx', import.meta.url), 'utf8');
    ok(/collapseCascade\(key, expandedKeys\.current, contributions\.current\)/.test(page) && /handleUndo/.test(page),
       'link page uses the shared collapse and has undo');
    ok(/singleClickTimer\.current = setTimeout/.test(page), 'link page delays single click like the dashboard');
}

// Duplicate names: unique chart key, readable label (2026-12-01).
{
    const T = 'BERT: Pre-training';
    const r = deduplicateNodes([{ id: 'd', name: T, type: 'DocumentSource' }, { id: 's1', name: T, type: 'Section' }, { id: 's2', name: T, type: 'Section' }] as any[], []);
    eq(new Set(r.nodes.map((n: any) => n.name)).size, 3, 'chart keys stay unique');
    eq(r.nodes.map((n: any) => n.displayName || n.name), [T, T, T], 'everyone still sees the real title, no type or id suffix');
    const g = readFileSync(new URL('../components/EnterpriseGraph.tsx', import.meta.url), 'utf8');
    ok(/baseLabel = params\.data\.displayName \|\|/.test(g) && /const name = params\.data\.displayName \|\|/.test(g), 'canvas label and tooltip use displayName');
}

console.log(`verify_graph_expand_collapse: ${passed} checks passed`);
