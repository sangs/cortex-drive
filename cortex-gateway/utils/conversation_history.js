'use strict';
/**
 * "Does this turn continue a conversation?" — one rule, two readers (D-36, owner 2026-12-04):
 *   - utils/query_cache.js isCacheEligible (option B: only standalone questions use the answer cache)
 *   - utils/grounding_guard.js mustGround (AP-25: a new question must call a data tool)
 *
 * A conversation has history only when an earlier USER turn exists. Assistant-only messages (the UI's welcome greeting
 * after "New Analysis", dashboard/page.tsx startNewAnalysis) are not a conversation: the user's first question is the
 * starting point. Decided server-side so it holds for every client.
 */
const USER_ROLE = 'user';

/** True when `history` holds at least one earlier user message with text. */
function hasConversationHistory(history) {
    return Array.isArray(history) && history.some(m =>
        m && m.role === USER_ROLE && typeof m.content === 'string' && m.content.trim() !== '');
}

module.exports = { hasConversationHistory, USER_ROLE };
