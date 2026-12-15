'use strict';
/**
 * Pending-invite activation rules (retro review A2-M1, AP-31: time and revoke end a grant).
 * A pending invitation may be turned into access only while it is still valid: its own expiry has not passed and, for a
 * share invitation, the grant behind it is still active and not expired. Otherwise it is marked 'expired' and no access
 * is written. One list, two readers: activatePendingGrants (index.js) decides with invitationState();
 * share_expiry.js sweeps with sweepPendingInvitations() so both use the same definition.
 */

/** Returns 'valid' or a short reason the invitation can no longer be activated. */
function invitationState(inv, now = new Date()) {
    if (inv.expires_at && new Date(inv.expires_at) <= now) return 'invitation expired';
    if (inv.invitation_type === 'share') {
        if (inv.grant_status !== 'active') return 'grant not active';
        if (inv.grant_expires_at && new Date(inv.grant_expires_at) <= now) return 'grant expired';
    }
    return 'valid';
}

/** Mark one pending invitation expired (idempotent). */
async function markInvitationExpired(db, invitationId) {
    await db.query(`UPDATE invitations SET status = 'expired' WHERE invitation_id = $1 AND status = 'pending'`, [invitationId]);
}

const PENDING_EXPIRED_WHERE = `status = 'pending' AND (
        (expires_at IS NOT NULL AND expires_at <= $1)
        OR (invitation_type = 'share' AND NOT EXISTS (
              SELECT 1 FROM share_grants g WHERE g.grant_id::text = invitations.resource_id
                 AND g.status = 'active' AND (g.expires_at IS NULL OR g.expires_at > $1))))`;

/** Count (dry run) or expire (apply) every pending invitation past expiry or whose grant is gone/inactive. */
async function sweepPendingInvitations(db, now, apply) {
    if (!apply) {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM invitations WHERE ${PENDING_EXPIRED_WHERE}`, [now]);
        return rows[0] ? rows[0].n : 0;
    }
    const r = await db.query(`UPDATE invitations SET status = 'expired' WHERE ${PENDING_EXPIRED_WHERE}`, [now]);
    return r.rowCount || 0;
}

module.exports = { invitationState, markInvitationExpired, sweepPendingInvitations };
