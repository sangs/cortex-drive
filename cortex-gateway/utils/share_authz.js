'use strict';
const { accessNodeIds } = require('./share_access');
/**
 * Ownership checks for the share and group endpoints (S2-43, 2026-10-23).
 *
 * Before this, only PATCH /api/nodes/:id/privacy checked that the caller owns what they act on;
 * every other share/group endpoint trusted the node, grant or group id in the request. That was
 * masked by S2-42 (every signed-in user was mapped to the owner) and became the main hole once
 * S2-42 was fixed.
 *
 *   node actions  → Permify `can_share` on every node involved (the schema grants it to the owner);
 *                   the OWNER may also act on any node of their own tenant (`nodesInTenant`, Bento),
 *                   because most nodes have no Permify owner tuple (S2-41). Found in production
 *                   2026-10-23: without this the owner got 403 on their own nodes.
 *   grant actions → share_grants.issued_by is the caller, or the caller can share the grant's root
 *   group actions → groups.created_by is the caller (same org)
 *
 * Fail closed: if Permify is not configured or errors, the action is refused.
 * Built from injected `db` / `permify` so it can be unit-tested without a server.
 */

const SHARE_PERMISSION = 'can_share';
const EVERYONE_VISIBLE_ERROR = 'This node is already visible to everyone (Public or built-in), so it cannot be shared';
const MAX_NODES_PER_CHECK = 200;

function createShareAuthz({ db, permify, isOwner = () => false, nodesInTenant = null, log = console }) {
    // Owner: nodes of their own tenant are theirs to manage (`own`); SYSTEM/PUBLIC nodes are already
    // visible to everyone and are not shareable (`everyone`, S2-44). On any lookup error both sets are
    // empty, so the Permify check alone decides (fail closed).
    async function ownerTenantNodes(ids, userId, tenantId) {
        const none = { own: new Set(), everyone: new Set() };
        if (!nodesInTenant || !tenantId || !isOwner(userId)) return none;
        try {
            const found = (await nodesInTenant(ids, tenantId, userId)) || {};
            return { own: new Set((found.own || []).map(String)), everyone: new Set((found.everyone || []).map(String)) };
        } catch (err) {
            log.error('[SHARE-AUTHZ] tenant lookup failed:', err.message);
            return none;
        }
    }

    async function canShareAll(nodeIds, userId, tenantId, { allowEveryoneVisible = false } = {}) {
        if (!permify.configured()) return { ok: false, status: 503, error: 'Authorization service not configured' };
        const ids = [...new Set((nodeIds || []).filter(Boolean).map(String))];
        if (ids.length === 0) return { ok: false, status: 400, error: 'node id required' };
        if (ids.length > MAX_NODES_PER_CHECK) return { ok: false, status: 400, error: `at most ${MAX_NODES_PER_CHECK} nodes per request` };
        try {
            const { own, everyone } = await ownerTenantNodes(ids, userId, tenantId);
            if (everyone.size && !allowEveryoneVisible) {
                return { ok: false, status: 409, error: EVERYONE_VISIBLE_ERROR, everyone_visible: true };
            }
            // allowEveryoneVisible (privacy: is_private=true): an everyone-visible node of the owner's tenant is theirs to hide.
            const rest = ids.filter(id => !own.has(id) && !(allowEveryoneVisible && everyone.has(id) && isOwner(userId)));
            const results = await Promise.all(rest.map(id => permify.checkPermission(id, userId, SHARE_PERMISSION)));
            const denied = rest.filter((_, i) => !results[i]);
            if (denied.length) return { ok: false, status: 403, error: 'Only the owner of a node can share it or manage its access', denied };
            return { ok: true };
        } catch (err) {
            log.error('[SHARE-AUTHZ] Permify check failed:', err.message);
            return { ok: false, status: 503, error: 'Authorization check failed' };
        }
    }

    function refuse(res, verdict, what) {
        if (verdict.status === 403) {
            log.warn(`[SHARE-AUTHZ] refused ${what}${verdict.denied ? ` nodes=${verdict.denied.length}` : ''}`);
        }
        return res.status(verdict.status).json({ error: verdict.error, ...(verdict.everyone_visible ? { everyone_visible: true } : {}) });
    }

    /** Middleware: the caller must be able to share every node returned by getNodeIds(req). */
    function requireNodeShare(getNodeIds, { allowEveryoneVisible = () => false } = {}) {
        return async (req, res, next) => {
            const raw = getNodeIds(req);
            const ids = Array.isArray(raw) ? raw : [raw];
            const verdict = await canShareAll(ids, req.headers['x-user-id'], req.headers['x-tenant-id'], { allowEveryoneVisible: allowEveryoneVisible(req) });
            return verdict.ok ? next() : refuse(res, verdict, `${req.method} ${req.route?.path || req.path}`);
        };
    }

    /** Middleware: the caller issued the grant (or can share its root node). */
    function requireGrantIssuer(paramName = 'grant_id') {
        return async (req, res, next) => {
            const grantId = req.params[paramName];
            const userId = req.headers['x-user-id'];
            try {
                const { rows: [grant] } = await db.query(
                    `SELECT issued_by, root_node_id, grant_type, child_node_ids, authz_model, access_node_ids
                       FROM share_grants WHERE grant_id = $1`, [grantId]);
                if (!grant) return res.status(404).json({ error: 'Grant not found' });
                if (userId && grant.issued_by === userId) return next();
                // D-42 R2: someone other than the issuer must be able to share the grant's WHOLE access set, not only its
                // first root (a multi-node grant could otherwise be managed by whoever can share one of its nodes).
                const verdict = await canShareAll(accessNodeIds(grant), userId, req.headers['x-tenant-id']);
                return verdict.ok ? next() : refuse(res, verdict, `${req.method} grant`);
            } catch (err) {
                log.error('[SHARE-AUTHZ] grant lookup failed:', err.message);
                return res.status(503).json({ error: 'Authorization check failed' });
            }
        };
    }

    /** Middleware: the caller created the group, in their own org. */
    function requireGroupCreator(paramName = 'id') {
        return async (req, res, next) => {
            const groupId = req.params[paramName];
            const userId = req.headers['x-user-id'];
            const orgId = req.headers['x-tenant-id'];
            try {
                const { rows: [group] } = await db.query(
                    'SELECT created_by FROM groups WHERE group_id = $1 AND org_id = $2', [groupId, orgId]);
                if (!group) return res.status(404).json({ error: 'Group not found' });
                if (userId && group.created_by === userId) return next();
                log.warn(`[SHARE-AUTHZ] refused ${req.method} group action by non-creator`);
                return res.status(403).json({ error: 'Only the creator of a group can manage it' });
            } catch (err) {
                log.error('[SHARE-AUTHZ] group lookup failed:', err.message);
                return res.status(503).json({ error: 'Authorization check failed' });
            }
        };
    }

    return { canShareAll, requireNodeShare, requireGrantIssuer, requireGroupCreator };
}

module.exports = { createShareAuthz, SHARE_PERMISSION, MAX_NODES_PER_CHECK, EVERYONE_VISIBLE_ERROR };
