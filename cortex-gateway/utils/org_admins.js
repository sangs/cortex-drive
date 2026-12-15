'use strict';
/**
 * Admins of one Clerk organization (A3-M2): the fallback receiver of a departed member's content when the organization
 * has no configured steward (utils/offboarding.js). Roles come from utils/identity.js CLERK_ADMIN_ROLES, the same set
 * that decides who is an organization admin everywhere else. Oldest membership first, so the choice is deterministic.
 * A Clerk failure throws (offboarding then fails and Clerk/the sweep retries); it never silently returns "no admin".
 */
const { CLERK_ADMIN_ROLES } = require('./identity');

const PAGE_SIZE = 100;

/** @param clerk a Clerk backend client  @returns async (orgId) → [userId, …] */
function createOrgAdmins(clerk) {
    return async function orgAdmins(orgId) {
        const admins = [];
        for (let offset = 0; ; offset += PAGE_SIZE) {
            const page = await clerk.organizations.getOrganizationMembershipList({ organizationId: orgId, limit: PAGE_SIZE, offset });
            const rows = page.data || [];
            for (const m of rows) {
                const userId = m.publicUserData && m.publicUserData.userId;
                if (userId && CLERK_ADMIN_ROLES.has(m.role)) admins.push({ userId, createdAt: Number(m.createdAt) || 0 });
            }
            if (rows.length < PAGE_SIZE) break;
        }
        return admins.sort((a, b) => a.createdAt - b.createdAt).map(a => a.userId);
    };
}

module.exports = { createOrgAdmins };
