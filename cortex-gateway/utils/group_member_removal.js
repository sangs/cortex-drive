'use strict';
/**
 * Remove one member from a group (retro review A3-M1, AP-31: every grant has its removal next to it).
 * Order follows utils/remove_person.js: the Permify exact delete FIRST (a failure throws, the DB row stays, and a retry
 * works), then the DB row. Idempotent: when the row is already gone the Permify delete is still issued, so a retry after
 * a half-finished removal closes access instead of answering 404 and leaving the tuple.
 * Returns { alreadyRemoved }. Callers invalidate caches afterwards (invalidateUserAccess + perm version).
 */
async function removeGroupMemberAccess({ db, permify, groupId, userSub }) {
    if (permify.configured()) await permify.removeGroupMember(groupId, userSub);   // throws on failure: nothing else changes
    const { rowCount } = await db.query(
        'DELETE FROM group_members WHERE group_id = $1 AND user_sub = $2', [groupId, userSub]);
    return { alreadyRemoved: rowCount === 0 };
}

module.exports = { removeGroupMemberAccess };
