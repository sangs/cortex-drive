'use strict';
/**
 * The ONE Gateway -> Bento client for share links (AP-18: Bento is IAM-locked; direct fetch, never a proxy).
 * Guest-grouped design rev 6, sections 31 and 36.2: the gateway (index.js), the maintenance refresh step and the two
 * operator scripts (migrate_graph_share_links.js, reconcile_offboarding.js) all import it, so the base URL
 * (BENTO_SERVER_URL), the IAM token and the typed errors live in one place.
 *
 *   bentoPost(path, tenantId, body, principalId, { signal })   throws GraphUnavailableError when Neo4j is paused (D-7),
 *                                                              else Error with .status / .body.
 *   bentoNodesByIds(caller, ids, tenantId, principalId)        capped reader (utils/bento_limits.js)
 *   linkBento                                                  the `bento` dependency of createShareLinks
 * `signal` (AbortSignal) is threaded to fetch and ends the call AND its cold-start retry (upstream_fetch.js, 36.1).
 */
const { getCloudRunToken } = require('./cloud_run_token');
const { fetchWithColdStartRetry } = require('./upstream_fetch');
const { GraphUnavailableError, isGraphUnavailableResult } = require('./user_errors');
const { limitAware, readCapped } = require('./bento_limits');

const LOCAL_BENTO_URL = 'http://localhost:8000';

/** Operator runs pass an identity token (BENTO_ID_TOKEN, or the older BENTO_TOKEN); Cloud Run fetches one from its service account. */
async function operatorAuthorization(base, env = process.env) {
    const t = env.BENTO_ID_TOKEN || env.BENTO_TOKEN;
    return t ? `Bearer ${t}` : getCloudRunToken(base, env);
}

/**
 * @param {object} o
 *   authorization  (baseUrl) -> Authorization header value or null (default: Cloud Run OIDC)
 *   retries        cold-start retries (default 1: reads only; pass 0 for a client that also writes)
 *   env            process.env stand-in for tests
 *   fetchImpl      fetchWithColdStartRetry stand-in for tests
 */
function createBentoClient({ authorization = getCloudRunToken, retries = 1, env = process.env, fetchImpl = fetchWithColdStartRetry } = {}) {
    const baseUrl = () => String(env.BENTO_SERVER_URL || LOCAL_BENTO_URL).replace(/\/$/, '');

    async function bentoPost(path, tenantId, body, principalId = '', { signal } = {}) {
        const base = baseUrl();
        const token = await authorization(base);
        const res = await fetchImpl(`${base}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId,
                       ...(principalId ? { 'x-user-id': principalId } : {}), ...(token ? { Authorization: token } : {}) },
            body: JSON.stringify(body),
            ...(signal ? { signal } : {}),
        }, { label: path, retries });
        if (!res.ok) {
            // Neo4j paused (D-7, expected): Bento answers 503 graph_unavailable; callers show "starting up", not a 500.
            const errBody = await res.json().catch(() => null);
            if (isGraphUnavailableResult(errBody)) throw new GraphUnavailableError(`Bento ${path}: knowledge graph unavailable`);
            // status + body travel with the error so callers branch on them, never on the message text
            throw Object.assign(new Error(`Bento ${path} → ${res.status}`), { status: res.status, body: errBody });
        }
        return res.json();
    }

    // Bento /nodes_by_ids reads up to the 500 product cap in ONE call (utils/bento_limits.js readCapped).
    const bentoNodesByIds = (caller, nodeIds, tenantId, principalId, opts) =>
        limitAware(() => readCapped(ids => bentoPost('/nodes_by_ids', tenantId, { node_ids: ids }, principalId, opts), nodeIds), caller)();

    /** The `bento` dependency of createShareLinks. Every guest read is as the link principal; `signal` is optional. */
    const linkBento = {
        shareRoots: (nodeIds, tenantId, ownerId) => bentoPost('/share_roots', tenantId, { node_ids: nodeIds, owner_id: ownerId }),
        nodesByIds: (nodeIds, tenantId, principalId, opts) => bentoNodesByIds('share_links', nodeIds, tenantId, principalId, opts),
        profileGraph: (nodeId, tenantId, principalId, max, opts) => bentoPost('/profile_graph', tenantId, { node_id: nodeId, max_nodes: max }, principalId, opts),
        graphNeighbourhood: (nodeId, tenantId, principalId, max) => bentoPost('/graph_neighbourhood', tenantId, { node_id: nodeId, max_nodes: max }, principalId),
        groupMembers: (nodeId, tenantId, principalId, max, opts) => bentoPost('/group_members', tenantId, { node_id: nodeId, max_members: max }, principalId, opts),
        nodeAdjacent: (nodeId, tenantId, principalId, candidateIds) => bentoPost('/node_adjacent', tenantId, { node_id: nodeId, candidate_ids: candidateIds }, principalId),   // Guest L1
    };
    return { bentoPost, bentoNodesByIds, linkBento };
}

module.exports = { createBentoClient, operatorAuthorization, LOCAL_BENTO_URL };
