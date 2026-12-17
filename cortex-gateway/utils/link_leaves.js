'use strict';
/**
 * Leaf strip for guest link views (guest-grouped design 25, 34; owner decision D-102, 2026-12-17: option X, leaves only
 * when the link's `expand` switch is on).
 *
 * Leaves are built-in vocabulary nodes (domain_registry.PROFILE_LEAF_LABELS via config/domain_manifests.json) hanging below items. With
 * capabilities.expand off the link's view stays what it was: every node with a leaf label and every link touching one
 * is removed. ONE function, used by readLinkGraph (live view, capture, refresh, authorizeNodeDetails.loadView) and by
 * link_snapshots.readCopy, so a copy written while expand was on is stripped if the sharer later turns it off.
 */
// The leaf list is data: domain_registry.PROFILE_LEAF_LABELS, mirrored in the gateway domain manifests (one list, two readers).
const CONFIG = require('../config/share_links.json');
const MANIFESTS = require('../config/domain_manifests.json');

const LEAF_LABELS = new Set((MANIFESTS.professional || {}).profile_leaf_labels || []);
const isLeaf = n => Boolean(n) && (LEAF_LABELS.has(n.type) || (Array.isArray(n.labels) && n.labels.some(l => LEAF_LABELS.has(l))));
const idsOf = n => [n.id, n.node_id, n.element_id].filter(Boolean);

/** The graph without leaves (and their links) when the link may not expand; the same object otherwise. Pure. */
function stripLeaves(graph, capabilities, { keep = new Set() } = {}) {
    if (!graph || (capabilities && capabilities.expand)) return graph;
    const nodes = graph.nodes || [];
    const dropped = new Set();
    for (const n of nodes) if (isLeaf(n) && !idsOf(n).some(i => keep.has(i))) idsOf(n).forEach(i => dropped.add(i));
    if (!dropped.size) return graph;
    return { ...graph, nodes: nodes.filter(n => !dropped.has(idsOf(n)[0]) || !isLeaf(n)),
             links: (graph.links || []).filter(l => !dropped.has(l.source) && !dropped.has(l.target)) };
}

const GROUPED_TYPES = new Set(CONFIG.grouped_link_types || []);
/** Link types that open grouped (config grouped_link_types): the only ones leaves are stripped for (D-102, D-101). */
const isGroupedLinkType = t => GROUPED_TYPES.has(t);
const layoutIds = link => new Set((link && link.layout_node_ids) || []);

/**
 * stripLeaves scoped to a link: only grouped link types (graph and node links show their own content), and never the
 * link's own layout nodes (a node link to a Technology must not read empty). Pure.
 */
function stripLeavesForLink(graph, link) {
    if (!link || !isGroupedLinkType(link.link_type)) return graph;
    return stripLeaves(graph, link.capabilities, { keep: layoutIds(link) });
}

module.exports = { stripLeaves, stripLeavesForLink, isLeaf, isGroupedLinkType, layoutIds, LEAF_LABELS };
