'use strict';
/**
 * Live share links (unified shares phase 1, 2026-10-29).
 * Design: documents/security/unified-shares-design-2026-10-29.md §3, §4, §6, §9.
 *
 * A link is a Permify audience: subject share_link:<link_id>, one `shared_viewer` tuple per ROOT node.
 * Everything under a root is reachable through Permify `parent` inheritance (decision A). The link page
 * reads its layout nodes LIVE through the link's permissions (Bento /nodes_by_ids); nothing is copied.
 * Before 2026-10-29 a graph-view link stored a frozen copy of the graph in Cloud SQL (graph_share_links).
 *
 * Tokens are not stored: token = "<link_id>.<hex HMAC-SHA256(secret, link_id:nonce)>". A database leak
 * exposes no working link; the owner can still copy the URL later. Migrated legacy tokens are matched
 * by their sha256 only (legacy_token_hash).
 *
 * Two link types (design §7b-1, 2026-11-02): 'graph' (the Share button on a graph view) and 'node' (the
 * Link tab of the Share dialog in the Bento panel: one root, the recipient lands on that node). Until
 * 2026-11-02 a node link was a separate HMAC token in Redis (utils/share_tokens.js, /discovery?share=)
 * whose visitor had no Permify grant and so saw nothing on a Private node (S2-25); it was removed.
 *
 * Built from injected dependencies so it can be unit-tested without a server.
 */
const { invalidateUserAccess } = require('./access_invalidation');
const crypto = require('crypto');
const LINK_CONFIG = require('../config/share_links.json');
const { isFatalToolError, GraphUnavailableError } = require('./user_errors');
const { classifyLiveReadFailure, deadlineSignal } = require('./live_read_fallback');
const { hitFixedWindow } = require('./rate_limit');
const { stripLeavesForLink, isLeaf, layoutIds } = require('./link_leaves');

const LINK_SUBJECT_PREFIX = 'share_link:';
// 'profile' (guest-access design 2026-12-01 §4, S2-100 A): one Person root; the page resolves the career graph live.
const LINK_TYPES = { GRAPH: 'graph', NODE: 'node', PROFILE: 'profile' };
const PROFILE_ONE_NODE_ERROR = 'A profile link shares exactly one person.';
const EXPAND_OFF_ERROR = 'Exploring further is turned off for this link.';
const DETAILS_UNAVAILABLE_ERROR = 'Details unavailable';
const NO_SAVED_COPY = 'no_saved_copy';   // 503 code: paused and the offline copy has not been saved yet (design 13.3)
const DISPLAY_ONLY_ERROR = 'This item is a display group, not a node; open one of its items instead.';
const EXPAND_RATE_ERROR = 'Too many requests for this link; please wait a minute.';

/** The link's switches: the type's defaults, overridden by known names only (config capability_names). */
function capabilitiesFor(linkType, requested = {}) {
    const out = { ...((LINK_CONFIG.default_capabilities || {})[linkType] || {}) };
    for (const name of LINK_CONFIG.capability_names || []) {
        if (requested && typeof requested[name] === 'boolean') out[name] = requested[name];
    }
    return out;
}
const MIN_SHARE_SECRET_LENGTH = 32;
const LINK_TOKEN_SEPARATOR = '.';
const LINK_ID_RE = /^[0-9a-f-]{36}$/i;

/** The link id a token claims (before the first separator), only if it has the id's shape; no lookup, no verification. */
function linkIdFromToken(token) {
    const t = String(token || '');
    const sep = t.indexOf(LINK_TOKEN_SEPARATOR);
    const id = sep > 0 ? t.slice(0, sep) : '';
    return LINK_ID_RE.test(id) ? id : null;
}
const NOTHING_TO_SHARE_ERROR = 'Nothing here can be shared: the view has no nodes from the knowledge graph.';
const NOT_YOURS_ERROR = 'Some of these nodes were added by someone else, so you cannot share them. Remove them from the view and try again.';
const NODE_LINK_ONE_NODE_ERROR = 'A node link shares exactly one node.';
// S3-7 (security/guest-links-public-only-design-2026-12-05.md §1.3 step 4): links carry public content only.
const NOTHING_PUBLIC_ERROR = 'Nothing public to share. Links show public content only; to share private or organization items with a person, use the Person tab in Share.';
const EVERYONE_VISIBLE_ERROR = 'This node is Public or built-in, so everyone can already see it. There is nothing to share.';

/** Why the configured secret can't be used, or null when it can (GL-4/S2-72: no in-code default, AP-24). */
function shareSecretProblem(secret) {
    if (!secret) return 'GATEWAY_SHARE_SECRET is not set';
    if (secret.length < MIN_SHARE_SECRET_LENGTH) {
        return `GATEWAY_SHARE_SECRET is shorter than ${MIN_SHARE_SECRET_LENGTH} characters`;
    }
    return null;
}

/** Synthetic UI grouper ids (`group-…`, config display_only_id_prefixes). Lazy require: share_selection requires this module. */
const isDisplayOnlyId = id => require('./share_selection').isDisplayOnly(id);
/** Real ids and the count of display-only ones removed (design 33: create and preview strip them, never refuse). */
function splitDisplayOnly(nodeIds) {
    const all = Array.isArray(nodeIds) ? nodeIds : [];
    const real = all.filter(id => !isDisplayOnlyId(id));
    return { real, display: all.length - real.length };
}

const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const linkPrincipal = linkId => `${LINK_SUBJECT_PREFIX}${linkId}`;

/**
 * @param {object} deps
 *   db            { query(sql, params) }
 *   permify       { shareNodeWithLink, revokeNodeLink, checkPermission }
 *   bento         { shareRoots(nodeIds, tenantId, ownerId), nodesByIds(nodeIds, tenantId, principalId) }
 *   redis         { del(...keys) }
 *   isOwner       (userId) → boolean (platform owner)
 *   secret        HMAC secret (GATEWAY_SHARE_SECRET); required, no default (AP-24)
 *   frontendUrl   base URL for /graph-view/<token>
 *   graphPause    (D-109) utils/graph_pause.js: { isPaused(), confirm({kind, reason, onDown}), runProbe(probe) }; null = no marker,
 *                 no confirmation and therefore no sharer email (the live deadline and the copy fallback still apply)
 */
function createShareLinks({ db, permify, bento, redis, isOwner = () => false, secret, frontendUrl, log = console, snapshots = null, limiter = null, graphPause = null }) {
    function requireSecret() {
        if (!secret) throw Object.assign(new Error('Share links are not configured (GATEWAY_SHARE_SECRET missing)'), { status: 503 });
        return secret;
    }

    // D-109 (guest-grouped design 38.2, 38.6): the sharer is told only when a bounded health check CONFIRMS the graph is down.
    // `what` = view | details | explore (the email's wording knows view and explore). Never awaited by a request, never throws.
    const noticeKind = what => (what === 'explore' ? 'explore' : 'view');
    function liveFailed(link, what, reason) {
        if (!graphPause) return;
        graphPause.confirm({ kind: what, reason, onDown: async () => { if (snapshots) await snapshots.notifyPaused(link, noticeKind(what)); } });
    }
    const copyDeadline = () => deadlineSignal(LINK_CONFIG.copy_read_deadline_seconds);   // the copy has its OWN short deadline (38.5)
    /** The saved copy, or null when there is none OR the read failed or timed out (logged). Never throws: it is not a live-read failure. */
    async function readCopySafely(link) {
        try { return await snapshots.readCopy(link.link_id, { signal: copyDeadline() }); }
        catch (err) { log.error(`[SHARE-LINK] saved copy read failed link=${link.link_id}: ${err.message}`); return null; }
    }
    const markerSet = async () => Boolean(graphPause) && graphPause.isPaused();
    // The marker means "confirmed down within the TTL": the sharer is told once per window (notifyPaused de-duplicates), 38.2.
    const markerServed = (link, what, extra) => { if (snapshots) snapshots.notifyPaused(link, noticeKind(what), extra); };
    const sign = (linkId, nonce) => crypto.createHmac('sha256', requireSecret()).update(`${linkId}:${nonce}`).digest('hex');
    const tokenFor = (linkId, nonce) => `${linkId}${LINK_TOKEN_SEPARATOR}${sign(linkId, nonce)}`;
    const urlFor = (linkId, nonce) => `${frontendUrl}/graph-view/${tokenFor(linkId, nonce)}`;

    /**
     * Which of the selected nodes become roots (design §3). Returns
     * { ok, roots, layoutNodeIds, totalNodes, dropped: { everyone, display }, covered } or
     * { ok: false, status, error, denied? }. The platform owner may share their tenant's nodes that
     * nobody else added; everyone else needs Permify can_share (= Permify owner) on every node.
     */
    async function plan({ nodeIds: requestedIds, userId, tenantId }) {
        const { real: nodeIds, display: displayStripped } = splitDisplayOnly(requestedIds);   // design 33
        const owner = isOwner(userId);
        let r;
        try { r = await bento.shareRoots(nodeIds, tenantId, owner ? userId : ''); }
        catch (err) {   // D-42 B3: Bento refuses oversized lists with a count; pass it on (shared translator)
            const big = require('./share_selection').tooManyIds(err);
            if (big) return big;
            throw err;
        }
        // S3-7: a link keeps only the Public/built-in items of the view (`everyone`). Organization and Private items
        // (`roots`, `covered`) are left out and counted, never shared, so a link writes no Permify tuples and needs no
        // can_share check. The MCP security clause enforces the same rule on every guest read.
        const excluded = r.roots.length + r.covered.length;
        if (!r.roots.length && !r.everyone.length) return { ok: false, status: 409, error: NOTHING_TO_SHARE_ERROR };
        return {
            ok: true,
            roots: [],
            grantRoots: r.roots.length,   // organization items a PERSON share would grant (the dialog's needsGrant check)
            covered: [],
            layoutNodeIds: [...r.everyone],
            totalNodes: r.everyone.length,
            publicCount: r.everyone.length,
            excluded,
            dropped: { everyone: 0, display: r.unknown.length + displayStripped, excluded },
        };
    }

    /**
     * Create a live link (graph view, or one node). Writes the Permify tuples; undoes them if the database
     * write fails. A node link must name one node that needs a grant: a Public/built-in node is refused
     * (409, like every other share of it), since a link adds nothing to what everyone already sees.
     */
    async function createGraphLink({ nodeIds: requestedIds, title, expiresAt, userId, tenantId, linkType = LINK_TYPES.GRAPH, capabilities = {} }) {
        if (!Object.values(LINK_TYPES).includes(linkType)) return { ok: false, status: 400, error: `Unknown link type: ${linkType}` };
        const { real: nodeIds } = splitDisplayOnly(requestedIds);   // design 33: synthetic grouper ids are dropped, never counted as nodes
        if (linkType === LINK_TYPES.NODE && nodeIds.length !== 1) return { ok: false, status: 400, error: NODE_LINK_ONE_NODE_ERROR };
        if (linkType === LINK_TYPES.PROFILE && nodeIds.length !== 1) return { ok: false, status: 400, error: PROFILE_ONE_NODE_ERROR };
        const p = await plan({ nodeIds: requestedIds, userId, tenantId });   // plan strips and counts the display-only ids itself
        if (!p.ok) return p;
        if (!p.layoutNodeIds.length) return { ok: false, status: 400, error: NOTHING_PUBLIC_ERROR, excluded: p.excluded };
        // S3-7: a node or profile link opens one public node (the only kind a link can show).
        if ((linkType === LINK_TYPES.NODE || linkType === LINK_TYPES.PROFILE) && p.layoutNodeIds.length !== 1) {
            return { ok: false, status: 400, error: NOTHING_PUBLIC_ERROR, excluded: p.excluded };
        }
        requireSecret();
        const nonce = crypto.randomBytes(16).toString('hex');
        const { rows: [row] } = await db.query(
            `INSERT INTO share_links (token_nonce, link_type, root_node_ids, layout_node_ids, title, owner_sub, org_id, expires_at, capabilities)
             VALUES ($1, $8, $2, $3, $4, $5, $6, $7, $9) RETURNING *`,
            [nonce, p.roots, p.layoutNodeIds, title || null, userId, tenantId, expiresAt || null, linkType,
             JSON.stringify(capabilitiesFor(linkType, capabilities))]);
        const written = [];
        try {
            for (const root of p.roots) { await permify.shareNodeWithLink(root, row.link_id); written.push(root); }
        } catch (err) {
            log.error('[SHARE-LINK] Permify write failed, rolling back:', err.message);
            for (const root of written) await permify.revokeNodeLink(root, row.link_id).catch(e => log.error('[SHARE-LINK] rollback:', e.message));
            await db.query('DELETE FROM share_links WHERE link_id = $1', [row.link_id]);
            throw err;
        }
        log.log(`[SHARE-LINK] created ${linkType} ${row.link_id} roots=${p.roots.length} total=${p.totalNodes} by=${userId}`);
        // The offline copy is written now, as the link principal, so the first visit works while Neo4j is paused (design 13.2).
        // Awaited up to snapshot_create_timeout_seconds; never fails the creation. saved | pending | failed.
        let snapshot;
        if (snapshots && (LINK_CONFIG.snapshot_on_create_link_types || []).includes(linkType)) {
            snapshot = (await snapshots.captureOnCreate(row, readLinkGraph, groupMembers)).outcome;
        }
        return { ok: true, linkId: row.link_id, shareUrl: urlFor(row.link_id, nonce), plan: p, ...(snapshot ? { snapshot } : {}) };
    }

    /** The active link a token opens, or null. Legacy (migrated) tokens are matched by sha256 only. */
    async function resolveToken(token) {
        const t = String(token || '');
        let row = null;
        const sep = t.indexOf(LINK_TOKEN_SEPARATOR);
        if (sep > 0) {
            const linkId = linkIdFromToken(t);
            if (!linkId) return null;
            const { rows } = await db.query('SELECT * FROM share_links WHERE link_id = $1', [linkId]);
            if (!rows.length) return null;
            const given = Buffer.from(t.slice(sep + 1));
            const expected = Buffer.from(sign(rows[0].link_id, rows[0].token_nonce));
            if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
            row = rows[0];
        } else if (t) {
            const { rows } = await db.query('SELECT * FROM share_links WHERE legacy_token_hash = $1', [sha256(t)]);
            row = rows[0] || null;
        }
        if (!row || row.revoked_at) return null;
        if (row.expires_at && new Date(row.expires_at) <= new Date()) return null;
        return row;
    }

    /**
     * The ONE reader of a link's view (design 13.2): as the link principal, the profile graph for a profile link, the
     * layout nodes otherwise; leaves stripped for grouped link types unless the link may expand (D-102). Called by viewGraphLink,
     * captureOnCreate, the daily refresh and authorizeNodeDetails.loadView. `signal` aborts the Bento call (36.1).
     */
    async function readLinkGraph(link, { signal } = {}) {
        const principal = linkPrincipal(link.link_id);
        const opts = signal ? [{ signal }] : [];   // no trailing argument when there is no signal
        const graph = link.link_type === LINK_TYPES.PROFILE
            ? await bento.profileGraph(link.layout_node_ids[0], link.org_id, principal, LINK_CONFIG.profile_max_nodes, ...opts)
            : await bento.nodesByIds(link.layout_node_ids, link.org_id, principal, ...opts);
        return stripLeavesForLink(graph, link);
    }

    /**
     * The live graph for a link: its layout nodes the link can see now, and the links between them.
     * D-109 (guest-grouped design 38): order is resolveToken (a revoked or expired link is 404 before anything else), then the
     * "graph paused" marker (skip the live read), then the live read under ONE deadline (live_read_deadline_seconds). A named
     * pause, a timeout or a network error serves the saved copy for this request; the pause is confirmed in the background.
     */
    async function viewGraphLink(token) {
        const link = await resolveToken(token);
        if (!link) return null;
        let reason = null;   // why the copy is served: marker | named | timeout
        let graph;
        if (snapshots && await markerSet()) {
            reason = 'marker';
        } else {
            // A profile resolves the person's career graph now (new items appear without re-sharing); other links show
            // their layout nodes, live, as the link may see them.
            try {
                graph = await readLinkGraph(link, { signal: deadlineSignal(LINK_CONFIG.live_read_deadline_seconds) });
            } catch (err) {
                const kind = snapshots ? classifyLiveReadFailure(err) : null;
                if (!kind) throw err;
                reason = kind;
            }
        }
        if (reason) {
            // Neo4j paused (D-7, expected) or slow: serve the saved copy and, once a pause is confirmed, tell the sharer.
            log.log(`[SHARE-LINK] live read view \u2192 saved copy (${reason})`);
            // The confirmation starts first and does not depend on the copy read; the copy read is its OWN failure domain: a slow or
            // failing Postgres is "no copy" (503 no_saved_copy), never a live-read failure and never a 500 (code review 2026-12-17).
            // ONE copy-read promise: onDown awaits it, so the email always says what the guest is actually served (code review 2026-12-17).
            const copyRead = readCopySafely(link);
            if (reason !== 'marker' && graphPause) graphPause.confirm({ kind: 'view', reason, onDown: async () => snapshots.notifyPaused(link, 'view', { hasCopy: Boolean(await copyRead) }) });
            const copy = await copyRead;
            if (reason === 'marker') markerServed(link, 'view', { hasCopy: Boolean(copy) });   // the marker means "confirmed down" (38.2)
            if (!copy) throw Object.assign(new Error('This link\'s offline copy has not been saved yet'), { code: NO_SAVED_COPY });
            db.query('UPDATE share_links SET view_count = view_count + 1, last_viewed_at = NOW() WHERE link_id = $1', [link.link_id]).catch(() => {});
            return { link, graph: copy.graph, paused: true, capturedAt: copy.captured_at };
        }
        if (snapshots) snapshots.save(link, graph, (nodeId, o) => groupMembers(link, nodeId, o)).catch(() => {});
        db.query('UPDATE share_links SET view_count = view_count + 1, last_viewed_at = NOW() WHERE link_id = $1', [link.link_id])
            .catch(() => {});
        return { link, graph };
    }

    /**
     * The owner's links, newest first, each with its URL (re-derived from the nonce). With nodeId: only
     * links that share that node as a root (the per-node list in the Bento panel's Share dialog).
     */
    async function listLinks(userId, { nodeId = null } = {}) {
        const { rows } = await db.query(
            `SELECT link_id, token_nonce, link_type, title, array_length(root_node_ids, 1) AS root_count,
                    array_length(layout_node_ids, 1) AS node_count, created_at, expires_at, revoked_at,
                    view_count, last_viewed_at,
                    CASE WHEN revoked_at IS NOT NULL THEN 'revoked'
                         WHEN expires_at IS NOT NULL AND expires_at < NOW() THEN 'expired'
                         ELSE 'active' END AS status
             FROM share_links WHERE owner_sub = $1 AND ($2::text IS NULL OR $2 = ANY(root_node_ids) OR $2 = ANY(layout_node_ids))
             ORDER BY created_at DESC`, [userId, nodeId || null]);
        return rows.map(({ token_nonce, ...r }) => ({ ...r, shareUrl: urlFor(r.link_id, token_nonce) }));
    }

    /** Revoke: exact-delete each root tuple (AP-28), mark revoked, drop the link's cached allowlist. */
    async function revokeLink(linkId, userId) {
        const { rows } = await db.query(
            'SELECT link_id, root_node_ids FROM share_links WHERE link_id = $1 AND owner_sub = $2 AND revoked_at IS NULL',
            [linkId, userId]);
        if (!rows.length) return false;
        for (const root of rows[0].root_node_ids) await permify.revokeNodeLink(root, linkId);
        await db.query('UPDATE share_links SET revoked_at = NOW() WHERE link_id = $1', [linkId]);
        await invalidateUserAccess(redis, [linkPrincipal(linkId)]);
        if (snapshots) await snapshots.remove(linkId);   // the saved copy never outlives the link (AP-31)
        log.log(`[SHARE-LINK] revoked ${linkId} roots=${rows[0].root_node_ids.length}`);
        return true;
    }

    /** Double-click expand (S2-100 C): one hop around a node, as the link, if the link allows it. Rate-limited per link. */
    async function expandNode(token, nodeId) {
        const link = await resolveToken(token);
        if (!link) return { ok: false, status: 404, error: 'Link not found or expired' };
        if (isDisplayOnlyId(nodeId)) return { ok: false, status: 400, error: DISPLAY_ONLY_ERROR };   // design 33: never valid on a guest route
        if (!(link.capabilities || {}).expand) return { ok: false, status: 403, error: EXPAND_OFF_ERROR };
        const { allowed } = await (limiter ? limiter.hit(`linkexpand:${link.link_id}`, LINK_CONFIG.expand_per_link_per_minute)
                                          : hitFixedWindow(redis, `linkexpand:${link.link_id}`, LINK_CONFIG.expand_per_link_per_minute));
        if (!allowed) return { ok: false, status: 429, error: EXPAND_RATE_ERROR };
        // D-109 (38.5): expand has no saved copy. While the marker is set, or when the live read hits a named pause or its
        // deadline, answer a fast named 503 (the page then expands from its in-memory graph).
        if (await markerSet()) {
            log.log('[SHARE-LINK] live read explore \u2192 fast 503 (marker)');
            markerServed(link, 'explore');
            throw new GraphUnavailableError('graph paused (marker)');
        }
        try {
            const graph = await bento.graphNeighbourhood(String(nodeId || ''), link.org_id, linkPrincipal(link.link_id), LINK_CONFIG.expand_max_nodes,
                { signal: deadlineSignal(LINK_CONFIG.live_read_deadline_seconds) });
            return { ok: true, graph };
        } catch (err) {
            const kind = classifyLiveReadFailure(err);
            if (!kind) throw err;
            log.log(`[SHARE-LINK] live read explore \u2192 fast 503 (${kind})`);
            liveFailed(link, 'explore', kind);
            throw kind === 'named' ? err : new GraphUnavailableError(`explore read did not answer in time (${kind})`);
        }
    }

    /** A grouper's items for the panel (S2-100 B), as the link. */
    async function groupMembers(link, nodeId, { signal } = {}) {
        const r = await bento.groupMembers(String(nodeId || ''), link.org_id, linkPrincipal(link.link_id), LINK_CONFIG.members_max, ...(signal ? [{ signal }] : []));
        return (r && r.members) || [];
    }

    /**
     * Guest L1 (owner decision 2026-12-15): when the link's `expand` switch is off, details and grouper members are
     * answered only for nodes in the link's own view (its layout; for a profile, the live profile graph) and their
     * DIRECT neighbours (an exact edge check in Bento, not a capped neighbourhood read). With `expand` on, any node the
     * link can see may be opened (unchanged). A request with only a name is resolved against the view's own nodes and
     * the resolved id is returned, so Bento is always asked by id. Fails closed on any other error.
     * Returns { ok: true, nodeId } | { ok: false, status, error?, saved? }; `saved` is the paused-mode card.
     * Paused Neo4j (expand off): only a node in the saved copy is answered, anything else is 404 (never fail open).
     */
    const idForms = n => [n.node_id, n.element_id, n.id].filter(Boolean);
    const sameNode = (n, id) => idForms(n).includes(id);

    async function authorizeNodeDetails(link, { nodeId, nodeName, signal } = {}) {
        const id = typeof nodeId === 'string' ? nodeId : '';
        if (id && isDisplayOnlyId(id)) return { ok: false, status: 400, error: DISPLAY_ONLY_ERROR };   // design 33
        if ((link.capabilities || {}).expand) return { ok: true, nodeId: id };
        const principal = linkPrincipal(link.link_id);
        const isProfile = link.link_type === LINK_TYPES.PROFILE;
        try {
            let viewNodes = null;
            const loadView = async () => {
                if (viewNodes) return viewNodes;
                const g = await readLinkGraph(link, { signal });   // one reader (design 24)
                viewNodes = g.nodes || [];
                return viewNodes;
            };
            if (!id) {
                const name = typeof nodeName === 'string' ? nodeName.trim().toLowerCase() : '';
                const hit = name ? (await loadView()).find(n => String(n.name || '').toLowerCase() === name) : null;
                const hitId = hit && (hit.node_id || hit.element_id || hit.id);   // never fall back to a name lookup outside the view
                return hitId ? { ok: true, nodeId: hitId } : { ok: false, status: 403, error: EXPAND_OFF_ERROR };
            }
            // A node has two ids: `node_id` (UUID) and the Neo4j elementId (also sent as `id`/`element_id`). The page may
            // send either, and a profile view's nodes carry both, so every comparison accepts both forms and the answer
            // carries the node's node_id (its elementId when it has none) for the later Bento calls, which accept both.
            let layoutIds;
            if (isProfile) {
                const view = await loadView();
                const hit = view.find(n => sameNode(n, id));
                if (hit) return { ok: true, nodeId: hit.node_id || hit.element_id || hit.id || id };
                // node_id only (elementId just when a node has none): Bento matches candidates by either form, so one id per
                // node is enough and halves the adjacency batches.
                layoutIds = [...new Set(view.map(n => n.node_id || n.element_id || n.id).filter(Boolean))];
            } else {
                layoutIds = link.layout_node_ids || [];
                if (layoutIds.includes(id)) return { ok: true, nodeId: id };
            }
            // Bento compares against at most adjacency_max_ids ids per call (schema_guard.LINK_ADJACENCY_MAX_IDS), so a
            // larger layout is checked in batches; none is dropped. `in_view`: the node is itself in the layout, given
            // by elementId; `adjacent`: it has a direct edge to a layout node.
            const size = LINK_CONFIG.adjacency_max_ids;
            for (let i = 0; i < layoutIds.length; i += size) {
                const adj = await bento.nodeAdjacent(id, link.org_id, principal, layoutIds.slice(i, i + size), ...(signal ? [{ signal }] : []));
                if (adj && (adj.in_view || adj.adjacent)) return { ok: true, nodeId: adj.node_id || id };   // Bento returns the UUID, or the elementId for a node with none
                if (adj && adj.visible === false) break;   // not visible to the link at all: later batches cannot change that
            }
            return { ok: false, status: 403, error: EXPAND_OFF_ERROR };
        } catch (err) {
            const kind = classifyLiveReadFailure(err);   // D-109: a named pause OR a timeout / network error serves the saved card (38.5)
            if (kind) {
                log.log(`[SHARE-LINK] live read details \u2192 saved copy (${kind})`);
                liveFailed(link, 'details', kind);
                const saved = id ? await savedDetails(link, id) : null;
                return saved ? { ok: false, status: 200, saved } : { ok: false, status: 404, error: DETAILS_UNAVAILABLE_ERROR };
            }
            log.warn(`[SHARE-LINK] node details refused (fail closed) link=${link.link_id}: ${err.message}`);
            return { ok: false, status: 403, error: EXPAND_OFF_ERROR };
        }
    }

    /** Paused-mode panel (design §5): a node's card and grouper members from the saved copy, or null. */
    async function savedDetails(link, nodeId) {
        if (!snapshots) return null;
        const copy = await readCopySafely(link);   // its own short deadline, never the aborted live one (38.5); a failure is "no copy"
        const node = copy && (copy.graph.nodes || []).find(n => sameNode(n, nodeId));
        if (!node) return null;
        return { properties: { name: node.name, description: node.description, display_date: node.display_date },
                 labels: node.labels, members: (copy.members || {})[node.node_id] || [], saved: true, captured_at: copy.captured_at };
    }

    /**
     * D-101 (owner 2026-12-17): with explore off, node_details on a LEAF (profile_leaf_labels) is decided per link type by
     * config explore_off_leaf_details ('allow' | 'deny'; unlisted type -> 'default'; anything else = deny, fail closed).
     * Called with the details Bento returned (its labels say whether the node is a leaf, which the adjacency check cannot).
     * Returns null (allowed) or { status, error }.
     */
    function leafDetailsRefusal(link, details, nodeId) {
        if ((link.capabilities || {}).expand) return null;   // every link type: the rule only bites with explore off (D-101)
        const refuse = reason => { log.warn(`[SHARE-LINK] leaf rule: ${reason}, details refused link=${link.link_id}`); return { status: 403, error: EXPAND_OFF_ERROR }; };
        const target = Array.isArray(details) ? details[0] : details;
        // Fail closed: if the node cannot be read well enough to tell whether it is a leaf, it is not shown.
        if (!target || typeof target !== 'object') return refuse('details unreadable');
        const labels = target.labels || (target.properties && target.properties.labels);
        const type = target.type || (target.properties && target.properties.type);
        if (!Array.isArray(labels) && !type) return refuse('labels unreadable');
        if (layoutIds(link).has(nodeId)) return null;   // a leaf IN the link's layout is the shared content: always allowed; only neighbours are refused
        if (!isLeaf({ type, labels: Array.isArray(labels) ? labels : [] })) return null;
        const policy = LINK_CONFIG.explore_off_leaf_details || {};
        const rule = Object.prototype.hasOwnProperty.call(policy, link.link_type) ? policy[link.link_type] : policy.default;
        return rule === 'allow' ? null : { status: 403, error: EXPAND_OFF_ERROR };
    }

    /** The active links with these ids (the daily refresh step; never reveals revoked or expired ones). */
    async function activeLinksByIds(linkIds) {
        if (!linkIds.length) return [];
        const { rows } = await db.query(
            'SELECT * FROM share_links WHERE link_id = ANY($1::uuid[]) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())', [linkIds]);
        return rows;
    }

    /** Is the live graph back? A one-node read as the link; the page polls this while showing the saved copy. */
    async function linkStatus(token) {
        const link = await resolveToken(token);
        if (!link) return null;
        // D-109 (38.4): bounded and single-flight when the marker is set; a probe that times out is { live: false }, never a 500.
        return graphPause ? graphPause.runProbe(opts => probeLink(link, opts)) : probeLink(link);
    }

    /** One-node read as the link (also the refresh step's single probe before it wakes anything, design 30). `signal` bounds it. */
    async function probeLink(link, { signal } = {}) {
        try {
            await bento.nodesByIds(link.layout_node_ids.slice(0, 1), link.org_id, linkPrincipal(link.link_id), ...(signal ? [{ signal }] : []));
            return { live: true };
        } catch (err) {
            if (isFatalToolError(err)) return { live: false };
            throw err;
        }
    }

    return { plan, createGraphLink, resolveToken, viewGraphLink, listLinks, revokeLink, tokenFor, linkPrincipal, expandNode,
             groupMembers, savedDetails, linkStatus, authorizeNodeDetails, readLinkGraph, activeLinksByIds, probeLink, leafDetailsRefusal,
             liveFailed, markerSet, markerServed };
}

module.exports = {
    capabilitiesFor, createShareLinks, linkPrincipal, EXPAND_OFF_ERROR, DETAILS_UNAVAILABLE_ERROR, linkIdFromToken, LINK_TOKEN_SEPARATOR, LINK_ID_RE, sha256, shareSecretProblem, LINK_SUBJECT_PREFIX, LINK_TYPES,
                   MIN_SHARE_SECRET_LENGTH, NOTHING_TO_SHARE_ERROR, NOT_YOURS_ERROR, NODE_LINK_ONE_NODE_ERROR,
                   EVERYONE_VISIBLE_ERROR, NOTHING_PUBLIC_ERROR, NO_SAVED_COPY, DISPLAY_ONLY_ERROR, splitDisplayOnly };
