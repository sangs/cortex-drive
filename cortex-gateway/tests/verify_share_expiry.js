'use strict';
/**
 * D-40: share expiry sweep and change expiry (utils/share_expiry.js). Fake db/permify/redis.
 *   node tests/verify_share_expiry.js
 */
const assert = require('assert');
const { createShareExpiry } = require('../utils/share_expiry');
const { createShareAccess } = require('../utils/share_access');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const NOW = new Date('2026-12-09T12:00:00Z');
const PAST = new Date('2026-12-01T00:00:00Z');
const FUTURE = new Date('2027-01-01T00:00:00Z');

function harness({ failDeleteFor = null, throwDeleteFor = null } = {}) {
    const st = {
        grants: { g1: { grant_id: 'g1', grant_type: 'node', authz_model: 'legacy', root_node_id: 'n1', child_node_ids: ['c1'], expires_at: PAST, status: 'active' },
                  g2: { grant_id: 'g2', grant_type: 'node', authz_model: 'legacy', root_node_id: 'n2', child_node_ids: [], expires_at: FUTURE, status: 'active' },
                  g3: { grant_id: 'g3', grant_type: 'node', authz_model: 'legacy', root_node_id: 'n3', child_node_ids: [], expires_at: PAST, status: 'active' } },
        assigns: { a1: { assignment_id: 'a1', resource_id: 'g1', assignee_type: 'user', assignee_id: 'alice', expires_at: PAST, status: 'active' },
                   a2: { assignment_id: 'a2', resource_id: 'g2', assignee_type: 'user', assignee_id: 'bob', expires_at: FUTURE, status: 'active' },
                   a3: { assignment_id: 'a3', resource_id: 'g3', assignee_type: 'group', assignee_id: '11111111-2222-3333-4444-555555555555', expires_at: PAST, status: 'active' } },
        links: { l1: { link_id: 'l1', root_node_ids: ['r1'], expires_at: PAST, revoked_at: null, owner_sub: 'owner' },
                 l2: { link_id: 'l2', root_node_ids: ['r2'], expires_at: FUTURE, revoked_at: null, owner_sub: 'owner' } },
        invites: { i1: { invitation_id: 'i1', invitation_type: 'share', resource_id: 'g1', expires_at: null, status: 'pending' },      // grant g1 expired
                   i2: { invitation_id: 'i2', invitation_type: 'share', resource_id: 'g2', expires_at: FUTURE, status: 'pending' },   // still valid
                   i3: { invitation_id: 'i3', invitation_type: 'group', resource_id: 'grp', expires_at: PAST, status: 'pending' } },   // own expiry passed
        deletes: [], linkDeletes: [], redisDel: [], incr: [],
    };
    st.inviteExpired = (i, now) => {
        if (i.status !== 'pending') return false;
        if (i.expires_at && i.expires_at <= now) return true;
        if (i.invitation_type !== 'share') return false;
        const g = st.grants[i.resource_id];
        return !g || g.status !== 'active' || !!(g.expires_at && g.expires_at <= now);
    };
    const db = { async query(sql, p = []) {
        const t = sql.replace(/\s+/g, ' ').trim();
        if (t.startsWith('SELECT g.grant_id')) {
            const rows = [];
            for (const a of Object.values(st.assigns)) {
                const g = st.grants[a.resource_id];
                if (!g || g.status !== 'active' || a.status !== 'active') continue;
                if ((g.expires_at && g.expires_at <= p[0]) || (a.expires_at && a.expires_at <= p[0])) {
                    rows.push({ ...g, grant_expires: g.expires_at, assignment_id: a.assignment_id, assignee_type: a.assignee_type,
                                assignee_id: a.assignee_id, assignment_expires: a.expires_at });
                }
            }
            return { rows };
        }
        if (t.startsWith('SELECT link_id::text')) return { rows: Object.values(st.links).filter(l => !l.revoked_at && l.expires_at && l.expires_at <= p[0] && l.root_node_ids.length) };
        if (t.startsWith("UPDATE role_assignments SET status = 'expired'")) { const a = st.assigns[p[0]]; if (a && a.status === 'active') a.status = 'expired'; return { rowCount: 1 }; }
        if (t.startsWith("UPDATE share_grants SET status = 'expired'")) {
            const open = Object.values(st.assigns).some(a => a.resource_id === p[0] && a.status === 'active');
            if (!open) st.grants[p[0]].status = 'expired'; return { rowCount: open ? 0 : 1 };
        }
        if (t.startsWith('SELECT count(*)::int AS n FROM invitations')) return { rows: [{ n: Object.values(st.invites).filter(i => st.inviteExpired(i, p[0])).length }] };
        if (t.startsWith("UPDATE invitations SET status = 'expired' WHERE status")) {
            let n = 0; for (const i of Object.values(st.invites)) if (st.inviteExpired(i, p[0])) { i.status = 'expired'; n++; } return { rowCount: n };
        }
        if (t.startsWith('UPDATE invitations SET expires_at')) { for (const i of Object.values(st.invites)) if (i.resource_id === p[0] && i.status === 'pending') i.expires_at = p[1]; return { rowCount: 1 }; }
        if (t.startsWith('SELECT DISTINCT user_sub FROM group_members')) return { rows: [{ user_sub: 'gina' }, { user_sub: 'gus' }] };
        if (t.startsWith('SELECT DISTINCT org_id FROM groups')) return { rows: [{ org_id: 'org1' }] };
        if (t.startsWith('UPDATE share_links SET root_node_ids')) { st.links[p[0]].root_node_ids = p[1]; return { rowCount: 1 }; }
        if (t.startsWith('UPDATE share_grants SET expires_at')) { const g = st.grants[p[0]]; if (!g || g.status !== 'active') return { rowCount: 0 }; g.expires_at = p[1]; return { rowCount: 1 }; }
        if (t.startsWith('UPDATE role_assignments SET expires_at')) { for (const a of Object.values(st.assigns)) if (a.resource_id === p[0] && a.status === 'active') a.expires_at = p[1]; return { rowCount: 1 }; }
        if (t.startsWith('UPDATE share_links SET expires_at')) { const l = st.links[p[0]]; if (!l || l.revoked_at) return { rowCount: 0 }; l.expires_at = p[1]; return { rowCount: 1 }; }
        throw new Error('unexpected SQL: ' + t.slice(0, 60));
    } };
    const permify = {
        audienceSubject: (type, id) => (type === 'group' ? { type: 'group', id, relation: 'member' } : { type: 'user', id }),
        async revokeNodeAccess(node, subject) { if (subject.id === throwDeleteFor) throw new Error('malformed grant'); if (subject.id === failDeleteFor) throw new Error('permify down'); st.deletes.push(`${node}@${subject.type}:${subject.id}`); },
        async revokeNodeLink(root, link) { st.linkDeletes.push(`${root}@${link}`); },
    };
    const redis = { async del(...k) { st.redisDel.push(...k); }, async incr(k) { st.incr.push(k); } };
    const quiet = { log() {}, error() {} };
    const expiry = createShareExpiry({ db, permify, shareAccess: createShareAccess({ permify, log: quiet }), redis, log: quiet, now: () => NOW });
    return { st, expiry };
}

(async () => {
    {   // dry run: lists, removes nothing
        const { st, expiry } = harness();
        const r = await expiry.sweep();
        eq([r.apply, r.assignments, r.links, r.removed, st.deletes.length], [false, 2, 1, 0, 0], 'dry run lists 2 expired assignments + 1 link, removes nothing');
    }
    {   // apply: exact deletes on the ROOT only, records expired, caches cleared
        const { st, expiry } = harness();
        const r = await expiry.sweep({ apply: true, actor: 'test' });
        eq(st.deletes.sort(), ['n1@user:alice', 'n3@group:11111111-2222-3333-4444-555555555555'], 'one exact delete per expired audience, on the root (AP-31: same as revoke)');
        eq(st.linkDeletes, ['r1@l1'], 'expired link: its root tuple deleted');
        eq([st.assigns.a1.status, st.assigns.a2.status, st.assigns.a3.status], ['expired', 'active', 'expired'], 'only expired assignments marked');
        eq([st.grants.g1.status, st.grants.g2.status], ['expired', 'active'], 'expired grant marked once no active assignment is left');
        eq(st.links.l1.root_node_ids, [], 'expired link record no longer lists roots');
        eq(r.removed, 3, 'summary counts removals');
        eq(st.incr.includes('perm_version:org1'), true, "group: the organization's permission version is bumped");
        eq(['perm:alice', 'perm:gina', 'perm:gus', 'perm:share_link:l1'].every(k => st.redisDel.includes(k)), true, 'user, group members and link caches cleared');
        const again = await expiry.sweep({ apply: true });
        eq([again.assignments, again.links], [0, 0], 'second run finds nothing (idempotent)');
    }
    {   // a failed Permify delete keeps the record active, to retry
        const { st, expiry } = harness({ failDeleteFor: 'alice' });
        const r = await expiry.sweep({ apply: true });
        eq([r.failed, st.assigns.a1.status, st.grants.g1.status], [1, 'active', 'active'], 'failure: record stays active and is retried next run');
    }
    {   // A2-M2: one throwing grant does not abort the sweep; the others are still processed and the failure counted
        const { st, expiry } = harness({ throwDeleteFor: 'alice' });
        const r = await expiry.sweep({ apply: true });
        eq([r.failed >= 1, st.assigns.a1.status, st.assigns.a3.status, st.linkDeletes], [true, 'active', 'expired', ['r1@l1']], 'malformed grant: counted, rest of sweep continues');
    }
    {   // A2-M1: pending invitations of expired grants / past expiry are expired by the sweep; valid ones kept
        const { st, expiry } = harness();
        const dry = await expiry.sweep();
        eq([dry.invitations, st.invites.i1.status], [2, 'pending'], 'dry run counts 2 invitations, changes none');
        const r = await expiry.sweep({ apply: true });
        eq([r.invitations, st.invites.i1.status, st.invites.i2.status, st.invites.i3.status], [2, 'expired', 'pending', 'expired'], 'sweep expires dead invitations only');
        const { st: st2, expiry: e2 } = harness();
        await e2.changeExpiry({ kind: 'grant', id: 'g2', expiresAt: '2027-09-01T00:00:00Z', actor: 'o' });
        eq(st2.invites.i2.expires_at.toISOString(), '2027-09-01T00:00:00.000Z', 'changeExpiry updates pending invitations');
        await e2.changeExpiry({ kind: 'grant', id: 'g2', expiresAt: '2026-12-09T11:00:00Z', actor: 'o' });
        eq(st2.invites.i2.status, 'expired', 'shortening into the past expires its pending invitation');
    }
    {   // change expiry
        const { st, expiry } = harness();
        const ext = await expiry.changeExpiry({ kind: 'grant', id: 'g2', expiresAt: '2027-06-01T00:00:00Z', actor: 'owner' });
        eq([ext.ok, ext.endedNow, st.grants.g2.expires_at.toISOString(), st.assigns.a2.expires_at.toISOString()],
           [true, false, '2027-06-01T00:00:00.000Z', '2027-06-01T00:00:00.000Z'], 'extend: grant and its assignments updated, access kept');
        const clear = await expiry.changeExpiry({ kind: 'grant', id: 'g2', expiresAt: null, actor: 'owner' });
        eq([clear.ok, st.grants.g2.expires_at], [true, null], 'clear: no expiry');
        const end = await expiry.changeExpiry({ kind: 'grant', id: 'g2', expiresAt: '2026-12-09T11:00:00Z', actor: 'owner' });
        eq([end.ok, end.endedNow, st.assigns.a2.status, st.deletes.includes('n2@user:bob')], [true, true, 'expired', true], 'shorten into the past: access ends now');
        const link = await expiry.changeExpiry({ kind: 'link', id: 'l2', expiresAt: '2027-02-01T00:00:00Z', actor: 'owner' });
        eq([link.ok, st.links.l2.expires_at.toISOString()], [true, '2027-02-01T00:00:00.000Z'], 'link expiry changed');
        eq((await expiry.changeExpiry({ kind: 'grant', id: 'nope', expiresAt: null })).status, 404, 'unknown grant: 404');
        eq((await expiry.changeExpiry({ kind: 'grant', id: 'g1', expiresAt: 'not-a-date' })).status, 400, 'bad date: 400');
    }
    console.log(`verify_share_expiry: ${passed} checks passed`);
})().catch(e => { console.error('verify_share_expiry FAILED:', e.message); process.exit(1); });
