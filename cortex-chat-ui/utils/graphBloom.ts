/**
 * graphBloom.ts: the grouped career view and blooms, shared by the owner dashboard and the guest link page
 * (guest-grouped design rev 6, D-93; documents/architecture/guest-grouped-view-design-2026-12-16.md sections 2, 3, 36).
 *
 * Rules (same as graphConstants.ts): no React, no hooks, pure functions. Nothing here makes a request.
 *  - buildBackboneView    admission, visual-exclude, link filter, anchor, finalize: extracted from the dashboard's
 *                         "direct graph fragment" branch (parseDataToGraph); both pages call it.
 *  - markIdentityAnchor   the Person with the most links is the map's centre (extracted, used by both dashboard branches).
 *  - bloomGrouper / bloomProfessionalExperience   extracted from the dashboard's double-click handler.
 *  - guest functions      the full prefetched graph (indexGraph), initial grouped view, memory blooms, revealNode,
 *                         double-click routing, panel for a synthetic grouper, header text.
 * The guest keeps TWO graphs: the full prefetched one (read-only, never rendered) and the visible subset.
 */
import {
    CAREER_BACKBONE, PODCAST_BACKBONE, GRAPH_VISUAL_EXCLUDE, GROUPER_ID_PREFIX, PROFESSIONAL_EXPERIENCE_CATEGORY, TAG_LEAF_TYPES,
    mergeFragmentNodes, finalizeGraphForRender, buildCompanyGroupers, isBentoEligible, linkNodeExpandable,
} from './graphConstants.ts';
import type { GraphNode, GraphLink } from './graphConstants.ts';

type Graph = { nodes: GraphNode[]; links: GraphLink[] };
const end = (x: any): string => (x && typeof x === 'object' ? x.id : x);
const keyOf = (n: GraphNode): string => String((n as any).node_id || n.id);

/** Link types a link page may show hidden-in-memory children for (the whole profile is already on the page). */
export const MEMORY_BLOOM_HUB_TYPES: ReadonlySet<string> = new Set(['Person', 'Category']);
/** The only types the initial grouped view may show (everything else bloom from a Category). */
export const GUEST_INITIAL_VIEW_TYPES: ReadonlySet<string> = new Set(['Person', 'Category']);
/** Single-step safety limit of revealNode (a profile is at most 3 levels deep, design 3.7). */
export const REVEAL_MAX_STEPS = 8;

// ── Shared with the dashboard ─────────────────────────────────────────────────────────────────────────────

/**
 * The Person with the most links is the career map's root (EnterpriseGraph pins it to the centre in brain mode). Needs
 * at least 3 links. Marks `isIdentityAnchor` on the node object in place. Extracted from the two dashboard branches.
 */
export function markIdentityAnchor(nodes: GraphNode[], links: GraphLink[]): void {
    const degreeCounts = new Map<string, number>();
    links.forEach(l => {
        degreeCounts.set(l.source, (degreeCounts.get(l.source) || 0) + 1);
        degreeCounts.set(l.target, (degreeCounts.get(l.target) || 0) + 1);
    });
    let maxDegree = 0; let anchorId: string | null = null;
    nodes.filter(n => n.type === 'Person').forEach(n => {
        const d = degreeCounts.get(n.id) || 0;
        if (d > maxDegree) { maxDegree = d; anchorId = n.id; }
    });
    if (anchorId && maxDegree >= 3) {
        const anchor = nodes.find(n => n.id === anchorId);
        if (anchor) anchor.isIdentityAnchor = true;
    }
}

/**
 * The view build of a graph fragment: admit backbone types (and bridge endpoints), drop visual-exclude types, merge
 * into what is already on screen, filter links to admitted ids, mark the anchor, then finalize (groupers + flags).
 * Moved verbatim from the dashboard's fragment branch; `existing` is the on-screen graph (dashboard) or absent (guest).
 * keepIds default = the ids already on screen: they are never regrouped by this merge.
 */
export function buildBackboneView(
    raw: { nodes?: any[]; links?: any[]; virtual_links?: any[] },
    backboneSet: Set<string> | undefined,
    keepIds?: Set<string>,
    { existing, backboneOnly = true }: { existing?: Graph | null; backboneOnly?: boolean } = {},
): Graph {
    const nodes: GraphNode[] = existing ? [...existing.nodes] : [];
    const links: GraphLink[] = existing ? [...existing.links] : [];
    const alreadyOnScreen = keepIds ?? new Set<string>(nodes.map(n => n.id));
    const allowedSet = backboneSet || new Set([...CAREER_BACKBONE, ...PODCAST_BACKBONE]);
    // Dynamic bridge-endpoint admission (2026-08-29): an endpoint of a virtual_link is admitted whatever its type.
    const virtualBridgeNodeIds = new Set<string>();
    (raw.virtual_links || []).forEach((l: any) => { if (l.source) virtualBridgeNodeIds.add(l.source); if (l.target) virtualBridgeNodeIds.add(l.target); });
    const isAllowed = (nodeType: string, nodeId?: string) => {
        if (!backboneOnly) return true;
        return allowedSet.has(nodeType) || (nodeId ? virtualBridgeNodeIds.has(nodeId) : false);
    };
    const incoming = (raw.nodes || []).filter((n: any) => n.id && !GRAPH_VISUAL_EXCLUDE.has(n.type) && isAllowed(n.type, n.id));
    // A node already on screen keeps its id (2026-10-28): fetched links are remapped onto the on-screen ids.
    const idRemap = mergeFragmentNodes(nodes, incoming);
    const onScreenId = (id: string) => idRemap.get(id) || id;
    const allowedIds = new Set<string>(incoming.map((n: any) => onScreenId(n.id)));
    const addLinkToArray = (l: any) => {
        const exists = links.some(link => (link.source === l.source && link.target === l.target) || (link.source === l.target && link.target === l.source));
        if (!exists) links.push({ ...l, isVirtual: l.isVirtual || l.type === 'VIRTUAL_BRIDGE',
                                  label: l.type === 'VIRTUAL_BRIDGE' ? { show: true, formatter: l.discovery_reason } : undefined });
    };
    (raw.links || []).forEach((r: any) => {
        const l = { ...r, source: onScreenId(r.source), target: onScreenId(r.target) };
        if (backboneOnly && (!allowedIds.has(l.source) || !allowedIds.has(l.target))) return;
        addLinkToArray(l);
    });
    (raw.virtual_links || []).forEach((r: any) => {
        // Same membership guard as regular links: a virtual link whose endpoint did not survive the filter would dangle.
        const l = { ...r, source: onScreenId(r.source), target: onScreenId(r.target) };
        if (backboneOnly && (!allowedIds.has(l.source) || !allowedIds.has(l.target))) return;
        addLinkToArray({ ...l, isVirtual: true });
    });
    if (backboneOnly) markIdentityAnchor(nodes, links);
    return finalizeGraphForRender(nodes, links, backboneOnly, backboneSet, alreadyOnScreen);
}

/**
 * Virtual grouper bloom (extracted from the dashboard double-click): the grouper's children are added with links of type
 * AT, the grouper stays and is marked expanded. `added` lists ONLY ids that were not visible before, so the contribution
 * a collapse removes never includes a child another expansion also showed (design 3.2, a stated tightening).
 */
export function bloomGrouper(graph: Graph, grouper: GraphNode): { graph: Graph; added: Set<string> } {
    const existingIds = new Set(graph.nodes.map(n => n.id));
    const children: GraphNode[] = grouper.children || [];
    const newChildren = children.filter(c => !existingIds.has(c.id)).map(c => ({ ...c, isBentoEligible: isBentoEligible(c) }));
    const nodes = graph.nodes.filter(n => n.id !== grouper.id).concat({ ...grouper, isExpanded: true }).concat(newChildren);
    const links = [...graph.links];
    children.forEach(child => {
        if (!links.some(l => (end(l.source) === grouper.id && end(l.target) === child.id) || (end(l.source) === child.id && end(l.target) === grouper.id))) {
            links.push({ source: grouper.id, target: child.id, type: 'AT' });
        }
    });
    return { graph: { nodes, links }, added: new Set(newChildren.map(c => c.id)) };
}

/**
 * Professional Experience bloom (extracted from the dashboard): Companies with their work items as `children`,
 * Category -> Company CONTAINS links, dedup by id AND name, no finalize / regroup. depth2Nodes/depth2Links come from the
 * server (dashboard) or from memory (guest, depth2FromMemory).
 */
export function bloomProfessionalExperience(graph: Graph, category: GraphNode, depth2Nodes: GraphNode[], depth2Links: GraphLink[]): { graph: Graph; added: Set<string> } {
    const enriched = buildCompanyGroupers(depth2Nodes, depth2Links);
    const existingIds = new Set(graph.nodes.map(n => n.id));
    const existingNames = new Set(graph.nodes.map(n => n.name as string));
    const addedCompanies = enriched.filter(c => !existingIds.has(c.id) && !existingNames.has(c.name as string));
    const links = [...graph.links];
    enriched.forEach(c => {
        if (!links.some(l => (end(l.source) === category.id && end(l.target) === c.id) || (end(l.source) === c.id && end(l.target) === category.id))) {
            links.push({ source: category.id, target: c.id, type: 'CONTAINS' });
        }
    });
    return { graph: { nodes: [...graph.nodes, ...addedCompanies], links }, added: new Set(addedCompanies.map(c => c.id)) };
}

// ── Guest: the full prefetched graph ──────────────────────────────────────────────────────────────────────

export type FullGraph = { nodes: GraphNode[]; links: GraphLink[]; byId: Map<string, GraphNode>; adj: Map<string, Set<string>> };

/** Index of the complete prefetched graph: read-only, built once per load, O(N+L). Never rendered, never mutated. */
export function indexGraph(raw: { nodes?: any[]; links?: any[] }): FullGraph {
    const nodes: GraphNode[] = (raw.nodes || []).filter(n => n && n.id);
    const byId = new Map<string, GraphNode>(nodes.map(n => [n.id, n]));
    const adj = new Map<string, Set<string>>();
    const links = (raw.links || []).filter(l => byId.has(end(l.source)) && byId.has(end(l.target))).map(l => ({ ...l, source: end(l.source), target: end(l.target) }));
    for (const l of links) {
        if (!adj.has(l.source)) adj.set(l.source, new Set());
        if (!adj.has(l.target)) adj.set(l.target, new Set());
        adj.get(l.source)!.add(l.target); adj.get(l.target)!.add(l.source);
    }
    return { nodes, links, byId, adj };
}

/**
 * The initial grouped view (design 3.1): buildBackboneView over CAREER_BACKBONE, then the fail-loud guard: a visible node
 * whose type is not Person/Category is hidden and reported (`surprises`, also console.warn), so a new profile label can
 * never silently appear flat. Admission runs first, so OpenSource, Community and every non-backbone type never get here.
 */
export function buildGuestInitialView(raw: { nodes?: any[]; links?: any[] }, warn: (msg: string, type: string) => void = (m, t) => console.warn(m, t)): { graph: Graph; surprises: string[] } {
    const view = buildBackboneView({ nodes: (raw.nodes || []).map(n => ({ ...n })), links: raw.links || [] }, CAREER_BACKBONE);
    // A profile with no Category at all (item 7): finalize grouped its members by type; keep that view (flat fallback) instead
    // of hiding everything but the Person. With a Category present the fail-loud guard applies as before.
    if (!view.nodes.some(n => n.type === 'Category')) return { graph: view, surprises: [] };
    return hideSurprises(view, warn);
}

/**
 * The fail-loud guard of the initial view: anything but Person/Category is hidden and reported (separate so a test can feed
 * it a surprise). One admitted exception that is not a surprise: a synthetic group-* grouper. (A profile with no Category at all never
 * reaches this guard: buildGuestInitialView keeps its by-type groupers and flat members.)
 */
export function hideSurprises(view: Graph, warn: (msg: string, type: string) => void = (m, t) => console.warn(m, t)): { graph: Graph; surprises: string[] } {
    const allowed = (n: GraphNode) => GUEST_INITIAL_VIEW_TYPES.has(n.type ?? '') || isSyntheticGrouper(n);
    const surprises = [...new Set(view.nodes.filter(n => !allowed(n)).map(n => n.type ?? ''))];
    surprises.forEach(t => warn('[graph-view] unexpected type in initial grouped view', t));
    if (!surprises.length) return { graph: view, surprises };
    const nodes = view.nodes.filter(allowed);
    const ids = new Set(nodes.map(n => n.id));
    return { graph: { nodes, links: view.links.filter(l => ids.has(end(l.source)) && ids.has(end(l.target))) }, surprises };
}

export const isSyntheticGrouper = (n: { id?: string } | null | undefined): boolean => Boolean(n && typeof n.id === 'string' && n.id.startsWith(GROUPER_ID_PREFIX));
/** Structural groupers bloom from memory: a Category, a synthetic `group-*` node, a Company grouper (design 3.2). */
export const isStructuralGrouper = (n: GraphNode): boolean => n.type === 'Category' || Boolean(n.isGrouper && Array.isArray(n.children) && n.children.length);

const visibleIdSet = (g: Graph) => new Set(g.nodes.map(n => n.id));
/** Ids on screen plus ids held inside a visible grouper (shown after its own bloom): nothing hidden from the Category's point of view. */
const shownOrHeldIds = (g: Graph) => {
    const out = visibleIdSet(g);
    g.nodes.forEach(n => (n.children || []).forEach((c: GraphNode) => out.add(c.id)));
    return out;
};
const isHub = (n: GraphNode | undefined) => Boolean(n && MEMORY_BLOOM_HUB_TYPES.has(n.type ?? ''));

/** Direct neighbours of a Category in memory: not hubs (Person anchor, other Categories), not leaves, not already visible. */
function categoryChildren(full: FullGraph, category: GraphNode, visible: Set<string>): GraphNode[] {
    const out: GraphNode[] = [];
    (full.adj.get(category.id) || new Set()).forEach(id => {
        const n = full.byId.get(id);
        if (!n || visible.has(id) || isHub(n) || GRAPH_VISUAL_EXCLUDE.has(n.type ?? '') || TAG_LEAF_TYPES.has(n.type ?? '')) return;
        out.push(n);
    });
    return out;
}

/** Category + neighbours + their neighbours, excluding every path through the Person anchor or another Category (design 3.2.2). */
export function depth2FromMemory(full: FullGraph, category: GraphNode): { nodes: GraphNode[]; links: GraphLink[] } {
    const ids = new Set<string>([category.id]);
    const level1: string[] = [];
    (full.adj.get(category.id) || new Set()).forEach(id => { const n = full.byId.get(id); if (n && !isHub(n)) { ids.add(id); level1.push(id); } });
    level1.forEach(id => (full.adj.get(id) || new Set()).forEach(o => { const n = full.byId.get(o); if (n && !isHub(n)) ids.add(o); }));
    return { nodes: [...ids].map(id => ({ ...full.byId.get(id)! })), links: full.links.filter(l => ids.has(end(l.source)) && ids.has(end(l.target))).map(l => ({ ...l })) };
}

/** Does a double-click on this node have something to show from memory (structural groupers only)? */
export function hasHiddenChildren(node: GraphNode, view: Graph, full: FullGraph): boolean {
    if (!isStructuralGrouper(node)) return false;
    const visible = visibleIdSet(view);
    if (node.type === 'Category') return categoryChildren(full, node, shownOrHeldIds(view)).length > 0;
    return (node.children || []).some((c: GraphNode) => !visible.has(c.id));
}

/**
 * Memory bloom of a structural grouper (design 3.2). Returns the new view and the ids it ADDED (the contribution), or null
 * when the node is not a structural grouper or has nothing hidden. `scope` makes synthetic grouper ids parent-scoped.
 */
export function bloomFromMemory(view: Graph, full: FullGraph, node: GraphNode): { graph: Graph; added: Set<string> } | null {
    if (!hasHiddenChildren(node, view, full)) return null;
    if (node.type === 'Category' && node.name === PROFESSIONAL_EXPERIENCE_CATEGORY) {
        const d2 = depth2FromMemory(full, node);
        const r = bloomProfessionalExperience(view, node, d2.nodes, d2.links);
        return r.added.size ? r : null;
    }
    if (node.type === 'Category') {
        const visible = visibleIdSet(view);
        const incoming = categoryChildren(full, node, visible).map(n => ({ ...n }));
        const nodes: GraphNode[] = view.nodes.map(n => (n.id === node.id ? { ...n, isExpanded: true } : { ...n }));
        mergeFragmentNodes(nodes, incoming);
        const have = new Set(nodes.map(n => n.id));
        const incomingIds = new Set(incoming.map(n => n.id));
        const links: GraphLink[] = [...view.links];
        full.links.forEach(l => {
            const s = end(l.source), t = end(l.target);
            if (!have.has(s) || !have.has(t) || !(incomingIds.has(s) || incomingIds.has(t))) return;
            if (isHub(full.byId.get(s)) && s !== node.id) return;   // never an edge to the Person anchor or another Category
            if (isHub(full.byId.get(t)) && t !== node.id) return;
            if (!links.some(x => (end(x.source) === s && end(x.target) === t) || (end(x.source) === t && end(x.target) === s))) links.push({ ...l });
        });
        const fin = finalizeGraphForRender(nodes, links, false, undefined, visible, String((node as any).node_id || node.id));
        const added = new Set(fin.nodes.filter(n => !visible.has(n.id)).map(n => n.id));
        return added.size ? { graph: fin, added } : null;
    }
    const r = bloomGrouper(view, node);   // synthetic group-* or Company grouper: from `children`
    return r.added.size ? r : null;
}

/**
 * Paused, non-structural node (design 3.3.3): its hidden in-memory neighbours as a plain one-hop merge, add-only.
 * Null when it has none (the double-click then opens its panel).
 */
export function expandFromMemory(view: Graph, full: FullGraph, node: GraphNode): { graph: Graph; added: Set<string> } | null {
    const visible = visibleIdSet(view);
    const ids = [...(full.adj.get(node.id) || new Set<string>())].filter(id => {
        const n = full.byId.get(id);
        return n && !visible.has(id) && !GRAPH_VISUAL_EXCLUDE.has(n.type ?? '');
    });
    if (!ids.length) return null;
    const nodes: GraphNode[] = view.nodes.map(n => (n.id === node.id ? { ...n, isExpanded: true } : n)).concat(ids.map(id => ({ ...full.byId.get(id)!, isBentoEligible: isBentoEligible(full.byId.get(id)!) })));
    const have = new Set(nodes.map(n => n.id));
    const links = [...view.links];
    full.links.forEach(l => {
        const s = end(l.source), t = end(l.target);
        if (have.has(s) && have.has(t) && (s === node.id || t === node.id) && !links.some(x => (end(x.source) === s && end(x.target) === t) || (end(x.source) === t && end(x.target) === s))) links.push({ ...l });
    });
    return { graph: { nodes, links }, added: new Set(ids) };
}

/** The visible node that currently holds `id`: itself, or the collapsed synthetic/Company grouper listing it as a child. */
function ownerOf(view: Graph, id: string): GraphNode | null {
    const direct = view.nodes.find(n => n.id === id || (n as any).node_id === id);
    if (direct) return direct;
    return view.nodes.find(n => n.isGrouper && !n.isExpanded && (n.children || []).some((c: GraphNode) => c.id === id || (c as any).node_id === id)) || null;
}

/**
 * Show a node that is in the full graph but not on screen (design 3.7): bloom the structural groupers along the shortest
 * path from what is visible, in order, in one undo step for the caller. Returns the final view, the blooms applied
 * ({ key, added }) and whether the target is now visible. Never requests anything.
 */
export function revealNode(view: Graph, full: FullGraph, targetId: string): { graph: Graph; steps: { key: string; added: Set<string> }[]; visible: boolean } {
    const target = full.byId.get(targetId) || [...full.byId.values()].find(n => (n as any).node_id === targetId);
    const steps: { key: string; added: Set<string> }[] = [];
    let graph = view;
    if (!target) return { graph, steps, visible: false };
    for (let i = 0; i < REVEAL_MAX_STEPS; i++) {
        const owner = ownerOf(graph, target.id);
        if (owner && owner.id === target.id) return { graph, steps, visible: true };
        let toBloom: GraphNode | null = owner;
        if (!toBloom) {   // BFS from everything visible through the full graph's adjacency
            const visible = new Set(graph.nodes.map(n => n.id));
            const prev = new Map<string, string>();
            // Only structural groupers (Category, group-*, Company grouper) are traversed from, and no path runs THROUGH a hub
            // (Person, another Category): a Person-WORKED_AT-Company edge is not how a Company is revealed (design 3.2.2).
            const queue = graph.nodes.filter(isStructuralGrouper).map(n => n.id);
            visible.forEach(v => prev.set(v, ''));
            let found = false;
            while (queue.length && !found) {
                const cur = queue.shift()!;
                for (const nb of full.adj.get(cur) || []) {
                    if (prev.has(nb) || (isHub(full.byId.get(nb)) && nb !== target.id)) continue;
                    prev.set(nb, cur);
                    if (nb === target.id) { found = true; break; }
                    queue.push(nb);
                }
            }
            if (!found) break;
            let node = target.id;   // walk back to the last visible node before the first hidden one
            while (prev.get(node) && !visible.has(prev.get(node)!)) node = prev.get(node)!;
            const parentId = prev.get(node)!;
            toBloom = ownerOf(graph, parentId);
        }
        if (!toBloom) break;
        const r = bloomFromMemory(graph, full, toBloom);
        if (!r) break;
        steps.push({ key: toBloom.id, added: r.added });
        graph = r.graph;
    }
    return { graph, steps, visible: Boolean(ownerOf(graph, target.id) && ownerOf(graph, target.id)!.id === target.id) };
}

// ── Guest: double-click routing, panels, header ───────────────────────────────────────────────────────────

export type DoubleClickAction =
    | { kind: 'collapse' }
    | { kind: 'memory-bloom' }
    | { kind: 'memory-neighbours' }
    | { kind: 'live-expand' }
    | { kind: 'open-panel'; notice?: string };

/**
 * Routing order (design 3.3; owner D-93): 1 expanded -> collapse; 2 structural grouper with hidden in-memory children ->
 * memory bloom (works paused and with explore off: the data is already on the page and authorized); 3 anything else -> the
 * live expand when live and allowed, else (paused) its hidden in-memory neighbours, else its panel. A synthetic group-* id
 * never reaches a request.
 */
export function routeDoubleClick(node: GraphNode, ctx: { view: Graph; full: FullGraph; expandedKeys: Set<string>; paused: boolean; expandAllowed: boolean }): DoubleClickAction {
    if (ctx.expandedKeys.has(node.id)) return { kind: 'collapse' };
    if (hasHiddenChildren(node, ctx.view, ctx.full)) return { kind: 'memory-bloom' };
    if (isSyntheticGrouper(node)) return { kind: 'open-panel' };
    if (ctx.paused) {
        if (expandFromMemory(ctx.view, ctx.full, node)) return { kind: 'memory-neighbours' };
        return { kind: 'open-panel' };
    }
    if (linkNodeExpandable(node as any, ctx.view.links, ctx.expandAllowed)) return { kind: 'live-expand' };
    return { kind: 'open-panel', ...(ctx.expandAllowed ? {} : { notice: 'Exploring further is turned off for this link.' }) };
}

/** Panel for a synthetic grouper, built from its children in the page (no request, design 3.4b). */
export function groupPanelNode(grouper: GraphNode): GraphNode {
    return {
        id: grouper.id, name: grouper.name, type: grouper.type, isGrouper: true, groupCount: grouper.groupCount,
        members: (grouper.children || []).map((c: GraphNode) => ({ node_id: (c as any).node_id || c.id, name: c.name, type: c.type, display_date: (c as any).display_date })),
    };
}

/** Header text. Grouped link types keep the capped hint after blooms (it is about the profile); flat ones show it only on the initial layout. */
export function headerCountText(meta: { capped?: boolean; nodeCount: number }, visibleCount: number, layoutTouched: boolean, grouped: boolean): string {
    if (meta.capped && (grouped || !layoutTouched)) return `${grouped ? visibleCount : meta.nodeCount} nodes shown, more are not shown`;
    return `${visibleCount || meta.nodeCount} nodes`;
}
