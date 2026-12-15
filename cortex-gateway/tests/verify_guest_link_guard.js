'use strict';
/**
 * Guest M2 + L2 + L1 (retro review 2026-12-15): rate limits per link and per IP on every anonymous guest route,
 * 32 kb body limit, visible_node_ids cap, and node_details/groupMembers confined to the link's view (+ neighbours)
 * when expand is off. No network except a loopback test server.
 *   node tests/verify_guest_link_guard.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { createGuestLinkGuard, clientIp, linkIdFromToken, capVisibleIds, GUEST_POST_PATH_RE } = require('../utils/guest_link_guard');
const { hitFixedWindow } = require('../utils/rate_limit');
const { createShareLinks, LINK_TYPES } = require('../utils/share_links');
const CONFIG = require('../config/share_links.json');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const quiet = { log() {}, error() {}, warn() {} };
const LINK = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';

function fakeRedis() {
    const c = {};
    return { c, async incr(k) { c[k] = (c[k] || 0) + 1; return c[k]; }, async expire() {} };
}
function call(port, method, pathname, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
        const req = http.request({ port, method, path: pathname, headers: { 'Content-Type': 'application/json', ...headers,
                                   ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
            let t = ''; res.on('data', d => t += d); res.on('end', () => resolve({ status: res.statusCode, body: t }));
        });
        req.on('error', reject); if (data) req.write(data); req.end();
    });
}

(async () => {
    // ── helpers ─────────────────────────────────────────────────────────────────────────────
    eq(clientIp({ headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }, socket: {} }, 1), '203.0.113.9', 'client IP = the entry the front end appended (spoofed left entries ignored)');
    eq(clientIp({ headers: { 'x-forwarded-for': '203.0.113.9' }, socket: {} }, 1), '203.0.113.9', 'single entry');
    eq(clientIp({ headers: {}, socket: { remoteAddress: '10.0.0.1' } }, 1), '10.0.0.1', 'no header: socket address');
    eq(linkIdFromToken(`${LINK}.abcdef`), LINK, 'link id taken from the token prefix');
    eq([linkIdFromToken('nodot'), linkIdFromToken('bad.token'), linkIdFromToken(undefined)], [null, null, null], 'malformed token: no link bucket (IP limit still applies)');
    eq(capVisibleIds(['a', 5, 'b', null, 'c', 'd'], 3), ['a', 'b', 'c'], 'visible_node_ids: text only, capped');
    eq(capVisibleIds('x', 3), [], 'visible_node_ids: not a list');
    ok(GUEST_POST_PATH_RE.test(`/api/share/graph-link/${LINK}.sig/node_details`) && GUEST_POST_PATH_RE.test('/api/share/graph-link/t/expand')
       && !GUEST_POST_PATH_RE.test('/api/share/graph-link') && !GUEST_POST_PATH_RE.test('/api/share/graph-link/x/expiry'),
       'body-limit path pattern covers the guest POST routes only');
    const win = await hitFixedWindow(fakeRedis(), 'k', 2);
    ok(win.allowed && win.count === 1, 'fixed window counts');
    ok(CONFIG.guest_per_link_per_minute > 0 && CONFIG.guest_per_ip_per_minute > 0 && CONFIG.visible_node_ids_max > 0 && CONFIG.guest_body_limit === '32kb',
       'limits come from config/share_links.json');
    assert.throws(() => createGuestLinkGuard({ redis: fakeRedis(), config: { ...CONFIG, guest_per_ip_per_minute: 0 } }), /guest_per_ip_per_minute/); passed++;

    // ── middleware: rate limits and body limit on a real (loopback) express app ─────────────────────────
    const redis = fakeRedis();
    const guard = createGuestLinkGuard({ redis, config: { ...CONFIG, guest_per_link_per_minute: 3, guest_per_ip_per_minute: 5 }, log: quiet });
    const app = express();
    app.use(guard.bodyLimit);
    app.use(express.json({ limit: '10mb' }));
    app.get('/api/share/graph-link/:token', guard.rateLimit, (req, res) => res.json({ ok: true }));
    app.post('/api/share/graph-link/:token/node_details', guard.rateLimit, (req, res) => res.json({ ok: true, size: JSON.stringify(req.body).length }));
    app.post('/api/share/graph-link', (req, res) => res.json({ ok: true, size: JSON.stringify(req.body).length }));   // authenticated create keeps 10 MB
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const port = server.address().port;
    try {
        const ipA = { 'x-forwarded-for': '198.51.100.1' }, ipB = { 'x-forwarded-for': '198.51.100.2' };
        const get = (link, h) => call(port, 'GET', `/api/share/graph-link/${link}.sig`, undefined, h);
        eq([(await get(LINK, ipA)).status, (await get(LINK, ipA)).status, (await get(LINK, ipA)).status], [200, 200, 200], 'under the per-link limit');
        eq((await get(LINK, ipB)).status, 429, 'per LINK limit: a different IP is refused once the link is over its limit');
        eq((await get(OTHER, ipA)).status, 200, 'another link is unaffected');
        await get(OTHER, ipA); await get(OTHER, ipA);   // ipA now at its 5th request
        eq((await call(port, 'GET', '/api/share/graph-link/not-a-link-token', undefined, ipA)).status, 429, 'per IP limit: even an unknown token is counted and refused');
        eq((await call(port, 'GET', '/api/share/graph-link/not-a-link-token', undefined, ipB)).status, 200, 'another IP is unaffected (malformed token: IP bucket only)');

        const big = { visible_node_ids: Array.from({ length: 5000 }, (_, i) => 'node-' + i) };
        const tooBig = await call(port, 'POST', `/api/share/graph-link/${OTHER}.sig/node_details`, big, { 'x-forwarded-for': '198.51.100.7' });
        eq(tooBig.status, 413, 'guest POST body over 32 kb: 413');
        eq((await call(port, 'POST', `/api/share/graph-link/${OTHER}.sig/node_details`, { node_id: 'a' }, { 'x-forwarded-for': '198.51.100.7' })).status, 200, 'small guest POST passes');
        eq((await call(port, 'POST', `/api/share/graph-link/${OTHER}.sig/node_details`, '{bad json', { 'x-forwarded-for': '198.51.100.7' })).status, 400, 'bad JSON: 400, not a crash');
        eq((await call(port, 'POST', '/api/share/graph-link', big)).status, 200, 'authenticated create route keeps the large limit');

        const down = createGuestLinkGuard({ redis: { async incr() { throw new Error('redis down'); } }, config: CONFIG, log: quiet });
        const app2 = express(); app2.get('/t/:token', down.rateLimit, (req, res) => res.json({ ok: true }));
        const s2 = await new Promise(r => { const s = app2.listen(0, '127.0.0.1', () => r(s)); });
        try { eq((await call(s2.address().port, 'GET', '/t/x')).status, 503, 'Redis down: fail closed with 503'); } finally { s2.close(); }
    } finally { server.close(); }

    // ── L1: expand off → only the link's view and direct neighbours ──────────────────────────────────────
    const calls = [];
    const make = (type, capabilities, layout, hood = {}) => {
        const link = { link_id: LINK, org_id: 'org', link_type: type, capabilities, layout_node_ids: layout };
        const bento = {
            async profileGraph() { calls.push('profileGraph'); return { nodes: [{ node_id: 'person' }, { node_id: 'career1' }], links: [] }; },
            async graphNeighbourhood(id) { calls.push('hood:' + id); if (hood.fail) throw new Error('not visible'); return { nodes: (hood[id] || []).map(n => ({ node_id: n })), links: [] }; },
        };
        return { link, links: createShareLinks({ db: {}, permify: {}, bento, redis: fakeRedis(), secret: 'x'.repeat(40), frontendUrl: 'https://a', log: quiet }) };
    };
    {   const { link, links } = make(LINK_TYPES.GRAPH, { expand: true }, ['a']);
        eq([await links.canOpenNode(link, 'anything'), calls.length], [true, 0], 'expand on: unchanged, no extra reads');
    }
    {   const { link, links } = make(LINK_TYPES.GRAPH, { expand: false }, ['a', 'b'], { far: ['x', 'y'], near: ['b', 'q'] });
        calls.length = 0;
        eq(await links.canOpenNode(link, 'a'), true, 'expand off: a node in the view is allowed');
        eq(calls.length, 0, '... without any Bento read');
        eq(await links.canOpenNode(link, 'near'), true, 'expand off: a direct neighbour of a view node is allowed');
        eq(await links.canOpenNode(link, 'far'), false, 'expand off: a node with no tie to the view is refused');
        eq(await links.canOpenNode(link, ''), false, 'expand off: no node id (name lookup) is refused');
        eq(await links.canOpenNode(link, undefined), false, 'expand off: missing node id is refused');
    }
    {   const { link, links } = make(LINK_TYPES.GRAPH, { expand: false }, ['a'], { fail: true });
        eq(await links.canOpenNode(link, 'zzz'), false, 'expand off: a read error fails closed');
    }
    {   const { link, links } = make(LINK_TYPES.PROFILE, { expand: false }, ['person']);
        calls.length = 0;
        eq(await links.canOpenNode(link, 'career1'), true, 'profile link, expand off: a node of the live profile graph is allowed');
        eq(calls, ['profileGraph'], '... resolved through the live profile graph, not just the layout root');
    }

    // ── wiring (source) ────────────────────────────────────────────────────────────────────────
    const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    for (const route of ["get('/api/share/graph-link/:token'", "post('/api/share/graph-link/:token/node_details'",
                         "get('/api/share/graph-link/:token/status'", "post('/api/share/graph-link/:token/expand'"]) {
        ok(src.includes(`app.${route}, guestLinkGuard.rateLimit,`), `rate limit on ${route}`);
    }
    ok(src.indexOf('app.use(guestLinkGuard.bodyLimit)') > 0 && src.indexOf('app.use(guestLinkGuard.bodyLimit)') < src.indexOf("app.use(express.json({ limit: '10mb' }))"),
       'guest body limit is mounted before the global parser');
    ok(/shareLinks\.canOpenNode\(link, b\.node_id\)/.test(src) && /guestLinkGuard\.capVisibleIds\(b\.visible_node_ids\)/.test(src), 'node_details uses the node check and the id cap');

    console.log(`verify_guest_link_guard: ${passed} checks passed`);
})().catch(e => { console.error('verify_guest_link_guard FAILED:', e.stack || e.message); process.exit(1); });
