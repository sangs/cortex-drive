'use strict';
/**
 * D-20 / AP-31 (no network): the grant/revoke pair decides access nodes in one place, and nothing else in the gateway
 * writes or deletes share tuples. The real-Permify behaviour is tests/integration/verify_share_access_live.js.
 * Run: node tests/verify_share_access.js (npm test).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { accessNodeIds, createShareAccess } = require('../utils/share_access');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };
const throws = (fn, m) => { let t = false; try { fn(); } catch { t = true; } ok(t, m); };

// 1. Access nodes
eq(accessNodeIds({ grant_type: 'node', authz_model: 'legacy', root_node_id: 'r', child_node_ids: ['c1', 'c2'] }), ['r'], 'item share: the root only, never its parts');
eq(accessNodeIds({ grant_type: 'node', authz_model: 'legacy', root_node_id: 'r', child_node_ids: [] }), ['r'], 'item share without recorded parts: the root');
eq(accessNodeIds({ grant_type: 'graph_island', authz_model: 'legacy', root_node_id: 'a', child_node_ids: ['a', 'b', 'a'] }), ['a', 'b'], 'island: each chosen node once');
throws(() => accessNodeIds({ root_node_id: 'r' }), 'grant type required');
throws(() => accessNodeIds({ grant_type: 'node', authz_model: 'legacy' }), 'item share without a root refuses');

// 2. Grant and revoke hit the same tuples (fake Permify recording calls)
(async () => {
    const calls = [];
    const permify = {
        shareNodeWithUser: async (n, id) => calls.push(['w', n, `user:${id}`]),
        shareNodeWithGroup: async (n, id) => calls.push(['w', n, `group:${id}`]),
        audienceSubject: (t, id) => ({ type: t, id }),
        revokeNodeAccess: async (n, s, rel) => calls.push(['d', n, `${s.type}:${s.id}`, rel]),
    };
    const sa = createShareAccess({ permify, log: { error() {} } });
    const g = { grant_type: 'node', authz_model: 'legacy', root_node_id: 'r', child_node_ids: ['c1', 'c2'] };
    await sa.grantShareAccess(g, { type: 'user', id: 'u' });
    await sa.revokeShareAccess(g, [{ type: 'user', id: 'u' }]);
    eq(calls, [['w', 'r', 'user:u'], ['d', 'r', 'user:u', 'shared_viewer']], 'revoke deletes exactly what the share wrote');
    calls.length = 0;
    await sa.refreshShareAccess(g, { ...g, child_node_ids: ['c1', 'c2', 'c3'] }, [{ type: 'group', id: 'g' }]);
    eq(calls, [], 'item re-share with new parts writes nothing');

    // 3. Inventory: only utils/share_access.js may call the share-tuple writers/deleters (AP-31)
    const root = path.join(__dirname, '..');
    const files = ['index.js', ...fs.readdirSync(path.join(root, 'utils')).map(f => `utils/${f}`)]
        .filter(f => f.endsWith('.js') && !['utils/share_access.js', 'utils/permify_gateway.js', 'utils/share_links.js'].includes(f));
    for (const f of files) {
        const src = fs.readFileSync(path.join(root, f), 'utf8');
        ok(!/permify\.(shareNodeWithUser|shareNodeWithGroup)\(|permify\.revokeNodeAccess\([^)]*shared_viewer/.test(src),
           `${f}: no share tuple written or deleted outside utils/share_access.js`);
    }
    console.log(`verify_share_access: ${passed} checks passed`);
})().catch(e => { console.error('verify_share_access FAILED:', e.message); process.exit(1); });
