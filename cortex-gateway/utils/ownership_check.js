'use strict';
/**
 * "Does this user own these nodes?" for the profile link (design 2026-12-15 §3.2b, D-68): the Permify `owner` relation on each
 * node, checked per node (one read of that node's own tuples, never every tuple of the user), for a bounded list of ids
 * (the caller caps it, config/user_person_link.json ownership_check_max_nodes). Each answer is cached under the user's
 * permission generation (`perm_gen:{user}`), so any access change (invalidateUserAccess) makes older answers unreachable at
 * once and the check is not repeated for every question. Only a positive answer is stored (a negative one is re-read, so a lost ownership is never delayed by the cache); a Redis error is a cache miss, and an unreadable generation skips the cache. A failed read rejects: it is never read as "not owned".
 */
const { permGenKey } = require('./access_invalidation');

const OWNERSHIP_CACHE_PREFIX = 'person_link_owner';
const CFG = require('../config/user_person_link.json');

function createOwnsNodes({ permify, redis, relation, ttlSeconds = CFG.ownership_cache_ttl_seconds, log = console }) {
    // Redis is only a cache: any Redis error is a miss (logged), never a failure. Only Permify errors reject.
    const cacheGet = async key => { try { return await redis.get(key); } catch (e) { log.error(`[${CFG.log_tag}] ownership cache read failed (miss): ${e.message}`); return null; } };
    const cacheSet = async key => { try { await redis.set(key, '1', 'EX', ttlSeconds); } catch (e) { log.error(`[${CFG.log_tag}] ownership cache write skipped: ${e.message}`); } };
    return async function ownsNodes(userId, nodeIds) {
        if (!permify.configured()) throw new Error('authorization service not configured');
        // The cache is keyed by the user's permission generation. If that cannot be read, the cache is skipped entirely
        // (no reads, no writes) and Permify decides: a stale generation must never serve or store an answer.
        // The generation must exist to key the cache. A user with no access change yet has none: create it (numeric and unique,
        // so INCR in invalidateUserAccess still works; NX so a concurrent bump is never overwritten; no TTL) and use what Redis
        // holds. If Redis cannot be read or written, the cache is skipped entirely and Permify decides.
        let gen = null;
        try {
            const key = permGenKey(userId);
            gen = await redis.get(key);
            if (!gen) {
                await redis.set(key, String(Date.now() * 1000 + Math.floor(Math.random() * 1000)), 'NX');
                gen = await redis.get(key);
            }
            gen = gen || null;
        } catch (e) { gen = null; log.error(`[${CFG.log_tag}] permission generation unavailable, cache skipped: ${e.message}`); }
        const useCache = gen !== null;
        const keyOf = id => `${OWNERSHIP_CACHE_PREFIX}:${userId}:${gen}:${id}`;
        const owned = [];
        await Promise.all([...new Set(nodeIds)].map(async id => {
            let isOwned = useCache && (await cacheGet(keyOf(id))) === '1';
            if (!isOwned) {
                const tuples = await permify.listNodeAccess(id);
                isOwned = tuples.some(t => t.relation === relation && t.subject && t.subject.type === 'user' && t.subject.id === String(userId));
                if (isOwned && useCache) await cacheSet(keyOf(id));   // only a positive answer is stored
            }
            if (isOwned) owned.push(id);
        }));
        return owned;
    };
}

module.exports = { createOwnsNodes, OWNERSHIP_CACHE_PREFIX };
