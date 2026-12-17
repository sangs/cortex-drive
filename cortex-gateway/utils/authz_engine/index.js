'use strict';
/**
 * Authorization engine adapter: the ONLY module the gateway, scripts and tests use to read or write authorization data
 * (guard test: tests/verify_authz_engine_guard.js). Design: documents/security/spicedb-migration-design-2026-12-16.md section 5.
 *
 * AUTHZ_ENGINE_MODE (config/authz_engine.json "modes"):
 *   permify  (default) Permify answers reads AND writes; behaviour is exactly the pre-migration behaviour (P3).
 *   spicedb  SpiceDB only (typed gRPC, ZedTokens). Used by tests and local runs until P4+.
 *   dual_write | shadow_read | spicedb_primary are reserved for P4-P7 and refused loudly until implemented.
 * An unknown mode throws AUTHZ_BAD_MODE: nothing falls back silently.
 */
const cfg = require('../../config/authz_engine.json');
const B = require('./builders');
const { AuthzError, CODES } = require('./errors');
const { createTokenStore } = require('./token_store');

const MAX_ANCESTOR_DEPTH = 12;   // parent chains are short (item > document > part); the cap stops a cycle
const ANCESTOR_DEPTH_EXCEEDED = 'ANCESTOR_DEPTH_EXCEEDED';   // err.code; mapped to a 409 in config/user_errors.json

let _store = null;
let _spicedb = null;
let _permify = null;
let _override = null;   // tests: a fake backend

let _shared = false;   // true once init() gave us the shared (Redis) store
function tokenStore() { return (_store = _store || createTokenStore()); }
/** Wire the shared Redis client (gateway startup) so ZedTokens are shared fleet-wide; optional elsewhere. */
function init({ redis, log } = {}) {
  if (!redis) throw new AuthzError(CODES.NOT_CONFIGURED, 'init() needs the shared Redis client');
  _store = createTokenStore({ redis, log }); _shared = true; _spicedb = null; _initError = null;
}

let _initError = null;   // initFromEnv could not build the store; rethrown by runScript's try and by engine(), never an uncaught top-level throw
let _ownRedis = null;   // the client initFromEnv created (closed by close())
/** Scripts: in spicedb mode build the shared token store from REDIS_URL (required: no localhost default); a no-op otherwise or when init()
 *  already ran. Returns the Redis client or null. A missing REDIS_URL does NOT throw here: the error is DEFERRED to the first engine use and
 *  to runScript (same in the Python port), so a script that never touches the engine still starts and one that does fails with its own tag. */
function initFromEnv() {
  if (_shared || mode() !== 'spicedb') return null;
  const rc = cfg.redis_client;
  const url = process.env[rc.url_env];
  if (!url) { _initError = new AuthzError(CODES.NOT_CONFIGURED, `spicedb mode needs ${rc.url_env} for the shared ZedToken store`); return null; }
  const Redis = require('ioredis');
  const redis = new Redis(url, { maxRetriesPerRequest: rc.max_retries_per_request, connectTimeout: rc.connect_timeout_ms, commandTimeout: rc.command_timeout_ms });
  redis.on('error', (e) => console.error('[AUTHZ-TOKEN] redis error:', e.message));   // an unhandled 'error' event would crash the process
  init({ redis });
  _ownRedis = redis;
  return redis;
}
/** Close what initFromEnv opened. Safe to call always. */
async function close() {
  const r = _ownRedis; _ownRedis = null;
  if (r) { try { await r.quit(); } catch (_) { r.disconnect(); } }
}
/**
 * Run a script's main(). Exit code: process.exitCode after main, 1 on a thrown error (logged with `tag`); once failed it stays 1 even if a
 * late async step sets exitCode again. Closes the adapter's Redis and every `closers` entry (the script's own handles, e.g. the db pool) in a
 * finally, then sets process.exitCode and lets output drain; an unref'd timer (config script_exit_grace_ms) ends a process a stray handle
 * would keep alive. runScript RETURNS: nothing after it in a script may assume the process is already gone.
 */
async function runScript(main, tag, { closers = [] } = {}) {
  let code = 0;
  try { if (_initError) throw _initError; await main(); code = process.exitCode || 0; }
  catch (e) { console.error(`${tag} FAILED:`, e.message); code = 1; }
  finally {
    for (const c of [close, ...closers]) { try { await c(); } catch (e) { console.error(`${tag} close failed:`, e.message); } }
  }
  process.exitCode = code;
  if (code) process.on('exit', () => { process.exitCode = code; });   // a late handler cannot turn a failure into success
  setTimeout(() => process.exit(code), cfg.script_exit_grace_ms).unref();
}

/** Env-only check (never builds an engine): is the active mode's endpoint set? */
function configured() {
  if (_override) return _override.configured();
  return !!process.env[mode() === 'spicedb' ? cfg.env.spicedb_endpoint : cfg.env.permify_url];
}

function mode(env = process.env) {
  const m = env[cfg.env.mode] || cfg.modes.default;
  if (cfg.modes.implemented.includes(m)) return m;
  if (cfg.modes.reserved.includes(m)) throw new AuthzError(CODES.BAD_MODE, `${cfg.env.mode}=${m} is reserved for a later migration phase`);
  throw new AuthzError(CODES.BAD_MODE, `${cfg.env.mode}=${m} is not one of ${cfg.modes.implemented.join(', ')}`);
}
function engine() {
  if (_override) return _override;
  if (mode() === 'spicedb') {
    if (_initError) throw _initError;
    // ZedTokens must be shared fleet-wide; a per-process store would let one instance read older than another's write.
    if (!_shared && process.env[cfg.env.local_token_store] !== '1') {
      throw new AuthzError(CODES.NOT_CONFIGURED, `spicedb mode needs authz_engine.init({ redis }) at startup (or ${cfg.env.local_token_store}=1 for local runs and tests)`);
    }
    // The per-process store is for local runs only: on Cloud Run it would let one instance read older than another's write (AP-31).
    if (!_shared && cfg.managed_runtime_env.some((n) => process.env[n])) {
      throw new AuthzError(CODES.NOT_CONFIGURED, `${cfg.env.local_token_store}=1 is refused on a managed runtime (${cfg.managed_runtime_env.join('/')} is set)`);
    }
  }
  if (mode() === 'spicedb') return (_spicedb = _spicedb || require('./spicedb').create({ tokenStore: tokenStore() }));
  return (_permify = _permify || require('./permify'));
}
/** Tests only: forget the shared store and any deferred init error (state a previous test left behind). */
function _resetForTest() { _store = null; _shared = false; _spicedb = null; _initError = null; _ownRedis = null; }
/** Tests only: replace the active backend with a fake (pass null to restore). */
function _useBackend(b) { _override = b; }

const call = (name) => (...args) => {
  const fn = engine()[name];
  if (typeof fn !== 'function') throw new AuthzError(CODES.NOT_CONFIGURED, `${name} is not available in mode ${mode()}`);
  return fn(...args);
};

// Ancestors of a node through its parent tuples (nearest first). A grant on an ancestor reaches this node by inheritance.
// Throws if the engine cannot be read (never "no ancestors") and code ANCESTOR_DEPTH_EXCEEDED beyond maxDepth.
async function listAncestors(nodeId, maxDepth = MAX_ANCESTOR_DEPTH, read = (id, rel) => call('listNodeAccess')(id, rel)) {
  const seen = new Set([String(nodeId)]);
  const out = [];
  let frontier = [String(nodeId)];
  for (let d = 0; frontier.length; d++) {
    const next = [];
    for (const id of frontier) {
      for (const t of await read(id, 'parent')) {
        const pid = t.relation === 'parent' && t.subject && t.subject.type === 'node' ? String(t.subject.id) : null;
        if (pid && !seen.has(pid)) { seen.add(pid); next.push(pid); }
      }
    }
    if (d >= maxDepth && next.length) throw Object.assign(new Error(`ancestor chain of node ${nodeId} is deeper than ${maxDepth}; refusing an incomplete audience`), { code: ANCESTOR_DEPTH_EXCEEDED });
    if (d >= maxDepth) break;
    out.push(...next);
    frontier = next;
  }
  return out;
}

const DOMAIN = [
  'writeTuple', 'writeParent', 'deleteTuple', 'deleteUserTuple', 'listSubjectTuples', 'writeNodeOwner',
  'writeOrgRelation', 'deleteOrgRelation', 'listOrgRelations', 'makeNodeTenantWide', 'removeNodeTenantWide',
  'shareNodeWithUser', 'shareNodeWithGroup', 'shareNodeWithLink', 'revokeNodeAccess', 'revokeNodeLink',
  'addGroupMember', 'removeGroupMember', 'writePrivacyAttribute', 'checkPermission', 'listViewableNodeIds', 'listNodeAccess', 'listRelationships',
];
const api = Object.fromEntries(DOMAIN.map((n) => [n, call(n)]));

async function checkBulk(pairs) {
  const e = engine();
  if (typeof e.checkBulk === 'function') return e.checkBulk(pairs);
  return Promise.all(pairs.map((p) => e.checkPermission(p.nodeId, p.principal, p.permission || 'can_view')));
}

module.exports = {
  ...api,
  configured,
  mode, init, initFromEnv, close, runScript,
  subjectEntityTypes: () => (engine().subjectEntityTypes || B.subjectEntityTypes)(), tokenStore, _useBackend, _resetForTest,
  listNodeAncestors: listAncestors,
  listAncestors,
  checkBulk,
  lookupSubjects: call('lookupSubjects'),
  exportAll: call('exportAll'),
  // Engine-neutral names (design section 5); the legacy names above stay until the injected contracts are renamed (P4).
  check: (nodeId, principal, permission) => call('checkPermission')(nodeId, principal, permission),
  lookupViewable: (principal) => call('listViewableNodeIds')(principal),
  setLocked: (nodeId, locked) => call('writePrivacyAttribute')(nodeId, !!locked),
  setTenantTier: (nodeId, orgId, on) => (on ? call('makeNodeTenantWide') : call('removeNodeTenantWide'))(nodeId, orgId),
  grantViewer: (nodeId, subject, { expiresAt = null } = {}) => call('writeTuple')('node', nodeId, 'shared_viewer', subject, expiresAt),
  revokeViewer: (nodeId, subject) => call('revokeNodeAccess')(nodeId, subject, 'shared_viewer'),
  principalFor: B.principalFor,
  subjectForPrincipal: B.principalFor,
  audienceSubject: B.audienceSubject,
  exactTupleFilter: (...a) => require('./permify').exactTupleFilter(...a),
  MAX_ANCESTOR_DEPTH, ANCESTOR_DEPTH_EXCEEDED,
  AuthzError, CODES,
};
