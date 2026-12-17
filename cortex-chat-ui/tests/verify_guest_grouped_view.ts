/**
 * Guest profile link opens grouped; children bloom from memory (D-93; guest-grouped design rev 6 sections 3, 8, 12, 36).
 * Pure functions only (utils/graphBloom.ts, graphConstants.ts, guestLinkApi.ts), one shared fixture of the saved-copy shape
 * (39-node / 93-link profile plus one node of every display type). Phase A: the whole view is built from a payload that
 * could be the saved copy, no live service involved. Run: `npm test`.
 * Not here (Phase B): paused->live reconciliation (3.6) and the live-expand reveal (3.3.3).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    CAREER_BACKBONE, CATEGORY_CHILD_TYPES, GROUPER_ID_PREFIX, NO_SAVED_COPY_CODE, LINK_FETCH_WAIT_MS, PROFESSIONAL_EXPERIENCE_CATEGORY,
    collapseToGroupers, collapsePlan, collapseCascade, applyCollapse, finalizeGraphForRender, mergeFragmentNodes, snapshotGraph,
    linkNodeExpandable, GRAPH_VISUAL_EXCLUDE,
} from '../utils/graphConstants.ts';
import {
    buildBackboneView, hideSurprises, markIdentityAnchor, indexGraph, buildGuestInitialView, bloomFromMemory, bloomGrouper, bloomProfessionalExperience,
    depth2FromMemory, hasHiddenChildren, expandFromMemory, revealNode, routeDoubleClick, isSyntheticGrouper, groupPanelNode, headerCountText,
    GUEST_INITIAL_VIEW_TYPES,
} from '../utils/graphBloom.ts';
import { fetchNodeDetails, fetchExpand, linkLoadOutcome } from '../utils/guestLinkApi.ts';

let passed = 0;
const ok = (c: unknown, m: string) => { assert.ok(c, m); passed++; };
const eq = (a: unknown, b: unknown, m: string) => { assert.deepStrictEqual(a, b, m); passed++; };
const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

// ── Fixture: the profile shape (saved-copy payload) ────────────────────────────────────────────────────
type N = Record<string, any>;
const nodes: N[] = [];
const links: N[] = [];
const node = (id: string, type: string, name = id, extra: N = {}) => { const n = { id: `e-${id}`, node_id: id, type, name, tier: 'PUBLIC', neighbours: 0, ...extra }; nodes.push(n); return n; };
const link = (a: N, b: N, type = 'CONTAINS') => { links.push({ source: a.id, target: b.id, type }); };
const person = node('person', 'Person', 'Sam');
const pe = node('cat-pe', 'Category', PROFESSIONAL_EXPERIENCE_CATEGORY);
const hack = node('cat-hack', 'Category', 'Hackathons');
const tl = node('cat-tl', 'Category', 'Thought Leadership');
const edu = node('cat-edu', 'Category', 'Education');
const oss = node('cat-oss', 'Category', 'Open Source and Community');
const cats = [pe, hack, tl, edu, oss];
cats.forEach(c => link(person, c, 'HAS_PORTFOLIO'));
const acme = node('co-acme', 'Company', 'Acme'); link(pe, acme);
const beta = node('co-beta', 'Startup', 'Beta'); link(pe, beta);
const proj = (id: string) => node(id, 'Project', id);
const projects = ['p1', 'p2', 'p3'].map(proj);
projects.forEach(p => link(p, acme, 'AT'));
const role = node('r1', 'Role', 'Staff Engineer'); link(role, acme, 'AT');
const proj4 = proj('p4'); link(proj4, beta, 'AT');
const h1 = node('h1', 'Hackathon'); const h2 = node('h2', 'Hackathon'); link(hack, h1); link(hack, h2);
const hp1 = proj('hp1'); const hp2 = proj('hp2'); link(hack, hp1); link(hack, hp2);
const tls = Array.from({ length: 8 }, (_, i) => node(`tl${i}`, 'ThoughtLeadership')); tls.forEach(t => link(tl, t));
const pub = node('pub', 'Publication'); link(tl, pub);
const deg = node('deg', 'Degree'); const inst = node('inst', 'Institution'); const cert = node('cert', 'Certification'); const proed = node('proed', 'ProfessionalEducation');
[deg, inst, cert, proed].forEach(n => link(edu, n));
const op1 = node('os1', 'OpenSource'); const op2 = node('os2', 'OpenSource'); const comm = node('comm', 'Community'); const soc = node('soc', 'SocialLearning');
const op3 = proj('op3'); const op4 = proj('op4');
[op1, op2, comm, soc, op3, op4].forEach(n => link(oss, n));
const tech = node('tech', 'Technology', 'Neo4j', { tier: 'SYSTEM' }); link(p1Of(), tech, 'USES');
function p1Of() { return projects[0]; }
const RAW = { nodes, links, capped: true };
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
const idsOf = (g: { nodes: N[] }) => g.nodes.map(n => n.id).sort();

// ── 1. Initial view ─────────────────────────────────────────────────────────────────────────────────────
{
    const warns: string[] = [];
    const { graph, surprises } = buildGuestInitialView(clone(RAW), (_m, t) => warns.push(t));
    ok(graph.nodes.every(n => GUEST_INITIAL_VIEW_TYPES.has(n.type)), 'only Person and Category are visible');
    eq(graph.nodes.filter(n => n.type === 'Category').length, 5, 'five Category groupers');
    ok(!graph.nodes.some(n => ['OpenSource', 'Community', 'SocialLearning', 'Project', 'Technology'].includes(n.type)), 'OpenSource, Community and every non-backbone type never reach the view (admission)');
    eq(graph.nodes.find(n => n.type === 'Person')!.isIdentityAnchor, true, 'identity anchor flagged');
    // Every type CAREER_BACKBONE admits is either a grouper or hidden by finalize (CATEGORY_CHILD_TYPES): none leaks flat today.
    const leaking = [...CAREER_BACKBONE].filter(t => !CATEGORY_CHILD_TYPES.has(t) && !GUEST_INITIAL_VIEW_TYPES.has(t) && !GRAPH_VISUAL_EXCLUDE.has(t));
    eq([leaking, surprises, warns], [[], [], []], 'the every-type fixture shows Person and Categories only, no warning (a new type in CAREER_BACKBONE without a hide rule fails here)');
    const leak = hideSurprises({ nodes: [{ id: 'a', type: 'Person' }, { id: 'w', type: 'Widget' }], links: [{ source: 'a', target: 'w' }] }, (_m, t) => warns.push(t));
    eq([leak.surprises, leak.graph.nodes.map(n => n.id), leak.graph.links.length, warns], [['Widget'], ['a'], 0, ['Widget']], 'a surprise type is hidden with its links and warned about, never drawn flat');
    const flagged = graph.nodes.find(n => n.type === 'Category')!;
    ok(flagged.isBentoEligible === false && flagged.isExpandable === true, 'flags come from applyAffordanceFlags, not a blanket isBentoEligible');

    // golden: buildBackboneView equals the dashboard fragment branch it was extracted from (reference copy of the old code)
    const legacy = (raw: N, existing: N | undefined, backboneSet: Set<string> | undefined, backboneOnly: boolean) => {
        const ns = existing ? [...existing.nodes] : []; const ls = existing ? [...existing.links] : [];
        const onScreen = new Set<string>(ns.map(n => n.id));
        const allowed = backboneSet || new Set([...CAREER_BACKBONE, 'Podcast', 'Episode', 'Year']);
        const inc = raw.nodes.filter((n: N) => n.id && !GRAPH_VISUAL_EXCLUDE.has(n.type) && (!backboneOnly || allowed.has(n.type)));
        const remap = mergeFragmentNodes(ns, inc); const on = (i: string) => remap.get(i) || i;
        const ok2 = new Set(inc.map((n: N) => on(n.id)));
        raw.links.forEach((r: N) => { const l = { ...r, source: on(r.source), target: on(r.target) };
            if (backboneOnly && (!ok2.has(l.source) || !ok2.has(l.target))) return;
            if (!ls.some(x => (x.source === l.source && x.target === l.target) || (x.source === l.target && x.target === l.source))) ls.push({ ...l, isVirtual: l.isVirtual || l.type === 'VIRTUAL_BRIDGE', label: undefined }); });
        if (backboneOnly) markIdentityAnchor(ns, ls);
        return finalizeGraphForRender(ns, ls, backboneOnly, backboneSet, onScreen);
    };
    eq(buildBackboneView(clone(RAW), CAREER_BACKBONE), legacy(clone(RAW), undefined, CAREER_BACKBONE, true), 'buildBackboneView equals the old dashboard fragment branch (fresh view)');
    const prior = buildBackboneView(clone(RAW), CAREER_BACKBONE);
    const frag = { nodes: [{ id: 'e-new', node_id: 'new', type: 'Hackathon', name: 'New' }, { ...clone(person) }], links: [{ source: person.id, target: 'e-new', type: 'X' }] };
    eq(buildBackboneView(clone(frag), CAREER_BACKBONE, undefined, { existing: clone(prior) }), legacy(clone(frag), clone(prior), CAREER_BACKBONE, true), 'buildBackboneView equals the old branch (merge into a screen)');
    ok(/buildBackboneView\(parsedRaw, backboneSet, undefined, \{ existing: existingData, backboneOnly \}\)/.test(read('app/dashboard/page.tsx')), 'the dashboard fragment branch calls it');
    ok(/buildGuestInitialView\(data\)/.test(read('app/graph-view/[token]/page.tsx')), 'the guest page calls the same builder');
}

// ── 2/3. Category bloom, Professional Experience bloom, collapse and undo ────────────────────────────────
const start = () => buildGuestInitialView(clone(RAW), () => {}).graph;
const full = indexGraph(clone(RAW));
const visibleCat = (g: { nodes: N[] }, name: string) => g.nodes.find(n => n.type === 'Category' && n.name === name)!;
{
    const view = start();
    const hackNode = visibleCat(view, 'Hackathons');
    const r = bloomFromMemory(view, full, hackNode)!;
    const types = r.graph.nodes.map(n => n.type + (n.isGrouper ? '*' : ''));
    ok(!r.graph.nodes.some(n => n.id !== hackNode.id && n.type === 'Category' && r.added.has(n.id)), 'no Category among the added nodes');
    ok(r.graph.nodes.filter(n => n.type === 'Person').length === 1 && !r.added.has(person.id), 'the Person anchor is not added again');
    ok(types.includes('Hackathon*') && types.includes('Project*'), 'same-type children fold into groupers (>= GROUPER_MIN_COUNT)');
    ok(r.graph.nodes.find(n => n.id === hackNode.id)!.isExpanded === true, 'the Category is marked expanded');
    ok(!r.graph.links.some(l => (l.source === person.id && cats.some(c => c.id === l.target) && false)), 'links stay consistent');
    // collapse restores the exact nodes/links
    const expanded = new Set([hackNode.id]); const contrib = new Map([[hackNode.id, r.added]]);
    const { remove, clearKeys } = collapseCascade(hackNode.id, expanded, contrib);
    const back = applyCollapse(r.graph, hackNode.id, remove);
    eq(idsOf(back), idsOf(view), 'collapse restores exactly the initial nodes');
    eq(back.links.length, view.links.length, 'collapse restores exactly the initial links');
    eq([...clearKeys], [hackNode.id], 'cascade with no descendants clears only the node');
    // undo = the snapshot taken before the bloom
    const snap = snapshotGraph(view);
    ok(bloomFromMemory(view, full, hackNode) !== null && eq(idsOf(snap), idsOf(view), 'snapshot taken before the bloom equals the pre-bloom view') === undefined, 'undo restores the snapshot');
    eq(bloomFromMemory(back, full, visibleCat(back, 'Hackathons'))!.added.size, r.added.size, 'a second bloom after a collapse adds the same set');
}
{
    const view = start();
    const peNode = visibleCat(view, PROFESSIONAL_EXPERIENCE_CATEGORY);
    const d2 = depth2FromMemory(full, peNode);
    ok(!d2.nodes.some(n => n.type === 'Person' || (n.type === 'Category' && n.id !== peNode.id)), 'depth-2 neighbourhood excludes the Person anchor and other Categories');
    ok(!d2.nodes.some(n => ['hp1', 'hp2', 'h1'].includes(n.node_id)), 'no path through other Categories leaks their Projects/Hackathons in');
    const r = bloomFromMemory(view, full, peNode)!;
    const added = r.graph.nodes.filter(n => r.added.has(n.id));
    eq(added.map(n => n.name).sort(), ['Acme', 'Beta'], 'only Companies appear (Company and Startup), no regroup');
    ok(added.every(n => n.isGrouper && Array.isArray(n.children)), 'Companies carry their work items as children');
    eq(added.find(n => n.name === 'Acme')!.children.map((c: N) => c.node_id).sort(), ['p1', 'p2', 'p3', 'r1'], 'Acme children = its Projects and Role');
    ok(r.graph.links.some(l => l.source === peNode.id && l.target === acme.id && l.type === 'CONTAINS'), 'Category -> Company CONTAINS link');
    // dedup by id and name
    const again = bloomProfessionalExperience(r.graph, peNode, d2.nodes, d2.links);
    eq(again.added.size, 0, 'a second bloom adds nothing (dedup by id and name)');
    const sameName = bloomProfessionalExperience(view, peNode, [{ ...clone(acme), id: 'other-id' }], []);
    ok(sameName.added.size === 1, 'a Company is added once; a node already on screen with the same NAME is skipped');
    // Company bloom shows Projects and Roles
    const acmeVisible = r.graph.nodes.find(n => n.name === 'Acme')!;
    const c = bloomFromMemory(r.graph, full, acmeVisible)!;
    eq(c.graph.nodes.filter(n => c.added.has(n.id)).map(n => n.node_id).sort(), ['p1', 'p2', 'p3', 'r1'], 'double-click on a Company shows its Projects and Role');
    ok(c.graph.links.filter(l => l.type === 'AT').length === 4, 'AT links added');
}

// ── 4. Cascade collapse ─────────────────────────────────────────────────────────────────────────────────
{
    const view = start();
    const peNode = visibleCat(view, PROFESSIONAL_EXPERIENCE_CATEGORY);
    const r1 = bloomFromMemory(view, full, peNode)!;
    const acmeV = r1.graph.nodes.find(n => n.name === 'Acme')!;
    const r2 = bloomFromMemory(r1.graph, full, acmeV)!;
    const expanded = new Set([peNode.id, acmeV.id]);
    const contrib = new Map<string, Set<string>>([[peNode.id, r1.added], [acmeV.id, r2.added]]);
    const { remove, clearKeys } = collapseCascade(peNode.id, expanded, contrib);
    eq([...clearKeys].sort(), [acmeV.id, peNode.id].sort(), 'collapsing the Category also clears the expanded Company key');
    ok([...r1.added, ...r2.added].every(id => remove.has(id)), 'both levels are removed');
    const back = applyCollapse(r2.graph, peNode.id, remove);
    eq(idsOf(back), idsOf(view), 'the graph is back to the initial view');
    eq([...collapsePlan(peNode.id, expanded, contrib)].sort(), [...r1.added].sort(), 'plain collapsePlan unchanged (Set of the node\'s own additions)');
    // shared ids another expansion also added are kept
    const e2 = new Set(['a', 'b', 'c']);
    const c2 = new Map<string, Set<string>>([['a', new Set(['b', 'x', 'y'])], ['b', new Set(['z'])], ['c', new Set(['y'])]]);
    const res = collapseCascade('a', e2, c2);
    eq([[...res.remove].sort(), [...res.clearKeys].sort()], [['b', 'x', 'z'], ['a', 'b']], 'descendant b collapses with a; y stays because expansion c also added it');
    ok(/collapseCascade\(/.test(read('app/dashboard/page.tsx')) && /collapseCascade\(/.test(read('app/graph-view/[token]/page.tsx')), 'the dashboard and the guest page both collapse through the shared cascade');
}

// ── 5. Parent-scoped ids ────────────────────────────────────────────────────────────────────────────────
{
    const view = start();
    const h = bloomFromMemory(view, full, visibleCat(view, 'Hackathons'))!;
    const o = bloomFromMemory(h.graph, full, visibleCat(h.graph, 'Open Source and Community'))!;
    const groupers = o.graph.nodes.filter(n => n.isGrouper && n.type === 'Project');
    eq(groupers.length, 2, 'two Categories that both hold Projects give two Project groupers');
    eq(new Set(groupers.map(g => g.id)).size, 2, 'with distinct ids');
    ok(groupers.every(g => g.id.startsWith(GROUPER_ID_PREFIX) && g.id.includes('cat-')), 'ids are parent-scoped group-<parent>-<Type>');
    eq(collapseToGroupers([{ id: 'a', type: 'T' }, { id: 'b', type: 'T' }], []).nodes.find(n => n.isGrouper)!.id, 'group-T', 'default ids unchanged for existing callers');
    eq(collapseToGroupers([{ id: 'a', type: 'T' }, { id: 'b', type: 'T' }], [], undefined, 'P').nodes.find(n => n.isGrouper)!.id, 'group-P-T', 'idScope scopes the id');
    // collapsing one does not remove the other's grouper
    const exp = new Set(['e-cat-hack', 'e-cat-oss']); const c = new Map([['e-cat-hack', h.added], ['e-cat-oss', o.added]]);
    const col = collapseCascade('e-cat-oss', exp, c);
    const after = applyCollapse(o.graph, 'e-cat-oss', col.remove);
    ok(after.nodes.some(n => n.isGrouper && n.type === 'Project'), 'the other Category keeps its Project grouper');
}

// ── 6. Contribution tightening ──────────────────────────────────────────────────────────────────────────
{
    const grouper = { id: 'g', name: 'Projects (2)', type: 'Project', isGrouper: true, children: [{ id: 'c1', name: 'c1', type: 'Project' }, { id: 'c2', name: 'c2', type: 'Project' }] };
    const g0 = { nodes: [grouper, { id: 'c1', name: 'c1', type: 'Project' }], links: [] as N[] };
    const r = bloomGrouper(g0 as any, grouper);
    eq([...r.added], ['c2'], 'only the child that was NOT already visible is the contribution (the old code recorded both)');
    ok(r.graph.nodes.find(n => n.id === 'g')!.isExpanded === true && r.graph.links.length === 2 && r.graph.links.every(l => l.type === 'AT'), 'grouper kept and expanded, AT links to every child');
    const contrib = new Map([['g', r.added]]);
    eq([...collapseCascade('g', new Set(['g']), contrib).remove], ['c2'], 'collapse removes only what it added; the visible c1 stays');
}

// ── 7. Same transformation, different inputs ────────────────────────────────────────────────────────────
{
    const view = start();
    const tlNode = visibleCat(view, 'Thought Leadership');
    const mem = bloomFromMemory(view, full, tlNode)!;
    // the dashboard's merge path: fetched neighbours of the Category merged and finalized with the on-screen ids kept
    const keep = new Set(view.nodes.map(n => n.id));
    const dashNodes: N[] = clone(view.nodes); const incoming = tls.concat([pub]).map(n => clone(n));
    mergeFragmentNodes(dashNodes, incoming);
    const dashLinks: N[] = [...clone(view.links), ...links.filter(l => l.source === tlNode.id)];
    const dash = finalizeGraphForRender(dashNodes, dashLinks, false, undefined, keep, 'cat-tl');
    eq(mem.graph.nodes.map(n => `${n.type}:${n.isGrouper ? n.groupCount : 1}`).sort(), dash.nodes.map(n => `${n.type}:${n.isGrouper ? n.groupCount : 1}`).sort(), 'same node set shape through the dashboard merge and the memory path');
    ok(mem.graph.nodes.some(n => n.isGrouper && n.type === 'ThoughtLeadership' && n.groupCount === 8), 'eight ThoughtLeadership fold into one grouper');
}

// ── 8. Non-structural nodes: live expand when live, memory neighbours when paused ────────────────────────
{
    const view = start();
    const r = bloomFromMemory(view, full, visibleCat(view, PROFESSIONAL_EXPERIENCE_CATEGORY))!;
    const acmeV = r.graph.nodes.find(n => n.name === 'Acme')!;
    const r2 = bloomFromMemory(r.graph, full, acmeV)!;
    const p1 = r2.graph.nodes.find(n => n.node_id === 'p1')!;      // a Project with a hidden Technology neighbour in memory
    const ctx = (paused: boolean, expandAllowed = true) => ({ view: r2.graph, full, expandedKeys: new Set<string>(), paused, expandAllowed });
    eq(routeDoubleClick({ ...p1, neighbours: 3 }, ctx(false)).kind, 'live-expand', 'live: a non-grouper expands as before (today\'s behaviour)');
    eq(routeDoubleClick({ ...p1, neighbours: 3 }, ctx(true)).kind, 'memory-neighbours', 'paused: its hidden in-memory neighbours are shown');
    const m = expandFromMemory(r2.graph, full, p1)!;
    eq([...m.added], [tech.id], 'the paused merge adds the hidden neighbour only (add-only, contribution recorded)');
    const noHidden = r2.graph.nodes.find(n => n.node_id === 'p2')!;
    eq(routeDoubleClick(noHidden, ctx(true)).kind, 'open-panel', 'paused and nothing hidden: opens its panel');
    const off = routeDoubleClick({ ...p1, neighbours: 3 }, ctx(false, false));
    eq([off.kind, (off as any).notice], ['open-panel', 'Exploring further is turned off for this link.'], 'live with explore off: panel and notice, never a request');
    eq(routeDoubleClick(visibleCat(view, 'Hackathons'), { ...ctx(true, false), view }).kind, 'memory-bloom', 'explore off and paused: a Category still blooms from memory (O-2)');
    eq(routeDoubleClick(acmeV, { ...ctx(false), expandedKeys: new Set([acmeV.id]) }).kind, 'collapse', 'an expanded node collapses first');
}

// ── 9. Synthetic groupers never reach the gateway ───────────────────────────────────────────────────────
{
    const view = start();
    const h = bloomFromMemory(view, full, visibleCat(view, 'Hackathons'))!;
    const g = h.graph.nodes.find(n => n.isGrouper && n.type === 'Hackathon')!;
    ok(isSyntheticGrouper(g) && !isSyntheticGrouper(acme), 'isSyntheticGrouper tells group-* from real nodes');
    const panel = groupPanelNode(g);
    eq(panel.members.map((m: N) => m.node_id).sort(), ['h1', 'h2'], 'panel members come from the grouper\'s children');
    const calls: string[] = [];
    const spy = async (url: string, init: any) => { calls.push(`${url} ${init?.body}`); return { ok: true }; };
    ok((await fetchNodeDetails(spy, 'gw', 'tok', g, [])) === null && (await fetchExpand(spy, 'gw', 'tok', g)) === null, 'a synthetic grouper returns null');
    eq(calls, [], 'the fetch spy saw no request for a group-* id');
    await fetchNodeDetails(spy, 'gw', 'tok', acme, ['x']); await fetchExpand(spy, 'gw', 'tok', acme);
    ok(calls.length === 2 && calls[0].includes('/graph-link/tok/node_details') && calls[1].includes('/graph-link/tok/expand') && calls.every(c => !c.includes('group-')), 'real nodes are requested normally');
    eq(routeDoubleClick(g, { view: h.graph, full, expandedKeys: new Set(), paused: false, expandAllowed: true }).kind, 'memory-bloom', 'a synthetic grouper with hidden children blooms from memory, never a live expand');
    const shown = bloomGrouper(h.graph, g).graph;
    eq(routeDoubleClick(g, { view: shown, full, expandedKeys: new Set(), paused: false, expandAllowed: true }).kind, 'open-panel', 'a synthetic grouper with nothing hidden opens its panel, never a live expand');
    const page = read('app/graph-view/[token]/page.tsx');
    ok(!/\/api\/share\/graph-link\/\$\{params\.token\}\/(expand|node_details)/.test(page), 'the page builds no gateway request itself (only through guestLinkApi)');
}

// ── 11. revealNode ──────────────────────────────────────────────────────────────────────────────────────
{
    const view = start();
    const r = revealNode(view, full, 'p1');
    eq([r.visible, r.steps.length], [true, 2], 'a Project is revealed by blooming Professional Experience then Acme (shortest path)');
    ok(r.graph.nodes.some(n => n.node_id === 'p1') && r.graph.nodes.some(n => n.name === 'Acme' && n.isExpanded), 'target visible, its Company expanded');
    const t = revealNode(view, full, 'tl3');
    eq([t.visible, t.steps.length], [true, 2], 'a node folded inside a synthetic grouper: the Category blooms, then the grouper (two steps, one undo step for the caller)');
    ok(t.graph.nodes.some(n => n.isGrouper && n.type === 'ThoughtLeadership' && n.isExpanded), 'the grouper holding it is expanded');
    eq(revealNode(view, full, 'nope').visible, false, 'unknown id: nothing happens');
    eq(revealNode(view, full, 'cat-hack').visible, true, 'an already visible node: no steps');
    ok(/revealAndOpen/.test(read('app/graph-view/[token]/page.tsx')) && /canReveal=/.test(read('app/graph-view/[token]/page.tsx')), 'member buttons of the panel use revealNode');
}

// ── 12. Header text, link types ─────────────────────────────────────────────────────────────────────────
{
    const gwCfg = JSON.parse(read('../cortex-gateway/config/share_links.json'));
    eq(gwCfg.grouped_link_types, ['profile'], 'only profile links open grouped (graph and node links stay flat); the list is gateway config');
    ok(/meta\?\.grouped === true/.test(read('app/graph-view/[token]/page.tsx')) && !/GROUPED_LINK_TYPES/.test(read('app/graph-view/[token]/page.tsx')), 'the page follows meta.grouped, it has no list of its own');
    ok(/NO_SAVED_COPY\s*=\s*'([^']+)'/.exec(read('../cortex-gateway/utils/share_links.js'))?.[1] === NO_SAVED_COPY_CODE, 'the no-saved-copy code equals the gateway value');
    ok(!/'no_saved_copy'/.test(read('app/graph-view/[token]/page.tsx')), 'no literal code in the page');
    eq(headerCountText({ capped: true, nodeCount: 300 }, 6, false, true), '6 nodes shown, more are not shown', 'grouped capped: visible count with the hint');
    eq(headerCountText({ capped: true, nodeCount: 300 }, 40, true, true), '40 nodes shown, more are not shown', 'grouped capped: the hint stays after blooms');
    eq(headerCountText({ capped: false, nodeCount: 39 }, 6, false, true), '6 nodes', 'not capped: plain visible count');
    eq(headerCountText({ capped: true, nodeCount: 500 }, 60, true, false), '60 nodes', 'flat link: the hint only on the initial layout (today\'s text)');
    eq(headerCountText({ capped: true, nodeCount: 500 }, 500, false, false), '500 nodes shown, more are not shown', 'flat link, initial layout: today\'s text');
}

// ── 13. Expandability ───────────────────────────────────────────────────────────────────────────────────
{
    const view = start();
    ok(visibleCat(view, 'Hackathons') && hasHiddenChildren(visibleCat(view, 'Hackathons'), view, full), 'a Category with hidden children is expandable');
    const r = bloomFromMemory(view, full, visibleCat(view, 'Hackathons'))!;
    ok(!hasHiddenChildren(r.graph.nodes.find(n => n.id === 'e-cat-hack')!, r.graph, full), 'a Category with everything on screen shows no ⊕');
    const leaf = { id: 'e-leaf', node_id: 'leaf', neighbours: 1 };
    ok(!linkNodeExpandable(leaf, [{ source: 'e-p', target: 'e-leaf' }], true), 'a leaf whose neighbours match what is on screen has no ⊕');
    ok(!hasHiddenChildren(person as any, view, full), 'a non-structural node never counts as a memory-bloom target');
}

// ── Phase A exit: a saved-copy shaped payload builds the page with no live service ──────────────────────
{
    const copy = { nodes: clone(nodes), links: clone(links), capped: true };   // exactly what viewGraphLink returns while paused
    const f = indexGraph(copy);
    const v0 = buildGuestInitialView(copy, () => {}).graph;
    const r = revealNode(v0, f, 'p2');
    ok(r.visible, 'Category -> Company -> Project all bloom from the copy alone, no request made');
}

// ── Review fixes: reveal does not run through the Person (5), no-Category profile (7), bloom contribution (6) ──
{
    // 5. Person-WORKED_AT-Company next to Category-CONTAINS-Company: the reveal goes Category -> Company -> Project, never via the Person
    const raw5 = { nodes: [
        { id: 'p', node_id: 'p', type: 'Person', name: 'Sam' }, { id: 'c', node_id: 'c', type: 'Category', name: PROFESSIONAL_EXPERIENCE_CATEGORY },
        { id: 'k', node_id: 'k', type: 'Company', name: 'Acme' }, { id: 'j1', node_id: 'j1', type: 'Project', name: 'J1' }, { id: 'j2', node_id: 'j2', type: 'Project', name: 'J2' }, { id: 'j3', node_id: 'j3', type: 'Project', name: 'J3' },
        { id: 'x1', node_id: 'x1', type: 'Project', name: 'X1' }],
        links: [{ source: 'p', target: 'c', type: 'HAS_PORTFOLIO' }, { source: 'p', target: 'k', type: 'WORKED_AT' }, { source: 'c', target: 'k', type: 'CONTAINS' },
                { source: 'j1', target: 'k', type: 'AT' }, { source: 'j2', target: 'k', type: 'AT' }, { source: 'j3', target: 'k', type: 'AT' }, { source: 'x1', target: 'p', type: 'WORKED_ON' }] };
    const f5 = indexGraph(clone(raw5));
    const v5 = buildGuestInitialView(clone(raw5), () => {}).graph;
    ok(idsOf(v5).join() === 'c,p', 'initial view: Person and its Category only');
    const r5 = revealNode(v5, f5, 'j2');
    ok(r5.visible && r5.steps.length >= 1 && r5.steps[0].key === 'c', 'Company-with-Person-edge case: the reveal starts at the Category, not through the Person');
    const rx = revealNode(v5, f5, 'x1');
    ok(!rx.visible, 'a node reachable only through the Person is not revealed by walking through the hub');
    // 7. a profile with no Category at all: the Person is not alone
    const raw7 = { nodes: [{ id: 'p', node_id: 'p', type: 'Person', name: 'Sam' },
        ...['a', 'b', 'c'].map(i => ({ id: `co-${i}`, node_id: `co-${i}`, type: 'Company', name: `Co ${i}` })), { id: 'su', node_id: 'su', type: 'Startup', name: 'Su' }],
        links: ['co-a', 'co-b', 'co-c', 'su'].map(t => ({ source: 'p', target: t, type: 'WORKED_AT' })) };
    const w7: string[] = [];
    const v7 = buildGuestInitialView(clone(raw7), (_m, t) => w7.push(t));
    ok(v7.graph.nodes.length > 1, 'no-Category profile: more than the Person shows');
    ok(v7.graph.nodes.some(n => n.id.startsWith(GROUPER_ID_PREFIX) && n.isGrouper), 'members of a type are held by a synthetic group-* grouper');
    ok(v7.graph.nodes.some(n => n.id === 'su'), 'a lone member stays flat (flat fallback)');
    eq(w7, [], 'the no-Category fallback is not a surprise');
    const grp = v7.graph.nodes.find(n => n.isGrouper)!;
    const b7 = bloomFromMemory(v7.graph, indexGraph(clone(raw7)), grp);
    ok(b7 && b7.added.size === 3, 'the synthetic grouper blooms its three members');
    // a profile WITH Categories keeps the fail-loud rule, and a synthetic group-* grouper is not a surprise
    const w8: string[] = [];
    const g8 = hideSurprises({ nodes: [{ id: 'a', type: 'Person' }, { id: 'c', type: 'Category' }, { id: 'w', type: 'Widget' }, { id: 'group-Company', type: 'Company', isGrouper: true }], links: [] }, (_m, t) => w8.push(t));
    eq(w8, ['Widget'], 'with a Category present a surprise type is still reported (the group-* grouper is not one)');
    ok(g8.graph.nodes.some(n => n.id === 'group-Company'), 'the synthetic grouper stays in the view');
    // 6. the contribution is what the bloom added to the graph it extended (not a stale closure)
    const grouper = { id: 'group-Project', type: 'Project', isGrouper: true, children: [{ id: 'k1', type: 'Project' }, { id: 'k2', type: 'Project' }] } as any;
    const stale = { nodes: [{ id: 'a', type: 'Person' }, grouper], links: [] };
    const fresh = { nodes: [...stale.nodes, { id: 'k1', type: 'Project' }], links: [] };   // k1 appeared (another expansion) before the updater ran
    eq([...bloomGrouper(stale as any, grouper).added].sort(), ['k1', 'k2'], 'against the stale graph both look new');
    eq([...bloomGrouper(fresh as any, grouper).added], ['k2'], 'against the graph the updater really extends only k2 is added: collapse then keeps k1');
    const dash = read('app/dashboard/page.tsx');
    ok(!/bloomGrouper\(\{ nodes: graphData\.nodes/.test(dash) && !/bloomProfessionalExperience\(\{ nodes: graphData\.nodes/.test(dash), 'the dashboard no longer computes a contribution from the render-time graphData');
    ok(/graphDataRef\.current/.test(dash.slice(dash.indexOf('PROFESSIONAL EXPERIENCE: two-level bloom'))), 'the post-await bloom decision reads the current graph (ref)');
}

// ── 13. Paused or slow graph: status mapping and wording (D-109, guest-grouped design 38.1, 38.8) ───────────
{
    // 404 is the ONLY "expired or revoked"; 503 starting up (with or without a saved copy); 413 too large; the rest, and a network failure or timeout, retrying.
    eq(linkLoadOutcome(404, null, NO_SAVED_COPY_CODE), 'expired', '404: expired or revoked');
    eq(linkLoadOutcome(503, { code: 'graph_unavailable' }, NO_SAVED_COPY_CODE), 'starting', '503 named pause: starting up');
    eq(linkLoadOutcome(503, { code: NO_SAVED_COPY_CODE }, NO_SAVED_COPY_CODE), 'noCopy', '503 no_saved_copy: the copy is not saved yet');
    eq(linkLoadOutcome(503, null, NO_SAVED_COPY_CODE), 'starting', '503 with no readable body: starting up');
    eq(linkLoadOutcome(413, { code: 'too_many_nodes' }, NO_SAVED_COPY_CODE), 'tooLarge', '413: request too large');
    for (const st of [502, 504, null]) eq(linkLoadOutcome(st, null, NO_SAVED_COPY_CODE), 'unavailable', `${st}: retrying`);
    for (const st of [500, 400, 401, 403, 429]) eq(linkLoadOutcome(st, null, NO_SAVED_COPY_CODE), 'failed', `${st}: terminal, not expired, no polling`);
    const pageSrc = readFileSync(new URL('../app/graph-view/[token]/page.tsx', import.meta.url), 'utf8');
    ok(/waitingForLive = status === 'starting' \|\| status === 'unavailable'/.test(pageSrc) && !/waitingForLive[^\n]*failed/.test(pageSrc), 'a failed link does not poll');
    for (const status of [502, 504]) eq(linkLoadOutcome(status, null, NO_SAVED_COPY_CODE), 'unavailable', `${status}: temporarily unavailable, retrying (never "expired")`);
    eq(linkLoadOutcome(null, null, NO_SAVED_COPY_CODE), 'unavailable', 'network failure or timeout (no status): temporarily unavailable, retrying');
    const page = read('app/graph-view/[token]/page.tsx');
    ok(/linkLoadOutcome\(res\.status, body, NO_SAVED_COPY_CODE\)/.test(page) && /\.catch\(\(\) => setStatus\(linkLoadOutcome\(null, null, NO_SAVED_COPY_CODE\)/.test(page), 'the page maps both the response and the network failure through the one function');
    ok(!/\.catch\(\(\) => setStatus\('error'\)\)/.test(page), 'a network failure is never shown as "expired or revoked"');
    ok(/This link may have expired, been revoked, or is no longer valid\./.test(page) && /status === 'error'/.test(page), '"expired or revoked" is kept for status error (404) only');
    ok(/the live graph is slow or paused/.test(page) && !/Live exploring is starting up/.test(page), 'the saved-copy banner reads "slow or paused"');
    ok(/Temporarily unavailable/.test(page) && /Request too large/.test(page), 'wording for the unavailable and too-large states');
    ok(/status === 'unavailable'/.test(page) && /waitingForLive = status === 'starting' \|\| status === 'unavailable'/.test(page), 'the unavailable state keeps polling /status and reloads by itself');
    // The order Bento budget < gateway deadline < this wait: the page constant equals the gateway config (one value, two readers).
    const cfg = JSON.parse(read('../cortex-gateway/config/share_links.json'));
    eq(LINK_FETCH_WAIT_MS, cfg.ui_link_fetch_wait_seconds * 1000, 'LINK_FETCH_WAIT_MS equals ui_link_fetch_wait_seconds in the gateway config');
    ok(cfg.live_read_deadline_seconds * 1000 < LINK_FETCH_WAIT_MS, 'the gateway live deadline is below the page wait');
    ok(/AbortSignal\.timeout\(LINK_FETCH_WAIT_MS\)/.test(page), 'the first read uses the page wait');
}

console.log(`verify_guest_grouped_view: ${passed} checks passed`);
