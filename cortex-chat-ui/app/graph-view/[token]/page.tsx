"use client";

import React, { useEffect, useState, useCallback, useRef } from 'react';
import dynamic from 'next/dynamic';
import { useParams } from 'next/navigation';
import { useUser } from '@clerk/nextjs';
import {
    Lock, ExternalLink, X, Calendar, ChevronRight,
    Sparkles, Network, Loader2, Sun, Moon, Search, Info, Undo2
} from 'lucide-react';
import {
    visibleNodeIds, panelCacheKey, panelDetailFields,
    collapseCascade, applyCollapse, linkNodeExpandable, snapshotGraph, pushBounded, GRAPH_UNDO_STACK_LIMIT, NODE_SINGLE_CLICK_DELAY_MS,
    NO_SAVED_COPY_CODE, LINK_FETCH_WAIT_MS,
} from '@/utils/graphConstants';
import {
    indexGraph, buildGuestInitialView, routeDoubleClick, bloomFromMemory, expandFromMemory, revealNode, hasHiddenChildren,
    isSyntheticGrouper, groupPanelNode, headerCountText,
} from '@/utils/graphBloom';
import type { FullGraph } from '@/utils/graphBloom';
import { fetchNodeDetails, fetchExpand, linkLoadOutcome } from '@/utils/guestLinkApi';
import { isSafeHttpUrl } from "@/utils/safeUrl";
import { GATEWAY_URL as GATEWAY } from '@/lib/gateway';

const EnterpriseGraph = dynamic(() => import('@/components/EnterpriseGraph'), { ssr: false });
const BentoDetailPanel = dynamic(() => import('@/components/BentoDetailPanel'), { ssr: false });

interface SnapshotNode {
    id: string;
    node_id?: string;
    name: string;
    type: string;
    description?: string;
    links?: string[];
    link_titles?: string[];
    isBentoEligible?: boolean;
    members?: { node_id: string; name: string; type: string; display_date?: string }[];
    display_date?: string;
}

// Guest explorer (guest-access design 2026-12-01 §4; S2-100 B–D): the canvas never grows past this many nodes.
const LINK_CANVAS_MAX_NODES = 500;
// While showing the saved copy (or while starting up), check this often whether the live graph is back.
const LIVE_CHECK_INTERVAL_MS = 30000;
const nodeKeyOf = (n: any) => String(n?.node_id || n?.id || n?.name || '');
const linkKeyOf = (l: any) => `${l.source?.id || l.source}|${l.target?.id || l.target}|${l.type || ''}`;

interface SnapshotLink {
    source: string;
    target: string;
    type?: string;
}

interface GraphMeta {
    title?: string;
    ownerName: string;
    createdAt: string;
    nodeCount: number;
    capped?: boolean;  // the first nodes of a larger layout are shown; never a count (it could include nodes this viewer may not see)
    linkType?: 'graph' | 'node' | 'profile';
    grouped?: boolean;     // the gateway decides (config grouped_link_types): open the grouped view
    capabilities?: { expand?: boolean };
    paused?: boolean;       // Neo4j paused: this is the saved copy (guest-access design 2026-12-01 §5)
    capturedAt?: string;
    focusNodeId?: string;   // node links: open on this node with its details panel (design §7b-1)
}

function fallbackLinkLabel(url: string) {
    if (url.includes('github.com'))          return 'GitHub Repository';
    if (url.includes('linkedin.com') || url.includes('lnkd.in')) return 'LinkedIn';
    if (url.includes('infoq.com'))           return 'InfoQ Publication';
    if (url.includes('jpmorganchase.com'))   return 'JPMorgan Chase Tech Blog';
    if (url.includes('aws.amazon.com'))      return 'AWS Case Study';
    if (url.includes('medium.com'))          return 'Engineering Blog';
    if (url.includes('drive.proton.me'))     return 'Secure Document (Proton)';
    if (url.includes('sites.google.com'))    return 'Project Website';
    if (/\.(pdf|doc|docx)$/i.test(url))      return 'Whitepaper / Doc';
    return 'External Resource';
}

// ── Snapshot panel (anonymous path) ─────────────────────────────────────────

function SnapshotPanel({
    node,
    allNodes,
    allLinks,
    onClose,
    onSelectNode,
    isDark,
    canReveal,
    onRevealMember,
}: {
    node: SnapshotNode;
    allNodes: SnapshotNode[];
    allLinks: SnapshotLink[];
    onClose: () => void;
    onSelectNode: (n: SnapshotNode) => void;
    isDark: boolean;
    canReveal?: (nodeId: string) => boolean;          // a member that is in the page's memory but not on screen can be revealed (design 3.7)
    onRevealMember?: (nodeId: string) => void;
}) {
    const nodeId = node.id || node.node_id || node.name;

    const displayLinks = React.useMemo(() => {
        const titleMap = new Map<string, string>();
        if (Array.isArray(node.links) && Array.isArray(node.link_titles)) {
            node.links.forEach((url, i) => { if (url && node.link_titles![i]) titleMap.set(url, node.link_titles![i]); });
        }
        const urls = new Set<string>();
        (node.links || []).forEach(l => { if (l) urls.add(l); });
        return Array.from(urls).map(url => ({ url, label: titleMap.get(url) || fallbackLinkLabel(url) }));
    }, [node]);

    const neighbors = React.useMemo(() => {
        const neighborIds = new Map<string, string>();
        allLinks.forEach(l => {
            if (l.source === nodeId && l.target !== nodeId) neighborIds.set(l.target, l.type || '');
            if (l.target === nodeId && l.source !== nodeId) neighborIds.set(l.source, l.type || '');
        });
        return allNodes
            .filter(n => neighborIds.has(n.id || n.node_id || n.name))
            .map(n => ({ ...n, _edgeType: neighborIds.get(n.id || n.node_id || n.name) || '' }));
    }, [node, allNodes, allLinks, nodeId]);

    const panel = isDark
        ? 'border-white/5  bg-[#0b0d14]'
        : 'border-slate-200 bg-white';
    const divider   = isDark ? 'border-white/5'  : 'border-slate-100';
    const heading   = isDark ? 'text-white'       : 'text-slate-900';
    const body      = isDark ? 'text-slate-300'   : 'text-slate-600';
    const meta      = isDark ? 'text-slate-500'   : 'text-slate-400';
    const closeBtn  = isDark ? 'hover:bg-white/5 text-slate-500 hover:text-white' : 'hover:bg-slate-100 text-slate-400 hover:text-slate-700';
    const chip      = isDark
        ? 'bg-white/5  hover:bg-indigo-500/15 border-white/5  hover:border-indigo-500/30 text-slate-300 hover:text-white'
        : 'bg-slate-50 hover:bg-indigo-50     border-slate-200 hover:border-indigo-200  text-slate-700 hover:text-indigo-700';
    const linkCard  = isDark
        ? 'bg-white/5 border-white/5 hover:bg-white/10 hover:border-sky-500/30 text-slate-300 hover:text-white'
        : 'bg-slate-50 border-slate-100 hover:bg-indigo-50 hover:border-indigo-200 text-slate-700 hover:text-slate-900';
    const ctaBox    = isDark ? 'bg-indigo-500/8  border-indigo-500/20 text-slate-400'  : 'bg-indigo-50 border-indigo-100 text-slate-500';
    const ctaFooter = isDark ? 'border-white/5'  : 'border-slate-100';

    return (
        <div className={`w-80 shrink-0 border-l ${panel} flex flex-col overflow-y-auto`}>
            {/* Header */}
            <div className={`flex items-start justify-between p-4 border-b ${divider} gap-2`}>
                <div className="space-y-1.5 flex-1 min-w-0">
                    <span className="inline-block text-[10px] font-bold uppercase tracking-wider text-indigo-400 bg-indigo-500/10 border border-indigo-500/20 px-2 py-0.5 rounded-md">
                        {node.type}
                    </span>
                    <h2 className={`text-sm font-bold leading-snug ${heading}`}>{node.name}</h2>
                </div>
                <button onClick={onClose} className={`ml-1 p-1.5 rounded-lg transition-all shrink-0 ${closeBtn}`}>
                    <X className="w-4 h-4" />
                </button>
            </div>

            {/* Description */}
            {node.description && (
                <div className={`p-4 border-b ${divider}`}>
                    <p className={`text-xs leading-relaxed ${body}`}>{node.description}</p>
                </div>
            )}

            {/* Items under a grouper (Category / Company), newest first (S2-100 B) */}
            {Array.isArray(node.members) && node.members.length > 0 && (
                <div className={`p-4 border-b ${divider} space-y-1.5`}>
                    <p className={`text-[10px] font-bold uppercase tracking-widest ${meta}`}>
                        {node.members.length} item{node.members.length !== 1 ? 's' : ''}
                    </p>
                    {node.members.map(m => {
                        const onCanvas = allNodes.find(n => (n.node_id || n.id) === m.node_id);
                        const revealable = !onCanvas && !!canReveal && canReveal(m.node_id);
                        return (
                            <button key={m.node_id} disabled={!onCanvas && !revealable}
                                onClick={() => (onCanvas ? onSelectNode(onCanvas) : revealable && onRevealMember && onRevealMember(m.node_id))}
                                className={`w-full text-left flex items-center gap-2 px-2.5 py-1.5 rounded-xl border transition-all ${chip} disabled:opacity-60 disabled:cursor-default`}>
                                <span className="text-[9px] font-bold uppercase tracking-wide text-indigo-500 shrink-0">{m.type}</span>
                                <span className="text-[11px] truncate flex-1">{m.name}</span>
                                {m.display_date && <span className={`text-[10px] shrink-0 ${meta}`}>{m.display_date}</span>}
                            </button>
                        );
                    })}
                </div>
            )}

            {/* Neighbors */}
            {neighbors.length > 0 && (
                <div className={`p-4 border-b ${divider} space-y-2`}>
                    <p className={`text-[10px] font-bold uppercase tracking-widest flex items-center gap-1 ${meta}`}>
                        <Network className="w-3 h-3" />
                        {neighbors.length} Connection{neighbors.length !== 1 ? 's' : ''} in this graph
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                        {neighbors.map(n => (
                            <button
                                key={n.id || n.node_id || n.name}
                                onClick={() => onSelectNode(n)}
                                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border transition-all group max-w-full ${chip}`}>
                                <span className="text-[9px] font-bold uppercase tracking-wide text-indigo-500 shrink-0">
                                    {n.type}
                                </span>
                                <ChevronRight className="w-2.5 h-2.5 text-slate-400 shrink-0" />
                                <span className="text-[11px] truncate">{n.name}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {/* Resource links */}
            {displayLinks.length > 0 && (
                <div className="p-4 space-y-2">
                    <p className={`text-[10px] font-bold uppercase tracking-widest ${meta}`}>Resources</p>
                    {displayLinks.filter(({ url }) => isSafeHttpUrl(url)).map(({ url, label }) => (   /* http(s) only (security review L3) */
                        <a key={url} href={url} target="_blank" rel="noopener noreferrer"
                            className={`flex items-center justify-between p-3 rounded-xl border transition-all group ${linkCard}`}>
                            <span className="text-xs truncate pr-3">{label}</span>
                            <ExternalLink className="w-3 h-3 text-slate-400 group-hover:text-sky-500 shrink-0" />
                        </a>
                    ))}
                </div>
            )}

            {/* Sign-up CTA */}
            <div className={`mt-auto p-4 border-t ${ctaFooter} space-y-3`}>
                <div className={`flex items-start gap-2.5 p-3 rounded-xl border ${ctaBox}`}>
                    <Sparkles className="w-3.5 h-3.5 text-indigo-400 shrink-0 mt-0.5" />
                    <p className="text-[11px] leading-relaxed">
                        Double-click a node to explore its connections. Sign in to ask questions and explore your own knowledge graph.
                    </p>
                </div>
                <a href="/sign-up"
                    className="flex items-center justify-center gap-2 w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold transition-all">
                    Create free account →
                </a>
                <a href="/sign-in"
                    className={`flex items-center justify-center gap-2 w-full py-2 rounded-xl text-xs transition-colors ${isDark ? 'text-slate-400 hover:text-white' : 'text-slate-500 hover:text-slate-800'}`}>
                    Sign in
                </a>
            </div>
        </div>
    );
}

// ── Main page ────────────────────────────────────────────────────────────────

export default function GraphViewPage() {
    const params = useParams<{ token: string }>();
    const { user }     = useUser();

    const [status, setStatus]       = useState<'loading' | 'ok' | 'error' | 'starting' | 'unavailable' | 'busy' | 'tooLarge' | 'failed'>('loading');
    const [noCopy, setNoCopy]       = useState(false);   // 503 no_saved_copy: paused and the offline copy has not been saved yet
    const [meta, setMeta]           = useState<GraphMeta | null>(null);
    const [graphData, setGraphData] = useState<{ nodes: any[]; links: any[] }>({ nodes: [], links: [] });
    const [selectedNode, setSelectedNode]          = useState<any | null>(null);
    const [isBentoHydrating, setIsBentoHydrating] = useState(false);
    const [isDark, setIsDark]                      = useState(false); // light by default
    const [expandingKey, setExpandingKey]          = useState<string | null>(null);
    const [notice, setNotice]                      = useState<string | null>(null);
    const [query, setQuery]                        = useState('');
    const expandedKeys = useRef<Set<string>>(new Set());
    // Bumped by every reload, collapse and undo: an expand answered after any of them was computed against an older layout and is dropped.
    const loadGeneration = useRef(0);
    const layoutTouched = useRef(false);   // true once the viewer expands or collapses: the initial-layout hint no longer applies
    // Same model as the dashboard (dashboard/page.tsx handleNodeDoubleClick): what each expansion added, an undo
    // stack of earlier views, and a delayed single click so a double-click never also opens the panel (2026-12-01).
    const contributions = useRef<Map<string, Set<string>>>(new Map());
    const [undoStack, setUndoStack] = useState<{ graph: { nodes: any[]; links: any[] }; expanded: Set<string>; contributions: Map<string, Set<string>>; touched: boolean }[]>([]);
    const singleClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    // The complete prefetched graph of a GROUPED link (profile): read-only, never rendered; blooms read it from memory (design 3.1).
    const fullRef = useRef<FullGraph | null>(null);

    const bentoAbortRef = useRef<AbortController | null>(null);
    const bentoCache    = useRef<Map<string, any>>(new Map());
    // Read by hydrateNode (a stable callback) for the on-screen ids.
    const graphDataRef  = useRef(graphData);
    graphDataRef.current = graphData;
    // Every write to the graph goes through here: the ref is current at once, so a snapshot taken before the next render
    // (collapse right after Undo) never reads the pre-change graph.
    const commitGraph = useCallback((next: { nodes: any[]; links: any[] } | ((prev: { nodes: any[]; links: any[] }) => { nodes: any[]; links: any[] })) => {
        const value = typeof next === 'function' ? next(graphDataRef.current) : next;
        graphDataRef.current = value;
        setGraphData(value);
    }, []);

    const loadGraph = useCallback(() => {
        // Wait at most LINK_FETCH_WAIT_MS (above the gateway's live-read deadline, D-109); a timeout is a network failure below.
        fetch(`${GATEWAY}/api/share/graph-link/${params.token}`, { signal: AbortSignal.timeout(LINK_FETCH_WAIT_MS) })
            .then(async res => {
                if (!res.ok) {
                    const body = await res.json().catch(() => null);
                    const outcome = linkLoadOutcome(res.status, body, NO_SAVED_COPY_CODE);
                    // paused, copy missing or not: wait here; the status poll reloads when the graph is back
                    setNoCopy(outcome === 'noCopy');
                    setStatus(outcome === 'expired' ? 'error' : outcome === 'noCopy' ? 'starting' : outcome);
                    return;
                }
                const data = await res.json();
                setNoCopy(false);
                setMeta(data.meta);
                // A fresh layout: the initial-layout hint applies again and nothing of the old one can be undone into it.
                loadGeneration.current += 1;
                layoutTouched.current = false;
                expandedKeys.current = new Set();
                contributions.current = new Map();
                undoRef.current = [];   // the ref feeds Undo before React re-renders: a stale stack must not survive a reload
                setUndoStack([]);
                if (data.meta?.grouped === true) {
                    // Profile link: keep the whole graph in memory, show Person + Category groupers (shared with the dashboard).
                    fullRef.current = indexGraph(data);
                    commitGraph(buildGuestInitialView(data).graph);
                } else {
                    fullRef.current = null;
                    const taggedNodes = (data.nodes || []).map((n: any) => ({ ...n, isBentoEligible: true }));
                    commitGraph({ nodes: taggedNodes, links: data.links || [] });
                }
                bentoCache.current.clear();   // panels re-read live details after the switch
                setStatus('ok');
            })
            .catch(() => setStatus(linkLoadOutcome(null, null, NO_SAVED_COPY_CODE) as 'unavailable'));   // network failure or timeout: retrying, never "expired"
    }, [params.token, commitGraph]);
    useEffect(() => { loadGraph(); }, [loadGraph]);

    // Saved copy or starting up: check whether the live graph is back, then switch over (design 2026-12-01 §5).
    const waitingForLive = status === 'starting' || status === 'unavailable' || status === 'busy' || (status === 'ok' && !!meta?.paused);
    useEffect(() => {
        if (!waitingForLive) return;
        const timer = setInterval(async () => {
            try {
                const r = await fetch(`${GATEWAY}/api/share/graph-link/${params.token}/status`);
                if (r.ok && (await r.json()).live) { clearInterval(timer); loadGraph(); }
            } catch { /* keep waiting */ }
        }, LIVE_CHECK_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [waitingForLive, params.token, loadGraph]);

    // Node details through the LINK's permissions (unified shares phase 1, 2026-10-29): the same for
    // everyone who opens the link, signed in or not; never the viewer's own access.
    const hydrateNode = useCallback(async (freshNode: any) => {
        bentoAbortRef.current?.abort();
        bentoAbortRef.current = new AbortController();

        // The panel summary depends on what is on screen (design 2026-11-03 §3.2 A, §3.3).
        const onScreenIds = visibleNodeIds(graphDataRef.current.nodes);
        const cacheKey = panelCacheKey(freshNode.node_id || freshNode.id || freshNode.name, onScreenIds);
        if (bentoCache.current.has(cacheKey)) {
            setSelectedNode({ ...freshNode, ...bentoCache.current.get(cacheKey) });
            return;
        }

        setSelectedNode(freshNode);
        setIsBentoHydrating(true);
        try {
            // A synthetic group-* node never reaches the gateway (guestLinkApi returns null without a request).
            const resp = await fetchNodeDetails(fetch, GATEWAY, params.token, freshNode, onScreenIds, bentoAbortRef.current.signal);
            if (resp && resp.ok) {
                const results = await resp.json();
                const payload = Array.isArray(results)
                    ? results[0]
                    : (results.result?.content ? JSON.parse(results.result.content[0].text)[0] : results);
                if (payload && !payload.error) {
                    const p = payload.properties || payload;
                    // `description` stays the node's own description (Impact Context); the narrative
                    // goes in panel_narrative/combined_narrative (Narrative block), as on the dashboard.
                    const tech = payload.technologies || p.technologies || p.tech_stack || p.tools || freshNode.technologies;
                    const refLinks = payload.ref_urls || p.links || p.ref_urls || [];
                    const directLinks = [p.link, p.url].filter(Boolean);
                    const hydrated = {
                        ...p,
                        ...panelDetailFields(payload),
                        technologies: Array.isArray(tech) ? tech : (tech ? [tech] : []),
                        links: Array.from(new Set([...(freshNode.links || []), ...refLinks, ...directLinks])),
                        guests: payload.guests || [],
                        members: Array.isArray(payload.members) ? payload.members : [],
                        // Inferred structural context (2026-08-03) — complementary to `text` above,
                        // not a replacement. Rendered as a separate labeled block in BentoDetailPanel.
                        ...(payload.context_summary ? {
                            context_summary: payload.context_summary,
                            context_provenance: payload.context_provenance
                        } : {})
                    };
                    bentoCache.current.set(cacheKey, hydrated);
                    setSelectedNode((prev: any) => {
                        if (!prev || (prev.id !== freshNode.id && prev.name !== freshNode.name)) return prev;
                        return { ...prev, ...hydrated };
                    });
                }
            }
        } catch (e: any) {
            if (e?.name !== 'AbortError') console.error('[graph-view] Bento hydration failed:', e);
        } finally {
            setIsBentoHydrating(false);
        }
    }, [params.token]);

    const openDetails = useCallback((node: any) => {
        if (isSyntheticGrouper(node)) { setSelectedNode(groupPanelNode(node)); return; }   // design 3.4b: from its children, no request
        setSelectedNode(node);
        hydrateNode(node);
    }, [hydrateNode]);
    // Single click opens the panel after a short wait, so a double-click can cancel it (as on the dashboard).
    const handleNodeClick = useCallback((node: any) => {
        if (singleClickTimer.current) clearTimeout(singleClickTimer.current);
        singleClickTimer.current = setTimeout(() => { singleClickTimer.current = null; openDetails(node); }, NODE_SINGLE_CLICK_DELAY_MS);
    }, [openDetails]);

    const pushUndo = useCallback(() => {
        const current = graphDataRef.current;
        if (!current.nodes.length) return;
        const snap = { graph: snapshotGraph(current), expanded: new Set(expandedKeys.current), touched: layoutTouched.current,
                       contributions: new Map([...contributions.current].map(([k, v]) => [k, new Set(v)])) };
        undoRef.current = pushBounded(undoRef.current, snap, GRAPH_UNDO_STACK_LIMIT);   // the ref is the source for the next undo before React re-renders
        setUndoStack(prev => pushBounded(prev, snap, GRAPH_UNDO_STACK_LIMIT));
    }, []);
    const undoRef = useRef(undoStack);   // the top of the stack is read from a ref so the handler is stable and never stale
    undoRef.current = undoStack;
    const handleUndo = useCallback(() => {
        const snap = undoRef.current[undoRef.current.length - 1];
        if (!snap) return;
        loadGeneration.current += 1;   // a pending expand belongs to the layout being undone
        // Side effects here, not inside the state updater (updaters must be pure; React may run them twice).
        expandedKeys.current = new Set(snap.expanded);
        layoutTouched.current = snap.touched;   // the flag as it was before the step that is undone
        contributions.current = new Map(snap.contributions);
        commitGraph(snap.graph);
        undoRef.current = undoRef.current.slice(0, -1);   // keep the ref current at once: a second click before the next render must not undo the same step
        setUndoStack(prev => prev.slice(0, -1));
    }, [commitGraph]);

    // Shared by every memory bloom / reveal: one undo step, expanded keys and contributions recorded (design 3.4).
    const applyMemoryBloom = useCallback((graph: { nodes: any[]; links: any[] }, steps: { key: string; added: Set<string> }[]) => {
        pushUndo();
        steps.forEach(st => { expandedKeys.current.add(st.key); contributions.current.set(st.key, st.added); });
        layoutTouched.current = true;   // add-only: no loadGeneration bump, a pending live expand merges with dedup (design 3.4)
        commitGraph(graph);
    }, [pushUndo, commitGraph]);

    // Show a node that is in memory but not on screen (search, member buttons): blooms its Category/grouper path first.
    const revealAndOpen = useCallback((targetId: string) => {
        const full = fullRef.current;
        if (!full) return;
        const r = revealNode(graphDataRef.current, full, targetId);
        if (r.steps.length) applyMemoryBloom(r.graph, r.steps);
        const shown = r.graph.nodes.find((n: any) => n.id === targetId || n.node_id === targetId);
        if (shown) openDetails(shown); else setNotice('This item is not available to show right now.');
    }, [applyMemoryBloom, openDetails]);

    // Double-click: collapse an expanded node; a structural grouper blooms from memory (no request, works paused); anything
    // else expands live as before, or, paused, shows its hidden in-memory neighbours (S2-100 C; guest-grouped design 3.3).
    const handleNodeDoubleClick = useCallback(async (node: any) => {
        if (singleClickTimer.current) { clearTimeout(singleClickTimer.current); singleClickTimer.current = null; }
        const key = node.id;
        // Double-click an expanded node (⊖) collapses it and any expanded descendant (shared code with the dashboard).
        if (expandedKeys.current.has(key)) {
            const { remove: toRemove, clearKeys } = collapseCascade(key, expandedKeys.current, contributions.current);
            loadGeneration.current += 1;   // a pending expand belongs to the layout being collapsed
            pushUndo();
            commitGraph(prev => applyCollapse(prev, key, toRemove));
            clearKeys.forEach(k => { expandedKeys.current.delete(k); contributions.current.delete(k); });
            layoutTouched.current = true;
            return;
        }
        const current = graphDataRef.current;
        const fresh = current.nodes.find((n: any) => n.id === key) || node;
        const expandAllowed = !!meta?.capabilities?.expand;
        const full = fullRef.current;
        if (full) {
            const action = routeDoubleClick(fresh, { view: current, full, expandedKeys: expandedKeys.current, paused: !!meta?.paused, expandAllowed });
            if (action.kind === 'memory-bloom') {
                const r = bloomFromMemory(current, full, fresh);
                if (r) applyMemoryBloom(r.graph, [{ key, added: r.added }]);
                return;
            }
            if (action.kind === 'memory-neighbours') {
                const r = expandFromMemory(current, full, fresh);
                if (r) { applyMemoryBloom(r.graph, [{ key, added: r.added }]); setNotice('Showing the saved copy; more is available when the live graph returns.'); }
                return;
            }
            if (action.kind === 'open-panel') {
                if (action.notice) setNotice(action.notice);
                openDetails(fresh);
                return;
            }
            // live-expand: continues below
        }
        // Nothing more to open here (no ⊕): a double-click just opens its panel, as on the dashboard.
        if (!linkNodeExpandable(fresh, current.links, expandAllowed)) {
            if (!expandAllowed) setNotice('Exploring further is turned off for this link.');
            openDetails(fresh);
            return;
        }
        if (current.nodes.length >= LINK_CANVAS_MAX_NODES) { setNotice('This view is full. Use Undo to step back.'); return; }
        setExpandingKey(key);
        const generation = loadGeneration.current;
        try {
            const resp = await fetchExpand(fetch, GATEWAY, params.token, node);
            if (!resp) return;   // a synthetic group-* node is never sent
            const body = await resp.json().catch(() => ({}));
            if (generation !== loadGeneration.current) return;   // the graph was reloaded meanwhile: drop this stale response
            if (!resp.ok) { setNotice(body.error || 'Could not explore this node right now.'); return; }
            // Work out the change from the current view now (not inside the updater), as the dashboard does.
            const prev = graphDataRef.current;
            const seen = new Set(prev.nodes.map(nodeKeyOf));
            const room = LINK_CANVAS_MAX_NODES - prev.nodes.length;
            const added = (body.nodes || []).filter((n: any) => !seen.has(nodeKeyOf(n))).slice(0, Math.max(0, room))
                .map((n: any) => ({ ...n, isBentoEligible: true }));
            if (!added.length) { setNotice('Nothing more to show around this node.'); return; }
            const ids = new Set([...prev.nodes, ...added].map((n: any) => n.id));
            const seenLinks = new Set(prev.links.map(linkKeyOf));
            const links = (body.links || []).filter((l: any) => ids.has(l.source) && ids.has(l.target) && !seenLinks.has(linkKeyOf(l)));
            // Fresh counts for nodes already on screen come with the response.
            const counts = new Map((body.nodes || []).map((n: any) => [n.id, n.neighbours]));
            pushUndo();
            expandedKeys.current.add(key);
            layoutTouched.current = true;
            contributions.current.set(key, new Set(added.map((n: any) => n.id)));
            commitGraph({
                nodes: [...prev.nodes.map((n: any) => ({ ...n, ...(counts.has(n.id) ? { neighbours: counts.get(n.id) } : {}),
                                                         ...(n.id === key ? { isExpanded: true } : {}) })), ...added],
                links: [...prev.links, ...links],
            });
        } catch {
            setNotice('Could not explore this node right now.');
        } finally {
            setExpandingKey(current => (current === key ? null : current));   // clear only our own key
        }
    }, [meta, params.token, pushUndo, openDetails, commitGraph, applyMemoryBloom]);

    // ⊕ where the link can show more than is on screen, ⊖ on expanded nodes (EnterpriseGraph badges, as on the dashboard).
    const renderData = React.useMemo(() => {
        const expandAllowed = !!meta?.capabilities?.expand;
        return {
            nodes: graphData.nodes.map((n: any) => ({ ...n, isExpanded: expandedKeys.current.has(n.id),
                // ⊕ also where a structural grouper still has hidden children in memory (works paused and with explore off)
                isExpandable: !expandedKeys.current.has(n.id) && ((fullRef.current ? hasHiddenChildren(n, graphData, fullRef.current) : false)
                    || linkNodeExpandable(n, graphData.links, expandAllowed)) })),
            links: graphData.links,
        };
    }, [graphData, meta]);

    // In-graph search (S2-100 D): highlights matching nodes already on the canvas; no server call.
    const matches = React.useMemo(() => {
        const q = query.trim().toLowerCase();
        if (q.length < 2) return [] as any[];
        // A grouped link searches the WHOLE prefetched graph (design 3.7); picking an item not on screen reveals it first.
        const pool = fullRef.current ? fullRef.current.nodes : graphData.nodes;
        return pool.filter((n: any) => `${n.name || ''} ${n.description || ''} ${n.display_date || ''}`.toLowerCase().includes(q));
    }, [query, graphData.nodes]);
    const focusedIds = React.useMemo(() => {
        const onScreen = new Set<string>(graphData.nodes.map((n: any) => n.id));
        const ids = matches.map((n: any) => n.id).filter((id: string) => onScreen.has(id));
        return ids.length ? new Set<string>(ids) : null;
    }, [matches, graphData.nodes]);
    const pickMatch = useCallback((n: any) => {
        if (graphDataRef.current.nodes.some((x: any) => x.id === n.id)) handleNodeClick(n); else revealAndOpen(n.id);
    }, [handleNodeClick, revealAndOpen]);

    // The panel never keeps showing a node a collapse or undo removed (design 3.4).
    useEffect(() => {
        setSelectedNode((cur: any) => (cur && !graphData.nodes.some((n: any) => n.id === cur.id) ? null : cur));
    }, [graphData.nodes]);

    useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), 5000); return () => clearTimeout(t); }, [notice]);

    // A node link (shared from the Bento panel) opens with that node selected and its panel open.
    const focusedRef = useRef(false);
    useEffect(() => {
        if (focusedRef.current || status !== 'ok' || !meta?.focusNodeId) return;
        const focus = graphData.nodes.find((n: { node_id?: string; id?: string }) => (n.node_id || n.id) === meta.focusNodeId);
        if (focus) { focusedRef.current = true; handleNodeClick(focus); }
    }, [status, meta, graphData.nodes, handleNodeClick]);

    const isNodeLink = meta?.linkType === 'node';
    const isProfile = meta?.linkType === 'profile';

    const formattedDate = meta?.createdAt
        ? new Date(meta.createdAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
        : '';

    // ── Theme-conditional class sets ─────────────────────────────────────────
    const page    = isDark ? 'bg-[#080a0f] text-white'    : 'bg-slate-50  text-slate-900';
    const header  = isDark ? 'border-white/5  bg-[#080a0f]' : 'border-slate-200 bg-white shadow-sm';
    const hdrMeta = isDark ? 'text-slate-500'              : 'text-slate-400';
    const hdrSub  = isDark ? 'text-slate-300'              : 'text-slate-600';
    const footer  = isDark ? 'border-white/5  bg-[#0a0c13]' : 'border-slate-200 bg-white';
    const canvas  = isDark ? 'bg-[#080a0f]'                : 'bg-slate-50';

    return (
        <div className={`min-h-screen flex flex-col transition-colors duration-200 ${page}`}>
            {/* Header */}
            <header className={`flex items-center justify-between px-6 py-3.5 border-b shrink-0 ${header}`}>
                <div className="flex items-center gap-3">
                    <div className="w-6 h-6 rounded-lg bg-indigo-600 flex items-center justify-center shrink-0">
                        <Lock className="w-3.5 h-3.5 text-white" />
                    </div>
                    <div>
                        <p className="text-[10px] font-bold uppercase tracking-widest text-indigo-500">
                            {isNodeLink ? 'Shared Node' : isProfile ? 'Shared Profile' : 'Shared Graph'} · Cortex-Drive
                        </p>
                        {meta && (
                            <p className={`text-xs font-medium leading-tight mt-0.5 ${hdrSub}`}>
                                {isNodeLink ? (meta.title || 'Shared node') : `${meta.title || 'Knowledge Graph'} — ${headerCountText(meta, graphData.nodes.length, layoutTouched.current, !!fullRef.current)}`   /* the "more are not shown" hint: initial layout only for flat links; always for a grouped profile (it is about the profile) */}
                            </p>
                        )}
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    {meta && (
                        <div className={`hidden sm:flex items-center gap-3 text-[11px] ${hdrMeta}`}>
                            <span className="flex items-center gap-1">
                                <Calendar className="w-3 h-3" />
                                {formattedDate}
                            </span>
                            <span>Shared by {meta.ownerName}</span>
                        </div>
                    )}
                    {/* Theme toggle */}
                    <button
                        onClick={() => setIsDark(d => !d)}
                        className={`p-2 rounded-xl border transition-all ${isDark
                            ? 'bg-white/5 border-white/10 text-slate-400 hover:text-white hover:bg-white/10'
                            : 'bg-white border-slate-200 text-slate-400 hover:text-slate-700 hover:border-slate-300'}`}
                        title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}>
                        {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
                    </button>
                    <a href={user ? '/dashboard' : '/sign-up'}
                        className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold transition-all whitespace-nowrap">
                        {user ? 'Open in Cortex-Drive' : 'Get Started →'}
                    </a>
                </div>
            </header>

            {/* Authenticated banner */}
            {user && status === 'ok' && (
                <div className="flex items-center justify-between px-6 py-2 bg-indigo-50 border-b border-indigo-100 shrink-0">
                    <p className="text-[11px] text-indigo-600">
                        You're signed in — click any node for full details.
                    </p>
                    <a href="/dashboard" className="text-[11px] text-indigo-600 hover:text-indigo-800 transition-colors font-bold">
                        Open Dashboard →
                    </a>
                </div>
            )}

            {/* Saved copy while the live graph starts (design 2026-12-01 §5) */}
            {status === 'ok' && meta?.paused && (
                <div role="status" className="flex items-center gap-2 px-6 py-2 bg-amber-50 border-b border-amber-200 text-[11px] text-amber-800 shrink-0">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    Showing a saved copy as of {meta.capturedAt ? new Date(meta.capturedAt).toLocaleString() : 'its last view'}; the live graph is slow or paused.
                    This page switches over by itself.
                </div>
            )}

            {/* Main */}
            <div className="flex-1 flex overflow-hidden relative">
                {status === 'loading' && (
                    <div className="flex-1 flex items-center justify-center">
                        <div className="flex flex-col items-center gap-3">
                            <Loader2 className="w-8 h-8 text-indigo-600 animate-spin" />
                            <p className={`text-sm ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>Loading knowledge graph…</p>
                        </div>
                    </div>
                )}

                {status === 'starting' && (
                    <div className="flex-1 flex items-center justify-center p-6">
                        <div className="flex flex-col items-center gap-3 max-w-sm text-center">
                            <Loader2 className="w-8 h-8 text-indigo-600 animate-spin" />
                            <h2 className={`text-lg font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>Starting up</h2>
                            <p className={`text-sm ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                                {noCopy
                                    ? "This link's offline copy has not been saved yet. It is ready as soon as the graph is running; this page will load by itself."
                                    : 'This shared graph is waking up. The owner has been told; this page will load by itself.'}
                            </p>
                        </div>
                    </div>
                )}

                {(status === 'unavailable' || status === 'busy' || status === 'tooLarge' || status === 'failed') && (
                    <div className="flex-1 flex items-center justify-center p-6">
                        <div className="flex flex-col items-center gap-3 max-w-sm text-center">
                            {(status === 'unavailable' || status === 'busy') && <Loader2 className="w-8 h-8 text-indigo-600 animate-spin" />}
                            <h2 className={`text-lg font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>
                                {status === 'tooLarge' ? 'Request too large' : status === 'failed' ? 'Something went wrong' : status === 'busy' ? 'Busy, retrying' : 'Temporarily unavailable'}
                            </h2>
                            <p className={`text-sm ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                                {status === 'tooLarge'
                                    ? 'This view is too large to show in full. Ask the sender for a smaller link.'
                                    : status === 'busy'
                                    ? 'Many people are opening this link right now. Retrying; this page will load by itself.'
                                    : status === 'failed'
                                    ? 'Something went wrong loading this shared graph. Try again later, or ask the sender to check the link.'
                                    : 'This shared graph cannot be reached right now. Retrying; this page will load by itself.'}
                            </p>
                        </div>
                    </div>
                )}

                {status === 'error' && (
                    <div className="flex-1 flex items-center justify-center p-6">
                        <div className="flex flex-col items-center gap-4 max-w-sm text-center">
                            <div className="w-12 h-12 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-center">
                                <Lock className="w-6 h-6 text-red-400" />
                            </div>
                            <div>
                                <h2 className={`text-lg font-bold mb-1 ${isDark ? 'text-white' : 'text-slate-900'}`}>Link unavailable</h2>
                                <p className={`text-sm ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                                    This link may have expired, been revoked, or is no longer valid.
                                </p>
                            </div>
                            <a href="/" className="text-xs text-indigo-500 hover:text-indigo-600 transition-colors">Go to Cortex-Drive</a>
                        </div>
                    </div>
                )}

                {status === 'ok' && (
                    <>
                        <div className={`flex-1 min-w-0 relative ${canvas}`}>
                            {/* Search (S2-100 D) and how to explore */}
                            <div className="absolute top-3 left-3 z-30 w-72 space-y-1.5">
                                <div className={`flex items-center gap-2 px-3 py-2 rounded-xl border shadow-sm ${isDark ? 'bg-[#0b0d14] border-white/10' : 'bg-white border-slate-200'}`}>
                                    <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                    <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search this graph"
                                        aria-label="Search this graph"
                                        className={`flex-1 bg-transparent text-xs outline-none ${isDark ? 'text-white placeholder:text-slate-500' : 'text-slate-800 placeholder:text-slate-400'}`} />
                                    {query && <button onClick={() => setQuery('')} aria-label="Clear search"><X className="w-3 h-3 text-slate-400" /></button>}
                                </div>
                                {matches.length > 0 && (
                                    <div className={`max-h-56 overflow-y-auto rounded-xl border shadow-sm ${isDark ? 'bg-[#0b0d14] border-white/10' : 'bg-white border-slate-200'}`}>
                                        {matches.slice(0, 20).map((n: any) => (
                                            <button key={n.id} onClick={() => pickMatch(n)}
                                                className={`w-full text-left px-3 py-1.5 text-[11px] flex gap-2 ${isDark ? 'hover:bg-white/5 text-slate-300' : 'hover:bg-indigo-50 text-slate-700'}`}>
                                                <span className="text-[9px] font-bold uppercase text-indigo-500 shrink-0">{n.type}</span>
                                                <span className="truncate">{n.name}</span>
                                            </button>
                                        ))}
                                    </div>
                                )}
                                {query.trim().length >= 2 && matches.length === 0 && (
                                    <p className={`text-[11px] px-1 ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>{fullRef.current ? 'No matches.' : 'No matches on screen.'}</p>
                                )}
                                {meta?.capabilities?.expand && !query && (
                                    <p className={`flex items-center gap-1 text-[11px] px-1 ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                                        <Info className="w-3 h-3" /> Click for details · double-click ⊕ to explore, ⊖ to collapse
                                    </p>
                                )}
                            </div>
                            {notice && (
                                <div role="status" className={`absolute bottom-4 left-1/2 -translate-x-1/2 z-30 px-4 py-2 rounded-xl text-xs shadow-md ${isDark ? 'bg-white/10 text-slate-200' : 'bg-slate-900 text-white'}`}>
                                    {notice}
                                </div>
                            )}
                            {undoStack.length > 0 && (
                                <button onClick={handleUndo} title="Return to the view before the last expand or collapse"
                                    className={`absolute top-3 right-14 z-30 flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs shadow-sm ${isDark ? 'bg-[#0b0d14] border-white/10 text-slate-300' : 'bg-white border-slate-200 text-slate-600 hover:text-indigo-600'}`}>
                                    <Undo2 className="w-3.5 h-3.5" /> Undo ({undoStack.length})
                                </button>
                            )}
                            <EnterpriseGraph
                                data={renderData}
                                onNodeClick={handleNodeClick}
                                onNodeDoubleClick={handleNodeDoubleClick}
                                focusedNodeIds={focusedIds}
                                expandedNodeKeys={expandedKeys.current}
                                expandingNodeKey={expandingKey}
                                viewMode="brain"
                            />
                        </div>

                        {selectedNode && (
                            <div className="absolute inset-y-0 right-0 z-40 pointer-events-auto">
                                {user ? (
                                    <BentoDetailPanel
                                        node={selectedNode}
                                        allNodes={graphData.nodes}
                                        allLinks={graphData.links}
                                        onClose={() => setSelectedNode(null)}
                                        isBentoHydrating={isBentoHydrating}
                                        allowShare={false}
                                    />
                                ) : (
                                    <SnapshotPanel
                                        node={selectedNode}
                                        allNodes={graphData.nodes}
                                        allLinks={graphData.links}
                                        onClose={() => setSelectedNode(null)}
                                        onSelectNode={n => handleNodeClick(n)}
                                        isDark={isDark}
                                        canReveal={id => !!fullRef.current && fullRef.current.nodes.some((n: any) => (n.node_id || n.id) === id)}
                                        onRevealMember={revealAndOpen}
                                    />
                                )}
                            </div>
                        )}
                    </>
                )}
            </div>

            {/* Footer — anonymous only */}
            {!user && status === 'ok' && (
                <div className={`shrink-0 border-t px-6 py-3 flex items-center justify-between gap-4 ${footer}`}>
                    <p className={`text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                        Read-only view{meta?.capabilities?.expand ? ' · double-click a node to explore' : ''} · Sign in to ask questions and build your own knowledge graph.
                    </p>
                    <div className="flex items-center gap-2 shrink-0">
                        <a href="/sign-in"
                            className={`px-3 py-1.5 rounded-lg text-xs border transition-all ${isDark
                                ? 'text-slate-400 hover:text-white border-white/10 hover:border-white/20'
                                : 'text-slate-500 hover:text-slate-800 border-slate-200 hover:border-slate-300'}`}>
                            Sign in
                        </a>
                        <a href="/sign-up"
                            className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold transition-all">
                            Create account →
                        </a>
                    </div>
                </div>
            )}
        </div>
    );
}
