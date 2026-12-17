'use strict';
/**
 * The ONE graph reachability check (D-109, guest-grouped design 38.2, 38.7): MCP `/health` already runs a bounded
 * `connection_check` against Neo4j (src/mcp_server/neo4j_connection.py, NEO4J_HEALTH_CHECK_TIMEOUT_S), so nothing new is
 * written. Extracted from the `/api/system-status` route so the route and the pause confirmation share it, and made
 * signal-taking: the confirmation has its own deadline (confirm_deadline_seconds), and an abort ends the call AND the
 * cold-start retry (utils/upstream_fetch.js), so it can never outlive that deadline.
 *
 * Returns { mcp: 'up'|'down', neo4j: 'up'|'down'|'unknown' }, exactly what the route has always answered:
 *   MCP answered, Neo4j up            -> { mcp: 'up',   neo4j: 'up' }
 *   MCP answered, Neo4j not reachable -> { mcp: 'up',   neo4j: 'down' }
 *   MCP error, timeout or abort       -> { mcp: 'down', neo4j: 'unknown' }   (a cold MCP is NOT "Neo4j down")
 */
const { getCloudRunToken } = require('./cloud_run_token');
const { fetchWithColdStartRetry } = require('./upstream_fetch');

function createGraphHealth({ mcpUrl, getToken = getCloudRunToken, fetchImpl = fetchWithColdStartRetry, log = console }) {
    return async function checkGraphHealth({ signal } = {}) {
        try {
            const base = typeof mcpUrl === 'function' ? mcpUrl() : mcpUrl;
            const oidcToken = await getToken(base);
            // Wait for a cold start and retry once (S2-33): a sleeping cortex-mcp isn't "down".
            const mcpRes = await fetchImpl(`${base}/health`, {
                headers: oidcToken ? { Authorization: oidcToken } : {},
                ...(signal ? { signal } : {}),
            }, { label: 'SYSTEM-STATUS' });
            if (!mcpRes.ok) return { mcp: 'down', neo4j: 'unknown' };
            const mcpHealth = await mcpRes.json();
            return { mcp: 'up', neo4j: mcpHealth.neo4j === 'up' ? 'up' : 'down' };
        } catch (e) {
            log.error(`[SYSTEM-STATUS] MCP health check failed: ${e.message}`);
            return { mcp: 'down', neo4j: 'unknown' };
        }
    };
}

/** The pause confirmation's reading of a health result: 'down' | 'up' | 'unknown' (unknown never sets a marker or sends mail). */
function graphVerdict(health) {
    if (health && health.mcp === 'up' && health.neo4j === 'down') return 'down';
    if (health && health.mcp === 'up' && health.neo4j === 'up') return 'up';
    return 'unknown';
}

module.exports = { createGraphHealth, graphVerdict };
