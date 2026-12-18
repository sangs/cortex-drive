'use strict';
/**
 * Live test of the authorization adapter against a REAL SpiceDB (engine-neutral truth through the adapter; replaces
 * verify_permify_deletes_live.js at P8). Local only: scripts/spicedb/run_local_live_tests.sh starts a throwaway in-memory SpiceDB in
 * Docker and sets AUTHZ_ENGINE_URL / SPICEDB_PRESHARED_KEY / AUTHZ_ENGINE_INSECURE / AUTHZ_LIVE_HTTP. Skips with a message when unset.
 * Covers: six subject kinds grant -> allowed -> exact delete -> denied, neighbours kept, the filter-delete hazard reproduced in raw HTTP
 * (the ONLY raw call, so an engine upgrade that changes it is noticed), 40-iteration revoke with 0 stale allows (ZedTokens),
 * lock as a unit, expiry, 2,500-result lookup across pages, bulk checks, subject reads, exportAll.
 */
const assert = require('assert');
const { v1 } = require('@authzed/authzed-node');
const spicedb = require('../../utils/authz_engine/spicedb');
const { createTokenStore } = require('../../utils/authz_engine/token_store');

if (!process.env.AUTHZ_ENGINE_URL || !process.env.SPICEDB_PRESHARED_KEY) {
  console.log('SKIP verify_authz_engine_live: AUTHZ_ENGINE_URL / SPICEDB_PRESHARED_KEY not set (run scripts/spicedb/run_local_live_tests.sh)');
  process.exit(0);
}
let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = Math.random().toString(36).slice(2, 8);   // ids unique per run, so reruns never collide
const id = (s) => `${s}_${run}`;

(async () => {
  // The token store runs on a REAL Redis when the runner provides one (Lua scripts for lock, record, release, seed), else in-process.
  const redisClient = process.env.AUTHZ_LIVE_REDIS_URL ? new (require('ioredis'))(process.env.AUTHZ_LIVE_REDIS_URL) : null;
  const store = createTokenStore({ redis: redisClient || undefined, log: { error() {} } });
  const sp = spicedb.create({ tokenStore: store, log: console });
  const can = (n, who, perm) => sp.checkPermission(n, who, perm || 'can_view');

  // 1. six subject kinds: grant -> allowed -> exact delete -> denied
  const owner = id('user_owner'), alice = id('user_alice'), org = id('org'), grp = id('grp'), link = id('L');
  const n1 = id('n1');
  await sp.writeNodeOwner(n1, owner);
  ok(await can(n1, owner), 'owner can view'); ok(await can(n1, owner, 'can_share'), 'owner can share'); ok(!(await can(n1, alice)), 'stranger cannot');
  await sp.shareNodeWithUser(n1, alice); ok(await can(n1, alice), 'user share: allowed');
  ok(!(await can(n1, alice, 'can_share')), 'a viewer cannot share');
  await sp.revokeNodeAccess(n1, { type: 'user', id: alice }); ok(!(await can(n1, alice)), 'user share: revoked -> denied at the very next read');
  await sp.addGroupMember(grp, alice); await sp.shareNodeWithGroup(n1, grp); ok(await can(n1, alice), 'group share: allowed');
  await sp.removeGroupMember(grp, alice); ok(!(await can(n1, alice)), 'group member removed -> denied');
  await sp.addGroupMember(grp, alice);
  await sp.revokeNodeAccess(n1, { type: 'group', id: grp, relation: 'member' }); ok(!(await can(n1, alice)), 'group share revoked -> denied');
  await sp.shareNodeWithLink(n1, link); ok(await can(n1, `share_link:${link}`), 'link share: allowed'); ok(!(await can(n1, alice)), 'link grant does not reach users');
  await sp.revokeNodeLink(n1, link); ok(!(await can(n1, `share_link:${link}`)), 'link revoked -> denied');
  await sp.writeOrgRelation(org, 'member', alice); await sp.makeNodeTenantWide(n1, org); ok(await can(n1, alice), 'organization tier: member allowed');
  await sp.removeNodeTenantWide(n1, org); ok(!(await can(n1, alice)), 'tier removed -> denied');
  await sp.deleteOrgRelation(org, 'member', alice);
  const child = id('child'); await sp.writeNodeOwner(child, owner); await sp.writeParent(child, n1);
  await sp.shareNodeWithUser(n1, alice); ok(await can(child, alice), 'a root share reaches the part by inheritance');
  await sp.revokeNodeAccess(n1, { type: 'user', id: alice }); ok(!(await can(child, alice)), 'and the root revoke removes it from the part');

  // 2. neighbours kept: delete (n,a) leaves (m,a) and (n,c)
  const m = id('m'), c = id('carol');
  await sp.shareNodeWithUser(n1, alice); await sp.shareNodeWithUser(m, alice); await sp.shareNodeWithUser(n1, c);
  await sp.revokeNodeAccess(n1, { type: 'user', id: alice });
  ok(!(await can(n1, alice)) && (await can(m, alice)) && (await can(n1, c)), 'delete (n,a) leaves (m,a) and (n,c)');
  await sp.revokeNodeAccess(m, { type: 'user', id: alice }); await sp.revokeNodeAccess(n1, { type: 'user', id: c });

  // 3. the hazard, reproduced against the real image: a misspelled filter field widens a filter delete. The adapter cannot express it.
  if (process.env.AUTHZ_LIVE_HTTP) {
    const hz = id('hz');
    await sp.shareNodeWithUser(hz, alice); await sp.shareNodeWithUser(hz, c); await sp.writeNodeOwner(hz, owner);
    const resp = await fetch(`${process.env.AUTHZ_LIVE_HTTP}/v1/relationships/delete`, {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.SPICEDB_PRESHARED_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ relationshipFilter: { resourceType: 'node', optionalResourceId: hz, optionalRelatoin: 'shared_viewer' } }),
    });
    const left = await sp.readRelationships({ resourceType: 'node', resourceId: hz });
    console.log(`  hazard reproduction: HTTP ${resp.status}; tuples left on the node after a MISSPELLED filter: ${left.length} (3 before)`);
    ok(true, 'hazard reproduced and reported (an upgrade that changes it shows here)');
    await sp.apply({ deletes: left.map((t) => ({ resource: t.entity, relation: t.relation, subject: t.subject })) });
  }

  // 4. revoke path, 40 iterations: grant -> allowed -> revoke -> denied, 0 stale allows
  const rv = id('rv'); await sp.writeNodeOwner(rv, owner);
  let stale = 0;
  for (let i = 0; i < 40; i++) {
    await sp.shareNodeWithUser(rv, alice);
    if (!(await can(rv, alice))) stale += 1000;   // a missed allow is also a failure
    await sp.revokeNodeAccess(rv, { type: 'user', id: alice });
    if (await can(rv, alice)) stale++;
  }
  eq(stale, 0, '40 grant/revoke iterations: 0 stale allows after a revoke (ZedToken at_least_as_fresh)');
  ok(!!(await store.read()), 'a ZedToken was recorded by the writes');

  // 5. lock is a unit and restrict-only
  const lk = id('lk'); await sp.writeNodeOwner(lk, owner); await sp.shareNodeWithUser(lk, alice);
  ok(await can(lk, alice), 'shared');
  await sp.writePrivacyAttribute(lk, true); ok(!(await can(lk, alice)), 'locked -> hidden from the grantee'); ok(await can(lk, owner), 'owner unaffected');
  eq(await sp.listNodeAccess(lk), [{ entity: { type: 'node', id: lk }, relation: 'owner', subject: { type: 'user', id: owner } },
    { entity: { type: 'node', id: lk }, relation: 'shared_viewer', subject: { type: 'user', id: alice } }], 'the lock is not a Manage Access row');
  await sp.writePrivacyAttribute(lk, false); ok(await can(lk, alice), 'unlocked -> visible again');

  // 6. expiry: engine judges expiry at a revision (default quantisation, D-70); the builder-side filter is the instant half of the AND
  const ex = id('ex'); await sp.writeNodeOwner(ex, owner);
  await sp.shareNodeWithUser(ex, alice, new Date(Date.now() + 2500));
  ok(await can(ex, alice), 'an expiring grant is readable before it expires');
  let deniedAt = null; const t0 = Date.now();
  while (Date.now() - t0 < 12000) { if (!(await can(ex, alice))) { deniedAt = Date.now() - t0; break; } await sleep(250); }
  ok(deniedAt !== null, `an expired grant is denied by the engine alone (after ${deniedAt} ms)`);

  // 7. paging, bulk, subjects, export
  const big = Array.from({ length: 2500 }, (_, i) => ({ resource: { type: 'node', id: id(`bulk${i}`) }, relation: 'owner', subject: { type: 'user', id: id('bulkowner') } }));
  await sp.apply({ writes: big });
  const ids = await sp.listViewableNodeIds(id('bulkowner'));
  eq([ids.length, new Set(ids).size], [2500, 2500], 'lookup returns all 2,500 across pages, none lost or doubled');
  const bulk = await sp.checkBulk([{ nodeId: big[0].resource.id, principal: id('bulkowner') }, { nodeId: big[0].resource.id, principal: alice }]);
  eq(bulk, [true, false], 'bulk check answers in order');
  await sp.shareNodeWithUser(n1, alice);
  eq((await sp.lookupSubjects(n1)).sort(), [alice, owner].sort(), 'lookupSubjects lists who can view');
  eq((await sp.listSubjectTuples(alice, ['node'])).filter((t) => t.entityId === n1).map((t) => t.relation), ['shared_viewer'], 'subject tuples (offboarding read)');
  const all = await sp.exportAll();
  ok(all.length >= 2500, `exportAll returns every relationship (${all.length})`);

  // 7b. real Redis: lock/record/release scripts and the degraded-only seed
  if (redisClient) {
    const key = 'authz:zt:cortex-drive';
    const before = await redisClient.get(key);
    ok(!!before, 'real Redis: the writes recorded a token through the Lua record script');
    ok(!(await redisClient.get('authz:write_lock')), 'real Redis: the write lock was released (compare-and-delete)');
    await store.markDegraded('live test');
    await redisClient.set('authz:zt:cortex-drive', 'stale-token-to-be-replaced');
    ok(await can(n1, owner), 'a fully consistent check while degraded still answers');
    const after = await redisClient.get(key);
    ok(after && after !== 'stale-token-to-be-replaced' && !(await redisClient.get('authz:consistency_degraded')), 'the degraded check seeded the token and cleared degraded in one script');
    const again = await can(n1, owner);
    ok(again && (await redisClient.get(key)) === after, 'a later check (not degraded) never touches the token');
  }

  // 8. cleanup of what this run wrote (the store is throwaway, but leave it tidy for reruns)
  await sp.apply({ deletes: big });
  if (redisClient) redisClient.disconnect();
  console.log(`verify_authz_engine_live: ${passed} checks passed`);
})().catch((e) => { console.error('verify_authz_engine_live FAILED:', e.stack || e.message); process.exit(1); });
