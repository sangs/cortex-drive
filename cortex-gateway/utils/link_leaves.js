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
const MANIFESTS = require('../config/domain_manifests.json');

const LEAF_LABELS = new Set((MANIFESTS.professional || {}).profile_leaf_labels || []);
const isLeaf = n => Boolean(n) && (LEAF_LABELS.has(n.type) || (Array.isArray(n.labels) && n.labels.some(l => LEAF_LABELS.has(l))));
const idsOf = n => [n.id, n.node_id, n.element_id].filter(Boolean);

/** The graph without leaves (and their links) when the link may not expand; the same object otherwise. Pure. */
function stripLeaves(graph, capabilities) {
    if (!graph || (capabilities && capabilities.expand)) return graph;
    const nodes = graph.nodes || [];
    const dropped = new Set();
    for (const n of nodes) if (isLeaf(n)) idsOf(n).forEach(i => dropped.add(i));
    if (!dropped.size) return graph;
    return { ...graph, nodes: nodes.filter(n => !isLeaf(n)),
             links: (graph.links || []).filter(l => !dropped.has(l.source) && !dropped.has(l.target)) };
}

module.exports = { stripLeaves, isLeaf, LEAF_LABELS };
