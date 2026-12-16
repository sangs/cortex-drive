'use strict';
/**
 * Who a privacy change on a node affects (retro RA-2 + security review M1). Superset, cheap, no per-grantee graph walk:
 *   - active grants whose root / access_node_ids / child_node_ids contain the node OR any of its ancestors
 *     (Permify `parent` chain: parts inherit an ancestor's share), and
 *   - every active grant the caller issued (covers inheritance shapes the node match cannot see).
 * Over-invalidating a cache is harmless; under-invalidating leaves a revoked-looking reader with access.
 * Throws when Permify or the database cannot be read: the caller must change nothing then.
 */
const { fromAssignment } = require('./share_access');

async function privacyAudience({ db, permify, nodeId, userId }) {
    const scope = [String(nodeId), ...await permify.listNodeAncestors(nodeId)];
    const { rows } = await db.query(
        `SELECT DISTINCT ra.assignee_type, ra.assignee_id
           FROM share_grants g
           JOIN role_assignments ra ON ra.resource_type = 'grant' AND ra.resource_id = g.grant_id AND ra.status = 'active'
          WHERE g.status = 'active'
            AND (g.root_node_id = ANY($1::text[]) OR g.access_node_ids && $1::text[] OR g.child_node_ids && $1::text[]
                 OR g.issued_by = $2)`, [scope, userId || null]);
    return rows.map(fromAssignment);
}

module.exports = { privacyAudience };
