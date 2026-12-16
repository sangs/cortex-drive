'use strict';
/**
 * Bento /nodes_by_ids and /shared_view refuse (HTTP 413) a request with more node ids than schema_guard.NODES_IN_TENANT_MAX_IDS
 * instead of cutting it silently (shared-with-me design 2026-12-11, B2). `bentoPost` throws an Error carrying `.status`; this
 * module turns that into ONE typed error every caller handles the same way: logged loudly, never read as "no nodes".
 */
class NodeIdsLimitError extends Error {
    constructor(message, { caller, count, limit } = {}) {
        super(message);
        this.name = 'NodeIdsLimitError';
        this.status = 413;
        this.caller = caller;
        this.count = count;
        this.limit = limit;
    }
}

const isNodeIdsLimit = err => err instanceof NodeIdsLimitError;

/**
 * Returns err unchanged unless it is Bento's 413; then logs `[NODES-BY-IDS] 413 caller=…` and returns a NodeIdsLimitError.
 * Use as `throw asLimitError(err, 'share_links.view')`.
 */
function asLimitError(err, caller, log = console) {
    if (err instanceof NodeIdsLimitError || !err || err.status !== 413) return err;   // never re-wrap, keep the first caller
    const body = err.body || {};
    log.error(`[NODES-BY-IDS] 413 caller=${caller} count=${body.count ?? '?'} limit=${body.limit ?? '?'}`);
    return new NodeIdsLimitError(`Too many items for one read (${caller})`, { caller, count: body.count, limit: body.limit });
}

const MAX_IDS = require('../config/received_shares.json').nodes_by_ids_max_ids;   // mirrors schema_guard.NODES_IN_TENANT_MAX_IDS

/**
 * Read `ids` in batches of the Bento id limit and merge {nodes, links} (nodes de-duplicated by node_id, links by
 * source|target|type). A 413 stays an error only where a product cap applies; plain readers batch instead.
 * `read(batchIds)` returns {nodes, links}. Links between nodes of different batches are not returned (documented limit).
 */
async function readInBatches(read, ids, size = MAX_IDS) {
    const list = [...new Set((ids || []).map(String))];
    if (list.length <= size) return read(list);
    const nodes = new Map(), links = new Map();
    for (let i = 0; i < list.length; i += size) {
        const g = await read(list.slice(i, i + size));
        for (const n of (g.nodes || [])) nodes.set(n.node_id || n.id, n);
        for (const l of (g.links || [])) links.set(`${l.source}|${l.target}|${l.type}`, l);
    }
    return { nodes: [...nodes.values()], links: [...links.values()] };
}

/** Wrap a Bento reader so a 413 surfaces as NodeIdsLimitError. */
const limitAware = (fn, caller, log) => async (...args) => {
    try { return await fn(...args); } catch (err) { throw asLimitError(err, caller, log); }
};

module.exports = { readInBatches, NodeIdsLimitError, isNodeIdsLimit, asLimitError, limitAware };
