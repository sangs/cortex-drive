'use strict';
/**
 * The ONE loader of config/received_shares.json, validated at load (fail loudly): every limit is a positive integer.
 * Shared by utils/bento_limits.js (the reader cap) and utils/received_shares.js (view cap, slices, roots, cache TTL).
 */
const LIMITS = require('../config/received_shares.json');
const REQUIRED = ['nodes_by_ids_max_ids', 'view_max_nodes', 'view_max_slices', 'max_roots', 'summary_cache_ttl_seconds'];
for (const key of REQUIRED) {
    if (!Number.isInteger(LIMITS[key]) || LIMITS[key] < 1) {
        throw new Error(`config/received_shares.json: ${key} must be a positive integer (got ${LIMITS[key]})`);
    }
}
module.exports = LIMITS;
