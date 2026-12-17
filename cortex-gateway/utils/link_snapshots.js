'use strict';
/**
 * Saved copy of a share link's view, served while Neo4j is paused (guest-access design 2026-12-01 §5; D-21).
 * Neo4j pausing is expected (D-7); a link must stay usable. Everything here is Cloud SQL + Redis, both up while the
 * graph is paused.
 *
 * - save(): after a LIVE view, at most every snapshot_refresh_minutes, store { nodes, links } and grouper members
 *   exactly as the link saw them (already guest-filtered by Bento: never notes, S2-98 fields only).
 * - load(): the copy for a link, or null.
 * - remove(): on revoke (and the row also goes with the link, ON DELETE CASCADE): never outlives the link (AP-31).
 * - notifyPaused(): one email to the sharer per link per paused_notify_minutes (Redis SET NX EX), never to the guest.
 *
 * Built from injected dependencies so it can be unit-tested without a server.
 */
const CONFIG = require('../config/share_links.json');
const PUBLIC_TIERS = new Set(CONFIG.link_visible_tiers || []);
const isPublic = n => Boolean(n && PUBLIC_TIERS.has(n.tier));   // missing tier = not public (fail closed)

function createLinkSnapshots({ db, redis, ownerEmail, sendEmail, escapeHtml, frontendUrl, log = console, now = () => Date.now() }) {
    async function load(linkId) {
        const { rows } = await db.query('SELECT graph, members, node_count, captured_at FROM share_link_snapshots WHERE link_id = $1', [linkId]);
        return rows[0] || null;
    }

    async function isFresh(linkId) {
        const { rows } = await db.query('SELECT captured_at FROM share_link_snapshots WHERE link_id = $1', [linkId]);
        if (!rows.length) return false;
        return now() - new Date(rows[0].captured_at).getTime() < CONFIG.snapshot_refresh_minutes * 60000;
    }

    /** Store the live view. membersFor(nodeId) → members as the link (only grouper types). Never throws. */
    async function save(link, graph, membersFor) {
        try {
            if (!graph || !Array.isArray(graph.nodes) || !graph.nodes.length) return false;
            if (await isFresh(link.link_id)) return false;
            // S3-7 §1.3 step 3 (defense in depth; the MCP rule is primary): keep public-tier nodes and members only.
            const wasCapped = graph.capped === true;
            const kept = graph.nodes.filter(isPublic);
            if (kept.length < graph.nodes.length) (log.warn || log.log)(`[SHARE-LINK] saved copy ${link.link_id}: dropped ${graph.nodes.length - kept.length} non-public node(s)`);
            if (!kept.length) return false;
            const keptIds = new Set(kept.map(n => n.id));
            graph = { nodes: kept, links: (graph.links || []).filter(l => keptIds.has(l.source) && keptIds.has(l.target)), ...(wasCapped ? { capped: true } : {}) };
            const members = {};
            for (const n of graph.nodes) {
                if (!(CONFIG.snapshot_member_types || []).includes(n.type) || !n.node_id) continue;
                const m = (await membersFor(n.node_id)).filter(isPublic);
                if (m.length) members[n.node_id] = m;
            }
            await db.query(
                `INSERT INTO share_link_snapshots (link_id, graph, members, node_count, captured_at)
                 VALUES ($1, $2, $3, $4, now())
                 ON CONFLICT (link_id) DO UPDATE SET graph = EXCLUDED.graph, members = EXCLUDED.members,
                                                     node_count = EXCLUDED.node_count, captured_at = now()`,
                [link.link_id, JSON.stringify({ nodes: graph.nodes, links: graph.links || [], ...(graph.capped ? { capped: true } : {}) }), JSON.stringify(members), graph.nodes.length]);
            log.log(`[SHARE-LINK] saved copy ${link.link_id} nodes=${graph.nodes.length} groupers=${Object.keys(members).length}`);
            return true;
        } catch (err) {
            log.error('[SHARE-LINK] saving the copy failed (non-fatal):', err.message);
            return false;
        }
    }

    async function remove(linkId) {
        await db.query('DELETE FROM share_link_snapshots WHERE link_id = $1', [linkId]);
    }

    /** Tell the sharer the graph is paused while someone looks at their link. At most once per window. Never throws. */
    async function notifyPaused(link, what = 'view') {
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
                html: `<p>Someone opened <b>${title}</b> (${escapeHtml(what)}) while Neo4j is paused. They are seeing the saved copy; `
                    + 'expanding and fresh details will work once you resume the database.</p>'
                    + `<p>Manage your links: <a href="${frontendUrl}/settings/sharing">${frontendUrl}/settings/sharing</a></p>`,
            });
            log.log(`[SHARE-LINK] paused notice for ${link.link_id}: ${r.sent ? 'sent' : r.reason}`);
            return r.sent;
        } catch (err) {
            log.error('[SHARE-LINK] paused notice failed (non-fatal):', err.message);
            return false;
        }
    }

    return { load, save, remove, notifyPaused };
}

module.exports = { createLinkSnapshots };
