'use strict';
/**
 * D-40 step 3: the outbox relay against a REAL Permify (pinned image, in-memory). A write through the outbox grants,
 * a delete through it denies, and replaying an already-applied operation changes nothing (idempotent).
 *   PERMIFY_LIVE_URL=http://localhost:13476 node tests/integration/verify_authz_outbox_live.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const LIVE = process.env.PERMIFY_LIVE_URL;
if (!LIVE) { console.log('verify_authz_outbox_live: skipped (PERMIFY_LIVE_URL not set)'); process.exit(0); }
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(LIVE)) { console.error('PERMIFY_LIVE_URL must be local'); process.exit(1); }
const fetch = (...a) => import('node-fetch').then(({ default: f }) => f(...a));
const SCHEMA = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'permify', 'authorization_schema.perm'), 'utf8');
let passed = 0; const ok = (c, m) => { assert.ok(c, m); passed++; };

(async () => {
    const tenant = `outbox${Date.now()}`;
    const post = async (p, b) => { const r = await fetch(`${LIVE}/v1/tenants/${tenant}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return r.json(); };
    await fetch(`${LIVE}/v1/tenants/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: tenant, name: tenant }) });
    await post('/schemas/write', { schema: SCHEMA });
    await post('/data/write', { metadata: { schema_version: '' }, tuples: [{ entity: { type: 'node', id: 'part' }, relation: 'parent', subject: { type: 'node', id: 'root' } }], attributes: [] });
    Object.assign(process.env, { PERMIFY_API_URL: LIVE, PERMIFY_TENANT_ID: tenant, NODE_ENV: 'test' }); delete process.env.PERMIFY_API_TOKEN;
    const permify = require('../../utils/permify_gateway');
    const { createAuthzOutbox } = require('../../utils/authz_outbox');
    const rows = []; let seq = 0;
    const db = { async query(sql, p = []) {
        if (/^\s*INSERT INTO authz_outbox/.test(sql)) { rows.push({ id: ++seq, op: p[0], entity_type: p[1], entity_id: p[2], relation: p[3], subject_type: p[4], subject_id: p[5], subject_relation: p[6], sent_at: null, attempts: 0 }); return {}; }
        if (/^\s*SELECT \* FROM authz_outbox/.test(sql)) return { rows: rows.filter(r => !r.sent_at) };
        if (/SET sent_at/.test(sql)) { rows.find(r => r.id === p[0]).sent_at = new Date(); return {}; }
        if (/SET attempts/.test(sql)) return {};
        throw new Error('unexpected SQL');
    } };
    const outbox = createAuthzOutbox({ db, permify, log: { log() {}, error() {} } });
    const can = async (node, user) => (await post('/permissions/check', { metadata: { depth: 20, schema_version: '', snap_token: '' }, entity: { type: 'node', id: node }, permission: 'can_view', subject: { type: 'user', id: user } })).can === 'CHECK_RESULT_ALLOWED';
    const op = kind => ({ op: kind, entity: { type: 'node', id: 'root' }, relation: 'shared_viewer', subject: { type: 'user', id: 'mia' }, reason: kind === 'write' ? 'grant' : 'revoke' });

    ok(!(await can('part', 'mia')), 'before: denied');
    await outbox.enqueue(db, [op('write')]); ok((await outbox.relay()).sent === 1, 'relay sent the write');
    ok(await can('root', 'mia') && await can('part', 'mia'), 'write through the outbox grants (root and part)');
    rows[0].sent_at = null; ok((await outbox.relay()).failed === 0, 'replaying the write is harmless (idempotent)');
    await outbox.enqueue(db, [op('delete')]); await outbox.relay();
    ok(!(await can('root', 'mia')) && !(await can('part', 'mia')), 'delete through the outbox denies');
    rows[1].sent_at = null; ok((await outbox.relay()).failed === 0, 'replaying the delete is harmless (idempotent)');
    console.log(`verify_authz_outbox_live: ${passed} checks passed against ${LIVE}`);
})().catch(e => { console.error('verify_authz_outbox_live FAILED:', e.message); process.exit(1); });
