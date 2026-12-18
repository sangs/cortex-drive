'use strict';
/**
 * D-20 / AP-31: every share path, against a REAL Permify. For each path: grant through utils/share_access.js, check
 * the audience can view the shared item AND its parts (inheritance), revoke through the same module, then READ
 * Permify: no shared_viewer tuple for that audience may remain and the parts must be invisible again.
 * Until D-20 the person-share revoke deleted on the children only and left the root tuple (and access) in place;
 * stubbed tests could not see that.
 *
 *   docker run -d --name permify-probe --platform linux/amd64 -p 13476:3476 \
 *     <the image pinned in scripts/build-deploy-permify.sh> serve --database-engine=memory
 *   PERMIFY_LIVE_URL=http://localhost:13476 node tests/integration/verify_share_access_live.js
 *
 * Skips (exit 0) when PERMIFY_LIVE_URL is not set. Local Permify only; throwaway tenants.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const LIVE = process.env.PERMIFY_LIVE_URL;
if (!LIVE) { console.log('verify_share_access_live: skipped (PERMIFY_LIVE_URL not set)'); process.exit(0); }
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(LIVE)) {
    console.error('PERMIFY_LIVE_URL must be a local Permify (http://localhost:<port>)'); process.exit(1);
}

const SCHEMA = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'permify', 'authorization_schema.perm'), 'utf8');
const tup = (et, eid, rel, st, sid, srel) => ({ entity: { type: et, id: eid }, relation: rel, subject: { type: st, id: sid, ...(srel ? { relation: srel } : {}) } });
// root ─parent─ part1 ─parent─ part2 (as ingestion writes them); island nodes i1, i2 stand alone; owner owns all.
const FIXTURE = [
    tup('node', 'part1', 'parent', 'node', 'root'), tup('node', 'part2', 'parent', 'node', 'part1'),
    ...['root', 'part1', 'part2', 'i1', 'i2', 'i3'].map(n => tup('node', n, 'owner', 'user', 'owner')),
    tup('group', 'g1', 'member', 'user', 'gina'),
    tup('node', 'root', 'shared_viewer', 'user', 'other'),   // someone else's share: must survive every revoke
];

async function post(tenant, p, body) {
    const r = await fetch(`${LIVE}/v1/tenants/${tenant}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${p} → ${r.status} ${JSON.stringify(j)}`);
    return j;
}
async function shareTuples(tenant) {
    const d = await post(tenant, '/data/relationships/read', { metadata: { snap_token: '' }, filter: { entity: { type: 'node', ids: [] }, relation: 'shared_viewer' }, page_size: 100 });
    return (d.tuples || []).map(t => `${t.entity.id}@${t.subject.type}:${t.subject.id}`).sort();
}
async function canView(tenant, node, user) {
    const d = await post(tenant, '/permissions/check', { metadata: { snap_token: '', schema_version: '', depth: 20 },
        entity: { type: 'node', id: node }, permission: 'can_view', subject: { type: 'user', id: user } });
    return d.can === 'CHECK_RESULT_ALLOWED';
}

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };

(async () => {
    const permifyPath = require.resolve('../../utils/permify_gateway.js');
    const accessPath = require.resolve('../../utils/share_access.js');
    const setup = async i => {
        const tenant = `share${Date.now()}x${i}`;
        await post(tenant, '/schemas/write', { schema: SCHEMA });
        await post(tenant, '/data/write', { metadata: { schema_version: '' }, tuples: FIXTURE, attributes: [] });
        Object.assign(process.env, { PERMIFY_API_URL: LIVE, PERMIFY_TENANT_ID: tenant, NODE_ENV: 'test' });
        delete process.env.PERMIFY_API_TOKEN;
        delete require.cache[permifyPath]; delete require.cache[accessPath];
        const permify = require(permifyPath);
        const { createShareAccess } = require(accessPath);
        return { tenant, sa: createShareAccess({ permify, log: { error() {} } }) };
    };
    const NODE_GRANT = { grant_type: 'node', authz_model: 'legacy', root_node_id: 'root', child_node_ids: ['part1', 'part2'] };  // children recorded, never written
    const ISLAND = { grant_type: 'graph_island', authz_model: 'legacy', root_node_id: 'i1', child_node_ids: ['i1', 'i2'] };
    const baseline = ['root@user:other'];

    // 1. Person share of an item (the BERT case) + 2. invite activation (same call) + 3. remove one person.
    for (const [i, [label, audience, viewer]] of [['person share', { type: 'user', id: 'mia' }, 'mia'],
                                                 ['group share', { type: 'group', id: 'g1' }, 'gina']].entries()) {
        const { tenant, sa } = await setup(i);
        await sa.grantShareAccess(NODE_GRANT, audience, null);
        const subj = audience.type === 'group' ? 'group:g1' : 'user:mia';
        eq(await shareTuples(tenant), [...baseline, `root@${subj}`].sort(), `${label}: exactly ONE tuple, on the root`);
        ok(await canView(tenant, 'part2', viewer), `${label}: parts visible through parent (inheritance)`);
        eq(await sa.revokeShareAccess(NODE_GRANT, [audience]), 0, `${label}: revoke reports no failure`);
        eq(await shareTuples(tenant), baseline, `${label}: revoke leaves no tuple for the audience; others' shares untouched`);
        ok(!(await canView(tenant, 'root', viewer)) && !(await canView(tenant, 'part2', viewer)), `${label}: root and parts invisible after revoke`);
    }

    // 4. D-40: an EXPIRED share must end up DENIED. Permify stores no expiry (it ignored the old OpenFGA-style field),
    //    so the share is allowed until the expiry sweep (utils/share_expiry.js) removes it with the same exact delete.
    //    Until 2026-12-09 this case only checked that a manual revoke removed the tuple, and never checked denial.
    {
        const { tenant, sa } = await setup(4);
        const past = new Date(Date.now() - 86400000).toISOString();
        await sa.grantShareAccess(NODE_GRANT, { type: 'user', id: 'mia' }, past);
        eq(await shareTuples(tenant), [...baseline, 'root@user:mia'].sort(), 'expiring share: one plain tuple (Permify keeps no expiry)');
        ok(await canView(tenant, 'part2', 'mia'), 'before the sweep Permify still allows it (why the sweep exists, D-40)');
        const permify = require(permifyPath);
        const { createShareExpiry } = require('../../utils/share_expiry');
        const row = { grant_id: 'g-exp', ...NODE_GRANT, grant_expires: past, assignment_id: 'a-exp', assignee_type: 'user', assignee_id: 'mia' };
        const db = { async query(sql) {
            if (/^\s*SELECT g\.grant_id/.test(sql)) return { rows: [row] };
            if (/^\s*SELECT link_id::text/.test(sql)) return { rows: [] };
            return { rows: [], rowCount: 1 };
        } };
        const redis = { async del() {}, async incr() {} };
        const r = await createShareExpiry({ db, permify, shareAccess: sa, redis, log: { log() {}, error() {} } }).sweep({ apply: true, actor: 'live-test' });
        eq([r.removed, r.failed], [1, 0], 'sweep removed the expired share');
        eq(await shareTuples(tenant), baseline, 'sweep: no tuple left for the expired audience');
        ok(!(await canView(tenant, 'root', 'mia')) && !(await canView(tenant, 'part2', 'mia')), 'EXPIRED share is DENIED (root and parts)');
    }

    // 5. Graph island: one tuple per chosen node; re-share adds/removes chosen nodes; revoke removes all.
    {
        const { tenant, sa } = await setup(3);
        const mia = { type: 'user', id: 'mia' };
        await sa.grantShareAccess(ISLAND, mia, null);
        eq(await shareTuples(tenant), [...baseline, 'i1@user:mia', 'i2@user:mia'].sort(), 'island: one tuple per chosen node');
        const changed = { ...ISLAND, child_node_ids: ['i1', 'i3'] };
        eq(await sa.refreshShareAccess(ISLAND, changed, [mia]), 0, 'island re-share: no failure');
        eq(await shareTuples(tenant), [...baseline, 'i1@user:mia', 'i3@user:mia'].sort(), 'island re-share: i2 removed, i3 added');
        await sa.revokeShareAccess(changed, [mia]);
        eq(await shareTuples(tenant), baseline, 'island revoke leaves nothing');
    }

    // 6. Re-share of an item whose parts changed writes nothing (root unchanged), and revoke still clears it.
    {
        const { tenant, sa } = await setup(4);
        const mia = { type: 'user', id: 'mia' };
        await sa.grantShareAccess(NODE_GRANT, mia, null);
        await sa.refreshShareAccess(NODE_GRANT, { ...NODE_GRANT, child_node_ids: ['part1', 'part2', 'part3'] }, [mia]);
        eq(await shareTuples(tenant), [...baseline, 'root@user:mia'].sort(), 'item re-share with new parts: still one root tuple');
        await sa.revokeShareAccess(NODE_GRANT, [mia]);
        eq(await shareTuples(tenant), baseline, 'item revoke after re-share leaves nothing');
    }

    console.log(`verify_share_access_live: ${passed} checks passed against ${LIVE}`);
})().catch(e => { console.error('verify_share_access_live FAILED:', e.message); process.exit(1); });
