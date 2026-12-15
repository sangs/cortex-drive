'use strict';
/**
 * A3-M1: group member removal order and idempotency (utils/group_member_removal.js).
 *   node tests/verify_group_member_removal.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { removeGroupMemberAccess } = require('../utils/group_member_removal');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };

function harness({ rows = ['g1:alice'], tuples = ['g1:alice'], permifyFails = false, configured = true } = {}) {
    const order = [];
    const dbRows = new Set(rows), permTuples = new Set(tuples);
    const db = { async query(sql, p) {
        const k = `${p[0]}:${p[1]}`;
        if (sql.startsWith('SELECT')) { order.push('db-read'); return { rows: dbRows.has(k) ? [{}] : [] }; }
        order.push('db-delete'); const had = dbRows.delete(k); return { rowCount: had ? 1 : 0 };
    } };
    const permify = { configured: () => configured,
                      async hasGroupMember(g, u) { return permTuples.has(`${g}:${u}`); },
                      async removeGroupMember(g, u) { order.push('permify'); if (permifyFails) throw new Error('permify down'); permTuples.delete(`${g}:${u}`); } };
    return { dbRows, permTuples, order, db, permify };
}
const run = (h, userSub = 'alice') => removeGroupMemberAccess({ db: h.db, permify: h.permify, groupId: 'g1', userSub });

(async () => {
    {   const h = harness();
        const r = await run(h);
        eq([h.order.filter(x => x !== 'db-read'), r, h.dbRows.size, h.permTuples.size], [['permify', 'db-delete'], { notMember: false, alreadyRemoved: false }, 0, 0], 'Permify delete first, then the DB row');
    }
    {   const h = harness({ permifyFails: true });
        await assert.rejects(run(h), /permify down/); passed++;
        eq([h.dbRows.has('g1:alice'), h.order.includes('db-delete')], [true, false], 'Permify failure throws and the DB row is kept');
        h.permify.removeGroupMember = async (g, u) => { h.permTuples.delete(`${g}:${u}`); };
        const r = await run(h);
        eq([r.notMember, h.dbRows.size, h.permTuples.size], [false, 0, 0], 'retry after the failure succeeds (no 404 trap)');
    }
    {   const h = harness({ rows: [] });   // row gone, tuple left by a half-finished removal
        const r = await run(h);
        eq([r, h.permTuples.size, h.order.includes('permify')], [{ notMember: false, alreadyRemoved: true }, 0, true], 'row already gone: the leftover tuple is still deleted, answer is idempotent');
    }
    {   const h = harness({ rows: [], tuples: [] });
        eq(await run(h), { notMember: true, alreadyRemoved: false }, 'never a member (no row, no tuple): not a member');
        eq(h.order.includes('permify') || h.order.includes('db-delete'), false, '... and nothing is deleted');
    }
    {   const h = harness({ configured: false });
        await run(h);
        eq(h.order.includes('permify'), false, 'Permify not configured (local): only the row is removed');
    }
    const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    eq(/if \(notMember\) return res\.status\(404\)/.test(src), true, 'the route answers 404 for a non-member');
    console.log(`verify_group_member_removal: ${passed} checks passed`);
})().catch(e => { console.error('verify_group_member_removal FAILED:', e.message); process.exit(1); });
