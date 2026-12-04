'use strict';
/**
 * "This user's access changed" — the one place that says so (answer-cache freshness design 2026-12-04 §2.3, D-32).
 *
 * Every route that grants, revokes, transfers or removes access for a user calls invalidateUserAccess(). It
 *   1. deletes the user's cached Permify allowlist (`perm:{sub}`, 300 s cache read by resolveAndCachePermissions), and
 *   2. bumps the user's own generation counter (`perm_gen:{sub}`), which is part of every /query cache key
 *      (utils/query_cache.js). Any answer cached before the change is then unreachable at once, fleet-wide.
 *
 * Why a per-user counter and not only `perm_version:{tenant}`: a person share bumps the SHARER's tenant counter, but a
 * recipient in another organization caches answers under their own tenant (design §1.2). The user counter follows the
 * user, whichever tenant made the change.
 *
 * tests/verify_query_cache.js fails if `perm:` keys are deleted anywhere else.
 */
const PERM_CACHE_PREFIX = 'perm';
const PERM_GEN_PREFIX = 'perm_gen';
const PERM_VERSION_PREFIX = 'perm_version';

const permCacheKey = sub => `${PERM_CACHE_PREFIX}:${sub}`;
const permGenKey = sub => `${PERM_GEN_PREFIX}:${sub}`;
const permVersionKey = tenantId => `${PERM_VERSION_PREFIX}:${tenantId}`;

/**
 * @param {{del: Function, incr: Function}} redis
 * @param {string[]} subs  users whose access changed (falsy and duplicate values are ignored)
 * @param {{extraKeys?: string[]}} [opts]  other per-user keys to delete in the same call (e.g. org_memberships:{sub})
 */
async function invalidateUserAccess(redis, subs, { extraKeys = [] } = {}) {
    const users = [...new Set((subs || []).filter(Boolean))];
    if (!users.length && !extraKeys.length) return;
    await redis.del(...users.map(permCacheKey), ...extraKeys);
    for (const sub of users) await redis.incr(permGenKey(sub));
}

module.exports = { invalidateUserAccess, permCacheKey, permGenKey, permVersionKey,
                   PERM_CACHE_PREFIX, PERM_GEN_PREFIX, PERM_VERSION_PREFIX };
