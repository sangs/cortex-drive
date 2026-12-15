'use strict';
/**
 * Fixed-window counter on Redis (the pattern the guest "linkexpand" limit has always used), as one reusable function.
 * Redis is shared by the fleet, so the limit holds across instances. A Redis failure throws: callers decide
 * (guest routes fail closed with a loud log, see utils/guest_link_guard.js).
 */
const WINDOW_SECONDS = 60;
const KEY_TTL_SECONDS = 120;   // a little over the window so a late increment never outlives its key

/** Count one hit for `key` in the current minute. Returns { allowed, count }. */
async function hitFixedWindow(redis, keyPrefix, limit, now = Date.now()) {
    const window = Math.floor(now / (WINDOW_SECONDS * 1000));
    const key = `${keyPrefix}:${window}`;
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, KEY_TTL_SECONDS);
    return { allowed: count <= limit, count };
}

module.exports = { hitFixedWindow, WINDOW_SECONDS, KEY_TTL_SECONDS };
