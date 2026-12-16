'use strict';
/**
 * ZedToken store (design section 6). Tokens are opaque: never compared, never merged. Monotonicity comes from a Redis
 * mutex held across "engine write + record token". Redis loss or a failed record never fails a write that already
 * succeeded: the key is deleted, the degraded flag is set, and reads fall back to fully_consistent until a fully
 * consistent check re-seeds the key. With no Redis client (scripts, tests) an in-process store is used.
 */
const crypto = require('crypto');
const cfg = require('../../config/authz_engine.json');
const { AuthzError, CODES } = require('./errors');

const C = cfg.consistency;
const tokenKey = () => C.token_key.replace('{authz_tenant}', cfg.authz_tenant);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function memoryRedis() {   // the subset of ioredis used below
  const m = new Map();
  const live = (k) => { const e = m.get(k); if (e && e.exp && e.exp < Date.now()) { m.delete(k); return undefined; } return e; };
  return {
    async get(k) { const e = live(k); return e ? e.v : null; },
    async set(k, v, ...args) {
      const nx = args.includes('NX');
      const px = args.includes('PX') ? Number(args[args.indexOf('PX') + 1]) : (args.includes('EX') ? Number(args[args.indexOf('EX') + 1]) * 1000 : 0);
      if (nx && live(k)) return null;
      m.set(k, { v: String(v), exp: px ? Date.now() + px : 0 });
      return 'OK';
    },
    async del(k) { return m.delete(k) ? 1 : 0; },
  };
}

function createTokenStore({ redis, log = console } = {}) {
  const r = redis || memoryRedis();
  let degradedLocal = false;   // process-local mirror: still true if Redis itself is the thing that failed

  async function markDegraded(reason) {
    degradedLocal = true;
    log.error(`[AUTHZ-TOKEN] degraded: ${reason}`);
    try { await r.set(C.degraded_key, '1', 'EX', C.degraded_ttl_s); } catch (_) { /* Redis down: the local flag holds */ }
  }
  async function isDegraded() {
    try { if (await r.get(C.degraded_key)) return true; } catch (_) { return true; }
    return degradedLocal;
  }
  async function clearDegraded() {
    degradedLocal = false;
    try { await r.del(C.degraded_key); } catch (_) { /* nothing to clear */ }
  }

  /** The newest token, or null when none is usable (reads then use fully_consistent and are not cached). */
  async function read() {
    try { return (await r.get(tokenKey())) || null; } catch (e) { await markDegraded(`read failed: ${e.message}`); return null; }
  }
  /** Record a token returned by an engine write. Never throws (the write already happened). */
  async function record(token) {
    if (!token) { await markDegraded('engine returned no token'); return false; }
    try { await r.set(tokenKey(), token); return true; }
    catch (e) {
      log.error('[AUTHZ-TOKEN] lost: could not record token:', e.message);
      try { await r.del(tokenKey()); } catch (_) { /* best effort */ }
      await markDegraded('record failed');
      return false;
    }
  }
  /** Re-seed from a fully consistent check's checked_at, then leave degraded mode. */
  async function seed(token) {
    if (!token) return false;
    const ok = await record(token);
    if (ok) await clearDegraded();
    return ok;
  }
  /** Run fn holding the write mutex; throws AUTHZ_WRITE_LOCK_TIMEOUT when it cannot be had in time (caller retries). */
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
    try { return await fn(); }
    finally {
      try { if ((await r.get(C.write_lock_key)) === owner) await r.del(C.write_lock_key); } catch (_) { /* TTL frees it */ }
    }
  }
  return { read, record, seed, withWriteLock, markDegraded, isDegraded, clearDegraded };
}

module.exports = { createTokenStore, memoryRedis, tokenKey };
