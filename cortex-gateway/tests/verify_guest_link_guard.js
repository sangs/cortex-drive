'use strict';
/**
 * Guest M2 + L2 + L1 (retro review 2026-12-15): rate limits on every anonymous guest route (per IP for everyone; per
 * link and viewer only after the token verifies), small body limit, visible_node_ids cap, a limiter that survives a
 * Redis outage, and node_details/groupMembers confined to the link's view (+ direct neighbours) when expand is off.
 * No network except a loopback test server.   node tests/verify_guest_link_guard.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { EventEmitter } = require('events');
const express = require('express');
const { createGuestLinkGuard, clientIp, capVisibleIds, GUEST_POST_PATH_RE } = require('../utils/guest_link_guard');
const { hitFixedWindow, createResilientLimiter, INCR_WITH_TTL_LUA } = require('../utils/rate_limit');
const { createShareLinks, LINK_TYPES, linkIdFromToken } = require('../utils/share_links');
const { LOG_EVENTS } = require('../utils/log_event');
const CONFIG = require('../config/share_links.json');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const quiet = { log() {}, error() {}, warn() {} };
const LINK = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';

function fakeRedis() {
    const c = {};
    return { c, evals: 0, async eval(script, n, key) { this.evals += 1; c[key] = (c[key] || 0) + 1; return c[key]; } };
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
    eq(clientIp({ headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' }, socket: {} }, 2), '2.2.2.2', 'hops=2 reads the second from the right');
    eq(clientIp({ headers: {}, socket: { remoteAddress: '10.0.0.1' } }, 1), '10.0.0.1', 'no header: socket address');
    eq(linkIdFromToken(`${LINK}.abcdef`), LINK, 'link id taken from the token prefix (shared with share_links, no copy)');
    eq([linkIdFromToken('nodot'), linkIdFromToken('bad.token'), linkIdFromToken(undefined)], [null, null, null], 'malformed token: no link id');
    eq(capVisibleIds(['a', 5, 'b', null, 'c', 'd'], 3), ['a', 'b', 'c'], 'visible_node_ids: text only, capped');
    eq(capVisibleIds('x', 3), [], 'visible_node_ids: not a list');
    ok(GUEST_POST_PATH_RE.test(`/api/share/graph-link/${LINK}.sig/node_details`) && GUEST_POST_PATH_RE.test('/api/share/graph-link/t/expand')
       && GUEST_POST_PATH_RE.test('/api/share/graph-link/t/expand/') && GUEST_POST_PATH_RE.test('/API/Share/Graph-Link/t/Node_Details')
       && !GUEST_POST_PATH_RE.test('/api/share/graph-link') && !GUEST_POST_PATH_RE.test('/api/share/graph-link/x/expiry'),
       'body-limit pattern: guest POST routes only, trailing slash and any letter case (as Express routes them)');
    ok(LOG_EVENTS.GUEST_LINK_RATE_LIMITED === 'guest_link.rate_limited', 'refusals raise a registered log event (alertable)');
    ok(CONFIG.guest_per_link_per_minute > CONFIG.guest_per_link_ip_per_minute && CONFIG.guest_per_ip_per_minute > 0 && CONFIG.visible_node_ids_max > 0 && CONFIG.guest_body_limit === '32kb',
       'limits come from config/share_links.json; the per-link ceiling is above the per-viewer one');

    // ── rate_limit.js ───────────────────────────────────────────────────────────────────────
    {   const r = fakeRedis();
        const a = await hitFixedWindow(r, 'k', 2); const b = await hitFixedWindow(r, 'k', 2); const c = await hitFixedWindow(r, 'k', 2);
        eq([a.allowed, b.allowed, c.allowed, r.evals], [true, true, false, 3], 'fixed window; one atomic eval per hit (INCR+EXPIRE together)');
        ok(/INCR/.test(INCR_WITH_TTL_LUA) && /EXPIRE/.test(INCR_WITH_TTL_LUA), 'the script increments and sets the TTL in one step');
    }
    {   // Redis not ready / failing: in-memory fallback, loud log, never throws
        const errors = [];
        const down = new EventEmitter(); down.status = 'connecting'; down.eval = async () => { throw new Error('should not be called'); };
        const lim = createResilientLimiter({ redis: down, log: { error: m => errors.push(m) }, readyWaitMs: 20 });
        const first = await lim.hit('p', 2), second = await lim.hit('p', 2), third = await lim.hit('p', 2);
        eq([first.allowed, second.allowed, third.allowed, third.fallback], [true, true, false, true], 'Redis not ready: per-instance memory limiter still limits');
        eq(errors.length, 1, 'the outage is logged loudly, once per interval');
        const waiting = new EventEmitter(); waiting.status = 'connecting'; const r2 = fakeRedis(); waiting.eval = r2.eval.bind(r2);
        const lim2 = createResilientLimiter({ redis: waiting, log: quiet, readyWaitMs: 500 });
        setTimeout(() => { waiting.status = 'ready'; waiting.emit('ready'); }, 10);
        const viaRedis = await lim2.hit('q', 5);
        eq([viaRedis.allowed, viaRedis.fallback, r2.evals], [true, undefined, 1], 'Redis becoming ready within the wait is used (cold start does not degrade)');
        // Once known down: no waiting, no listener pile-up; recovery on 'ready'.
        const dead = new EventEmitter(); dead.status = 'reconnecting'; const r3 = fakeRedis(); dead.eval = r3.eval.bind(r3);
        const lim3 = createResilientLimiter({ redis: dead, log: quiet, readyWaitMs: 300 });
        await lim3.hit('d', 5);   // pays the one wait
        const t0 = Date.now();
        await Promise.all(Array.from({ length: 50 }, () => lim3.hit('d', 100)));
        ok(Date.now() - t0 < 100, 'known down: later calls do not wait');
        ok(dead.listenerCount('ready') <= 1, 'no per-call listeners (only the limiter\'s own)');
        dead.status = 'ready'; dead.emit('ready');
        eq([(await lim3.hit('d', 100)).fallback, r3.evals], [undefined, 1], 'back on Redis as soon as it is ready again');
        const cold = new EventEmitter(); cold.status = 'connecting'; cold.eval = fakeRedis().eval;
        const lim4 = createResilientLimiter({ redis: cold, log: quiet, readyWaitMs: 500 });
        const burst = Promise.all(Array.from({ length: 30 }, () => lim4.hit('c', 100)));
        ok(cold.listenerCount('ready') <= 2, 'cold start: concurrent callers share ONE wait (one listener)');
        setTimeout(() => { cold.status = 'ready'; cold.emit('ready'); }, 10);
        eq((await burst).every(r => !r.fallback), true, 'cold start: all waiting callers use Redis once it is ready');
        const flaky = createResilientLimiter({ redis: { status: 'ready', async eval() { throw new Error('ECONNRESET'); } }, log: quiet });
        eq((await flaky.hit('z', 1)).fallback, true, 'a Redis error falls back too');
    }

    // ── middleware on a real (loopback) express app ─────────────────────────────────────────────
    const redis = fakeRedis();
    const limiter = createResilientLimiter({ redis, log: quiet });
    const cfg = { ...CONFIG, guest_per_ip_per_minute: 8, guest_per_link_ip_per_minute: 3, guest_per_link_per_minute: 5 };
    const resolved = [];
    const resolveToken = async t => { resolved.push(t); if (t === `${LINK}.good`) return { link_id: LINK }; if (t === `${OTHER}.good`) return { link_id: OTHER }; return null; };
    const shapeErrors = [];
    const guard = createGuestLinkGuard({ limiter, resolveToken, config: cfg, log: { log() {}, error: m => shapeErrors.push(m), warn() {} } });
    const app = express();
    app.use(guard.bodyLimit);
    app.use(express.json({ limit: '10mb' }));
    app.get('/api/share/graph-link/:token', guard.rateLimit, (req, res) => res.json({ ok: true }));
    app.post('/api/share/graph-link/:token/node_details', guard.rateLimit, (req, res) => res.json({ ok: true, size: JSON.stringify(req.body).length }));
    app.post('/api/share/graph-link', (req, res) => res.json({ ok: true, size: JSON.stringify(req.body).length }));
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const port = server.address().port;
    try {
        const ip = n => ({ 'x-forwarded-for': `198.51.100.${n}` });
        const get = (tok, h) => call(port, 'GET', `/api/share/graph-link/${tok}`, undefined, h);
        // forged tokens: counted per IP only, never against the real link
        for (let i = 0; i < 6; i++) await get(`${LINK}.forged`, ip(50 + i));
        eq([(await get(`${LINK}.good`, ip(1))).status, (await get(`${LINK}.good`, ip(1))).status, (await get(`${LINK}.good`, ip(1))).status], [200, 200, 200],
           'forged tokens from other IPs did not burn the real link budget');
        eq((await get(`${LINK}.good`, ip(1))).status, 429, 'per (link, viewer) limit: this viewer is refused after 3');
        eq((await get(`${LINK}.good`, ip(2))).status, 200, 'another viewer of the same link is unaffected (one viewer cannot exhaust a link)');
        eq((await get(`${LINK}.good`, ip(3))).status, 200, 'and another');
        eq((await get(`${LINK}.good`, ip(4))).status, 429, 'per-link ceiling (5) reached by verified hits from many viewers');
        eq((await get(`${OTHER}.good`, ip(5))).status, 200, 'another link is unaffected');
        // per IP for everyone, verified or not: ip(60) sends 8 forged hits then is refused
        let last = 0; for (let i = 0; i < 9; i++) last = (await get('not-a-link-token', ip(60))).status;
        eq(last, 429, 'per IP ceiling applies to unverified traffic (guessing tokens)');
        eq((await get('not-a-link-token', ip(61))).status, 200, 'another IP is unaffected');

        const big = { visible_node_ids: Array.from({ length: 5000 }, (_, i) => 'node-' + i) };
        const h7 = ip(70);
        eq((await call(port, 'POST', `/api/share/graph-link/${OTHER}.good/node_details`, big, h7)).status, 413, 'guest POST body over 32 kb: 413');
        eq((await call(port, 'POST', `/api/share/graph-link/${OTHER}.good/node_details/`, big, h7)).status, 413, '... also with a trailing slash');
        eq((await call(port, 'POST', `/API/share/graph-link/${OTHER}.good/node_details`, big, h7)).status, 413, '... and in another letter case');
        eq((await call(port, 'POST', `/api/share/graph-link/${OTHER}.good/node_details`, { node_id: 'a' }, h7)).status, 200, 'small guest POST passes');
        eq((await call(port, 'POST', `/api/share/graph-link/${OTHER}.good/node_details`, '{bad json', h7)).status, 400, 'bad JSON: 400');
        eq((await call(port, 'POST', '/api/share/graph-link', big)).status, 200, 'authenticated create route keeps the large limit');
        await call(port, 'GET', `/api/share/graph-link/${LINK}.good`);   // no X-Forwarded-For at all
        ok(shapeErrors.some(m => /X-Forwarded-For has 0 entries/.test(m)), 'an unexpected X-Forwarded-For shape is logged loudly');
    } finally { server.close(); }

    // ── L1: expand off → only the link's view and direct neighbours (authorizeNodeDetails) ───────────────
    const { isFatalToolError } = require('../utils/user_errors');
    const calls = [];
    const make = (type, capabilities, layout, { adjacent = [], pausedErr = null, snapshot = null } = {}) => {
        const link = { link_id: LINK, org_id: 'org', link_type: type, capabilities, layout_node_ids: layout };
        const names = [{ node_id: 'a', name: 'Alpha' }, { node_id: 'b', name: 'Beta' }];
        const bento = {
            async profileGraph() { calls.push('profileGraph'); if (pausedErr) throw pausedErr; return { nodes: [{ node_id: 'person', name: 'P' }, { node_id: 'career1', name: 'Career One' }], links: [] }; },
            async nodesByIds() { calls.push('nodesByIds'); if (pausedErr) throw pausedErr; return { nodes: names, links: [] }; },
            async nodeAdjacent(id, org, principal, candidates) { calls.push('adj:' + id + ':' + candidates.join(',')); if (pausedErr) throw pausedErr; return { visible: true, in_view: false, adjacent: adjacent.includes(id), node_id: id }; },
        };
        const snapshots = snapshot ? { readCopy: async () => snapshot, notifyPaused() {} } : null;
        return { link, links: createShareLinks({ db: {}, permify: {}, bento, redis: fakeRedis(), secret: 'x'.repeat(40), frontendUrl: 'https://a', log: quiet, snapshots }) };
    };
    {   const { link, links } = make(LINK_TYPES.GRAPH, { expand: true }, ['a']);
        eq([(await links.authorizeNodeDetails(link, { nodeId: 'anything' })).ok, calls.length], [true, 0], 'expand on: unchanged, no extra reads');
    }
    {   const { link, links } = make(LINK_TYPES.GRAPH, { expand: false }, ['a', 'b'], { adjacent: ['near'] });
        calls.length = 0;
        eq((await links.authorizeNodeDetails(link, { nodeId: 'a' })).ok, true, 'expand off: a node in the view is allowed');
        eq(calls.length, 0, '... without any Bento read');
        const near = await links.authorizeNodeDetails(link, { nodeId: 'near' });
        eq([near.ok, calls.at(-1)], [true, 'adj:near:a,b'], 'a direct neighbour is allowed by an exact edge check against the view (not a capped neighbourhood)');
        eq((await links.authorizeNodeDetails(link, { nodeId: 'far' })).status, 403, 'a node with no edge to the view is refused (403)');
        eq((await links.authorizeNodeDetails(link, {})).status, 403, 'no id and no name: refused');
        eq(await links.authorizeNodeDetails(link, { nodeName: 'beta' }), { ok: true, nodeId: 'b' }, 'name only: resolved to an id inside the view (case-insensitive)');
        eq((await links.authorizeNodeDetails(link, { nodeName: 'Gamma' })).status, 403, 'name only, not in the view: refused');
    }
    {   // layouts larger than Bento's per-call limit are checked in batches, none dropped
        const py = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'mcp_server', 'schema_guard.py'), 'utf8');
        const pyMax = Number(/^LINK_PROFILE_MAX_NODES = (\d+)/m.exec(py)[1]);
        ok(/^LINK_ADJACENCY_MAX_IDS = LINK_PROFILE_MAX_NODES/m.test(py) && CONFIG.adjacency_max_ids === pyMax, 'config adjacency_max_ids mirrors schema_guard.LINK_ADJACENCY_MAX_IDS');
        const big = Array.from({ length: CONFIG.adjacency_max_ids * 2 + 10 }, (_, i) => `n${i}`);
        const { link, links } = make(LINK_TYPES.GRAPH, { expand: false }, big, { adjacent: ['hit'] });
        calls.length = 0;
        const res = await links.authorizeNodeDetails(link, { nodeId: 'hit' });
        eq([res.ok, calls.length], [true, 1], 'adjacent on the first batch: allowed');
        calls.length = 0;
        const miss = await links.authorizeNodeDetails(link, { nodeId: 'miss' });
        eq([miss.status, calls.length, calls.map(c => c.split(':')[2].split(',').length)], [403, 3, [CONFIG.adjacency_max_ids, CONFIG.adjacency_max_ids, 10]], 'a big layout is compared in 3 batches covering every id');
    }
    {   const { link, links } = make(LINK_TYPES.PROFILE, { expand: false }, ['person']);
        calls.length = 0;
        eq((await links.authorizeNodeDetails(link, { nodeId: 'career1' })).ok, true, 'profile link: a node of the live profile graph is allowed');
        eq(calls, ['profileGraph'], '... resolved through the live profile graph');
    }
    {   const { link, links } = make(LINK_TYPES.GRAPH, { expand: false }, ['a'], { pausedErr: new Error('boom') });
        eq((await links.authorizeNodeDetails(link, { nodeId: 'zzz' })).status, 403, 'expand off: a read error fails closed');
    }
    {   // Paused Neo4j, expand off: only what the saved copy holds; never fail open (saved-copy coupling)
        const graphDown = Object.assign(new Error('graph_unavailable'), { code: 'graph_unavailable', status: 503 });
        const snapshot = { graph: { nodes: [{ node_id: 'a', name: 'Alpha' }], links: [] }, members: {}, captured_at: 't' };
        const made = make(LINK_TYPES.GRAPH, { expand: false }, ['a'], { pausedErr: graphDown, snapshot });
        ok(isFatalToolError(graphDown), 'the test error is classified as a graph outage');
        {
            const inCopy = await made.links.authorizeNodeDetails(made.link, { nodeId: 'a' });
            eq([inCopy.ok, inCopy.status], [true, undefined], 'node in the view needs no read');
            const other = await made.links.authorizeNodeDetails(made.link, { nodeId: 'neighbour-not-in-copy' });
            eq([other.ok, other.status], [false, 404], 'paused + expand off + node not in the saved copy: 404, never answered live or fail-open');
            const view = make(LINK_TYPES.GRAPH, { expand: false }, ['x'], { pausedErr: graphDown, snapshot });
            const saved = await view.links.authorizeNodeDetails(view.link, { nodeId: 'a' });
            eq([saved.ok, saved.status, saved.saved && saved.saved.saved], [false, 200, true], 'paused: a node that IS in the saved copy gets the saved card');
        }
    }

    // ── wiring (source) ────────────────────────────────────────────────────────────────────────
    const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    for (const route of ["get('/api/share/graph-link/:token'", "post('/api/share/graph-link/:token/node_details'",
                         "get('/api/share/graph-link/:token/status'", "post('/api/share/graph-link/:token/expand'"]) {
        ok(src.includes(`app.${route}, guestLinkGuard.rateLimit,`), `rate limit on ${route}`);
    }
    ok(src.indexOf('app.use(guestLinkGuard.bodyLimit)') > 0 && src.indexOf('app.use(guestLinkGuard.bodyLimit)') < src.indexOf("app.use(express.json({ limit: '10mb' }))"),
       'guest body limit is mounted before the global parser');
    const detailsFlow = fs.readFileSync(path.join(__dirname, '..', 'utils', 'link_node_details.js'), 'utf8');   // moved out of index.js (D-109)
    ok(/linkNodeDetails\.nodeDetails\(\{ link, nodeId: b\.node_id, nodeName: b\.node_name, visibleIds: guestLinkGuard\.capVisibleIds\(b\.visible_node_ids\) \}\)/.test(src) && /shareLinks\.authorizeNodeDetails\(link, \{ nodeId, nodeName, signal \}\)/.test(detailsFlow),
       'node_details uses the node check and the id cap');
    ok(/res\.locals\.guestLink \|\| await shareLinks\.resolveToken/.test(src) && /res\.locals\.guestLink = link/.test(fs.readFileSync(path.join(__dirname, '..', 'utils', 'guest_link_guard.js'), 'utf8')),
       'node_details reuses the link the guard verified (one token lookup)');
    ok(/limiter: guestLimiter/.test(src) && /resolveToken: t => shareLinks\.resolveToken\(t\)/.test(src), 'one resilient limiter; the guard charges links only after the token verifies');

    console.log(`verify_guest_link_guard: ${passed} checks passed`);
})().catch(e => { console.error('verify_guest_link_guard FAILED:', e.stack || e.message); process.exit(1); });
