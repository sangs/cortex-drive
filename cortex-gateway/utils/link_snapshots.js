'use strict';
/**
 * Saved copy of a share link's view, served while Neo4j is paused (guest-access design 2026-12-01 §5; D-21;
 * guest-grouped design rev 6 sections 13, 19-22, 29-32, 36). Neo4j pausing is expected (D-7); a link must stay usable.
 * Everything here is Cloud SQL + Redis, both up while the graph is paused.
 *
 * THE only module that touches table share_link_snapshots (tests/verify_link_snapshots.js enforces it):
 *   - captureOnCreate(): the copy at link creation, awaited with a timeout; outcome saved | pending | failed.
 *   - save():            after a live view / the daily refresh; public tiers only; an empty read deletes the copy.
 *   - readCopy():        the ONE read path (joined to the ACTIVE link, leaf strip by capabilities, copyReadFilter).
 *   - remove():          on revoke (AP-31).
 *   - removeInactive():  sweep step for revoked/expired links, independent of Permify tuples (design 29).
 *   - staleLinkIds() / staleSummary(): the daily refresh's selection and the freshness alert (design 30, 36.3).
 *   - notifyPaused():    one email to the sharer per link per paused_notify_minutes (Redis SET NX EX), never to the guest.
 * Revoke and expiry only soft-mark share_links, so ON DELETE CASCADE never fires for them (migration 024).
 * Built from injected dependencies so it can be unit-tested without a server.
 */
const CONFIG = require('../config/share_links.json');
const { stripLeavesForLink } = require('./link_leaves');
const { abortable } = require('./live_read_fallback');
const { logEvent: defaultLogEvent, LOG_EVENTS } = require('./log_event');
const PUBLIC_TIERS = new Set(CONFIG.link_visible_tiers || []);
const isPublic = n => Boolean(n && PUBLIC_TIERS.has(n.tier));   // missing tier = not public (fail closed)

const OUTCOMES = Object.freeze({ SAVED: 'saved', PENDING: 'pending', FAILED: 'failed' });
const REFUSED_KEY = linkId => `snapshot:refused:${linkId}`;
const REFUSED_ALERT_KEY = linkId => `snapshot:refused:alert:${linkId}`;
// The link is active: not revoked, not expired (one predicate for every statement, design 21).
const ACTIVE_LINK = alias => `${alias}.revoked_at IS NULL AND (${alias}.expires_at IS NULL OR ${alias}.expires_at > now())`;

/** map with at most `limit` in flight; first rejection rejects. */
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return out;
}

function createLinkSnapshots({ db, redis, ownerEmail, sendEmail, escapeHtml, frontendUrl, log = console, now = () => Date.now(),
                              copyReadFilter = copy => copy, logEvent = defaultLogEvent }) {
    /**
     * The copy for a link, or null. Joined to the active link (revoked/expired -> null for every consumer, not only
     * resolveToken callers), leaves stripped by the link's capabilities (D-102), then the registered copyReadFilter
     * (D-98 supplies it; default identity). { graph, members, node_count, captured_at, link: { capabilities, link_type } }.
     */
    async function readCopy(linkId, { signal } = {}) {
        const { rows } = await abortable(db.query(
            `SELECT s.graph, s.members, s.node_count, s.captured_at, l.capabilities, l.link_type, l.layout_node_ids
               FROM share_link_snapshots s JOIN share_links l ON l.link_id = s.link_id AND ${ACTIVE_LINK('l')}
              WHERE s.link_id = $1`, [linkId]), signal);   // `signal`: the caller's own short deadline (D-109, 38.5); the SQL itself cannot be cancelled
        if (!rows.length) return null;
        const r = rows[0];
        const link = { capabilities: r.capabilities || {}, link_type: r.link_type };
        const graph = stripLeavesForLink(r.graph, { ...link, layout_node_ids: r.layout_node_ids || [] });
        return copyReadFilter({ graph, members: r.members || {}, node_count: (graph.nodes || []).length, captured_at: r.captured_at, link }, link);
    }

    async function isFresh(linkId) {
        const { rows } = await db.query('SELECT captured_at FROM share_link_snapshots WHERE link_id = $1', [linkId]);
        if (!rows.length) return false;
        return now() - new Date(rows[0].captured_at).getTime() < CONFIG.snapshot_refresh_minutes * 60000;
    }

    /**
     * Store the live view. Throws on an unexpected failure; returns { outcome } for the expected ones:
     * 'saved' | 'fresh' (inside the refresh window) | 'removed' (empty / nothing public: copy deleted) | 'refused' (size) | 'inactive'.
     * membersFor(nodeId, { signal }) -> members as the link (only grouper types). `signal` aborts the work (36.1).
     */
    async function saveOrThrow(link, graph, membersFor, { force = false, signal } = {}) {
        if (!graph || !Array.isArray(graph.nodes)) throw new Error('saved copy: malformed graph');
        // A successful live read with nothing public deletes the copy BEFORE the freshness check (design 30; a failed
        // read never reaches here, so it keeps the copy).
        const kept = graph.nodes.filter(isPublic);
        if (!kept.length) {
            await remove(link.link_id);
            (log.warn || log.log)(`[SHARE-LINK] saved copy removed, view empty ${link.link_id}`);
            return { outcome: 'removed' };
        }
        if (!force && await isFresh(link.link_id)) return { outcome: 'fresh' };
        if (await redis.get(REFUSED_KEY(link.link_id))) return { outcome: 'refused' };   // size back-off: skip the read cost
        // S3-7 §1.3 step 3 (defense in depth; the MCP rule is primary): keep public-tier nodes and members only.
        if (kept.length < graph.nodes.length) (log.warn || log.log)(`[SHARE-LINK] saved copy ${link.link_id}: dropped ${graph.nodes.length - kept.length} non-public node(s)`);
        const wasCapped = graph.capped === true;   // a capped profile stays capped in its copy
        const keptIds = new Set(kept.map(n => n.id));
        const stored = { nodes: kept, links: (graph.links || []).filter(l => keptIds.has(l.source) && keptIds.has(l.target)),
                         ...(wasCapped ? { capped: true } : {}) };
        const groupers = kept.filter(n => (CONFIG.snapshot_member_types || []).includes(n.type) && n.node_id);
        const members = {};
        await mapLimit(groupers, CONFIG.snapshot_member_parallelism, async n => {
            if (signal) signal.throwIfAborted();
            const m = (await membersFor(n.node_id, { signal })).filter(isPublic);
            if (m.length) members[n.node_id] = m;
        });
        if (signal) signal.throwIfAborted();
        const graphJson = JSON.stringify(stored);
        const membersJson = JSON.stringify(members);
        const bytes = Buffer.byteLength(graphJson) + Buffer.byteLength(membersJson);
        if (bytes > CONFIG.snapshot_max_bytes) {
            // Refused loudly, never truncated; the old copy stays; one alert per window per link (design 23, 32).
            const ttl = CONFIG.snapshot_refusal_backoff_minutes * 60;
            await redis.set(REFUSED_KEY(link.link_id), String(now()), 'EX', ttl);
            log.error(`[SHARE-LINK] saved copy refused, too large ${link.link_id} bytes=${bytes} limit=${CONFIG.snapshot_max_bytes}`);
            if (await redis.set(REFUSED_ALERT_KEY(link.link_id), '1', 'EX', ttl, 'NX') === 'OK') {
                logEvent(LOG_EVENTS.LINK_SNAPSHOT_TOO_LARGE, { phase: force ? 'capture' : 'view', bytes, limit: CONFIG.snapshot_max_bytes, nodes: kept.length });
            }
            return { outcome: 'refused' };
        }
        // Active-link guard on the write itself (design 21): a save racing a revoke inserts nothing.
        const res = await db.query(
            `INSERT INTO share_link_snapshots (link_id, graph, members, node_count, captured_at)
             SELECT $1, $2, $3, $4, now() WHERE EXISTS (SELECT 1 FROM share_links l WHERE l.link_id = $1 AND ${ACTIVE_LINK('l')})
             ON CONFLICT (link_id) DO UPDATE SET graph = EXCLUDED.graph, members = EXCLUDED.members,
                                                 node_count = EXCLUDED.node_count, captured_at = now()`,
            [link.link_id, graphJson, membersJson, stored.nodes.length]);
        if (res && res.rowCount === 0) return { outcome: 'inactive' };
        log.log(`[SHARE-LINK] saved copy ${link.link_id} nodes=${stored.nodes.length} groupers=${Object.keys(members).length} bytes=${bytes}`);
        return { outcome: 'saved' };
    }

    /** Like saveOrThrow but never throws: { outcome } or { outcome: 'error', error } (the refresh step reports per link). */
    async function saveWithOutcome(link, graph, membersFor, opts = {}) {
        try {
            return await saveOrThrow(link, graph, membersFor, opts);
        } catch (err) {
            log.error('[SHARE-LINK] saving the copy failed (non-fatal):', err.message);
            return { outcome: 'error', error: err };
        }
    }

    /** Store the live view. Never throws; true only when a copy was written. */
    async function save(link, graph, membersFor, opts = {}) {
        return (await saveWithOutcome(link, graph, membersFor, opts)).outcome === 'saved';
    }

    /**
     * The copy at link creation (design 13.2, 23, 32, 36.1). readLinkGraph(link, { signal }) and
     * groupMembers(link, nodeId, { signal }) are injected (the one reader). Awaited for at most
     * snapshot_create_timeout_seconds; never throws, never fails the creation.
     *   saved   written
     *   pending graph paused (expected, D-7) OR the timeout hit (a late write is harmless: the active-link guard and
     *           removeInactive cover it; a copy of an active link is the correct copy). Never `failed` for a timeout.
     *   failed  anything else while the graph is up (413, 500, size refusal, empty view): alert link_snapshot_capture_failed.
     */
    async function captureOnCreate(link, readLinkGraph, groupMembers, { timeoutMs = CONFIG.snapshot_create_timeout_seconds * 1000 } = {}) {
        const started = now();
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error('capture timeout')), timeoutMs);
        const timedOut = new Promise((_, reject) => ac.signal.addEventListener('abort', () => reject(Object.assign(new Error('capture timeout'), { captureTimeout: true })), { once: true }));
        timedOut.catch(() => {});
        const fail = (reason, status) => {
            logEvent(LOG_EVENTS.LINK_SNAPSHOT_CAPTURE_FAILED, { phase: 'capture', reason, ...(status ? { status } : {}), duration_ms: now() - started });
            log.error(`[SHARE-LINK] saved copy capture failed ${link.link_id} reason=${reason}`);
            return { outcome: OUTCOMES.FAILED, reason };
        };
        try {
            const work = (async () => {
                const graph = await readLinkGraph(link, { signal: ac.signal });
                return saveOrThrow(link, graph, (id, o) => groupMembers(link, id, o), { force: true, signal: ac.signal });
            })();
            work.catch(() => {});   // a late rejection after the timeout is expected and ignored
            const r = await Promise.race([work, timedOut]);
            if (r.outcome === 'saved') { log.log(`[SHARE-LINK] saved copy captured ${link.link_id} duration_ms=${now() - started}`); return { outcome: OUTCOMES.SAVED }; }
            if (r.outcome === 'refused') return { outcome: OUTCOMES.FAILED, reason: 'too_large' };   // too_large already raised its own alert
            return fail(r.outcome);   // removed (empty) | inactive
        } catch (err) {
            if (err && (err.captureTimeout || ac.signal.aborted)) { log.warn?.(`[SHARE-LINK] saved copy capture timed out, pending ${link.link_id}`); return { outcome: OUTCOMES.PENDING, reason: 'timeout' }; }
            if (err && err.code === 'graph_unavailable') { log.log(`[SHARE-LINK] saved copy pending ${link.link_id}`); return { outcome: OUTCOMES.PENDING, reason: 'graph_unavailable' }; }
            return fail('error', err && err.status);
        } finally { clearTimeout(timer); }
    }

    async function remove(linkId) {
        await db.query('DELETE FROM share_link_snapshots WHERE link_id = $1', [linkId]);
    }

    /**
     * Sweep step (design 29): copies of revoked or expired links, independent of Permify tuples (every link has
     * root_node_ids = [] since S3-7). Dry run counts with the same predicate. Returns the count.
     */
    async function removeInactive({ now: at = new Date(), apply = false } = {}) {
        const where = `s.link_id = l.link_id AND (l.revoked_at IS NOT NULL OR (l.expires_at IS NOT NULL AND l.expires_at <= $1))`;
        if (!apply) {
            const { rows } = await db.query(`SELECT count(*)::int AS n FROM share_link_snapshots s JOIN share_links l ON ${where}`, [at]);
            return rows[0].n;
        }
        const r = await db.query(`DELETE FROM share_link_snapshots s USING share_links l WHERE ${where}`, [at]);
        return r.rowCount || 0;
    }

    /** Active links of snapshot_on_create_link_types whose copy is missing or older than maxAgeHours (design 30, 36.3). */
    async function staleLinkIds({ maxAgeHours = CONFIG.snapshot_refresh_max_age_hours, limit = CONFIG.snapshot_refresh_batch } = {}) {
        const { rows } = await db.query(
            `SELECT l.link_id::text AS link_id
               FROM share_links l LEFT JOIN share_link_snapshots s ON s.link_id = l.link_id
              WHERE ${ACTIVE_LINK('l')} AND l.link_type = ANY($1)
                AND (s.link_id IS NULL OR s.captured_at < now() - ($2::numeric * interval '1 hour'))
              ORDER BY s.captured_at NULLS FIRST, l.created_at LIMIT $3`,
            [CONFIG.snapshot_on_create_link_types, maxAgeHours, limit]);
        return rows.map(r => r.link_id);
    }

    /** Freshness metric for the alert (never a refusal): active links of the snapshot types with an old or missing copy. */
    async function staleSummary({ maxAgeHours = CONFIG.snapshot_max_age_hours, noCopyDays = CONFIG.snapshot_no_copy_alert_days } = {}) {
        const { rows } = await db.query(
            `SELECT l.link_id::text AS link_id, (s.link_id IS NULL) AS no_copy,
                    EXTRACT(EPOCH FROM (now() - s.captured_at)) / 3600 AS age_hours,
                    EXTRACT(EPOCH FROM (now() - l.created_at)) / 86400 AS link_age_days
               FROM share_links l LEFT JOIN share_link_snapshots s ON s.link_id = l.link_id
              WHERE ${ACTIVE_LINK('l')} AND l.link_type = ANY($1)`, [CONFIG.snapshot_on_create_link_types]);
        const noCopy = rows.filter(r => r.no_copy && Number(r.link_age_days) >= noCopyDays);
        const stale = rows.filter(r => !r.no_copy && Number(r.age_hours) > maxAgeHours);
        const oldest = stale.reduce((m, r) => Math.max(m, Number(r.age_hours)), 0);
        return { stale: stale.length, noCopy: noCopy.length, noCopyIds: noCopy.map(r => ({ link_id: r.link_id, age_days: Math.floor(Number(r.link_age_days)) })),
                 oldestAgeHours: Math.round(oldest), limitHours: maxAgeHours, total: rows.length };
    }

    /** Tell the sharer the graph is paused while someone looks at their link. At most once per window. Never throws. */
    async function notifyPaused(link, what = 'view', { hasCopy = true } = {}) {
        try {
            const key = `linkpaused:notified:${link.link_id}`;
            const first = await redis.set(key, String(now()), 'EX', CONFIG.paused_notify_minutes * 60, 'NX');
            if (first !== 'OK') return false;
            const to = await ownerEmail(link.owner_sub);
            if (!to) return false;
            const title = escapeHtml(link.title || 'your shared link');
            const r = await sendEmail({
                kind: 'link_paused',
                to,
                subject: `Someone is viewing "${link.title || 'your shared link'}" while your knowledge graph is paused`,
                html: `<p>Someone opened <b>${title}</b> (${escapeHtml(what)}) while Neo4j is paused. `
                    + (hasCopy ? 'They are seeing the saved copy; expanding and fresh details will work once you resume the database.'
                               : 'No saved copy of this link exists yet, so they cannot see it until you resume the database.') + '</p>'
                    + `<p>Manage your links: <a href="${frontendUrl}/settings/sharing">${frontendUrl}/settings/sharing</a></p>`,
            });
            log.log(`[SHARE-LINK] paused notice for ${link.link_id}: ${r.sent ? 'sent' : r.reason}`);
            return r.sent;
        } catch (err) {
            log.error('[SHARE-LINK] paused notice failed (non-fatal):', err.message);
            return false;
        }
    }

    return { readCopy, save, saveWithOutcome, captureOnCreate, remove, removeInactive, staleLinkIds, staleSummary, notifyPaused };
}

module.exports = { createLinkSnapshots, OUTCOMES, isPublic };
