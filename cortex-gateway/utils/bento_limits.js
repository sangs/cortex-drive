'use strict';
/**
 * Bento /nodes_by_ids and /shared_view refuse (HTTP 413) a request with more node ids than schema_guard.NODES_BY_IDS_MAX_IDS (= SHARED_VIEW_MAX_NODES, 500)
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

const MAX_IDS = require('../config/received_shares.json').nodes_by_ids_max_ids;   // mirrors schema_guard.NODES_BY_IDS_MAX_IDS

/**
 * The one reader rule (shared-with-me design B2, owner/coordinator 2026-12-16): a reader never sends more than the cap and
 * never 413s. It sends the FIRST `max` ids in the order it holds them (stable: stored layout / access order) and reports
 * `capped` (and the visible `total`) with the graph, so the UI says it is not showing everything. Bento keeps its 413 only as a guard against a
 * caller that forgot (a programming error, logged `[NODES-BY-IDS] 413`).
 */
async function readCapped(read, ids, max = MAX_IDS, log = console) {
    const list = [...new Set((ids || []).map(String))];
    const capped = list.length > max;
    if (capped) log.warn(`[NODES-BY-IDS] capped ${list.length} -> ${max}`);
    const graph = await read(capped ? list.slice(0, max) : list);
    const nodes = (graph && graph.nodes) || [];
    // `total` is ALWAYS the visible reach the reader reported (Bento's own total, else the nodes it returned): never the
    // number of ids requested, which can count nodes this viewer may not see (a guest link's layout ids). When capped it
    // is a lower bound (only the first slice was read). `requested` is the id count asked for: only for consumers whose
    // id list is already the viewer's own (a steward's transfer items); link views must not expose it.
    const total = Number.isFinite(Number(graph && graph.total)) && graph.total !== undefined ? Number(graph.total) : nodes.length;
    return { ...graph, total, requested: list.length, capped: capped || Boolean(graph && graph.capped) };
}

/** Wrap a Bento reader so a 413 surfaces as NodeIdsLimitError. */
const limitAware = (fn, caller, log) => async (...args) => {
    try { return await fn(...args); } catch (err) { throw asLimitError(err, caller, log); }
};

module.exports = { readCapped, MAX_IDS, NodeIdsLimitError, isNodeIdsLimit, asLimitError, limitAware };
