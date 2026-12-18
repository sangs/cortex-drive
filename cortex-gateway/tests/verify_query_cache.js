'use strict';
/**
 * /query answer cache freshness (answer-cache design 2026-12-04, D-32; utils/query_cache.js +
 * utils/access_invalidation.js), with an in-memory Redis fake (no network):
 * - a share, revoke, transfer or removal (perm_gen / perm_version) or a source change (entcat_version, tenant or PUBLIC)
 *   makes the earlier entry unreachable;
 * - the per-user counter covers a recipient in another tenant (the sharer's tenant counter alone would not);
 * - only standalone questions use the cache (option B); unreadable versions → no read, no write;
 * - deleting a conversation removes the entry of its first question;
 * - `perm:` keys are deleted only by invalidateUserAccess (guard).
 * Run: node tests/verify_query_cache.js (npm test).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createQueryCache, buildQueryCacheKey, isCacheEligible, versionKeys } = require('../utils/query_cache');
const { invalidateUserAccess, permVersionKey, permGenKey } = require('../utils/access_invalidation');
const { versionKey: catalogVersionKey } = require('../utils/entity_catalog');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };

function fakeRedis({ failMget = false } = {}) {
    const m = new Map();
    return {
        m,
        async get(k) { return m.has(k) ? m.get(k) : null; },
        async set(k, v) { m.set(k, v); return 'OK'; },
        async mget(...ks) { if (failMget) throw new Error('down'); return ks.map(k => (m.has(k) ? m.get(k) : null)); },
        async incr(k) { const v = Number(m.get(k) || 0) + 1; m.set(k, String(v)); return v; },
        async del(...ks) { let n = 0; for (const k of ks) if (m.delete(k)) n++; return n; },
        async scan(_c, _match, pattern) {
            const re = new RegExp(`^${pattern.replace(/\\(.)/g, '$1').replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*/g, '.*')}$`);
            return ['0', [...m.keys()].filter(k => re.test(k))];
        },
        async unlink(...ks) { return this.del(...ks); },
    };
}
const quiet = { log() {}, warn() {} };
const ANSWER = { answer: 'grounded', graph_data: { nodes: [{ id: 'n1' }] } };

(async () => {
    const redis = fakeRedis();
    const qc = createQueryCache({ store: redis, versionStore: redis, log: quiet });
    const ask = { tenantId: 'org_b', userId: 'user_collab', question: 'Show the BERT paper' };

    // Key shape and determinism.
    const k1 = await qc.keyFor(ask);
    ok(/^qcache:org_b:[0-9a-f]{64}$/.test(k1), 'tenant in clear text, digest after it');
    eq(await qc.keyFor({ ...ask, question: '  show the bert PAPER ' }), k1, 'case and outer spaces ignored, as before');
    ok(await qc.keyFor({ ...ask, clarifyChoice: { person: 'p1' } }) !== k1, 'a clarify choice changes the key');
    ok(await qc.keyFor({ ...ask, userId: 'user_other' }) !== k1, 'per user: never shared');
    eq(versionKeys('org_b', 'user_collab'),
       [permVersionKey('org_b'), permGenKey('user_collab'), catalogVersionKey('org_b'), catalogVersionKey('PUBLIC')],
       'the four counters, PUBLIC included');
    assert.throws(() => buildQueryCacheKey({ ...ask }), /versions are required/); passed++;

    // Stored answer is found until access or data changes.
    await qc.set(k1, ANSWER);
    eq(await qc.get(await qc.keyFor(ask)), ANSWER, 'hit while nothing changed');

    // Cross-tenant revoke: the share was made in org_a (sharer's tenant); recipient caches under org_b.
    await redis.incr(permVersionKey('org_a'));
    eq(await qc.get(await qc.keyFor(ask)), ANSWER, 'sharer-tenant counter alone does not change the recipient key (§1.2)');
    await invalidateUserAccess(redis, ['user_collab']);
    eq(await qc.get(await qc.keyFor(ask)), null, 'revoke → per-user counter → old entry unreachable');
    ok(!redis.m.has('perm:user_collab'), 'revoke also clears the permission cache');

    // Each other counter also moves the key.
    for (const bump of [permVersionKey('org_b'), catalogVersionKey('org_b'), catalogVersionKey('PUBLIC')]) {
        const before = await qc.keyFor(ask);
        await qc.set(before, ANSWER);
        await redis.incr(bump);
        eq(await qc.get(await qc.keyFor(ask)), null, `${bump} change → miss`);
    }

    // invalidateUserAccess: dedupe, falsy ignored, extra keys deleted in the same call.
    const r2 = fakeRedis();
    r2.m.set('perm:a', '[]'); r2.m.set('org_memberships:a', '[]');
    await invalidateUserAccess(r2, ['a', 'a', null, undefined], { extraKeys: ['org_memberships:a'] });
    eq([r2.m.has('perm:a'), r2.m.has('org_memberships:a'), r2.m.get('perm_gen:a')], [false, false, '1'], 'one bump per user');
    await invalidateUserAccess(r2, []);
    eq(r2.m.get('perm_gen:a'), '1', 'empty list is a no-op');

    // Option B: standalone questions only.
    eq([isCacheEligible({ history: [] }), isCacheEligible({}), isCacheEligible({ history: [{ role: 'user', content: 'hi' }] })],
       [true, true, false], 'a turn with history never uses the cache');
    // D-36: the welcome greeting after "New Analysis" is not history; blank user turns are not either.
    eq([isCacheEligible({ history: [{ role: 'assistant', content: 'Cortex-Drive: Grounded Intelligence at Scale…' }] }),
        isCacheEligible({ history: [{ role: 'user', content: '  ' }] }),
        isCacheEligible({ history: [{ role: 'assistant', content: 'hi' }, { role: 'user', content: 'q1' }] })],
       [true, true, false], 'only an earlier user turn counts as history');

    // Versions unreadable → no key (caller neither reads nor writes).
    const down = fakeRedis({ failMget: true });
    eq(await createQueryCache({ store: down, versionStore: down, log: quiet }).keyFor(ask), null, 'fail closed');

    // Size cap still applies.
    const small = createQueryCache({ store: redis, versionStore: redis, log: quiet, maxEntryBytes: 10 });
    eq(await small.set('qcache:org_b:x', ANSWER), false, 'oversized answer not stored');

    // Conversation delete removes the first question's entry (the only one option B stores).
    const kNow = await qc.keyFor(ask);
    await qc.set(kNow, ANSWER);
    const keys = await qc.keysForConversation({ tenantId: 'org_b', userId: 'user_collab', messages: [
        { role: 'user', content: 'Show the BERT paper' }, { role: 'assistant', content: '…' },
        { role: 'user', content: 'who wrote it?' }] });
    eq(keys, [kNow], 'only the first question');
    eq(await qc.del(...keys), 1, 'entry removed');
    eq(await qc.keysForConversation({ tenantId: 'org_b', userId: 'user_collab', messages: [] }), [], 'empty conversation');

    // Tenant flush touches only that tenant.
    await redis.set('qcache:org_b:aa', '1'); await redis.set('qcache:org_c:bb', '1');
    await qc.flushTenant('org_b');
    eq([redis.m.has('qcache:org_b:aa'), redis.m.has('qcache:org_c:bb')], [false, true], 'flush scoped to the tenant');

    // Guard: no other code deletes perm:* directly (design §2.3) or rebuilds the old key.
    const root = path.join(__dirname, '..');
    const files = ['index.js', ...fs.readdirSync(path.join(root, 'utils')).map(f => path.join('utils', f))]
        .filter(f => f.endsWith('.js') && f !== path.join('utils', 'access_invalidation.js'));
    const offenders = files.filter(f => /`perm:\$\{/.test(fs.readFileSync(path.join(root, f), 'utf8')));
    eq(offenders, [], 'perm:{sub} keys built only in access_invalidation.js');

    console.log(`verify_query_cache: ${passed} checks passed`);
})().catch(err => { console.error('verify_query_cache FAILED:', err.message); process.exit(1); });
