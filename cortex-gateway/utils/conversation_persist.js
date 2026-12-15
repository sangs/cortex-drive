'use strict';
/**
 * Persist one chat turn (moved from index.js, retro review A5-M1).
 * Messages are inserted ONLY into a conversation owned by the caller (same user_sub and org_id, status active), in the
 * same statement that checks it, so a client-supplied conversationId that belongs to someone else (or is deleted) can
 * never gain foreign messages. A skipped turn is logged, never thrown (best-effort: the chat answer still reaches the user).
 */
const OWNED_CONVERSATION = `EXISTS (SELECT 1 FROM conversations c
                 WHERE c.conversation_id = $1 AND c.user_sub = $2 AND c.org_id = $3 AND c.status = 'active')`;

function createConversationPersister({ db, log = console }) {
    /** @returns {Promise<boolean>} true when the turn was stored */
    async function persistConversationTurn({ tenantId, userId, conversationId, userContent, assistantContent, domainSignal, graphSnapshot }) {
        if (!conversationId || !userId || !tenantId) return false;
        await db.query(
            `INSERT INTO conversations (conversation_id, org_id, user_sub, title)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (conversation_id) DO NOTHING`,
            [conversationId, tenantId, userId, (userContent || '').slice(0, 60)]
        );
        const inserted = await db.query(
            `INSERT INTO conversation_messages (conversation_id, role, content)
             SELECT $1, v.role, v.content
               FROM (VALUES ('user', $4::text), ('assistant', $5::text)) AS v(role, content)
              WHERE ${OWNED_CONVERSATION}`,
            [conversationId, userId, tenantId, userContent || '', assistantContent || '']
        );
        if (!inserted.rowCount) {
            log.warn(`[CONVERSATION] turn skipped: conversation ${conversationId} is not an active conversation of this user/org`);
            return false;
        }
        await db.query(
            `UPDATE conversations
             SET updated_at = now(), domain_signal = $4, latest_graph_snapshot = $5
             WHERE conversation_id = $1 AND user_sub = $2 AND org_id = $3 AND status = 'active'`,
            [conversationId, userId, tenantId, domainSignal || null, graphSnapshot ? JSON.stringify(graphSnapshot) : null]
        );
        return true;
    }
    return { persistConversationTurn };
}

module.exports = { createConversationPersister, OWNED_CONVERSATION };
