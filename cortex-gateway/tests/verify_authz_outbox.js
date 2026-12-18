'use strict';
/** D-40 step 3: authorization outbox (utils/authz_outbox.js). Fake db/permify. node tests/verify_authz_outbox.js */
const assert = require('assert');
const { createAuthzOutbox, enabled } = require('../utils/authz_outbox');
let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };

function harness({ failOn = null } = {}) {
    const st = { rows: [], seq: 0, calls: [] };
    const db = { async query(sql, p = []) {
        const t = sql.replace(/\s+/g, ' ').trim();
        if (t.startsWith('INSERT INTO authz_outbox')) {
            st.rows.push({ id: ++st.seq, op: p[0], entity_type: p[1], entity_id: p[2], relation: p[3], subject_type: p[4], subject_id: p[5],
                           subject_relation: p[6], reason: p[7], ref: p[8], created_by: p[9], created_at: new Date(), sent_at: null, attempts: 0, last_error: null });
            return { rowCount: 1 };
        }
        if (t.startsWith('SELECT * FROM authz_outbox')) return { rows: st.rows.filter(r => !r.sent_at && !r.abandoned_at).sort((a, b) => a.id - b.id).slice(0, p[0]) };
        if (t.startsWith('SELECT id, op')) return { rows: st.rows.filter(r => !r.sent_at && !r.abandoned_at).sort((a, b) => a.id - b.id) };
        if (t.startsWith('UPDATE authz_outbox SET abandoned_at')) {
            const r = st.rows.find(x => x.id === p[0] && !x.sent_at && !x.abandoned_at);
            if (!r) return { rowCount: 0 }; Object.assign(r, { abandoned_at: new Date(), abandoned_by: p[1], abandoned_reason: p[2] }); return { rowCount: 1 };
        }
        if (t.startsWith('UPDATE authz_outbox SET sent_at')) { const r = st.rows.find(x => x.id === p[0]); r.sent_at = new Date(); r.attempts++; return {}; }
        if (t.startsWith('UPDATE authz_outbox SET attempts')) { const r = st.rows.find(x => x.id === p[0]); r.attempts++; r.last_error = p[1]; return {}; }
        if (t.startsWith('SELECT count(*)')) {
            const un = st.rows.filter(r => !r.sent_at && !r.abandoned_at);
            return { rows: [{ unsent: un.length, oldest_unsent_s: un.length ? 999 : 0, stuck: un.filter(r => r.attempts >= p[0]).length }] };
        }
        throw new Error('unexpected SQL ' + t.slice(0, 50));
    } };
    const permify = {
        async writeTuple(et, eid, rel, s) { if (failOn === `${eid}@${s.id}`) throw new Error('permify down'); st.calls.push(`write ${et}:${eid}#${rel}@${s.type}:${s.id}${s.relation ? '#' + s.relation : ''}`); },
        async deleteTuple(et, eid, rel, s) { st.calls.push(`delete ${et}:${eid}#${rel}@${s.type}:${s.id}`); },
    };
    const quiet = { log() {}, error() {} };
    return { st, outbox: createAuthzOutbox({ db, permify, log: quiet, cfg: { relay_batch: 100, alert_oldest_unsent_seconds: 300, alert_attempts: 2 } }), db };
}
const grant = (node, user) => ({ op: 'write', entity: { type: 'node', id: node }, relation: 'shared_viewer', subject: { type: 'user', id: user }, reason: 'grant', ref: 'g1' });
const revoke = (node, user) => ({ ...grant(node, user), op: 'delete', reason: 'revoke' });

(async () => {
    eq([enabled({}), enabled({ AUTHZ_OUTBOX_ENABLED: 'true' })], [false, true], 'off by default; on only when set');
    {
        const { st, outbox, db } = harness();
        eq(await outbox.enqueue(db, [grant('n1', 'mia'), { ...grant('n2', 'g1'), subject: { type: 'group', id: 'g1', relation: 'member' } }]), 2, 'enqueue writes rows');
        eq(st.calls, [], 'nothing reaches Permify until the relay runs');
        eq(await outbox.relay(), { sent: 2, failed: 0 }, 'relay applies both');
        eq(st.calls, ['write node:n1#shared_viewer@user:mia', 'write node:n2#shared_viewer@group:g1#member'], 'in id order, subject relation kept');
        eq(await outbox.relay(), { sent: 0, failed: 0 }, 'sent rows are not applied twice');
    }
    {
        const { st, outbox, db } = harness({ failOn: 'n2@bob' });
        await outbox.enqueue(db, [grant('n1', 'mia'), grant('n2', 'bob'), revoke('n2', 'bob')]);
        const r = await outbox.relay();
        eq([r.sent, r.failed, r.stoppedAt], [1, 1, 2], 'stops at the first failure');
        eq(st.calls, ['write node:n1#shared_viewer@user:mia'], 'the later revoke does not overtake the failed grant');
        eq([st.rows[1].sent_at, st.rows[1].attempts, st.rows[1].last_error], [null, 1, 'permify down'], 'failed row stays unsent with its error');
        await outbox.relay();
        const s = await outbox.stats();
        eq([s.unsent, s.stuck, s.alert], [2, 1, true], 'stats: unsent rows, stuck after the attempt limit, alert');
    }
    {   // dead-letter: a row that can never succeed stops blocking the queue only when an operator sets it aside
        const { st, outbox, db } = harness({ failOn: 'gone@mia' });
        await outbox.enqueue(db, [grant('gone', 'mia'), grant('n9', 'zoe')]);
        eq((await outbox.relay()).sent, 0, 'poison row first: nothing behind it is applied');
        eq((await outbox.pending()).map(r => r.id), [1, 2], 'pending lists both, oldest first');
        await assert.rejects(outbox.abandon(1, { by: 'owner', reason: 'short' }), /reason/); passed++;
        eq(await outbox.abandon(1, { by: 'owner', reason: 'node deleted from the graph; tuple can never be written' }), true, 'abandon with who and why');
        eq([st.rows[0].abandoned_by, st.rows[0].sent_at], ['owner', null], 'kept, not deleted; not marked sent');
        eq(await outbox.relay(), { sent: 1, failed: 0 }, 'the queue continues after the dead-letter');
        eq(await outbox.abandon(1, { by: 'owner', reason: 'second attempt to abandon the same row' }), false, 'abandoning twice changes nothing');
    }
    {
        const { outbox, db } = harness();
        await assert.rejects(outbox.enqueue(db, [{ op: 'write', entity: { type: 'node', id: 'n1' }, relation: 'shared_viewer', subject: { type: 'user' }, reason: 'grant' }]), /incomplete/);
        await assert.rejects(outbox.enqueue(db, [{ ...grant('n1', 'mia'), op: 'upsert' }]), /incomplete/);
        passed += 2;
    }
    console.log(`verify_authz_outbox: ${passed} checks passed`);
})().catch(e => { console.error('verify_authz_outbox FAILED:', e.message); process.exit(1); });
