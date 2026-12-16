'use strict';
/**
 * "Does this user own these nodes?" for the profile link (design 2026-12-15 §3.2b, D-68): the Permify `owner` relation on each
 * node, checked per node (one read of that node's own tuples, never every tuple of the user), for a bounded list of ids
 * (the caller caps it, config/user_person_link.json ownership_check_max_nodes). Each answer is cached under the user's
 * permission generation (`perm_gen:{user}`), so any access change (invalidateUserAccess) makes older answers unreachable at
 * once and the check is not repeated for every question. Only a positive answer is cached; a Redis error is a cache miss. A failed read rejects: it is never read as "not owned".
 */
const { permGenKey } = require('./access_invalidation');

const OWNERSHIP_CACHE_PREFIX = 'person_link_owner';
const CFG = require('../config/user_person_link.json');

function createOwnsNodes({ permify, redis, relation, ttlSeconds = CFG.ownership_cache_ttl_seconds, log = console }) {
    // Redis is only a cache: any Redis error is a miss (logged), never a failure. Only Permify errors reject.
    const cacheGet = async key => { try { return await redis.get(key); } catch (e) { log.error(`[PERSON-LINK] ownership cache read failed (miss): ${e.message}`); return null; } };
    const cacheSet = async key => { try { await redis.set(key, '1', 'EX', ttlSeconds); } catch (e) { log.error(`[PERSON-LINK] ownership cache write skipped: ${e.message}`); } };
    return async function ownsNodes(userId, nodeIds) {
        if (!permify.configured()) throw new Error('authorization service not configured');
        const gen = (await cacheGet(permGenKey(userId))) || '0';
        const keyOf = id => `${OWNERSHIP_CACHE_PREFIX}:${userId}:${gen}:${id}`;
        const owned = [];
        await Promise.all([...new Set(nodeIds)].map(async id => {
            let isOwned = (await cacheGet(keyOf(id))) === '1';
            if (!isOwned) {
                const tuples = await permify.listNodeAccess(id);
                isOwned = tuples.some(t => t.relation === relation && t.subject && t.subject.type === 'user' && t.subject.id === String(userId));
                if (isOwned) await cacheSet(keyOf(id));   // only a positive answer is cached: losing ownership is never delayed by the cache
            }
            if (isOwned) owned.push(id);
        }));
        return owned;
    };
}

module.exports = { createOwnsNodes, OWNERSHIP_CACHE_PREFIX };
