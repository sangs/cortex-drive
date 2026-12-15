'use strict';
/**
 * A3-M1: group member removal order and idempotency (utils/group_member_removal.js).
 *   node tests/verify_group_member_removal.js
 */
const assert = require('assert');
const { removeGroupMemberAccess } = require('../utils/group_member_removal');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };

function harness({ rows = new Set(['g1:alice']), permifyFails = false, configured = true } = {}) {
    const order = [];
    const db = { async query(sql, p) { order.push('db'); const k = `${p[0]}:${p[1]}`; const had = rows.delete(k); return { rowCount: had ? 1 : 0 }; } };
    const permify = { configured: () => configured,
                      async removeGroupMember(g, u) { order.push('permify'); if (permifyFails) throw new Error('permify down'); } };
    return { rows, order, db, permify };
}

(async () => {
    {   const h = harness();
        const r = await removeGroupMemberAccess({ db: h.db, permify: h.permify, groupId: 'g1', userSub: 'alice' });
        eq([h.order, r.alreadyRemoved, h.rows.size], [['permify', 'db'], false, 0], 'Permify delete first, then the DB row');
    }
    {   const h = harness({ permifyFails: true });
        await assert.rejects(removeGroupMemberAccess({ db: h.db, permify: h.permify, groupId: 'g1', userSub: 'alice' }), /permify down/); passed++;
        eq([h.order, h.rows.has('g1:alice')], [['permify'], true], 'Permify failure throws and the DB row is kept');
        h.permify.removeGroupMember = async () => { h.order.push('permify-retry'); };
        const r = await removeGroupMemberAccess({ db: h.db, permify: h.permify, groupId: 'g1', userSub: 'alice' });
        eq([r.alreadyRemoved, h.rows.size], [false, 0], 'retry after the failure succeeds (no 404 trap)');
    }
    {   const h = harness({ rows: new Set() });
        const r = await removeGroupMemberAccess({ db: h.db, permify: h.permify, groupId: 'g1', userSub: 'alice' });
        eq([h.order, r.alreadyRemoved], [['permify', 'db'], true], 'row already gone: Permify delete still issued, answer is idempotent');
    }
    {   const h = harness({ configured: false });
        await removeGroupMemberAccess({ db: h.db, permify: h.permify, groupId: 'g1', userSub: 'alice' });
        eq(h.order, ['db'], 'Permify not configured (local): only the row is removed');
    }
    console.log(`verify_group_member_removal: ${passed} checks passed`);
})().catch(e => { console.error('verify_group_member_removal FAILED:', e.message); process.exit(1); });
