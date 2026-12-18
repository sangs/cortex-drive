'use strict';
/**
 * Abuse limits for the anonymous guest-link routes (retro review Guest M2 + L2, 2026-12-15):
 *   GET  /api/share/graph-link/:token            view
 *   GET  /api/share/graph-link/:token/status     live check
 *   POST /api/share/graph-link/:token/node_details
 *   POST /api/share/graph-link/:token/expand
 * - every request counts per client IP (guest_per_ip_per_minute), verified or not;
 * - only a request whose token signature VERIFIES (shareLinks.resolveToken) is charged to a link, per (link, IP)
 *   (guest_per_link_ip_per_minute) and against a higher per-link ceiling (guest_per_link_per_minute). A forged or
 *   guessed token therefore cannot burn a real link's budget, and one viewer cannot exhaust a link for everyone;
 * - a small JSON body limit on the POST routes (the global 10 MB parser is for authenticated graph snapshots);
 * - a cap on visible_node_ids; a log event the first time a key is refused in a window (alert on it by key hash).
 * Counters: utils/rate_limit.js createResilientLimiter (Redis; per-instance memory with a loud log if Redis is down,
 * so a Redis blip never refuses every guest link).
 * Client IP: the gateway is reached through a Cloud Run domain mapping (api.cortex-drive.com; verified 2026-12-15:
 * `gcloud beta run domain-mappings list` shows it and there is no external load balancer, no forwarding rules), i.e.
 * only Google's front end sits in front. It APPENDS the real client address to X-Forwarded-For; everything left of it
 * is client-supplied. We read the entry `client_ip_proxy_hops` from the right (1). Revisit when an external HTTPS
 * load balancer, CDN or WAF is put in front: set client_ip_proxy_hops to the new count (the shape check below logs
 * when the header has fewer entries than that).
 */
const crypto = require('crypto');
const express = require('express');
const { logEvent, LOG_EVENTS } = require('./log_event');

/** POST routes that get the small body limit: trailing slash and any letter case, as Express routes them. */
const GUEST_POST_PATH_RE = /^\/api\/share\/graph-link\/[^/]+\/(node_details|expand)\/?$/i;
const RATE_ERROR = 'Too many requests; please wait a minute.';
const SHAPE_LOG_EVERY_MS = 60000;

/** The client address as seen by the platform front end: `hops` entries from the right of X-Forwarded-For. */
function clientIp(req, hops = 1) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (hops > 0 && xff.length >= hops) return xff[xff.length - hops];
    return (req.socket && req.socket.remoteAddress) || 'unknown';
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

const keyHash = value => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);

function createGuestLinkGuard({ limiter, resolveToken, config, log = console, now = Date.now }) {
    const limits = { ip: config.guest_per_ip_per_minute, linkIp: config.guest_per_link_ip_per_minute, link: config.guest_per_link_per_minute };
    const hops = config.client_ip_proxy_hops;
    for (const [k, v] of Object.entries({ guest_per_ip_per_minute: limits.ip, guest_per_link_ip_per_minute: limits.linkIp,
                                          guest_per_link_per_minute: limits.link, client_ip_proxy_hops: hops })) {
        if (!Number.isInteger(v) || v < 1) throw new Error(`config/share_links.json: ${k} must be a positive integer`);   // fail loudly at start-up
    }
    log.log(`[GUEST-LIMIT] client IP = entry ${hops} from the right of X-Forwarded-For (Cloud Run domain mapping, no external load balancer); `
          + `limits per minute: ip=${limits.ip} link+ip=${limits.linkIp} link=${limits.link}`);

    let lastShapeLog = 0;
    function ipOf(req) {
        const entries = String(req.headers['x-forwarded-for'] || '').split(',').filter(s => s.trim()).length;
        if (entries < hops && now() - lastShapeLog > SHAPE_LOG_EVERY_MS) {
            lastShapeLog = now();   // behind the platform front end this header always has >= hops entries; fewer means the topology changed
            log.error(`[GUEST-LIMIT] X-Forwarded-For has ${entries} entr${entries === 1 ? 'y' : 'ies'}, expected >= ${hops}: client_ip_proxy_hops or the network path is wrong; using the socket address`);
        }
        return clientIp(req, hops);
    }

    /** Refuse with 429; log the first refusal of each key in a window so a log-based alert sees concentrated abuse. */
    function refuse(res, scope, key, result) {
        if (result.count === limits[scope === 'ip' ? 'ip' : scope === 'link_ip' ? 'linkIp' : 'link'] + 1) {
            logEvent(LOG_EVENTS.GUEST_LINK_RATE_LIMITED, { scope, key_hash: keyHash(key) });
        }
        return res.status(429).json({ error: RATE_ERROR });
    }

    /** Express middleware for a route with a :token param. */
    async function rateLimit(req, res, next) {
        try {
            const ip = ipOf(req);
            const byIp = await limiter.hit(`guestip:${ip}`, limits.ip);
            if (!byIp.allowed) return refuse(res, 'ip', ip, byIp);
            let link = null;
            try { link = await resolveToken(req.params.token); } catch (e) { /* the route reports its own error */ }
            if (link) {   // verified: charge the link, per viewer and in total
                res.locals.guestLink = link;   // routes reuse it instead of resolving the token again
                const byViewer = await limiter.hit(`guestlinkip:${link.link_id}:${ip}`, limits.linkIp);
                if (!byViewer.allowed) return refuse(res, 'link_ip', `${link.link_id}:${ip}`, byViewer);
                const byLink = await limiter.hit(`guestlink:${link.link_id}`, limits.link);
                if (!byLink.allowed) return refuse(res, 'link', link.link_id, byLink);
            }
            return next();
        } catch (err) {
            log.error('[GUEST-LIMIT] limiter failed unexpectedly; guest request refused:', err.message);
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

module.exports = { createGuestLinkGuard, clientIp, capVisibleIds, GUEST_POST_PATH_RE, RATE_ERROR };
