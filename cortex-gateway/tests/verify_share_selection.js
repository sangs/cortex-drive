'use strict';
/** D-42 step 2: what a person/group share of a view contains. node tests/verify_share_selection.js */
const assert = require('assert');
const { createShareSelection } = require('../utils/share_selection');
const { NOTHING_TO_SHARE_ERROR: NOTHING_TO_SHARE } = require('../utils/share_links');
let passed = 0; const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const quiet = { log() {}, warn() {}, error() {} };
const mk = (roots, checked = []) => createShareSelection({
    bento: { async shareRoots(ids) { if (ids.length > 200) throw Object.assign(new Error('Bento /share_roots → 413'), { status: 413, body: { count: ids.length, limit: 200 } }); return roots; } },
    canShareAll: async (ids) => { checked.push(...ids); return ids.includes('theirs') ? { ok: false, status: 403, error: 'Only the owner…', denied: ['theirs'] } : { ok: true }; },
    isOwner: u => u === 'owner', log: quiet });
(async () => {
    const checked = [];
    const r = await mk({ roots: ['bert', 'c1'], covered: ['s1'], everyone: ['pub'], unknown: [], others: [] }, checked)
        .classify({ nodeIds: ['bert', 'c1', 's1', 'pub', 'group-Section'], userId: 'owner', tenantId: 't' });
    eq([r.ok, r.nodeIds.sort(), r.ignored, r.alreadyPublic], [true, ['bert', 'c1', 's1'], 1, 1], 'real org items kept; display id ignored; public dropped');
    eq(checked.sort(), ['bert', 'c1', 's1'], 'only real org items reach the authorization check (never grouper or public ids)');
    const none = await mk({ roots: [], covered: [], everyone: ['pub'], unknown: [] }).classify({ nodeIds: ['pub', 'group-X'], userId: 'owner', tenantId: 't' });
    eq([none.ok, none.status, none.error], [false, 409, NOTHING_TO_SHARE], 'nothing from the organization: 409');
    const theirs = await mk({ roots: ['theirs'], covered: [], everyone: [], unknown: [] }).classify({ nodeIds: ['theirs'], userId: 'member', tenantId: 't' });
    eq([theirs.ok, theirs.status], [false, 403], "someone else's item: 403 from the existing check");
    const big = await mk({}).classify({ nodeIds: Array.from({ length: 250 }, (_, i) => 'n' + i), userId: 'owner', tenantId: 't' });
    eq([big.ok, big.status, /250/.test(big.error)], [false, 413, true], 'over the limit: explicit 413 with the count');
    const foreign = await mk({ roots: ['own1'], covered: [], everyone: [], unknown: ['otherOrg'] }).classify({ nodeIds: ['own1', 'otherOrg'], userId: 'owner', tenantId: 't' });
    eq([foreign.ok, foreign.status, foreign.denied], [false, 403, ['otherOrg']], 'a real id outside the organization is refused, not dropped');
    const paused = createShareSelection({ bento: { async shareRoots() { const e = new Error('paused'); e.paused = true; throw e; } },
        canShareAll: async ids => ({ ok: true }), isOwner: () => false, isGraphUnavailable: e => e.paused, log: quiet });
    const p = await paused.classify({ nodeIds: ['a', 'group-X'], userId: 'm', tenantId: 't' });
    eq([p.ok, p.nodeIds, p.unclassified], [true, ['a'], true], 'graph paused: falls back to the direct check, grouper ids still dropped');
    const ui = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'cortex-chat-ui', 'utils', 'graphConstants.ts'), 'utf8');
    const prefix = (ui.match(/GROUPER_ID_PREFIX = '([^']+)'/) || [])[1];
    eq(require('../config/share_links.json').display_only_id_prefixes.includes(prefix), true, 'gateway display-only prefixes include the UI grouper prefix (no drift)');
    console.log(`verify_share_selection: ${passed} checks passed`);
})().catch(e => { console.error('verify_share_selection FAILED:', e.message); process.exit(1); });
