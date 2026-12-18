'use strict';
/**
 * "This is me" (design direction-aware-bridges-and-path-questions-design-2026-12-15 §3.2b; owner decisions D-67a, D-68).
 * One Person node per user per organization, stored in the app database (table user_person_link, migration 021), set by the
 * user in Settings -> Profile. "my / I / me" in a bridge question means this node (utils/asker_person.js). Never written to
 * the graph. Identity comes only from gateway-assigned headers (AP-23); guest links are refused by the routes.
 *
 * Who may be linked (D-68, one function, isEligiblePerson): a member (anyone but the platform owner) only a Person node they
 * own (catalog owner_id = the user AND the Permify `owner` relation on the node); the platform owner (AP-27 isOwner) also a
 * PUBLIC Person (the founder profile). SYSTEM nodes and other users' nodes are never eligible; a share does not make a
 * node eligible. Search lists only eligible nodes and PUT calls isEligiblePerson again: the list is a convenience, never
 * the control. An unknown, invisible or ineligible node gets the same 403 text (no existence leak).
 *
 * Built from injected dependencies for unit tests (tests/verify_user_person_link.js):
 *   db { query }, redis (invalidateUserAccess), ownsNodes(userId, nodeIds) → Set of node ids on which the user has the
 *   Permify owner relation (fail closed: reject or empty = not owned), log.
 */
const CFG = require('../config/user_person_link.json');
const { invalidateUserAccess } = require('./access_invalidation');
for (const key of ['same_name_clarify_max_options', 'clarify_picks_max']) {
    if (!Number.isInteger(CFG[key]) || CFG[key] < 1) throw new Error(`[user_person_link.json] ${key} must be a positive integer`);   // boot check: fail loudly
}
const SAME_NAME_CLARIFY_MAX = CFG.same_name_clarify_max_options;
const CLARIFY_PICKS_MAX = CFG.clarify_picks_max;

const PERSON_DOMAIN = 'person';
const TIER_PUBLIC = 'PUBLIC';
const TIER_SYSTEM = 'SYSTEM';

/** The only eligibility rule (D-68). entry = a routing-lookups person entry, viewer = { userId, isOwner }. */
function isEligiblePerson(entry, viewer, ownedNodeIds) {
    if (!entry || !viewer || !viewer.userId || !entry.node_id) return false;
    if (entry.tier === TIER_SYSTEM) return false;
    if (entry.tier === TIER_PUBLIC) return viewer.isOwner === true;   // only the platform owner links a PUBLIC person
    if (!entry.owner_id || entry.owner_id !== viewer.userId) return false;   // never another user's node, shared or not
    if (viewer.isOwner === true) return true;   // the owner's own nodes: most have no Permify owner tuple (S2-41)
    return Boolean(ownedNodeIds && ownedNodeIds.has(entry.node_id));
}

/** name + a disambiguator so two people with the same name are told apart: tier, and the last characters of the node id. */
function disambiguated(p) {
    const tier = CFG.tier_labels[p.tier === TIER_PUBLIC || p.tier === TIER_SYSTEM ? p.tier : 'org'];
    return { node_id: p.node_id, name: p.name, tier, short_id: String(p.node_id).slice(-CFG.disambiguator_node_id_chars) };
}

class LinkError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

function createUserPersonLink({ db, redis, ownsNodes, log = console }) {
    const audit = (action, userSub, nodeId, actor) =>
        log.log(`[${CFG.log_tag}] ${action} user_sub=${userSub} node_id=${nodeId || '-'} actor=${actor || userSub}`);

    /** Node ids among `entries` on which this user has the Permify owner relation. Failure = none owned (closed). */
    async function owned(viewer, entries) {
        if (viewer.isOwner === true) return new Set();   // the owner needs no Permify lookup (see isEligiblePerson)
        const ids = entries.filter(e => e.owner_id === viewer.userId).map(e => e.node_id).slice(0, CFG.ownership_check_max_nodes);
        if (!ids.length || !ownsNodes) return new Set();
        try { return new Set(await ownsNodes(viewer.userId, ids)); } catch (e) {
            // A failed lookup is not "not owned": it is reported (routes answer 503, the resolver says "unavailable" and the
            // answer is not cached), never read as a missing link.
            log.error(`[${CFG.log_tag}] ownership lookup failed: ${e.message}`);
            throw e;
        }
    }

    const row = async (userSub, orgId) =>
        (await db.query('SELECT person_node_id, set_at FROM user_person_link WHERE user_sub = $1 AND org_id = $2', [userSub, orgId])).rows[0] || null;

    /** The visible Person entries the asker may link, optionally by name; at most search_max_results. Ineligible nodes never appear. */
    async function search({ q, lookups, viewer }) {
        const needle = String(q || '').trim().toLowerCase();
        if (needle.length < CFG.search_min_query_chars) return [];
        const people = (lookups.people || []).filter(p => p.name.toLowerCase().includes(needle));
        const ownedIds = await owned(viewer, people);
        return people.filter(p => isEligiblePerson(p, viewer, ownedIds)).sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, CFG.search_max_results).map(p => disambiguated(p));
    }

    /** The user's link as the page shows it: { linked: true, person } | { linked: false, stale?: true }. */
    async function get({ userSub, orgId, lookups, viewer }) {
        const r = await row(userSub, orgId);
        if (!r) return { linked: false };
        const entry = (lookups.people || []).find(p => p.node_id === r.person_node_id);
        const ownedIds = entry ? await owned(viewer, [entry]) : new Set();
        if (!entry || !isEligiblePerson(entry, viewer, ownedIds)) return { linked: false, stale: true };   // no longer visible or eligible
        return { linked: true, person: disambiguated(entry), set_at: r.set_at };
    }

    /** Save the link. Throws LinkError(403, same text) for an unknown, invisible or ineligible node. */
    async function set({ userSub, orgId, nodeId, lookups, viewer }) {
        if (typeof nodeId !== 'string' || !nodeId) throw new LinkError(400, CFG.bad_request_text);
        const entry = (lookups.people || []).find(p => p.node_id === nodeId);
        const ownedIds = entry ? await owned(viewer, [entry]) : new Set();
        if (!entry || !isEligiblePerson(entry, viewer, ownedIds)) throw new LinkError(403, CFG.forbidden_text);
        await db.query(
            `INSERT INTO user_person_link (user_sub, org_id, person_node_id, set_at) VALUES ($1, $2, $3, now())
             ON CONFLICT (user_sub, org_id) DO UPDATE SET person_node_id = EXCLUDED.person_node_id, set_at = now()`,
            [userSub, orgId, nodeId]);
        audit('set', userSub, nodeId);
        // "my" answers change with the link: bump this user's cache generation (AP-22) so no stale answer is served.
        await invalidateUserAccess(redis, [userSub]);
        return { linked: true, person: disambiguated(entry) };
    }

    async function clear({ userSub, orgId }) {
        const r = await row(userSub, orgId);
        await db.query('DELETE FROM user_person_link WHERE user_sub = $1 AND org_id = $2', [userSub, orgId]);
        audit('clear', userSub, r && r.person_node_id);
        await invalidateUserAccess(redis, [userSub]);
        return { linked: false };
    }

    /** What the resolver needs: the linked Person, re-checked against the asker's visible catalog and eligibility now. */
    async function askerPerson({ userSub, orgId, lookups, viewer }) {
        const g = await get({ userSub, orgId, lookups, viewer });
        return g.linked ? { status: 'linked', node_id: g.person.node_id, name: g.person.name } : { status: 'none' };
    }

    return { search, get, set, clear, askerPerson, row };
}

module.exports = { SAME_NAME_CLARIFY_MAX, CLARIFY_PICKS_MAX, createUserPersonLink, isEligiblePerson, disambiguated, LinkError, CFG };
