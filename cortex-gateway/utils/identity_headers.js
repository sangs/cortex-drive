'use strict';
/**
 * Identity/authorization headers that only the gateway's own middleware may set (AP-23). Downstream code
 * (route handlers, callMcpTool, the /api MCP proxy) trusts these as verified identity, so any value a client
 * sends must be discarded before authentication runs. Found 2026-09-29: none were stripped — a client could
 * send x-schema-readable: true to pass admin gates, or x-user-id: guest-auth (+ any x-tenant-id) to skip
 * authentication entirely on every authMiddleware route. The frontend's own x-tenant-id is safe to drop:
 * every auth path sets it. Any new trusted header must be added here.
 */
const GATEWAY_ASSIGNED_HEADERS = Object.freeze(['x-user-id', 'x-tenant-id', 'x-raw-user-id', 'x-schema-readable', 'x-guest-share-anchor', 'x-user-type', 'x-authz-token']);

function stripClientIdentityHeaders(req) {
    for (const h of GATEWAY_ASSIGNED_HEADERS) delete req.headers[h];
}

module.exports = { GATEWAY_ASSIGNED_HEADERS, stripClientIdentityHeaders };
