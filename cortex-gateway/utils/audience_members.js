'use strict';
/**
 * Who an access change affects, for cache invalidation (D-42 review 2, N5; review-checklist: "every access change
 * invalidates every affected person's cache"). A person is themselves; a group is each current member, and the
 * group's organization's permission version is bumped too. Used by every revoke path and the expiry sweep, so the
 * lookup exists once.
 *
 *   const a = await affectedByAudience(db, [{ type: 'user', id: 'u1' }, { type: 'group', id: '<uuid>' }]);
 *   // → { users: ['u1', 'gina', 'gus'], tenants: ['org_…'] }
 *   await invalidateAffected(redis, a, { extraTenants: [tenantId], log });   // never throws
 *
 * Resolve BEFORE committing the revoke (the lookup can fail; the revoke must not then leave caches stale).
 * group_id is a UUID: compared uncast so the primary key / index is used (code review 2026-12-10).
 */
const { invalidateUserAccess, permVersionKey } = require('./access_invalidation');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function affectedByAudience(db, audience) {
    const users = new Set();
    const groupIds = new Set();
    for (const a of audience || []) {
        if (!a || !a.id) continue;
        if (a.type === 'group') { if (UUID.test(String(a.id))) groupIds.add(String(a.id)); }
        else users.add(String(a.id));
    }
    const tenants = new Set();
    if (groupIds.size) {
        const ids = [...groupIds];
        const { rows: members } = await db.query(
            'SELECT DISTINCT user_sub FROM group_members WHERE group_id = ANY($1::uuid[]) AND user_sub IS NOT NULL', [ids]);
        for (const r of members) users.add(r.user_sub);
        const { rows: orgs } = await db.query('SELECT DISTINCT org_id FROM groups WHERE group_id = ANY($1::uuid[])', [ids]);
        for (const r of orgs) if (r.org_id) tenants.add(r.org_id);
    }
    return { users: [...users], tenants: [...tenants] };
}

/** Back-compatible: just the people. */
async function usersForAudience(db, audience) { return (await affectedByAudience(db, audience)).users; }

/**
 * Clear each affected person's cached allowlist and bump every affected organization's version (plus extraTenants).
 * Never throws: each step is attempted and failures are logged loudly, so one failure never skips the others.
 */
async function invalidateAffected(redis, affected, { extraTenants = [], log = console } = {}) {
    const users = (affected && affected.users) || [];
    const tenants = [...new Set([...((affected && affected.tenants) || []), ...extraTenants].filter(Boolean))];
    let ok = true;
    try { if (users.length) await invalidateUserAccess(redis, users); }
    catch (e) { ok = false; log.error(`[ACCESS-INVALIDATION] FAILED for ${users.length} user(s): ${e.message}`); }
    for (const t of tenants) {
        try { await redis.incr(permVersionKey(t)); }
        catch (e) { ok = false; log.error(`[ACCESS-INVALIDATION] FAILED perm_version ${t}: ${e.message}`); }
    }
    return ok;
}

module.exports = { affectedByAudience, usersForAudience, invalidateAffected };
