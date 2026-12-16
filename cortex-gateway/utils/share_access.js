'use strict';
/**
 * Share access: the ONE place that writes and removes `shared_viewer` tuples for share grants (decision D-20,
 * 2026-11-30; AP-31). Grant and revoke are a pair built from the same function, accessNodeIds(), so the tuples a
 * revoke deletes are exactly the tuples the share wrote.
 *
 * Model (Permify schema: can_view = owner or ((… or shared_viewer or parent.can_view) and not private)):
 *   - grant_type 'node' (an item and its parts, e.g. a document): ONE tuple on the root. Its parts are visible through
 *     the `parent` tuples written at ingestion; they never get their own share tuples.
 *   - grant_type 'graph_island' (a hand-picked set of separate nodes): one tuple per chosen node (they share no root).
 * `share_grants.child_node_ids` for a 'node' grant is a record of what the share contained (count, history), never
 * an access list. Until D-20 the revoke deleted on child_node_ids (children only), so a revoked person share left the
 * root tuple, and access, in place.
 */
const ROOT_ONLY_GRANT_TYPES = new Set(['node']);
const GRANT_ACCESS_COLUMNS = 'authz_model, access_node_ids, child_node_ids';   // every share_grants reader that feeds accessNodeIds selects these (a legacy graph_island grant lists its nodes in child_node_ids)
const RELATION = 'shared_viewer';

/** The nodes a grant's tuples sit on. grant: { grant_type, root_node_id, child_node_ids }. */
function accessNodeIds(grant) {
    if (!grant || !grant.grant_type) throw new Error('share access: grant_type is required');
    // D-42 build step 1: every reader must load authz_model (and access_node_ids) with the grant. A record without it
    // fails loudly instead of silently deriving a different access set (review B5 / AP-31).
    if (!Object.prototype.hasOwnProperty.call(grant, 'authz_model')) {
        throw new Error('share access: grant record is missing authz_model (load authz_model, access_node_ids with the grant)');
    }
    if (grant.authz_model !== 'legacy') {
        if (!Array.isArray(grant.access_node_ids) || !grant.access_node_ids.length) {
            throw new Error(`share access: ${grant.authz_model} grant without access_node_ids`);
        }
        return [...new Set(grant.access_node_ids.map(String))];
    }
    if (ROOT_ONLY_GRANT_TYPES.has(grant.grant_type)) {
        if (!grant.root_node_id) throw new Error('share access: root_node_id is required for a node grant');
        return [String(grant.root_node_id)];
    }
    return [...new Set((grant.child_node_ids || []).map(String))];
}

/** audience: { type: 'user' | 'group', id } (a role_assignments row maps with fromAssignment). */
const fromAssignment = a => ({ type: a.assignee_type, id: a.assignee_id });

function createShareAccess({ permify, log = console }) {
    const writeOne = (nodeId, audience, expiresAt) => (audience.type === 'group'
        ? permify.shareNodeWithGroup(nodeId, audience.id, expiresAt || null)
        : permify.shareNodeWithUser(nodeId, audience.id, expiresAt || null));

    /** Give one audience member access to a grant. Throws on any failed write (callers must not record the share). */
    async function grantShareAccess(grant, audience, expiresAt = null) {
        await Promise.all(accessNodeIds(grant).map(id => writeOne(id, audience, expiresAt)));
    }

    /** Remove access for audience members; exact deletes (AP-28). Returns the number of failed deletes (S2-39). */
    async function revokeShareAccess(grant, audienceList) {
        const nodeIds = accessNodeIds(grant);
        const jobs = [];
        for (const audience of audienceList) {
            const subject = permify.audienceSubject(audience.type, audience.id);
            for (const nodeId of nodeIds) jobs.push(permify.revokeNodeAccess(nodeId, subject, RELATION));
        }
        const results = await Promise.allSettled(jobs);
        const failed = results.filter(r => r.status === 'rejected');
        failed.slice(0, 3).forEach(r => log.error('[PERMIFY/REVOKE] failed:', r.reason && r.reason.message));
        return failed.length;
    }

    /**
     * A re-share found the grant's recorded contents changed. Only the access nodes matter: for a 'node' grant they
     * are the root (unchanged), so nothing is written; for a graph island, added nodes get tuples and removed ones lose
     * them, for every current audience member. Returns the number of failed deletes.
     */
    async function refreshShareAccess(oldGrant, newGrant, audienceList) {
        const before = new Set(accessNodeIds(oldGrant));
        const after = new Set(accessNodeIds(newGrant));
        const added = [...after].filter(id => !before.has(id));
        const removed = [...before].filter(id => !after.has(id));
        let failures = 0;
        for (const audience of audienceList) {
            await Promise.all(added.map(id => writeOne(id, audience, null)));
            if (removed.length) {
                failures += await revokeShareAccess({ grant_type: 'graph_island', child_node_ids: removed, authz_model: 'legacy' }, [audience]);
            }
        }
        return failures;
    }

    /**
     * Outbox form of revokeShareAccess (D-40 step 3): the SAME exact deletes, as outbox operations to enqueue in the
     * caller's transaction. Built from accessNodeIds(), so grant and revoke stay a pair (AP-31).
     */
    function revokeOps(grant, audienceList, { reason = 'revoke', ref = null, by = null } = {}) {
        const ops = [];
        for (const audience of audienceList) {
            const subject = permify.audienceSubject(audience.type, audience.id);
            for (const nodeId of accessNodeIds(grant)) {
                ops.push({ op: 'delete', entity: { type: 'node', id: nodeId }, relation: RELATION, subject, reason, ref, by });
            }
        }
        return ops;
    }

    return { grantShareAccess, revokeShareAccess, refreshShareAccess, revokeOps };
}

module.exports = { createShareAccess, accessNodeIds, fromAssignment, ROOT_ONLY_GRANT_TYPES, RELATION, GRANT_ACCESS_COLUMNS };
