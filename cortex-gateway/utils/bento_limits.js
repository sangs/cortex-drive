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

/** Wrap a Bento reader so a 413 surfaces as NodeIdsLimitError. */
const limitAware = (fn, caller, log) => async (...args) => {
    try { return await fn(...args); } catch (err) { throw asLimitError(err, caller, log); }
};

module.exports = { NodeIdsLimitError, isNodeIdsLimit, asLimitError, limitAware };
