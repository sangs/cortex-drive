'use strict';
/**
 * Fixed-window counters (the pattern the guest "linkexpand" limit has always used), as reusable functions.
 *  - hitFixedWindow(redis, prefix, limit): one atomic Redis INCR+EXPIRE (a Lua script, so a crash between the two
 *    can never leave a counter without a TTL). Redis is shared by the fleet, so the limit holds across instances.
 *    A Redis failure throws.
 *  - createResilientLimiter({ redis }): what guest routes use. Redis not ready (cold start, enableOfflineQueue:false)
 *    is waited for briefly; if it stays down or errors, a per-instance in-memory window takes over and the outage is
 *    logged loudly (rate-limited log). A Redis blip never refuses every guest link (retro review 2026-12-15).
 */
const WINDOW_SECONDS = 60;
const KEY_TTL_SECONDS = 120;   // a little over the window so a late increment never outlives its key
const READY_WAIT_MS = 500;
const FALLBACK_LOG_EVERY_MS = 30000;
const MEMORY_MAX_KEYS = 20000;
const INCR_WITH_TTL_LUA = `local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return c`;

const windowOf = now => Math.floor(now / (WINDOW_SECONDS * 1000));

/** Count one hit for `keyPrefix` in the current minute. Returns { allowed, count }. */
async function hitFixedWindow(redis, keyPrefix, limit, now = Date.now()) {
    const key = `${keyPrefix}:${windowOf(now)}`;
    const count = typeof redis.eval === 'function'
        ? Number(await redis.eval(INCR_WITH_TTL_LUA, 1, key, KEY_TTL_SECONDS))
        : await (async () => { const c = await redis.incr(key); if (c === 1) await redis.expire(key, KEY_TTL_SECONDS); return c; })();   // test doubles only
    return { allowed: count <= limit, count };
}

/** Resolves true once the client is usable, false after waitMs. Clients without a status (test doubles) are ready. */
function waitUntilReady(redis, waitMs = READY_WAIT_MS) {
    if (!redis || redis.status === undefined || redis.status === 'ready') return Promise.resolve(true);
    return new Promise(resolve => {
        const done = ok => { clearTimeout(timer); if (redis.off) redis.off('ready', onReady); resolve(ok); };
        const onReady = () => done(true);
        const timer = setTimeout(() => done(false), waitMs);
        if (redis.once) redis.once('ready', onReady);
    });
}

function createResilientLimiter({ redis, log = console, now = Date.now, readyWaitMs = READY_WAIT_MS }) {
    const memory = new Map();   // `${prefix}:${window}` → count, this instance only
    let lastLogged = 0;
    function memoryHit(prefix, limit) {
        const w = windowOf(now());
        if (memory.size > MEMORY_MAX_KEYS) for (const k of memory.keys()) if (!k.endsWith(`:${w}`)) memory.delete(k);
        if (memory.size > MEMORY_MAX_KEYS) memory.clear();   // still too many live keys (attack): reset rather than grow
        const key = `${prefix}:${w}`;
        const count = (memory.get(key) || 0) + 1;
        memory.set(key, count);
        return { allowed: count <= limit, count, fallback: true };
    }
    // Wait for Redis only at cold start / the first moment of an outage. Once a wait has failed, `down` stays set (no
    // waiting, no listener per call) until the client says 'ready' again; one shared wait serves concurrent callers.
    let down = false;
    let pendingWait = null;
    if (redis && typeof redis.on === 'function') redis.on('ready', () => { down = false; });
    const isReady = () => !redis || redis.status === undefined || redis.status === 'ready';
    async function redisUsable() {
        if (isReady()) { down = false; return true; }
        if (down) return false;
        pendingWait = pendingWait || waitUntilReady(redis, readyWaitMs).finally(() => { pendingWait = null; });
        const ready = await pendingWait;
        if (!ready) down = true;
        return ready;
    }
    /** @returns {{allowed:boolean,count:number,fallback?:boolean}} */
    async function hit(prefix, limit) {
        try {
            if (await redisUsable()) return await hitFixedWindow(redis, prefix, limit, now());
            throw new Error(`redis not ready (status ${redis.status})`);
        } catch (err) {
            if (now() - lastLogged > FALLBACK_LOG_EVERY_MS) {
                lastLogged = now();
                log.error('[RATE-LIMIT] Redis unavailable; using the per-instance in-memory limiter (limits are per instance until it is back):', err.message);
            }
            return memoryHit(prefix, limit);
        }
    }
    return { hit };
}

module.exports = { hitFixedWindow, createResilientLimiter, waitUntilReady, WINDOW_SECONDS, KEY_TTL_SECONDS, INCR_WITH_TTL_LUA };
