'use strict';
/**
 * The shared Gateway->Bento link client (utils/link_bento.js; guest-grouped design 31, 36.1, 36.2), no network.
 * Run: node tests/verify_link_bento.js (npm test).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createBentoClient, operatorAuthorization } = require('../utils/link_bento');
const { isFatalToolError } = require('../utils/user_errors');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };

(async () => {
    const calls = [];
    const reply = { ok: true, json: async () => ({ nodes: [], links: [] }) };
    const mk = (res, extra = {}) => createBentoClient({ authorization: async () => 'Bearer t', env: { BENTO_SERVER_URL: 'http://bento/' }, ...extra,
        fetchImpl: async (url, opts, o) => { calls.push({ url, opts, o }); return res; } });

    // URL, IAM token, tenant and principal headers, signal threaded to fetch, retries option passed through.
    const ac = new AbortController();
    await mk(reply).bentoPost('/profile_graph', 'org', { node_id: 'p' }, 'share_link:x', { signal: ac.signal });
    eq(calls[0].url, 'http://bento/profile_graph', 'BENTO_SERVER_URL, trailing slash trimmed');
    eq([calls[0].opts.headers.Authorization, calls[0].opts.headers['x-tenant-id'], calls[0].opts.headers['x-user-id']], ['Bearer t', 'org', 'share_link:x'], 'headers');
    ok(calls[0].opts.signal === ac.signal, 'caller signal reaches fetch (36.1)');
    eq(calls[0].o.retries, 1, 'reads retry once by default');
    await mk(reply, { retries: 0 }).bentoPost('/transfer_owner', 't', {});
    eq(calls[1].o.retries, 0, 'a client that writes passes retries: 0');

    // The link `bento` dependency threads { signal } through profileGraph and groupMembers.
    const c = mk(reply);
    await c.linkBento.profileGraph('p', 'org', 'pr', 300, { signal: ac.signal });
    await c.linkBento.groupMembers('n', 'org', 'pr', 50, { signal: ac.signal });
    ok(calls[2].opts.signal === ac.signal && calls[3].opts.signal === ac.signal, 'signal threaded profileGraph / groupMembers');
    eq(JSON.parse(calls[3].opts.body), { node_id: 'n', max_members: 50 }, 'group_members body');

    // Paused graph -> typed fatal error; other statuses carry status + body.
    let err = null;
    try { await mk({ ok: false, status: 503, json: async () => ({ error_code: 'graph_unavailable' }) }).bentoPost('/x', 't', {}); } catch (e) { err = e; }
    ok(err && isFatalToolError(err), 'graph unavailable is the typed fatal error');
    err = null;
    try { await mk({ ok: false, status: 413, json: async () => ({ count: 9 }) }).bentoPost('/x', 't', {}); } catch (e) { err = e; }
    eq([err.status, err.body], [413, { count: 9 }], 'status and body travel with the error');

    // Operator token: BENTO_ID_TOKEN or BENTO_TOKEN, else the Cloud Run token (null outside production).
    eq(await operatorAuthorization('b', { BENTO_ID_TOKEN: 'a' }), 'Bearer a', 'BENTO_ID_TOKEN');
    eq(await operatorAuthorization('b', { BENTO_TOKEN: 'z' }), 'Bearer z', 'BENTO_TOKEN');
    eq(await operatorAuthorization('b', {}), null, 'no token outside production');

    // One client: no other file defines its own Bento POST helper for links (36.2).
    for (const f of ['index.js', 'scripts/migrate_graph_share_links.js', 'scripts/reconcile_offboarding.js']) {
        const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
        ok(!/function bentoPost\b/.test(src), `${f} imports the shared client`);
    }
    // every write path (transfer owner / keep / delete) goes through the retries:0 client, never the default one
    const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    ok(/bentoPost: bentoWrite \} = createBentoClient\(\{ retries: 0 \}\)/.test(idx), 'index.js builds a second Bento client with retries: 0');
    for (const route of ['/transfer_owner', '/transfer_keep', '/transfer_delete']) {
        ok(new RegExp(`bentoWrite\\('${route}'`).test(idx) && !new RegExp(`bentoPost\\('${route}'`).test(idx), `${route} uses the no-retry client`);
    }
    console.log(`verify_link_bento: ${passed} checks passed`);
})().catch(e => { console.error('verify_link_bento FAILED:', e.message); process.exit(1); });
