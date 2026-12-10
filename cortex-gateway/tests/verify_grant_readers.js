'use strict';
/**
 * D-42 build step 1 (review B5/R2): every query that loads share_grants rows which feed accessNodeIds() must also
 * load authz_model and access_node_ids; accessNodeIds() refuses a record without them. Source guard + unit checks.
 *   node tests/verify_grant_readers.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { accessNodeIds } = require('../utils/share_access');
let passed = 0; const ok = (c, m) => { assert.ok(c, m); passed++; };
const root = path.join(__dirname, '..');
const files = ['index.js', 'utils/share_expiry.js', 'utils/remove_person.js', 'scripts/audit_share_tuples.js',
               'utils/offboarding.js', 'utils/transfers.js', 'utils/received_shares.js', 'utils/share_authz.js'];
// A query that selects child_node_ids from share_grants feeds the access set → must select authz_model too.
for (const f of files) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    let i = -1;
    while ((i = src.indexOf('share_grants', i + 1)) !== -1) {
        const sel = src.lastIndexOf('SELECT', i);
        if (sel === -1 || i - sel > 600) continue;            // not a SELECT reading share_grants
        const columns = src.slice(sel, i);                     // the statement's selected columns (up to FROM/JOIN share_grants)
        if (/\bUPDATE\b|\bINSERT\b/.test(columns)) continue;
        if (/child_node_ids/.test(columns)) {
            ok(/authz_model/.test(columns) && /access_node_ids/.test(columns),
               `${f}: a share_grants reader of child_node_ids also loads authz_model + access_node_ids:\n${columns.slice(0, 200)}`);
        }
    }
}
// Grant objects built in code declare their model.
const idx = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
for (const m of idx.match(/\{ grant_type: '[a-z_]+'[^}]*\}/g) || []) ok(/authz_model/.test(m), `inline grant declares authz_model: ${m}`);
// accessNodeIds dispatch
assert.throws(() => accessNodeIds({ grant_type: 'node', root_node_id: 'r' }), /missing authz_model/); passed++;
ok(JSON.stringify(accessNodeIds({ grant_type: 'node', root_node_id: 'r', authz_model: 'legacy' })) === '["r"]', 'legacy node grant: the root');
ok(JSON.stringify(accessNodeIds({ grant_type: 'graph_island', child_node_ids: ['a', 'b'], authz_model: 'legacy' })) === '["a","b"]', 'legacy island: each node');
ok(JSON.stringify(accessNodeIds({ grant_type: 'graph_island', child_node_ids: ['a', 'b', 'c'], authz_model: 'grant_object', access_node_ids: ['a'] })) === '["a"]', 'grant_object: the stored roots');
assert.throws(() => accessNodeIds({ grant_type: 'graph_island', authz_model: 'grant_object', access_node_ids: null }), /without access_node_ids/); passed++;
console.log(`verify_grant_readers: ${passed} checks passed`);
