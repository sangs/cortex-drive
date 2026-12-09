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

async function freshTenant() {
    const tenant = `depth-probe-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const c = await fetch(`${LIVE}/v1/tenants/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: tenant, name: tenant }) });
    if (!c.ok) throw new Error(`tenant create ${c.status}`);
    const s = await post(tenant, '/schemas/write', { schema: SCHEMA });
    if (!s.ok) throw new Error(`schema ${JSON.stringify(s.j)}`);
    const version = s.j.schema_version;
    const tuples = [
        ...chain('s', id => tup('node', id, 'shared_viewer', 'user', 'alice')),
        ...chain('o', id => tup('node', id, 'tenant_viewer', 'org', 'o1', 'member')),
        tup('org', 'o1', 'member', 'user', 'alice'),
    ];
    const w = await post(tenant, '/data/write', { metadata: { schema_version: version }, tuples, attributes: [] });
    if (!w.ok) throw new Error(`write ${JSON.stringify(w.j)}`);
    return { tenant, meta: depth => ({ depth, schema_version: version, snap_token: w.j.snap_token }) };
}

const lookup = (t, depth) => post(t.tenant, '/permissions/lookup-entity', { metadata: t.meta(depth), entity_type: 'node', permission: 'can_view', subject: { type: 'user', id: 'alice' } });
const fmt = (r, prefix) => r.ok ? `${(r.j.entity_ids || []).filter(x => !prefix || x.startsWith(prefix)).length} ids` : 'DEPTH_NOT_ENOUGH';

async function main() {
    // 1. Cold: every cell on a NEW tenant, so no cached result can help.
    console.log('COLD (fresh tenant per cell): lookup-entity result, 6 ids per chain = all levels');
    console.log('depth | share chain | org chain');
    for (const depth of DEPTHS) {
        const a = await freshTenant(); const b = await freshTenant();
        console.log(`${String(depth).padStart(5)} | ${fmt(await lookup(a, depth), 's').padEnd(16)} | ${fmt(await lookup(b, depth), 'o')}`);
    }
    // 2. Cold, per level: check can_view on each level, one fresh tenant per depth, deepest level first.
    console.log('\nCOLD check per level (share chain, deepest first; ✓ allowed ✗ denied E error)');
    for (const depth of [2, 3, 4, 5, 6, 8, 10, 12]) {
        const t = await freshTenant(); const cells = [];
        for (let i = LEVELS; i >= 0; i--) {
            const r = await post(t.tenant, '/permissions/check', { metadata: t.meta(depth), entity: { type: 'node', id: `s${i}` }, permission: 'can_view', subject: { type: 'user', id: 'alice' } });
            cells.unshift(!r.ok ? 'E' : (r.j.can === 'CHECK_RESULT_ALLOWED' ? '✓' : '✗'));
        }
        console.log(`depth ${String(depth).padStart(2)} | levels 0..5: ${cells.join(' ')}`);
    }
    // 3. Warm: depth 5 fails cold, then succeeds after one deeper lookup on the same tenant?
    const w = await freshTenant();
    const first = fmt(await lookup(w, 5));
    const deep = fmt(await lookup(w, 12));
    const again = fmt(await lookup(w, 5));
    console.log(`\nWARM (same tenant): depth 5 → ${first}; then depth 12 → ${deep}; then depth 5 → ${again}`);
    // 4. Parallel cold: 20 identical depth-5 lookups on a new tenant at once.
    const p = await freshTenant(); const tally = {};
    for (const r of await Promise.all(Array.from({ length: PARALLEL }, () => lookup(p, 5)))) { const k = fmt(r); tally[k] = (tally[k] || 0) + 1; }
    console.log(`PARALLEL cold: ${PARALLEL} depth-5 lookups at once →`, tally);
}

main().catch(e => { console.error(e.message); process.exit(1); });
