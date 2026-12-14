'use strict';
/**
 * Daily input-token budget for System One (B4, jev-wiring §3.2). Redis counter system1:tokens:{UTC date}, expires
 * after 2 days. reserve() refuses at the budget; callers treat an unreadable counter as "do not spend".
 */
const KEY_PREFIX = 'system1:tokens';
const TTL_SECONDS = 2 * 24 * 3600;
const dayKey = (now = new Date()) => `${KEY_PREFIX}:${now.toISOString().slice(0, 10)}`;

function createSystemOneBudget({ redis, limit, now = () => new Date() }) {
    return {
        /** Atomic reserve: INCRBY first; above the limit → give it back and refuse (no check-then-act race). */
        async reserve(tokens) {
            const n = Math.max(1, Math.ceil(Number(tokens) || 0));
            const k = dayKey(now());
            const total = await redis.incrby(k, n);
            await redis.expire(k, TTL_SECONDS);
            if (total > limit) { await redis.decrby(k, n); return false; }
            return true;
        },
        /** Settle to billed tokens (positive or negative delta). */
        async adjust(delta) {
            const d = Math.round(Number(delta) || 0);
            if (d) await redis.incrby(dayKey(now()), d);
        },
    };
}
module.exports = { createSystemOneBudget, dayKey };
