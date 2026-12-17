'use strict';
/**
 * Node details on a guest link page (D-109, guest-grouped design 38.5), moved out of index.js so it is one testable unit.
 * ONE whole-route deadline (live_read_deadline_seconds) covers the route's serial Bento calls: the adjacency / view check
 * (authorizeNodeDetails), /get_node_details and the grouper members. Under the "graph paused" marker the live read is skipped
 * and the saved card answers at once. A named pause, a timeout or a network error falls back to the saved card, read on its
 * OWN short deadline (never the aborted one); the pause is confirmed in the background (no mail on a bare timeout).
 *
 * Returns { status, json } for the route to send. Anything that is not a graph-availability problem is thrown (the route
 * answers 500 as before). The decision whether the viewer may open the node stays in shareLinks.authorizeNodeDetails and
 * shareLinks.leafDetailsRefusal (Guest L1, D-101): this module only adds the deadline and the fallbacks.
 */
const CONFIG = require('../config/share_links.json');
const { classifyLiveReadFailure, deadlineSignal, LINK_READ_TIMEOUT_CODE } = require('./live_read_fallback');
const { isGraphUnavailableResult } = require('./user_errors');
const { DETAILS_UNAVAILABLE_ERROR } = require('./share_links');

const BARE_GATEWAY_STATUSES = new Set([502, 503, 504]);
const DETAILS_SOON = 'Details will be available shortly.';

/**
 * @param {object} d
 *   shareLinks   createShareLinks(...) result
 *   fetchDetails ({ link, nodeId, nodeName, visibleIds, signal }) -> fetch Response of Bento /get_node_details (the caller owns
 *                the URL, the OIDC token and the cold-start helper, so AP-18 stays in index.js)
 *   log          console-like
 */
function createLinkNodeDetails({ shareLinks, fetchDetails, config = CONFIG, log = console }) {
    const unavailable = link => ((link.capabilities || {}).expand
        ? { status: 503, json: { error: DETAILS_SOON, code: 'graph_unavailable' } }
        : { status: 404, json: { error: DETAILS_UNAVAILABLE_ERROR } });

    async function savedOrUnavailable(link, nodeId) {
        const saved = nodeId ? await shareLinks.savedDetails(link, nodeId) : null;   // its own short deadline
        return saved ? { status: 200, json: [saved] } : unavailable(link);
    }

    async function nodeDetails({ link, nodeId, nodeName, visibleIds }) {
        if (await shareLinks.markerSet()) {
            log.log('[SHARE-LINK] live read details → saved copy (marker)');
            shareLinks.markerServed(link, 'details');
            return savedOrUnavailable(link, nodeId);
        }
        const signal = deadlineSignal(config.live_read_deadline_seconds);   // ONE deadline for every call below
        let reason = null;
        let savedId = nodeId;   // the id the saved card is looked up by: the resolved one once authorizeNodeDetails has it
        try {
            const access = await shareLinks.authorizeNodeDetails(link, { nodeId, nodeName, signal });
            if (access.saved) return { status: 200, json: [access.saved] };
            if (!access.ok) return { status: access.status, json: { error: access.error || DETAILS_UNAVAILABLE_ERROR } };
            const detailNodeId = access.nodeId || nodeId;
            savedId = detailNodeId;
            const res = await fetchDetails({ link, nodeId: detailNodeId, nodeName, visibleIds, signal });
            if (!res.ok) {
                const text = await res.text();
                let parsed = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
                if (isGraphUnavailableResult(parsed)) reason = 'named';
                else if (BARE_GATEWAY_STATUSES.has(res.status) || (parsed && parsed.error_code === LINK_READ_TIMEOUT_CODE)) reason = 'timeout';
                else {
                    // Never relay Bento's text to an anonymous viewer: it can carry internal error detail (security review M1).
                    log.warn(`[SHARE-LINK] node_details upstream ${res.status} link=${link.link_id}: ${String(text).slice(0, 300)}`);
                    return { status: res.status === 404 ? 404 : 502, json: { error: DETAILS_UNAVAILABLE_ERROR } };
                }
            } else {
                const details = await res.json();
                const leafRefusal = shareLinks.leafDetailsRefusal(link, details, detailNodeId);   // D-101: explore off + leaf: per link type, config-driven
                if (leafRefusal) return { status: leafRefusal.status, json: { error: leafRefusal.error } };
                // A grouper (Category / Company) lists its items, so the panel is never empty (S2-100 B).
                try {
                    const members = await shareLinks.groupMembers(link, detailNodeId, { signal });
                    // Bento returns the details as a one-item list; the members belong on that item (a property on the
                    // array itself would be dropped by JSON).
                    const target = Array.isArray(details) ? details[0] : details;
                    if (members.length && target && typeof target === 'object' && !target.error) target.members = members;
                } catch (e) { log.warn('[/api/share/graph-link/node_details] members:', e.message); }
                return { status: 200, json: details };
            }
        } catch (err) {
            reason = classifyLiveReadFailure(err);
            if (!reason) throw err;
        }
        log.log(`[SHARE-LINK] live read details → saved copy (${reason})`);
        shareLinks.liveFailed(link, 'details', reason);
        return savedOrUnavailable(link, savedId);
    }

    return { nodeDetails };
}

module.exports = { createLinkNodeDetails };
