'use strict';
/**
 * Abuse limits for the anonymous guest-link routes (retro review Guest M2 + L2, 2026-12-15):
 *   GET  /api/share/graph-link/:token            view
 *   GET  /api/share/graph-link/:token/status     live check
 *   POST /api/share/graph-link/:token/node_details
 *   POST /api/share/graph-link/:token/expand
 * - rate limit per link AND per client IP (Redis fixed window, utils/rate_limit.js); limits live in config/share_links.json
 * - small JSON body limit on the POST routes (the global 10 MB parser is for authenticated graph snapshots)
 * - cap on visible_node_ids
 * Client IP: the gateway runs behind Google's front end, which APPENDS the real client address to X-Forwarded-For;
 * everything left of it is client-supplied and spoofable. We read the entry `client_ip_proxy_hops` from the right.
 * Revisit when a CDN/WAF is put in front of the gateway: set client_ip_proxy_hops to the new hop count.
 * Redis down: fail closed (503, logged loudly); these routes are anonymous and the limit is the only brake.
 */
const express = require('express');
const { hitFixedWindow } = require('./rate_limit');

const LINK_ID_RE = /^[0-9a-f-]{36}$/i;
const LINK_TOKEN_SEPARATOR = '.';
/** POST routes that get the small body limit (the token segment is any non-slash text). */
const GUEST_POST_PATH_RE = /^\/api\/share\/graph-link\/[^/]+\/(node_details|expand)$/;
const RATE_ERROR = 'Too many requests; please wait a minute.';

/** The client address as seen by the platform front end: `hops` entries from the right of X-Forwarded-For. */
function clientIp(req, hops = 1) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (xff.length >= hops && hops > 0) return xff[xff.length - hops];
    return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/** The link id a token claims (before the first '.'), only if it has the id's shape; no database lookup. */
function linkIdFromToken(token) {
    const t = String(token || '');
    const sep = t.indexOf(LINK_TOKEN_SEPARATOR);
    const id = sep > 0 ? t.slice(0, sep) : '';
    return LINK_ID_RE.test(id) ? id.toLowerCase() : null;
}

/** First `max` entries of a client-supplied id list, text only. Never trusted further (Bento re-checks each id). */
function capVisibleIds(ids, max) {
    if (!Array.isArray(ids)) return [];
    const out = [];
    for (const id of ids) {
        if (typeof id !== 'string') continue;
        out.push(id);
        if (out.length >= max) break;
    }
    return out;
}

function createGuestLinkGuard({ redis, config, log = console }) {
    const perLink = config.guest_per_link_per_minute;
    const perIp = config.guest_per_ip_per_minute;
    const hops = config.client_ip_proxy_hops;
    for (const [k, v] of Object.entries({ guest_per_link_per_minute: perLink, guest_per_ip_per_minute: perIp, client_ip_proxy_hops: hops })) {
        if (!Number.isInteger(v) || v < 1) throw new Error(`config/share_links.json: ${k} must be a positive integer`);   // fail loudly at start-up
    }

    /** Express middleware for a route with a :token param: per IP first (cheap, no token needed), then per link. */
    async function rateLimit(req, res, next) {
        try {
            const ip = await hitFixedWindow(redis, `guestip:${clientIp(req, hops)}`, perIp);
            if (!ip.allowed) return res.status(429).json({ error: RATE_ERROR });
            const linkId = linkIdFromToken(req.params.token);
            if (linkId) {
                const link = await hitFixedWindow(redis, `guestlink:${linkId}`, perLink);
                if (!link.allowed) return res.status(429).json({ error: RATE_ERROR });
            }
            return next();
        } catch (err) {
            log.error('[GUEST-LIMIT] Redis unavailable; guest request refused (fail closed):', err.message);
            return res.status(503).json({ error: 'Temporarily unavailable. Please try again shortly.' });
        }
    }

    /** Mounted BEFORE the global express.json: guest POST routes are parsed with the small limit (body-parser skips a parsed body). */
    const smallJson = express.json({ limit: config.guest_body_limit });
    function bodyLimit(req, res, next) {
        if (req.method !== 'POST' || !GUEST_POST_PATH_RE.test(req.path)) return next();
        smallJson(req, res, err => {
            if (!err) return next();
            if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
            return res.status(400).json({ error: 'Invalid request' });
        });
    }

    return { rateLimit, bodyLimit, capVisibleIds: ids => capVisibleIds(ids, config.visible_node_ids_max) };
}

module.exports = { createGuestLinkGuard, clientIp, linkIdFromToken, capVisibleIds, GUEST_POST_PATH_RE, RATE_ERROR };
