'use strict';

/**
 * S2-104 probe: how many `parent` levels does a Permify lookup reach at a given depth?
 * Reports only (no asserts yet). Never point at production: it creates a throwaway tenant.
 *
 *   docker run -d --name permify-probe --platform linux/amd64 -p 13476:3476 \
 *     <the image pinned in scripts/build-deploy-permify.sh> serve --database-engine=memory
 *   PERMIFY_LIVE_URL=http://localhost:13476 node tests/integration/verify_permify_depth_live.js
 */

const fs = require('fs');
const path = require('path');

const LIVE = process.env.PERMIFY_LIVE_URL;
if (!LIVE) { console.log('verify_permify_depth_live: skipped (PERMIFY_LIVE_URL not set)'); process.exit(0); }
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(LIVE)) {
    console.error('PERMIFY_LIVE_URL must be a local Permify (http://localhost:<port>)'); process.exit(1);
}

const fetch = (...a) => import('node-fetch').then(({ default: f }) => f(...a));
const SCHEMA = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'permify', 'authorization_schema.perm'), 'utf8');
const tup = (et, eid, rel, st, sid, srel) => ({ entity: { type: et, id: eid }, relation: rel, subject: { type: st, id: sid, ...(srel ? { relation: srel } : {}) } });

// The repo schema has can_view as ONE permission (S2-104). OLD rebuilds the pre-2026-12-09 two-permission form so the
// probe keeps showing the difference (depth per level) and that both give the same answers.
const MERGED = SCHEMA;
const OLD = SCHEMA.replace(
    /permission can_view\s*=\s*owner or \(\(tenant_viewer or shared_viewer or parent\.can_view\) and check_not_private\(is_private\)\)/,
    'permission non_owner_view = (tenant_viewer or shared_viewer or parent.can_view) and check_not_private(is_private)\n    permission can_view  = owner or non_owner_view');
if (OLD === SCHEMA) { console.error('repo schema is not the one-permission form; probe out of date'); process.exit(1); }
const SCHEMAS = { old: OLD, repo: MERGED };

const LEVELS = 5;                       // = schema_guard.SHARE_INHERITANCE_MAX_DEPTH
const DEPTHS = [3, 5, 8, 10, 12, 15];
const PARALLEL = 20;

async function post(tenant, p, body) {
    const r = await fetch(`${LIVE}/v1/tenants/${tenant}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, j };
}

function chain(prefix, rootTuple) {
    const t = [rootTuple(`${prefix}0`)];
    for (let i = 1; i <= LEVELS; i++) t.push(tup('node', `${prefix}${i}`, 'parent', 'node', `${prefix}${i - 1}`));
    return t;
}

async function freshTenant(schema = SCHEMA, extra = [], attrs = []) {
    const tenant = `depth-probe-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const c = await fetch(`${LIVE}/v1/tenants/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: tenant, name: tenant }) });
    if (!c.ok) throw new Error(`tenant create ${c.status}`);
    const s = await post(tenant, '/schemas/write', { schema });
    if (!s.ok) throw new Error(`schema ${JSON.stringify(s.j)}`);
    const version = s.j.schema_version;
    const tuples = [
        ...chain('s', id => tup('node', id, 'shared_viewer', 'user', 'alice')),
        ...chain('o', id => tup('node', id, 'tenant_viewer', 'org', 'o1', 'member')),
        tup('org', 'o1', 'member', 'user', 'alice'),
        ...extra,
    ];
    const w = await post(tenant, '/data/write', { metadata: { schema_version: version }, tuples, attributes: attrs });
    if (!w.ok) throw new Error(`write ${JSON.stringify(w.j)}`);
    return { tenant, meta: depth => ({ depth, schema_version: version, snap_token: w.j.snap_token }) };
}

const lookup = (t, depth) => post(t.tenant, '/permissions/lookup-entity', { metadata: t.meta(depth), entity_type: 'node', permission: 'can_view', subject: { type: 'user', id: 'alice' } });
const fmt = (r, prefix) => r.ok ? `${(r.j.entity_ids || []).filter(x => !prefix || x.startsWith(prefix)).length} ids` : 'DEPTH_NOT_ENOUGH';

const priv = id => ({ entity: { type: 'node', id }, attribute: 'is_private', value: { '@type': 'type.googleapis.com/base.v1.BooleanValue', data: true } });
const check = async (t, depth, id, st, sid) => {
    const r = await post(t.tenant, '/permissions/check', { metadata: t.meta(depth), entity: { type: 'node', id }, permission: 'can_view', subject: { type: st, id: sid } });
    return !r.ok ? 'E' : (r.j.can === 'CHECK_RESULT_ALLOWED' ? 'allow' : 'deny');
};

async function main() {
    // 1. Depth per level, each schema, fresh tenant per cell (no cache).
    console.log('DEPTH: deepest level allowed by check (share chain), and full lookup (share / org)');
    console.log('depth | old: level, lookup            | repo (one permission): level, lookup');
    for (const depth of [3, 4, 5, 6, 7, 8, 10, 12]) {
        const row = [];
        for (const schema of Object.values(SCHEMAS)) {
            const t = await freshTenant(schema); let deepest = -1;
            for (let i = LEVELS; i >= 0; i--) if (await check(t, depth, `s${i}`, 'user', 'alice') === 'allow') { deepest = i; break; }
            const a = await freshTenant(schema); const b = await freshTenant(schema);
            row.push(`L${deepest}, ${fmt(await lookup(a, depth), 's')} / ${fmt(await lookup(b, depth), 'o')}`.padEnd(30));
        }
        console.log(`${String(depth).padStart(5)} | ${row.join(' | ')}`);
    }

    // 2. Equivalence: same answers for every case at a generous depth, both schemas.
    const extra = [
        tup('node', 'own', 'owner', 'user', 'olga'),                      // owner of a private node
        tup('node', 'own', 'shared_viewer', 'user', 'alice'),
        tup('node', 'pp', 'shared_viewer', 'user', 'alice'),             // private parent, public child
        tup('node', 'pc', 'parent', 'node', 'pp'),
        tup('node', 'pub', 'shared_viewer', 'user', 'alice'),            // public parent, private child
        tup('node', 'pubc', 'parent', 'node', 'pub'),
        tup('node', 'pubc', 'owner', 'user', 'olga'),
        tup('node', 'g', 'shared_viewer', 'group', 'g1', 'member'), tup('group', 'g1', 'member', 'user', 'gus'),
        tup('node', 'lk', 'shared_viewer', 'share_link', 'L1'), tup('node', 'lkc', 'parent', 'node', 'lk'),
        tup('node', 'own2', 'owner', 'user', 'olga'), tup('node', 'own2c', 'parent', 'node', 'own2'),  // owner of parent only
    ];
    const attrs = [priv('own'), priv('pp'), priv('pubc')];
    const cases = [
        ['owner sees own private node', 'own', 'user', 'olga'], ['shared user, private node', 'own', 'user', 'alice'],
        ['shared on private parent → its child', 'pc', 'user', 'alice'], ['private parent itself', 'pp', 'user', 'alice'],
        ['public parent → private child', 'pubc', 'user', 'alice'], ['owner of that private child', 'pubc', 'user', 'olga'],
        ['org member, level 5', 'o5', 'user', 'alice'], ['non-member, level 5', 'o5', 'user', 'mallory'],
        ['group member', 'g', 'user', 'gus'], ['share link root', 'lk', 'share_link', 'L1'], ['share link child', 'lkc', 'share_link', 'L1'],
        ['other link', 'lkc', 'share_link', 'L2'], ['owner of parent → child', 'own2c', 'user', 'olga'],
        ['shared chain level 5', 's5', 'user', 'alice'],
    ];
    const tc = await freshTenant(OLD, extra, attrs), tm = await freshTenant(MERGED, extra, attrs);
    console.log('\nEQUIVALENCE at depth 20 (old | repo)');
    let diff = 0;
    for (const [label, id, st, sid] of cases) {
        const a = await check(tc, 20, id, st, sid), b = await check(tm, 20, id, st, sid);
        if (a !== b) diff++;
        console.log(`${a === b ? ' ' : '≠'} ${label.padEnd(38)} ${a.padEnd(5)} | ${b}`);
    }
    const la = await lookup(tc, 20), lb = await lookup(tm, 20);
    const ids = r => (r.j.entity_ids || []).slice().sort().join(',');
    console.log(`lookup alice: ${ids(la) === ids(lb) ? 'same' : 'DIFFERENT'} (${(la.j.entity_ids || []).length} ids)`);
    console.log(`differences: ${diff + (ids(la) === ids(lb) ? 0 : 1)}`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
