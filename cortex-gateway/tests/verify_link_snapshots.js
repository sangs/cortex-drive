'use strict';
/**
 * Saved copy while Neo4j is paused (guest-access design 2026-12-01 §5; D-21 step 3), no network:
 * live view saves a copy (grouper members included, refreshed at most every snapshot_refresh_minutes); paused view
 * serves it with paused + capturedAt; the sharer is emailed once per window; paused expand notifies and fails;
 * the copy is deleted on revoke; linkStatus reports live / not live.
 * Run: node tests/verify_link_snapshots.js (npm test).
 */
const assert = require('assert');
const { createShareLinks, LINK_TYPES } = require('../utils/share_links');
const { createLinkSnapshots } = require('../utils/link_snapshots');
const { GraphUnavailableError } = require('../utils/user_errors');
const CONFIG = require('../config/share_links.json');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const LINK = '11111111-2222-3333-4444-555555555555';
const tick = () => new Promise(r => setImmediate(r));

function harness() {
    const st = { links: {}, snaps: {}, emails: [], redis: {}, paused: false, clock: 1_000_000 };
    const db = { async query(sql, p) {
        if (sql.startsWith('INSERT INTO share_links')) { st.links[LINK] = { link_id: LINK, token_nonce: p[0], root_node_ids: p[1], layout_node_ids: p[2], title: p[3], owner_sub: p[4], org_id: p[5], link_type: p[7], capabilities: JSON.parse(p[8]), revoked_at: null }; return { rows: [{ link_id: LINK }] }; }
        if (sql.startsWith('SELECT * FROM share_links WHERE link_id')) return { rows: st.links[p[0]] ? [st.links[p[0]]] : [] };
        if (sql.startsWith('SELECT link_id, root_node_ids')) return { rows: st.links[p[0]] && !st.links[p[0]].revoked_at ? [st.links[p[0]]] : [] };
        if (sql.startsWith('UPDATE share_links SET revoked_at')) { st.links[p[0]].revoked_at = new Date(); return { rows: [] }; }
        if (sql.startsWith('SELECT captured_at FROM share_link_snapshots')) return { rows: st.snaps[p[0]] ? [{ captured_at: st.snaps[p[0]].captured_at }] : [] };
        if (sql.startsWith('SELECT graph, members')) return { rows: st.snaps[p[0]] ? [st.snaps[p[0]]] : [] };
        if (sql.startsWith('INSERT INTO share_link_snapshots')) { st.snaps[p[0]] = { graph: JSON.parse(p[1]), members: JSON.parse(p[2]), node_count: p[3], captured_at: new Date(st.clock).toISOString() }; return { rows: [] }; }
        if (sql.startsWith('DELETE FROM share_link_snapshots')) { delete st.snaps[p[0]]; return { rows: [] }; }
        return { rows: [] };
    } };
    const redis = {
        async set(k, v, ex, ttl, nx) { if (nx === 'NX' && st.redis[k]) return null; st.redis[k] = v; return 'OK'; },
        async incr(k) { st.redis[k] = (st.redis[k] || 0) + 1; return st.redis[k]; }, async expire() {}, async del() {},
    };
    const live = fn => async (...a) => { if (st.paused) throw new GraphUnavailableError('paused'); return fn(...a); };
    // S3-7: nodes carry their tier; the saved copy keeps public tiers only ('org' and a missing tier are dropped).
    const GRAPH = { nodes: [{ id: 'e-person', node_id: 'person', type: 'Person', name: 'P', tier: 'PUBLIC' },
                            { id: 'e-cat', node_id: 'cat', type: 'Category', name: 'Hackathons', description: 'd', tier: 'PUBLIC' },
                            { id: 'e-org', node_id: 'orgnode', type: 'Project', name: 'Org item', tier: 'org' },
                            { id: 'e-none', node_id: 'notier', type: 'Project', name: 'No tier' }],
                    links: [{ source: 'e-person', target: 'e-cat', type: 'HAS_PORTFOLIO' }, { source: 'e-cat', target: 'e-org', type: 'CONTAINS' }] };
    const bento = {
        async shareRoots() { return { roots: [], covered: [], everyone: ['person'], others: [], unknown: [], total_nodes: 1 }; },
        profileGraph: live(async () => GRAPH), nodesByIds: live(async () => GRAPH),
        graphNeighbourhood: live(async () => GRAPH), groupMembers: live(async () => ({ members: [{ node_id: 'h1', name: 'Hack 1', tier: 'PUBLIC' }, { node_id: 'h2', name: 'Org hack', tier: 'org' }] })),
    };
    const quiet = { log() {}, error() {} };
    const snapshots = createLinkSnapshots({ db, redis, ownerEmail: async () => 'owner@example.com',
        sendEmail: async m => { st.emails.push(m); return { sent: true }; }, escapeHtml: x => String(x), frontendUrl: 'https://app.example', log: quiet, now: () => st.clock });
    const links = createShareLinks({ db, permify: { async shareNodeWithLink() {}, async revokeNodeLink() {}, async checkPermission() { return true; } },
        bento, redis, secret: 's3cret-s3cret-s3cret-s3cret-s3cret!', frontendUrl: 'https://app.example', log: quiet, snapshots });
    return { st, links };
}

(async () => {
    const { st, links } = harness();
    const made = await links.createGraphLink({ nodeIds: ['person'], userId: 'owner', tenantId: 'org', linkType: LINK_TYPES.PROFILE, title: 'My profile' });
    const token = made.shareUrl.split('/graph-view/')[1];

    // Paused before any live view: nothing saved yet → the error surfaces (route answers 503), sharer emailed.
    st.paused = true;
    let threw = null; try { await links.viewGraphLink(token); } catch (e) { threw = e; }
    ok(threw && threw.code === 'graph_unavailable', 'paused with no copy: graph_unavailable');
    await tick();
    eq(st.emails.length, 1, 'sharer emailed');
    ok(!/owner@example|token|graph-view/.test(st.emails[0].subject), 'subject carries no address or link');

    // Live view saves a copy with grouper members.
    st.paused = false;
    const v = await links.viewGraphLink(token);
    ok(!v.paused, 'live view is live');
    await tick(); await tick();
    eq(st.snaps[LINK].node_count, 2, 'copy saved, public nodes only (org and tierless dropped)');
    eq(st.snaps[LINK].graph.links, [{ source: 'e-person', target: 'e-cat', type: 'HAS_PORTFOLIO' }], 'links to dropped nodes dropped');
    eq(st.snaps[LINK].members, { cat: [{ node_id: 'h1', name: 'Hack 1', tier: 'PUBLIC' }] }, 'grouper members saved, public only');

    // Paused: the copy is served, stamped; one email per window.
    st.paused = true;
    const p = await links.viewGraphLink(token);
    ok(p.paused && p.capturedAt, 'paused view serves the copy with its date');
    eq(p.graph.nodes.length, 2, 'copy content');
    await links.viewGraphLink(token); await tick();
    eq(st.emails.length, 1, 'no second email inside the window');
    const sd = await links.savedDetails(p.link, 'cat');
    eq([sd.properties.name, sd.members.length, sd.saved], ['Hackathons', 1, true], 'saved panel: card + members');
    eq(await links.savedDetails(p.link, 'nope'), null, 'unknown node: nothing invented');

    // Expand while paused: fails as graph_unavailable (UI says "shortly").
    threw = null; try { await links.expandNode(token, 'cat'); } catch (e) { threw = e; }
    ok(threw && threw.code === 'graph_unavailable', 'paused expand fails cleanly');

    // Status for the page's polling.
    eq(await links.linkStatus(token), { live: false }, 'status: not live while paused');
    st.paused = false;
    eq(await links.linkStatus(token), { live: true }, 'status: live again');

    // Refresh at most every snapshot_refresh_minutes.
    const before = st.snaps[LINK].captured_at;
    await links.viewGraphLink(token); await tick(); await tick();
    eq(st.snaps[LINK].captured_at, before, 'no refresh inside the window');
    st.clock += CONFIG.snapshot_refresh_minutes * 60000 + 1;
    await links.viewGraphLink(token); await tick(); await tick();
    ok(st.snaps[LINK].captured_at !== before, 'refreshed after the window');

    // Revoke deletes the copy (AP-31).
    await links.revokeLink(LINK, 'owner');
    eq(st.snaps[LINK], undefined, 'copy deleted on revoke');
    eq(await links.linkStatus(token), null, 'revoked link: no status');

    console.log(`verify_link_snapshots: ${passed} checks passed`);
})().catch(e => { console.error('verify_link_snapshots FAILED:', e.message); process.exit(1); });
