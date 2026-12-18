'use strict';
/**
 * Remove one member from a group (retro review A3-M1, AP-31: every grant has its removal next to it).
 * Order follows utils/remove_person.js: the Permify exact delete FIRST (a failure throws, the DB row stays, and a retry
 * works), then the DB row. The exact delete (AP-28, exactTupleFilter) is ALWAYS sent, whether or not a DB row exists:
 * deleting a tuple that is not there is harmless, and a decision based on a read could leave a half-removed tuple
 * (a paged read can miss it). So the call is idempotent: removing someone who is not (or no longer) a member answers
 * ok with alreadyRemoved=true instead of a 404 that would hide a leftover tuple.
 * Returns { alreadyRemoved } (no DB row was found). Callers invalidate caches afterwards.
 */
async function removeGroupMemberAccess({ db, permify, groupId, userSub }) {
    if (permify.configured()) await permify.removeGroupMember(groupId, userSub);   // throws on failure: nothing else changes
    const { rowCount } = await db.query('DELETE FROM group_members WHERE group_id = $1 AND user_sub = $2', [groupId, userSub]);
    return { alreadyRemoved: rowCount === 0 };
}

module.exports = { removeGroupMemberAccess };
