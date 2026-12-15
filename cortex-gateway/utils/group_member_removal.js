'use strict';
/**
 * Remove one member from a group (retro review A3-M1, AP-31: every grant has its removal next to it).
 * Order follows utils/remove_person.js: the Permify exact delete FIRST (a failure throws, the DB row stays, and a retry
 * works), then the DB row. Idempotent: when the row is already gone but the Permify tuple is still there (a half-
 * finished removal), the tuple is deleted too, so a retry closes access instead of answering 404.
 * Someone who was never a member (no row AND no tuple) is `notMember` and nothing is deleted: the route answers 404.
 * Returns { notMember, alreadyRemoved }. Callers invalidate caches afterwards (invalidateUserAccess + perm version).
 */
async function removeGroupMemberAccess({ db, permify, groupId, userSub }) {
    const { rows } = await db.query('SELECT 1 FROM group_members WHERE group_id = $1 AND user_sub = $2', [groupId, userSub]);
    const hasRow = rows.length > 0;
    const hasTuple = permify.configured() ? await permify.hasGroupMember(groupId, userSub) : false;
    if (!hasRow && !hasTuple) return { notMember: true, alreadyRemoved: false };
    if (permify.configured()) await permify.removeGroupMember(groupId, userSub);   // throws on failure: nothing else changes
    await db.query('DELETE FROM group_members WHERE group_id = $1 AND user_sub = $2', [groupId, userSub]);
    return { notMember: false, alreadyRemoved: !hasRow };
}

module.exports = { removeGroupMemberAccess };
