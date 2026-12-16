'use strict';
/**
 * Who "I" is for one asker (design 2026-12-15 §3.2b): a thin reader over utils/user_person_link.js. Looks the user's link
 * up and re-checks it at every question against the asker's visible catalog and eligibility (D-68), because access may have
 * been revoked since it was saved. No link, an invisible or ineligible node, or any failure → { status: 'none' }: the
 * bridge answer is then topical only, with the hint to link a profile. Only asked when the question has a first-person
 * word (the lookup is not free) and never for a guest.
 */
const DIRECTION = require('./bridge_direction_config');
const { maskedByTitles } = require('./bridge_plan');
const NONE = Object.freeze({ status: 'none' });
// A failed lookup is not "no link": the answer says it could not check, and is never cached (AP-22).
const UNAVAILABLE = Object.freeze({ status: 'unavailable' });

async function resolveAskerPerson({ question, userPersonLink, userSub, orgId, lookups, viewer, isGuest = false, log = console }) {
    if (isGuest || !userSub || !orgId || !DIRECTION.hasFirstPerson(maskedByTitles(question, lookups))) return NONE;
    try {
        return await userPersonLink.askerPerson({ userSub, orgId, lookups, viewer });
    } catch (e) {
        log.error(`[PERSON-LINK] resolver failed (answer not cached): ${e.message}`);
        return UNAVAILABLE;
    }
}

module.exports = { resolveAskerPerson, NONE, UNAVAILABLE };
