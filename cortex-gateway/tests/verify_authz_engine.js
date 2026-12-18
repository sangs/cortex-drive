'use strict';
/**
 * Authorization adapter, offline (fakes, no network): builders, exact deletes (AP-28), the SpiceDB backend over the typed
 * client, ZedToken handling and degraded mode, mode switch, config mirror. Design: spicedb-migration-design-2026-12-16.md.
 * The same truth table runs against a real SpiceDB in tests/integration/verify_authz_engine_live.js. Run: node tests/verify_authz_engine.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { v1 } = require('@authzed/authzed-node');
const B = require('../utils/authz_engine/builders');
const { AuthzError, CODES } = require('../utils/authz_engine/errors');
const { createTokenStore, memoryRedis, tokenKey } = require('../utils/authz_engine/token_store');
const spicedb = require('../utils/authz_engine/spicedb');
const engine = require('../utils/authz_engine');
const cfg = require('../config/authz_engine.json');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };
const throwsCode = async (fn, code, m) => {
  try { await fn(); } catch (e) { eq(e.code, code, m); return; }
  assert.fail(`${m}: expected ${code}, nothing thrown`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const silent = { error() {}, warn() {}, log() {} };

// ---- a fake typed client: an in-memory relationship store with the real request/response types -------------------------
function fakeClient({ failNextRead = null } = {}) {
  const rels = new Map();   // key -> Relationship message
  const calls = [];
  let n = 0;
  const key = (r) => [r.resource.objectType, r.resource.objectId, r.relation, r.subject.object.objectType, r.subject.object.objectId, r.subject.optionalRelation || ''].join('|');
  const state = { failNextRead };
  const p = {
    async writeRelationships(req) {
      calls.push(['write', req]);
      for (const u of req.updates) {
        if (u.operation === v1.RelationshipUpdate_Operation.DELETE) rels.delete(key(u.relationship));
        else rels.set(key(u.relationship), u.relationship);
      }
      return { writtenAt: { token: `tok-${++n}` } };
    },
    async deleteRelationships() { throw new Error('the filter API DeleteRelationships must never be called'); },
    async readRelationships(req) {
      calls.push(['read', req]);
      if (state.failNextRead) { const e = state.failNextRead; state.failNextRead = null; throw e; }
      const f = req.relationshipFilter;
      const all = [...rels.values()].filter((r) => r.resource.objectType === f.resourceType
        && (!f.optionalResourceId || r.resource.objectId === f.optionalResourceId)
        && (!f.optionalRelation || r.relation === f.optionalRelation)
        && (!f.optionalSubjectFilter || (r.subject.object.objectType === f.optionalSubjectFilter.subjectType
          && (!f.optionalSubjectFilter.optionalSubjectId || r.subject.object.objectId === f.optionalSubjectFilter.optionalSubjectId))));
      const start = req.optionalCursor ? Number(req.optionalCursor.token) : 0;
      const slice = all.slice(start, start + (req.optionalLimit || all.length));
      return slice.map((relationship, i) => ({ relationship, afterResultCursor: { token: String(start + i + 1) } }));
    },
    async checkPermission(req) { calls.push(['check', req]); return { permissionship: v1.CheckPermissionResponse_Permissionship.NO_PERMISSION, checkedAt: { token: 'checked-1' } }; },
    async lookupResources(req) {
      calls.push(['lookup', req]);
      const ids = (state.viewable || []);
      const start = req.optionalCursor ? Number(req.optionalCursor.token) : 0;
      return ids.slice(start, start + req.optionalLimit).map((id, i) => ({ resourceObjectId: id, afterResultCursor: { token: String(start + i + 1) } }));
    },
  };
  return { promises: p, calls, rels, state };
}
const mk = (client, store) => spicedb.create({ v1, client, tokenStore: store, log: silent, env: {} });

(async () => {
  // 1. Builders: exact, validated, no filter form ------------------------------------------------------------------------
  const node = (id) => ({ type: 'node', id });
  eq(B.deleteSpec({ resource: node('n1'), relation: 'shared_viewer', subject: { type: 'user', id: 'user_a' } }).subject.id, 'user_a', 'a full exact delete is accepted');
  await throwsCode(() => B.deleteSpec({ resource: node('n1'), relatoin: 'shared_viewer', subject: { type: 'user', id: 'user_a' } }), CODES.BAD_RELATION, 'a misspelled field is refused, not ignored (the trial hazard)');
  await throwsCode(() => B.deleteSpec({ resource: node('n1'), relation: 'shared_viewer', subject: { type: 'user', ID: 'x', id: 'u' } }), CODES.BAD_RELATION, 'an unknown subject field is refused');
  await throwsCode(() => B.deleteSpec({ resource: node(''), relation: 'shared_viewer', subject: { type: 'user', id: 'u' } }), CODES.UNSCOPED_DELETE, 'an empty resource id is an unscoped delete');
  await throwsCode(() => B.deleteSpec({ resource: node('n1'), relation: '', subject: { type: 'user', id: 'u' } }), CODES.UNSCOPED_DELETE, 'an empty relation is an unscoped delete');
  await throwsCode(() => B.deleteSpec({ resource: node('n1'), relation: 'shared_viewer', subject: { type: 'user', id: '' } }), CODES.UNSCOPED_DELETE, 'an empty subject id is an unscoped delete');
  await throwsCode(() => B.deleteSpec({ resource: node('n1'), relation: 'shared_viewer', subject: { type: 'user', id: '*' } }), CODES.BAD_ID, 'a wildcard cannot be deleted through a share relation');
  await throwsCode(() => B.deleteSpec({ resource: node('n1'), relation: 'shared_viewer', subject: { type: 'agent', id: 'a1' } }), CODES.BAD_SUBJECT, 'the agent subject is gone (D-76)');
  await throwsCode(() => B.writeSpec({ resource: node('n1'), relation: 'delegated_by', subject: { type: 'user', id: 'u' } }), CODES.BAD_RELATION, 'an unknown relation is refused');
  await throwsCode(() => B.writeSpec({ resource: node('bad id'), relation: 'owner', subject: { type: 'user', id: 'u' } }), CODES.BAD_ID, 'an id outside the engine pattern is refused, not normalised');
  await throwsCode(() => B.writeSpec({ resource: node('n1'), relation: 'owner', subject: { type: 'group', id: 'g' } }), CODES.BAD_SUBJECT, 'a subject type the relation does not accept is refused');
  await throwsCode(() => B.deleteSpec({ resource: node('n1'), relation: 'shared_viewer', subject: { type: 'user', id: 'u' }, expiresAt: '2030-01-01' }), CODES.BAD_RELATION, 'a delete carries no expiry');
  await throwsCode(() => B.writeSpec({ resource: node('n1'), relation: 'owner', subject: { type: 'user', id: 'u' }, expiresAt: '2030-01-01' }), CODES.BAD_RELATION, 'owner is not expirable');
  eq(B.lockSpecs('n1').map((s) => `${s.subject.type}:${s.subject.id}`), ['user:*', 'share_link:*'], 'the lock is one wildcard tuple per principal type');
  ok(B.deleteSpec(B.lockSpecs('n1')[0]).subject.id === '*', 'the lock wildcard is deletable only as the exact tuple on the lock relation');
  eq(B.principalFor('share_link:L1'), { type: 'share_link', id: 'L1' }, 'link principal');
  eq(B.principalFor('user_x'), { type: 'user', id: 'user_x' }, 'user principal');

  // 2. Exact delete leaves the neighbours: delete (n,a) keeps (m,a) and (n,c) -------------------------------------------------
  {
    const c = fakeClient(); const sp = mk(c, createTokenStore({ log: silent }));
    await sp.shareNodeWithUser('n', 'user_a'); await sp.shareNodeWithUser('m', 'user_a'); await sp.shareNodeWithUser('n', 'user_c');
    await sp.revokeNodeAccess('n', { type: 'user', id: 'user_a' });
    const left = [...c.rels.keys()].sort();
    eq(left, ['node|m|shared_viewer|user|user_a|', 'node|n|shared_viewer|user|user_c|'], 'delete (n,a) leaves (m,a) and (n,c)');
    ok(c.calls.filter((x) => x[0] === 'write').every((x) => x[1].updates.every((u) => u.relationship.relation)), 'every update is a full relationship');
  }

  // 3. Six subject kinds: grant -> present -> exact delete -> gone ---------------------------------------------------------------
  {
    const c = fakeClient(); const sp = mk(c, createTokenStore({ log: silent }));
    const kinds = [
      ['user', () => sp.shareNodeWithUser('n', 'user_a'), () => sp.revokeNodeAccess('n', { type: 'user', id: 'user_a' })],
      ['group#member', () => sp.shareNodeWithGroup('n', 'g1'), () => sp.revokeNodeAccess('n', { type: 'group', id: 'g1', relation: 'member' })],
      ['share_link', () => sp.shareNodeWithLink('n', 'L1'), () => sp.revokeNodeLink('n', 'L1')],
      ['org#member', () => sp.makeNodeTenantWide('n', 'org_1'), () => sp.removeNodeTenantWide('n', 'org_1')],
      ['owner', () => sp.writeNodeOwner('n', 'user_o'), () => sp.deleteUserTuple('node', 'n', 'owner', 'user_o')],
      ['parent', () => sp.writeParent('n', 'p'), () => sp.deleteTuple('node', 'n', 'parent', { type: 'node', id: 'p' })],
    ];
    for (const [name, grant, revoke] of kinds) {
      await grant(); eq(c.rels.size, 1, `${name}: written`);
      await revoke(); eq(c.rels.size, 0, `${name}: exact delete removes it`);
    }
    const w = c.calls.find((x) => x[0] === 'write')[1];
    ok(w.updates[0].operation === v1.RelationshipUpdate_Operation.TOUCH, 'writes are idempotent TOUCH');
    await sp.makeNodeTenantWide('n', 'org_1');
    eq([...c.rels.values()][0].relation, 'org_viewer', 'tenant_viewer is written as org_viewer (alias)');
    eq((await sp.listNodeAccess('n'))[0].relation, 'tenant_viewer', 'and read back under its logical name');
  }

  // 4. Lock = one call, all wildcard tuples; unlock = exact deletes; the lock is not a share row -----------------------------------
  {
    const c = fakeClient(); const sp = mk(c, createTokenStore({ log: silent }));
    await sp.writePrivacyAttribute('n', true);
    eq(c.calls.filter((x) => x[0] === 'write').length, 1, 'setLocked(true) is ONE WriteRelationships call');
    eq(c.rels.size, 2, 'two wildcard tuples (user:*, share_link:*)');
    eq(await sp.listNodeAccess('n'), [], 'the lock is hidden from Manage Access rows');
    await sp.writePrivacyAttribute('n', false);
    eq(c.rels.size, 0, 'setLocked(false) deletes the same tuples');
  }

  // 5. Expiry: with expiration set on write, none for a permanent grant ------------------------------------------------------------
  {
    const c = fakeClient(); const sp = mk(c, createTokenStore({ log: silent }));
    await sp.shareNodeWithUser('n', 'user_a', '2030-01-01T00:00:00Z');
    const rel = c.calls[0][1].updates[0].relationship;
    eq(Number(rel.optionalExpiresAt.seconds), Date.parse('2030-01-01T00:00:00Z') / 1000, 'a grant with an expiry carries it into the engine');
    await sp.shareNodeWithUser('n', 'user_b');
    ok(!c.calls[1][1].updates[0].relationship.optionalExpiresAt, 'a permanent grant has none');
  }

  // 6. ZedTokens: recorded under the lock, used on reads, degraded mode ------------------------------------------------------------
  {
    const redis = memoryRedis(); const store = createTokenStore({ redis, log: silent });
    const c = fakeClient(); const sp = mk(c, store);
    await sp.listNodeAccess('n');
    const first = c.calls.find((x) => x[0] === 'read')[1].consistency.requirement;
    eq(first.oneofKind, 'fullyConsistent', 'no token yet: fully_consistent');
    await sp.shareNodeWithUser('n', 'user_a');
    eq(await store.read(), 'tok-1', 'the write recorded its ZedToken');
    await sp.listNodeAccess('n');
    const second = c.calls.filter((x) => x[0] === 'read')[1][1].consistency.requirement;
    eq([second.oneofKind, second.atLeastAsFresh.token], ['atLeastAsFresh', 'tok-1'], 'the next read is at_least_as_fresh(latest token)');

    // invalid token: the engine refuses, adapter degrades once and re-reads fully consistent (fails closed, never stale)
    c.state.failNextRead = Object.assign(new Error('3 INVALID_ARGUMENT: invalid revision requested'), { code: 3, details: 'invalid revision requested' });
    const rows = await sp.listNodeAccess('n');
    eq(rows.length, 1, 'an unusable token still returns the answer');
    ok(await store.isDegraded(), 'and sets degraded mode');
    await sp.listNodeAccess('n');
    const last = c.calls.filter((x) => x[0] === 'read').pop()[1].consistency.requirement.oneofKind;
    eq(last, 'fullyConsistent', 'while degraded, reads are fully_consistent');
    await sp.checkPermission('n', 'user_a');   // a fully consistent check re-seeds from checked_at
    eq([await store.read(), await store.isDegraded()], ['checked-1', false], 'a fully consistent check re-seeds the token and clears degraded');
  }
  {
    // token record failure never throws after the engine write succeeded
    const mem = memoryRedis();
    const badRedis = { ...mem, async eval(script, ...a) { if (/'set'/.test(script)) throw new Error('redis down'); return mem.eval(script, ...a); } };
    const store = createTokenStore({ redis: badRedis, log: silent });
    const sp = mk(fakeClient(), store);
    await sp.shareNodeWithUser('n', 'user_a');
    ok(await store.isDegraded(), 'a lost token write sets degraded instead of throwing');
  }
  {
    // write mutex: a second writer waits, then times out loudly
    const redis = memoryRedis();
    await redis.set(cfg.consistency.write_lock_key, 'someone', 'PX', 60000, 'NX');
    const store = createTokenStore({ redis, log: silent });
    const fast = { ...cfg };   // wait is config-driven; keep the test quick by shrinking via a fresh store clock is not possible, so assert the code only
    void fast;
    const t0 = Date.now();
    await throwsCode(() => store.withWriteLock(async () => 1), CODES.WRITE_LOCK_TIMEOUT, 'a held write lock times out with AUTHZ_WRITE_LOCK_TIMEOUT');
    ok(Date.now() - t0 >= cfg.consistency.write_lock_wait_ms - 50, 'after waiting the configured time');
  }

  // 6b. Tokens never regress (review): checks never seed unless degraded; a lost lock never records; invalid-token needs the revision text
  {
    const store = createTokenStore({ log: silent });
    const c = fakeClient(); const sp = mk(c, store);
    await sp.checkPermission('n', 'user_a');
    eq(await store.read(), null, 'a check with no degradation never seeds a token');
    await sp.shareNodeWithUser('n', 'user_a');
    await sp.checkPermission('n', 'user_a');
    eq(await store.read(), 'tok-1', 'and a check never overwrites the token a write recorded');
    // seeding while degraded: busy lock -> skipped (never waits); free lock + shared degraded key -> seeded in one script
    const redis = memoryRedis(); const st2 = createTokenStore({ redis, log: silent });
    await st2.markDegraded('test');
    await redis.set(cfg.consistency.write_lock_key, 'writer', 'PX', 60000, 'NX');
    const t0 = Date.now();
    eq(await st2.seedWhileDegraded('late'), false, 'seed while a writer holds the lock is skipped');
    ok(Date.now() - t0 < 200, 'and it did not wait for the lock');
    eq(await redis.get('authz:zt:cortex-drive'), null, 'and nothing was stored');
    await redis.del(cfg.consistency.write_lock_key);
    eq(await st2.seedWhileDegraded('seeded'), true, 'free lock + degraded key: seeded');
    eq([await redis.get('authz:zt:cortex-drive'), await redis.get(cfg.consistency.degraded_key)], ['seeded', null], 'token set and degraded cleared by the same script');
    // the decision is the SHARED key only: a stale process-local flag with no Redis key must not allow a seed
    const redis2 = memoryRedis(); const st2b = createTokenStore({ redis: redis2, log: silent });
    await st2b.markDegraded('x'); await redis2.del(cfg.consistency.degraded_key);   // key expired/cleared by another instance
    eq(await st2b.seedWhileDegraded('regress'), false, 'no shared degraded key: no seed, whatever the local flag says');
    eq(await redis2.get('authz:zt:cortex-drive'), null, 'so a token that a newer writer recorded cannot be overwritten');
    // Redis errors never fail the check that SpiceDB answered
    const boom = { ...memoryRedis(), async set() { throw new Error('redis down'); } };
    eq(await createTokenStore({ redis: boom, log: silent }).seedWhileDegraded('t'), false, 'a Redis error during seeding is swallowed');
    // a writer that lost its lock does not record, and does not leave a stale token behind
    const r3 = memoryRedis(); const st3 = createTokenStore({ redis: r3, log: silent });
    await r3.set('authz:zt:cortex-drive', 'older');
    const recorded = await st3.withWriteLock(async (lock) => {
      await r3.set(cfg.consistency.write_lock_key, 'someone-else', 'PX', 60000);   // our lock expired and another writer took it
      return lock.record('mine');
    });
    eq([recorded, await r3.get('authz:zt:cortex-drive'), await st3.isDegraded()], [false, null, true], 'lost lock: nothing recorded, stale token removed, degraded');
    eq(await r3.get(cfg.consistency.write_lock_key), 'someone-else', 'and release did not delete the successor\'s lock (atomic compare-and-delete)');
    await throwsCode(async () => { const st = createTokenStore({ redis: memoryRedis(), log: silent }); await st.withWriteLock(async (lock) => { await lock.renew(); await st.markDegraded('x'); throw new AuthzError(CODES.UNAVAILABLE, 'boom'); }); }, CODES.UNAVAILABLE, 'errors inside the lock propagate and release it');
    // a bare INVALID_ARGUMENT that is not about a revision is NOT a token error: it surfaces and does not degrade
    const s4 = createTokenStore({ log: silent });
    const c4 = fakeClient(); const sp4 = mk(c4, s4);
    c4.state.failNextRead = Object.assign(new Error('3 INVALID_ARGUMENT: object id has bad characters'), { code: 3, details: 'object id has bad characters' });
    await sp4.writeNodeOwner('n', 'user_o');   // so a token exists and the next read is at_least_as_fresh
    let thrown = null; try { await sp4.listNodeAccess('n'); } catch (e) { thrown = e; }
    ok(thrown && thrown.code !== CODES.INVALID_TOKEN, 'a non-revision INVALID_ARGUMENT surfaces');
    eq(await s4.isDegraded(), false, 'and does not set degraded');
    // ids are validated before anything is sent
    await throwsCode(() => sp4.checkPermission('bad id', 'user_a'), CODES.BAD_ID, 'a read id outside the pattern is refused before sending');
    await throwsCode(() => sp4.listNodeAccess('n n'), CODES.BAD_ID, 'a node id with a space is refused');
    // wildcards only through the dedicated lock builder
    await throwsCode(async () => sp4.writeTuple('node', 'n', 'platform_viewer', { type: 'user', id: '*' }), CODES.BAD_RELATION, 'the generic writer refuses wildcard relations');
    await throwsCode(async () => sp4.writeTuple('node', 'n', 'locked', { type: 'user', id: '*' }), CODES.BAD_RELATION, 'including the lock (setLocked is the only writer)');
    eq(B.subjectEntityTypes().sort(), ['group', 'node', 'org'], 'offboarding scans the types the config says accept a user');
  }

  // 6c. One deadline for every call, unary and streaming, set as a client interceptor (the stream helpers drop per-call options)
  {
    let args = null; const fc = fakeClient();
    const spyV1 = { ...v1, NewClient: (...a) => { args = a; return fc; } };
    const sp = spicedb.create({ v1: spyV1, tokenStore: createTokenStore({ log: silent }), log: silent, env: { AUTHZ_ENGINE_URL: 'h:443', SPICEDB_PRESHARED_KEY: 'k' } });
    await sp.checkPermission('n', 'user_a');
    ok(args && args[4] && Array.isArray(args[4].interceptors) && args[4].interceptors.length === 1, 'the client is built with a deadline interceptor');
    ok(cfg.timeout_ms < cfg.consistency.write_lock_ttl_ms, 'the call deadline is shorter than the lock TTL');
  }

  // 6d. Degraded recovery trusts Redis; per-call deadlines differ for streams; legacy relations merge per type; scripts need REDIS_URL
  {
    const r = memoryRedis(); const st = createTokenStore({ redis: r, log: silent });
    await st.markDegraded('x'); await r.del(cfg.consistency.degraded_key);
    eq(await st.isDegraded(), false, 'Redis answered and the key is absent: recovered, the stale local flag is not trusted');
    let lockTaken = false; const origSet = r.set.bind(r); r.set = async (k, ...a) => { if (k === cfg.consistency.write_lock_key) lockTaken = true; return origSet(k, ...a); };
    await st.markDegraded('y'); await r.del(cfg.consistency.degraded_key);
    eq([await st.seedWhileDegraded('t'), lockTaken], [false, false], 'no degraded key: seeding never takes the lock');
    const down = { ...memoryRedis(), async get() { throw new Error('down'); } };
    eq(await createTokenStore({ redis: down, log: silent }).isDegraded(), true, 'an unreachable Redis counts as degraded');

    const seen = [];
    const fakeNext = (o) => { seen.push(o.deadline - Date.now()); return {}; };
    spicedb.deadlineInterceptor({ method_definition: { responseStream: false } }, fakeNext);
    spicedb.deadlineInterceptor({ method_definition: { responseStream: true } }, fakeNext);
    ok(seen[0] <= cfg.timeout_ms && seen[0] > cfg.timeout_ms - 500, 'unary calls get timeout_ms');
    ok(seen[1] <= cfg.stream_timeout_ms && seen[1] > cfg.timeout_ms + 1000, 'streaming calls get the longer stream_timeout_ms');

    ok(B.relationship({ resource: { type: 'node', id: 'n1' }, relation: 'owner', subject: { type: 'user', id: 'u' } }, { forDelete: true, legacy: true }), 'legacy merge keeps the shared relations of a type');
    ok(B.relationship({ resource: { type: 'agent', id: 'a1' }, relation: 'delegated_by', subject: { type: 'user', id: 'u' } }, { forDelete: true, legacy: true }), 'and adds the Permify-only type');
    const agentSpec = { resource: { type: 'node', id: 'n1' }, relation: 'shared_viewer', subject: { type: 'agent', id: 'a1' } };
    ok(B.relationship(agentSpec, { forDelete: true, legacy: true, checkIds: false }), 'Permify node#shared_viewer @agent is an accepted exact delete');
    eq(require('../utils/authz_engine/permify').exactTupleFilter('node', 'n1', 'shared_viewer', { type: 'agent', id: 'a1' }).subject.type, 'agent', 'permify exact delete filter builds for the agent subject');
    assert.throws(() => B.relationship(agentSpec, { forDelete: true, checkIds: false }), AuthzError, 'SpiceDB path still refuses it');
    eq(B.subjectEntityTypes({ legacy: true }).sort(), ['agent', 'group', 'node', 'org'], 'Permify mode scans agent until P8');
    eq(B.subjectEntityTypes().sort(), ['group', 'node', 'org'], 'SpiceDB mode does not');
    eq(require('../utils/authz_engine/permify').subjectEntityTypes().sort(), ['agent', 'group', 'node', 'org'], 'the legacy backend reports its own list');

    const ENV_KEYS = ['AUTHZ_ENGINE_MODE', 'REDIS_URL', 'AUTHZ_LOCAL_TOKEN_STORE', 'K_SERVICE', 'CLOUD_RUN_JOB'];
    const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));   // every key restored exactly (including "was unset")
    const restoreEnv = () => { for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } engine._resetForTest(); };
    process.env.AUTHZ_ENGINE_MODE = 'spicedb'; delete process.env.REDIS_URL;
    try {
      // the per-process token store is refused on a managed runtime (AP-31), allowed locally
      process.env.AUTHZ_LOCAL_TOKEN_STORE = '1'; process.env.K_SERVICE = 'cortex-gateway';
      try { engine.check('n1', 'u1'); assert.fail('should throw'); } catch (e) { ok(e.code === CODES.NOT_CONFIGURED && /managed runtime/.test(e.message), 'AUTHZ_LOCAL_TOKEN_STORE=1 is refused when K_SERVICE is set'); }
      delete process.env.K_SERVICE; delete process.env.AUTHZ_LOCAL_TOKEN_STORE;
      eq(engine.initFromEnv(), null, 'spicedb mode without REDIS_URL: no store is built (deferred, no top-level throw)');
      try { engine.check('n1', 'u1'); assert.fail('should throw'); } catch (e) { eq(e.code, CODES.NOT_CONFIGURED, 'the first use then fails loudly (no localhost default)'); }
    } finally { restoreEnv(); }
    ok(!process.env.K_SERVICE === !savedEnv.K_SERVICE && process.env.AUTHZ_LOCAL_TOKEN_STORE === savedEnv.AUTHZ_LOCAL_TOKEN_STORE, 'the test left the environment as it found it');
    for (const ep of ['spicedb.internal:50051', '10.0.0.5:50051', 'example.com', '::1:50051', '[::1', '[::1]x'])
      { try { spicedb.connectionFromEnv({ AUTHZ_ENGINE_URL: ep, SPICEDB_PRESHARED_KEY: 'k', AUTHZ_ENGINE_INSECURE: '1' }); assert.fail('should throw'); } catch (e) { eq(e.code, CODES.NOT_CONFIGURED, `plaintext to ${ep} is refused with an AuthzError`); } }
    for (const ep of ['127.0.0.1:50051', 'localhost:50051', '[::1]:50051', '[::1]', '::1', 'localhost'])
      ok(spicedb.connectionFromEnv({ AUTHZ_ENGINE_URL: ep, SPICEDB_PRESHARED_KEY: 'k', AUTHZ_ENGINE_INSECURE: '1' }).insecure, `plaintext to loopback ${ep} is allowed`);
    ok(!spicedb.connectionFromEnv({ AUTHZ_ENGINE_URL: 'spicedb.internal:443', SPICEDB_PRESHARED_KEY: 'k' }).insecure, 'TLS to a network host needs no flag');
    eq(['::1', '[::1]:50051', '[2001:db8::1]:1', 'h:1', 'h'].map(spicedb.hostOf), ['::1', '::1', '2001:db8::1', 'h', 'h'], 'one host rule (shared with the Python port)');

    // 6f. Stale-token duty (AP-31). Set ONLY by a failed record() after a write; discharged only when the delete succeeds.
    {
      const mkFlaky = () => {
        const rr = memoryRedis(); const st = { down: false };
        const wrap = (fn) => (...a) => (st.down ? Promise.reject(new Error('down')) : rr[fn](...a));
        return { rr, st, flaky: { get: wrap('get'), set: wrap('set'), del: wrap('del'), eval: wrap('eval') } };
      };
      const failRecord = async (ts, st) => ts.withWriteLock(async (lock) => { st.down = true; await lock.record('tok-new'); });
      // a) record fails while Redis is down; the timer pushes the delete as soon as Redis answers, without any read
      { const { rr, st, flaky } = mkFlaky(); const ts = createTokenStore({ redis: flaky, log: silent });
        await rr.set(tokenKey(), 'OLD');
        await failRecord(ts, st);
        ok(ts.hasOwedStaleDelete(), 'record failed with Redis down: the stale-token delete is owed');
        eq(await ts.read(), null, 'while owed and unreachable, no token is served');
        st.down = false; await sleep(cfg.consistency.degraded_push.initial_ms * 4 + 100);
        eq([ts.hasOwedStaleDelete(), await rr.get(tokenKey()), await rr.get(cfg.consistency.degraded_key)], [false, null, '1'], 'the retry timer removed the stale token and set the shared degraded key with no read in between');
      }
      // b) a later successful plain mark does not discharge the duty without deleting; while down it stays owed
      { const { rr, st, flaky } = mkFlaky(); const ts = createTokenStore({ redis: flaky, log: silent });
        await rr.set(tokenKey(), 'OLD'); await failRecord(ts, st);
        await ts.markDegraded('engine refused the recorded token');   // still down
        ok(ts.hasOwedStaleDelete(), 'a plain mark while Redis is down leaves the duty owed');
        st.down = false; await ts.markDegraded('plain mark after recovery');
        eq([ts.hasOwedStaleDelete(), await rr.get(tokenKey())], [false, null], 'a later mark deletes the stale token before the duty is cleared');
      }
      // c) a failed READ is transient: no duty, the valid stored token survives recovery and no fleet-wide degraded key appears
      { const { rr, st, flaky } = mkFlaky(); const ts = createTokenStore({ redis: flaky, log: silent });
        await rr.set(tokenKey(), 'VALID'); st.down = true;
        eq(await ts.read(), null, 'a read failure yields no token'); st.down = false;
        eq([ts.hasOwedStaleDelete(), await rr.get(tokenKey()), await rr.get(cfg.consistency.degraded_key), await ts.isDegraded(), await ts.read()], [false, 'VALID', null, false, 'VALID'], 'after recovery the valid token is still served and nothing fleet-wide is marked');
      }
      // d) the write path reports it: applied, token unstored, stale token not removable -> AUTHZ_TOKEN_UNSYNCED (callers retry; writes are idempotent)
      { const { rr, st, flaky } = mkFlaky(); const ts = createTokenStore({ redis: flaky, log: silent });
        const c = fakeClient(); const w = c.promises.writeRelationships;
        c.promises.writeRelationships = async (req) => { const r = await w(req); st.down = true; return r; };
        const sp = mk(c, ts);
        await throwsCode(() => sp.writeParent('child', 'parent'), CODES.TOKEN_UNSYNCED, 'an applied write whose stale token cannot be removed is reported');
        ok(c.calls.some((x) => x[0] === 'write'), 'the write itself was applied');
        st.down = false;
      }
    }
    // 6g. runScript: failure latches exit code 1 (a late handler cannot undo it), closers run, the grace comes from config
    {
      const { spawnSync } = require('child_process');
      const run = (body) => spawnSync(process.execPath, ['-e', `const e=require('./utils/authz_engine'); e.runScript(async()=>{${body}}, '[T]', { closers: [async()=>console.log('closed')] });`],
        { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, AUTHZ_ENGINE_MODE: 'permify' } });
      const bad = run("setTimeout(()=>{process.exitCode=0},10).unref(); throw new Error('boom')");
      eq([bad.status, /\[T\] FAILED: boom/.test(bad.stderr), /closed/.test(bad.stdout)], [1, true, true], 'a failing script exits 1, logs its tag and still runs the closers');
      const good = run("process.exitCode = 2");
      eq([good.status, /closed/.test(good.stdout)], [2, true], 'the exit code the script set is kept');
      ok(Number.isInteger(cfg.script_exit_grace_ms) && cfg.script_exit_grace_ms > 0, 'the exit grace is config, not inline');
    }
    eq(engine.initFromEnv(), null, 'permify mode: initFromEnv is a no-op');
    await engine.close();
  }

  // 7. Pagination is lossless; an engine error raises instead of truncating ----------------------------------------------------------
  {
    const c = fakeClient(); const sp = mk(c, createTokenStore({ log: silent }));
    c.state.viewable = Array.from({ length: 2500 }, (_, i) => `n${i}`);
    const ids = await sp.listViewableNodeIds('user_a');
    eq([ids.length, new Set(ids).size], [2500, 2500], '2,500 results come back across three pages, none lost or doubled');
    c.state.failNextRead = Object.assign(new Error('boom'), { code: 14 });
    await throwsCode(() => sp.listNodeAccess('n'), CODES.UNAVAILABLE, 'a connection error becomes AUTHZ_UNAVAILABLE (callers fail closed, Invariant 14 skip path)');
  }

  // 8. Mode switch: permify by default, loud on anything unknown -----------------------------------------------------------------------
  eq(engine.mode({}), 'permify', 'default mode is permify (production behaviour unchanged)');
  eq(engine.mode({ AUTHZ_ENGINE_MODE: 'spicedb' }), 'spicedb', 'spicedb mode selectable');
  ok((() => { try { engine.mode({ AUTHZ_ENGINE_MODE: 'dual_write' }); } catch (e) { return e.code === CODES.BAD_MODE; } })(), 'a reserved (later-phase) mode is refused');
  ok((() => { try { engine.mode({ AUTHZ_ENGINE_MODE: 'permfy' }); } catch (e) { return e.code === CODES.BAD_MODE; } })(), 'a misspelled mode is refused, not defaulted');
  {
    const fake = { configured: () => true, listViewableNodeIds: async (u) => [u], writePrivacyAttribute: async (id, v) => [id, v] };
    engine._useBackend(fake);
    eq(await engine.lookupViewable('user_a'), ['user_a'], 'adapter delegates to the active backend');
    eq(await engine.setLocked('n', 1), ['n', true], 'setLocked maps to the engine lock');
    await throwsCode(() => engine.exportAll(), CODES.NOT_CONFIGURED, 'a function the backend lacks fails loudly');
    engine._useBackend(null);
  }
  {
    const e1 = await (async () => { try { spicedb.connectionFromEnv({}); } catch (e) { return e.code; } })();
    eq(e1, CODES.NOT_CONFIGURED, 'no endpoint: not configured (no default)');
    const e2 = await (async () => { try { spicedb.connectionFromEnv({ AUTHZ_ENGINE_URL: 'h:443' }); } catch (e) { return e.code; } })();
    eq(e2, CODES.NOT_CONFIGURED, 'no pre-shared key: refused (no in-code credential, AP-24)');
  }

  // 9. Ancestors walk through the adapter -------------------------------------------------------------------------------------------
  {
    const parents = { c: 'b', b: 'a' };
    const read = async (id) => (parents[id] ? [{ relation: 'parent', subject: { type: 'node', id: parents[id] } }] : []);
    eq(await engine.listAncestors('c', 12, read), ['b', 'a'], 'nearest first');
    await throwsCode(() => engine.listAncestors('c', 1, read), 'ANCESTOR_DEPTH_EXCEEDED', 'a chain beyond the cap raises');
  }

  // 10. One config, two readers ------------------------------------------------------------------------------------------------------------
  const py = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'mcp_server', 'authz_engine', 'authz_engine.json'), 'utf8'));
  eq(py, cfg, 'the Python copy of config/authz_engine.json is identical');
  const df = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
  ok(/COPY cortex-gateway\/config\//.test(df) && /COPY cortex-gateway\/utils\//.test(df), 'the gateway image copies config/ and utils/ (adapter + contract)');

  console.log(`verify_authz_engine: ${passed} checks passed`);
})().catch((e) => { console.error('verify_authz_engine FAILED:', e.stack || e.message); process.exit(1); });
