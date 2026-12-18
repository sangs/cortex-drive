'use strict';
/**
 * "This is me" link (design 2026-12-15 §3.2b, D-67a, D-68; utils/user_person_link.js, utils/asker_person.js) and person name
 * variants (§3.2c; utils/person_name_variants.js). In-memory fakes, no network. Run: node tests/verify_user_person_link.js (npm test).
 * - eligibility matrix: member own node ok; member PUBLIC host 403; owner PUBLIC ok; member another member's node 403 (same text as
 *   unknown); owner SYSTEM 403; search as a member lists none of the ineligible;
 * - ownership removed → the resolver returns none at the next question; guest never resolved;
 * - set / clear bump the user's cache generation, so a cached "my" answer is not reused (AP-22); QUERY_CACHE_LOGIC_VERSION is in the key;
 * - routes: identity from headers only, guest refused;
 * - name variants: aliases, short-last-name honorific, minimum lengths, collisions, hidden people.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { buildRoutingLookups } = require('../utils/intent_classifier.js');
const { createUserPersonLink, isEligiblePerson, LinkError, CFG } = require('../utils/user_person_link.js');
const { resolveAskerPerson } = require('../utils/asker_person.js');
const { buildQueryCacheKey, LOGIC_VERSION } = require('../utils/query_cache.js');
const { variantsOf } = require('../utils/person_name_variants.js');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };

const OWNER = 'user_owner', MEMBER = 'user_member', OTHER = 'user_other', ORG = 'org_x';
const E = (name, node_id, tier, owner_id, extra = {}) => ({ name, domain: 'person', node_id, tier, owner_id, work_domains: [], ...extra });
const CATALOG = { entries: [
    E('Founder Person', 'p-founder', 'PUBLIC', 'user_founder'), E('Podcast Host', 'p-host', 'PUBLIC', 'user_founder'),
    E('Member Person', 'p-member', 'org', MEMBER), E('Other Person', 'p-other', 'org', OTHER),
    E('Builtin Person', 'p-system', 'SYSTEM', 'user_SYSTEM_ADMIN'), E('Owner Person', 'p-owner', 'org', OWNER),
] };
const ids = ['p-founder', 'p-host', 'p-member', 'p-other', 'p-system', 'p-owner'];
const lookupsFor = viewer => buildRoutingLookups(CATALOG, { ...viewer, allowedIds: ids });
const MEM = { userId: MEMBER, isOwner: false }, OWN = { userId: OWNER, isOwner: true };

function world({ ownedByMember = ['p-member'] } = {}) {
    const s = { rows: [], incr: [], owned: new Set(ownedByMember), logs: [] };
    const db = { async query(sql, a = []) {
        sql = sql.replace(/\s+/g, ' ');
        if (sql.startsWith('SELECT person_node_id')) return { rows: s.rows.filter(r => r.user_sub === a[0] && r.org_id === a[1]) };
        if (sql.startsWith('INSERT INTO user_person_link')) { s.rows = s.rows.filter(r => !(r.user_sub === a[0] && r.org_id === a[1])); s.rows.push({ user_sub: a[0], org_id: a[1], person_node_id: a[2] }); return { rows: [] }; }
        if (sql.startsWith('DELETE FROM user_person_link')) { s.rows = s.rows.filter(r => !(r.user_sub === a[0] && r.org_id === a[1])); return { rows: [] }; }
        throw new Error(`unexpected SQL ${sql}`);
    } };
    const redis = { async del() {}, async incr(k) { s.incr.push(k); } };
    const ownsNodes = async (user, nodeIds) => (user === MEMBER ? nodeIds.filter(i => s.owned.has(i)) : []);
    return { s, link: createUserPersonLink({ db, redis, ownsNodes, log: { log: m => s.logs.push(m), error: m => s.logs.push(m) } }) };
}
const denied = async (p, text) => { try { await p; } catch (e) { return e instanceof LinkError && e.status === 403 && e.message === text; } return false; };

(async () => {
    // ── isEligiblePerson, the one rule ──────────────────────────────────────────────────────────────
    const ent = id => (lookupsFor(OWN).people.find(p => p.node_id === id));
    ok(isEligiblePerson(ent('p-member'), MEM, new Set(['p-member'])), 'member: own node with the owner relation');
    ok(!isEligiblePerson(ent('p-member'), MEM, new Set()), 'member: owner_id alone is not enough');
    ok(!isEligiblePerson(ent('p-host'), MEM, new Set(['p-host'])), 'member: never a PUBLIC person');
    ok(isEligiblePerson(ent('p-host'), OWN, new Set()), 'owner: a PUBLIC person');
    ok(!isEligiblePerson(ent('p-system'), OWN, new Set()), 'owner: never SYSTEM');
    ok(!isEligiblePerson(ent('p-other'), MEM, new Set(['p-other'])), "member: not another user's node");
    ok(!isEligiblePerson(ent('p-other'), OWN, new Set()), "owner: not another user's private node either");
    ok(isEligiblePerson(ent('p-owner'), OWN, new Set()), "owner: the owner's own node");

    // ── routes' logic: set / get / search / clear ──────────────────────────────────────────────────
    {
        const { s, link } = world();
        const ctx = (viewer, lookups = lookupsFor(viewer)) => ({ userSub: viewer.userId, orgId: ORG, lookups, viewer });
        eq((await link.set({ ...ctx(MEM), nodeId: 'p-member' })).linked, true, 'member → own node: ok');
        ok(await denied(link.set({ ...ctx(MEM), nodeId: 'p-host' }), CFG.forbidden_text), 'member → PUBLIC host: 403');
        ok(await denied(link.set({ ...ctx(MEM), nodeId: 'p-other' }), CFG.forbidden_text), "member → another member's node: 403");
        ok(await denied(link.set({ ...ctx(MEM), nodeId: 'does-not-exist' }), CFG.forbidden_text), 'unknown node: the same 403 text');
        ok(await denied(link.set({ ...ctx(OWN), nodeId: 'p-system' }), CFG.forbidden_text), 'owner → SYSTEM: 403');
        eq((await link.set({ ...ctx(OWN), nodeId: 'p-founder' })).linked, true, 'owner → PUBLIC founder: ok');
        eq(s.rows.map(r => [r.user_sub, r.person_node_id]).sort(), [[MEMBER, 'p-member'], [OWNER, 'p-founder']], 'one row per user; failures wrote nothing');
        eq((await link.search({ q: 'person', lookups: lookupsFor(MEM), viewer: MEM })).map(p => p.node_id), ['p-member'], 'member search lists only what is eligible');
        eq((await link.search({ q: 'person', lookups: lookupsFor(OWN), viewer: OWN })).map(p => p.node_id).sort(), ['p-founder', 'p-owner'], 'owner search: own and PUBLIC');
        eq(await link.search({ q: 'p', lookups: lookupsFor(MEM), viewer: MEM }), [], 'too short a query lists nothing');
        ok(s.logs.some(l => /\[PERSON-LINK\] set user_sub=user_member node_id=p-member/.test(l)), 'every change is logged, no names');

        // cache: a change bumps this user's generation (AP-22), and the key carries the logic version
        s.incr.length = 0;
        await link.set({ ...ctx(MEM), nodeId: 'p-member' });
        eq(s.incr, [`perm_gen:${MEMBER}`], 'set bumps the user cache generation');
        const key = pg => buildQueryCacheKey({ tenantId: ORG, userId: MEMBER, question: 'How did my work influence the episodes?', versions: { pv: '1', pg, ev: '1', evp: '1' } });
        ok(key('1') !== key('2'), 'a link change makes the cached "my" answer unreachable');
        ok(typeof LOGIC_VERSION === 'string' && LOGIC_VERSION.startsWith('2026-12-15'), 'QUERY_CACHE_LOGIC_VERSION is part of the key');
        s.incr.length = 0;
        await link.clear(ctx(MEM));
        eq([s.incr, s.rows.some(r => r.user_sub === MEMBER)], [[`perm_gen:${MEMBER}`], false], 'clear deletes the row and bumps the generation');

        // resolver: re-checked at every question; ownership removed → none; guest never
        await link.set({ ...ctx(MEM), nodeId: 'p-member' });
        const ask = (extra = {}) => resolveAskerPerson({ question: 'How did my work influence the episodes?', userPersonLink: link, userSub: MEMBER, orgId: ORG, lookups: lookupsFor(MEM), viewer: MEM, log: { error() {} }, ...extra });
        eq((await ask()).status, 'linked', 'linked');
        s.owned.delete('p-member');
        eq((await ask()).status, 'none', 'ownership removed: the next question has no link, immediately');
        s.owned.add('p-member');
        eq((await ask({ isGuest: true })).status, 'none', 'guest: never resolved');
        eq((await ask({ question: 'How did Ada influence the episodes?' })).status, 'none', 'no first-person word: no lookup');
        eq((await ask({ lookups: buildRoutingLookups({ entries: [] }, { isOwner: false, userId: MEMBER, allowedIds: [] }) })).status, 'none', 'node no longer visible: none');
        eq((await link.get({ ...ctx(MEM), lookups: buildRoutingLookups({ entries: [] }, { isOwner: false, userId: MEMBER, allowedIds: [] }) })).stale, true, 'the page reports a stale link');
    }

    // ── a failed ownership lookup is "unavailable" (not "no link"), never cached; routes see an error, not a 403 ──
    {
        const s = { rows: [{ user_sub: MEMBER, org_id: ORG, person_node_id: 'p-member' }] };
        const db = { async query() { return { rows: s.rows }; } };
        const link = createUserPersonLink({ db, redis: { async del() {}, async incr() {} }, ownsNodes: async () => { throw new Error('permify down'); }, log: { log() {}, error() {} } });
        const r = await resolveAskerPerson({ question: 'How did my work influence the episodes?', userPersonLink: link, userSub: MEMBER, orgId: ORG, lookups: lookupsFor(MEM), viewer: MEM, log: { error() {} } });
        eq(r.status, 'unavailable', 'Permify failure: unavailable, so the answer says so and is not cached');
        let threw = false;
        try { await link.set({ userSub: MEMBER, orgId: ORG, nodeId: 'p-member', lookups: lookupsFor(MEM), viewer: MEM }); } catch (e) { threw = !(e instanceof LinkError); }
        ok(threw, 'save during an outage is an error (503), not a 403');
        const bound = [];
        const l2 = createUserPersonLink({ db, redis: { async del() {}, async incr() {} }, ownsNodes: async (u, ids) => { bound.push(ids.length); return []; }, log: { log() {}, error() {} } });
        const many = { entries: Array.from({ length: 80 }, (_, i) => E(`Person Number${i}x`, `pn${i}`, 'org', MEMBER)) };
        await l2.search({ q: 'person', lookups: buildRoutingLookups(many, { isOwner: false, userId: MEMBER, allowedIds: many.entries.map(e => e.node_id) }), viewer: MEM });
        eq(bound, [CFG.ownership_check_max_nodes], 'the Permify check is bounded');
    }

    // ── ownership check: per node, cached per perm_gen, a failure is an error ────────────────────────────
    {
        const { createOwnsNodes } = require('../utils/ownership_check.js');
        const store = new Map(); const reads = [];
        const redis = { async get(k) { return store.has(k) ? store.get(k) : null; }, async set(k, v) { store.set(k, v); } };
        const permify = { configured: () => true, async listNodeAccess(id) { reads.push(id); return id === 'n1' ? [{ relation: 'owner', subject: { type: 'user', id: MEMBER } }] : [{ relation: 'shared_viewer', subject: { type: 'user', id: MEMBER } }]; } };
        store.set(`perm_gen:${MEMBER}`, '1');
        const own = createOwnsNodes({ permify, redis, relation: 'owner' });
        eq(await own(MEMBER, ['n1', 'n2']), ['n1'], 'owner relation only; a share is not ownership');
        await own(MEMBER, ['n1', 'n2']);
        eq(reads.length, 3, 'only the positive answer is cached: the "not owned" node is re-read (ownership removal is never delayed)');
        ok(![...store.values()].includes('0'), 'a negative answer is never cached');
        store.set(`perm_gen:${MEMBER}`, '5');
        await own(MEMBER, ['n1']);
        eq(reads.length, 4, 'a new permission generation makes the cache unreachable');
        const flaky = { async get() { throw new Error('redis down'); }, async set() { throw new Error('redis down'); } };
        eq(await createOwnsNodes({ permify, redis: flaky, relation: 'owner', log: { error() {} } })(MEMBER, ['n1']), ['n1'], 'a Redis error is a cache miss: Permify still decides');
        const cacheCalls = [];
        const noGen = { async get(k) { cacheCalls.push(k); if (k.startsWith('perm_gen')) throw new Error('down'); return null; }, async set(k) { cacheCalls.push(`set ${k}`); } };
        eq(await createOwnsNodes({ permify, redis: noGen, relation: 'owner', log: { error() {} } })(MEMBER, ['n1']), ['n1'], 'perm_gen unreadable: Permify decides');
        eq(cacheCalls, [`perm_gen:${MEMBER}`], 'and the cache is skipped entirely: no reads, no writes');
        store.delete(`perm_gen:${MEMBER}`);
        const nx = []; const nxRedis = { async get(k) { return store.has(k) ? store.get(k) : null; }, async set(k, v, ...a) { if (a.includes('NX') && store.has(k)) return null; nx.push(a.join()); store.set(k, v); return 'OK'; } };
        const own2 = createOwnsNodes({ permify, redis: nxRedis, relation: 'owner' });
        const before = reads.length;
        await own2(MEMBER, ['n1']); await own2(MEMBER, ['n1']);
        ok(/^\d+$/.test(store.get(`perm_gen:${MEMBER}`)) && nx[0] === 'NX', 'a missing perm_gen is created: numeric (INCR still works), NX, no TTL');
        eq(reads.length - before, 1, 'and the cache then works for a user with no access change');
        let failed = false;
        try { await createOwnsNodes({ permify: { configured: () => true, async listNodeAccess() { throw new Error('down'); } }, redis, relation: 'owner' })(MEMBER, ['n9']); } catch (e) { failed = true; }
        ok(failed, 'a failed read rejects, never "not owned"');
    }

    // ── wiring in index.js: identity from headers only; guests refused; routes present ────────────────
    const index = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
    ok(/app\.put\('\/api\/me\/person', authMiddleware/.test(index) && /app\.delete\('\/api\/me\/person', authMiddleware/.test(index)
       && /app\.get\('\/api\/me\/person\/search', authMiddleware/.test(index) && /app\.get\('\/api\/me\/person', authMiddleware/.test(index), 'four routes behind authMiddleware');
    const block = index.slice(index.indexOf('async function personLinkContext'), index.indexOf('// Starter questions under the empty chat'));
    ok(block.includes("req.headers['x-user-id']") && block.includes("req.headers['x-tenant-id']") && !/req\.body\.(user|org|tenant)/i.test(block), 'identity from gateway headers (AP-23)');
    ok(block.includes('req.guestAuth === true'), 'guest links refused');
    ok((block.match(/requireCapability\('linkProfile'/g) || []).length === 2, 'search and PUT are behind the linkProfile capability');
    ok(/app\.delete\('\/api\/me\/person', authMiddleware, personLinkRoute/.test(index), 'removal is open to any signed-in user (AP-31)');
    ok(/personLinkLimiter\.hit\(`ratelimit:person_link:\$\{req\.headers\['x-user-id'\]\}`/.test(block), 'per-user rate limit');
    ok(!require('../utils/capabilities.js').capabilitiesFor({ type: 'collaborator' }).linkProfile, 'collaborators cannot write the link');
    ok(require('../utils/capabilities.js').capabilitiesFor({ type: 'org_member' }).linkProfile, 'members can');
    ok(/DELETE FROM user_person_link/.test(fs.readFileSync(path.join(__dirname, '../utils/offboarding.js'), 'utf8')), 'offboarding deletes the link (AP-31)');

    // ── name variants (§3.2c) ──────────────────────────────────────────────────────────────────────
    const quiet = { warn() {} };
    eq(variantsOf({ name: 'Wei Li' }, 4, quiet).sort(), ['dr li', 'mr li', 'mrs li', 'ms li', 'prof li'], 'short last name: honorific variants only');
    eq(variantsOf({ name: 'Sangeetha Ramadurai' }, 4, quiet).sort(), ['ramadurai', 'sangeetha'], 'long last name: parts only, no separate honorific variant');
    eq(variantsOf({ name: 'Sangeetha Ramadurai', aliases: ['Sangi', 'ab', 'x1y', 'Sangi R'] }, 4, quiet).includes('sangi r'), true, 'a letters-only alias of enough length is a variant');
    eq(variantsOf({ name: 'Sangeetha Ramadurai', aliases: ['ab', 'x1y'] }, 4, quiet).filter(v => v === 'ab' || v === 'x1y'), [], 'too short or not letters: skipped');
    const V = buildRoutingLookups({ entries: [
        E('Wei Li', 'w1', 'org', 'u', { work_domains: ['career'] }), E('Ann Li', 'w2', 'org', 'u', { work_domains: ['career'] }),
        E('Priya Natarajan', 'n1', 'org', 'u', { aliases: ['Pri'], work_domains: ['career'] }),
        E('Hidden Haiku', 'h1', 'org', 'other', { aliases: ['Natty'], work_domains: ['career'] }),
    ] }, { isOwner: false, userId: 'u', allowedIds: ['w1', 'w2', 'n1'] });
    ok(V.personPartShared.some(p => p.pattern.test('Ms. Li') && p.names.join() === 'Ann Li,Wei Li'), '"Ms. Li" shared by two visible people → the existing clarify');
    ok(V.personPart.some(p => p.pattern.test('what did Pri say') && p.name === 'Priya Natarajan'), 'alias routes to its person');
    ok(![...V.personPart, ...V.personPartShared].some(p => p.pattern.test('Natty')), "a hidden person's alias is not a variant (AP-30)");
    ok(V.personPart.some(p => p.pattern.test('Natarajan') ), 'long last name still routes as a part');
    const C = buildRoutingLookups({ entries: [E('Zed Quill', 'z1', 'org', 'u', { aliases: ['Mara Voss'] }), E('Mara Voss', 'z2', 'org', 'u')] }, { isOwner: false, userId: 'u', allowedIds: ['z1', 'z2'] });
    ok(C.personPartShared.some(p => p.pattern.test('Mara Voss') && p.names.length === 2), 'an alias equal to another full name is a collision (shared, not a guess)');

    console.log(`verify_user_person_link: ${passed} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
