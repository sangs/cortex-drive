'use strict';
/**
 * A2-M1: pending-invite activation rules (utils/invite_activation.js).
 *   node tests/verify_invite_activation.js
 */
const assert = require('assert');
const { invitationState, markInvitationExpired } = require('../utils/invite_activation');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const NOW = new Date('2026-12-15T12:00:00Z');
const PAST = '2026-12-01T00:00:00Z';
const FUTURE = '2027-01-01T00:00:00Z';
const share = (o = {}) => ({ invitation_type: 'share', expires_at: null, grant_status: 'active', grant_expires_at: null, ...o });

eq(invitationState(share(), NOW), 'valid', 'active grant, no expiry: valid');
eq(invitationState(share({ expires_at: FUTURE, grant_expires_at: FUTURE }), NOW), 'valid', 'future expiry: valid');
eq(invitationState(share({ expires_at: PAST }), NOW) !== 'valid', true, 'invitation past expiry: not activated');
eq(invitationState(share({ grant_status: 'revoked' }), NOW) !== 'valid', true, 'revoked grant: not activated');
eq(invitationState(share({ grant_status: 'expired' }), NOW) !== 'valid', true, 'expired grant: not activated');
eq(invitationState(share({ grant_status: null }), NOW) !== 'valid', true, 'grant row gone (LEFT JOIN null): not activated');
eq(invitationState(share({ grant_expires_at: PAST }), NOW) !== 'valid', true, 'grant past its expiry (sweep not yet run): not activated');
eq(invitationState({ invitation_type: 'group', expires_at: null }, NOW), 'valid', 'group invitation without expiry: valid');
eq(invitationState({ invitation_type: 'group', expires_at: PAST }, NOW) !== 'valid', true, 'group invitation past expiry: not activated');

(async () => {
    const calls = [];
    await markInvitationExpired({ query: async (sql, p) => { calls.push([sql.replace(/\s+/g, ' '), p]); return { rowCount: 1 }; } }, 'inv-1');
    eq([calls.length, calls[0][1], /status = 'expired'.*status = 'pending'/.test(calls[0][0])], [1, ['inv-1'], true], 'marks only a still-pending invitation expired');
    console.log(`verify_invite_activation: ${passed} checks passed`);
})().catch(e => { console.error('verify_invite_activation FAILED:', e.message); process.exit(1); });
