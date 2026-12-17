"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Link from "next/link";
import { useUser, useAuth } from "@clerk/nextjs";
import AccountMenu from "@/components/AccountMenu";
import { STORAGE_KEYS, ownedDashboardState, sessionOwnerKey, shouldPersistDashboard } from "@/lib/session-state";
import { 
    BrainCircuit, 
    Send, 
    History, 
    Plus, 
    Database, 
    Network, 
    Wifi, 
    WifiOff, 
    Maximize2, 
    Settings,
    MoreHorizontal,
    ChevronRight,
    ChevronLeft,
    Search,
    Cpu,
    Target,
    Activity,
    Trash2,
    SendHorizontal,
    GripVertical,
    Square,
    X,
    RefreshCw,
    Share2,
    Globe,
    Undo2,
    DollarSign
} from 'lucide-react';
import A2UIRenderer from "@/components/a2ui/A2UIRenderer";
import dynamic from "next/dynamic";
import { useMCP } from "@/hooks/use-mcp";
import { GATEWAY_URL } from "@/lib/gateway";
import type { BridgeOptions, BridgeProgressItem } from "@/utils/bridgeTypes";
import { clarifyChoiceFor, readClarify } from "@/utils/clarify";
import { inferredLinkCount, readSuggestions, withoutSuggestionList } from "@/utils/suggestions";
import { readTransferParams, transferOpenedNote } from "@/utils/transfers";
import { DASHBOARD_PATH, SHARING_PATH, sharedWithMeHref, graphPathFor, questionForAsk, readAskParams, readShareParam, viewNote, type DeepLink, type SharedItem } from "@/utils/receivedShares";
import ReceivedBadge from "@/components/ReceivedBadge";
import { useReceivedSummary } from "@/hooks/use-received-summary";
import type { Clarify, ClarifyChoice, ClarifyOption } from "@/utils/clarify";
import { bridgeDomainName, bridgeProgressText, combineBridgeSummaries } from "@/utils/bridgeTypes";
import { useCapabilities } from "@/hooks/use-capabilities";

// 1. Dynamic Imports for heavy/client-only UI components to prevent Hydration errors
const EnterpriseGraph = dynamic(() => import("@/components/EnterpriseGraph"), { ssr: false });
const BentoDetailPanel = dynamic(() => import("@/components/BentoDetailPanel"), { ssr: false });
const GraphShareModal = dynamic(() => import("@/components/GraphShareModal"), { ssr: false });
const ConversationHistoryModal = dynamic(() => import("@/components/ConversationHistoryModal"), { ssr: false });
const AddSourceModal = dynamic(() => import("@/components/AddSourceModal"), { ssr: false });
const StarterQuestions = dynamic(() => import("@/components/StarterQuestions"), { ssr: false });
const TransfersWaitingNotice = dynamic(() => import("@/components/TransfersWaitingNotice"), { ssr: false });

// System Health panel polling — see documents/architecture/neo4j-status-indicator-design-2026-08-27.md
const SYSTEM_STATUS_POLL_INTERVAL_MS = 30000;
import { getThemeForType } from "@/utils/GraphTheme";
import {
    CAREER_BACKBONE,
    PODCAST_BACKBONE,
    GRAPH_VISUAL_EXCLUDE,
    GROUPER_LABELS,
    PROFESSIONAL_EXPERIENCE_CATEGORY,
    buildCompanyGroupers,
    deduplicateNodes,
    isBentoEligible,
    inferBackbone,
    domainToBackbone,
    applyAffordanceFlags,
    finalizeGraphForRender,
    mergeFragmentNodes,
    snapshotGraph,
    pushBounded,
    GRAPH_UNDO_STACK_LIMIT,
    type GraphUndoSnapshot,
    visibleNodeIds,
    panelCacheKey,
    panelDetailFields,
    collapsePlan, applyCollapse,
} from "@/utils/graphConstants";

// Bridge target domains (bridge-discovery-and-bento-panel-design-2026-11-03.md §1). The domain list
// comes from the server (list_bridge_domains); this is only the request value used until it loads,
// matching domain_registry.BRIDGE_AUTO_DOMAINS.
const BRIDGE_AUTO_DEFAULT = 'auto';

// Graph toolbar layout: offset from the top of the canvas, single-row height before the first
// measurement, and the gap left above the legend.
const GRAPH_TOOLBAR_TOP_PX = 24;
const GRAPH_TOOLBAR_DEFAULT_HEIGHT = 48;
const GRAPH_LEGEND_GAP_PX = 8;

type LastBridge = {
    nodeId: string;
    node: any;
    domains: string[];
    limit: number;
    maxLimit: number;
    step: number;
    hasMore: boolean;
};

// What an undo restores besides the node/link set: the expansion bookkeeping (so collapse still
// works on the restored view), the last bridge run (for "Show more") and expansion depth.
type UndoExtra = {
    expanded: Set<string>;
    contributions: Map<string, Set<string>>;
    depth: Map<string, number>;
    lastBridge: LastBridge | null;
};

export default function DashboardPage() {
    const { user } = useUser();
    const { getToken, userId, orgId, isLoaded: authLoaded } = useAuth();
    const sessionOwner = sessionOwnerKey(userId, orgId);   // user + organization (A5-L4)
    const stateOwnerRef = useRef<string | null>(null);     // owner key the in-memory dashboard state was loaded for
    // Controls this user may use (S2-69); all false until the gateway answers.
    const caps = useCapabilities();
    const received = useReceivedSummary();   // "N new" on the Sharing & Access link (design 2026-12-11 Rev 3); no sidebar list
    const { isConnected, query, callTool, abortQuery, streamBridges } = useMCP();
    const [messages, setMessages] = useState<any[]>([]);
    const [graphData, setGraphData] = useState<{ nodes: any[], links: any[] }>({ nodes: [], links: [] });
    // Bridge domain chips (loaded once per connection) and the last bridge run, for "Show more".
    const [bridgeOptions, setBridgeOptions] = useState<BridgeOptions | null>(null);
    // Per-domain bridge progress while a bridge run is in flight (design 2026-11-09 §4.3); null otherwise.
    const [bridgeProgress, setBridgeProgress] = useState<BridgeProgressItem[] | null>(null);
    const [lastBridge, setLastBridge] = useState<LastBridge | null>(null);
    // Graph-view undo (bridge-discovery-and-bento-panel-design-2026-11-03.md §2): browser memory only.
    const [undoStack, setUndoStack] = useState<GraphUndoSnapshot<UndoExtra>[]>([]);
    const [input, setInput] = useState("");
    const [isProcessing, setIsProcessing] = useState(false);
    // Which specific node a live server-backed expand is in flight for (get_cluster_context via
    // MCP) — separate from isProcessing, which is shared with the chat panel's own loading state
    // and gives no indication of WHICH node on the canvas is doing something. Only set for the
    // branches of handleNodeDoubleClick that actually make a network call — the pure client-side
    // grouper-bloom and cache-hit branches resolve synchronously and never touch this.
    const [expandingNodeKey, setExpandingNodeKey] = useState<string | null>(null);
    const [forceRefreshNext, setForceRefreshNext] = useState(false);
    
    // Layout State
    const [chatWidth, setChatWidth] = useState(40); // percentage
    const [isGraphVisible, setIsGraphVisible] = useState(true);
    const [isChatVisible, setIsChatVisible] = useState(true);
    const [viewMode, setViewMode] = useState<'brain' | 'spine'>('brain');
    const [selectedNode, setSelectedNode] = useState<any | null>(null);
    const [focusYear, setFocusYear] = useState<string | null>(null);
    const [autoClear, setAutoClear] = useState(true); // TDD: Focus Mode (Clear Map between queries)
    const [hasMounted, setHasMounted] = useState(false);
    const [nodeExpansionDepth, setNodeExpansionDepth] = useState<Map<string, number>>(new Map());
    const [domainSignal, setDomainSignal] = useState<string>('career');
    const [graphShareModalOpen, setGraphShareModalOpen] = useState(false);
    const [focusedNodeIds, setFocusedNodeIds] = useState<Set<string> | null>(null);
    const expansionCache = useRef<Map<string, any>>(new Map());
    const expandedNodes = useRef<Set<string>>(new Set());
    // Node keys whose server expansion is in progress (double-click guard, 2026-10-28).
    const expansionInFlight = useRef<Set<string>>(new Set());
    const expansionContributions = useRef<Map<string, Set<string>>>(new Map());
    const isResizing = useRef(false);
    // Graph toolbar wraps onto more rows when narrow (2026-11-03); the legend sits below it.
    const graphToolbarRef = useRef<HTMLDivElement | null>(null);
    const [graphToolbarHeight, setGraphToolbarHeight] = useState(GRAPH_TOOLBAR_DEFAULT_HEIGHT);
    // Latest graph for undo snapshots taken outside a setGraphData updater.
    const graphDataRef = useRef(graphData);
    graphDataRef.current = graphData;

    const computeFocusedIds = (): Set<string> | null => {
        if (expandedNodes.current.size === 0) return null;
        const ids = new Set<string>();
        expandedNodes.current.forEach(key => ids.add(key));
        expansionContributions.current.forEach(contributed => {
            contributed.forEach(id => ids.add(id));
        });
        return ids;
    };

    // Called just before a bridge, expand or collapse changes the graph. Built eagerly (not inside a
    // setGraphData updater) so it captures the view the user is looking at now.
    const pushUndo = () => {
        const current = graphDataRef.current;
        if (!current.nodes.length) return;
        const snapshot: GraphUndoSnapshot<UndoExtra> = {
            graph: snapshotGraph(current),
            extra: {
                expanded: new Set(expandedNodes.current),
                contributions: new Map([...expansionContributions.current].map(([k, v]) => [k, new Set(v)])),
                depth: new Map(nodeExpansionDepth),
                lastBridge,
            },
        };
        setUndoStack(prev => pushBounded(prev, snapshot, GRAPH_UNDO_STACK_LIMIT));
    };

    const handleUndo = () => {
        const snapshot = undoStack[undoStack.length - 1];
        if (!snapshot) return;
        setUndoStack(prev => prev.slice(0, -1));
        expandedNodes.current = new Set(snapshot.extra.expanded);
        expansionContributions.current = new Map(snapshot.extra.contributions);
        setNodeExpansionDepth(new Map(snapshot.extra.depth));
        setLastBridge(snapshot.extra.lastBridge);
        setFocusedNodeIds(computeFocusedIds());
        setGraphData(snapshot.graph);
        if (selectedNode && !snapshot.graph.nodes.some((n: any) => n.id === selectedNode.id)) setSelectedNode(null);
    };
    const singleClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const bentoAbortController = useRef<AbortController | null>(null);
    const bentoCache = useRef<Map<string, any>>(new Map());
    const [isBentoHydrating, setIsBentoHydrating] = useState(false);
    const [legendOpen, setLegendOpen] = useState(false);
    // S2-102 §3.5: the first answer in this page session that adds gold dashed links explains them once.
    const inferredNoteShown = useRef(false);
    // S2-102 §3.3: "Try asking" brings the starter questions back after the conversation has started.
    const [showStarters, setShowStarters] = useState(false);
    const [accessScope, setAccessScope] = useState<string | null>(null);
    const [isActivating, setIsActivating] = useState(true);
    const [conversationId, setConversationId] = useState<string>('');
    const [historyModalOpen, setHistoryModalOpen] = useState(false);
    const [addSourceModalOpen, setAddSourceModalOpen] = useState(false);
    const [systemStatus, setSystemStatus] = useState<{ mcp: string, neo4j: string }>({ mcp: 'unknown', neo4j: 'unknown' });

    // Restore dashboard state from sessionStorage on mount (survives settings navigation).
    // Only the user who saved it gets it back (S2-92): anything else is deleted, not restored.
    useEffect(() => {
        if (!authLoaded || hasMounted) return;
        try {
            const raw = sessionStorage.getItem(STORAGE_KEYS.dashboard);
            const s = ownedDashboardState(raw ? JSON.parse(raw) : null, sessionOwner);
            if (raw && !s) sessionStorage.removeItem(STORAGE_KEYS.dashboard);
            if (s) {
                if (s.messages?.length)              setMessages(s.messages);
                if (s.graphData?.nodes?.length)      setGraphData(s.graphData);
                if (s.domainSignal)                  setDomainSignal(s.domainSignal);
                if (typeof s.autoClear === 'boolean') setAutoClear(s.autoClear);
                if (s.viewMode)                      setViewMode(s.viewMode as 'brain' | 'spine');
                if (typeof s.chatWidth === 'number') setChatWidth(s.chatWidth);
                if (s.conversationId)                setConversationId(s.conversationId);
            }
        } catch { /* non-fatal */ }
        // Every chat turn needs a conversationId to persist against server-side history
        // (see cortex-gateway/index.js persistConversationTurn) — generate one now if
        // nothing was restored, rather than waiting for the first message.
        setConversationId(prev => prev || crypto.randomUUID());
        stateOwnerRef.current = sessionOwner;   // the in-memory state now belongs to this user + organization
        setHasMounted(true);
    }, [authLoaded, sessionOwner, hasMounted]);

    // Poll real per-service reachability for the System Health panel. Distinct from
    // useMCP()'s isConnected, which only reflects the gateway SSE connection — this
    // reports actual MCP-server and Neo4j connectivity independently.
    useEffect(() => {
        if (!hasMounted) return;
        const gatewayUrl = GATEWAY_URL;
        let cancelled = false;

        const pollSystemStatus = async () => {
            try {
                const res = await fetch(`${gatewayUrl}/api/system-status`);
                if (!res.ok) throw new Error(`status ${res.status}`);
                const data = await res.json();
                if (!cancelled) setSystemStatus({ mcp: data.mcp, neo4j: data.neo4j });
            } catch {
                if (!cancelled) setSystemStatus({ mcp: 'down', neo4j: 'unknown' });
            }
        };

        pollSystemStatus();
        const intervalId = setInterval(pollSystemStatus, SYSTEM_STATUS_POLL_INTERVAL_MS);
        return () => { cancelled = true; clearInterval(intervalId); };
    }, [hasMounted]);

    // Persist key dashboard state to sessionStorage whenever it changes.
    useEffect(() => {
        if (!hasMounted || !userId) return;
        // A5-L4: when the organization changes, this render still holds the OLD organization's messages while
        // SessionGuard clears storage and reloads. Writing them now would store them under the NEW owner key and the
        // reload would restore them. Persist only state that belongs to the current owner.
        // Only a change from one non-null owner to another blocks persisting; a first owner (ref still null) is adopted.
        if (stateOwnerRef.current === null && sessionOwner) stateOwnerRef.current = sessionOwner;
        if (!shouldPersistDashboard(stateOwnerRef.current, sessionOwner)) return;
        if (!messages.length && !graphData.nodes.length) return;
        try {
            const safeLinks = graphData.links.map(l => ({
                ...l,
                source: typeof l.source === 'object' && l.source !== null ? (l.source as any).id ?? l.source : l.source,
                target: typeof l.target === 'object' && l.target !== null ? (l.target as any).id ?? l.target : l.target,
            }));
            sessionStorage.setItem(STORAGE_KEYS.dashboard, JSON.stringify({
                ownerUserId: sessionOwner,
                messages,
                graphData: { nodes: graphData.nodes, links: safeLinks },
                domainSignal,
                autoClear,
                viewMode,
                chatWidth,
                conversationId,
            }));
        } catch { /* non-fatal — quota exceeded or circular ref */ }
    }, [messages, graphData, domainSignal, autoClear, viewMode, chatWidth, conversationId, hasMounted, sessionOwner]);

    // Pull model safety net: activate any pending grants for this user on first load per session.
    // Admins additionally run a full sweep — provisioning grants for any user who signed up
    // but whose webhook delivery was missed (cold start, transient failure, etc.).
    useEffect(() => {
        if (!user || typeof sessionStorage === 'undefined') return;
        if (sessionStorage.getItem(STORAGE_KEYS.pendingActivated)) {
            setIsActivating(false); // already ran this session — unblock immediately
            return;
        }
        const gw = GATEWAY_URL;
        getToken().then(async token => {
            if (!token) { setIsActivating(false); return; }
            const headers = { Authorization: `Bearer ${token}` };
            // 1. Always activate grants for this user — await so send is blocked until done
            await fetch(`${gw}/api/auth/activate-pending`, { method: 'POST', headers }).catch(() => {});
            // 2. If admin: sweep all pending grants across all users (fire-and-forget)
            const isAdmin = (user as any).organizationMemberships?.some(
                (m: any) => m.role === 'org:admin' || m.role === 'admin'
            );
            if (isAdmin) {
                fetch(`${gw}/api/auth/activate-pending/sweep`, { method: 'POST', headers })
                    .then(r => r.json())
                    .then(d => { if (d.activated > 0) console.log(`[admin-sweep] Activated ${d.activated} pending grant(s)`); })
                    .catch(() => {});
            }
            sessionStorage.setItem(STORAGE_KEYS.pendingActivated, '1');
            setIsActivating(false); // unblock send button — Permify writes are complete
        }).catch(() => setIsActivating(false)); // unblock on auth failure too
    }, [user, getToken]);

    // Helper to parse tool data into graph format
    const parseDataToGraph = (rawData: any, existingData?: any, backboneOnly: boolean = false, backboneSet?: Set<string>) => {
        try {
            if (!rawData) return existingData || { nodes: [], links: [] };
            const parsedRaw = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;

            // Start with existing data for additive hydration
            const nodes = existingData ? [...existingData.nodes] : [];
            const links = existingData ? [...existingData.links] : [];
            // Nodes already on screen are never regrouped by this merge (finalizeGraphForRender keepIds).
            const alreadyOnScreen = new Set<string>(nodes.map((n: any) => n.id));

            // Identity key for recognizing "is this the same entity" across separate fetches
            // (e.g. a node re-queried after a historical conversation snapshot was reloaded).
            // Prefers node_id (the stable UUID) over id (elementId) — elementId is a
            // Neo4j-internal identifier not guaranteed durable across a database restore or
            // node recycling, so matching on it alone can misidentify the same entity as new
            // and render a duplicate node. Only for node-identity dedup — links still key off
            // elementId (source/target), which is correct and left unchanged.
            const nodeKey = (n: any) => n.node_id || n.id;

            // Helper to decide if a node should even be added in backbone-only mode
            const allowedSet = backboneSet || new Set([...CAREER_BACKBONE, ...PODCAST_BACKBONE]);
            // Dynamic bridge-endpoint admission (2026-08-29) — any node that's actually an
            // endpoint of a virtual_link is backbone-admitted regardless of type, on top of the
            // static allowedSet. This is what lets a bridge-connected node of a type nobody
            // pre-declared (e.g. Cortex-Drive, a Project) survive the filter, without requiring a
            // BRIDGE_BACKBONE_EXTRA edit every time a new domain's node type shows up in a bridge
            // result — participating in the bridge is sufficient admission on its own. See
            // graphConstants.ts's BRIDGE_BACKBONE_EXTRA doc comment for the full reasoning.
            const virtualBridgeNodeIds = new Set<string>();
            if (Array.isArray(parsedRaw.virtual_links)) {
                parsedRaw.virtual_links.forEach((l: any) => {
                    if (l.source) virtualBridgeNodeIds.add(l.source);
                    if (l.target) virtualBridgeNodeIds.add(l.target);
                });
            }
            const isAllowed = (nodeType: string, nodeId?: string) => {
                if (!backboneOnly) return true;
                return allowedSet.has(nodeType) || (nodeId ? virtualBridgeNodeIds.has(nodeId) : false);
            };

            // applyAffordanceFlags is imported from graphConstants (hoisted 2026-09-15 — pure
            // function of (nodeList, linkList), no dependency on this closure's state).

            // Direct Graph Fragment Handling (e.g. from get_cluster_context / expand_node_topology)
            if (parsedRaw.nodes && Array.isArray(parsedRaw.nodes)) {
                const incoming = parsedRaw.nodes.filter((n: any) =>
                    n.id && !GRAPH_VISUAL_EXCLUDE.has(n.type) && isAllowed(n.type, n.id));
                // A node already on screen keeps its id (2026-10-28): expansion/collapse state is keyed
                // on it. Fetched links are remapped onto the on-screen ids.
                const idRemap = mergeFragmentNodes(nodes, incoming);
                const onScreenId = (id: string) => idRemap.get(id) || id;
                const allowedIds = new Set<string>(incoming.map((n: any) => onScreenId(n.id)));

                const addLinkToArray = (l: any) => {
                    const exists = links.some(link =>
                        (link.source === l.source && link.target === l.target) ||
                        (link.source === l.target && link.target === l.source)
                    );
                    if (!exists) links.push({
                        ...l,
                        isVirtual: l.isVirtual || l.type === 'VIRTUAL_BRIDGE',
                        label: l.type === 'VIRTUAL_BRIDGE' ? { show: true, formatter: l.discovery_reason } : undefined
                    });
                };

                if (parsedRaw.links && Array.isArray(parsedRaw.links)) {
                    parsedRaw.links.forEach((raw: any) => {
                        const l = { ...raw, source: onScreenId(raw.source), target: onScreenId(raw.target) };
                        if (backboneOnly && (!allowedIds.has(l.source) || !allowedIds.has(l.target))) return;
                        addLinkToArray(l);
                    });
                }
                if (parsedRaw.virtual_links && Array.isArray(parsedRaw.virtual_links)) {
                    parsedRaw.virtual_links.forEach((raw: any) => {
                        const l = { ...raw, source: onScreenId(raw.source), target: onScreenId(raw.target) };
                        // Same backbone-membership guard as regular links above (2026-08-29) —
                        // without it, a virtual link whose endpoint didn't survive the type
                        // filter (e.g. a bridge target that's a Topic, not in any backbone set)
                        // renders as a dangling edge to a node that doesn't exist. Previously
                        // unguarded because every connect_knowledge_on_demand (Q3) bridge target
                        // happened to already be a backbone-eligible career type — not a safe
                        // assumption for the newer entity-bridge VIRTUAL_BRIDGE links, which can
                        // point at any node type that shares the bridge entity's name.
                        if (backboneOnly && (!allowedIds.has(l.source) || !allowedIds.has(l.target))) return;
                        addLinkToArray({ ...l, isVirtual: true });
                    });
                }

                // Identity anchor detection (mirrors legacy path — needed when gateway returns { nodes, links })
                if (backboneOnly) {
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
                // Grouper/affordance finalization unified into finalizeGraphForRender (2026-09-15)
                // — see graphConstants.ts for the three-case behavior this replaces (previously
                // duplicated, with a real behavioral inconsistency, across four call sites in
                // this function).
                return finalizeGraphForRender(nodes, links, backboneOnly, backboneSet, alreadyOnScreen);
            }

            const rawResults = Array.isArray(parsedRaw) ? parsedRaw : [parsedRaw];

            const addNode = (node: any) => {
                if (!node.id || GRAPH_VISUAL_EXCLUDE.has(node.type)) return null;
                if (!isAllowed(node.type, node.id)) return null; // Backbone-only filter

                const existingIndex = nodes.findIndex(n => nodeKey(n) === nodeKey(node));
                if (existingIndex === -1) {
                    nodes.push(node);
                    return true;
                } else {
                    // Update existing node with potentially newer/more complete data
                    nodes[existingIndex] = { ...nodes[existingIndex], ...node };
                    return false;
                }
            };

            const addLink = (link: any) => {
                if (!link.source || !link.target) return;
                
                const existing = links.find(l => 
                    (l.source === link.source && l.target === link.target) ||
                    (l.source === link.target && l.target === link.source)
                );
                if (!existing) {
                    links.push(link);
                }
            };

            // Enhanced Normalizer Helper
            const extractValue = (obj: any, keys: string[]) => {
                for (const key of keys) {
                    if (obj[key] !== undefined) return obj[key];
                    // Handle Cypher keys like 'e.name' or 'n.name'
                    const bracketKey = key.includes('.') ? key : null;
                    if (bracketKey && obj[bracketKey] !== undefined) return obj[bracketKey];
                    // Case insensitive check
                    const k = Object.keys(obj).find(k => k.toLowerCase() === key.toLowerCase());
                    if (k) return obj[k];
                }
                return null;
            };

            const processItem = (item: any, idx: number) => {
                // 1. Identify "Seed" node (The Primary Subject)
                const nameKeys = ['episode_name', 'name', 'SeedEpisode', 'EpisodeTitle', 'e.name', 'n.name', 'title', 'target_name'];
                const idKeys = ['episode_number', 'SeedEpisodeNumber', 'EpisodeNumber', 'id', 'e.episode_number', 'target_id'];
                const dateKeys = ['date', 'air_date', 'startDate', 'published_at', 'year'];
                
                const seedDetails = item.Details || item;
                const name = extractValue(seedDetails, nameKeys);
                if (!name) return;

                const id = seedDetails.node_id || seedDetails.id || name;
                
                // Identify normalized time marker
                const timeValue = extractValue(seedDetails, dateKeys);
                const year = timeValue ? (String(timeValue).match(/\d{4}/)?.[0] || null) : null;
                const date = timeValue || null;

                // Smart Type Inference: Only use 'Episode' if keywords match, otherwise default to 'Node' 
                // for professional entities to prevent visual misidentification.
                const type = (name.toLowerCase().includes('mcp') || name.toLowerCase().includes('baml')) ? 'Episode' : (seedDetails.type || 'Node');
                const description = seedDetails.ChunkContent || seedDetails.description || '';
                addNode({ id, name, type, val: 10, year, date, description, text: description, ...seedDetails });

                // 2. Handle GDS/Hybrid Search "Similar" nodes
                const simName = extractValue(item, ['SimilarEpisode', 'target_name', 'related_name']);
                if (simName) {
                    const simNum = extractValue(item, ['SimilarEpisodeNumber', 'target_id']) || `sim-${idx}`;
                    const simId = `node-${simNum}`;
                    addNode({ id: simId, name: simName, type: item.type || 'Episode', val: 8, year, date });
                    addLink({ source: id, target: simId, type: 'SIMILAR' });
                }

                // 3. Metadata Enrichment (Topics/People) — suppressed in backbone-only mode to prevent Q1 over-expansion
                if (!backboneOnly) {
                const metadata = [
                    { key: ['topics', 'Topics', 'topic'], type: 'Topic', linkType: 'HAS_TOPIC' },
                    { key: ['person_name', 'Person', 'people'], type: 'Person', linkType: 'HAS_PARTICIPANT' }
                ];

                metadata.forEach(m => {
                    const vals = extractValue(item, m.key);
                    if (vals) {
                        const valsArray = Array.isArray(vals) ? (Array.isArray(vals[0]) ? vals[0] : vals) : [vals];
                        valsArray.forEach((v: any) => {
                            const vName = typeof v === 'string' ? v : (v.name || v.text);
                            if (!vName) return;
                            const vId = vName; // Standardize on name
                            addNode({ id: vId, name: vName, type: m.type, val: 5, year, date });
                            addLink({ source: id, target: vId, type: m.linkType });
                        });
                    }
                });
                }

                // 4. Universal Schema-Agnostic Relationships Array (For Resumes, Projects, etc)
                const relationships = extractValue(item, ['relationships', 'Relationships', 'edges']);
                if (relationships && Array.isArray(relationships)) {
                    relationships.forEach((rel, rIdx) => {
                        const targetName = extractValue(rel, ['target_name', 'name', 'target']);
                        if (!targetName) return;
                        
                        const targetType = extractValue(rel, ['target_type', 'type', 'label']) || 'Node';
                        if (targetType === 'PreparatoryNote') return;
                        
                        const type = (targetName.toLowerCase().includes('mcp') || targetName.toLowerCase().includes('baml')) ? 'Episode' : (targetType || 'Node');
                        const relType = extractValue(rel, ['rel_type', 'relationship', 'type']) || 'RELATED_TO';
                        const targetId = rel.target_id || rel.id || targetName;
                        
                        // Pass temporal metadata to relationship targets
                        const relTimeValue = extractValue(rel, ['date', 'year', 'startDate']);
                        const relYear = relTimeValue ? (String(relTimeValue).match(/\d{4}/)?.[0] || year) : year;
                        const relDate = relTimeValue || date;

                        addNode({ id: targetId, name: targetName, type: targetType, val: 5, year: relYear, date: relDate, ...rel });
                        addLink({ source: id, target: targetId, type: relType, ...rel });
                    });
                }
            };

            // Process each individual tool result found in the aggregated raw results
            rawResults.forEach(rawStr => {
                try {
                    const data = typeof rawStr === 'string' ? JSON.parse(rawStr) : rawStr;
                    
                    // 1. Check for Topology Payload (nodes/links)
                    if (data && data.nodes && Array.isArray(data.nodes)) {
                        data.nodes.forEach((n: any) => addNode(n));
                        if (data.links && Array.isArray(data.links)) {
                            data.links.forEach((l: any) => addLink({
                                ...l,
                                isVirtual: l.type === 'VIRTUAL_BRIDGE' || data.isVirtual
                            }));
                        }
                    }
                    if (data && data.virtual_links && Array.isArray(data.virtual_links)) {
                        data.virtual_links.forEach((vl: any) => addLink({
                            ...vl,
                            isVirtual: true,
                            type: 'VIRTUAL_BRIDGE'
                        }));
                    }
                    // 2. Handle Legacy Node Envelopes
                    else if (Array.isArray(data)) {
                        data.forEach((item, idx) => processItem(item, idx));
                    } else if (typeof data === 'object' && data !== null) {
                        processItem(data, 0);
                    }
                } catch (e) {
                    console.warn("Skipping non-JSON result in aggregator", rawStr);
                }
            });

            // Final Integrity Pass: Remove links pointing to non-existent nodes
            const finalLinks = links.filter(l =>
                nodes.some(n => n.id === l.source) &&
                nodes.some(n => n.id === l.target)
            );

            // Fix #5: Identity Anchor Detection — the Person node with highest degree is the career map root.
            // EnterpriseGraph pins it to center (x:0, y:0) in brain mode.
            if (backboneOnly) {
                const degreeCounts = new Map<string, number>();
                finalLinks.forEach(l => {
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

            // Grouper/affordance finalization unified into finalizeGraphForRender (2026-09-15) —
            // same function as the Direct Graph Fragment branch above. Also fixes a second
            // inconsistency found while unifying: this branch's Category-child filter was
            // missing the `|| n.highlighted` exception the other branch had, which the
            // "targeted career query answer" feature (gateway sets highlighted:true on the
            // answer node) depends on to survive the filter.
            return finalizeGraphForRender(nodes, finalLinks, backboneOnly, backboneSet, alreadyOnScreen);
        } catch (e) {
            console.error("Failed to parse graph data", e);
            return existingData || { nodes: [], links: [] };
        }
    };

    // Core ask-and-render pipeline — appends the user message, runs the query, and renders the
    // answer + graph. Shared by handleSend (regular chat input) and openHistoricalConversation's
    // force-refresh path (re-asking a stored question live) so there is exactly one place that
    // knows how to turn a question into a rendered result.
    const executeQuery = async (
        userMsg: string,
        historyMessages: { role: string; content: any }[],
        forceRefresh: boolean,
        convId: string,
        clarifyChoice?: ClarifyChoice,
        shownAs?: string,
    ) => {
        // shownAs: a clarify option is shown as the user's reply; the original question is what is sent.
        setMessages(prev => [...prev, { role: "user", content: shownAs || userMsg }]);
        setIsProcessing(true);

        try {
            // Filter out system messages or complex components for history
            const history = historyMessages
                .filter(m => typeof m.content === 'string')
                .map(m => ({ role: m.role, content: m.content }));

            // Focus Mode: clear graph immediately on submit so the user sees a blank canvas
            // while the query is in-flight, regardless of whether raw_data comes back.
            // Without this, a null-raw_data response (LLM answered without tool calls) leaves
            // the previous query's graph frozen on screen even though the toggle is ON.
            if (autoClear) setGraphData({ nodes: [], links: [] });
            setLastBridge(null);
            setUndoStack([]);

            // Cross-domain answers stream per-domain progress (design §4.2), and bridge questions per source item (`label`),
            // shown in the same status line as bridges.
            const result = await query(userMsg, history, forceRefresh, convId, clarifyChoice, (e) =>
                setBridgeProgress(prev => {
                    const list = prev ? [...prev] : [];
                    const item = { id: e.domain, name: e.label || bridgeDomainName(e.domain === 'career' ? 'professional' : e.domain, bridgeOptions),
                                   status: (e.status === 'timeout' ? 'error' : e.status) as BridgeProgressItem['status'], count: e.count };
                    const at = list.findIndex(p => p.id === e.domain);
                    if (at >= 0) list[at] = item; else list.push(item);
                    return list;
                }));
            setBridgeProgress(null);

            if (result.access_scope) setAccessScope(result.access_scope);

            // 1. Add assistant text answer (a clarifying question keeps its options and the question it is about)
            const clarify = readClarify(result.clarify);
            // Greeting / overview answers (S2-102): their "You could ask" list is shown as buttons instead of text.
            const suggestions = readSuggestions(result.suggestions);
            setMessages(prev => [...prev, {
                role: "assistant",
                content: suggestions.length ? withoutSuggestionList(result.answer, suggestions) : result.answer,
                ...(clarify ? { clarify, clarifyFor: userMsg } : {}),
                ...(suggestions.length ? { suggestions } : {}),
            }]);

            if (result.raw_data) {
                // contextGraph: empty when Focus Mode is on (already cleared above), or existing
                // graphData for accumulate mode (autoClear=false). graphData is the pre-clear
                // snapshot since React state updates are async.
                const contextGraph = autoClear ? { nodes: [], links: [] } : graphData;
                // Backbone selection: explicit domain_signal from gateway, inferBackbone only as fallback
                if (result.domain_signal) setDomainSignal(result.domain_signal);
                const { backbone, backboneOnly } = domainToBackbone(result.domain_signal, result.raw_data);
                const newGraph = parseDataToGraph(result.raw_data, contextGraph, backboneOnly, backbone);
                // New query clears expansion state — cached topology no longer matches new graph
                expansionCache.current = new Map();
                expandedNodes.current = new Set();
                expansionContributions.current = new Map();
                setFocusedNodeIds(null);
                setGraphData(newGraph);
                if (!inferredNoteShown.current && inferredLinkCount(newGraph.links) > 0) {
                    inferredNoteShown.current = true;
                    setLegendOpen(true);
                    setMessages(prev => prev.map((m, idx) => idx === prev.length - 1 && m.role === 'assistant'
                        ? { ...m, note: 'Gold dashed links are inferred for this session only: the same thing was found in two sources. Nothing is saved to the graph.' } : m));
                }

                // 3. Auto-Shift Timeline: Scan for the most relevant year in the results
                try {
                    const data = JSON.parse(result.raw_data);
                    const items = Array.isArray(data) ? data : [data];

                    const dateKeys = ['date', 'air_date', 'startDate', 'published_at', 'year'];
                    let detectedYear = null;

                    for (const item of items) {
                        for (const key of dateKeys) {
                            const val = item[key] || item.Details?.[key] || item.properties?.[key];
                            const match = val ? String(val).match(/\d{4}/) : null;
                            if (match) {
                                detectedYear = match[0];
                                break;
                            }
                        }
                        if (detectedYear) break;
                    }

                    if (detectedYear) setFocusYear(detectedYear);
                } catch (e) {
                    console.warn("Auto-shift: raw_data is not valid JSON or missing timeline markers", e);
                }
            }
        } catch (err: any) {
            if (err?.name === 'AbortError') return;
            console.error("Orchestration failed", err);
            const errorMsg = err.response?.error || err.message || "I encountered an error communicating with your Knowledge Graph.";
            setMessages(prev => [...prev, {
                role: "assistant",
                content: `Error: ${errorMsg}`
            }]);
        } finally {
            setIsProcessing(false);
        }
    };

    // A suggested question (starter questions) is asked like a typed one.
    const askSuggested = async (question: string) => {
        if (!isConnected || isProcessing || isActivating) return;
        setShowStarters(false);
        await executeQuery(question, [...messages], false, conversationId);
    };
    // Open a graph from a gateway path: ONE helper for ?transfer= (Settings → Sharing & Access → Transferred to you, S2-50 §3b)
    // and ?share= (Settings → Sharing & Access → Shared with me, design 2026-12-11). Read as you through the gateway (no
    // question, no AI); the link is stripped from the address bar right after it is read. Clicking an item opens its panel.
    const openGraphFromGateway = async (link: DeepLink) => {
        const say = (content: string) => setMessages(prev => [...prev, { role: 'assistant', content }]);
        const unavailable = link.kind === 'share' ? 'This share is not available.' : 'Could not open the transferred items.';
        try {
            const token = await getToken();
            const resp = await fetch(`${GATEWAY_URL}${graphPathFor(link)}`, { headers: { Authorization: `Bearer ${token}` } });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) {
                // A share that is gone is always the same neutral line (never why: revoked, expired, not yours).
                say(link.kind === 'share' && resp.status === 404 ? unavailable : (data?.error || unavailable));
                return;
            }
            expandedNodes.current = new Set();
            expansionContributions.current = new Map();
            setGraphData(parseDataToGraph({ nodes: data.nodes || [], links: data.links || [] }));
            if (link.kind === 'transfer') { say(transferOpenedNote(data)); return; }
            const n = Array.isArray(data.nodes) ? data.nodes.length : 0;
            const title = typeof data.title === 'string' && data.title ? `"${data.title}"` : 'a shared item';
            say([`Showing ${n} item${n === 1 ? '' : 's'} from ${title}, shared with you. Click an item to read it.`, viewNote(data)].filter(Boolean).join(' '));
        } catch {
            say(unavailable);
        }
    };
    const deepLinkOpened = useRef(false);
    useEffect(() => {
        if (deepLinkOpened.current || !authLoaded || !userId) return;
        const transfer = readTransferParams(window.location.search);
        const grantId = readShareParam(window.location.search);
        const link: DeepLink | null = transfer ? { kind: 'transfer', ...transfer } : grantId ? { kind: 'share', grantId } : null;
        if (!link) return;
        deepLinkOpened.current = true;
        window.history.replaceState(null, '', DASHBOARD_PATH);
        openGraphFromGateway(link);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [authLoaded, userId]);

    // "Ask" from Settings → Sharing & Access → Shared with me: /dashboard?ask=<Type>.<n>&node=<id>. Validated, then the question
    // is the one the gateway built for that item (template + title) from the user's OWN received list; no text travels in the URL.
    // Anything invalid is dropped to the plain dashboard with a neutral notice.
    const askOpened = useRef(false);
    useEffect(() => {
        if (askOpened.current || !authLoaded || !userId || !isConnected || isActivating) return;
        const params = new URLSearchParams(window.location.search);
        if (!params.has('ask') && !params.has('node')) return;
        askOpened.current = true;
        const ask = readAskParams(window.location.search);
        window.history.replaceState(null, '', DASHBOARD_PATH);
        const dropped = () => setMessages(prev => [...prev, { role: 'assistant', content: 'That question is not available.' }]);
        if (!ask) { dropped(); return; }
        (async () => {
            try {
                const token = await getToken();
                const resp = await fetch(`${GATEWAY_URL}/api/share/received`, { headers: { Authorization: `Bearer ${token}` } });
                const body = await resp.json().catch(() => null);
                const list: SharedItem[] = resp.ok ? (Array.isArray(body) ? body : (Array.isArray(body?.items) ? body.items : [])) : [];
                const question = questionForAsk(list, ask);
                if (!question) { dropped(); return; }
                setShowStarters(false);
                await executeQuery(question, [...messages], false, conversationId);
            } catch { dropped(); }
        })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [authLoaded, userId, isConnected, isActivating]);

    const handleSend = async () => {
        if (!input.trim() || !isConnected || isProcessing || isActivating) return;

        const userMsg = input;
        const currentMessages = [...messages];
        setInput("");

        // Check for force-refresh flag (per-message) — set by button toggle or inline text command
        const forceRefresh = forceRefreshNext || userMsg.toLowerCase().includes('--refresh') || userMsg.toLowerCase().includes('!v');
        setForceRefreshNext(false);

        await executeQuery(userMsg, currentMessages, forceRefresh, conversationId);
    };

    const startNewAnalysis = () => {
        try { sessionStorage.removeItem(STORAGE_KEYS.dashboard); } catch { /* non-fatal */ }
        setMessages([
            {
                role: "assistant",
                content: "Cortex-Drive: Grounded Intelligence at Scale. Ask me anything across your enterprise context graph or explore your portfolio.",
            }
        ]);
        setGraphData({ nodes: [], links: [] });
        setLastBridge(null);
        setUndoStack([]);
        setNodeExpansionDepth(new Map());
        setFocusedNodeIds(null);
        expansionCache.current = new Map();
        expandedNodes.current = new Set();
        expansionContributions.current = new Map();
        setConversationId(crypto.randomUUID());
    };

    type HistoricalConversation = {
        conversation_id: string;
        domain_signal: string | null;
        latest_graph_snapshot: { nodes: any[]; links: any[] } | null;
        messages: { role: 'user' | 'assistant'; content: string }[];
    };

    // Renders a conversation exactly as stored — the default, instant, no-network path.
    // latest_graph_snapshot is the RAW, unenriched accumulatedGraph (same shape as the live
    // query path's raw_data) — it must go through the same parseDataToGraph/domainToBackbone
    // transform the live path always applies (affordance flags, category-child hiding,
    // identity-anchor detection, dedup, virtual_links merged into links with styling), or the
    // graph renders using none of that and looks broken/incoherent (2026-08-04 bug fix).
    const hydrateFromCachedConversation = (conversation: HistoricalConversation) => {
        setMessages(conversation.messages.map(m => ({ role: m.role, content: m.content })));
        if (conversation.latest_graph_snapshot) {
            const { backbone, backboneOnly } = domainToBackbone(conversation.domain_signal ?? undefined, conversation.latest_graph_snapshot);
            setGraphData(parseDataToGraph(conversation.latest_graph_snapshot, undefined, backboneOnly, backbone));
        } else {
            setGraphData({ nodes: [], links: [] });
        }
    };

    // Hydrate the live dashboard state from a conversation loaded via ConversationHistoryModal —
    // mirrors what startNewAnalysis() resets, just with loaded data instead of empty state.
    // forceRefresh: skip the cached snapshot for the conversation's last question and re-run it
    // live instead (reusing executeQuery, the same pipeline handleSend uses) — everything before
    // that last question is still restored from cache as history context.
    const openHistoricalConversation = (conversation: HistoricalConversation, forceRefresh: boolean = false) => {
        try { sessionStorage.removeItem(STORAGE_KEYS.dashboard); } catch { /* non-fatal */ }
        setLastBridge(null);
        setUndoStack([]);
        setNodeExpansionDepth(new Map());
        setFocusedNodeIds(null);
        expansionCache.current = new Map();
        expandedNodes.current = new Set();
        expansionContributions.current = new Map();
        setConversationId(conversation.conversation_id);
        if (conversation.domain_signal) setDomainSignal(conversation.domain_signal);

        if (forceRefresh) {
            const allMessages = conversation.messages.map(m => ({ role: m.role, content: m.content }));
            const lastUserIdx = allMessages.reduce((acc, m, i) => m.role === 'user' ? i : acc, -1);
            if (lastUserIdx === -1) {
                // Nothing to re-run — fall back to the cached rendering.
                hydrateFromCachedConversation(conversation);
                return;
            }
            const priorHistory = allMessages.slice(0, lastUserIdx);
            const lastQuestion = allMessages[lastUserIdx].content;
            setMessages(priorHistory);
            setGraphData({ nodes: [], links: [] });
            executeQuery(lastQuestion, priorHistory, true, conversation.conversation_id);
            return;
        }

        hydrateFromCachedConversation(conversation);
    };

    const handleNodeClick = (node: any) => {
        // Debounce: wait 250ms before opening Bento so a double-click can cancel this first.
        if (singleClickTimer.current) clearTimeout(singleClickTimer.current);
        singleClickTimer.current = setTimeout(async () => {
            singleClickTimer.current = null;
            // ECharts params.data can be stale when lazyUpdate=true defers a render cycle.
            // Always resolve affordance flags from React graphData — it is the source of truth.
            const freshNode = graphData.nodes.find(n => n.id === node.id) ?? node;
            if (!freshNode.isBentoEligible) return;

            // Cancel any in-flight hydration from a previous click (AbortController pattern).
            bentoAbortController.current?.abort();
            bentoAbortController.current = new AbortController();

            // Stale-While-Revalidate: show cached full data immediately if available. The panel summary
            // depends on what is on screen, so the key includes the view (design 2026-11-03 §3.2 A).
            const onScreenIds = visibleNodeIds(graphData.nodes);
            const cacheKey = panelCacheKey(freshNode.node_id || freshNode.id || freshNode.name, onScreenIds);
            if (bentoCache.current.has(cacheKey)) {
                setSelectedNode({ ...freshNode, ...bentoCache.current.get(cacheKey) });
                return;
            }

            // Show the partial graph node immediately; hydration adds the details and the narrative.
            setSelectedNode(freshNode);
            setIsBentoHydrating(true);

            try {
                console.log("Hydrating node (High-Speed Path via Gateway):", freshNode.id || freshNode.name);
                const token = await getToken();
                const response = await fetch(`${GATEWAY_URL}/api/get_node_details`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`
                    },
                    body: JSON.stringify({
                        node_name: freshNode.name,
                        node_id: freshNode.node_id,
                        visible_node_ids: onScreenIds
                    }),
                    signal: bentoAbortController.current.signal
                });

                if (response.ok) {
                    const results = await response.json();
                    const payload = Array.isArray(results) ? results[0] : (results.result?.content ? JSON.parse(results.result.content[0].text)[0] : results);

                    if (payload && !payload.error) {
                        const p = payload.properties || payload;
                        // `description` stays the node's own description (Impact Context); the narrative
                        // goes in panel_narrative/combined_narrative (Narrative block). Until 2026-11-03
                        // the narrative overwrote description, so both boxes showed the same text.
                        const tech = payload.technologies || p.technologies || p.tech_stack || p.tools || freshNode.technologies;
                        const refLinks = payload.ref_urls || p.links || p.ref_urls || [];
                        const directLinks = [p.link, p.url].filter(Boolean);
                        const hydratedFields = {
                            ...p,
                            ...panelDetailFields(payload),
                            technologies: Array.isArray(tech) ? tech : (tech ? [tech] : []),
                            links: Array.from(new Set([...(freshNode.links || []), ...refLinks, ...directLinks])),
                            guests: payload.guests || [],
                            image_urls: payload.image_urls || [],
                            // Inferred structural context (2026-08-03) — complementary to `text` above,
                            // not a replacement. Rendered as a separate labeled block in BentoDetailPanel.
                            ...(payload.context_summary ? {
                                context_summary: payload.context_summary,
                                context_provenance: payload.context_provenance
                            } : {})
                        };
                        // Cache the enriched fields for instant display on revisit.
                        bentoCache.current.set(cacheKey, hydratedFields);
                        setSelectedNode((prev: any) => {
                            if (!prev || prev.id !== freshNode.id) return prev;
                            return { ...prev, ...hydratedFields };
                        });
                    } else if (payload?.error) {
                        console.warn('[BENTO] Hydration rejected for', freshNode.name,
                                     '| node_id:', freshNode.node_id,
                                     '| error:', payload.error);
                    }
                }
            } catch (e: any) {
                if (e?.name !== 'AbortError') console.error("Progressive hydration failed:", e);
            } finally {
                setIsBentoHydrating(false);
            }
        }, 250);
    };

    const handleNodeDoubleClick = async (node: any) => {
        // Cancel any pending single-click (bento open) — double-click takes precedence.
        if (singleClickTimer.current) {
            clearTimeout(singleClickTimer.current);
            singleClickTimer.current = null;
        }

        // Resolve fresh affordance flags from React state — ECharts params.data can be stale.
        const freshNode = graphData.nodes.find(n => n.id === node.id) ?? node;

        const nodeKey = freshNode.id || freshNode.name;

        // TOGGLE COLLAPSE: node already expanded → remove contributed children, reset isExpanded.
        // Checked FIRST, before the expandability check (2026-10-28): an expansion re-derives the
        // node's flags, so an expanded node must collapse whatever its flags say now.
        if (expandedNodes.current.has(nodeKey)) {
            // Work out what to remove NOW, from the refs, before they are cleared below (2026-10-28).
            // setGraphData's updater runs later, at render time, whenever other updates are already
            // queued (a double-click always follows two clicks) — it used to read the refs there,
            // after the deletes, find nothing and remove nothing. It only worked when React happened
            // to run the updater eagerly.
            // Shared with the share-link page (utils/graphConstants.ts collapsePlan / applyCollapse, 2026-12-01).
            const toRemove = collapsePlan(nodeKey, expandedNodes.current, expansionContributions.current);
            pushUndo();
            setGraphData(prev => applyCollapse(prev, nodeKey, toRemove));
            expandedNodes.current.delete(nodeKey);
            expansionContributions.current.delete(nodeKey);
            setFocusedNodeIds(() => computeFocusedIds());
            return;
        }

        // Non-expandable node: open bento if eligible, otherwise ignore double-click.
        if (!freshNode.isGrouper && !freshNode.isExpandable) {
            if (freshNode.isBentoEligible) setSelectedNode(freshNode);
            return;
        }

        // A second double-click while this node's expansion is still loading must not start
        // another one (it used to re-fetch and re-merge the same expansion).
        if (expansionInFlight.current.has(nodeKey)) return;

        // GROUPER EXPANSION: bloom children from the grouper node — node always stays in graph.
        // All grouper types (Company, ThoughtLeadership, Hackathon, etc.) use the same path:
        // keep the original node, add children linked TO it, track for collapse.
        // Guard: if children is empty fall through to server expansion.
        if (freshNode.isGrouper && freshNode.children && freshNode.children.length > 0) {
            pushUndo();
            setGraphData(prev => {
                const expandedGrouper = { ...freshNode, isExpanded: true };
                const existingIds = new Set(prev.nodes.map((n: any) => n.id));
                const newChildren = freshNode.children
                    .filter((c: any) => !existingIds.has(c.id))
                    .map((c: any) => ({ ...c, isBentoEligible: isBentoEligible(c) }));
                const newNodes = prev.nodes
                    .filter((n: any) => n.id !== freshNode.id)
                    .concat(expandedGrouper)
                    .concat(newChildren);
                const newLinks = [...prev.links];
                freshNode.children.forEach((child: any) => {
                    if (!newLinks.some((l: any) =>
                        (l.source === freshNode.id && l.target === child.id) ||
                        (l.source === child.id && l.target === freshNode.id)
                    )) {
                        newLinks.push({ source: freshNode.id, target: child.id, type: 'AT' });
                    }
                });
                return { ...prev, nodes: newNodes, links: newLinks };
            });
            const contributed = new Set<string>(freshNode.children.map((c: any) => c.id as string));
            expansionContributions.current.set(nodeKey, contributed);
            expandedNodes.current.add(nodeKey);
            setFocusedNodeIds(() => computeFocusedIds());
            return;
        }

        // EXPAND FROM CACHE: no server call
        if (expansionCache.current.has(nodeKey)) {
            console.log("Expanding from cache:", nodeKey);
            pushUndo();
            setGraphData(prev => {
                const cached = expansionCache.current.get(nodeKey);
                const existingIds = new Set(prev.nodes.map((n: any) => n.id as string));
                const newGraph = parseDataToGraph(cached, prev);
                const contributed = new Set<string>(newGraph.nodes.filter((n: any) => !existingIds.has(n.id)).map((n: any) => n.id as string));
                expansionContributions.current.set(nodeKey, contributed);
                expandedNodes.current.add(nodeKey);
                return newGraph;
            });
            setFocusedNodeIds(() => computeFocusedIds());
            return;
        }

        // PROFESSIONAL EXPERIENCE: two-level bloom — first click shows Companies,
        // second click (on Company) blooms Projects/Roles at that company via grouper logic.
        if (freshNode.type === 'Category' && freshNode.name === PROFESSIONAL_EXPERIENCE_CATEGORY) {
            console.log("[DIAG] Professional Experience branch entered. nodeKey:", nodeKey);
            try {
                expansionInFlight.current.add(nodeKey);
                setIsProcessing(true);
                setExpandingNodeKey(nodeKey);
                const toolResponse = await callTool("get_cluster_context", {
                    node_name: PROFESSIONAL_EXPERIENCE_CATEGORY,
                    depth: 2,
                    backbone_only: false
                });
                console.log("[DIAG] toolResponse received:", !!toolResponse, "content[0] present:", !!toolResponse?.content?.[0]);
                if (toolResponse?.content?.[0]) {
                    const results = JSON.parse(toolResponse.content[0].text);
                    console.log("[DIAG] results.nodes.length:", (results.nodes || []).length, "results.links.length:", (results.links || []).length);
                    const enrichedCompanies = buildCompanyGroupers(
                        results.nodes || [],
                        results.links || []
                    );
                    console.log("[DIAG] enrichedCompanies:", enrichedCompanies.length, enrichedCompanies.map((c: any) => c.name));
                    if (enrichedCompanies.length > 0) {
                        pushUndo();
                        setGraphData(prev => {
                            console.log("[DIAG] prev.nodes at merge time:", prev.nodes.length, prev.nodes.map((n: any) => n.name));
                            const existingIds  = new Set(prev.nodes.map((n: any) => n.id as string));
                            const existingNames = new Set(prev.nodes.map((n: any) => n.name as string));
                            const addedCompanies = enrichedCompanies.filter((c: any) =>
                                !existingIds.has(c.id) && !existingNames.has(c.name)
                            );
                            console.log("[DIAG] addedCompanies:", addedCompanies.length, addedCompanies.map((c: any) => c.name));
                            const newLinks = [...prev.links];
                            enrichedCompanies.forEach((c: any) => {
                                if (!newLinks.some(l => (l.source === freshNode.id && l.target === c.id) || (l.source === c.id && l.target === freshNode.id))) {
                                    newLinks.push({ source: freshNode.id, target: c.id, type: 'CONTAINS' });
                                }
                            });
                            const contributed = new Set<string>(addedCompanies.map((c: any) => c.id as string));
                            expansionContributions.current.set(nodeKey, contributed);
                            expandedNodes.current.add(nodeKey);
                            const nextGraph = { nodes: [...prev.nodes, ...addedCompanies], links: newLinks };
                            console.log("[DIAG] next graphData.nodes.length:", nextGraph.nodes.length);
                            return nextGraph;
                        });
                        setFocusedNodeIds(() => computeFocusedIds());
                    } else {
                        console.log("[DIAG] enrichedCompanies was empty — no setGraphData call made, nothing will visibly change.");
                    }
                } else {
                    console.log("[DIAG] toolResponse.content[0] missing — response shape unexpected:", JSON.stringify(toolResponse)?.slice(0, 500));
                }
            } catch (e) {
                console.error("[DIAG] Professional Experience expansion failed:", e);
            } finally {
                expansionInFlight.current.delete(nodeKey);
                setIsProcessing(false);
                setExpandingNodeKey(null);
            }
            return;
        }

        // EXPAND FROM SERVER: fetch and cache
        try {
            console.log("Expanding topology for:", nodeKey);
            expansionInFlight.current.add(nodeKey);
            setIsProcessing(true);
            setExpandingNodeKey(nodeKey);
            const toolResponse = await callTool("get_cluster_context", {
                node_name: freshNode.name,
                depth: 1,
                backbone_only: false
            });

            console.log("[DIAG] generic expand toolResponse received:", !!toolResponse, "content[0] present:", !!toolResponse?.content?.[0]);
            if (toolResponse?.content?.[0]) {
                const results = JSON.parse(toolResponse.content[0].text);
                console.log("[DIAG] generic expand results.nodes.length:", (results.nodes || []).length);
                expansionCache.current.set(nodeKey, results);
                pushUndo();
                setGraphData(prev => {
                    console.log("[DIAG] generic expand prev.nodes.length:", prev.nodes.length, prev.nodes.map((n: any) => n.name));
                    const existingIds = new Set(prev.nodes.map((n: any) => n.id as string));
                    const newGraph = parseDataToGraph(results, prev);
                    const contributed = new Set<string>(newGraph.nodes.filter((n: any) => !existingIds.has(n.id)).map((n: any) => n.id as string));
                    console.log("[DIAG] generic expand newGraph.nodes.length:", newGraph.nodes.length, "newly contributed:", contributed.size);
                    expansionContributions.current.set(nodeKey, contributed);
                    expandedNodes.current.add(nodeKey);
                    return newGraph;
                });
                setFocusedNodeIds(() => computeFocusedIds());
                setNodeExpansionDepth(prev => new Map(prev).set(freshNode.id, (prev.get(freshNode.id) || 0) + 1));
            }
        } catch (e) {
            console.error("Node expansion failed:", e);
        } finally {
            expansionInFlight.current.delete(nodeKey);
            setIsProcessing(false);
            setExpandingNodeKey(null);
        }
    };

    useEffect(() => {
        const el = graphToolbarRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(() => setGraphToolbarHeight(el.offsetHeight));
        observer.observe(el);
        return () => observer.disconnect();
    }, [isGraphVisible]);

    useEffect(() => {
        if (!isConnected) return;
        callTool("list_bridge_domains", {})
            .then((res: any) => {
                const payload = JSON.parse(res?.content?.[0]?.text || "{}");
                if (Array.isArray(payload.domains)) {
                    setBridgeOptions({ auto: payload.auto || BRIDGE_AUTO_DEFAULT, domains: payload.domains });
                }
            })
            .catch((e: any) => console.warn("list_bridge_domains failed (chips fall back to Auto only):", e));
    }, [isConnected, callTool]);

    // domains: domain ids and/or "auto" (the server resolves "auto" from the source node's labels —
    // the browser holds no domain/type lists). limit: omitted on the first click so the server's
    // BRIDGE_DEFAULT_LIMIT applies; "Show more" passes a higher one (the server caps it).
    const handleDiscoverBridge = async (nodeId: string, node?: any, domains?: string[], limit?: number) => {
        const targetDomains = domains && domains.length ? domains : [bridgeOptions?.auto || BRIDGE_AUTO_DEFAULT];
        // One streamed request (design 2026-11-09 §4.2 decision, step 4c): the gateway searches each domain in parallel,
        // gives unused slots to domains that have more, and streams a `partial` per domain (merged at once, one Undo
        // step for the run), `progress` for the status line, then `result`. The browser holds no domain lists.
        const onScreen = visibleNodeIds(graphDataRef.current.nodes);
        let undoPushed = false;
        const name = (d: string) => bridgeDomainName(d, bridgeOptions);
        const setStatus = (domain: string, status: BridgeProgressItem['status'], count = 0) =>
            setBridgeProgress(prev => {
                const list = prev ? [...prev] : [];
                const item = { id: domain, name: name(domain), status, count };
                const at = list.findIndex(p => p.id === domain);
                if (at >= 0) list[at] = item; else list.push(item);
                return list;
            });
        try {
            console.log("Identifying cross-domain bridges for:", node?.name || nodeId, targetDomains);
            setIsProcessing(true);
            setBridgeProgress([]);
            const final = await streamBridges({
                source_node_id: nodeId,
                source_node_name: node?.name || "",   // name-based fallback for robustness
                target_domains: targetDomains,
                ...(onScreen.length ? { visible_node_ids: onScreen } : {}),
                ...(limit ? { limit } : {}),
            }, (e: any) => {
                if (e.type === 'progress' && Array.isArray(e.domains)) e.domains.forEach((d: any) => setStatus(d.domain, d.status, d.count));
                else if (e.type === 'progress' && e.domain && e.status) setStatus(e.domain, e.status, e.count);
                else if (e.type === 'partial' && (e.result?.virtual_links || []).length) {
                    // Merge as soon as a domain is done; one Undo step covers the whole run.
                    if (!undoPushed) {
                        undoPushed = true;
                        pushUndo();
                        setGraphData(prev => parseDataToGraph(e.result, prev));
                    } else {
                        setGraphData(prev => parseDataToGraph(e.result, prev));
                    }
                }
            });

            setLastBridge(final.limit == null ? null : {
                nodeId,
                node,
                domains: targetDomains,
                limit: final.limit,
                maxLimit: final.max_limit,
                step: final.show_more_step,
                hasMore: !!final.has_more && final.limit < final.max_limit,
            });
            const summary = combineBridgeSummaries((final.summaries || []).map((x: any) => ({ name: name(x.domain), summary: x.summary, found: true })));
            if (final.found && summary) {
                setMessages(prev => [...prev, {
                    role: "assistant",
                    content: `**Knowledge Bridge Discovery**\n\n${summary}\n\nGold dashed connections on the graph show the inferred links. Nothing was written to the graph — these are session-only virtual bridges. **Undo** in the graph toolbar returns to the view before this run.`
                }]);
            } else {
                // No bridge: say why when the server knows (e.g. only through the node's own author).
                setMessages(prev => [...prev, {
                    role: "assistant",
                    content: `**Knowledge Bridge Discovery**\n\n${final.reason || `No cross-domain path found from **${node?.name || nodeId}** within the graph you can see. Expanding the node (double-click) may add the connections a bridge needs; then try again.`}${final.partial && !final.reason ? ' (Partial result: the search stopped at its time limit.)' : ''}`
                }]);
            }
            // Close Bento to reveal the updated graph with gold dashed lines
            setSelectedNode(null);
        } catch (e) {
            console.error("Bridge discovery failed:", e);
        } finally {
            setIsProcessing(false);
            setBridgeProgress(null);
        }
    };

    // Clarifying question (routing v2, design §4.5): the chosen option re-sends the original question with the choice;
    // the gateway re-checks it against what this user can see. Typing a new question instead simply moves on.
    const handleClarifyChoice = (question: string, clarify: Clarify, option: ClarifyOption) => {
        const choice = clarifyChoiceFor(option, clarify);
        if (!question || !choice) return;
        executeQuery(question, [...messages], false, conversationId, choice, option.label);
    };

    const handleShowMoreBridges = () => {
        if (!lastBridge || !lastBridge.hasMore) return;
        const nextLimit = Math.min(lastBridge.limit + lastBridge.step, lastBridge.maxLimit);
        handleDiscoverBridge(lastBridge.nodeId, lastBridge.node, lastBridge.domains, nextLimit);
    };

    // Resize Logic
    const startResizing = useCallback(() => {
        isResizing.current = true;
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
    }, []);

    const stopResizing = useCallback(() => {
        isResizing.current = false;
        document.body.style.cursor = 'default';
        document.body.style.userSelect = 'auto';
    }, []);

    const resize = useCallback((e: MouseEvent) => {
        if (!isResizing.current) return;
        
        // Calculate percentage (subtracting sidebar width which is 288px / 18rem)
        const sidebarWidth = 288;
        const availableWidth = window.innerWidth - sidebarWidth;
        const newWidth = ((e.clientX - sidebarWidth) / availableWidth) * 100;
        
        if (newWidth > 20 && newWidth < 80) {
            setChatWidth(newWidth);
        }
    }, []);

    useEffect(() => {
        window.addEventListener("mousemove", resize);
        window.addEventListener("mouseup", stopResizing);
        return () => {
            window.removeEventListener("mousemove", resize);
            window.removeEventListener("mouseup", stopResizing);
        };
    }, [resize, stopResizing]);

    return (
        <div className="flex h-screen bg-background overflow-hidden text-foreground">
            {/* Sidebar (Fixed Width - 18rem / 72px) */}
            <aside className="w-72 border-r border-slate-200 bg-slate-50/30 flex flex-col shrink-0 relative z-20 transition-all duration-500 overflow-y-auto">
                <div className="h-16 flex items-center gap-3 px-8 border-b border-slate-200 bg-white/50 backdrop-blur-sm sticky top-0 z-10">
                    <div className="w-10 h-10 rounded-2xl bg-indigo-600 flex items-center justify-center shadow-lg shadow-indigo-600/20">
                        <BrainCircuit className="w-6 h-6 text-white" />
                    </div>
                    <span className="text-xl font-black tracking-tighter text-slate-900">CortexDrive</span>
                </div>

                <nav className="flex-1 p-4 space-y-8 overflow-y-auto no-scrollbar">
                    {/* Primary Actions */}
                    <div className="px-2 space-y-2">
                         <button
                            onClick={startNewAnalysis}
                            className="w-full flex items-center gap-3 px-4 py-3.5 rounded-2xl bg-white border border-slate-200 text-slate-900 shadow-sm hover:border-indigo-600 hover:text-indigo-600 transition-all font-bold group"
                         >
                            <Plus className="w-4 h-4 group-hover:rotate-90 transition-transform" />
                            New Analysis
                        </button>
                        <button
                            onClick={() => setHistoryModalOpen(true)}
                            className="w-full flex items-center gap-3 px-4 py-3.5 rounded-2xl bg-white border border-slate-200 text-slate-900 shadow-sm hover:border-indigo-600 hover:text-indigo-600 transition-all font-bold group"
                         >
                            <History className="w-4 h-4" />
                            Conversation History
                        </button>
                        {caps.addSource && (
                        <button
                            onClick={() => setAddSourceModalOpen(true)}
                            className="w-full flex items-center gap-3 px-4 py-3.5 rounded-2xl bg-white border border-slate-200 text-slate-900 shadow-sm hover:border-indigo-600 hover:text-indigo-600 transition-all font-bold group"
                         >
                            <Globe className="w-4 h-4" />
                            Add Source
                        </button>
                        )}
                    </div>

                    {/* Transferred content waiting for review (S2-50 §3b); nothing when there is none */}
                    <TransfersWaitingNotice />

                    {/* System Status Section */}
                    <div className="space-y-4">
                        <div className="px-4 text-[10px] font-bold text-slate-500 uppercase tracking-widest flex items-center justify-between">
                            System Health
                            <div className="flex items-center gap-1.5 ring-1 ring-slate-200 px-2 py-0.5 rounded-full bg-white">
                                <Activity className="w-2.5 h-2.5 text-indigo-500" />
                                <span className="text-[8px] text-slate-400">Live</span>
                            </div>
                        </div>
                        <div className="space-y-3 px-2">
                            <div className="flex items-center gap-3 p-3 rounded-2xl bg-white border border-slate-200 shadow-sm">
                                <div className="w-8 h-8 rounded-lg bg-indigo-500/10 flex items-center justify-center">
                                    <Database className="w-4 h-4 text-indigo-500" />
                                </div>
                                <div className="flex flex-col">
                                    <span className="text-[10px] uppercase font-bold text-slate-400 tracking-tight">Neo4j Cloud</span>
                                    <div className="flex items-center gap-1.5">
                                        {hasMounted && systemStatus.neo4j !== 'unknown' ? (
                                            systemStatus.neo4j === 'up' ? <Wifi className="w-3 h-3 text-emerald-500" /> : <WifiOff className="w-3 h-3 text-rose-500" />
                                        ) : (
                                            <div className="w-2 h-2 rounded-full bg-slate-200 animate-pulse" />
                                        )}
                                        <span className={`text-[10px] font-bold ${hasMounted && systemStatus.neo4j === 'up' ? 'text-emerald-600' : 'text-slate-400'}`}>
                                            {(!hasMounted || systemStatus.neo4j === 'unknown') ? "Verifying..." : (systemStatus.neo4j === 'up' ? "Connected" : "Unreachable")}
                                        </span>
                                    </div>
                                </div>
                            </div>
                            <div className="flex items-center gap-3 p-3 rounded-2xl bg-white border border-slate-200 shadow-sm">
                                <div className="w-8 h-8 rounded-lg bg-indigo-500/10 flex items-center justify-center">
                                    <Network className="w-4 h-4 text-indigo-500" />
                                </div>
                                <div className="flex flex-col">
                                    <span className="text-[10px] uppercase font-bold text-slate-400 tracking-tight">MCP Server</span>
                                    <div className="flex items-center gap-1.5">
                                        {hasMounted && systemStatus.mcp !== 'unknown' ? (
                                            systemStatus.mcp === 'up' ? <Wifi className="w-3 h-3 text-emerald-500" /> : <WifiOff className="w-3 h-3 text-rose-500" />
                                        ) : (
                                            <div className="w-2 h-2 rounded-full bg-slate-200 animate-pulse" />
                                        )}
                                        <span className={`text-[10px] font-bold ${hasMounted && systemStatus.mcp === 'up' ? 'text-emerald-600' : 'text-slate-400'}`}>
                                            {(!hasMounted || systemStatus.mcp === 'unknown') ? "Verifying..." : (systemStatus.mcp === 'up' ? "Responsive" : "Disconnected")}
                                        </span>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Graph Controls Section */}
                    <div className="space-y-4">
                        <div className="px-4 text-[10px] font-bold text-slate-500 uppercase tracking-widest">Graph Controls</div>
                        <div className="px-2">
                            <button 
                                onClick={() => setAutoClear(!autoClear)}
                                className={`w-full flex items-center justify-between px-4 py-3.5 rounded-2xl border transition-all ${
                                    autoClear 
                                    ? 'bg-indigo-600 border-indigo-600 text-white shadow-lg shadow-indigo-600/20' 
                                    : 'bg-white border-slate-200 text-slate-400 hover:border-slate-300'
                                }`}
                            >
                                <div className="flex items-center gap-3 text-sm font-bold">
                                    <Target className={`w-4 h-4 ${autoClear ? 'animate-pulse' : ''}`} />
                                    <span>Focus Mode</span>
                                </div>
                                <div className={`w-8 h-4 rounded-full relative transition-colors ${autoClear ? 'bg-white/20' : 'bg-slate-200'}`}>
                                    <div className={`absolute top-1 w-2 h-2 rounded-full transition-all ${autoClear ? 'left-5 bg-white' : 'left-1 bg-slate-400'}`} />
                                </div>
                            </button>

                            
                            {!isGraphVisible && (
                                <button 
                                    onClick={() => setIsGraphVisible(true)}
                                    className="w-full mt-3 flex items-center gap-3 px-4 py-3.5 rounded-2xl bg-slate-900 text-white shadow-xl hover:bg-black transition-all group"
                                >
                                    <Maximize2 className="w-4 h-4 group-hover:scale-110 transition-transform" />
                                    <span className="text-sm font-bold">Restore Graph</span>
                                </button>
                            )}
                        </div>
                    </div>
                </nav>

                {/* Footer Section */}
                <div className="p-4 border-t border-slate-200 bg-white/50">
                    {hasMounted ? (
                        // Shared account menu (S2-92): org switcher, user, Sign out; page links as children.
                        <AccountMenu layout="sidebar">
                                {caps.finops && (
                                <Link href="/finops" title="Costs">
                                    <DollarSign className="w-4 h-4 text-slate-400 hover:text-indigo-600 transition-colors cursor-pointer" />
                                </Link>
                                )}
                                {/* Every signed-in user: the tab is where received shares live (never hidden by a failed summary call). */}
                                {userId && (
                                <Link href={!(caps.share || caps.manageGroups) || received.new > 0 ? sharedWithMeHref() : SHARING_PATH} title="Sharing & Access"
                                    className="inline-flex items-center">
                                    <Settings className="w-4 h-4 text-slate-400 hover:text-indigo-600 transition-colors cursor-pointer" />
                                    <ReceivedBadge count={received.new} />
                                </Link>
                                )}
                        </AccountMenu>
                    ) : (
                        <div className="h-[92px] w-full bg-slate-100/50 rounded-2xl animate-pulse" />
                    )}
                </div>
            </aside>

            {/* Split Content Layer (30/70) */}
            <div className="flex-1 flex overflow-hidden relative">
                {/* 1. Analysis Pane (Chat/Narrative) */}
                {isChatVisible && (
                <section
                    style={{ width: isGraphVisible ? `${chatWidth}%` : '100%' }}
                    className="flex flex-col border-r border-border relative bg-white shrink-0 z-10"
                >
                    <header className="h-16 border-b border-border flex items-center justify-between px-8 bg-white/80 backdrop-blur-md z-10 shrink-0">
                        <div className="flex items-center gap-4">
                            <History className="w-4 h-4 text-primary" />
                            <span className="text-xs font-black uppercase tracking-widest text-primary">Institutional Memory</span>
                        </div>
                        <button
                            onClick={() => setIsChatVisible(false)}
                            className="p-2 rounded-xl text-slate-400 hover:text-primary hover:bg-slate-100 transition-all"
                            title="Collapse analysis panel"
                        >
                            <ChevronLeft className="w-4 h-4" />
                        </button>
                    </header>

                    <div className="flex-1 overflow-y-auto p-8 space-y-8 pb-32">
                        {accessScope === 'restricted' && (
                            <div className="flex items-center gap-2 px-4 py-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">
                                <span>⚠</span>
                                <span>This answer is based on public nodes only — your session may have limited access.</span>
                            </div>
                        )}
                        {messages.length === 0 && !isProcessing && (
                            <StarterQuestions onAsk={askSuggested} disabled={!isConnected || isActivating} />
                        )}
                        {messages.map((msg, i) => (
                            <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                                <div className={`max-w-[95%] ${msg.role === 'user' ? 'bg-secondary p-5 rounded-2xl text-foreground font-medium shadow-sm ring-1 ring-border' : 'text-foreground'}`}>
                                    <A2UIRenderer message={msg.content} />
                                    {msg.clarify && i === messages.length - 1 && !isProcessing && (
                                        <div className="flex flex-wrap gap-2 mt-3" role="group" aria-label={msg.clarify.question}>
                                            {(msg.clarify as Clarify).options.map((opt: ClarifyOption) => (
                                                <button
                                                    key={opt.label}
                                                    onClick={() => handleClarifyChoice(msg.clarifyFor, msg.clarify, opt)}
                                                    className="px-3 py-1.5 rounded-xl text-xs font-bold border border-border bg-white/80 hover:bg-indigo-50 hover:border-indigo-200 text-slate-700 hover:text-indigo-700 transition-all"
                                                >
                                                    {opt.label}
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                    {msg.suggestions && i === messages.length - 1 && !isProcessing && (
                                        <div className="flex flex-col gap-2 mt-3" role="group" aria-label="You could ask">
                                            <span className="text-xs font-bold text-slate-500">You could ask</span>
                                            <div className="flex flex-wrap gap-2">
                                                {(msg.suggestions as string[]).map(q => (
                                                    <button
                                                        key={q}
                                                        onClick={() => askSuggested(q)}
                                                        className="text-left px-3 py-1.5 rounded-xl text-xs font-bold border border-border bg-white/80 hover:bg-indigo-50 hover:border-indigo-200 text-slate-700 hover:text-indigo-700 transition-all"
                                                    >
                                                        {q}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                    {msg.note && (
                                        <div className="mt-3 flex items-start gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                                            <span className="mt-1.5 inline-block w-6 border-t-2 border-dashed border-amber-500 shrink-0" aria-hidden />
                                            <span>{msg.note}</span>
                                        </div>
                                    )}
                                </div>
                            </div>
                        ))}
                        {showStarters && messages.length > 0 && !isProcessing && (
                            <StarterQuestions onAsk={askSuggested} disabled={!isConnected || isActivating} intro={false} />
                        )}
                        {isProcessing && (
                            <div className="flex justify-start">
                                <div className="flex items-center gap-3 text-primary text-sm font-bold animate-pulse" aria-live="polite">
                                    <BrainCircuit className="w-4 h-4" />
                                    {bridgeProgress ? `${lastBridge || selectedNode ? 'Finding bridges' : 'Searching'} — ${bridgeProgressText(bridgeProgress)}` : 'Synthesizing...'}
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Chat Input Floating Box */}
                    <div className="absolute bottom-0 left-0 right-0 p-8 pt-0 bg-gradient-to-t from-white via-white to-transparent">
                        {messages.length > 0 && !isProcessing && (
                            <button
                                onClick={() => setShowStarters(v => !v)}
                                className="mb-2 text-[11px] font-bold text-slate-400 hover:text-indigo-600 transition-colors"
                            >
                                {showStarters ? 'Hide suggestions' : 'Try asking'}
                            </button>
                        )}
                        <div className="relative shadow-2xl shadow-primary/10 rounded-2xl overflow-hidden ring-1 ring-border">
                            <input
                                value={input}
                                onChange={(e) => setInput(e.target.value)}
                                onKeyDown={(e) => e.key === 'Enter' && handleSend()}
                                disabled={!isConnected || isProcessing || isActivating}
                                placeholder="Command your Cognitive Graph..."
                                className="w-full bg-white border-0 p-5 pr-28 focus:outline-none focus:ring-2 focus:ring-primary/20 transition-all text-foreground font-medium"
                            />
                            {isProcessing ? (
                                <button
                                    onClick={abortQuery}
                                    className="absolute right-3 top-3 p-2 bg-rose-500 hover:bg-rose-600 text-white rounded-xl transition-all shadow-lg animate-in zoom-in"
                                >
                                    <Square className="w-5 h-5 fill-white" />
                                </button>
                            ) : (
                                <div className="absolute right-3 top-3 flex gap-2">
                                    <button
                                        onClick={() => setForceRefreshNext(v => !v)}
                                        title={forceRefreshNext ? "Cache bypass ON — next query will skip cache" : "Bypass cache for next query"}
                                        disabled={!isConnected}
                                        className={`p-2 rounded-xl transition-all shadow-lg disabled:opacity-50 ${forceRefreshNext ? 'bg-amber-500 hover:bg-amber-600 text-white' : 'bg-slate-100 hover:bg-slate-200 text-slate-500'}`}
                                    >
                                        <RefreshCw className="w-5 h-5" />
                                    </button>
                                    <button
                                        onClick={handleSend}
                                        disabled={!isConnected || !input.trim() || isActivating}
                                        className="p-2 bg-primary hover:bg-primary/90 text-white rounded-xl transition-all shadow-lg disabled:opacity-50"
                                    >
                                        <SendHorizontal className="w-5 h-5" />
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                </section>
                )}

                {/* Resizable Divider */}
                {isGraphVisible && isChatVisible && (
                    <div 
                        onMouseDown={startResizing}
                        className="w-1 cursor-col-resize bg-border hover:bg-primary/30 transition-colors flex items-center justify-center group z-30"
                    >
                        <div className="h-10 w-px bg-slate-300" />
                        <GripVertical className="absolute w-4 h-4 text-primary opacity-0 group-hover:opacity-100" />
                    </div>
                )}

                {/* 2. Immersive Visual Section (70%) */}
                {isGraphVisible && (
                    <section className="flex-1 bg-slate-50 relative overflow-hidden group min-w-0">
                        {/* Minimize Control */}
                        <div className="absolute top-6 right-6 z-20">
                            <button 
                                onClick={() => setIsGraphVisible(false)}
                                className="p-3 bg-white border border-border rounded-xl text-slate-400 hover:text-primary shadow-xl hover:scale-110 transition-all"
                            >
                                <ChevronRight className="w-5 h-5" />
                            </button>
                        </div>
                        
                        <div className="w-full h-full relative">
                            {/* Visual Action Bar */}
                            <div ref={graphToolbarRef} style={{ top: GRAPH_TOOLBAR_TOP_PX }} className="absolute left-6 right-16 z-20 flex flex-wrap items-center gap-3 [&>button]:whitespace-nowrap">
                                {/* Restore Analysis Panel */}
                                {!isChatVisible && (
                                    <button
                                        onClick={() => setIsChatVisible(true)}
                                        className="bg-white/80 hover:bg-indigo-50 border border-border hover:border-indigo-200 text-slate-600 hover:text-primary px-4 py-2.5 rounded-2xl text-xs font-black uppercase tracking-widest backdrop-blur-md transition-all flex items-center gap-2 shadow-lg"
                                    >
                                        <ChevronRight className="w-4 h-4" />
                                        Analysis
                                    </button>
                                )}
                                {/* Perspective Switcher */}
                                <div className="flex bg-white/80 backdrop-blur-md border border-border p-1 rounded-2xl shadow-xl ring-1 ring-primary/5">
                                    <button 
                                        onClick={() => setViewMode('brain')}
                                        className={`px-5 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all gap-2 flex items-center ${
                                            viewMode === 'brain' 
                                            ? 'bg-primary text-white shadow-lg shadow-primary/20' 
                                            : 'text-slate-400 hover:text-primary hover:bg-primary/5'
                                        }`}
                                    >
                                        <BrainCircuit className="w-4 h-4" />
                                        The Brain
                                    </button>
                                    {/* THE SPINE — hidden 2026-05-06, not ready for demo.
                                        To re-enable: uncomment this button.
                                        All spine logic (EnterpriseGraph.tsx lines 45-99, 104-113,
                                        130-133, 201-202, 214-278, 356, 476-493) is fully intact
                                        and gated on viewMode==='spine'. No code was removed.
                                    <button
                                        onClick={() => setViewMode('spine')}
                                        className={`px-5 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all gap-2 flex items-center ${
                                            viewMode === 'spine'
                                            ? 'bg-primary text-white shadow-lg shadow-primary/20'
                                            : 'text-slate-400 hover:text-primary hover:bg-primary/5'
                                        }`}
                                    >
                                        <Activity className="w-4 h-4" />
                                        The Spine
                                    </button>
                                    */}
                                </div>

                                {graphData.nodes.length > 0 && (
                                    <button
                                        onClick={() => {
                                            setGraphData({ nodes: [], links: [] });
                                            setLastBridge(null);
                                            setUndoStack([]);
                                            setSelectedNode(null);
                                            setNodeExpansionDepth(new Map());
                                            expansionCache.current = new Map();
                                            expandedNodes.current = new Set();
                                            expansionContributions.current = new Map();
                                        }}
                                        className="bg-white/80 hover:bg-rose-50 border border-border hover:border-rose-200 text-slate-600 hover:text-rose-600 px-4 py-2.5 rounded-2xl text-xs font-black uppercase tracking-widest backdrop-blur-md transition-all flex items-center gap-2 shadow-lg"
                                    >
                                        <Trash2 className="w-4 h-4" />
                                        Clear Visual Map
                                    </button>
                                )}

                                {graphData.nodes.length > 0 && (
                                    <button
                                        onClick={handleUndo}
                                        disabled={undoStack.length === 0 || isProcessing || expandingNodeKey !== null}
                                        title={undoStack.length
                                            ? `Return to the view before the last bridge, expand or collapse (${undoStack.length} step${undoStack.length === 1 ? '' : 's'} available)`
                                            : 'Nothing to undo yet: run a bridge or expand a node first'}
                                        aria-label="Undo last graph change"
                                        className="bg-white/80 hover:bg-indigo-50 border border-border hover:border-indigo-200 text-slate-600 hover:text-indigo-600 px-4 py-2.5 rounded-2xl text-xs font-black uppercase tracking-widest backdrop-blur-md transition-all flex items-center gap-2 shadow-lg disabled:opacity-40 disabled:cursor-not-allowed"
                                    >
                                        <Undo2 className="w-4 h-4" />
                                        Undo{undoStack.length > 0 ? ` (${undoStack.length})` : ''}
                                    </button>
                                )}

                                {lastBridge?.hasMore && graphData.nodes.length > 0 && (
                                    <button
                                        onClick={handleShowMoreBridges}
                                        disabled={isProcessing}
                                        title={`Rerun bridge discovery for ${lastBridge.node?.name || 'this node'} with a higher limit`}
                                        className="bg-white/80 hover:bg-amber-50 border border-border hover:border-amber-200 text-slate-600 hover:text-amber-700 px-4 py-2.5 rounded-2xl text-xs font-black uppercase tracking-widest backdrop-blur-md transition-all flex items-center gap-2 shadow-lg disabled:opacity-50"
                                    >
                                        <Network className="w-4 h-4" />
                                        Show more bridges ({lastBridge.limit} → {Math.min(lastBridge.limit + lastBridge.step, lastBridge.maxLimit)})
                                    </button>
                                )}

                                {graphData.nodes.length > 0 && caps.share && (
                                    <button
                                        onClick={() => setGraphShareModalOpen(true)}
                                        className="bg-white/80 hover:bg-indigo-50 border border-border hover:border-indigo-200 text-slate-600 hover:text-indigo-600 px-4 py-2.5 rounded-2xl text-xs font-black uppercase tracking-widest backdrop-blur-md transition-all flex items-center gap-2 shadow-lg"
                                    >
                                        <Share2 className="w-4 h-4" />
                                        Share Graph
                                    </button>
                                )}
                            </div>

                            <EnterpriseGraph
                                data={graphData}
                                focusYear={focusYear}
                                viewMode={viewMode}
                                selectedNodeId={selectedNode?.id}
                                focusedNodeIds={focusedNodeIds}
                                expandedNodeKeys={expandedNodes.current}
                                expandingNodeKey={expandingNodeKey}
                                onNodeClick={handleNodeClick}
                                onNodeDoubleClick={handleNodeDoubleClick}
                                onTimelineChange={(year) => setFocusYear(year)}
                            />

                            {selectedNode && (
                                <div className="absolute inset-y-0 right-0 z-40 pointer-events-auto">
                                    <BentoDetailPanel
                                        node={selectedNode}
                                        allNodes={graphData.nodes}
                                        allLinks={graphData.links}
                                        onClose={() => setSelectedNode(null)}
                                        onDiscoverBridge={(nodeId, domains) => handleDiscoverBridge(nodeId, selectedNode, domains)}
                                        bridgeOptions={bridgeOptions}
                                        isBentoHydrating={isBentoHydrating}
                                    />
                                </div>
                            )}

                            <GraphShareModal
                                graphData={graphData}
                                open={graphShareModalOpen}
                                onClose={() => setGraphShareModalOpen(false)}
                            />

                            <ConversationHistoryModal
                                open={historyModalOpen}
                                onClose={() => setHistoryModalOpen(false)}
                                onOpenConversation={openHistoricalConversation}
                            />

                            <AddSourceModal
                                open={addSourceModalOpen && caps.addSource}
                                onClose={() => setAddSourceModalOpen(false)}
                                allowedVisibilities={caps.sourceVisibilities}
                            />
                        </div>

                        {/* Visual Ontology Legend */}
                        {graphData.nodes.length > 0 && (
                            <div style={{ top: GRAPH_TOOLBAR_TOP_PX + graphToolbarHeight + GRAPH_LEGEND_GAP_PX }} className="absolute left-6 z-20 bg-white/90 backdrop-blur-xl border border-border rounded-2xl shadow-2xl ring-1 ring-primary/5 transition-all">
                                <button
                                    onClick={() => setLegendOpen(o => !o)}
                                    className="flex items-center gap-2 w-full px-4 py-2.5 text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                                >
                                    <span className="flex-1 text-left">Active Context Domain</span>
                                    <span className="text-[11px] text-slate-400">{legendOpen ? "▲" : "▼"}</span>
                                </button>
                                {legendOpen && (
                                    <div className="px-4 pb-4 flex flex-col gap-3">
                                        <div className="flex flex-wrap gap-5 max-w-xs">
                                            {Array.from(new Set(graphData.nodes.map(n => n.type)))
                                                .filter(type => type !== "PreparatoryNote")
                                                .map(type => {
                                                const theme = getThemeForType(type);
                                                return (
                                                    <div key={type} className="flex items-center gap-2.5">
                                                        {/* Swatch bumped 12px->14px (2026-09-16) — pairs with the now fully-spread
                                                            GraphTheme.ts palette. Color applied via inline style, not a Tailwind
                                                            class — GRAPH_THEME's hsl values are generated at runtime, and a
                                                            Tailwind arbitrary-value class built from a runtime string is never
                                                            discovered by Tailwind's static content scanner (confirmed: the
                                                            compiled CSS contained none of them). See
                                                            graph-legend-node-color-redesign-2026-09-16.md. */}
                                                        <div
                                                            className="w-3.5 h-3.5 rounded-full ring-2 ring-white shadow-lg"
                                                            style={{ backgroundColor: theme.hsl, boxShadow: `0 0 8px ${theme.hsl}` }}
                                                        />
                                                        <span className="text-[11px] text-slate-700 font-bold capitalize tracking-tight">{type}</span>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                        {/* Interaction affordance key */}
                                        <div className="pt-2 border-t border-slate-100 flex flex-col gap-1.5">
                                            <div className="flex items-center gap-2">
                                                <span className="text-[10px] font-black text-indigo-600 bg-indigo-50 rounded px-1.5 py-0.5">⊕</span>
                                                <span className="text-[10px] text-slate-500 font-medium">Double-click to expand</span>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <span className="text-[10px] font-black text-slate-400 bg-slate-50 rounded px-1.5 py-0.5">○</span>
                                                <span className="text-[10px] text-slate-500 font-medium">Click for details</span>
                                            </div>
                                        </div>
                                        {/* Links (S2-102 §3.5): what the two line styles mean; shown when the graph has links. */}
                                        {graphData.links.length > 0 && (
                                            <div className="pt-2 border-t border-slate-100 flex flex-col gap-1.5 max-w-xs">
                                                <span className="text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground">Links</span>
                                                <div className="flex items-center gap-2">
                                                    <span className="inline-block w-6 border-t-2 border-slate-400 shrink-0" aria-hidden />
                                                    <span className="text-[10px] text-slate-500 font-medium">Recorded link (saved in the graph)</span>
                                                </div>
                                                {inferredLinkCount(graphData.links) > 0 && (
                                                    <div className="flex items-start gap-2">
                                                        <span className="mt-1.5 inline-block w-6 border-t-2 border-dashed border-amber-500 shrink-0" aria-hidden />
                                                        <span className="text-[10px] text-slate-500 font-medium">
                                                            Inferred link ({inferredLinkCount(graphData.links)}): the same thing found in two sources.
                                                            Shown for this session only; nothing is saved. Its label says why.
                                                        </span>
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
                    </section>
                )}
            </div>
        </div>
    );
}
