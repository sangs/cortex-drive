'use strict';
/**
 * Share expiry (D-40, security/share-records-authorization-and-expiry-design-2026-12-09.md §3.3, steps 1–2).
 *
 * Until Permify conditions (design step 4), Permify does not know about expiry: an expired share keeps access unless
 * its tuples are removed. This module is the ONE place that ends access because time passed:
 *   - findExpired()   expired person/group shares still marked active, and expired guest links that still have tuples
 *   - sweep()         removes their access through share_access.revokeShareAccess / permify.revokeNodeLink (the same
 *                     exact deletes a manual revoke uses, AP-28/AP-31), then marks the records 'expired'.
 *                     Dry run unless apply=true. Run on a schedule (scripts/sweep_expired_shares.js, Cloud Scheduler)
 *                     and on demand (POST /api/admin/share-expiry/sweep, platform owner).
 *   - changeExpiry()  extend, shorten or clear a grant's or link's expiry; a date already passed ends access now.
 * A record is marked expired only after every Permify delete succeeded (a failure leaves it active and is retried).
 */
const { accessNodeIds } = require('./share_access');
const { invalidateUserAccess, permVersionKey } = require('./access_invalidation');

function createShareExpiry({ db, permify, shareAccess, redis, log = console, now = () => new Date() }) {
    async function findExpired() {
        const { rows: grants } = await db.query(
            `SELECT g.grant_id::text AS grant_id, g.grant_type, g.root_node_id, g.child_node_ids, g.expires_at AS grant_expires,
                    a.assignment_id::text AS assignment_id, a.assignee_type, a.assignee_id, a.expires_at AS assignment_expires
               FROM share_grants g
               JOIN role_assignments a ON a.resource_type = 'grant' AND a.resource_id = g.grant_id::text AND a.status = 'active'
              WHERE g.status = 'active'
                AND ((g.expires_at IS NOT NULL AND g.expires_at <= $1) OR (a.expires_at IS NOT NULL AND a.expires_at <= $1))`,
            [now()]);
        const { rows: links } = await db.query(
            `SELECT link_id::text AS link_id, root_node_ids, expires_at FROM share_links
              WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= $1
                AND cardinality(root_node_ids) > 0`,
            [now()]);
        return { grants, links };
    }

    /** Remove access for everything expired. Returns a summary; never throws for one failed item. */
    async function sweep({ apply = false, actor = 'system' } = {}) {
        const { grants, links } = await findExpired();
        const summary = { apply, assignments: grants.length, links: links.length, removed: 0, failed: 0, items: [] };
        const users = new Set();
        const tenants = new Set();
        const expiredGrants = new Set();
        for (const g of grants) {
            const item = { kind: 'grant', grant_id: g.grant_id, assignment_id: g.assignment_id, audience: `${g.assignee_type}:${g.assignee_id}`,
                           nodes: accessNodeIds(g).length };
            summary.items.push(item);
            if (!apply) continue;
            const failures = await shareAccess.revokeShareAccess(g, [{ type: g.assignee_type, id: g.assignee_id }]);
            if (failures) { summary.failed += failures; item.failed = failures; continue; }
            await db.query(`UPDATE role_assignments SET status = 'expired', revoked_at = now(), revoked_by = $2
                             WHERE assignment_id = $1 AND status = 'active'`, [g.assignment_id, `expiry:${actor}`]);
            summary.removed += 1;
            if (g.assignee_type === 'user') users.add(g.assignee_id);
            else {   // a group: clear each member's cached allowlist and the organization's permission version
                const { rows } = await db.query(
                    `SELECT gm.user_sub, g.org_id FROM groups g LEFT JOIN group_members gm ON gm.group_id = g.group_id
                      WHERE g.group_id::text = $1`, [g.assignee_id]);
                for (const r of rows) { if (r.user_sub) users.add(r.user_sub); if (r.org_id) tenants.add(r.org_id); }
            }
            if (g.grant_expires && new Date(g.grant_expires) <= now()) expiredGrants.add(g.grant_id);
        }
        for (const id of expiredGrants) {
            await db.query(`UPDATE share_grants SET status = 'expired' WHERE grant_id = $1 AND status = 'active'
                              AND NOT EXISTS (SELECT 1 FROM role_assignments WHERE resource_type = 'grant' AND resource_id = $1::text AND status = 'active')`, [id]);
        }
        for (const l of links) {
            const item = { kind: 'link', link_id: l.link_id, nodes: l.root_node_ids.length };
            summary.items.push(item);
            if (!apply) continue;
            const results = await Promise.allSettled(l.root_node_ids.map(root => permify.revokeNodeLink(root, l.link_id)));
            const failed = results.filter(r => r.status === 'rejected').length;
            if (failed) { summary.failed += failed; item.failed = failed; continue; }
            // The link stays "expired" (expires_at in the past); its tuples are gone, so the record no longer lists roots.
            await db.query('UPDATE share_links SET root_node_ids = $2 WHERE link_id = $1', [l.link_id, []]);
            await redis.del(`perm:share_link:${l.link_id}`).catch(() => {});
            summary.removed += 1;
        }
        if (apply && summary.removed) {
            await invalidateUserAccess(redis, [...users]).catch(e => log.error('[SHARE-EXPIRY] cache invalidation:', e.message));
            for (const t of tenants) await redis.incr(permVersionKey(t)).catch(() => {});
        }
        log.log(`[SHARE-EXPIRY] ${apply ? 'sweep' : 'dry run'} by ${actor}: assignments=${summary.assignments} links=${summary.links} removed=${summary.removed} failed=${summary.failed}`);
        return summary;
    }

    /**
     * Change the expiry of a person/group grant (all its active assignments) or a guest link. expiresAt: ISO string or
     * null (no expiry). A date at or before now ends access immediately through sweep(). Caller checks authorization.
     */
    async function changeExpiry({ kind, id, expiresAt, actor }) {
        const when = expiresAt === null ? null : new Date(expiresAt);
        if (when !== null && Number.isNaN(when.getTime())) return { ok: false, status: 400, error: 'expiresAt must be an ISO date or null' };
        if (kind === 'grant') {
            const { rowCount } = await db.query(
                `UPDATE share_grants SET expires_at = $2 WHERE grant_id = $1 AND status = 'active'`, [id, when]);
            if (!rowCount) return { ok: false, status: 404, error: 'Active share not found' };
            await db.query(`UPDATE role_assignments SET expires_at = $2
                             WHERE resource_type = 'grant' AND resource_id = $1 AND status = 'active'`, [id, when]);
        } else if (kind === 'link') {
            const { rowCount } = await db.query(
                `UPDATE share_links SET expires_at = $2 WHERE link_id = $1 AND revoked_at IS NULL`, [id, when]);
            if (!rowCount) return { ok: false, status: 404, error: 'Active link not found' };
        } else {
            return { ok: false, status: 400, error: 'kind must be grant or link' };
        }
        log.log(`[SHARE-EXPIRY] ${kind} ${id} expiry → ${when ? when.toISOString() : 'none'} by ${actor}`);
        const endedNow = when !== null && when <= now();
        const sweepResult = endedNow ? await sweep({ apply: true, actor }) : null;
        return { ok: true, expiresAt: when ? when.toISOString() : null, endedNow, failed: sweepResult ? sweepResult.failed : 0 };
    }

    return { findExpired, sweep, changeExpiry };
}

module.exports = { createShareExpiry };
