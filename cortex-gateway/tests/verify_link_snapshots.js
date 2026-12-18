'use strict';
/**
 * Saved copy of a share link's view (guest-access design 2026-12-01 §5; D-21; guest-grouped design rev 6 sections
 * 13-15, 19-23, 29-36, owner decision D-102), no network and no database: a fake db emulates the statements.
 * Covers: capture at create (saved / pending / failed / timeout), the Phase A exit order (create -> fatal reader ->
 * view from the copy; created while paused -> 503 no_saved_copy -> live writes it), empty read deletes (before isFresh),
 * a failed read keeps, size refusal, active-link guard on write and read, leaf strip (D-102), copyReadFilter,
 * tuple-independent expiry sweep (removeInactive), the daily refresh step, group- ids, and the single-toucher rule.
 * Run: node tests/verify_link_snapshots.js (npm test).
 */
process.env.LOG_EVENT_STRICT = '1';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createShareLinks, LINK_TYPES, NO_SAVED_COPY } = require('../utils/share_links');
const { createLinkSnapshots } = require('../utils/link_snapshots');
const { createShareExpiry } = require('../utils/share_expiry');
const { createSnapshotRefresh } = require('../utils/snapshot_refresh');
const { GraphUnavailableError } = require('../utils/user_errors');
const { LOG_EVENTS } = require('../utils/log_event');
const { createGraphPause } = require('../utils/graph_pause');
const CONFIG = require('../config/share_links.json');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const tick = () => new Promise(r => setImmediate(r));
const LINK = '11111111-2222-3333-4444-555555555555';
const LINK2 = '22222222-2222-3333-4444-555555555555';
const H = 3600000;

function harness({ capabilities, noPause = false } = {}) {
    const st = { links: {}, snaps: {}, emails: [], redis: {}, paused: false, clock: Date.parse('2026-12-17T10:00:00Z'), events: [], readerCalls: [], signals: [],
                 nextId: LINK, readerDelay: null, readerError: null, membersDelay: null, graph: null,
                 exp: {}, health: { mcp: 'up', neo4j: 'down' }, instance: 'inst1', cold: false, healthCalls: 0 };   // D-109: exp = Redis expiries (on the fake clock), health = what the bounded check reports
    const active = l => l && !l.revoked_at && (!l.expires_at || new Date(l.expires_at).getTime() > st.clock);
    const db = { async query(sql, p = []) {
        const t = sql.replace(/\s+/g, ' ').trim();
        if (t.startsWith('INSERT INTO share_links')) {
            const row = { link_id: st.nextId, token_nonce: p[0], root_node_ids: p[1], layout_node_ids: p[2], title: p[3], owner_sub: p[4], org_id: p[5], expires_at: p[6], link_type: p[7], capabilities: JSON.parse(p[8]), revoked_at: null, created_at: new Date(st.clock).toISOString() };
            st.links[row.link_id] = row; return { rows: [row] };
        }
        if (t.startsWith('SELECT * FROM share_links WHERE link_id = ANY')) return { rows: p[0].map(i => st.links[i]).filter(active) };
        if (t.startsWith('SELECT * FROM share_links WHERE link_id')) return { rows: st.links[p[0]] ? [st.links[p[0]]] : [] };
        if (t.startsWith('SELECT link_id, root_node_ids')) return { rows: st.links[p[0]] && !st.links[p[0]].revoked_at ? [st.links[p[0]]] : [] };
        if (t.startsWith('UPDATE share_links SET revoked_at')) { st.links[p[0]].revoked_at = new Date(st.clock); return { rows: [] }; }
        if (t.startsWith('SELECT captured_at FROM share_link_snapshots')) return { rows: st.snaps[p[0]] ? [{ captured_at: st.snaps[p[0]].captured_at }] : [] };
        if (t.startsWith('SELECT s.graph, s.members')) {
            const s = st.snaps[p[0]], l = st.links[p[0]];
            return { rows: s && active(l) ? [{ ...s, capabilities: l.capabilities, link_type: l.link_type, layout_node_ids: l.layout_node_ids }] : [] };
        }
        if (t.startsWith('INSERT INTO share_link_snapshots')) {
            if (!t.includes('WHERE EXISTS') || !t.includes('revoked_at IS NULL')) throw new Error('write must carry the active-link guard');
            if (!active(st.links[p[0]])) return { rows: [], rowCount: 0 };
            st.snaps[p[0]] = { graph: JSON.parse(p[1]), members: JSON.parse(p[2]), node_count: p[3], captured_at: new Date(st.clock).toISOString() };
            return { rows: [], rowCount: 1 };
        }
        if (t.startsWith('DELETE FROM share_link_snapshots WHERE link_id')) { const had = Boolean(st.snaps[p[0]]); delete st.snaps[p[0]]; return { rows: [], rowCount: had ? 1 : 0 }; }
        const dead = (l, at) => l && (l.revoked_at || (l.expires_at && new Date(l.expires_at) <= at));
        if (t.startsWith('DELETE FROM share_link_snapshots s USING')) {
            let n = 0; for (const id of Object.keys(st.snaps)) if (dead(st.links[id], p[0])) { delete st.snaps[id]; n++; } return { rows: [], rowCount: n };
        }
        if (t.startsWith('SELECT count(*)::int AS n FROM share_link_snapshots s JOIN')) return { rows: [{ n: Object.keys(st.snaps).filter(id => dead(st.links[id], p[0])).length }] };
        if (t.startsWith('SELECT l.link_id::text AS link_id FROM share_links l LEFT JOIN')) {
            const rows = Object.values(st.links).filter(l => active(l) && p[0].includes(l.link_type))
                .filter(l => !st.snaps[l.link_id] || new Date(st.snaps[l.link_id].captured_at).getTime() < st.clock - p[1] * H)
                .slice(0, p[2]).map(l => ({ link_id: l.link_id })); return { rows };
        }
        if (t.startsWith('SELECT l.link_id::text AS link_id, (s.link_id IS NULL) AS no_copy')) {
            return { rows: Object.values(st.links).filter(l => active(l) && p[0].includes(l.link_type)).map(l => ({ link_id: l.link_id, no_copy: !st.snaps[l.link_id],
                age_hours: st.snaps[l.link_id] ? (st.clock - new Date(st.snaps[l.link_id].captured_at).getTime()) / H : null,
                link_age_days: (st.clock - new Date(l.created_at).getTime()) / 86400000 })) };
        }
        if (t.startsWith('UPDATE share_links SET expires_at')) { const l = st.links[p[0]]; if (!l || l.revoked_at) return { rows: [], rowCount: 0 }; l.expires_at = p[1]; return { rows: [], rowCount: 1 }; }
        if (t.startsWith('UPDATE share_links SET root_node_ids')) return { rows: [], rowCount: 1 };
        if (t.includes('FROM invitations')) return { rows: [{ n: 0 }], rowCount: 0 };
        return { rows: [], rowCount: 0 };
    } };
    const alive = k => st.redis[k] !== undefined && !(st.exp[k] && st.exp[k] <= st.clock);   // keys expire on the fake clock
    const redis = {
        async get(k) { return alive(k) ? st.redis[k] : null; },
        async set(k, v, ex, ttl, nx) { if (nx === 'NX' && alive(k)) return null; st.redis[k] = v; if (ex === 'EX') st.exp[k] = st.clock + ttl * 1000; else delete st.exp[k]; return 'OK'; },
        async incr(k) { st.redis[k] = (st.redis[k] || 0) + 1; return st.redis[k]; }, async expire() {}, async del(k) { delete st.redis[k]; delete st.exp[k]; return 1; },
    };
    const wait = (ms, signal) => new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
    });
    const GRAPH = () => st.graph || { nodes: [{ id: 'e-person', node_id: 'person', type: 'Person', name: 'P', tier: 'PUBLIC' },
                            { id: 'e-cat', node_id: 'cat', type: 'Category', name: 'Hackathons', description: 'd', tier: 'PUBLIC' },
                            { id: 'e-org', node_id: 'orgnode', type: 'Project', name: 'Org item', tier: 'org' },
                            { id: 'e-none', node_id: 'notier', type: 'Project', name: 'No tier' },
                            { id: 'e-tech', node_id: 'tech', type: 'Technology', name: 'Neo4j', tier: 'SYSTEM' }],
                    links: [{ source: 'e-person', target: 'e-cat', type: 'HAS_PORTFOLIO' }, { source: 'e-cat', target: 'e-org', type: 'CONTAINS' }, { source: 'e-cat', target: 'e-tech', type: 'USES' }] };
    const live = fn => async (...a) => {
        const opts = a.find(x => x && typeof x === 'object' && x.signal);
        if (opts) st.signals.push(opts.signal);
        st.attempts = (st.attempts || 0) + 1;   // every graph call, paused or not
        if (st.paused) throw new GraphUnavailableError('paused');
        if (st.readerError) throw st.readerError;
        st.readerCalls.push(1);
        if (st.readerDelay) await wait(st.readerDelay, opts && opts.signal);
        return fn(...a);
    };
    const bento = {
        async shareRoots(ids) { return { roots: [], covered: [], everyone: ids.filter(i => !i.startsWith('x-')).slice(0, 1), others: [], unknown: [], total_nodes: 1 }; },
        profileGraph: live(async () => GRAPH()), nodesByIds: live(async () => GRAPH()), graphNeighbourhood: live(async () => GRAPH()),
        groupMembers: async (id, org, pr, max, opts) => {
            if (opts && opts.signal) st.signals.push(opts.signal);
            if (st.paused) throw new GraphUnavailableError('paused');
            if (st.membersDelay) await wait(st.membersDelay, opts && opts.signal);
            return { members: [{ node_id: 'h1', name: 'Hack 1', tier: 'PUBLIC' }, { node_id: 'h2', name: 'Org hack', tier: 'org' }] };
        },
    };
    const quiet = { log() {}, error() {}, warn() {} };
    const logEvent = (e, f) => st.events.push([e, f]);
    const copyFilter = { fn: c => c };
    const snapshots = createLinkSnapshots({ db, redis, ownerEmail: async () => 'owner@example.com', copyReadFilter: (c, l) => copyFilter.fn(c, l), logEvent,
        sendEmail: async m => { st.emails.push(m); return { sent: true }; }, escapeHtml: x => String(x), frontendUrl: 'https://app.example', log: quiet, now: () => st.clock });
    const permify = { async shareNodeWithLink() {}, async revokeNodeLink() {}, async checkPermission() { return true; } };
    const graphPause = noPause ? null : createGraphPause({ redis, env: 'test', log: quiet, logEvent, events: { TIMEOUT_NEO4J_UP: LOG_EVENTS.LINK_READ_TIMEOUT_NEO4J_UP },
        getGraphInstance: async () => st.instance, bentoLikelyCold: () => st.cold,
        checkGraphHealth: async () => { st.healthCalls++; return st.health; } });
    const links = createShareLinks({ db, permify, bento, redis, secret: 's3cret-s3cret-s3cret-s3cret-s3cret!', frontendUrl: 'https://app.example', log: quiet, snapshots, graphPause });
    return { st, links, snapshots, db, redis, copyFilter, permify, quiet, logEvent, graphPause };
}
/** The graph is back: the marker ends by its TTL (the second clearer, 38.11); the probe lock has expired too. */
const resume = h => { h.st.paused = false; h.st.clock += (CONFIG.graph_paused_ttl_seconds + 1) * 1000; };
const create = (h, extra = {}) => h.links.createGraphLink({ nodeIds: ['person'], userId: 'owner', tenantId: 'org', linkType: LINK_TYPES.PROFILE, title: 'My profile', ...extra });
const tokenOf = made => made.shareUrl.split('/graph-view/')[1];

(async () => {
    // ── 1. Capture at creation: saved, public only, members, leaves stripped when expand is off by default? (profile default expand = true) ──
    {
        const h = harness();
        const made = await create(h);
        eq(made.snapshot, 'saved', 'create response says the offline copy is saved');
        const copy = await h.snapshots.readCopy(LINK);
        eq(copy.node_count, 3, 'public nodes only (org and tierless dropped; the SYSTEM leaf is kept because profile links expand)');
        eq(copy.members, { cat: [{ node_id: 'h1', name: 'Hack 1', tier: 'PUBLIC' }] }, 'grouper members saved, public only');
        ok(copy.captured_at, 'captured_at set');
        eq(copy.link, { capabilities: { expand: true }, link_type: 'profile' }, 'readCopy returns the link row capabilities and type');

        // Phase A exit order: reader now fails with a fatal tool error -> view serves the copy, panel from the copy.
        h.st.paused = true;
        const v = await h.links.viewGraphLink(tokenOf(made));
        ok(v.paused && v.capturedAt, 'paused view serves the copy created at link creation');
        eq(v.graph.nodes.length, 3, 'copy content');
        await tick();
        eq(h.st.emails.length, 1, 'sharer emailed once');
        ok(/Someone opened[\s\S]*saved copy/.test(h.st.emails[0].html) && !/cannot see it until/.test(h.st.emails[0].html), 'email says they see the saved copy');
        const sd = await h.links.savedDetails(v.link, 'cat');
        eq([sd.properties.name, sd.members.length, sd.saved], ['Hackathons', 1, true], 'saved panel: card + members');
        eq(await h.links.savedDetails(v.link, 'nope'), null, 'unknown node: nothing invented');
        eq(await h.links.linkStatus(tokenOf(made)), { live: false }, 'status: not live while paused');
        h.st.paused = false;
        h.st.clock += (CONFIG.probe_deadline_seconds + 1) * 1000;   // the probe lock (one real probe per deadline, 38.4) has expired
        eq(await h.links.linkStatus(tokenOf(made)), { live: true }, 'status: live again (the probe clears the marker)');
        eq(await h.graphPause.isPaused(), false, 'the marker is gone');
    }

    // ── 2. Created while paused: pending, link exists, no row, no email; 503 no_saved_copy; live view writes it; paused works again ──
    {
        const h = harness();
        h.st.paused = true;
        const made = await create(h);
        eq(made.snapshot, 'pending', 'created while paused: pending (expected, D-7)');
        ok(made.ok && h.st.links[LINK], 'the link is still created');
        eq(h.st.snaps[LINK], undefined, 'no row');
        eq(h.st.emails.length, 0, 'no email at creation');
        eq(h.st.events.filter(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_CAPTURE_FAILED).length, 0, 'pending raises no alert');
        let threw = null; try { await h.links.viewGraphLink(tokenOf(made)); } catch (e) { threw = e; }
        ok(threw && threw.code === NO_SAVED_COPY, 'paused with no copy: 503 code no_saved_copy');
        await tick();
        eq(h.st.emails.length, 1, 'sharer emailed');
        ok(/cannot see it until/.test(h.st.emails[0].html), 'email says there is no copy yet (conditional text)');
        resume(h);   // the marker set by the confirmation ends by its TTL
        await h.links.viewGraphLink(tokenOf(made)); await tick(); await tick();
        ok(h.st.snaps[LINK], 'first live view writes the copy');
        h.st.paused = true;
        ok((await h.links.viewGraphLink(tokenOf(made))).paused, 'paused again: the copy serves');
        resume(h);
        // refresh policy (live view): at most every snapshot_refresh_minutes
        const before = h.st.snaps[LINK].captured_at;
        await h.links.viewGraphLink(tokenOf(made)); await tick(); await tick();
        eq(h.st.snaps[LINK].captured_at, before, 'no refresh inside the window');
        h.st.clock += CONFIG.snapshot_refresh_minutes * 60000 + 1;
        await h.links.viewGraphLink(tokenOf(made)); await tick(); await tick();
        ok(h.st.snaps[LINK].captured_at !== before, 'refreshed after the window');
        // revoke deletes the copy (AP-31) and readCopy is null
        await h.links.revokeLink(LINK, 'owner');
        eq(h.st.snaps[LINK], undefined, 'copy deleted on revoke');
        eq(await h.snapshots.readCopy(LINK), null, 'revoked: readCopy null');
        eq(await h.links.linkStatus(tokenOf(made)), null, 'revoked link: no status');
    }

    // ── 3. Timeout is pending (never failed), aborts the Bento calls; failure while up is failed + alert ──
    {
        const h = harness();
        // through createGraphLink with the configured timeout shortened (config is data; restored after)
        const savedTimeout = CONFIG.snapshot_create_timeout_seconds;
        CONFIG.snapshot_create_timeout_seconds = 0.04;
        h.st.readerDelay = 5000;
        let made;
        try { made = await create(h); } finally { CONFIG.snapshot_create_timeout_seconds = savedTimeout; }
        eq(made.snapshot, 'pending', 'create: a slow capture reports pending and the link is still created');
        ok(h.st.signals.length && h.st.signals.every(s => s.aborted), 'create: the abort signal reached the Bento call and fired');
        h.st.signals.length = 0; delete h.st.snaps[LINK];
        h.st.links[LINK] = { link_id: LINK, link_type: 'profile', org_id: 'org', layout_node_ids: ['person'], capabilities: { expand: true }, revoked_at: null, created_at: new Date(h.st.clock).toISOString() };
        const t0 = Date.now();
        const r = await h.snapshots.captureOnCreate(h.st.links[LINK], h.links.readLinkGraph, h.links.groupMembers, { timeoutMs: 40 });
        eq(r.outcome, 'pending', 'a capture timeout is pending');
        ok(Date.now() - t0 < 1000, 'returned at the timeout, not after the slow read');
        ok(h.st.signals.length && h.st.signals.every(s => s.aborted), 'the abort signal reached the Bento call and fired');
        eq(h.st.events.filter(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_CAPTURE_FAILED).length, 0, 'a timeout never raises capture_failed');
        // slow members: same
        h.st.readerDelay = null; h.st.membersDelay = 5000; h.st.signals.length = 0;
        eq((await h.snapshots.captureOnCreate(h.st.links[LINK], h.links.readLinkGraph, h.links.groupMembers, { timeoutMs: 40 })).outcome, 'pending', 'slow members: pending');
        eq(h.st.snaps[LINK], undefined, 'nothing written after the abort');
        h.st.membersDelay = null;
        // a late write for an ACTIVE link is simply the correct copy; for a revoked link the guard refuses it (36.1)
        // unexpected failure while the graph is up
        h.st.readerError = Object.assign(new Error('Bento /profile_graph → 500'), { status: 500 });
        const f = await h.snapshots.captureOnCreate(h.st.links[LINK], h.links.readLinkGraph, h.links.groupMembers);
        eq(f.outcome, 'failed', '500 while up: failed');
        const ev = h.st.events.filter(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_CAPTURE_FAILED);
        eq([ev.length, ev[0][1].status, ev[0][1].phase], [1, 500, 'capture'], 'capture_failed event carries phase and status, no link id');
        ok(!JSON.stringify(ev[0][1]).includes(LINK), 'the event carries no link id');
        ok(made.snapshot, 'create response always has a snapshot outcome for profile links');
    }

    // ── 4. Empty read deletes (before isFresh); a failed read keeps; non-public never stored ──
    {
        const h = harness();
        await create(h);
        ok(h.st.snaps[LINK], 'copy exists and is fresh');
        h.st.graph = { nodes: [], links: [] };
        await h.links.viewGraphLink(tokenOf({ shareUrl: `x/graph-view/${h.links.tokenFor(LINK, h.st.links[LINK].token_nonce)}` })); await tick(); await tick();
        eq(h.st.snaps[LINK], undefined, 'empty live read deletes a FRESH copy (before the isFresh check)');
        h.st.graph = null;
        await create(h, {}).catch(() => {});
        h.st.graph = null;
        await h.snapshots.save(h.st.links[LINK], { nodes: [{ id: 'a', node_id: 'a', type: 'Person', tier: 'PUBLIC' }], links: [] }, async () => []);
        ok(h.st.snaps[LINK], 'copy written');
        h.st.readerError = Object.assign(new Error('boom'), { status: 500 });
        const tok = h.links.tokenFor(LINK, h.st.links[LINK].token_nonce);
        let threw = null; try { await h.links.viewGraphLink(tok); } catch (e) { threw = e; }
        ok(threw, 'a failed read surfaces');
        ok(h.st.snaps[LINK], 'a failed read keeps the copy');
        h.st.readerError = null;
        h.st.graph = { nodes: [{ id: 'o', node_id: 'o', type: 'Project', tier: 'org' }], links: [] };
        await h.links.viewGraphLink(tok); await tick(); await tick();
        eq(h.st.snaps[LINK], undefined, 'nothing public left: copy deleted');
        eq(await h.snapshots.save(h.st.links[LINK], { nodes: [{ id: 'o', node_id: 'o', tier: 'org' }], links: [] }, async () => []), false, 'non-public node is never stored');
    }

    // ── 5. Size refusal: loud, old copy kept, back-off per link, one alert per window ──
    {
        const h = harness();
        await create(h);
        const old = h.st.snaps[LINK].captured_at;
        const saved = CONFIG.snapshot_max_bytes;
        CONFIG.snapshot_max_bytes = 50;
        try {
            h.st.clock += 2 * H;
            eq(await h.snapshots.save(h.st.links[LINK], { nodes: [{ id: 'a', node_id: 'a', type: 'Person', tier: 'PUBLIC', name: 'x'.repeat(200) }], links: [] }, async () => []), false, 'over the limit: refused');
            eq(h.st.snaps[LINK].captured_at, old, 'old copy kept');
            eq(h.st.events.filter(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_TOO_LARGE).length, 1, 'one too_large alert');
            const calls = []; 
            await h.snapshots.save(h.st.links[LINK], { nodes: [{ id: 'a', node_id: 'a', type: 'Category', tier: 'PUBLIC' }], links: [] }, async id => { calls.push(id); return []; });
            eq(calls.length, 0, 'back-off: no read cost while the refusal key is set');
            eq(h.st.events.filter(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_TOO_LARGE).length, 1, 'still one alert in the window');
        } finally { CONFIG.snapshot_max_bytes = saved; }
        const f = harness(); CONFIG.snapshot_max_bytes = 50;
        try { f.st.links[LINK] = { link_id: LINK, link_type: 'profile', org_id: 'org', layout_node_ids: ['person'], capabilities: { expand: true }, revoked_at: null, created_at: new Date(f.st.clock).toISOString() };
              eq((await f.snapshots.captureOnCreate(f.st.links[LINK], f.links.readLinkGraph, f.links.groupMembers)).outcome, 'failed', 'capture refused for size: failed'); }
        finally { CONFIG.snapshot_max_bytes = saved; }
    }

    // ── 6. Active-link guard on write and read; leaf strip (D-102); copyReadFilter ──
    {
        const h = harness();
        await create(h);
        // a save racing a revoke: slow members, revoke, finish -> no row, readCopy null
        h.st.clock += 2 * H; delete h.st.snaps[LINK];
        const slow = h.snapshots.save(h.st.links[LINK], { nodes: [{ id: 'c', node_id: 'c', type: 'Category', tier: 'PUBLIC' }], links: [] }, async () => { await tick(); await tick(); return []; });
        h.st.links[LINK].revoked_at = new Date(h.st.clock);
        await slow;
        eq(h.st.snaps[LINK], undefined, 'revoke during an in-flight save leaves no row');
        h.st.snaps[LINK] = { graph: { nodes: [], links: [] }, members: {}, node_count: 0, captured_at: new Date(h.st.clock).toISOString() };
        eq(await h.snapshots.readCopy(LINK), null, 'revoked link: readCopy null even with a leftover row');
        h.st.links[LINK].revoked_at = null;
        h.st.links[LINK].expires_at = new Date(h.st.clock - 1000).toISOString();
        eq(await h.snapshots.readCopy(LINK), null, 'expired link: readCopy null');
        h.st.links[LINK].expires_at = null;

        // D-102: leaves only when capabilities.expand; a copy written with expand ON is stripped after the sharer turns it OFF
        await h.snapshots.save(h.st.links[LINK], h.st.graph || { nodes: [{ id: 'p', node_id: 'p', type: 'Person', tier: 'PUBLIC' }, { id: 't', node_id: 't', type: 'Technology', tier: 'SYSTEM' }], links: [{ source: 'p', target: 't', type: 'USES' }] }, async () => [], { force: true });
        eq((await h.snapshots.readCopy(LINK)).graph.nodes.map(n => n.type).sort(), ['Person', 'Technology'], 'expand on: leaf present (D-102)');
        h.st.links[LINK].capabilities = { expand: false };
        const off = await h.snapshots.readCopy(LINK);
        eq([off.graph.nodes.map(n => n.type), off.graph.links, off.node_count], [['Person'], [], 1], 'expand turned off: leaf and its links stripped on read (D-102)');
        // readLinkGraph strips too: online, capture and node_details view share one reader
        h.st.graph = null;
        const g = await h.links.readLinkGraph({ ...h.st.links[LINK], capabilities: { expand: false } });
        ok(!g.nodes.some(n => n.type === 'Technology') && g.nodes.some(n => n.type === 'Category'), 'readLinkGraph strips leaves when expand is off (D-102)');
        const g2 = await h.links.readLinkGraph({ ...h.st.links[LINK], capabilities: { expand: true } });
        ok(g2.nodes.some(n => n.type === 'Technology'), 'readLinkGraph keeps leaves when expand is on (D-102)');
        // copyReadFilter: default identity; a stub is applied once, in the one read path
        h.st.links[LINK].capabilities = { expand: true };
        const idCopy = await h.snapshots.readCopy(LINK);
        h.copyFilter.fn = (c, l) => ({ ...c, graph: { ...c.graph, nodes: c.graph.nodes.filter(n => n.node_id !== 't') }, members: {}, seenLink: l.link_type });
        const filtered = await h.snapshots.readCopy(LINK);
        eq([idCopy.graph.nodes.length, filtered.graph.nodes.length, filtered.seenLink], [2, 1, 'profile'], 'copyReadFilter: identity by default, stub applied in readCopy');
        h.copyFilter.fn = c => c;
    }

    // ── 7. Tuple-independent sweep (design 29): removeInactive, wired into createShareExpiry ──
    {
        const h = harness();
        await create(h);
        h.st.nextId = LINK2; await create(h); h.st.nextId = LINK;
        for (const id of [LINK, LINK2]) h.st.links[id].root_node_ids = [];   // since S3-7 every link has no roots
        h.st.links[LINK].expires_at = new Date(h.st.clock - 1000).toISOString();   // expired, copy still there
        const exp = createShareExpiry({ db: h.db, permify: h.permify, shareAccess: { revokeShareAccess: async () => 0 }, redis: h.redis, snapshots: h.snapshots, log: h.quiet, now: () => new Date(h.st.clock) });
        // readCopy already refuses it; the row is still there until the sweep
        ok(h.st.snaps[LINK], 'expired link keeps its row until swept (today, before this change, forever)');
        const dry = await exp.sweep({ apply: false });
        eq([dry.snapshots, Boolean(h.st.snaps[LINK])], [1, true], 'dry run counts one, deletes nothing');
        const run = await exp.sweep({ apply: true });
        eq([run.snapshots, Boolean(h.st.snaps[LINK]), Boolean(h.st.snaps[LINK2])], [1, false, true], 'apply deletes the expired link copy only (empty roots, tuple-independent)');
        // expiry moved to the past through changeExpiry: deleted in that same call (endedNow sweep)
        const r = await exp.changeExpiry({ kind: 'link', id: LINK2, expiresAt: new Date(h.st.clock - 5000).toISOString(), actor: 'u' });
        ok(r.endedNow, 'changeExpiry to a past date ends it now');
        await exp.sweep({ apply: true });
        eq(h.st.snaps[LINK2], undefined, 'copy deleted when expiry moves to the past');
        // revoked link with a leftover row (READ COMMITTED race)
        h.st.nextId = LINK; h.st.links[LINK].expires_at = null; h.st.links[LINK].revoked_at = new Date(h.st.clock);
        h.st.snaps[LINK] = { graph: { nodes: [], links: [] }, members: {}, node_count: 0, captured_at: new Date(h.st.clock).toISOString() };
        eq(await h.snapshots.removeInactive({ now: new Date(h.st.clock), apply: true }), 1, 'revoked link leftover row deleted');
        // no Permify/Redis involvement needed: no `snapshots` injected keeps the old behaviour
        const none = await createShareExpiry({ db: h.db, permify: h.permify, shareAccess: {}, redis: h.redis, log: h.quiet, now: () => new Date(h.st.clock) }).sweep({ apply: false });
        eq(none.snapshots, 0, 'without snapshots injected the step is a no-op');
    }

    // ── 8. Daily refresh step (design 30, 36.3) ──
    {
        const mk = () => {
            const h = harness();
            const lines = [];
            const log = { log: m => lines.push(m), error: m => lines.push(m), warn: m => lines.push(m) };
            const refresh = createSnapshotRefresh({ snapshots: h.snapshots, shareLinks: h.links, log, now: () => h.st.clock, logEvent: h.logEvent });
            return { h, lines, refresh };
        };
        // missing row = stale (this is the backfill); fresh copy is left alone; revoked link skipped
        let { h, lines, refresh } = mk();
        h.st.paused = true;
        await create(h); h.st.nextId = LINK2; await create(h); h.st.nextId = '33333333-2222-3333-4444-555555555555'; await create(h);
        h.st.links['33333333-2222-3333-4444-555555555555'].revoked_at = new Date(h.st.clock);
        h.st.paused = false;
        const dry = await refresh.run({ apply: false });
        eq([dry.candidates, dry.saved, h.st.readerCalls.length], [2, 0, 0], 'dry run: two candidates, no Bento call, no write');
        const r1 = await refresh.run({ apply: true });
        eq([r1.saved, r1.failed, r1.skipped, r1.deferred], [2, 0, 0, 0], 'apply: missing copies written (backfill), revoked link not selected');
        ok(h.st.snaps[LINK] && h.st.snaps[LINK2], 'both copies exist');
        eq((await refresh.run({ apply: true })).candidates, 0, 'fresh copies are not refreshed');
        h.st.clock += (CONFIG.snapshot_refresh_max_age_hours + 1) * H;
        eq((await refresh.run({ apply: true })).saved, 2, 'copies older than snapshot_refresh_max_age_hours are refreshed');

        // graph unavailable: one probe, whole step skipped, success, nothing written
        ({ h, lines, refresh } = mk());
        await create(h); h.st.clock += (CONFIG.snapshot_refresh_max_age_hours + 1) * H;
        const old = h.st.snaps[LINK].captured_at;
        h.st.paused = true; h.st.attempts = 0;
        const r2 = await refresh.run({ apply: true });
        eq(h.st.attempts, 1, 'paused graph: exactly ONE graph call (the probe); no read starts after it');
        eq([r2.unavailable, r2.saved, r2.failed, h.st.snaps[LINK].captured_at], [true, 0, 0, old], 'graph paused: skipped, exit success, old copy kept');

        // a link whose read fails while the graph is up: failed + capture_failed event (phase refresh)
        h.st.paused = false; h.st.readerError = Object.assign(new Error('x'), { status: 500 });
        // probe would also fail with a generic error -> the step throws loudly (never a silent skip)
        await assert.rejects(refresh.run({ apply: true }), /x/); passed++;

        // per-link failure after a good probe
        ({ h, lines, refresh } = mk());
        await create(h); h.st.clock += (CONFIG.snapshot_refresh_max_age_hours + 1) * H;
        h.links.probeLink = async () => ({ live: true });
        const failing = createSnapshotRefresh({ snapshots: h.snapshots, shareLinks: { ...h.links, probeLink: async () => ({ live: true }), readLinkGraph: async () => { throw Object.assign(new Error('bad'), { status: 502 }); } },
            log: { log() {}, error() {}, warn() {} }, now: () => h.st.clock, logEvent: h.logEvent });
        const r3 = await failing.run({ apply: true });
        eq([r3.failed, h.st.events.filter(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_CAPTURE_FAILED).map(e => e[1].phase)], [1, ['refresh']], 'read failure while up: failed + event, phase refresh');

        // budget: no new link after the budget; the rest are deferred
        ({ h, lines } = mk());
        for (const id of [LINK, LINK2, '33333333-2222-3333-4444-555555555555']) { h.st.nextId = id; await create(h); }
        for (const id of Object.keys(h.st.snaps)) delete h.st.snaps[id];
        let t = h.st.clock;
        const slowRefresh = createSnapshotRefresh({ snapshots: h.snapshots, shareLinks: h.links, log: { log() {}, error() {}, warn() {} },
            now: () => (t += 400000), logEvent: h.logEvent, config: { ...CONFIG, snapshot_refresh_concurrency: 1 } });
        const r4 = await slowRefresh.run({ apply: true });
        ok(r4.deferred >= 1 && r4.saved >= 1 && r4.saved + r4.deferred === 3, `budget stops new links, the rest are deferred (saved ${r4.saved}, deferred ${r4.deferred})`);

        // a seeded non-public node is never stored through the refresh path
        ({ h, lines, refresh } = mk());
        h.st.paused = true; await create(h); h.st.paused = false;
        await refresh.run({ apply: true });
        ok(!JSON.stringify(h.st.snaps[LINK].graph).includes('Org item') && !JSON.stringify(h.st.snaps[LINK].members).includes('Org hack'), 'refresh stores public tiers only');

        // freshness alert (never a refusal): old copy beyond snapshot_max_age_hours, link with no copy for N days
        ({ h, lines, refresh } = mk());
        await create(h);
        h.st.clock += (CONFIG.snapshot_max_age_hours + 5) * H;
        h.st.paused = true;
        await refresh.run({ apply: true });
        const stale = h.st.events.find(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_REFRESH_STALE);
        ok(stale && stale[1].stale_links === 1 && stale[1].limit_hours === CONFIG.snapshot_max_age_hours, 'link_snapshot_refresh_stale fires on copy age (D-103: a freshness alert, copies are refreshed on demand)');
        ok(!JSON.stringify(stale[1]).includes(LINK), 'the event carries no link id');
        ok((await h.snapshots.readCopy(LINK)) !== null, 'an old copy is still served: freshness is a metric, never a refusal (D-100 pending)');
        h.st.snaps[LINK2] = undefined; delete h.st.snaps[LINK];
        h.st.events.length = 0;
        await refresh.run({ apply: true });
        ok(lines.some(l => new RegExp(`\\[SHARE-LINK\\] no copy ${LINK} age_days=\\d+`).test(l)), 'no-copy link named in a text line for the operator');
        ok(h.st.events.some(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_REFRESH_STALE && e[1].no_copy_links === 1), 'a link with no copy past the grace days now raises the stale event (no_copy_links)');
        // the SQL-only check of the 15-minute chain: standalone, no Bento, no Neo4j, no Redis; missing or old copy -> the stale event
        const { main: freshnessMain } = require('../scripts/check_link_copy_freshness');
        h.st.events.length = 0;
        h.st.clock += (CONFIG.snapshot_no_copy_alert_days + 1) * 24 * H;
        const fr = await freshnessMain({ db: h.db, log: h.quiet, logEvent: h.logEvent });
        const missing = h.st.events.find(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_REFRESH_STALE);
        ok(fr.noCopy === 1 && missing && missing[1].no_copy_links === 1 && missing[1].stale_links === 0, 'freshness check: a link with no copy past the grace days raises the stale event');
        ok(!JSON.stringify(missing[1]).includes(LINK), 'the freshness event carries no link id');
        h.st.events.length = 0;
        h.st.snaps[LINK] = { graph: { nodes: [], links: [] }, members: {}, captured_at: new Date(h.st.clock - (CONFIG.snapshot_max_age_hours + 1) * H) };
        const fr2 = await freshnessMain({ db: h.db, log: h.quiet, logEvent: h.logEvent });
        ok(fr2.stale === 1 && h.st.events.some(e => e[0] === LOG_EVENTS.LINK_SNAPSHOT_REFRESH_STALE && e[1].stale_links === 1), 'freshness check: an old copy raises the stale event');
        const fsrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'check_link_copy_freshness.js'), 'utf8');
        ok(!/link_bento|neo4j|ioredis|bento/i.test(fsrc.replace(/\/\*[\s\S]*?\*\//, '').replace(/\/\/.*$/gm, '')), 'the freshness check has no Bento, Neo4j or Redis dependency (zero cost)');
    }

    // ── 9. group- ids (design 33): stripped on create/preview; 400 only on guest expand / node_details ──
    {
        const h = harness();
        const p = await h.links.plan({ nodeIds: ['person', 'group-Project', 'group-Company-x'], userId: 'owner', tenantId: 'org' });
        eq(p.dropped.display, 2, 'preview counts the stripped display-only ids');
        const made = await create(h, { nodeIds: ['person', 'group-Project'] });
        ok(made.ok && made.plan.dropped.display === 1, 'a profile link with a group- id still creates (one real node) and drops it');
        const link = await h.links.resolveToken(tokenOf(made));
        eq((await h.links.expandNode(tokenOf(made), 'group-Project')).status, 400, 'guest expand with a group- id: 400');
        eq((await h.links.authorizeNodeDetails(link, { nodeId: 'group-Project' })).status, 400, 'guest node_details with a group- id: 400 (even with expand on)');
        eq((await h.links.expandNode(tokenOf(made), 'cat')).ok, true, 'a real id expands');
    }

    // ── 9b. D-101: explore off + leaf node_details decided per link type (config explore_off_leaf_details) ──
    {
        const h = harness();
        const leaf = [{ properties: { name: 'Neo4j' }, labels: ['Technology', 'Resource'] }];
        const item = [{ properties: { name: 'Proj' }, labels: ['Project'] }];
        const mk = (type, expand, layout = []) => ({ link_id: 'L', link_type: type, capabilities: { expand }, layout_node_ids: layout });
        eq(CONFIG.explore_off_leaf_details, { profile: 'allow', default: 'deny' }, 'policy is data in config');
        eq(CONFIG.grouped_link_types, ['profile'], 'the grouped link types are config data (the page learns it from meta.grouped)');
        ok(/grouped: isGroupedLinkType\(r\.link\.link_type\)/.test(fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')), 'the view response meta carries grouped, from config');
        eq(h.links.leafDetailsRefusal(mk('profile', false), leaf, 'n1'), null, 'profile link, explore off: leaf details allowed (founder\'s public profile)');
        eq(h.links.leafDetailsRefusal(mk('graph', false, ['n9']), leaf, 'n1').status, 403, 'graph link, explore off: a neighbouring leaf NOT in the layout is refused (default deny, D-101)');
        eq(h.links.leafDetailsRefusal(mk('graph', false, ['n1', 'n9']), leaf, 'n1'), null, 'graph link with a Concept/Technology in its layout: details allowed (shared content)');
        eq(h.links.leafDetailsRefusal(mk('graph', true, ['n9']), leaf, 'n1'), null, 'graph link, explore on: the neighbouring leaf is allowed');
        eq(h.links.leafDetailsRefusal(mk('node', false, ['n9']), leaf, 'n1').status, 403, 'node link, explore off: a neighbouring leaf is refused');
        eq(h.links.leafDetailsRefusal(mk('node', false, ['n1']), leaf, 'n1'), null, 'node link to a Technology: its own layout node is never refused');
        eq(h.links.leafDetailsRefusal(mk('profile', false), item, 'n2'), null, 'a non-leaf is unaffected');
        eq(h.links.leafDetailsRefusal(mk('profile', true), leaf, 'n1'), null, 'explore on: nothing changes');
        const saved = CONFIG.explore_off_leaf_details;
        CONFIG.explore_off_leaf_details = { default: 'maybe' };
        eq(h.links.leafDetailsRefusal(mk('profile', false), leaf, 'n1').status, 403, 'an unknown rule value fails closed');
        CONFIG.explore_off_leaf_details = { profile: 'deny', default: 'deny' };
        eq(h.links.leafDetailsRefusal(mk('profile', false, ['n1']), leaf, 'n1'), null, 'a deny rule still never refuses the link\'s own layout node');
        CONFIG.explore_off_leaf_details = saved;
        // item 9: unreadable target / labels fail closed, with a log line
        const warns = [];
        const hw = harness(); hw.links = require('../utils/share_links').createShareLinks({ db: hw.db, permify: hw.permify, bento: {}, redis: hw.redis, secret: 's', frontendUrl: 'http://x', log: { log() {}, warn: m => warns.push(m), error() {} } });
        eq(hw.links.leafDetailsRefusal(mk('profile', false), null, 'n1').status, 403, 'no details: refused (fail closed)');
        eq(hw.links.leafDetailsRefusal(mk('profile', false), [{ properties: { name: 'x' } }], 'n1').status, 403, 'details without labels: refused (fail closed)');
        ok(warns.length === 2 && /leaf rule/.test(warns[0]), 'each fail-closed refusal logs a line');
        ok(/leafDetailsRefusal\(link, details, detailNodeId\)/.test(fs.readFileSync(path.join(__dirname, '..', 'utils', 'link_node_details.js'), 'utf8')), 'the node_details flow applies it (utils/link_node_details.js, moved out of index.js in D-109)');

        // item 2: leaves are stripped for grouped (profile) links only, and never from the link's own layout nodes
        const { stripLeavesForLink } = require('../utils/link_leaves');
        const g = { nodes: [{ id: 'tech', type: 'Technology', labels: ['Technology'] }, { id: 'con', type: 'Concept', labels: ['Concept'] }, { id: 'p', type: 'Project', labels: ['Project'] }],
                    links: [{ source: 'p', target: 'tech' }, { source: 'p', target: 'con' }] };
        const nodeLink = stripLeavesForLink(g, mk('node', false, ['tech']));
        eq(nodeLink.nodes.map(n => n.id), ['tech', 'con', 'p'], 'node link to a Technology keeps it (and everything else), expand off');
        const graphLink = stripLeavesForLink(g, mk('graph', false, ['p', 'con']));
        eq(graphLink.nodes.length, 3, 'graph link with Concepts: nothing stripped');
        const prof = stripLeavesForLink(g, mk('profile', false, ['p']));
        eq(prof.nodes.map(n => n.id), ['p'], 'profile link, expand off: leaves and their links are stripped');
        eq(stripLeavesForLink(g, mk('profile', false, ['tech'])).nodes.map(n => n.id), ['tech', 'p'], 'a profile whose layout node is a leaf keeps that node');
        // the same through the saved copy and the live read: a node link to a Technology never reads empty
        const hn = harness();
        hn.st.links[LINK] = { link_id: LINK, link_type: 'node', org_id: 'org', layout_node_ids: ['tech'], capabilities: { expand: false }, revoked_at: null, created_at: new Date(hn.st.clock).toISOString() };
        hn.st.snaps[LINK] = { graph: { nodes: [{ id: 'tech', type: 'Technology', labels: ['Technology'], tier: 'PUBLIC' }], links: [] }, members: {}, captured_at: new Date(hn.st.clock).toISOString() };
        eq(((await hn.snapshots.readCopy(LINK)).graph.nodes || []).length, 1, 'saved copy of a node link to a Technology is not stripped to empty');
    }

    // ── 10. Structure: single toucher, config, registered events ──
    {
        const root = path.join(__dirname, '..', '..');
        const allowed = new Set(CONFIG.snapshot_table_allowed_files);
        const hits = [];
        const walk = dir => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                if (['node_modules', '.git', '.venv', '.next', 'documents', '.claude', 'tests', 'worktrees'].includes(e.name)) continue;
                const f = path.join(dir, e.name);
                if (e.isDirectory()) { if (['cortex-gateway', 'scripts', 'utils', 'config', 'migrations', 'src', 'mcp_server'].includes(e.name) || dir === root) walk(f); continue; }
                if (!/\.(js|sql|sh|py|json|ts|tsx)$/.test(e.name) || /(^|\/)tests\//.test(f)) continue;
                if (fs.readFileSync(f, 'utf8').includes('share_link_snapshots')) hits.push(path.relative(root, f));
            }
        };
        walk(root);
        const stray = hits.filter(f => !allowed.has(f) && !/migrations\/024_/.test(f) && f !== 'cortex-gateway/config/share_links.json');
        eq(stray, [], 'the table name appears only in the allowlisted files (one reader, one place to filter): ' + stray.join(', '));
        ok(hits.includes('cortex-gateway/utils/link_snapshots.js'), 'static test actually scanned the module');
        ok(!('profile_leaf_labels' in CONFIG), 'no third leaf list in share_links.json (Invariant 2)');
        const leaves = require('../config/domain_manifests.json').professional.profile_leaf_labels;
        const py = fs.readFileSync(path.join(root, 'src', 'mcp_server', 'domain_registry.py'), 'utf8');
        ok(/^PROFILE_LEAF_LABELS = /m.test(py) && leaves.length > 0 && require('../utils/link_leaves').LEAF_LABELS.size === leaves.length, 'link_leaves reads the registry mirror (the Python sync test checks equality)');
        ok(CONFIG.snapshot_max_age_hours > CONFIG.snapshot_refresh_max_age_hours, 'the alert limit is looser than the refresh age');
        eq(CONFIG.snapshot_on_create_link_types, ['profile'], 'creation capture is for profile links (config-driven)');
        for (const e of ['LINK_SNAPSHOT_CAPTURE_FAILED', 'LINK_SNAPSHOT_TOO_LARGE', 'LINK_SNAPSHOT_REFRESH_STALE']) ok(LOG_EVENTS[e], `${e} is a registered log event`);
        const alerts = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'alerts.json'), 'utf8'));
        const filters = alerts.policies.map(p => p.condition.conditionMatchedLog && p.condition.conditionMatchedLog.filter).filter(Boolean).join('\n');
        for (const e of ['link_snapshot.capture_failed', 'link_snapshot.too_large', 'link_snapshot.refresh_stale']) ok(filters.includes(`"${e}"`), `permanent alert policy for ${e}`);
        const deploy = fs.readFileSync(path.join(root, 'scripts', 'deploy-maintenance-job.sh'), 'utf8');
        // D-103: on demand, not scheduled. The daily chain carries the refresh only when the config says 'daily'.
        eq(CONFIG.snapshot_refresh_schedule, 'on_demand', 'snapshot_refresh_schedule defaults to on_demand (D-103)');
        ok(/refresh_link_snapshots\.js/.test(deploy.split('\n').find(l => l.includes('--args=')) || '') === (CONFIG.snapshot_refresh_schedule === 'daily'), 'the daily maintenance chain runs the refresh only when snapshot_refresh_schedule is daily');
        // the 15-minute run is the single maintenance entry's 'frequent' mode: its steps are data (config/maintenance.json), not text in the deploy script
        const maint = JSON.parse(fs.readFileSync(path.join(root, 'cortex-gateway', 'config', 'maintenance.json'), 'utf8'));
        const frequent = maint.modes.frequent.steps.map(n => maint.steps[n].script);
        ok(!frequent.some(x => /refresh_link_snapshots/.test(x)), 'the 15-minute run does not include the heavy refresh');
        ok(frequent.includes('scripts/check_link_copy_freshness.js') && maint.steps.check_link_copy_freshness.apply_flag === false, 'the 15-minute run includes the SQL-only freshness check');
        ok(/LINK-FRESHNESS/.test(deploy.split('\n').find(l => l.includes('grep -E')) || ''), 'the dry-run grep shows the freshness lines');
        const wrapper = fs.readFileSync(path.join(root, 'scripts', 'refresh-link-copies.sh'), 'utf8');
        ok(/gcloud run jobs execute "\$\{JOB\}"/.test(wrapper) && /--args="-c,node scripts\/refresh_link_snapshots\.js \$\{FLAG\}"/.test(wrapper) && /--apply\) FLAG="--apply"/.test(wrapper), 'wrapper runs the maintenance job with an args override, dry run unless --apply');
    }

    console.log(`verify_link_snapshots: ${passed} checks passed`);
})().catch(e => { console.error('verify_link_snapshots FAILED:', e.stack || e.message); process.exit(1); });
