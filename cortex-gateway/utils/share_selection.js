'use strict';
/**
 * What a person/group share of a view may contain (D-42 build step 2,
 * documents/security/graph-view-person-share-roots-design-2026-12-10.md). Engine-independent.
 *
 * The client sends the real node ids of a view (groupers expanded). The server never trusts that: it classifies the
 * ids with Bento /share_roots (the same rule guest links use) and
 *   - ignores synthetic grouper ids (`display_only_id_prefixes`, config/share_links.json): never sent to authorization;
 *   - refuses any other id that is not a node of this organization (foreign, deleted or mistyped): 403, as before;
 *   - drops Public/built-in ids (`everyone`): already visible to everyone;
 *   - checks only real organization items (`roots` + `covered`) with share_authz.canShareAll;
 *   - refuses an oversized request with Bento's count (413), never truncating (review B3);
 *   - when the graph is paused, falls back to the previous behaviour: canShareAll on the ids minus grouper ids.
 */
const CONFIG = require('../config/share_links.json');
const { NOTHING_TO_SHARE_ERROR } = require('./share_links');

const DISPLAY_PREFIXES = CONFIG.display_only_id_prefixes || [];
const isDisplayOnly = id => DISPLAY_PREFIXES.some(p => String(id).startsWith(p));

/** Bento's explicit refusal of an oversized id list (shared by person shares and links). */
function tooManyIds(err) {
    if (!err || err.status !== 413) return null;
    const b = err.body || {};
    return { ok: false, status: 413, count: b.count, limit: b.limit,
             error: `This view has too many items to share at once (${b.count ?? '?'}, limit ${b.limit ?? '?'}). Share a smaller view.` };
}

function createShareSelection({ bento, canShareAll, isOwner, isGraphUnavailable = () => false, log = console }) {
    async function classify({ nodeIds, userId, tenantId }) {
        const display = (nodeIds || []).filter(isDisplayOnly);
        const ids = [...new Set((nodeIds || []).filter(id => id && !isDisplayOnly(id)).map(String))];
        if (display.length) log.log(`[SHARE] ignored ${display.length} display-only id(s) (never sent to authorization)`);
        let r;
        try {
            r = await bento.shareRoots(ids, tenantId, isOwner(userId) ? userId : '');
        } catch (err) {
            const big = tooManyIds(err);
            if (big) return big;
            if (!isGraphUnavailable(err)) throw err;
            // Graph paused (expected, D-7): keep sharing possible with the previous check on the real ids.
            log.warn(`[SHARE] graph unavailable: classification skipped, ${ids.length} id(s) checked directly`);
            if (!ids.length) return { ok: false, status: 409, error: NOTHING_TO_SHARE_ERROR };
            const v = await canShareAll(ids, userId, tenantId);
            return v.ok ? { ok: true, nodeIds: ids, ignored: display.length, alreadyPublic: 0, unclassified: true } : v;
        }
        const unknown = (r.unknown || []).map(String);
        if (unknown.length) {
            log.warn(`[SHARE-AUTHZ] refused graph share: ${unknown.length} id(s) are not items of this organization`);
            return { ok: false, status: 403, error: 'Some of these items are not in your organization, so they cannot be shared.', denied: unknown };
        }
        const candidates = [...new Set([...(r.roots || []), ...(r.covered || [])].map(String))];
        const alreadyPublic = (r.everyone || []).length;
        if (!candidates.length) return { ok: false, status: 409, error: NOTHING_TO_SHARE_ERROR, ignored: display.length, alreadyPublic };
        const verdict = await canShareAll(candidates, userId, tenantId);
        if (!verdict.ok) {
            if (verdict.status === 403) log.warn(`[SHARE-AUTHZ] refused POST /api/share/graph-island nodes=${(verdict.denied || []).length}`);
            return { ...verdict, ignored: display.length, alreadyPublic };
        }
        return { ok: true, nodeIds: candidates, ignored: display.length, alreadyPublic };
    }
    return { classify };
}

module.exports = { createShareSelection, tooManyIds, isDisplayOnly };
