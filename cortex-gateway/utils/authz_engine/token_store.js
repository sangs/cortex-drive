'use strict';
/**
 * ZedToken store (design section 6). Tokens are opaque: never compared, never merged. Rules that keep them from regressing:
 *  - ONLY engine writes record a token, and only while holding the write mutex (record is an atomic Lua check of lock ownership + set).
 *  - A check never seeds. The one exception: a fully_consistent read while degraded may seed, under the mutex, and only if the
 *    store is still degraded after the mutex is held (no write recorded a newer token in between).
 *  - The mutex has a TTL longer than the per-call gRPC deadline, is renewed before every batch, and is released by an atomic Lua
 *    compare-and-delete, so a slow holder can never delete a successor's lock.
 * A failed record never fails a write that already succeeded: the key is deleted, degraded is set, reads fall back to
 * fully_consistent. With no Redis client (scripts, tests) an in-process store is used ONLY when explicitly allowed.
 */
const crypto = require('crypto');
const cfg = require('../../config/authz_engine.json');
const { AuthzError, CODES } = require('./errors');

const C = cfg.consistency;
const tokenKey = () => C.token_key.replace('{authz_tenant}', cfg.authz_tenant);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LUA_RELEASE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
const LUA_RENEW = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
// Seed: owner of the lock AND the shared degraded key still present, then set the token and clear degraded, all in one script.
const LUA_SEED = "if redis.call('get', KEYS[1]) == ARGV[1] and redis.call('exists', KEYS[2]) == 1 then redis.call('set', KEYS[3], ARGV[2]) redis.call('del', KEYS[2]) return 1 else return 0 end";
const LUA_RECORD = "if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('set', KEYS[2], ARGV[2]) return 1 else return 0 end";

function memoryRedis() {   // the subset of ioredis used below, incl. the three scripts
  const m = new Map();
  const live = (k) => { const e = m.get(k); if (e && e.exp && e.exp < Date.now()) { m.delete(k); return undefined; } return e; };
  const self = {
    async get(k) { const e = live(k); return e ? e.v : null; },
    async set(k, v, ...args) {
      const nx = args.includes('NX');
      const px = args.includes('PX') ? Number(args[args.indexOf('PX') + 1]) : (args.includes('EX') ? Number(args[args.indexOf('EX') + 1]) * 1000 : 0);
      if (nx && live(k)) return null;
      m.set(k, { v: String(v), exp: px ? Date.now() + px : 0 });
      return 'OK';
    },
    async del(k) { return m.delete(k) ? 1 : 0; },
    async eval(script, _n, ...a) {
      if (script === LUA_RELEASE) return (await self.get(a[0])) === a[1] ? self.del(a[0]) : 0;
      if (script === LUA_RENEW) { const e = live(a[0]); if (e && e.v === a[1]) { e.exp = Date.now() + Number(a[2]); return 1; } return 0; }
      if (script === LUA_RECORD) { if ((await self.get(a[0])) === a[2]) { await self.set(a[1], a[3]); return 1; } return 0; }
      if (script === LUA_SEED) { if ((await self.get(a[0])) === a[3] && (await self.get(a[1])) !== null) { await self.set(a[2], a[4]); await self.del(a[1]); return 1; } return 0; }
      throw new Error('memoryRedis: unknown script');
    },
  };
  return self;
}

function createTokenStore({ redis, log = console } = {}) {
  const r = redis || memoryRedis();
  // staleOwed: a write SUCCEEDED but its token was not recorded, so the token in Redis may be OLDER than the data. Deleting it is owed until the
  // delete succeeds (a later mark, clear or read never discharges it). Set ONLY by a failed record() after a write; a failed READ never sets it
  // (no write happened, the stored token is valid). While owed, read() returns no token, so every read is fully_consistent.
  let staleOwed = false;
  let pushTimer = null;
  let pushDelay = 0;

  /** Discharge the owed delete, then (best effort) set the shared degraded key so a fully_consistent read can re-seed a token. */
  async function settle() {
    if (!staleOwed) return true;
    try { await r.del(tokenKey()); } catch (_) { return false; }
    staleOwed = false;
    try { await r.set(C.degraded_key, '1', 'EX', C.degraded_ttl_s); } catch (_) { /* the token is gone: reads are fully_consistent anyway */ }
    return true;
  }
  /** Retry settle() with backoff (config consistency.degraded_push) until Redis answers; unref'd, so it never keeps a process alive. */
  function schedulePush() {
    if (pushTimer || !staleOwed) return;
    const P = C.degraded_push;
    pushDelay = Math.min(pushDelay ? pushDelay * P.factor : P.initial_ms, P.max_ms);
    pushTimer = setTimeout(async () => {
      pushTimer = null;
      if (await settle()) { pushDelay = 0; return; }
      schedulePush();
    }, pushDelay);
    if (pushTimer.unref) pushTimer.unref();
  }
  /** `staleToken: true` only from record() after a write. A plain mark (engine refused the recorded token) just sets the shared key. */
  async function markDegraded(reason, { staleToken = false } = {}) {
    log.error(`[AUTHZ-TOKEN] degraded: ${reason}`);
    if (staleToken) staleOwed = true;
    if (staleOwed) { if (!(await settle())) schedulePush(); return; }
    try { await r.set(C.degraded_key, '1', 'EX', C.degraded_ttl_s); } catch (_) { /* transient: Redis down means isDegraded() is true everywhere anyway */ }
  }
  /** Redis is the truth when it answers (key present = degraded). Unreachable = degraded. An owed stale-token delete is retried here too. */
  async function isDegraded() {
    if (staleOwed) { await settle(); return true; }
    try { return !!(await r.get(C.degraded_key)); } catch (_) { return true; }
  }
  async function clearDegraded() {
    try { await r.del(C.degraded_key); } catch (_) { /* nothing to clear */ }
  }
  /** True while a write's token could not be stored and the stale one could not be removed (the caller must surface it). */
  const hasOwedStaleDelete = () => staleOwed;
  /** The newest token, or null when none is usable (reads then use fully_consistent and are not cached). */
  async function read() {
    if (staleOwed && !(await settle())) return null;   // never serve a token that may predate a write
    try { return (await r.get(tokenKey())) || null; } catch (e) { log.error(`[AUTHZ-TOKEN] read failed: ${e.message}`); return null; }
  }

  /** Run fn(lock) holding the write mutex. lock = { renew(), record(token) }. Throws AUTHZ_WRITE_LOCK_TIMEOUT if not had in time. */
  async function withWriteLock(fn) {
    const owner = crypto.randomBytes(8).toString('hex');
    const deadline = Date.now() + C.write_lock_wait_ms;
    for (;;) {
      let got = null;
      try { got = await r.set(C.write_lock_key, owner, 'PX', C.write_lock_ttl_ms, 'NX'); }
      catch (e) { throw new AuthzError(CODES.UNAVAILABLE, `write lock store unavailable: ${e.message}`); }
      if (got) break;
      if (Date.now() >= deadline) throw new AuthzError(CODES.WRITE_LOCK_TIMEOUT, `no write lock within ${C.write_lock_wait_ms} ms`);
      await sleep(C.write_lock_poll_ms);
    }
    const lock = {
      async renew() {
        let ok = 0;
        try { ok = await r.eval(LUA_RENEW, 1, C.write_lock_key, owner, String(C.write_lock_ttl_ms)); } catch (e) { throw new AuthzError(CODES.UNAVAILABLE, `lock renew failed: ${e.message}`); }
        if (!ok) throw new AuthzError(CODES.WRITE_LOCK_TIMEOUT, 'the write lock was lost before the next batch');
      },
      /** Record a token returned by a write we made. Never throws (the write happened); a lost lock or Redis error degrades instead. */
      async record(token) {
        if (!token) { await markDegraded('engine returned no token', { staleToken: true }); return false; }
        try {
          if (await r.eval(LUA_RECORD, 2, C.write_lock_key, tokenKey(), owner, token)) { staleOwed = false; await clearDegraded(); return true; }
          log.error('[AUTHZ-TOKEN] lost: write lock no longer owned; token not recorded');
          try { await r.del(tokenKey()); } catch (_) { /* a stale older token must not outlive a lost record */ }
        } catch (e) {
          log.error('[AUTHZ-TOKEN] lost: could not record token:', e.message);
          try { await r.del(tokenKey()); } catch (_) { /* best effort */ }
        }
        await markDegraded('record failed', { staleToken: true });
        return false;
      },
    };
    try { return await fn(lock); }
    finally { try { await r.eval(LUA_RELEASE, 1, C.write_lock_key, owner); } catch (_) { /* the TTL frees it */ } }
  }

  /**
   * Best-effort seed from the checked_at of a FULLY CONSISTENT read made while degraded. One attempt at the lock (single SET NX, never
   * waits: a busy lock means a write is about to record a newer token), then ONE script decides "still degraded" from the shared Redis
   * degraded key and sets the token. No process-local flag is consulted. Every error is logged and swallowed: the check SpiceDB already
   * answered must never fail because of Redis.
   */
  async function seedWhileDegraded(token) {
    if (!token) return false;
    const owner = crypto.randomBytes(8).toString('hex');
    try {
      if (!(await r.get(C.degraded_key))) return false;   // recovered already: no lock, no write
      if (!(await r.set(C.write_lock_key, owner, 'PX', C.write_lock_ttl_ms, 'NX'))) return false;
      try {
        const done = await r.eval(LUA_SEED, 3, C.write_lock_key, C.degraded_key, tokenKey(), owner, token);
        return !!done;
      } finally { try { await r.eval(LUA_RELEASE, 1, C.write_lock_key, owner); } catch (_) { /* the TTL frees it */ } }
    } catch (e) { log.error('[AUTHZ-TOKEN] seed skipped:', e.message); return false; }
  }
  return { read, withWriteLock, seedWhileDegraded, markDegraded, isDegraded, clearDegraded, hasOwedStaleDelete };
}

module.exports = { createTokenStore, memoryRedis, tokenKey };
