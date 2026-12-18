'use strict';
/**
 * S2-50: offboarding a person whose Clerk account is gone (utils/offboarding.js, scripts/reconcile_offboarding.js,
 * the user.deleted webhook). Design: documents/security/offboarding-and-retention-design-2026-11-20.md.
 * No network: Permify, Cloud SQL, Redis and Bento are in-memory fakes. Run: node tests/verify_offboarding.js (npm test).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const o = require('../utils/offboarding');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };

const OWNER = 'user_ownerAAAAAAAAAAAAAAAAAAAAAAAAA';
const ALIAS = 'user_ownerAliasBBBBBBBBBBBBBBBBBBBBB';
const GONE = 'user_goneCCCCCCCCCCCCCCCCCCCCCCCCCC';
const PLATFORM_ORG = 'org_platform';
const OTHER_ORG = 'org_customer';
const ENV = { OWNER_USER_ID: OWNER, OWNER_CLERK_SUBS: ALIAS, TENANT_ID: PLATFORM_ORG, PUBLIC_TRIAL_USER_ID: 'user_trialDDDDDDDDDDDDDDDDDDDDDDDDD' };

// ── Pure helpers ─────────────────────────────────────────────────────────────────────────────
eq(o.personFromClerkUser({ id: 'u1', first_name: 'Ada', last_name: 'L', primary_email_address_id: 'e2',
                           email_addresses: [{ id: 'e1', email_address: 'x@a' }, { id: 'e2', email_address: 'y@a' }] }),
   { userSub: 'u1', displayName: 'Ada L', email: 'y@a' }, 'webhook (snake_case) user');
eq(o.personFromClerkUser({ id: 'u2', firstName: '', lastName: null, primaryEmailAddressId: 'e1', emailAddresses: [{ id: 'e1', emailAddress: 'z@a' }] }),
   { userSub: 'u2', displayName: null, email: 'z@a' }, 'SDK (camelCase) user without a name');
eq(o.personFromClerkUser(null), null, 'no user');

ok(o.isProtected(OWNER, ENV) && o.isProtected(ALIAS, ENV), 'owner and owner aliases are never offboarded');
ok(o.isProtected(ENV.PUBLIC_TRIAL_USER_ID, ENV), 'trial identity is never offboarded');
ok(o.isProtected('share_link:abc', ENV) && o.isProtected('guest-auth', ENV) && o.isProtected('', ENV), 'non-Clerk ids are never offboarded');
ok(!o.isProtected(GONE, ENV), 'a normal Clerk id can be offboarded');

eq(o.stewardFor(PLATFORM_ORG, ENV), OWNER, 'platform organization → platform owner');
eq(o.stewardFor(OTHER_ORG, ENV), null, 'no steward configured → none (content waits)');
eq(o.stewardFor('_comment', ENV), null, 'config comment key is not an organization');
eq(o.transferLabel(o.formerOwnerName('Ada L', GONE)), 'Transferred from Ada L', 'label with a name');
ok(o.transferLabel(o.formerOwnerName(null, GONE)).startsWith('Transferred from a former user (user_goneCCC'), 'label without a name');

// ── Fakes ────────────────────────────────────────────────────────────────────────────────────
function world({ orgAdmins = null } = {}) {
    const s = {
        tuples: [  // Permify tuples naming GONE
            { entityType: 'org', entityId: PLATFORM_ORG, relation: 'member' },
            { entityType: 'group', entityId: 'g1', relation: 'member' },
            { entityType: 'node', entityId: 'shared-to-them', relation: 'shared_viewer' },
            { entityType: 'node', entityId: 'n-plat-1', relation: 'owner' },
            { entityType: 'node', entityId: 'n-vanished', relation: 'owner' },
        ],
        ownerWrites: [],
        nodes: [  // Neo4j: nodes GONE owns
            { node_id: 'n-plat-1', tenant_id: PLATFORM_ORG }, { node_id: 'n-plat-2', tenant_id: PLATFORM_ORG },
            { node_id: 'n-cust-1', tenant_id: OTHER_ORG },
        ],
        sql: {
            people_directory: [{ user_sub: GONE, display_name: 'Ada L', email: 'ada@x' }],
            role_assignments: [{ assignment_id: 'ra1', assignee_type: 'user', assignee_id: GONE, status: 'active', root: 'shared-to-them' },
                               { assignment_id: 'ra2', assignee_type: 'user', assignee_id: GONE, status: 'active', root: 'cust-shared' }],
            group_members: [{ group_id: 'g1', user_sub: GONE }, { group_id: 'g9', user_sub: GONE }],
            group_orgs: { g1: PLATFORM_ORG, g2: PLATFORM_ORG, g9: OTHER_ORG },
            invitations: [{ invitation_id: 'i-sent', invited_by: GONE, status: 'pending', invited_email: 'p@q', org_id: PLATFORM_ORG },
                          { invitation_id: 'i-to', invited_by: OWNER, status: 'pending', invited_email: 'ADA@x', org_id: PLATFORM_ORG },
                          { invitation_id: 'i-cust', invited_by: GONE, status: 'pending', invited_email: 'r@s', org_id: OTHER_ORG }],
            share_links: [{ link_id: 'l1', owner_sub: GONE, revoked_at: null, org_id: PLATFORM_ORG },
                          { link_id: 'l2', owner_sub: GONE, revoked_at: null, org_id: OTHER_ORG }],
            share_grants: [{ grant_id: 'gr1', root_node_id: 'n-plat-1', issued_by: GONE, status: 'active' },
                           { grant_id: 'gr2', root_node_id: 'n-cust-1', issued_by: GONE, status: 'active' }],
            groups: [{ group_id: 'g2', org_id: PLATFORM_ORG, created_by: GONE }],
            conversations: [{ conversation_id: 'c-personal', user_sub: GONE, org_id: `personal:${GONE}`, status: 'active' },
                            { conversation_id: 'c-org', user_sub: GONE, org_id: PLATFORM_ORG, status: 'active' },
                            { conversation_id: 'c-cust', user_sub: GONE, org_id: OTHER_ORG, status: 'active' }],
            offboarding_log: [], content_transfers: [], user_person_link: [], received_shares_seen: [],
        },
        redisDel: [], redisIncr: [], linksRevoked: [], calls: [],
    };
    const T = s.sql;
    const db = { async query(text, args = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        s.calls.push(sql.slice(0, 40));
        const rows = r => ({ rows: r });
        if (sql.startsWith('SELECT display_name, email FROM people_directory')) return rows(T.people_directory.filter(r => r.user_sub === args[0]));
        if (sql.startsWith('SELECT DISTINCT lower(e) AS email')) {
            const e = T.people_directory.filter(r => r.user_sub === args[0]).map(r => r.email.toLowerCase());
            return rows([...new Set(e)].map(email => ({ email })));
        }
        if (sql.startsWith('SELECT ra.assignment_id, sg.root_node_id FROM role_assignments')) return rows(T.role_assignments.filter(r => r.assignee_id === args[0] && r.status === 'active').map(r => ({ assignment_id: r.assignment_id, root_node_id: r.root })));
        if (sql.startsWith('SELECT gm.group_id, g.org_id FROM group_members')) return rows(T.group_members.filter(r => r.user_sub === args[0]).map(r => ({ group_id: r.group_id, org_id: T.group_orgs[r.group_id] })));
        if (sql.startsWith('SELECT group_id::text AS id, org_id FROM groups')) return rows(args[0].filter(id => T.group_orgs[id]).map(id => ({ id, org_id: T.group_orgs[id] })));
        if (sql.startsWith('SELECT invitation_id, org_id FROM invitations WHERE invited_by')) return rows(T.invitations.filter(r => r.invited_by === args[0] && r.status === 'pending'));
        if (sql.startsWith('SELECT invitation_id, org_id FROM invitations WHERE lower')) return rows(T.invitations.filter(r => args[0].includes(r.invited_email.toLowerCase()) && r.status === 'pending'));
        if (sql.startsWith('SELECT link_id, org_id FROM share_links')) return rows(T.share_links.filter(r => r.owner_sub === args[0] && !r.revoked_at));
        if (sql.startsWith('SELECT grant_id, root_node_id FROM share_grants')) return rows(T.share_grants.filter(r => r.issued_by === args[0] && r.status === 'active'));
        if (sql.startsWith('SELECT group_id, org_id FROM groups')) return rows(T.groups.filter(r => r.created_by === args[0]));
        if (sql.startsWith('SELECT org_id FROM user_person_link') && s.missingLinkTable) throw Object.assign(new Error('relation "user_person_link" does not exist'), { code: '42P01' });
        if (sql.startsWith('SELECT org_id FROM user_person_link')) return rows(T.user_person_link.filter(r => r.user_sub === args[0]));
        if (sql.startsWith('SELECT org_id FROM received_shares_seen') && s.missingSeenTable) throw Object.assign(new Error('relation "received_shares_seen" does not exist'), { code: '42P01' });
        if (sql.startsWith('SELECT org_id FROM received_shares_seen')) return rows(T.received_shares_seen.filter(r => r.user_sub === args[0]));
        if (sql.startsWith('DELETE FROM received_shares_seen')) { T.received_shares_seen = T.received_shares_seen.filter(r => !(r.user_sub === args[0] && (args.length < 2 || r.org_id === args[1]))); return rows([]); }
        if (sql.startsWith('DELETE FROM user_person_link')) { T.user_person_link = T.user_person_link.filter(r => !(r.user_sub === args[0] && (args.length < 2 || r.org_id === args[1]))); return rows([]); }
        if (sql.startsWith('SELECT conversation_id FROM conversations')) return rows(T.conversations.filter(r => r.user_sub === args[0] && r.org_id.startsWith('personal:')));
        if (sql.startsWith('SELECT conversation_id, org_id FROM conversations')) return rows(T.conversations.filter(r => r.user_sub === args[0] && !r.org_id.startsWith('personal:') && r.status === 'active'));
        if (sql.startsWith("UPDATE role_assignments SET status = 'revoked'")) { T.role_assignments.forEach(r => { if (r.assignee_id === args[0] && args[2].includes(r.assignment_id)) { r.status = 'revoked'; r.revoked_by = args[1]; } }); return rows([]); }
        if (sql.startsWith('DELETE FROM group_members')) { T.group_members = T.group_members.filter(r => !(r.user_sub === args[0] && args[1].includes(r.group_id))); return rows([]); }
        if (sql.startsWith("UPDATE invitations SET status = 'cancelled'")) { T.invitations.forEach(r => { if (args[0].includes(r.invitation_id)) r.status = 'cancelled'; }); return rows([]); }
        if (sql.startsWith('UPDATE share_grants SET issued_by')) { T.share_grants.find(g => g.grant_id === args[1]).issued_by = args[0]; return rows([]); }
        if (sql.startsWith('UPDATE role_assignments SET assigned_by')) return rows([]);
        if (sql.startsWith('UPDATE groups SET created_by')) { T.groups.find(g => g.group_id === args[1]).created_by = args[0]; return rows([]); }
        if (sql.startsWith('DELETE FROM conversations')) { T.conversations = T.conversations.filter(r => !(r.user_sub === args[0] && r.org_id.startsWith('personal:'))); return rows([]); }
        if (sql.startsWith("UPDATE conversations SET status = 'deleted'")) { T.conversations.forEach(r => { if (r.user_sub === args[0] && args[1].includes(r.conversation_id)) r.status = 'deleted'; }); return rows([]); }
        if (sql.startsWith('DELETE FROM people_directory')) { T.people_directory = T.people_directory.filter(r => r.user_sub !== args[0]); return rows([]); }
        if (sql.startsWith('INSERT INTO offboarding_log')) { T.offboarding_log.push({ id: args[0], user: args[1], trigger: args[2], status: sql.includes("'failed'") ? 'failed' : 'completed', counts: JSON.parse(args[4]) }); return rows([]); }
        if (sql.startsWith('INSERT INTO content_transfers')) { T.content_transfers.push({ from: args[2], name: args[3], to: args[4], org: args[5], nodes: args[6] }); return rows([]); }
        if (sql.startsWith('INSERT INTO people_directory')) { T.people_directory.push({ user_sub: args[0], display_name: args[1], email: args[2] }); return rows([]); }
        throw new Error(`unexpected SQL: ${sql}`);
    } };
    const permify = {
        async listSubjectTuples(user, types) { return user === GONE ? s.tuples.filter(t => types.includes(t.entityType)) : []; },
        async deleteUserTuple(type, id, rel, user) {
            assert.strictEqual(user, GONE);
            s.tuples = s.tuples.filter(t => !(t.entityType === type && t.entityId === id && t.relation === rel));
        },
        async writeNodeOwner(nodeId, user) { s.ownerWrites.push([nodeId, user]); },
    };
    const bento = {
        async ownedNodes() { return s.nodes.filter(n => !n.moved).map(n => ({ node_id: n.node_id, tenant_id: n.tenant_id })); },
        async nodeTenants(ids) {
            s.nodeTenantCalls = (s.nodeTenantCalls || 0) + 1;
            const known = { 'shared-to-them': PLATFORM_ORG, 'cust-shared': OTHER_ORG, 'n-plat-1': PLATFORM_ORG, 'n-plat-2': PLATFORM_ORG, 'n-cust-1': OTHER_ORG };
            return Object.fromEntries(ids.filter(id => known[id]).map(id => [id, known[id]]));
        },
        async transferOwner(from, transfers) {
            if (s.failTransfer) throw new Error('Bento down');
            const changed = {};
            for (const t of transfers) {
                changed[t.tenant_id] = s.nodes.filter(n => n.tenant_id === t.tenant_id && t.node_ids.includes(n.node_id) && !n.moved).map(n => n.node_id);
                s.nodes.forEach(n => { if (changed[t.tenant_id].includes(n.node_id)) { n.moved = t.to_sub; n.from_name = t.from_name; } });
            }
            return changed;
        },
    };
    const redis = { async del(...k) { s.redisDel.push(...k); }, async incr(k) { s.redisIncr.push(k); } };
    const revokeLink = async (id, ownerSub) => { s.linksRevoked.push([id, ownerSub]); T.share_links.find(l => l.link_id === id).revoked_at = 'now'; };
    const off = o.createOffboarding({ db, permify, redis, bento, revokeLink, orgAdmins, env: ENV, log: { log() {}, error: m => (s.errors = s.errors || []).push(m) } });
    return { s, off };
}

(async () => {
    // ── A full offboarding ──────────────────────────────────────────────────────────────────
    const { s, off } = world();
    const p = await off.plan(GONE);
    eq(p.accessTuples.map(t => t.entityId), [PLATFORM_ORG, 'g1', 'shared-to-them'], 'access tuples exclude node ownership');
    eq(p.ownerTupleNodeIds, ['n-plat-1', 'n-vanished'], 'owner tuples are planned separately');
    eq(p.invitationsToThem.map(i => i.invitation_id), ['i-to'], 'invitation to their email found case-insensitively');
    eq(p.name, 'Ada L', 'name from the directory');
    ok(!off.isEmpty(p), 'something to do');

    const r = await off.apply(p, { trigger: o.TRIGGERS.SWEEP });
    eq(s.tuples, [], 'every Permify tuple naming them is gone (access + owner)');
    eq(s.sql.role_assignments.map(r => r.status), ['revoked', 'revoked'], 'received shares marked revoked, every org (D6)');
    eq(s.sql.group_members, [], 'group membership removed (D6)');
    eq(s.sql.invitations.map(i => i.status), ['cancelled', 'cancelled', 'cancelled'], 'invitations sent and to their email cancelled (D3, D4)');
    eq(s.linksRevoked, [['l1', GONE], ['l2', GONE]], 'their links revoked (D4)');
    eq(s.nodeTenantCalls || 0, 0, 'account deletion needs no tenant lookup');
    eq(s.ownerWrites.sort(), [['n-plat-1', OWNER], ['n-plat-2', OWNER]], 'platform content → platform owner in Permify (D2)');
    eq(s.nodes.filter(n => n.moved).map(n => n.node_id), ['n-plat-1', 'n-plat-2'], 'platform content moved in the graph');
    ok(!s.nodes.find(n => n.node_id === 'n-cust-1').moved, 'no steward for the customer org → content stays');
    eq(r.awaiting_steward, 1, 'counted as awaiting a steward');
    eq(s.sql.share_grants.map(g => g.issued_by), [OWNER, GONE], 'shares they granted move with transferred content only (D5)');
    eq(s.sql.groups[0].created_by, OWNER, 'groups they created move to the steward (D7)');
    eq(s.sql.conversations.map(c => [c.conversation_id, c.status]), [['c-org', 'deleted'], ['c-cust', 'deleted']],
       'personal history deleted; organization history soft-deleted (D1)');
    eq(s.sql.people_directory, [], 'directory row removed');
    ok(s.redisDel.includes(`perm:${GONE}`) && s.redisDel.includes(`perm:${OWNER}`), 'caches of the person and the steward cleared');
    ok(s.redisIncr.includes(`perm_gen:${GONE}`) && s.redisIncr.includes(`perm_gen:${OWNER}`), 'cached answers of the person and the steward unreachable (D-32)');
    ok(s.redisIncr.includes(`perm_version:${PLATFORM_ORG}`) && s.redisIncr.includes(`entcat_version:${PLATFORM_ORG}`), 'versions bumped (AP-30)');
    eq(s.sql.offboarding_log.map(l => [l.user, l.trigger, l.status]), [[GONE, 'sweep', 'completed']], 'one audit row (D8)');
    eq(s.sql.content_transfers, [{ from: GONE, name: 'Ada L', to: OWNER, org: PLATFORM_ORG, nodes: ['n-plat-1', 'n-plat-2'] }],
       'one "Transferred from Ada L" group for the steward (D2)');
    eq(s.nodes.find(n => n.node_id === 'n-plat-1').from_name, 'Ada L', 'each moved node carries the former owner\'s name');

    // ── E1: removed from one organization, account kept (design §2); the remover receives the content ──
    {
        const ACTOR = 'user_adminEEEEEEEEEEEEEEEEEEEEEEEEE';
        const { s: e, off: o1 } = world();
        const p1 = await o1.plan(GONE, { orgId: PLATFORM_ORG, receiver: ACTOR });
        eq(p1.accessTuples.map(t => t.entityId), [PLATFORM_ORG, 'g1', 'shared-to-them'], 'E1: only this org\'s relations, groups and shares');
        eq(p1.ownedNodes.map(n => n.node_id), ['n-plat-1', 'n-plat-2'], 'E1: only this org\'s content');
        await o1.apply(p1, { trigger: o.TRIGGERS.REMOVE_PERSON, actor: ACTOR });
        eq(e.sql.role_assignments.map(r => r.status), ['revoked', 'active'], 'E1: the share in another org stays');
        eq(e.sql.role_assignments[0].revoked_by, ACTOR, 'E1: revoked by the remover');
        eq(e.sql.group_members.map(g => g.group_id), ['g9'], 'E1: the other org\'s group seat stays');
        eq(e.sql.invitations.map(i => i.status), ['cancelled', 'cancelled', 'pending'], 'E1: only this org\'s invitations');
        eq(e.linksRevoked, [['l1', GONE]], 'E1: only this org\'s links');
        eq(e.ownerWrites.sort(), [['n-plat-1', ACTOR], ['n-plat-2', ACTOR]], 'E1: content → the remover, not the steward');
        ok(!e.nodes.find(n => n.node_id === 'n-cust-1').moved, 'E1: other org\'s content untouched');
        eq(e.sql.conversations.map(c => [c.conversation_id, c.status]),
           [['c-personal', 'active'], ['c-org', 'deleted'], ['c-cust', 'active']], 'E1: this org\'s history hidden; personal and other orgs kept');
        eq(e.sql.people_directory.length, 1, 'E1: the account stays, so its directory row stays');
        eq(e.sql.content_transfers.map(t => [t.to, t.org]), [[ACTOR, PLATFORM_ORG]], 'E1: one transfer group for the remover');
        eq(e.tuples.map(t => t.entityId), ['n-vanished'], 'E1: an owner tuple outside this org stays');
        ok(!e.tuples.some(t => t.entityId === PLATFORM_ORG || t.entityId === 'g1' || t.entityId === 'shared-to-them'), 'E1: this org\'s tuples gone');
    }

    // ── A3-M2: an organization with no steward falls back to one of its admins; alert when there is none ──
    {
        const ADMIN = 'user_adminFFFFFFFFFFFFFFFFFFFFFFFFF';
        const asked = [];
        const withAdmin = world({ orgAdmins: async orgId => { asked.push(orgId); return [GONE, ADMIN]; } });
        const pa = await withAdmin.off.plan(GONE);
        eq(asked, [OTHER_ORG], 'admin lookup only for the organization without a steward (configured steward wins)');
        eq(pa.adminFallback, { [OTHER_ORG]: ADMIN }, 'the departing person is never their own receiver; the next admin is');
        const ra = await withAdmin.off.apply(pa, { trigger: o.TRIGGERS.SWEEP });
        eq(ra.awaiting_steward, 0, 'nothing waits for a steward any more');
        ok(withAdmin.s.ownerWrites.some(([n, u]) => n === 'n-cust-1' && u === ADMIN), 'content of the steward-less org → its admin (Permify owner written)');
        ok(!!withAdmin.s.nodes.find(n => n.node_id === 'n-cust-1').moved, 'and moved in the graph');
        eq(withAdmin.s.sql.content_transfers.filter(t => t.org === OTHER_ORG).map(t => t.to), [ADMIN], 'a transfer group for the admin to review');
        eq(withAdmin.s.sql.groups.length, 1, 'platform group unaffected');
        ok(!(withAdmin.s.errors || []).length, 'no alert when a receiver exists');

        const none = world({ orgAdmins: async () => [GONE] });   // the only admin is the departing person
        const pn = await none.off.plan(GONE);
        eq(pn.adminFallback, {}, 'no other admin: no fallback');
        const rn = await none.off.apply(pn, { trigger: o.TRIGGERS.SWEEP });
        eq(rn.awaiting_steward, 1, 'content stays with the person (unchanged behaviour)');
        ok((none.s.errors || []).some(m => /ALERT no steward and no organization admin for org_customer/.test(m)), 'alert logged when no steward and no admin');
        ok(!none.s.nodes.find(n => n.node_id === 'n-cust-1').moved, 'nothing moved without a receiver');

        // The admin lookup failing (Clerk down) must never block revoking access.
        const broken = world({ orgAdmins: async () => { throw new Error('clerk 503'); } });
        broken.s.sql.groups.push({ group_id: 'g3', org_id: OTHER_ORG, created_by: GONE });
        const pb = await broken.off.plan(GONE);
        eq([pb.adminFallback, Object.keys(pb.adminLookupFailed)], [{}, [OTHER_ORG]], 'lookup failure: no fallback, recorded');
        const rb = await broken.off.apply(pb, { trigger: o.TRIGGERS.SWEEP });
        eq(broken.s.tuples, [], 'access (Permify tuples) is still revoked when the admin lookup fails');
        eq(broken.s.sql.group_members, [], 'group memberships still removed');
        eq([rb.awaiting_steward, rb.groups_awaiting_steward], [1, 1], 'content and the departed creator\'s groups are counted as waiting');
        ok((broken.s.errors || []).some(m => /admin lookup failed for org_customer/.test(m)) && (broken.s.errors || []).some(m => /group\(s\) created by/.test(m)),
           'loud logs for the failed lookup and for groups with no receiver');
        eq(broken.s.sql.groups.find(g => g.group_id === 'g3').created_by, GONE, 'a group with no receiver stays put');
        ok(/adminLookupFailed && p\.adminLookupFailed\[orgKey\] \? 'admin_lookup_failed' : 'groups'/.test(fs.readFileSync(path.join(__dirname, '../utils/offboarding.js'), 'utf8')),
           'the groups alert carries admin_lookup_failed when that was the cause');

        const noLookup = world();   // lookup not wired: same as before, but loud
        const pl = await noLookup.off.plan(GONE);
        eq(pl.adminFallback, {}, 'without an orgAdmins lookup there is no fallback');
        await noLookup.off.apply(pl, { trigger: o.TRIGGERS.SWEEP });
        ok((noLookup.s.errors || []).length === 1, 'and the alert is still raised');

        const pages = [Array.from({ length: 100 }, (_, i) => ({ role: 'org:member', createdAt: i, publicUserData: { userId: `user_m${i}` } })),
                       [{ role: 'org:admin', createdAt: 300, publicUserData: { userId: 'user_late' } },
                        { role: 'org:admin', createdAt: 100, publicUserData: { userId: 'user_early' } }]];
        const clerk = { organizations: { async getOrganizationMembershipList({ offset }) { return { data: pages[offset / 100] || [] }; } } };
        eq(await require('../utils/org_admins').createOrgAdmins(clerk)('org_x'), ['user_early', 'user_late'], 'org admins: paged, admin roles only, oldest first');

        const idx = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
        const rec = fs.readFileSync(path.join(__dirname, '../scripts/reconcile_offboarding.js'), 'utf8');
        ok(/orgAdmins: /.test(idx) && /orgAdmins: /.test(rec), 'gateway and sweep script both wire the admin lookup');
        ok(require('../utils/log_event').LOG_EVENTS.OFFBOARDING_NO_RECEIVER === 'offboarding.no_receiver', 'alert is a registered log event');
    }

    // ── Idempotent ──────────────────────────────────────────────────────────────────────────
    s.nodes = s.nodes.filter(n => !n.moved);   // what ownedNodes returns now: only the customer node, still theirs
    const again = await off.plan(GONE);
    eq([off.countsOf(again).owned_nodes, off.awaitingSteward(again)], [0, 1], 'the node awaiting a steward is reported, not actionable');
    ok(off.isEmpty(again), 'so a re-run does nothing (no repeated audit rows while a steward is missing)');
    const third = await off.offboard(GONE, { trigger: o.TRIGGERS.SWEEP });
    eq(third, { skipped: true, reason: 'nothing_to_do' }, 'a re-run with nothing left writes nothing');
    eq(s.sql.offboarding_log.length, 1, 'no second audit row');

    // ── Protected ids never touched ────────────────────────────────────────────────────────
    const w2 = world();
    eq(await w2.off.offboard(ALIAS, { trigger: o.TRIGGERS.USER_DELETED }), { skipped: true, reason: 'protected' }, 'owner alias refused');
    eq(w2.s.calls.length, 0, 'not even a read for a protected id');

    // ── Failure is recorded and rethrown ───────────────────────────────────────────────────
    const w3 = world();
    w3.s.failTransfer = true;
    await assert.rejects(() => w3.off.offboard(GONE, { trigger: o.TRIGGERS.USER_DELETED }), /Bento down/); passed++;
    eq(w3.s.sql.offboarding_log.map(l => l.status), ['failed'], 'failure written to the audit log (500 → Clerk retries)');

    // ── Directory upsert ───────────────────────────────────────────────────────────────────
    const w4 = world();
    await w4.off.upsertPerson({ userSub: 'user_newEEEEEEEEEEEEEEEEEEEEEEEEEEEEE', displayName: 'New', email: 'n@x' });
    ok(w4.s.sql.people_directory.some(r => r.display_name === 'New'), 'webhook user.created/updated fills the directory');

    // ── Wiring ─────────────────────────────────────────────────────────────────────────────
    const index = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
    ok(/event\.type === 'user\.deleted'[\s\S]{0,600}offboarding\.offboard\([\s\S]{0,400}status\(500\)/.test(index), 'user.deleted → offboard, 500 on failure');
    ok(/user\.created' \|\| event\.type === 'user\.updated'[\s\S]{0,200}upsertPerson/.test(index), 'directory kept from user.created/updated');
    ok(!/user\.created: \$\{primaryEmail\}/.test(index), 'no email address in the user.created log line');
    const deploy = fs.readFileSync(path.join(__dirname, '../../scripts/build-deploy-gateway.sh'), 'utf8');
    ok(/maintenance_run\.js --mode=offboarding_sweep/.test(deploy) && require('../config/maintenance.json').modes.offboarding_sweep.steps.includes('reconcile_offboarding'), 'the sweep runs after every gateway deploy, under the maintenance lock');
    const sweep = fs.readFileSync(path.join(__dirname, '../scripts/reconcile_offboarding.js'), 'utf8');
    ok(/platform owner is not found/.test(sweep) && /max_people_per_run/.test(sweep) && /=== 404 \? 'gone'/.test(sweep),
       'sweep guards: owner must exist, cap per run, only a 404 counts as gone');

    // ── Graph paused on purpose (decision D-7) ──────────────────────────────────────────────
    const NOW = Date.parse('2026-12-01T03:30:00Z');
    const MAX = o.CONFIG.sweep.max_days_skipped;
    ok(Number.isInteger(MAX) && MAX > 0, 'sweep.max_days_skipped is configured');
    eq(o.sweepSkipVerdict(null, NOW), { baseline: true, stale: false, days: null }, 'no record → baseline, not stale');
    eq(o.sweepSkipVerdict('not a date', NOW), { baseline: true, stale: false, days: null }, 'unreadable record → baseline');
    eq(o.sweepSkipVerdict('2026-11-30T03:30:00Z', NOW), { baseline: false, stale: false, days: 1 }, 'one day ago → skip quietly');
    eq(o.sweepSkipVerdict(new Date(NOW - (MAX - 1) * 86400000 - 1000).toISOString(), NOW).stale, false, 'just under the limit → not stale');
    eq(o.sweepSkipVerdict(new Date(NOW - MAX * 86400000).toISOString(), NOW).stale, true, 'limit reached → stale (job fails, alert)');
    eq(o.sweepSkipVerdict('2026-11-20T00:00:00Z', NOW, 30).stale, false, 'limit taken from the argument');
    ok(/^maintenance:/.test(o.SWEEP_LAST_COMPLETED_KEY), 'last-completed key is a named constant');
    // Wiring: typed outage from Bento → skip only before any change; record each completed sweep.
    const linkBentoSrc = fs.readFileSync(path.join(__dirname, '../utils/link_bento.js'), 'utf8');   // shared client since guest-grouped 36.2
    ok(/require\('..\/utils\/link_bento'\)/.test(sweep) && /isGraphUnavailableResult\(errBody\)[\s\S]{0,120}GraphUnavailableError/.test(linkBentoSrc), 'Bento graph_unavailable → GraphUnavailableError (shared client)');
    ok(/if \(!isFatalToolError\(err\) \|\| changing\) throw err;/.test(sweep), 'skip only for a graph outage before --apply starts');
    ok(/changing = true;[\s\S]{0,80}for \(const p of plans\)/.test(sweep), 'changing is set before the first offboarding');
    ok(/redis\.set\(SWEEP_LAST_COMPLETED_KEY/.test(sweep), 'completed sweeps are recorded');
    const bentoSrv = fs.readFileSync(path.join(__dirname, '../../src/mcp_server/cortex_os_mentalmodel_http_server.py'), 'utf8');
    ok(/tool_errors\.is_graph_outage\(e\)[\s\S]{0,400}send_response\(503\)/.test(bentoSrv), 'Bento internal routes answer 503 graph_unavailable');
    const pyErrors = fs.readFileSync(path.join(__dirname, '../../src/mcp_server/tool_errors.py'), 'utf8');
    const jsErrors = fs.readFileSync(path.join(__dirname, '../utils/user_errors.js'), 'utf8');
    const pyCode = /GRAPH_UNAVAILABLE = "([a-z_]+)"/.exec(pyErrors)[1];
    const jsCode = /const GRAPH_UNAVAILABLE = '([a-z_]+)'/.exec(jsErrors)[1];
    eq(pyCode, jsCode, 'Bento and gateway use the same graph_unavailable code');


    // ── "This is me" link (design 2026-12-15 §3.2b; migration 021) ─────────────────────────────────
    {
        const strip = w => { const T = w.s.sql; T.role_assignments = []; T.group_members = []; T.invitations = []; T.share_links = []; T.share_grants = [];
                             T.groups = []; T.conversations = []; T.people_directory = []; w.s.tuples = []; w.s.nodes = []; };
        // link-only user: not "nothing to do"; the row is deleted; the audit counts it
        const w = world(); strip(w);
        w.s.sql.user_person_link = [{ user_sub: GONE, org_id: PLATFORM_ORG, person_node_id: 'p-gone' }, { user_sub: GONE, org_id: OTHER_ORG, person_node_id: 'p-gone' }];
        const lp = await w.off.plan(GONE);
        eq(w.off.countsOf(lp).person_link, 2, 'the plan counts the link');
        ok(!w.off.isEmpty(lp), 'a user whose only data is a link is not empty');
        const res = await w.off.offboard(GONE, { trigger: o.TRIGGERS.USER_DELETED });
        ok(!res.skipped, 'not nothing_to_do');
        eq(w.s.sql.user_person_link, [], 'every link row deleted on account deletion');
        eq(w.s.sql.offboarding_log[0].counts.planned.person_link, 2, 'the audit row counts the link');
        ok(w.s.redisIncr.includes(`perm_gen:${GONE}`), 'cache generation bumped after the row is gone');
        // remove from one organization: that organization's row only
        const w2 = world(); strip(w2);
        w2.s.sql.user_person_link = [{ user_sub: GONE, org_id: PLATFORM_ORG, person_node_id: 'p-gone' }, { user_sub: GONE, org_id: OTHER_ORG, person_node_id: 'p-gone' }];
        await w2.off.offboard(GONE, { trigger: o.TRIGGERS.REMOVE_PERSON, orgId: PLATFORM_ORG });
        eq(w2.s.sql.user_person_link.map(r => r.org_id), [OTHER_ORG], 'organization removal deletes that organization\'s link only');
    }

    {   // migration 021 not applied yet: the revoke still completes, and the missing table is logged loudly
        const w = world(); w.s.missingLinkTable = true;
        const res = await w.off.offboard(GONE, { trigger: o.TRIGGERS.USER_DELETED });
        ok(!res.skipped && w.s.tuples.length === 0, 'offboarding completes without the user_person_link table');
        ok((w.s.errors || []).some(m => m.includes('user_person_link is missing')), 'the missing migration is logged at error level');
    }

    // ── "Shared with me" last-seen row (design 2026-12-11 Rev 3.1; migration 023), mirrors user_person_link ──
    {
        const strip = w => { const T = w.s.sql; T.role_assignments = []; T.group_members = []; T.invitations = []; T.share_links = []; T.share_grants = [];
                             T.groups = []; T.conversations = []; T.people_directory = []; w.s.tuples = []; w.s.nodes = []; };
        const seen = [{ user_sub: GONE, org_id: PLATFORM_ORG, last_seen_at: 'x' }, { user_sub: GONE, org_id: OTHER_ORG, last_seen_at: 'x' }];
        const w = world(); strip(w);
        w.s.sql.received_shares_seen = seen.map(r => ({ ...r }));
        const sp = await w.off.plan(GONE);
        eq(w.off.countsOf(sp).received_seen, 2, 'the plan counts the seen rows');
        ok(!w.off.isEmpty(sp), 'a user whose only data is a seen row is not empty');
        const res = await w.off.offboard(GONE, { trigger: o.TRIGGERS.USER_DELETED });
        ok(!res.skipped, 'seen-only user is offboarded');
        eq(w.s.sql.received_shares_seen, [], 'every seen row deleted on account deletion');
        ok(w.off.isEmpty(await w.off.plan(GONE)), 'a second run is empty');
        const w2 = world(); strip(w2);
        w2.s.sql.received_shares_seen = seen.map(r => ({ ...r }));
        await w2.off.offboard(GONE, { trigger: o.TRIGGERS.REMOVE_PERSON, orgId: PLATFORM_ORG });
        eq(w2.s.sql.received_shares_seen.map(r => r.org_id), [OTHER_ORG], 'organization removal deletes that organization\'s row only');
        const w3 = world(); w3.s.missingSeenTable = true;
        const r3 = await w3.off.offboard(GONE, { trigger: o.TRIGGERS.USER_DELETED });
        ok(!r3.skipped && w3.s.tuples.length === 0, 'offboarding completes without the received_shares_seen table');
        ok((w3.s.errors || []).some(m => m.includes('received_shares_seen is missing')), 'the missing migration 023 is logged at error level');
    }
    console.log(`verify_offboarding: ${passed} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
