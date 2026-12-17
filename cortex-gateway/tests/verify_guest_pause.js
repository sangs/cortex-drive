'use strict';
/**
 * Guest link while Neo4j is paused or slow (D-109 option C; guest-grouped design 38, 38.9, 38.10, 38.11), no network, no
 * database: fakes for the table, Redis, Bento and the health check. Real timers for the deadlines (config is data and is
 * shortened inside each block, then restored); Redis expiry runs on a fake clock.
 * Covers: the copy within the deadline on a slow Bento, no marker on a cold start / slow-but-up / unknown, the marker only
 * after a confirmed down, resolveToken before the marker, Redis down, flooding, the single-flight confirmation and probe,
 * the marker lifecycle (clear by probe, TTL refresh by a named 503 only, probe timeout, resumed-but-cold, late re-set),
 * node details and expand, notifyPaused only on a confirmed down at all three call sites, noRetryWhen, the order check.
 * Run: node tests/verify_guest_pause.js (npm test).
 */
process.env.LOG_EVENT_STRICT = '1';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createShareLinks, NO_SAVED_COPY } = require('../utils/share_links');
const { createLinkSnapshots } = require('../utils/link_snapshots');
const { createGraphPause } = require('../utils/graph_pause');
const { createGraphHealth, graphVerdict } = require('../utils/graph_health');
const { createLinkNodeDetails } = require('../utils/link_node_details');
const { createBentoClient, isFinalLinkResponse } = require('../utils/link_bento');
const { fetchWithColdStartRetry } = require('../utils/upstream_fetch');
const { deadlineOrderProblems } = require('../utils/link_deadline_order');
const { createBentoHealth } = require('../utils/bento_health');
const { GraphUnavailableError } = require('../utils/user_errors');
const GRAPH_UNAVAILABLE = 'graph_unavailable';
const { LOG_EVENTS } = require('../utils/log_event');
const CONFIG = require('../config/share_links.json');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const tick = () => new Promise(r => setImmediate(r));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LINK = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';
const { LINK_READ_TIMEOUT_CODE } = require('../utils/live_read_fallback');
const quiet = { log() {}, warn() {}, error() {} };
const named = () => new GraphUnavailableError('paused');
const wait = (ms, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

/** Run `fn` with config values temporarily replaced (config is data, design 38.1); always restored. */
async function withConfig(over, fn) {
    const saved = {};
    for (const k of Object.keys(over)) { saved[k] = CONFIG[k]; CONFIG[k] = over[k]; }
    try { return await fn(); } finally { for (const k of Object.keys(saved)) CONFIG[k] = saved[k]; }
}

function harness({ capabilities = { expand: true }, linkType = 'profile', noPause = false } = {}) {
    const st = { clock: Date.parse('2026-12-17T10:00:00Z'), redis: {}, exp: {}, redisDown: false, emails: [], events: [], logs: [],
                 paused: false, error: null, delay: 0, probeDelay: 0, reads: [], probes: 0, healthCalls: 0, health: { mcp: 'up', neo4j: 'down' },
                 healthDelay: 0, instance: 'inst1', cold: false, copy: true, notices: 0 };
    const row = { link_id: LINK, token_nonce: 'n0nce', link_type: linkType, org_id: 'org', owner_sub: 'owner', title: 'My profile', layout_node_ids: ['person'],
                  root_node_ids: ['person'], capabilities, revoked_at: null, expires_at: null, created_at: new Date(st.clock).toISOString() };
    const links = { [LINK]: row };
    const snap = { graph: { nodes: [{ id: 'e-person', node_id: 'person', type: 'Person', name: 'P', tier: 'PUBLIC' }, { id: 'e-cat', node_id: 'cat', type: 'Category', name: 'Hackathons', tier: 'PUBLIC' }],
                            links: [{ source: 'e-person', target: 'e-cat', type: 'HAS_PORTFOLIO' }] },
                   members: { cat: [{ node_id: 'h1', name: 'Hack 1', tier: 'PUBLIC' }] }, node_count: 2, captured_at: new Date(st.clock).toISOString() };
    const active = l => l && !l.revoked_at && (!l.expires_at || new Date(l.expires_at).getTime() > st.clock);
    const db = { async query(sql, p = []) {
        const t = sql.replace(/\s+/g, ' ').trim();
        if (t.startsWith('SELECT * FROM share_links WHERE link_id = $1')) return { rows: links[p[0]] ? [links[p[0]]] : [] };
        if (t.startsWith('SELECT s.graph, s.members')) { st.reads.push('copy'); if (st.copyDelay) await wait(st.copyDelay); if (st.copyError) throw st.copyError; const l = links[p[0]]; return { rows: st.copy && active(l) && p[0] === LINK ? [{ ...snap, capabilities: l.capabilities, link_type: l.link_type, layout_node_ids: l.layout_node_ids }] : [] }; }
        return { rows: [], rowCount: 0 };
    } };
    const alive = k => st.redis[k] !== undefined && !(st.exp[k] && st.exp[k] <= st.clock);
    const gate = () => { if (st.redisDown) throw new Error('Stream isn\'t writeable and enableOfflineQueue options is false'); };
    const redis = {
        async get(k) { gate(); return alive(k) ? st.redis[k] : null; },
        async set(k, v, ex, ttl, nx) { gate(); if (nx === 'NX' && alive(k)) return null; st.redis[k] = v; if (ex === 'EX') st.exp[k] = st.clock + ttl * 1000; else delete st.exp[k]; return 'OK'; },
        async del(k) { gate(); delete st.redis[k]; delete st.exp[k]; return 1; },
    };
    const live = name => async (...a) => {
        const opts = a.find(x => x && typeof x === 'object' && 'signal' in x);
        st.reads.push(name);
        if (name === 'probe') st.probes++;
        if (st.error) throw st.error;
        if (st.paused) throw named();
        if (st.delay) await wait(st.delay, opts && opts.signal);
        return { nodes: [{ id: 'e-person', node_id: 'person', type: 'Person', name: 'P', tier: 'PUBLIC' }], links: [], members: [] };
    };
    const bento = {
        profileGraph: live('profile'), nodesByIds: live('nodes'),
        graphNeighbourhood: live('expand'), nodeAdjacent: live('adjacent'),
        groupMembers: async (id, org, pr, max, opts) => { st.reads.push('members'); if (st.paused) throw named(); if (st.delay) await wait(st.delay, opts && opts.signal); return { members: [] }; },
    };
    const snapshots = createLinkSnapshots({ db, redis, ownerEmail: async () => 'owner@example.com', logEvent: () => {}, copyReadFilter: c => c,
        sendEmail: async m => { st.emails.push(m); return { sent: true }; }, escapeHtml: x => String(x), frontendUrl: 'https://app.example', log: quiet, now: () => st.clock });
    const graphPause = noPause ? null : createGraphPause({ redis, env: 'test', log: { log: m => st.logs.push(m), warn: m => st.logs.push(m), error: m => st.logs.push(m) },
        logEvent: (e, f) => st.events.push([e, f]), events: { TIMEOUT_NEO4J_UP: LOG_EVENTS.LINK_READ_TIMEOUT_NEO4J_UP },
        getGraphInstance: async () => st.instance, bentoLikelyCold: () => st.cold,
        checkGraphHealth: async ({ signal } = {}) => { st.healthCalls++; if (st.healthDelay) await wait(st.healthDelay, signal); return st.health; } });
    const sl = createShareLinks({ db, permify: {}, bento, redis, secret: 's3cret-s3cret-s3cret-s3cret-s3cret!', frontendUrl: 'https://app.example', limiter: { hit: async () => ({ allowed: true }) },
        log: { log: m => st.logs.push(m), warn: m => st.logs.push(m), error: m => st.logs.push(m) }, snapshots, graphPause });
    const token = sl.tokenFor(LINK, 'n0nce');
    return { st, row, links, snap, sl, snapshots, graphPause, token, bento, redis };
}
const markerKey = (h) => h.graphPause.keys('inst1').marker;
const markerIs = async h => (await h.redis.get(markerKey(h))) !== null;

(async () => {
    // ── 1. Slow Bento past the deadline -> the copy inside the deadline (the 2026-12-17 incident); copy read on its own signal ──
    await withConfig({ live_read_deadline_seconds: 0.1 }, async () => {
        const h = harness();
        h.st.delay = 5000; h.st.health = { mcp: 'up', neo4j: 'up' };   // slow but UP
        const t0 = Date.now();
        const v = await h.sl.viewGraphLink(h.token);
        ok(Date.now() - t0 < 1500, 'slow Bento: answered inside the deadline, not after the slow read');
        ok(v.paused && v.graph.nodes.length === 2, 'the saved copy is served (the live signal had already aborted: the copy has its own)');
        await sleep(20); await tick();
        eq(h.st.emails.length, 0, 'slow-but-up: no email (a bare timeout is not a confirmed pause)');
        eq(await markerIs(h), false, 'slow-but-up: no marker');
        const ev = h.st.events.find(e => e[0] === LOG_EVENTS.LINK_READ_TIMEOUT_NEO4J_UP);
        ok(ev && ev[1].classification === 'neo4j_up' && ev[1].kind === 'view' && ev[1].reason === 'timeout', 'slow-but-up: the alert event fires (timeout while Neo4j is up)');
        ok(!JSON.stringify(ev[1]).includes(LINK), 'the event carries no link id');
        ok(h.st.logs.some(l => /live read view → saved copy \(timeout\)/.test(l)), 'the fallback is logged: [SHARE-LINK] live read view -> saved copy (timeout)');
        // the second slow-but-up visitor is served the copy again, once per request, and still no marker
        const v2 = await h.sl.viewGraphLink(h.token);
        ok(v2.paused, 'the next request is again a bounded live read, then the copy'); eq(await markerIs(h), false, 'still no marker');
    });

    // ── 2. Cold Bento with Neo4j up: no marker; alert class cold_start (logged, not alerted) ──
    await withConfig({ live_read_deadline_seconds: 0.05 }, async () => {
        const h = harness();
        h.st.delay = 5000; h.st.health = { mcp: 'up', neo4j: 'up' }; h.st.cold = true;
        await h.sl.viewGraphLink(h.token); await sleep(20); await tick();
        eq(await markerIs(h), false, 'cold start with Neo4j up: no marker');
        eq(h.st.events.find(e => e[0] === LOG_EVENTS.LINK_READ_TIMEOUT_NEO4J_UP)[1].classification, 'cold_start', 'classified cold_start');
        const alerts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'alerts.json'), 'utf8'));
        const filter = alerts.policies.map(p => p.condition.conditionMatchedLog && p.condition.conditionMatchedLog.filter).find(f => f && f.includes('link_read.timeout_neo4j_up'));
        ok(filter && /classification="neo4j_up"/.test(filter), 'the alert filter matches neo4j_up only, so cold_start is not alerted');
        eq(LOG_EVENTS.LINK_READ_TIMEOUT_NEO4J_UP, 'link_read.timeout_neo4j_up', 'registered log event');
    });

    // ── 3. Confirmed pause: named 503 + health down -> copy, marker set, one email; later visitors skip the live read ──
    {
        const h = harness();
        h.st.paused = true;
        const v = await h.sl.viewGraphLink(h.token); await tick();
        ok(v.paused, 'named pause: the copy'); eq(await markerIs(h), true, 'confirmed down: the marker is set');
        eq(h.st.emails.length, 1, 'confirmed down: exactly one email to the sharer');
        const key = markerKey(h);
        ok(/^graph_paused:test:inst1$/.test(key) && !key.includes(LINK) && h.st.redis[key] === '1', 'the key is per graph instance and holds no link or tenant data');
        const before = h.st.reads.filter(r => r === 'profile').length;
        const v2 = await h.sl.viewGraphLink(h.token);
        ok(v2.paused, 'marker set: the copy at once');
        eq(h.st.reads.filter(r => r === 'profile').length, before, 'marker set: NO live read was made');
        ok(h.st.logs.some(l => /saved copy \(marker\)/.test(l)), 'logged as marker');
        // the marker is copied from the TTL config and expires by itself
        h.st.clock += (CONFIG.graph_paused_ttl_seconds + 1) * 1000;
        eq(await markerIs(h), false, 'no probe and no visitor: the TTL removes the marker');
        h.st.paused = false;
        eq((await h.sl.viewGraphLink(h.token)).paused, undefined, 'next visitor makes a live read again and sees the live graph');
    }

    // ── 4. resolveToken first: a revoked or expired link answers 404 before the marker, a live read or the copy ──
    {
        const h = harness();
        h.st.paused = true; await h.sl.viewGraphLink(h.token); await tick();
        eq(await markerIs(h), true, 'setup: marker set');
        h.st.reads.length = 0;
        h.row.revoked_at = new Date(h.st.clock);
        eq(await h.sl.viewGraphLink(h.token), null, 'revoked link while paused: 404 (null)');
        eq(h.st.reads, [], 'revoked: no live read and no copy read');
        h.row.revoked_at = null; h.row.expires_at = new Date(h.st.clock - 1000).toISOString();
        eq(await h.sl.viewGraphLink(h.token), null, 'expired link while paused: 404');
        eq(await h.sl.linkStatus(h.token), null, 'revoked/expired: the status route is 404 too, before the marker and the probe lock');
        eq(h.st.reads, [], 'still no read'); eq(h.st.probes, 0, 'no probe ran');
        h.row.expires_at = null; h.row.revoked_at = new Date(h.st.clock);
        let threw = null; try { await h.sl.expandNode(h.token, 'x'); } catch (e) { threw = e; }
        eq([threw, (await h.sl.expandNode(h.token, 'x')).status], [null, 404], 'expand: revoked link is 404 before the marker');
    }

    // ── 5. Never on a bare timeout, unknown, a connect-timeout style failure, or a health check that itself timed out ──
    await withConfig({ live_read_deadline_seconds: 0.05, confirm_deadline_seconds: 0.2 }, async () => {
        for (const [label, health] of [['MCP /health timed out during the confirmation (cold MCP)', { mcp: 'down', neo4j: 'unknown' }], ['Neo4j up', { mcp: 'up', neo4j: 'up' }], ['MCP up, Neo4j state unknown', { mcp: 'up', neo4j: 'unknown' }]]) {
            const h = harness(); h.st.delay = 5000; h.st.health = health;
            await h.sl.viewGraphLink(h.token); await sleep(20); await tick();
            eq([await markerIs(h), h.st.emails.length], [false, 0], `${label}: no marker, no email`);
        }
        // the confirmation is bounded by its own deadline: a health call that hangs ends as unknown
        const h = harness(); h.st.delay = 5000; h.st.healthDelay = 5000;
        const out = await h.graphPause.confirm({ kind: 'view', reason: 'timeout' });
        eq(out, 'unknown', 'a hanging health check is bounded and reports unknown (never down)');
        // a connect timeout (Bento's named 503 for a slow Aura) sets nothing by itself: only the check decides
        const h2 = harness(); h2.st.paused = true; h2.st.health = { mcp: 'up', neo4j: 'up' };
        await h2.sl.viewGraphLink(h2.token); await tick();
        eq([await markerIs(h2), h2.st.emails.length], [false, 0], 'a named 503 while the check says UP: copy once, no marker, no email');
    });

    // ── 6. Unknown graph_instance and Redis down: no marker, no lock; reads stay bounded ──
    await withConfig({ live_read_deadline_seconds: 0.05, probe_deadline_seconds: 0.05 }, async () => {
        const h = harness(); h.st.instance = null; h.st.paused = true;
        const v = await h.sl.viewGraphLink(h.token); await tick();
        ok(v.paused, 'unknown graph_instance: the copy is served'); eq([Object.keys(h.st.redis).filter(k => k.startsWith('graph_')), h.st.healthCalls, h.st.emails.length], [[], 0, 0], 'no marker, no lock, no confirmation, no email');
        const r = harness(); r.st.redisDown = true; r.st.delay = 5000;
        const t0 = Date.now(); const v2 = await r.sl.viewGraphLink(r.token); await sleep(20);
        ok(v2.paused && Date.now() - t0 < 1500, 'Redis down: a bounded live read, then the copy');
        eq([r.st.healthCalls, Object.keys(r.st.redis).length], [0, 0], 'Redis down: no lock, no confirmation, no marker');
        eq(await r.graphPause.isPaused(), false, 'Redis down reads as "no marker"');
        eq(await r.sl.linkStatus(r.token), { live: false }, 'Redis down: status still answers (not a 500)');
        const r2 = harness(); r2.st.redisDown = true;
        eq((await r2.sl.viewGraphLink(r2.token)).paused, undefined, 'Redis down and graph fine: the live graph');
    });

    // ── 7. Flooding cannot set the marker; the confirmation is single-flight fleet-wide ──
    await withConfig({ live_read_deadline_seconds: 0.03 }, async () => {
        const h = harness(); h.st.delay = 5000; h.st.health = { mcp: 'up', neo4j: 'up' }; h.st.healthDelay = 80;
        await Promise.all(Array.from({ length: 40 }, () => h.sl.viewGraphLink(h.token)));
        await sleep(150);
        eq(await markerIs(h), false, '40 concurrent timeouts: no marker (only a confirmed down sets it)');
        eq(h.st.healthCalls, 1, 'one confirmation for the whole flood (SET NX lock)');
        const k = h.graphPause.keys('inst1').confirmLock;
        ok(h.st.exp[k] - h.st.clock >= CONFIG.confirm_deadline_seconds * 1000, 'lock TTL >= confirm_deadline_seconds');
    });

    // ── 8. Notification only on a confirmed down, at all three call sites (view, details, explore) ──
    await withConfig({ live_read_deadline_seconds: 0.05 }, async () => {
        const nodeDetails = h => createLinkNodeDetails({ shareLinks: h.sl, log: quiet, fetchDetails: async ({ signal }) => { await wait(5000, signal); return new Response('[]'); } });
        for (const site of ['view', 'details', 'explore']) {
            const run = async h => {
                if (site === 'view') return h.sl.viewGraphLink(h.token);
                if (site === 'details') return nodeDetails(h).nodeDetails({ link: h.row, nodeId: 'cat', nodeName: 'x', visibleIds: [] });
                try { return await h.sl.expandNode(h.token, 'cat'); } catch (e) { return e; }
            };
            const slow = harness(); slow.st.delay = 5000; slow.st.health = { mcp: 'up', neo4j: 'up' };
            await run(slow); await sleep(30); await tick();
            eq([slow.st.emails.length, await markerIs(slow)], [0, false], `${site}: a bare timeout sends no email`);
            const down = harness(); down.st.delay = 5000; down.st.health = { mcp: 'up', neo4j: 'down' };
            await run(down); await sleep(30); await tick();
            eq([down.st.emails.length, await markerIs(down)], [1, true], `${site}: a confirmed pause sends one email and sets the marker`);
        }
    });

    // ── 9. /status: the clearer; single-flight; timeouts never 500; refresh only on a named 503 ──
    {
        const h = harness(); h.st.paused = true;
        await h.sl.viewGraphLink(h.token); await tick();
        eq(await markerIs(h), true, 'setup: marker set');
        const k = markerKey(h);
        // single flight: ten pages poll at once, ONE real probe
        h.st.clock += (CONFIG.probe_deadline_seconds + 1) * 1000; h.st.paused = false;
        h.bento.nodesByIds = async () => { h.st.probes++; await sleep(20); return { nodes: [], links: [] }; };
        const outs = await Promise.all(Array.from({ length: 10 }, () => h.sl.linkStatus(h.token)));
        eq(h.st.probes, 1, 'ten concurrent /status polls: one real probe fleet-wide');
        eq(outs.filter(o => o.live).length, 1, 'only the lock holder says live; the others answer {live:false} at once');
        eq(await markerIs(h), false, 'probe success deletes the marker');
        // the other pages see no marker at their next poll and switch too (a live bounded probe, no lock needed)
        eq(await h.sl.linkStatus(h.token), { live: true }, 'second guest page: no marker at its next poll -> live');
        // marker cleared by probe -> the page reloads live; a fresh visitor reads live as well
        eq((await h.sl.viewGraphLink(h.token)).paused, undefined, 'after the clear, views are live');
    }
    {   // refresh: only a named 503 re-sets the TTL; a probe timeout and any non-named failure do not
        const h = harness(); h.st.paused = true;
        await h.sl.viewGraphLink(h.token); await tick();
        const k = markerKey(h);
        h.st.clock += 40 * 1000;   // 20 s of the 60 s TTL left
        const left0 = h.st.exp[k] - h.st.clock;
        h.st.clock += (CONFIG.probe_deadline_seconds - 40 > 0 ? 0 : 0);
        eq(await h.sl.linkStatus(h.token), { live: false }, 'named 503 again: not live');
        eq(h.st.exp[k] - h.st.clock, CONFIG.graph_paused_ttl_seconds * 1000, `a named 503 refreshes the TTL (was ${left0 / 1000}s left, now ${CONFIG.graph_paused_ttl_seconds}s)`);
        // probe timeout does NOT refresh
        h.st.paused = false; h.st.clock += (CONFIG.probe_deadline_seconds + 1) * 1000;
        const before = h.st.exp[k];
        await withConfig({ probe_deadline_seconds: 0.05 }, async () => {
            h.bento.nodesByIds = async (a, b, c, opts) => { await wait(5000, opts && opts.signal); };
            const t0 = Date.now();
            eq(await h.sl.linkStatus(h.token), { live: false }, 'probe timeout: {live:false}, never a 500');
            ok(Date.now() - t0 < 1500, 'the probe is bounded by probe_deadline_seconds');
        });
        eq(h.st.exp[k], before, 'a probe timeout does not refresh the marker (it fails towards trying live)');
        // any other failure (a bug, a 4xx) is not swallowed
        h.st.clock += (CONFIG.probe_deadline_seconds + 1) * 1000;
        h.bento.nodesByIds = async () => { throw Object.assign(new Error('bad request'), { status: 400 }); };
        await assert.rejects(h.sl.linkStatus(h.token), /bad request/); passed++;
    }
    {   // resumed-but-cold Bento: a probe slower than Bento's own budget (9 s) but inside probe_deadline still clears the marker
        ok(CONFIG.probe_deadline_seconds >= 9 && CONFIG.probe_deadline_seconds === CONFIG.live_read_deadline_seconds, 'probe deadline = the gateway live deadline, not below Bento\'s 9 s budget (rev 3.2)');
        await withConfig({ probe_deadline_seconds: 0.4 }, async () => {
            const h = harness(); h.st.paused = true;
            await h.sl.viewGraphLink(h.token); await tick();
            h.st.clock += (CONFIG.probe_deadline_seconds + 1) * 1000; h.st.paused = false;
            h.bento.nodesByIds = async (a, b, c, opts) => { await wait(150, opts && opts.signal); return { nodes: [], links: [] }; };   // cold but alive
            eq(await h.sl.linkStatus(h.token), { live: true }, 'resumed-but-cold Bento clears the marker inside the probe deadline');
            eq(await markerIs(h), false, 'cleared');
        });
    }
    {   // a confirmation that finishes just after a probe cleared the marker re-sets it; the next poll clears it again
        const h = harness(); h.st.paused = true; h.st.healthDelay = 120;
        const pending = h.sl.viewGraphLink(h.token);   // named 503 -> copy; the confirmation is still running in the background
        await pending;
        h.st.paused = false; h.st.clock += (CONFIG.probe_deadline_seconds + 1) * 1000;
        await sleep(200); await tick();   // the late confirmation reported "down" and set the marker, although the graph is back
        eq(await markerIs(h), true, 'late confirmation re-sets the marker');
        h.st.clock += (CONFIG.probe_deadline_seconds + 1) * 1000;
        eq(await h.sl.linkStatus(h.token), { live: true }, 'the next poll clears it');
        eq(await markerIs(h), false, 'cleared again (bounded by one poll, or the TTL)');
    }

    // ── 10. Node details: timeout -> saved card; marker -> saved card, no live read; whole-route deadline ──
    await withConfig({ live_read_deadline_seconds: 0.15 }, async () => {
        const h = harness({ capabilities: { expand: false } });
        const calls = [];
        const nd = createLinkNodeDetails({ shareLinks: h.sl, log: quiet, fetchDetails: async ({ signal }) => { calls.push('details'); await wait(5000, signal); return new Response('[]'); } });
        h.st.health = { mcp: 'up', neo4j: 'up' };
        // expand off + profile: the view read is slow -> deadline -> saved card (node is in the copy)
        h.st.delay = 5000;
        const t0 = Date.now();
        const r = await nd.nodeDetails({ link: h.row, nodeId: 'cat', nodeName: 'Hackathons', visibleIds: [] });
        ok(Date.now() - t0 < 1500, 'node details: answered inside the route deadline');
        eq([r.status, r.json[0].saved, r.json[0].properties.name], [200, true, 'Hackathons'], 'timeout -> the saved card');
        // not in the copy: never fail open
        const none = await nd.nodeDetails({ link: h.row, nodeId: 'not-in-copy', nodeName: 'x', visibleIds: [] });
        eq(none.status, 404, 'expand off, node not in the copy: 404 (not answered live, not fail-open)');
        // ONE deadline over serial calls: expand on, the details call hangs
        const h2 = harness({ capabilities: { expand: true } }); h2.st.health = { mcp: 'up', neo4j: 'up' };   // up: no marker interferes with these cases
        const nd2 = createLinkNodeDetails({ shareLinks: h2.sl, log: quiet, fetchDetails: async ({ signal }) => { await wait(5000, signal); return new Response('[]'); } });
        const t1 = Date.now();
        const r2 = await nd2.nodeDetails({ link: h2.row, nodeId: 'cat', nodeName: 'x', visibleIds: [] });
        ok(Date.now() - t1 < 1500 && r2.status === 200 && r2.json[0].saved === true, 'expand on, /get_node_details hangs: saved card inside the deadline');
        // a named 503 body falls back too, and is final (the check says UP here, so no marker interferes with the next cases)
        const nd3 = createLinkNodeDetails({ shareLinks: h2.sl, log: quiet, fetchDetails: async () => new Response(JSON.stringify({ error_code: 'graph_unavailable' }), { status: 503 }) });
        eq((await nd3.nodeDetails({ link: h2.row, nodeId: 'cat', nodeName: 'x', visibleIds: [] })).json[0].saved, true, 'named 503 from /get_node_details: saved card');
        // a 500 from Bento is not a graph problem: 502, text never relayed
        const nd4 = createLinkNodeDetails({ shareLinks: h2.sl, log: quiet, fetchDetails: async () => new Response('secret stack trace', { status: 500 }) });
        const r4 = await nd4.nodeDetails({ link: h2.row, nodeId: 'cat', nodeName: 'x', visibleIds: [] });
        eq([r4.status, JSON.stringify(r4.json).includes('secret')], [502, false], 'other upstream errors: 502 and never relayed');
        // marker set: no live read at all, the saved card at once
        h2.st.health = { mcp: 'up', neo4j: 'down' }; h2.st.clock += (CONFIG.confirm_deadline_seconds + 1) * 1000;   // the earlier confirmation's lock has expired
        h2.st.paused = true; await h2.sl.viewGraphLink(h2.token); await tick();
        eq(await markerIs(h2), true, 'setup: marker set');
        h2.st.reads.length = 0; calls.length = 0;
        let hit = false;
        const nd5 = createLinkNodeDetails({ shareLinks: h2.sl, log: quiet, fetchDetails: async () => { hit = true; return new Response('[]'); } });
        const r5 = await nd5.nodeDetails({ link: h2.row, nodeId: 'cat', nodeName: 'x', visibleIds: [] });
        eq([r5.status, r5.json[0].saved, hit, h2.st.reads.filter(x => x !== 'copy')], [200, true, false, []], 'marker set: the saved card, no Bento call');
        const r6 = await nd5.nodeDetails({ link: h2.row, nodeId: 'zzz', nodeName: 'x', visibleIds: [] });
        eq(r6.status, 503, 'marker set, expand on, node not in the copy: 503 graph_unavailable (the panel waits)'); eq(r6.json.code, 'graph_unavailable', 'with the named code');
    });

    // ── 11. Expand: no copy, a fast named 503 ──
    await withConfig({ live_read_deadline_seconds: 0.05 }, async () => {
        const h = harness({ capabilities: { expand: true } }); h.st.delay = 5000; h.st.health = { mcp: 'up', neo4j: 'up' };
        const t0 = Date.now(); let err = null;
        try { await h.sl.expandNode(h.token, 'cat'); } catch (e) { err = e; }
        ok(err && err.code === GRAPH_UNAVAILABLE && Date.now() - t0 < 1500, 'expand on a slow graph: a fast GraphUnavailableError (route answers 503 graph_unavailable)');
        const m = harness({ capabilities: { expand: true } }); m.st.paused = true;
        try { await m.sl.expandNode(m.token, 'cat'); } catch {}
        await tick(); m.st.reads.length = 0; err = null;
        try { await m.sl.expandNode(m.token, 'cat'); } catch (e) { err = e; }
        ok(err && err.code === GRAPH_UNAVAILABLE && !m.st.reads.includes('expand'), 'marker set: 503 without a live read');
        const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
        ok(/if \(isFatalToolError\(err\)\) return res\.status\(503\)\.json\(\{ error: 'The graph is starting up; please try again shortly\.', code: 'graph_unavailable' \}\);/.test(idx), 'the expand route maps it to a 503 with the named code');
    });

    // ── 12. Redis keys, no tenant or link data; guest routes take no session identity ──
    {
        const h = harness(); const ks = h.graphPause.keys('inst1');
        eq(ks, { marker: 'graph_paused:test:inst1', confirmLock: 'graph_confirm_lock:test:inst1', probeLock: 'graph_probe_lock:test:inst1' }, 'key shapes graph_paused / graph_confirm_lock / graph_probe_lock : {env} : {graph_instance}');
        const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
        for (const r of ["get('/api/share/graph-link/:token'", "post('/api/share/graph-link/:token/node_details'", "get('/api/share/graph-link/:token/status'", "post('/api/share/graph-link/:token/expand'"]) {
            const line = idx.split('\n').find(l => l.includes(`app.${r}`));
            ok(line && line.includes('guestLinkGuard.rateLimit') && !/authMiddleware/.test(line), `${r}: the link token is the only identity (no session middleware)`);
        }
    }

    const warn = console.warn; console.warn = () => {};   // the retry helper logs each retry
    // ── 13. noRetryWhen: a named pause is never retried; the body stays readable; a bare 503 still retries once ──
    {
        let calls = 0;
        const fetchImpl = async () => { calls++; return new Response(JSON.stringify({ error_code: 'graph_unavailable' }), { status: 503 }); };
        const res = await fetchWithColdStartRetry('u', {}, { fetchImpl, retryDelayMs: 1, label: 't', noRetryWhen: isFinalLinkResponse });
        eq([res.status, calls], [503, 1], 'named pause: one attempt, no retry');
        eq((await res.json()).error_code, 'graph_unavailable', 'the body is still readable by the caller (the predicate read a clone)');
        calls = 0;
        const bare = async () => { calls++; return new Response('upstream connect error', { status: 503 }); };
        const res2 = await fetchWithColdStartRetry('u', {}, { fetchImpl: bare, retryDelayMs: 1, label: 't', noRetryWhen: isFinalLinkResponse });
        eq([res2.status, calls], [503, 2], 'a bare Cloud Run 503 (no code) still retries once');
        calls = 0;
        const plain = await fetchWithColdStartRetry('u', {}, { fetchImpl, retryDelayMs: 1, label: 't' });
        eq([plain.status, calls], [503, 2], 'no predicate: behaviour unchanged for every other caller');
        const throwing = await fetchWithColdStartRetry('u', {}, { fetchImpl: bare, retryDelayMs: 1, label: 't', noRetryWhen: async () => { throw new Error('x'); } });
        eq(throwing.status, 503, 'a predicate that throws counts as false (retry as before)');
        // the shared client passes it for guest reads only
        const seen = [];
        const client = createBentoClient({ authorization: async () => null, env: { BENTO_SERVER_URL: 'http://b' }, fetchImpl: async (u, o, opts) => { seen.push(opts); return { ok: true, json: async () => ({}) }; } });
        await client.linkBento.profileGraph('p', 'o', 'pr', 1); await client.linkBento.nodeAdjacent('p', 'o', 'pr', []); await client.linkBento.graphNeighbourhood('p', 'o', 'pr', 1);
        await client.bentoPost('/share_roots', 'o', {});
        eq(seen.map(o => Boolean(o.noRetryWhen)), [true, true, true, false], 'guest reads carry noRetryWhen; other Bento calls do not');
        eq(CONFIG.named_pause_code, GRAPH_UNAVAILABLE, 'the config code name is the gateway constant');
    }

    console.warn = warn;

    // ── 14. The one health check: signal-taking, same answers as the route had; verdicts ──
    {
        const calls = [];
        const mk = (impl) => createGraphHealth({ mcpUrl: () => 'http://mcp', getToken: async () => 'Bearer t', log: quiet, fetchImpl: async (u, o, x) => { calls.push([u, o, x]); return impl(o); } });
        const ac = new AbortController();
        eq(await mk(async () => ({ ok: true, json: async () => ({ neo4j: 'up' }) }))({ signal: ac.signal }), { mcp: 'up', neo4j: 'up' }, 'MCP up, Neo4j up');
        ok(calls[0][1].signal === ac.signal && calls[0][0] === 'http://mcp/health' && calls[0][1].headers.Authorization === 'Bearer t', 'the caller signal and the Cloud Run token reach MCP /health');
        eq(await mk(async () => ({ ok: true, json: async () => ({ neo4j: 'down' }) }))(), { mcp: 'up', neo4j: 'down' }, 'Neo4j down');
        eq(await mk(async () => ({ ok: false }))(), { mcp: 'down', neo4j: 'unknown' }, 'MCP not ok');
        eq(await mk(async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); })(), { mcp: 'down', neo4j: 'unknown' }, 'a timeout or abort is unknown, never "Neo4j down"');
        eq([graphVerdict({ mcp: 'up', neo4j: 'down' }), graphVerdict({ mcp: 'up', neo4j: 'up' }), graphVerdict({ mcp: 'down', neo4j: 'unknown' }), graphVerdict(null)], ['down', 'up', 'unknown', 'unknown'], 'verdicts');
        const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
        ok(/app\.get\('\/api\/system-status'[\s\S]{0,200}checkGraphHealth\(\)/.test(idx) && !/mcpRes\.ok/.test(idx), '/api/system-status calls the extracted function (one health check)');
    }

    // ── 15. Bento /health: lazy, cached, unknown is null; cold = no contact for a while ──
    {
        let n = 0, ok200 = false, clock = 1000000;
        const bh = createBentoHealth({ baseUrl: () => 'http://b', getToken: async () => 'Bearer x', now: () => clock, log: quiet,
            fetchImpl: async () => { n++; return ok200 ? { ok: true, json: async () => ({ status: 'ok', link_read_budget_s: 9, graph_instance: 'abc123' }) } : { ok: false, status: 503 }; } });
        eq(await bh.graphInstance(), null, 'Bento /health failing: graph_instance unknown');
        eq(await bh.graphInstance(), null, '... and not hammered: retried lazily');
        eq(n, 1, 'one call inside bento_health_retry_seconds');
        clock += CONFIG.bento_health_retry_seconds * 1000 + 1; ok200 = true;
        eq(await bh.graphInstance(), 'abc123', 'lazy retry succeeds, no restart needed');
        eq((await bh.read()).link_read_budget_s, 9, 'budget reported'); eq(n, 2, 'cached after success');
        ok(bh.likelyCold() === false, 'just contacted: not cold'); clock += (CONFIG.bento_cold_after_idle_seconds + 1) * 1000;
        ok(bh.likelyCold(), 'no contact for bento_cold_after_idle_seconds: cold'); bh.noteContact(); ok(!bh.likelyCold(), 'a Bento answer resets it');
    }

    // ── 16. Deadline order: boot / deploy check, derived from config; the UI constant is checked in the UI test ──
    {
        eq(deadlineOrderProblems(CONFIG, 9), [], 'shipped values: Bento 9 < gateway 12 < UI 15, confirm 9 >= 5 + 2, probe 12 >= 9');
        ok(deadlineOrderProblems(CONFIG, 12).some(p => /not below live_read_deadline_seconds/.test(p)), 'Bento budget equal to the gateway deadline: fails');
        ok(deadlineOrderProblems(CONFIG, 20).length >= 1, 'Bento budget above the gateway deadline: fails');
        ok(deadlineOrderProblems({ ...CONFIG, ui_link_fetch_wait_seconds: 10 }, 9).some(p => /ui_link_fetch_wait_seconds/.test(p)), 'gateway deadline above the UI wait: fails');
        ok(deadlineOrderProblems({ ...CONFIG, confirm_deadline_seconds: 6 }, 9).some(p => /confirm_deadline_seconds/.test(p)), 'confirm deadline below health timeout + margin: fails');
        ok(deadlineOrderProblems({ ...CONFIG, probe_deadline_seconds: 5 }, 9).some(p => /probe_deadline_seconds 5 is below/.test(p)), 'probe deadline shorter than Bento budget (the rev 3.1 bug): fails');
        ok(deadlineOrderProblems(CONFIG, null).some(p => /did not report link_read_budget_s/.test(p)), 'an unreachable Bento /health is a failure, not a silent default');
        const { live_read_deadline_seconds, ...missing } = CONFIG;
        ok(deadlineOrderProblems(missing, 9).some(p => /live_read_deadline_seconds missing/.test(p)), 'a missing value fails loudly');
        // the Python constants (one list, two readers): checked against the source of truth
        const root = path.join(__dirname, '..', '..');
        const py = fs.readFileSync(path.join(root, 'src', 'mcp_server', 'domain_registry.py'), 'utf8');
        const num = name => Number(new RegExp(`^${name} = (?:float\\(os\\.environ\\.get\\("[A-Z_]+", ")?([0-9.]+)`, 'm').exec(py)[1]);
        eq(num('NEO4J_HEALTH_CHECK_TIMEOUT_S'), CONFIG.neo4j_health_check_timeout_seconds, 'config mirrors NEO4J_HEALTH_CHECK_TIMEOUT_S');
        eq(num('LINK_READ_BUDGET_S'), 9, 'Bento budget start value in domain_registry.py'); eq(deadlineOrderProblems(CONFIG, num('LINK_READ_BUDGET_S')), [], 'the shipped Bento budget satisfies the order');
        eq(/^LINK_READ_TIMEOUT_CODE = "([^"]+)"/m.exec(py)[1], require('../utils/live_read_fallback').LINK_READ_TIMEOUT_CODE, 'JS LINK_READ_TIMEOUT_CODE equals Python domain_registry.LINK_READ_TIMEOUT_CODE (parity, like named_pause_code)');
        ok((fs.readFileSync(path.join(__dirname, '..', 'utils', 'user_errors.js'), 'utf8').match(/GRAPH_UNAVAILABLE,/g) || []).length === 1, 'user_errors exports GRAPH_UNAVAILABLE once');
        const tools = fs.readFileSync(path.join(root, 'src', 'mcp_server', 'tool_errors.py'), 'utf8');
        ok(tools.includes(`GRAPH_UNAVAILABLE = "${CONFIG.named_pause_code}"`), 'tool_errors.GRAPH_UNAVAILABLE equals config named_pause_code');
        const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
        ok(/checkLinkDeadlineOrder\(\)/.test(idx) && /\[DEADLINE-ORDER\] FAIL/.test(idx), 'the gateway runs the order check at boot and logs a failure loudly');
        const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'check_link_deadline_order.js'), 'utf8');
        ok(/process\.exit\(1\)/.test(script) && /deadlineOrderProblems/.test(script), 'the deploy check script exits 1 on any problem');
    }

    // ── 17. Code review 2026-12-17: final 504, strict /health cache, copy failures, named + unknown, shared constants ──
    {
        // item 1: a 504 link_read_timeout is final, like the named 503: one attempt
        let calls = 0;
        const f504 = async () => { calls++; return new Response(JSON.stringify({ error_code: LINK_READ_TIMEOUT_CODE }), { status: 504 }); };
        const r504 = await fetchWithColdStartRetry('u', {}, { fetchImpl: f504, retryDelayMs: 1, label: 't', noRetryWhen: isFinalLinkResponse });
        eq([r504.status, calls], [504, 1], '504 link_read_timeout: one attempt, no second budgeted read');
        calls = 0;
        const bare504 = async () => { calls++; return new Response('gateway timeout', { status: 504 }); };
        eq([(await fetchWithColdStartRetry('u', {}, { fetchImpl: bare504, retryDelayMs: 1, label: 't', noRetryWhen: isFinalLinkResponse })).status, calls], [504, 2], 'a bare 504 still retries once');
        const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
        ok(/noRetryWhen: isFinalLinkResponse \}\);\s*bentoHealth\.noteContact\(\)/.test(idx), 'item 10: noteContact after fetchDetails gets any answer');
        // item 2: an old Bento /health ({status:ok}) is not cached; the upgraded one is read after the retry interval
        let clock = 5000000, n = 0, upgraded = false;
        const warns = [];
        const bh = createBentoHealth({ baseUrl: () => 'http://b', getToken: async () => 'Bearer x', now: () => clock, log: { ...quiet, warn: m => warns.push(m) },
            fetchImpl: async () => { n++; return { ok: true, json: async () => (upgraded ? { status: 'ok', link_read_budget_s: 9, graph_instance: 'abc' } : { status: 'ok' }) }; } });
        eq(await bh.graphInstance(), null, 'old Bento /health: instance unknown');
        ok(warns.length >= 1, 'logged loudly'); eq(await bh.graphInstance(), null, '... and not hammered'); eq(n, 1, 'one call inside the spacing interval');
        clock += CONFIG.bento_health_retry_seconds * 1000 + 1; upgraded = true;
        eq(await bh.graphInstance(), 'abc', 'the upgraded Bento is read after the spacing interval (not pinned unknown)'); eq(n, 2, 'then cached');
        // item 4: slow or failing Postgres while paused: 503 no_saved_copy / unavailable, never a 500, no second copy read
        for (const mode of ['copyError', 'copyDelay']) {
            await withConfig({ live_read_deadline_seconds: 0.05, copy_read_deadline_seconds: 0.05 }, async () => {
                const h = harness(); h.st.paused = true; h.st.health = { mcp: 'up', neo4j: 'down' };
                if (mode === 'copyError') h.st.copyError = new Error('connection terminated'); else h.st.copyDelay = 400;
                let v = null; try { await h.sl.viewGraphLink(h.token); } catch (err) { v = err; }
                await sleep(30); await tick();
                eq(v && v.code, 'no_saved_copy', `${mode}: the view is the no_saved_copy error (the route answers 503), not a 500`);
                eq(h.st.reads.filter(x => x === 'copy').length, 1, `${mode}: one copy read`);
                eq(await markerIs(h), true, `${mode}: the pause confirmation still started and set the marker`);
                let e = null; try { await h.sl.expandNode(h.token, 'cat'); } catch (err) { e = err; }
                ok(e && /GraphUnavailable/.test(e.name), `${mode}: expand is the graph-unavailable error (503), not a 500`);
                eq(h.st.events.filter(([ev]) => ev === 'link_read.timeout_neo4j_up').length, 0, `${mode}: no false timeout alert`);
            });
        }
        // item 7: a NAMED pause with an unreadable health check: the sharer is told once, but no marker
        {
            const h = harness(); h.st.paused = true; h.st.health = { mcp: 'down', neo4j: 'unknown' };
            await h.sl.viewGraphLink(h.token); await tick(); await sleep(10);
            eq([await markerIs(h), h.st.emails.length], [false, 1], 'named + unknown (cold MCP): notified, marker NOT set');
            await h.sl.viewGraphLink(h.token); await tick(); await sleep(10);
            eq(h.st.emails.length, 1, '... de-duplicated per link');
            const h2 = harness(); h2.st.delay = 5000; h2.st.health = { mcp: 'down', neo4j: 'unknown' };
            await withConfig({ live_read_deadline_seconds: 0.05 }, async () => { await h2.sl.viewGraphLink(h2.token); await sleep(20); await tick(); });
            eq(h2.st.emails.length, 0, 'a bare timeout + unknown stays silent');
        }
        // review 2: the email says "saved copy" when a copy is served, and "no saved copy" when none exists
        for (const [hasCopy, want] of [[true, /They are seeing the saved copy/], [false, /No saved copy of this link exists/]]) {
            const h = harness(); h.st.paused = true; h.st.health = { mcp: 'up', neo4j: 'down' }; h.st.copy = hasCopy;
            try { await h.sl.viewGraphLink(h.token); } catch { /* no copy: the 503 error */ }
            await sleep(30); await tick();
            ok(h.st.emails.length === 1 && want.test(h.st.emails[0].html), `the paused email is right about the copy (copy served: ${hasCopy})`);
        }
        // item 9: one list of statuses, one constant
        const lnd = fs.readFileSync(path.join(__dirname, '..', 'utils', 'link_node_details.js'), 'utf8');
        const lrf = fs.readFileSync(path.join(__dirname, '..', 'utils', 'live_read_fallback.js'), 'utf8');
        ok(!/BARE_GATEWAY_STATUSES/.test(lnd + lrf), 'no duplicate BARE_GATEWAY_STATUSES');
        ok(!/'graph_unavailable'/.test(lnd), 'link_node_details uses the shared GRAPH_UNAVAILABLE');
        ok(require('../utils/live_read_fallback').isBareGatewayStatus(502) && !require('../utils/live_read_fallback').isBareGatewayStatus(500), 'bare statuses come from upstream_fetch RETRYABLE_STATUSES');
    }

    console.log(`verify_guest_pause: ${passed} checks passed`);
})().catch(e => { console.error('verify_guest_pause FAILED:', e.stack || e.message); process.exit(1); });
