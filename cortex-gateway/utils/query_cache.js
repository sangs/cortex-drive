'use strict';
/**
 * /query answer cache (AP-22; answer-cache freshness design 2026-12-04 §2, D-32). Moved out of index.js.
 *
 * Key: qcache:{tenant}:{sha256(tenant:user:pv:pg:ev:evp:question[\0clarify])}
 *   pv  = perm_version:{tenant}       tenant-wide / org-wide / group share changes
 *   pg  = perm_gen:{user}             this user's access changed, in any tenant (utils/access_invalidation.js)
 *   ev  = entcat_version:{tenant}     sources added or removed in the tenant (AP-30)
 *   evp = entcat_version:PUBLIC       PUBLIC sources added or removed (every tenant sees them)
 * Any change to one of these makes every older entry unreachable at once; old entries simply expire (TTL backstop).
 *
 * Only standalone questions are cached (owner decision 2026-12-04, option B): a turn with conversation history never
 * reads or writes the cache, because its answer depends on that conversation. "History" = an earlier user turn
 * (utils/conversation_history.js, D-36): the UI's welcome greeting does not count.
 *
 * Reads and writes never fail a request: a Redis problem means "no caching", logged. If the version counters cannot
 * be read, the turn neither reads nor writes (an entry stored under an unknown version could be reached by mistake).
 */
const crypto = require('crypto');
const { permGenKey, permVersionKey } = require('./access_invalidation');
const { versionKey: catalogVersionKey, GLOBAL_CATALOG_TENANT } = require('./entity_catalog');
const { hasConversationHistory, USER_ROLE } = require('./conversation_history');

const QUERY_CACHE_KEY_PREFIX = 'qcache';
const QUERY_CACHE_SCAN_BATCH = 500;
const LOG_QUERY_CACHE = '[QUERY-CACHE]';
const CLARIFY_SEPARATOR = '\u0000';
const DEFAULT_VERSION = '0';
const DEFAULT_TTL_SECONDS = 6 * 3600;
// Largest single payload worth caching, so one huge graph can't crowd out the permission cache and guest-link
// registrations. Measured 2026-09-29: 10-240 KB typical.
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024;

const QUERY_CACHE_TTL_SECONDS = Number(process.env.QUERY_CACHE_TTL_SECONDS || DEFAULT_TTL_SECONDS);
const QUERY_CACHE_MAX_ENTRY_BYTES = Number(process.env.QUERY_CACHE_MAX_ENTRY_BYTES || DEFAULT_MAX_ENTRY_BYTES);

/** Redis keys of the four version counters, in key order. */
function versionKeys(tenantId, userId) {
    return [permVersionKey(tenantId), permGenKey(userId), catalogVersionKey(tenantId), catalogVersionKey(GLOBAL_CATALOG_TENANT)];
}

const ROUTING_CFG_V2 = 'v2';
// The answer logic's version (design 2026-12-15 §4.4, review N7): bump it whenever how an answer is built changes (this
// feature: direction-aware bridge answers, "my" resolution), so one deploy flushes older entries. The hash of
// config/bridge_direction.json joins it, so editing a phrasing or wording row does too. Boot check: must be a non-empty string.
const QUERY_CACHE_LOGIC_VERSION = '2026-12-15.direction-aware-bridges';
const logicVersion = () => {
    if (typeof QUERY_CACHE_LOGIC_VERSION !== 'string' || !QUERY_CACHE_LOGIC_VERSION) throw new Error('QUERY_CACHE_LOGIC_VERSION is missing');
    const cfgHash = crypto.createHash('sha256').update(JSON.stringify(require('../config/bridge_direction.json'))).digest('hex').slice(0, 8);
    return `${QUERY_CACHE_LOGIC_VERSION}.${cfgHash}`;
};
const LOGIC_VERSION = logicVersion();   // evaluated at load: a missing constant stops the gateway at boot

/** Option B: only a standalone question (no earlier user turn, D-36) may use the cache. */
function isCacheEligible({ history } = {}) {
    return !hasConversationHistory(history);
}

/** The question part of the key: as before (lower-cased, trimmed); a clarify choice changes the answer. */
function questionPart(question, clarifyChoice) {
    const q = String(question).toLowerCase().trim();
    return clarifyChoice ? `${q}${CLARIFY_SEPARATOR}${JSON.stringify(clarifyChoice)}` : q;
}

/**
 * Cache key — per tenant AND user (answers are permission-scoped and never shared), and per version of everything
 * that decides what this user may see.
 * @param {{tenantId: string, userId: string, question: string, clarifyChoice?: object,
 *          versions: {pv: string, pg: string, ev: string, evp: string}}} p
 */
function buildQueryCacheKey({ tenantId, userId, question, clarifyChoice = null, versions, routingCfg = ROUTING_CFG_V2 }) {
    if (!versions) throw new Error('buildQueryCacheKey: versions are required');
    const { pv, pg, ev, evp } = versions;
    const digest = crypto.createHash('sha256')
        // routingCfg (jev-wiring rev 3, B1): which router answered; 'v2' adds nothing, so existing keys stay valid.
        .update(`${tenantId}:${userId}:pv=${pv}:pg=${pg}:ev=${ev}:evp=${evp}:${routingCfg === ROUTING_CFG_V2 ? '' : `rc=${routingCfg}:`}lv=${LOGIC_VERSION}:${questionPart(question, clarifyChoice)}`)
        .digest('hex');
    return `${QUERY_CACHE_KEY_PREFIX}:${tenantId}:${digest}`;
}

/** Short, log-safe form of a cache key (tail of the digest). */
function shortCacheKey(key) {
    return key.slice(-8);
}

/**
 * Allowlist, not denylist: cache only a positively confirmed, grounded success. A turn with any tool failure, or with
 * no graph data at all, is never cached — "no data found" / "no bridge" is exactly what a transient outage looks like
 * (AP-22).
 */
function isCacheableResponse({ auditedAnswer, hadToolFailure, hasGraph }) {
    return Boolean(auditedAnswer) && !hadToolFailure && hasGraph;
}

/** Glob-escapes a value used inside a SCAN MATCH pattern. */
function escapeRedisGlob(value) {
    return String(value).replace(/[*?[\]\\]/g, '\\$&');
}

/**
 * @param {{store: object, versionStore: object, log?: object, ttlSeconds?: number, maxEntryBytes?: number}} deps
 *   store         Redis client holding qcache:* (may be a dedicated QUERY_CACHE_REDIS_URL client)
 *   versionStore  Redis client holding perm_version / perm_gen / entcat_version (the shared REDIS_URL client)
 */
function createQueryCache({ store, versionStore, log = console,
                            ttlSeconds = QUERY_CACHE_TTL_SECONDS, maxEntryBytes = QUERY_CACHE_MAX_ENTRY_BYTES }) {
    /** {pv, pg, ev, evp}, or null when the counters cannot be read (caller then skips the cache entirely). */
    async function readVersions(tenantId, userId) {
        try {
            const [pv, pg, ev, evp] = await versionStore.mget(...versionKeys(tenantId, userId));
            return { pv: pv || DEFAULT_VERSION, pg: pg || DEFAULT_VERSION, ev: ev || DEFAULT_VERSION, evp: evp || DEFAULT_VERSION };
        } catch (err) {
            log.warn(`${LOG_QUERY_CACHE} version read failed, cache skipped for this turn:`, err.message);
            return null;
        }
    }

    /** Key for this turn under the current versions, or null (versions unreadable). */
    async function keyFor({ tenantId, userId, question, clarifyChoice = null, routingCfg = ROUTING_CFG_V2 }) {
        const versions = await readVersions(tenantId, userId);
        return versions ? buildQueryCacheKey({ tenantId, userId, question, clarifyChoice, versions, routingCfg }) : null;
    }

    async function get(key) {
        try {
            const raw = await store.get(key);
            return raw ? JSON.parse(raw) : null;
        } catch (err) {
            log.warn(`${LOG_QUERY_CACHE} read failed, treating as miss (key …${shortCacheKey(key)}):`, err.message);
            return null;
        }
    }

    async function set(key, payload) {
        const serialized = JSON.stringify(payload);
        const bytes = Buffer.byteLength(serialized);
        if (bytes > maxEntryBytes) {
            log.log(`${LOG_QUERY_CACHE} NOT stored — ${bytes} bytes exceeds QUERY_CACHE_MAX_ENTRY_BYTES (key …${shortCacheKey(key)})`);
            return false;
        }
        try {
            await store.set(key, serialized, 'EX', ttlSeconds);
            log.log(`${LOG_QUERY_CACHE} stored — ${bytes} bytes (key …${shortCacheKey(key)})`);
            return true;
        } catch (err) {
            log.warn(`${LOG_QUERY_CACHE} write failed (non-fatal, key …${shortCacheKey(key)}):`, err.message);
            return false;
        }
    }

    /** Deletes entries. Returns the number removed. Throws on Redis failure. */
    async function del(...keys) {
        const list = keys.filter(Boolean);
        return list.length ? store.del(...list) : 0;
    }

    /** Removes every cached answer of one tenant, across all gateway instances. Throws on Redis failure. */
    async function flushTenant(tenantId) {
        const pattern = `${QUERY_CACHE_KEY_PREFIX}:${escapeRedisGlob(tenantId)}:*`;
        let cursor = '0';
        let removed = 0;
        do {
            const [next, keys] = await store.scan(cursor, 'MATCH', pattern, 'COUNT', QUERY_CACHE_SCAN_BATCH);
            cursor = next;
            if (keys.length) removed += await store.unlink(...keys);
        } while (cursor !== '0');
        return removed;
    }

    /**
     * Keys a saved conversation could have produced, under the asker's current versions. With option B only the
     * conversation's first question (no history) was ever cached. Used when the conversation is deleted (design §2.8).
     */
    async function keysForConversation({ tenantId, userId, messages, routingCfg = ROUTING_CFG_V2 }) {
        const first = (messages || []).find(m => m && m.role === USER_ROLE && typeof m.content === 'string' && m.content.trim());
        if (!first) return [];
        const key = await keyFor({ tenantId, userId, question: first.content, routingCfg });
        return key ? [key] : [];
    }

    return { readVersions, keyFor, get, set, del, flushTenant, keysForConversation };
}

module.exports = { ROUTING_CFG_V2, QUERY_CACHE_LOGIC_VERSION, LOGIC_VERSION, logicVersion,
    createQueryCache, buildQueryCacheKey, versionKeys, isCacheEligible, isCacheableResponse, shortCacheKey,
    QUERY_CACHE_KEY_PREFIX, QUERY_CACHE_TTL_SECONDS, QUERY_CACHE_MAX_ENTRY_BYTES, LOG_QUERY_CACHE,
};
