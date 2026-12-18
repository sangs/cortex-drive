/**
 * Guest link page requests (guest-grouped design 3.4b, 33). The ONE place the link page builds a node_details or expand
 * request, so the rule "a synthetic `group-*` id never reaches the gateway" is enforced in code and unit-tested with a
 * fetch spy (the gateway also answers 400 for one, utils/share_links.js). `fetchFn` is injected for tests.
 */
import { GROUPER_ID_PREFIX } from './graphConstants.ts';

type FetchFn = (url: string, init?: any) => Promise<any>;
const isSynthetic = (id: unknown) => typeof id === 'string' && id.startsWith(GROUPER_ID_PREFIX);

/** POST node_details for a real node; null (no request) for a synthetic grouper or a node with neither id nor name. */
export async function fetchNodeDetails(fetchFn: FetchFn, gateway: string, token: string, node: { node_id?: string; id?: string; name?: string }, visibleIds: string[], signal?: AbortSignal) {
    if (isSynthetic(node.id) || isSynthetic(node.node_id) || isSynthetic(node.name)) return null;
    return fetchFn(`${gateway}/api/share/graph-link/${token}/node_details`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ node_name: node.name, node_id: node.node_id, visible_node_ids: visibleIds }), signal,
    });
}

/** POST expand for a real node; null (no request) for a synthetic grouper. */
export async function fetchExpand(fetchFn: FetchFn, gateway: string, token: string, node: { node_id?: string; id?: string }) {
    const id = node.node_id || node.id;
    if (isSynthetic(node.id) || isSynthetic(id)) return null;
    return fetchFn(`${gateway}/api/share/graph-link/${token}/expand`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ node_id: id }),
    });
}

/** What the link page shows for a failed first read (D-109, guest-grouped design 38.8). */
export type LinkLoadOutcome = 'expired' | 'starting' | 'noCopy' | 'tooLarge' | 'unavailable' | 'busy' | 'failed';

/**
 * Status mapping of the first graph read. 404 is the ONLY "expired or revoked"; 503 is "starting up" (paused, copy
 * missing or not); 413 is "too large"; 502/504 and a network failure or timeout (`status` null) are "temporarily
 * unavailable, retrying"; a 500 or any other status is a terminal "something went wrong" (no polling, never "expired"). `noSavedCopyCode` is passed in so no literal code lives here.
 */
export function linkLoadOutcome(status: number | null, body: { code?: string } | null, noSavedCopyCode: string): LinkLoadOutcome {
    if (status === 404) return 'expired';
    if (status === 503) return body && body.code === noSavedCopyCode ? 'noCopy' : 'starting';
    if (status === 413) return 'tooLarge';
    if (status === 429) return 'busy';   // the guest-link rate limit: transient, retried at the poll interval, never terminal
    if (status === null || status === 502 || status === 504) return 'unavailable';
    return 'failed';
}
