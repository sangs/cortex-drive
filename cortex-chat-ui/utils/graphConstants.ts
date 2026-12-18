/**
 * graphConstants.ts
 * Single source of truth for all graph domain constants, node-type sets, and
 * pure graph utility functions shared across dashboard/page.tsx, EnterpriseGraph.tsx,
 * and any future graph-rendering surface.
 *
 * Rules:
 *  - No React imports. No hooks. Pure functions and typed constants only.
 *  - All node-type string sets live here — never inline in component files.
 *  - All grouper configuration lives here.
 */

// ---------------------------------------------------------------------------
// Domain backbone sets
// ---------------------------------------------------------------------------

export const CAREER_BACKBONE = new Set([
    'Category', 'Company', 'Startup', 'Hackathon', 'ThoughtLeadership',
    'Institution', 'Degree', 'Certification', 'Publication', 'Role', 'Year', 'Person'
]);

export const PODCAST_BACKBONE = new Set([
    'Podcast', 'Episode', 'Year'
]);

/**
 * Static extra types admitted for cross-domain/bridge results (2026-08-28) on top of the
 * career+podcast union — SYSTEM-tenant ontological anchors (Invariant 9) that are always
 * backbone-worthy for cross_domain regardless of any specific bridge result, plus the website
 * domain's own anchor type. SourceSnapshot deliberately excluded — it's an internal
 * Iceberg-style version pointer with no `name` field (by design, see
 * phase-a-web-url-adapter-design-2026-08-19.md), not a user-facing entity; it belongs in
 * GRAPH_VISUAL_EXCLUDE below alongside Chunk/Source, not the backbone.
 *
 * NOT the mechanism for org-tenant, domain-specific bridge targets (Project, and whatever future
 * domains introduce) — a 2026-08-28 attempt to blanket-admit 'Project' here caused every one of a
 * person's Projects to survive the filter, not just the actually-bridge-connected one (confirmed
 * on the JPMorgan-AI-governance -> Cortex-Drive query: Gain/Loss Cloud Native Microservice and
 * other unrelated Projects rendered ungrouped alongside the real answer). That's superseded by the
 * dynamic clause in domainToBackbone() below: any node that's actually an endpoint of a
 * virtual_link is backbone-admitted on its own merits, regardless of type — so a future domain's
 * node type never needs an entry here to appear in a bridge result.
 */
export const BRIDGE_BACKBONE_EXTRA = new Set([
    'Technology', 'Concept', 'WebsiteSource'
]);

// ---------------------------------------------------------------------------
// Node affordance type sets (visual + interaction behavior)
// ---------------------------------------------------------------------------

/** Node types that are never rendered on the canvas (noise / privacy). */
export const GRAPH_VISUAL_EXCLUDE = new Set([
    'Chunk', 'Source', 'PreparatoryNote', '__MetaContext__', 'Year', 'SourceSnapshot'
]);

/** Node types that carry no semantic content — show as leaves only. */
export const TAG_LEAF_TYPES = new Set([
    'Technology', 'Concept', 'Chunk', 'ReferenceLink', 'Source'
]);

/** Node types that are always double-click expandable regardless of link count. */
export const ALWAYS_EXPANDABLE = new Set([
    'Episode', 'Podcast', 'Category', 'Person',
    'Company', 'Startup', 'Hackathon', 'ThoughtLeadership'
]);

/** Node types treated as hubs — expandable when they have at least one link. */
export const HUB_TYPES = new Set([
    'Role', 'Topic', 'Institution', 'Degree', 'Project', 'Certification', 'ProfessionalEducation'
]);

/**
 * Node types hidden in the initial career backbone view.
 * Only Category nodes are shown at the top level; instances bloom on double-click.
 */
export const CATEGORY_CHILD_TYPES = new Set([
    'ThoughtLeadership', 'Degree', 'Certification', 'Hackathon',
    'Company', 'Startup', 'Role', 'Institution', 'Publication', 'Project',
    'Skill', 'SocialLearning', 'ProfessionalEducation'
]);

/**
 * Company-like node types — used when determining which nodes are company groupers
 * in multi-level career expansions.
 */
export const COMPANY_NODE_TYPES = new Set(['Company', 'Startup']);

/**
 * Work-item node types — projects and roles that attach to companies via AT links.
 */
export const WORK_ITEM_NODE_TYPES = new Set(['Project', 'Role']);

/**
 * Returns true when a node should open the bento detail panel on single-click.
 * Mirrors the isBentoEligible branch of applyAffordanceFlags in parseDataToGraph.
 * Used wherever nodes enter graphData without going through parseDataToGraph
 * (e.g. grouper children that come directly from raw server JSON).
 */
export function isBentoEligible(node: { name?: string; type?: string; isGrouper?: boolean }): boolean {
    if (!node.name || node.isGrouper) return false;
    if (TAG_LEAF_TYPES.has(node.type ?? '')) return false;
    if (node.type === 'Topic' || node.type === 'Category') return false;
    return true;
}

// ---------------------------------------------------------------------------
// Grouper configuration
// ---------------------------------------------------------------------------

/**
 * Human-readable plural label for each groupable node type.
 * Drives the "Companies (3)" grouper display names.
 */
export const GROUPER_LABELS: Record<string, string> = {
    Company:         'Companies',
    ThoughtLeadership: 'Thought Leadership',
    Hackathon:       'Hackathons',
    Institution:     'Institutions',
    Certification:   'Certifications',
    Publication:     'Publications',
    Startup:         'Startups',
    Degree:          'Education',
    ProfessionalEducation: 'Education',
    // Podcast (Q1) and cross-domain/bridge groupers — added 2026-08-28 so those query types get
    // the same "backbone + double-click expand" collapse as career, instead of rendering every
    // matched instance flat. See documents/architecture/backbone-graph-rendering-2026-08-28.md.
    Episode:         'Episodes',
    Technology:      'Technologies',
    Concept:         'Concepts',
    // Added 2026-08-29: still too many top-level nodes after the 2026-08-28 pass — individual
    // Person (podcast guests/hosts) and Podcast (show) nodes were rendering ungrouped. No-op for
    // Q2/career (exactly one Person there, below GROUPER_MIN_COUNT) — collapseToGroupers
    // preserves `type` on the synthetic grouper, so type-keyed logic elsewhere (spine-mode
    // Person visibility, bridge-discovery domain inference) is unaffected.
    Person:          'People',
    Podcast:         'Podcasts',
    // D-25 (2026-12-02): restored episode reference links group as "References (N)" instead of flat nodes
    // (owner: podcast answers must not be crowded with link nodes; double-click lists and opens them).
    ReferenceLink:   'References',
};

/** Minimum number of instances required before collapsing into a grouper node. */
export const GROUPER_MIN_COUNT = 2;

/** Prefix used for synthetic grouper node ids (e.g. "group-Company"). */
export const GROUPER_ID_PREFIX = 'group-';

/**
 * Naive English pluralization fallback for a grouper display label when a type has no
 * GROUPER_LABELS entry (2026-08-29). GROUPER_LABELS stays as an override map for nicer copy
 * ("Education" instead of "Degrees") — it is no longer a required allowlist. This is what lets a
 * brand-new domain's new node type collapse into a sensible grouper ("Widgets (4)") the first
 * time it shows up in volume, with zero edit to this file.
 */
function pluralizeType(type: string): string {
    if (/[sxz]$|[^aeiou]h$/i.test(type)) return `${type}es`;
    if (/[^aeiou]y$/i.test(type)) return `${type.slice(0, -1)}ies`;
    return `${type}s`;
}

// ---------------------------------------------------------------------------
// Category hierarchy constants
// ---------------------------------------------------------------------------

/**
 * The "Professional Experience" Category uses a two-level bloom:
 *   Level 1 (first double-click): Company groupers appear.
 *   Level 2 (double-click a Company): Projects/Roles at that company bloom.
 * All other categories bloom their direct CONTAINS children in one step.
 */
export const PROFESSIONAL_EXPERIENCE_CATEGORY = 'Professional Experience';

// ---------------------------------------------------------------------------
// Pure utility functions
// ---------------------------------------------------------------------------

export interface GraphNode {
    id: string;
    name?: string;
    type?: string;
    [key: string]: any;
}

export interface GraphLink {
    source: string;
    target: string;
    [key: string]: any;
}

/**
 * Deduplicates a node array by id; disambiguates (never drops) a second node sharing an
 * already-seen name. Filters accompanying links to only those whose source and target survive.
 *
 * ECharts graph series requires every node's `name` to be unique. Two genuinely different real
 * things can share a display name in this graph — e.g. a WebsiteSource page *about* a
 * technology and the Technology concept node itself — so the fix is to disambiguate the
 * colliding node's `name` (append its type, or its id if even that collides), not to silently
 * drop it. Dropping erased real nodes from the graph entirely (found live 2026-09-25: an
 * ingested "Apache Iceberg" WebsiteSource was unreachable by click because the pre-existing
 * "Apache Iceberg" Technology node won the name collision and the WebsiteSource was dropped).
 * Mirrors buildLlmToolContent()'s existing name::type composite-key dedup on the backend
 * (AP-14) — same principle, applied where the frontend's own constraint (ECharts) requires it.
 *
 * The original name is kept in `displayName` (2026-12-01), which the canvas label and tooltip show; `name`
 * stays the unique chart key.
 *
 * Mutates the surviving colliding node's `name` in place — safe: node identity elsewhere
 * (click-to-detail-panel hydration, link source/target) keys off `id`/`node_id`, never `name`.
 *
 * Generic so callers that pass `any[]` get `any[]` back — no unintended type narrowing.
 */
export function deduplicateNodes<N extends { id?: any; name?: any; type?: any }, L extends { source?: any; target?: any }>(
    nodes: N[],
    links: L[]
): { nodes: N[]; links: L[] } {
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    const dedupedNodes: N[] = [];
    nodes.forEach(n => {
        if (!n.id || seenIds.has(String(n.id))) return;
        seenIds.add(String(n.id));
        if (n.name) {
            let nameKey = String(n.name);
            if (seenNames.has(nameKey)) {
                const withType = n.type ? `${n.name} (${n.type})` : null;
                nameKey = (withType && !seenNames.has(withType)) ? withType : `${n.name} (${n.id})`;
                // The unique name is the chart's key only; people still see the real name (2026-12-01: a paper's
                // title sections showed "… (Section)" and "… (4:a90eaf7d-…)" on screen).
                (n as { displayName?: any }).displayName = n.name;
                (n as { name?: any }).name = nameKey;
            }
            seenNames.add(nameKey);
        }
        dedupedNodes.push(n);
    });
    const dedupedLinks = links.filter(l => seenIds.has(String(l.source)) && seenIds.has(String(l.target)));
    return { nodes: dedupedNodes, links: dedupedLinks };
}

/**
 * True when a node must always render individually and can never be swept into a same-type
 * grouper, regardless of type or how many siblings it has (2026-08-29). A node earns protection
 * by being the actual thing a query result is about — a confirmed-relevance bridge target
 * (`relevance_tier === 'confirmed'`, set by connect_knowledge_on_demand) or a resolved bridge
 * answer (`bridge_reason` + `is_bento_eligible`). This is what keeps e.g. a "Governance"
 * Technology node that's the real answer to a bridge query from disappearing into an opaque
 * "Technologies (6)" grouper alongside unrelated same-type nodes.
 */
function isGroupingProtected(n: GraphNode): boolean {
    return n.relevance_tier === 'confirmed' || (Boolean(n.bridge_reason) && n.is_bento_eligible === true);
}

/**
 * Collapses ≥ GROUPER_MIN_COUNT unprotected instances of the same type into a single
 * representative grouper node. Rewires all links through the grouper. Used on the initial
 * backbone render so the graph starts at a clean summary level.
 *
 * Type-generic (2026-08-29) — any type with enough unprotected instances collapses, not just
 * types hand-listed in a GROUPABLE_TYPES allowlist. GROUPER_LABELS is consulted only for a nicer
 * display name; an unlisted type falls back to a naive pluralization. This is the property that
 * lets a future domain's new node type group correctly the first time it appears in volume, with
 * zero edit to this file.
 */
export function collapseToGroupers(
    nodes: GraphNode[],
    links: GraphLink[],
    keepIds?: Set<string>,
    idScope?: string
): { nodes: GraphNode[]; links: GraphLink[] } {
    const byType = new Map<string, GraphNode[]>();
    const ungrouped: GraphNode[] = [];
    nodes.forEach(n => {
        // keepIds: nodes already on screen when an expansion merges in (2026-10-28). They are never
        // folded into a grouper, or the node the user just expanded disappears and can't collapse.
        if (n.type && !isGroupingProtected(n) && !(keepIds && keepIds.has(n.id))) {
            if (!byType.has(n.type)) byType.set(n.type, []);
            byType.get(n.type)!.push(n);
        } else {
            ungrouped.push(n);
        }
    });

    const outNodes: GraphNode[] = [...ungrouped];
    const idRemap = new Map<string, string>();
    byType.forEach((instances, type) => {
        if (instances.length < GROUPER_MIN_COUNT) {
            outNodes.push(...instances);
        } else {
            // idScope (guest-grouped design 3.2): two parents that both contain the same type must not collide on one id.
            const grouperId = idScope ? `${GROUPER_ID_PREFIX}${idScope}-${type}` : `${GROUPER_ID_PREFIX}${type}`;
            outNodes.push({
                id: grouperId,
                name: `${GROUPER_LABELS[type] || pluralizeType(type)} (${instances.length})`,
                type,
                isGrouper: true,
                groupCount: instances.length,
                children: instances,
                isExpandable: true,
                isBentoEligible: true,
                val: 18,
            });
            instances.forEach(n => idRemap.set(n.id, grouperId));
        }
    });

    const seenLinks = new Set<string>();
    const outLinks: GraphLink[] = [];
    links.forEach(l => {
        const src = idRemap.get(l.source) || l.source;
        const tgt = idRemap.get(l.target) || l.target;
        if (src === tgt) return;
        const key = `${src}→${tgt}`;
        if (!seenLinks.has(key)) {
            seenLinks.add(key);
            outLinks.push({ ...l, source: src, target: tgt });
        }
    });

    return { nodes: outNodes, links: outLinks };
}

/**
 * Sets isBentoEligible/isExpandable on every node in place, based on type. Hoisted out of
 * dashboard/page.tsx's parseDataToGraph (2026-09-15) — it's a pure function of (node, linkList),
 * with no dependency on any of parseDataToGraph's closure state, and was previously redefined
 * inline on every call.
 */
export function applyAffordanceFlags(nodeList: GraphNode[], linkList: GraphLink[]): void {
    nodeList.forEach(node => {
        if (TAG_LEAF_TYPES.has(node.type ?? '')) {
            node.isBentoEligible = false;
            node.isExpandable = false;
            return;
        }
        if (node.type === 'Topic') {
            node.isBentoEligible = false;
            const hasLinks = linkList.some(l => l.source === node.id || l.target === node.id);
            node.isExpandable = hasLinks;
            return;
        }
        // Category nodes are structural groupers — expand-only, no bento detail panel.
        if (node.type === 'Category') {
            node.isBentoEligible = false;
            node.isExpandable = true;
            return;
        }
        node.isBentoEligible = isBentoEligible(node);
        const hasLinks = linkList.some(l => l.source === node.id || l.target === node.id);
        node.isExpandable = Boolean(node.isGrouper) || ALWAYS_EXPANDABLE.has(node.type ?? '') || (HUB_TYPES.has(node.type ?? '') && hasLinks);
    });
}

/**
 * Single grouper-collapse decision, used by every parseDataToGraph code path that produces a
 * renderable node/link set. Hoisted out of dashboard/page.tsx (2026-09-15) — that function
 * previously called collapseToGroupers from four separate branches (two parsing paths x two
 * near-duplicate backboneSet checks), which made it hard to know which branch actually produced
 * a given render and was the direct cause of a 2026-09-15 investigation into a stale grouper
 * node taking far longer to trace than it should have (see
 * documents/daily_logs/daily_log-2026-09-15.md for the full investigation). Also fixes a real
 * inconsistency found while unifying: the old "Direct Graph Fragment" branch's
 * CAREER_BACKBONE-with-no-Category-nodes
 * case fell through with NO collapsing at all, while the old "legacy rawResults" branch's
 * equivalent case explicitly fell back to collapseToGroupers. This function adopts the more
 * complete (rawResults) behavior as authoritative for both callers.
 *
 * Three cases, in order:
 *  1. backboneOnly + CAREER_BACKBONE + real Category nodes present: hide individual instances,
 *     Category nodes ARE the top-level groupers (revealed by double-clicking).
 *  2. backboneOnly + CAREER_BACKBONE + no Category nodes: fall back to virtual (type-based)
 *     groupers via collapseToGroupers.
 *  3. Everything else (non-career backboneOnly, or backboneOnly=false entirely): always
 *     collapseToGroupers — it only collapses types actually present at >= GROUPER_MIN_COUNT.
 *
 * keepIds (2026-10-28): when new data merges into a graph already on screen (a double-click
 * expansion, an accumulated query), pass the ids already shown: only the newly added nodes may be
 * grouped. Regression from 7a3f525 (2026-09-17): this unification began running case 3 over the
 * WHOLE merged graph on every expansion (the old fragment branch returned an expansion unchanged),
 * so e.g. expanding one of the 5 career categories folded all of them, the expanded one included,
 * into "Categories (5)" and the second double-click had nothing to collapse.
 */
export function finalizeGraphForRender(
    nodes: GraphNode[],
    links: GraphLink[],
    backboneOnly: boolean,
    backboneSet: Set<string> | undefined,
    keepIds?: Set<string>,
    idScope?: string
): { nodes: GraphNode[]; links: GraphLink[] } {
    let processedNodes = nodes;
    let processedLinks = links;

    const isCareerBackbone = backboneOnly && backboneSet === CAREER_BACKBONE;
    const hasCategoryNodes = isCareerBackbone && nodes.some(n => n.type === 'Category');

    if (isCareerBackbone && hasCategoryNodes) {
        processedNodes = nodes.filter(n => !CATEGORY_CHILD_TYPES.has(n.type ?? '') || n.highlighted);
        processedLinks = links.filter(l =>
            processedNodes.some(n => n.id === l.source) &&
            processedNodes.some(n => n.id === l.target)
        );
    } else {
        // Covers: CAREER_BACKBONE with no Category nodes, any other backboneOnly set, and
        // backboneOnly=false entirely — collapseToGroupers is a safe no-op when nothing
        // qualifies for grouping.
        const collapsed = collapseToGroupers(nodes, links, keepIds, idScope);
        processedNodes = collapsed.nodes;
        processedLinks = collapsed.links;
    }

    applyAffordanceFlags(processedNodes, processedLinks);
    return { nodes: processedNodes, links: processedLinks };
}

/**
 * Fields a later fetch may overwrite on a node already on screen (2026-11-03): only the per-run
 * bridge annotations set by connect_knowledge_on_demand. Everything else the node already has
 * (description, name, type, is_bento_eligible, relevance from the original answer) is kept — a bridge
 * or expansion payload carries thinner copies of those (e.g. an intermediate bridge node arrives with
 * is_bento_eligible:false and no description), which used to overwrite the richer on-screen values.
 */
export const GRAPH_MERGE_REFRESH_FIELDS: ReadonlySet<string> = new Set([
    'has_federated_bridge', 'relevance_tier', 'bridge_reason', 'bridge_domain', 'bridge_domain_name',
]);

const isMissing = (v: unknown) => v === undefined || v === null || v === '';

/**
 * Merge fetched nodes into the node list in place, matching by the stable node_id (falling back to
 * id). A matched node keeps its existing `id`, so expansion state, selection and collapse keyed on
 * it survive the merge. It gains only the fields it does not have yet, plus the per-run bridge
 * annotations (GRAPH_MERGE_REFRESH_FIELDS); its own values are never overwritten. Returns the remap
 * (fetched id → existing id) to apply to the fetched links, so they still point at the node on screen.
 */
export function mergeFragmentNodes(nodes: GraphNode[], incoming: GraphNode[]): Map<string, string> {
    const keyOf = (n: GraphNode) => (n as any).node_id || n.id;
    const remap = new Map<string, string>();
    incoming.forEach(n => {
        const idx = nodes.findIndex(existing => keyOf(existing) === keyOf(n));
        if (idx === -1) {
            nodes.push(n);
            return;
        }
        const existingId = nodes[idx].id;
        const merged: any = { ...nodes[idx] };
        Object.entries(n).forEach(([k, v]) => {
            if (isMissing(v)) return;
            if (GRAPH_MERGE_REFRESH_FIELDS.has(k) || isMissing(merged[k])) merged[k] = v;
        });
        merged.id = existingId;
        nodes[idx] = merged;
        if (n.id !== existingId) remap.set(n.id, existingId);
    });
    return remap;
}

// Graph-view undo (2026-11-03): snapshots taken before a bridge or expand merge, browser memory only.
export const GRAPH_UNDO_STACK_LIMIT = 10;

export type GraphUndoSnapshot<E = unknown> = {
    graph: { nodes: GraphNode[]; links: GraphLink[] };
    extra: E;
};

/**
 * Copy the graph for an undo snapshot. Node and link objects are copied one level deep because the
 * render pipeline (applyAffordanceFlags) sets flags on node objects in place; sharing them would let
 * a later merge change the snapshot.
 */
export function snapshotGraph(graph: { nodes: GraphNode[]; links: GraphLink[] }): { nodes: GraphNode[]; links: GraphLink[] } {
    return { nodes: graph.nodes.map(n => ({ ...n })), links: graph.links.map(l => ({ ...l })) };
}

// Bento panel "in this view" summary (design 2026-11-03 §3.2 A, §3.3). The panel sends the node_ids on
// screen; the server keeps only ids the viewer can open and applies its own cap
// (domain_registry.CONTEXT_VISIBLE_IDS_MAX). This cap only bounds the request size.
export const PANEL_VISIBLE_IDS_MAX = 300;

/** Sorted, de-duplicated node_ids on screen (display-only nodes such as groupers have none). */
/** A real graph node id (display-only groupers have none). One rule for every reader of on-screen ids. */
export function isRealNodeId(id: unknown): id is string {
    return typeof id === 'string' && id.length > 0;
}

export function visibleNodeIds(nodes: Array<{ node_id?: unknown }>): string[] {
    const ids = new Set<string>();
    for (const n of nodes) {
        if (isRealNodeId(n.node_id)) ids.add(n.node_id);
    }
    return Array.from(ids).sort().slice(0, PANEL_VISIBLE_IDS_MAX);
}

/**
 * The real node ids a share of a view contains (D-42 build step 2): every node's own node_id (incl. Company /
 * ThoughtLeadership groupers, which are real nodes) plus the children collapsed inside any grouper; synthetic
 * `GROUPER_ID_PREFIX` groupers have no node_id and are counted as display-only, never sent.
 */
type ShareViewNode = { node_id?: unknown; isGrouper?: boolean; children?: ShareViewNode[] };
export function realNodeIds(nodes: ShareViewNode[]): { ids: string[]; displayOnly: number } {
    const ids = new Set<string>();
    let displayOnly = 0;
    const visit = (n: ShareViewNode) => {
        if (isRealNodeId(n.node_id)) ids.add(n.node_id);
        else displayOnly += 1;
        for (const c of n.children || []) visit(c);
    };
    for (const n of nodes || []) visit(n);
    return { ids: [...ids], displayOnly };
}

/** Panel cache key: the summary depends on the view, so the same node in another view is refetched. */
export function panelCacheKey(nodeKey: string, visibleIds: string[]): string {
    return `${nodeKey}::${visibleIds.join(',')}`;
}

/**
 * Top-level fields from get_node_details that the panel keeps (properties are spread separately).
 * `description` is the node's own description and is never replaced by a narrative; the Narrative block
 * reads `panel_narrative` (fallback `combined_narrative` from an older server); `panel_layout` is the
 * server's section list for this node (design §4.2); `outline` feeds a document's Outline section.
 */
export function panelDetailFields(payload: any): { panel_narrative?: string; combined_narrative?: string; panel_layout?: unknown; outline?: unknown } {
    return {
        ...(typeof payload?.panel_narrative === 'string' ? { panel_narrative: payload.panel_narrative } : {}),
        ...(typeof payload?.combined_narrative === 'string' ? { combined_narrative: payload.combined_narrative } : {}),
        ...(payload?.panel_layout && Array.isArray(payload.panel_layout.sections) ? { panel_layout: payload.panel_layout } : {}),
        ...(payload?.outline && Array.isArray(payload.outline.sections) ? { outline: payload.outline } : {}),
    };
}

// Bento panel layout (design 2026-11-03 §4.2): one entry of the server's `panel_layout.sections`.
export type PanelSection = { id: string; title: string; width?: 'half' };

/** Consecutive half-width sections are drawn side by side (pairs); everything else on its own row. */
export function groupHalfSections(sections: PanelSection[]): PanelSection[][] {
    const groups: PanelSection[][] = [];
    for (const sec of sections) {
        const last = groups[groups.length - 1];
        if (sec.width === 'half' && last && last.length === 1 && last[0].width === 'half') last.push(sec);
        else groups.push([sec]);
    }
    return groups;
}

/** Push onto a bounded stack (oldest dropped). Returns a new array. */
export function pushBounded<T>(stack: T[], item: T, limit: number = GRAPH_UNDO_STACK_LIMIT): T[] {
    const next = [...stack, item];
    return next.length > limit ? next.slice(next.length - limit) : next;
}

// Auto-fit after a bloom (2026-10-28): fit the graph, but never zoom in past normal size (a small
// graph was blown up to 6x by S2-58's fit) nor out past a readable level (the pre-S2-58 floor).
// The reset button may zoom out further to show everything (GRAPH_RESET_MIN_ZOOM).
export const GRAPH_AUTOFIT_MIN_ZOOM = 0.35;
export const GRAPH_AUTOFIT_MAX_ZOOM = 1;
export const GRAPH_RESET_MIN_ZOOM = 0.05;

export function clampZoom(zoom: number, min: number, max: number): number {
    return Math.min(Math.max(zoom, min), max);
}

/**
 * From a depth-2 get_cluster_context expansion result for "Professional Experience",
 * extracts Company/Startup nodes enriched with their child Projects/Roles.
 *
 * The Professional Experience Category has a two-level structure:
 *   Category → [Company] → [Project/Role]
 * Depth-2 traversal returns all three levels. This function collapses them so the
 * first bloom only shows Companies, with Projects stored as their `children` for
 * the second-level bloom.
 *
 * Returns deduplicated Company nodes (isGrouper=true) ready to be merged into graphData.
 */
export function buildCompanyGroupers(
    allNodes: GraphNode[],
    allLinks: GraphLink[]
): GraphNode[] {
    // Deduplicate companies by id — depth-2 traversal can surface the same node
    // via multiple paths (CONTAINS→Project→AT and CONTAINS→Role→AT).
    const seenIds = new Set<string>();
    const companyNodes = allNodes.filter(n => {
        if (!COMPANY_NODE_TYPES.has(n.type ?? '') || !n.id) return false;
        if (seenIds.has(n.id)) return false;
        seenIds.add(n.id);
        return true;
    });

    const workNodeIds = new Set(
        allNodes.filter(n => WORK_ITEM_NODE_TYPES.has(n.type ?? '')).map(n => n.id)
    );

    // Map company id → deduplicated child work items via AT links
    const companyChildren = new Map<string, GraphNode[]>();
    companyNodes.forEach(c => companyChildren.set(c.id, []));

    allLinks.forEach(l => {
        const srcNode = allNodes.find(n => n.id === l.source);
        const tgtNode = allNodes.find(n => n.id === l.target);
        if (!srcNode || !tgtNode) return;

        const isWorkSrc = workNodeIds.has(srcNode.id);
        const isCmpSrc  = seenIds.has(srcNode.id);
        const isWorkTgt = workNodeIds.has(tgtNode.id);
        const isCmpTgt  = seenIds.has(tgtNode.id);

        if (isWorkSrc && isCmpTgt) {
            const children = companyChildren.get(tgtNode.id);
            if (children && !children.some(x => x.id === srcNode.id)) children.push(srcNode);
        } else if (isWorkTgt && isCmpSrc) {
            const children = companyChildren.get(srcNode.id);
            if (children && !children.some(x => x.id === tgtNode.id)) children.push(tgtNode);
        }
    });

    return companyNodes.map(c => {
        const children = companyChildren.get(c.id) ?? [];
        const isGrouper = children.length > 0;
        return {
            ...c,
            isGrouper,
            isExpandable: true,
            isBentoEligible: !isGrouper,
            children,
        };
    });
}

/**
 * Infers the correct backbone set from raw graph response content.
 * Used as a fallback when domain_signal is absent or "unknown".
 */
export function inferBackbone(raw: any): Set<string> {
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const nodes = parsed.nodes || (Array.isArray(parsed) ? parsed : [parsed]);
        const types = new Set<string>(nodes.map((n: any) => n.type || '').filter(Boolean));
        if (types.has('Company') || types.has('Role') || types.has('Institution')) return CAREER_BACKBONE;
        if (types.has('Episode') || types.has('Topic')) return PODCAST_BACKBONE;
    } catch { /* ignore parse errors — fall through to default */ }
    return new Set([...CAREER_BACKBONE, ...PODCAST_BACKBONE]);
}

/**
 * Selects backbone set and backboneOnly flag from gateway-declared domain_signal.
 * cross_domain (2026-08-28) now gets backboneOnly:true too — career ∪ podcast ∪
 * BRIDGE_BACKBONE_EXTRA (the bridge-relevant anchors: Technology/Concept/WebsiteSource/
 * SourceSnapshot), instead of passing every node type through unfiltered. Same reasoning as
 * podcast/career: a flood of 100+ nodes with no filtering isn't a "backbone" view.
 */
export function domainToBackbone(
    signal: string | undefined,
    _rawData: any
): { backbone: Set<string>; backboneOnly: boolean } {
    if (signal === 'podcast')      return { backbone: PODCAST_BACKBONE, backboneOnly: true };
    if (signal === 'career')       return { backbone: CAREER_BACKBONE,  backboneOnly: true };
    if (signal === 'cross_domain') return { backbone: new Set([...CAREER_BACKBONE, ...PODCAST_BACKBONE, ...BRIDGE_BACKBONE_EXTRA]), backboneOnly: true };
    return { backbone: new Set([...CAREER_BACKBONE, ...PODCAST_BACKBONE, ...BRIDGE_BACKBONE_EXTRA]), backboneOnly: false };
}

// ── Expand / collapse shared by the dashboard and the share-link page (2026-12-01) ───────────────────
// The link page first had its own expand with no collapse, no undo and no ⊕ badge; both views now use these.

/**
 * What collapsing `nodeKey` removes: the nodes its expansion added, except those another expanded node also added
 * (they stay, so collapsing one expansion never breaks another).
 */
export function collapsePlan(nodeKey: string, expanded: Set<string>, contributions: Map<string, Set<string>>): Set<string> {
    const contributed = contributions.get(nodeKey) || new Set<string>();
    const shared = new Set<string>();
    expanded.forEach(other => {
        if (other === nodeKey) return;
        (contributions.get(other) || new Set<string>()).forEach(id => shared.add(id));
    });
    return new Set([...contributed].filter(id => !shared.has(id)));
}

/**
 * Collapse with the cascade (guest-grouped design 3.4a): collapsing a node also collapses every expanded descendant
 * (an expanded node that this expansion added, transitively), so no orphan stays in `expanded` or `contributions`.
 * `remove` = what the collapsing set added, except ids an expanded node OUTSIDE the set also added; `clearKeys` = the
 * keys to delete from both maps (the node and its collapsed descendants). Without descendants it equals collapsePlan.
 */
export function collapseCascade(nodeKey: string, expanded: Set<string>, contributions: Map<string, Set<string>>): { remove: Set<string>; clearKeys: Set<string> } {
    const clearKeys = new Set<string>([nodeKey]);
    const stack = [nodeKey];
    while (stack.length) {
        const k = stack.pop()!;
        (contributions.get(k) || new Set<string>()).forEach(id => {
            if (expanded.has(id) && !clearKeys.has(id)) { clearKeys.add(id); stack.push(id); }
        });
    }
    const shared = new Set<string>();
    expanded.forEach(other => {
        if (clearKeys.has(other)) return;
        (contributions.get(other) || new Set<string>()).forEach(id => shared.add(id));
    });
    const remove = new Set<string>();
    clearKeys.forEach(k => (contributions.get(k) || new Set<string>()).forEach(id => { if (!shared.has(id)) remove.add(id); }));
    return { remove, clearKeys };
}

/** The graph after a collapse: removed nodes and their links gone, the node no longer marked expanded. */
export function applyCollapse<N extends { id: string; isExpanded?: boolean }, L extends { source: any; target: any }>(
    graph: { nodes: N[]; links: L[] }, nodeKey: string, toRemove: Set<string>,
): { nodes: N[]; links: L[] } {
    const nodes = graph.nodes.filter(n => !toRemove.has(n.id)).map(n => (n.id === nodeKey ? { ...n, isExpanded: false } : n));
    const ids = new Set(nodes.map(n => n.id));
    const end = (x: any) => (x && typeof x === 'object' ? x.id : x);
    return { nodes, links: graph.links.filter(l => ids.has(end(l.source)) && ids.has(end(l.target))) };
}

/**
 * Share-link nodes: ⊕ only when the server says the node has more visible neighbours (`neighbours`, counted as the
 * link) than it already shows on screen. Never when the link's explore switch is off.
 */
export function linkNodeExpandable(node: { id: string; neighbours?: number }, links: Array<{ source: any; target: any }>, expandAllowed: boolean): boolean {
    if (!expandAllowed || typeof node.neighbours !== 'number') return false;
    const end = (x: any) => (x && typeof x === 'object' ? x.id : x);
    const onScreen = new Set<string>();
    links.forEach(l => {
        const s = end(l.source), t = end(l.target);
        if (s === node.id && t !== node.id) onScreen.add(t);
        if (t === node.id && s !== node.id) onScreen.add(s);
    });
    return node.neighbours > onScreen.size;
}

/**
 * Gateway 503 code for "graph paused and the offline copy is not saved yet" (cortex-gateway utils/share_links.js
 * NO_SAVED_COPY; tests/verify_guest_grouped_view.ts checks the two agree).
 * Whether a link page opens GROUPED is not decided here: the gateway sends meta.grouped from config/share_links.json
 * grouped_link_types (one list, one reader).
 */
export const NO_SAVED_COPY_CODE = 'no_saved_copy';

/**
 * How long the link page waits for the first graph read before it shows "temporarily unavailable, retrying" (D-109,
 * guest-grouped design 38.1). The order is Bento link-read budget < gateway live_read_deadline_seconds < this; the gateway
 * config carries ui_link_fetch_wait_seconds and tests/verify_guest_grouped_view.ts checks the two agree.
 */
export const LINK_FETCH_WAIT_MS = 15000;

/** Click vs double-click: a single click waits this long so a double-click can cancel it (dashboard value). */
export const NODE_SINGLE_CLICK_DELAY_MS = 250;

// ── Stable layout (D-24, 2026-12-01) ────────────────────────────────────────────────────────────────
// Enterprise graph views (Neo4j Bloom, Linkurious, Kumu) lay out once and then keep every node where it is:
// selecting restyles only; expanding places new nodes around the node that was expanded. EnterpriseGraph reads the
// live layout just before each real update and uses planPositions() so nodes already on screen never move.

/** Radius of the ring new nodes start on around the node they connect to (layout units). */
export const STABLE_LAYOUT_RING_RADIUS = 140;

export type NodePosition = { x: number; y: number };

/**
 * Where each node starts in the next force layout.
 * - A node with a stored position keeps it, `fixed` (it does not move).
 * - A new node starts on a ring around its first neighbour that has a stored position (its parent), not fixed, so
 *   only the new nodes settle. New nodes around the same parent are spread evenly.
 * - A node with neither gets nothing (the force layout places it, as before).
 */
export function planPositions(
    nodes: Array<{ id: string }>,
    links: Array<{ source: any; target: any }>,
    stored: Map<string, NodePosition>,
    radius: number = STABLE_LAYOUT_RING_RADIUS,
): Map<string, NodePosition & { fixed: boolean }> {
    const end = (x: any) => (x && typeof x === 'object' ? x.id : x);
    const out = new Map<string, NodePosition & { fixed: boolean }>();
    const parentOf = new Map<string, string>();
    for (const n of nodes) {
        const p = stored.get(n.id);
        if (p) { out.set(n.id, { x: p.x, y: p.y, fixed: true }); continue; }
        for (const l of links) {
            const s = end(l.source), t = end(l.target);
            const other = s === n.id ? t : t === n.id ? s : null;
            if (other && stored.has(other)) { parentOf.set(n.id, other); break; }
        }
    }
    const byParent = new Map<string, string[]>();
    parentOf.forEach((parent, id) => byParent.set(parent, [...(byParent.get(parent) || []), id]));
    byParent.forEach((children, parent) => {
        const c = stored.get(parent)!;
        children.forEach((id, i) => {
            const angle = (i / children.length) * 2 * Math.PI - Math.PI / 2;
            out.set(id, { x: Math.round(c.x + radius * Math.cos(angle)), y: Math.round(c.y + radius * Math.sin(angle)), fixed: false });
        });
    });
    return out;
}
