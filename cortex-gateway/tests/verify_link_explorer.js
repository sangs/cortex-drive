'use strict';
/**
 * Guest explorer over share links (guest-access design 2026-12-01 §4; S2-100 A–C; D-21), no network:
 * profile links resolve the career graph live as the link; per-link switches; double-click expand only when the link
 * allows it, as the link, rate-limited per link; grouper members as the link.
 * Run: node tests/verify_link_explorer.js (npm test).
 */
const assert = require('assert');
const { createShareLinks, capabilitiesFor, LINK_TYPES } = require('../utils/share_links');
const CONFIG = require('../config/share_links.json');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const LINK = '11111111-2222-3333-4444-555555555555';
const PRINCIPAL = `share_link:${LINK}`;

function harness() {
    const calls = { bento: [] };
    const store = {};
    const db = {
        async query(sql, params) {
            if (sql.startsWith('INSERT INTO share_links')) {
                store[LINK] = { link_id: LINK, token_nonce: params[0], root_node_ids: params[1], layout_node_ids: params[2],
                                owner_sub: params[4], org_id: params[5], expires_at: params[6], link_type: params[7],
                                capabilities: JSON.parse(params[8]), revoked_at: null };
                return { rows: [{ link_id: LINK }] };
            }
            if (sql.startsWith('SELECT * FROM share_links WHERE link_id')) return { rows: store[params[0]] ? [store[params[0]]] : [] };
            return { rows: [] };
        },
    };
    const permify = { async shareNodeWithLink() {}, async revokeNodeLink() {}, async checkPermission() { return true; } };
    const rec = name => async (...a) => { calls.bento.push([name, ...a]); return name === 'groupMembers' ? { members: [{ name: 'X' }] } : { nodes: [{ node_id: 'n' }], links: [] }; };
    const bento = {
        async shareRoots() { return { roots: [], covered: [], everyone: ['person'], others: [], unknown: [] }; },
        nodesByIds: rec('nodesByIds'), profileGraph: rec('profileGraph'), graphNeighbourhood: rec('graphNeighbourhood'), groupMembers: rec('groupMembers'),
    };
    const counters = {};
    const redis = { async incr(k) { counters[k] = (counters[k] || 0) + 1; return counters[k]; }, async expire() {}, async del() {} };
    const links = createShareLinks({ db, permify, bento, redis, secret: 's3cret-s3cret-s3cret-s3cret-s3cret!', frontendUrl: 'https://app.example', log: { log() {}, error() {} } });
    return { links, calls, store };
}

(async () => {
    // Capabilities: defaults per type; only known boolean switches are taken from the request.
    eq(capabilitiesFor('profile'), { expand: true }, 'profile links expand by default');
    eq(capabilitiesFor('graph'), { expand: false }, 'graph links do not');
    eq(capabilitiesFor('profile', { expand: false, ask: true, admin: 'yes' }), { expand: false }, 'unknown switches ignored');

    // Profile link: exactly one person; view resolves live as the link.
    let h = harness();
    eq((await h.links.createGraphLink({ nodeIds: ['a', 'b'], userId: 'owner', tenantId: 'org', linkType: LINK_TYPES.PROFILE })).status, 400, 'profile needs one person');
    const made = await h.links.createGraphLink({ nodeIds: ['person'], userId: 'owner', tenantId: 'org', linkType: LINK_TYPES.PROFILE });
    ok(made.ok, 'public person profile link created (no Permify tuple needed)');
    eq(h.store[LINK].capabilities, { expand: true }, 'stored switches');
    const token = made.shareUrl.split('/graph-view/')[1];
    await h.links.viewGraphLink(token);
    const lastRead = h.calls.bento.at(-1);
    eq(lastRead.slice(0, 5), ['profileGraph', 'person', 'org', PRINCIPAL, CONFIG.profile_max_nodes], 'profile resolved live as the link, capped');
    ok(lastRead[5] && lastRead[5].signal instanceof AbortSignal, 'the live read carries the route deadline signal (D-109, 38.1)');

    // Expand: as the link, capped; refused when off; rate-limited per link.
    let r = await h.links.expandNode(token, 'proj');
    ok(r.ok, 'expand allowed on a profile link');
    eq(h.calls.bento.at(-1).slice(0, 5), ['graphNeighbourhood', 'proj', 'org', PRINCIPAL, CONFIG.expand_max_nodes], 'expand runs as the link, capped');
    ok(h.calls.bento.at(-1)[5].signal instanceof AbortSignal, 'expand carries the route deadline signal (D-109)');
    for (let i = 1; i < CONFIG.expand_per_link_per_minute; i++) await h.links.expandNode(token, 'proj');
    eq((await h.links.expandNode(token, 'proj')).status, 429, 'rate limit per link per minute');
    eq((await h.links.expandNode('bad.token', 'proj')).status, 404, 'unknown token');

    h = harness();
    const g = await h.links.createGraphLink({ nodeIds: ['person'], userId: 'owner', tenantId: 'org', linkType: LINK_TYPES.GRAPH });
    eq((await h.links.expandNode(g.shareUrl.split('/graph-view/')[1], 'proj')).status, 403, 'expand off for a graph link by default');
    await h.links.viewGraphLink(g.shareUrl.split('/graph-view/')[1]);
    eq(h.calls.bento.at(-1)[0], 'nodesByIds', 'graph link still shows its layout nodes');

    // Members: as the link, capped.
    eq(await h.links.groupMembers(h.store[LINK], 'cat'), [{ name: 'X' }], 'members returned');
    eq(h.calls.bento.at(-1), ['groupMembers', 'cat', 'org', PRINCIPAL, CONFIG.members_max], 'members as the link, capped');

    // The details route puts members on the item, whether Bento answers with a list or an object (found live 2026-12-01).
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'utils', 'link_node_details.js'), 'utf8');   // moved out of index.js (D-109)
    ok(/const target = Array\.isArray\(details\) \? details\[0\] : details;/.test(src) && /target\.members = members/.test(src),
       'members attached to the details item, not to the list');
    eq(JSON.parse(JSON.stringify(Object.assign([{ a: 1 }], { members: [1] }))), [{ a: 1 }], 'why: a property on an array is lost in JSON');

    console.log(`verify_link_explorer: ${passed} checks passed`);
})().catch(e => { console.error('verify_link_explorer FAILED:', e.message); process.exit(1); });
