'use strict';
/**
 * A5-M1: a turn is only stored in a conversation owned by the caller (utils/conversation_persist.js).
 * The fake db enforces the same predicate the SQL carries (user_sub, org_id, status active), and the SQL text is
 * checked to carry it, so a regression in either shows up.
 *   node tests/verify_conversation_persist.js
 */
const assert = require('assert');
const { createConversationPersister, OWNED_CONVERSATION } = require('../utils/conversation_persist');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };

function harness() {
    const st = { conversations: {}, messages: [], sql: [] };
    const db = { async query(sql, p) {
        const t = sql.replace(/\s+/g, ' ').trim();
        st.sql.push(t);
        if (t.startsWith('INSERT INTO conversations')) {
            if (!st.conversations[p[0]]) st.conversations[p[0]] = { id: p[0], org_id: p[1], user_sub: p[2], status: 'active', updated: false };
            return { rowCount: 1 };
        }
        if (t.startsWith('INSERT INTO conversation_messages')) {
            const c = st.conversations[p[0]];
            if (!c || c.user_sub !== p[1] || c.org_id !== p[2] || c.status !== 'active') return { rowCount: 0 };   // the EXISTS predicate
            st.messages.push({ conversation_id: p[0], role: 'user', content: p[3] }, { conversation_id: p[0], role: 'assistant', content: p[4] });
            return { rowCount: 2 };
        }
        if (t.startsWith('UPDATE conversations')) {
            const c = st.conversations[p[0]];
            if (c && c.user_sub === p[1] && c.org_id === p[2] && c.status === 'active') { c.updated = true; return { rowCount: 1 }; }
            return { rowCount: 0 };
        }
        throw new Error('unexpected SQL: ' + t.slice(0, 50));
    } };
    const warnings = [];
    return { st, warnings, persist: createConversationPersister({ db, log: { warn: m => warnings.push(m) } }).persistConversationTurn };
}

(async () => {
    const { st, warnings, persist } = harness();
    const turn = (userId, tenantId, text) => ({ userId, tenantId, conversationId: 'c-alice', userContent: text, assistantContent: 'a:' + text });

    eq(await persist(turn('alice', 'org1', 'hello')), true, 'owner: stored');
    eq(st.messages.length, 2, 'owner: user + assistant message inserted');

    eq(await persist(turn('mallory', 'org1', 'injected')), false, 'another user with the known conversation id: skipped');
    eq(await persist(turn('alice', 'org2', 'wrong org')), false, 'same user, other organization: skipped');
    eq(st.messages.length, 2, 'no foreign messages were added to alice conversation');
    eq(warnings.length, 2, 'each skipped turn is logged');
    eq(st.conversations['c-alice'].user_sub, 'alice', 'conversation ownership unchanged (ON CONFLICT DO NOTHING)');

    st.conversations['c-alice'].status = 'deleted';
    eq(await persist(turn('alice', 'org1', 'after delete')), false, 'soft-deleted conversation: skipped');
    eq(st.messages.length, 2, 'nothing written to a deleted conversation');

    eq(await persist({ userId: 'alice', tenantId: 'org1', conversationId: '' }), false, 'no conversation id: nothing to do');
    eq(/c\.user_sub = \$2 AND c\.org_id = \$3 AND c\.status = 'active'/.test(OWNED_CONVERSATION.replace(/\s+/g, ' ')), true, 'SQL carries the ownership predicate');
    eq(st.sql.filter(s => s.startsWith('INSERT INTO conversation_messages')).every(s => s.includes('c.user_sub = $2')), true, 'message insert is itself owner-checked');
    console.log(`verify_conversation_persist: ${passed} checks passed`);
})().catch(e => { console.error('verify_conversation_persist FAILED:', e.message); process.exit(1); });
