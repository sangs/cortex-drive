'use strict';
/**
 * "Does this user own these nodes?" for the profile link (design 2026-12-15 §3.2b, D-68): the Permify `owner` relation on each
 * node, checked per node (one read of that node's own tuples, never every tuple of the user), for a bounded list of ids
 * (the caller caps it, config/user_person_link.json ownership_check_max_nodes). Each answer is cached under the user's
 * permission generation (`perm_gen:{user}`), so any access change (invalidateUserAccess) makes older answers unreachable at
 * once and the check is not repeated for every question. A failed read rejects: it is never read as "not owned".
 */
const { permGenKey } = require('./access_invalidation');

const OWNERSHIP_CACHE_PREFIX = 'person_link_owner';
const OWNERSHIP_CACHE_TTL_SECONDS = 300;

function createOwnsNodes({ permify, redis, relation, ttlSeconds = OWNERSHIP_CACHE_TTL_SECONDS }) {
    return async function ownsNodes(userId, nodeIds) {
        if (!permify.configured()) throw new Error('authorization service not configured');
        const gen = (await redis.get(permGenKey(userId))) || '0';
        const keyOf = id => `${OWNERSHIP_CACHE_PREFIX}:${userId}:${gen}:${id}`;
        const owned = [];
        await Promise.all([...new Set(nodeIds)].map(async id => {
            const cached = await redis.get(keyOf(id));
            let isOwned;
            if (cached === '1' || cached === '0') isOwned = cached === '1';
            else {
                const tuples = await permify.listNodeAccess(id);
                isOwned = tuples.some(t => t.relation === relation && t.subject && t.subject.type === 'user' && t.subject.id === String(userId));
                await redis.set(keyOf(id), isOwned ? '1' : '0', 'EX', ttlSeconds);
            }
            if (isOwned) owned.push(id);
        }));
        return owned;
    };
}

module.exports = { createOwnsNodes, OWNERSHIP_CACHE_PREFIX };
