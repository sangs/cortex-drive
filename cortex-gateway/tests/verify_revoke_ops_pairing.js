'use strict';
/** D-40 step 3 / AP-31: revokeOps() queues exactly the deletes revokeShareAccess() performs. node tests/verify_revoke_ops_pairing.js */
const assert = require('assert');
const { createShareAccess } = require('../utils/share_access');
const permify = {
    audienceSubject: (t, id) => (t === 'group' ? { type: 'group', id, relation: 'member' } : { type: 'user', id }),
    deletes: [], async revokeNodeAccess(node, subject, rel) { this.deletes.push(`${node}#${rel}@${subject.type}:${subject.id}${subject.relation ? '#' + subject.relation : ''}`); },
};
const sa = createShareAccess({ permify, log: { error() {} } });
const audience = [{ type: 'user', id: 'mia' }, { type: 'group', id: 'g1' }];
let checks = 0;
(async () => {
    for (const grant of [{ grant_type: 'node', authz_model: 'legacy', root_node_id: 'root', child_node_ids: ['p1', 'p2'] },
                         { grant_type: 'graph_island', authz_model: 'legacy', root_node_id: 'i1', child_node_ids: ['i1', 'i2'] }]) {
        permify.deletes = [];
        await sa.revokeShareAccess(grant, audience);
        const queued = sa.revokeOps(grant, audience, { ref: 'g' }).map(o =>
            `${o.entity.id}#${o.relation}@${o.subject.type}:${o.subject.id}${o.subject.relation ? '#' + o.subject.relation : ''}`);
        assert.deepStrictEqual(queued.sort(), permify.deletes.sort(), `${grant.grant_type}: same deletes`); checks++;
        assert.ok(sa.revokeOps(grant, audience).every(o => o.op === 'delete' && o.entity.type === 'node' && o.reason === 'revoke')); checks++;
    }
    console.log(`verify_revoke_ops_pairing: ${checks} checks passed`);
})().catch(e => { console.error('verify_revoke_ops_pairing FAILED:', e.message); process.exit(1); });
