'use strict';
/**
 * "Shared with me": Open one received share, the badge, the 413 bound (design shared-with-me-view-design-2026-12-11,
 * Revision 3.1; Invariant 13 per user type). In-memory fakes, no network. Run: node tests/verify_shared_with_me_view.js (npm test).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createReceivedShares, RECEIVED_ONE_SQL, RECEIVED_SQL, SeenUnavailableError, RECEIVED_SHARES_LIMITS: LIMITS } = require('../utils/received_shares');
const { NodeIdsLimitError, isNodeIdsLimit, asLimitError, limitAware, readCapped, MAX_IDS } = require('../utils/bento_limits');
const { GraphUnavailableError } = require('../utils/user_errors');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; };
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const rejects = async (fn, pred, m) => { try { await fn(); } catch (e) { assert.ok(pred(e), `${m}: wrong error ${e && e.message}`); passed++; return; } assert.fail(`${m}: did not throw`); };
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const G = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', G2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', GI = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FUTURE = new Date(Date.now() + 86400000), PAST = new Date(Date.now() - 1000);

/** A database that applies the RECEIVED rules the SQL states: assignee (user or CURRENT group member), active, unexpired, not own. */
function world() {
    const w = {
        grants: [
            { grant_id: G, root_node_id: 'doc', grant_type: 'node', authz_model: 'legacy', access_node_ids: null, child_node_ids: ['s1', 's2'],
              issued_by: 'alice', issued_at: '2026-12-10T00:00:00Z', expires_at: null, status: 'active' },
            { grant_id: G2, root_node_id: 'proj', grant_type: 'node', authz_model: 'legacy', access_node_ids: null, child_node_ids: [],
              issued_by: 'alice', issued_at: '2026-12-01T00:00:00Z', expires_at: null, status: 'active' },
            { grant_id: GI, root_node_id: 'iA', grant_type: 'graph_island', authz_model: 'legacy', access_node_ids: null, child_node_ids: ['iA', 'iB'],
              issued_by: 'alice', issued_at: '2026-12-11T00:00:00Z', expires_at: null, status: 'active' },
        ],
        assignments: [   // [grant, type, id]
            [G, 'user', 'member'], [G2, 'group', 'grp'], [GI, 'user', 'member'],
        ],
        groupMembers: [['grp', 'member']],
        seen: new Map(), queries: [], missingSeen: false, seenWrites: [],
        shared: null, sharedCalls: [],
    };
    w.db = {
        async query(sql, params) {
            w.queries.push([sql, params]);
            if (sql.startsWith('SELECT last_seen_at')) {
                if (w.missingSeen) throw Object.assign(new Error('no table'), { code: '42P01' });
                const v = w.seen.get(`${params[0]}|${params[1]}`);
                return { rows: v ? [{ last_seen_at: v }] : [] };
            }
            if (sql.includes('INSERT INTO received_shares_seen')) {
                if (w.missingSeen) throw Object.assign(new Error('no table'), { code: '42P01' });
                w.seenWrites.push(params); w.seen.set(`${params[0]}|${params[1]}`, new Date().toISOString()); return { rows: [] };
            }
            const [user, one] = params;
            const rows = [];
            for (const g of w.grants) {
                if (one && g.grant_id !== one) continue;
                if (g.status !== 'active' || (g.expires_at && new Date(g.expires_at) <= new Date()) || g.issued_by === user) continue;
                for (const [gid, type, id] of w.assignments) {
                    if (gid !== g.grant_id) continue;
                    const reaches = type === 'user' ? id === user : w.groupMembers.some(([grp, sub]) => grp === id && sub === user);
                    if (reaches) rows.push({ ...g, assignee_type: type, group_name: type === 'group' ? 'Core' : null, node_count: 3 });
                }
            }
            return { rows };
        },
    };
    w.bento = {
        async nodesByIds(ids) { return { nodes: ids.filter(i => (w.openable || ['doc', 'proj', 'iA', 'iB']).includes(i)).map(i => ({ node_id: i, name: i.toUpperCase(), type: 'Project' })) }; },
        async sharedView(roots, tenant, principal) {
            w.sharedCalls.push({ roots, tenant, principal });
            if (w.sharedError) throw w.sharedError;
            return w.shared || { nodes: roots.map(i => ({ node_id: i, name: i })), links: [], total: roots.length, capped: false };
        },
    };
    w.logs = { warn: [], error: [] };
    w.log = { log() {}, warn: m => w.logs.warn.push(m), error: m => w.logs.error.push(m) };
    w.redisData = new Map();
    w.redis = {
        async get(k) { return w.redisData.get(k) ?? null; },
        async set(k, v) { w.redisData.set(k, v); return 'OK'; },
        async del(k) { w.redisData.delete(k); return 1; },
    };
    w.make = (opts = {}) => createReceivedShares({ db: w.db, bento: w.bento, log: w.log, userName: async () => 'Alice', ...opts });
    return w;
}

(async () => {
    // ── SQL shape: one function, two readers ─────────────────────────────────────────────────
    eq(RECEIVED_ONE_SQL.replace(' AND sg.grant_id::text = $2', ''), RECEIVED_SQL, 'view uses the list SQL plus ONLY a grant filter');
    ok(/sg\.grant_id::text = \$2/.test(RECEIVED_ONE_SQL) && /sg\.issued_by <> \$1/.test(RECEIVED_ONE_SQL), 'grant filter + issuer excluded');
    ok(/sg\.expires_at > now\(\)/.test(RECEIVED_ONE_SQL) && /group_members WHERE user_sub = \$1/.test(RECEIVED_ONE_SQL), 'expiry at read time; CURRENT group membership');

    // ── View: per user type ──────────────────────────────────────────────────────────────────
    {
        const w = world(); const s = w.make();
        eq(await s.view({ userId: 'member', tenantId: 'org', grantId: 'not-a-uuid' }), null, 'malformed grant id: 404 before any query');
        eq(w.queries.length, 0, '...and no query ran');
        eq(await s.view({ userId: 'member', tenantId: 'org', grantId: "' OR 1=1 --" }), null, 'injection-shaped id: 404');

        // member, direct grant: a node grant opens its ROOT; Bento expands the parts as the caller
        const v = await s.view({ userId: 'member', tenantId: 'org', grantId: G });
        eq(w.sharedCalls[0], { roots: ['doc'], tenant: 'org', principal: 'member' }, "node grant: root only goes to Bento, as the caller's real id (AP-27)");
        eq([v.shared, v.visible, v.total, v.capped], [1, 1, 1, false], 'counts');
        // graph_island: the listed nodes
        await s.view({ userId: 'member', tenantId: 'org', grantId: GI });
        eq(w.sharedCalls[1].roots, ['iA', 'iB'], 'graph_island grant: its access nodes (accessNodeIds)');

        // group grant, then the member is removed from the group: 404 at once
        ok(await s.view({ userId: 'member', tenantId: 'org', grantId: G2 }), 'group grant opens for a current member');
        w.groupMembers = [];
        eq(await s.view({ userId: 'member', tenantId: 'org', grantId: G2 }), null, 'group member removed: 404 at once');

        // IDOR: another user's grant id; org admin has no override; the issuer's own share
        eq(await s.view({ userId: 'bob', tenantId: 'org', grantId: G }), null, 'user B asks for user A\'s grant: 404');
        eq(await s.view({ userId: 'org-admin', tenantId: 'org', grantId: G }), null, 'org admin: no admin override, 404');
        eq(await s.view({ userId: 'alice', tenantId: 'org', grantId: G }), null, 'the issuer\'s own grant is under "Shared by me": 404');
        eq(await s.view({ userId: 'member', tenantId: 'org', grantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }), null, 'no such grant: 404');

        // expired before the sweep / revoked
        w.grants[0].expires_at = PAST;
        eq(await s.view({ userId: 'member', tenantId: 'org', grantId: G }), null, 'expired: 404 before the sweep runs');
        w.grants[0].expires_at = FUTURE; w.grants[0].status = 'revoked';
        eq(await s.view({ userId: 'member', tenantId: 'org', grantId: G }), null, 'revoked: 404');
        w.grants[0].status = 'active';
    }
    {   // private / deleted items: not returned, gap logged; a hidden root: 404
        const w = world(); const s = w.make();
        w.shared = { nodes: [{ node_id: 'iA', name: 'A' }], links: [], total: 1, capped: false };   // iB made private or deleted
        const v = await s.view({ userId: 'member', tenantId: 'org', grantId: GI });
        eq([v.shared, v.visible, v.nodes.length], [2, 1, 1], 'a private or deleted item is not returned and counts in shared - visible');
        ok(w.logs.warn.some(m => m.startsWith('[SHARED-WITH-ME-VIEW] grant=' + GI + ' shared=2 visible=1')), 'the gap is logged for the alert');
        w.shared = { nodes: [{ node_id: 'sec', name: 'part only' }], links: [], total: 1, capped: false };   // root hidden, a part visible
        eq(await s.view({ userId: 'member', tenantId: 'org', grantId: G }), null, 'root no longer openable: 404 (same as the list)');
    }
    {   // cap + total, and a Bento 413
        const w = world(); const s = w.make();
        w.shared = { nodes: [{ node_id: 'doc', name: 'D' }], links: [], total: LIMITS.view_max_nodes + 740, capped: true };
        const v = await s.view({ userId: 'member', tenantId: 'org', grantId: G });
        eq([v.capped, v.total], [true, LIMITS.view_max_nodes + 740], 'over the cap: first page + total, capped true');
        ok(w.logs.warn.some(m => m.startsWith('[SHARED-WITH-ME-VIEW] capped')), 'capped is logged');
        w.sharedError = Object.assign(new Error('Bento /shared_view → 413'), { status: 413, body: { count: 201, limit: 200 } });
        await rejects(() => s.view({ userId: 'member', tenantId: 'org', grantId: G }), isNodeIdsLimit, 'Bento 413 on view is an error, not an empty view');
        ok(w.logs.error.some(m => m.startsWith('[NODES-BY-IDS] 413 caller=received_shares.view')), '413 logged with the caller');
    }
    {   // list: a 413 is an error, never "nothing shared"
        const w = world(); w.bento.nodesByIds = async () => { throw Object.assign(new Error('x'), { status: 413, body: { count: 300, limit: 200 } }); };
        await rejects(() => w.make().list({ userId: 'member', tenantId: 'org' }), isNodeIdsLimit, 'list: Bento 413 surfaces');
    }

    // ── Badge: summary + seen ────────────────────────────────────────────────────────────────
    {
        const w = world(); const s = w.make();
        eq(await s.summary({ userId: 'member', tenantId: 'org' }), { new: 3, total: 3 }, 'no seen row: every active received grant is new');
        eq(await s.summary({ userId: 'alice', tenantId: 'org' }), { new: 0, total: 0 }, 'the issuer sees none of their own');
        w.seen.set('member|org', '2026-12-05T00:00:00Z');
        eq(await s.summary({ userId: 'member', tenantId: 'org' }), { new: 2, total: 3 }, 'only grants issued after last-seen are new');
        w.openable = ['proj', 'iA', 'iB'];   // doc's root is hidden now
        eq(await s.summary({ userId: 'member', tenantId: 'org' }), { new: 1, total: 2 }, 'a hidden root is not counted: the badge equals the tab rows');
        eq((await s.list({ userId: 'member', tenantId: 'org' })).items.length, 2, '...the tab shows the same two rows');
        // the seen row is keyed by the caller; a second user in the same browser has their own
        await s.markSeen({ userId: 'member', tenantId: 'org' });
        eq(w.seenWrites, [['member', 'org']], 'markSeen writes only the caller\'s (user, org) row');
        ok(!w.seen.has('bob|org'), 'another user\'s row is untouched');
        eq(await s.summary({ userId: 'member', tenantId: 'org' }), { new: 0, total: 2 }, 'badge clears after opening the tab');
        eq(await s.summary({ userId: 'bob', tenantId: 'org' }), { new: 0, total: 0 }, 'second user has their own badge');
        ok(RECEIVED_SHARES_LIMITS_OK(), 'config');
    }
    function RECEIVED_SHARES_LIMITS_OK() { return LIMITS.summary_cache_ttl_seconds > 0 && LIMITS.view_max_nodes > 0; }
    {   // cache: per user, key carries perm_gen AND last_seen_at (no markSeen race), TTL clamped to the soonest expiry
        const w = world(); const s = w.make({ redis: w.redis });
        w.redisData.set('perm_gen:member', '4');
        await s.summary({ userId: 'member', tenantId: 'org' });
        ok(w.redisData.has('recv_summary:member:org:4:0'), 'count cached under perm_gen and (no row) last_seen 0');
        const before = w.queries.length;
        await s.summary({ userId: 'member', tenantId: 'org' });
        ok(w.queries.length === before + 1 && w.queries[before][0].startsWith('SELECT last_seen_at'), 'second call: only the seen-row read, count from cache');
        w.redisData.set('perm_gen:member', '5');   // invalidateUserAccess bumped it
        await s.summary({ userId: 'member', tenantId: 'org' });
        ok(w.redisData.has('recv_summary:member:org:5:0'), 'access change: the old count is unreachable, recomputed');
        await s.markSeen({ userId: 'member', tenantId: 'org' });
        const seenMs = new Date(w.seen.get('member|org')).getTime();
        eq((await s.summary({ userId: 'member', tenantId: 'org' })).new, 0, 'after markSeen a pre-markSeen cached count is never served');
        ok(w.redisData.has(`recv_summary:member:org:5:${seenMs}`), 'new key carries the new last_seen_at');
        const w2 = world(); w2.redis.get = async () => { throw new Error('redis down'); };
        eq((await w2.make({ redis: w2.redis }).summary({ userId: 'member', tenantId: 'org' })).total, 3, 'redis down: computed uncached, never an error');
        // TTL clamp
        const w3 = world(); const ttls = [];
        w3.redis.set = async (k, v, mode, ttl) => { ttls.push(ttl); return 'OK'; };
        await w3.make({ redis: w3.redis }).summary({ userId: 'member', tenantId: 'org' });
        eq(ttls, [LIMITS.summary_cache_ttl_seconds], 'no expiring grant: config TTL');
        w3.grants[0].expires_at = new Date(Date.now() + 10000);
        await w3.make({ redis: w3.redis }).summary({ userId: 'member', tenantId: 'org' });
        ok(ttls[1] <= 10 && ttls[1] >= 1, 'TTL = seconds until the soonest expiry when sooner than config');
        const w4 = world(); w4.redis.set = async () => { throw new Error('write failed'); };
        await w4.make({ redis: w4.redis }).summary({ userId: 'member', tenantId: 'org' });
        ok(w4.logs.warn.some(m => m.includes('summary cache write failed')), 'cache write failure is logged');
    }
    {   // migration 023 not applied: the badge degrades to {new:0,total}, markSeen reports it, the tab still works
        const w = world(); w.missingSeen = true; const s = w.make();
        eq(await s.summary({ userId: 'member', tenantId: 'org' }), { new: 0, total: 3 }, 'summary without the table: nothing new, no error');
        await rejects(() => s.markSeen({ userId: 'member', tenantId: 'org' }), e => e instanceof SeenUnavailableError, 'seen without the table');
        eq((await s.list({ userId: 'member', tenantId: 'org' })).items.length, 3, 'the tab itself still works');
        const w2 = world(); w2.bento.nodesByIds = async () => { throw new GraphUnavailableError('paused'); };
        eq(await w2.make().summary({ userId: 'member', tenantId: 'org' }), { new: 0, total: 0 }, 'graph paused: {0,0}, never a failure');
    }
    {   // The reader rule: send at most the cap (first ids, stable order), never 413, report total + capped
        const py = read('../src/mcp_server/schema_guard.py');
        const num = name => { let v = new RegExp(`^${name}\\s*=\\s*(\\w+)`, 'm').exec(py)[1]; return /^\d+$/.test(v) ? Number(v) : num(v); };
        eq(LIMITS.nodes_by_ids_max_ids, num('NODES_BY_IDS_MAX_IDS'), 'config mirrors schema_guard.NODES_BY_IDS_MAX_IDS (resolved)');
        eq(LIMITS.view_max_nodes, num('SHARED_VIEW_MAX_NODES'), 'config mirrors schema_guard.SHARED_VIEW_MAX_NODES');
        eq(MAX_IDS, LIMITS.nodes_by_ids_max_ids, 'readCapped uses the same value');
        const quiet = { warn() {} };
        const sent = [];
        const read2 = async ids => { sent.push(ids.length); return { nodes: ids.slice(0, 3).map(i => ({ node_id: i })), links: [{ source: 'a', target: 'b', type: 'T' }] }; };
        const ids = Array.from({ length: MAX_IDS + 40 }, (_, i) => `n${i}`);
        const g = await readCapped(read2, ids, MAX_IDS, quiet);
        eq([sent, g.nodes.length, g.links.length], [[MAX_IDS], 3, 1], 'above the cap: ONE call with the first 500, links kept');
        eq([g.total, g.requested, g.capped], [3, MAX_IDS + 40, false], 'total = what the reader could see (never the ids requested); a SHORT page is not reported as capped (a guest must not learn hidden nodes exist)');
        const full = await readCapped(async b => ({ nodes: b.map(i => ({ node_id: i })), links: [] }), ids, MAX_IDS, quiet);
        eq([full.nodes.length, full.capped, full.total], [MAX_IDS, true, MAX_IDS], 'a FULL page with ids left unread: capped, total is the visible count read (a lower bound)');
        eq((await readCapped(async () => ({ nodes: [{ node_id: 'a' }], total: null }), ['a'], MAX_IDS, quiet)).total, 1, 'a null total falls back to the nodes returned');
        const small = await readCapped(async b => ({ nodes: [{ node_id: b[0] }] }), ['a', 'b', 'a'], MAX_IDS, quiet);
        eq([small.total, small.capped, small.requested], [1, false, 2], 'not capped: total = visible nodes returned, not the 2 ids asked for (some may be hidden)');
        const withTotal = await readCapped(async () => ({ nodes: [], total: 41 }), ['a'], MAX_IDS, quiet);
        eq(withTotal.total, 41, 'a reader-reported visible total is kept');
        eq([g.overCap, small.overCap], [true, false], 'overCap reports that ids were left unread, whatever the page size');
        ok(!/received_shares\.json/.test(read('utils/received_shares.js')) && !/received_shares\.json/.test(read('utils/bento_limits.js')), 'one validated config loader (received_shares_config.js)');
        // received view: capped roots read as slices; an all-hidden first slice is skipped (bounded) before "not available"
        const w = world();
        const seenCalls = [];
        const CAP = LIMITS.view_max_nodes;
        w.grants[2].child_node_ids = Array.from({ length: CAP + 20 }, (_, i) => `i${i}`); w.grants[2].root_node_id = 'i0';
        w.bento.sharedView = async roots => { seenCalls.push(roots.length); return { nodes: roots.map(i => ({ node_id: i, name: i })), links: [], total: roots.length, capped: false }; };
        const v = await w.make().view({ userId: 'member', tenantId: 'org', grantId: GI });
        eq([seenCalls, v.shared, v.visible, v.capped, v.total], [[CAP], CAP, CAP, true, CAP], '>500 roots: first slice read, capped true, total = visible reach read (a lower bound)');
        seenCalls.length = 0;
        w.bento.sharedView = async roots => { seenCalls.push(roots[0]); return roots[0] === 'i0' ? { nodes: [], links: [], total: 0 } : { nodes: roots.map(i => ({ node_id: i, name: i })), links: [], total: roots.length }; };
        const v2 = await w.make().view({ userId: 'member', tenantId: 'org', grantId: GI });
        eq([seenCalls, v2.visible, v2.capped], [['i0', `i${CAP}`], 20, false], 'first slice all hidden: the next slice is read before giving up');
        ok(!w.logs.warn.some(m => m.includes('slices exhausted')), 'no exhaustion log when something was found');
        w.bento.sharedView = async () => ({ nodes: [], links: [], total: 0 });
        seenCalls.length = 0;
        eq(await w.make().view({ userId: 'member', tenantId: 'org', grantId: GI }), null, 'nothing visible in any slice: not available');
        w.logs.warn.length = 0;
        w.grants[2].child_node_ids = Array.from({ length: CAP * LIMITS.view_max_slices + 10 }, (_, i) => `i${i}`);
        await w.make().view({ userId: 'member', tenantId: 'org', grantId: GI });
        ok(w.logs.warn.some(m => m === `[SHARED-WITH-ME-VIEW] slices exhausted, unread=10 grant=${GI}`), 'bounded slices exhausted: unread roots logged before returning null');
        ok(LIMITS.view_max_slices >= 2, 'slice bound configured');
        // unread roots: reported only when the page is full or an unread root is visible to the recipient
        const w5 = world(); const probes = [];
        w5.grants[2].child_node_ids = Array.from({ length: CAP + 20 }, (_, i) => `i${i}`); w5.grants[2].root_node_id = 'i0';
        w5.bento.sharedView = async roots => ({ nodes: roots.slice(0, 5).map(i => ({ node_id: i, name: i })), links: [], total: 5, capped: false });   // a SHORT page
        w5.bento.nodesByIds = async ids => { probes.push(ids.length); return { nodes: [] }; };
        const hidden = await w5.make().view({ userId: 'member', tenantId: 'org', grantId: GI });
        eq([hidden.capped, probes], [false, [20]], 'short page and every unread root hidden: no hint (one bounded probe)');
        w5.bento.nodesByIds = async ids => ({ nodes: [{ node_id: ids[0], name: 'x' }] });
        eq((await w5.make().view({ userId: 'member', tenantId: 'org', grantId: GI })).capped, true, 'short page but an unread root is visible: capped');
        w5.bento.sharedView = async roots => ({ nodes: roots.map(i => ({ node_id: i, name: i })), links: [], total: roots.length, capped: false });
        w5.bento.nodesByIds = async () => { throw new Error('no probe when the page is full'); };
        eq((await w5.make().view({ userId: 'member', tenantId: 'org', grantId: GI })).capped, true, 'full page with unread roots: capped, no probe');
        const index = read('index.js');
        ok(/readCapped\(ids => bentoPost\('\/nodes_by_ids'/.test(index), 'every gateway nodes_by_ids reader goes through readCapped (transfers, links, lists)');
        ok(!/readInBatches/.test(index) && !/readInBatches/.test(read('utils/bento_limits.js')), 'no batch merging anywhere');
        ok(/This view is too large to show in full/.test(index), 'guest view/expand wording');
        ok(/capped: g\.overCap === true/.test(read('utils/transfers.js')), 'transfers.graph returns total/capped');
        ok(/r\.graph\.capped \? \{ capped: true \}/.test(index) && !/total: r\.graph\.total/.test(index), 'link view meta carries capped only, never a total (guests must not learn counts they cannot see)');
        ok(/wasCapped/.test(read('utils/link_snapshots.js')), 'saved copies keep the capped flag');
        ok(/readCapped/.test(read('scripts/migrate_graph_share_links.js')), 'migration script uses readCapped');
        ok(/g\.overCap === true \? g\.requested/.test(read('utils/transfers.js')), 'transfers: the steward\'s own list reports the cut and requested');
        const mig = read('scripts/migrate_graph_share_links.js');
        ok(/g\.overCap \? ` PARTIALLY CHECKED \(first \$\{MAX_IDS\} of \$\{g\.requested\}\)`/.test(mig) && !/g\.requested > g\.nodes\.length/.test(mig), 'migrate verify: PARTIALLY CHECKED only on a real cut (overCap)');
        ok(/NOT CHECKED, sent .*Bento limit .*config drift/.test(mig) && /limitAware/.test(mig), 'migrate verify: NOT CHECKED names what was sent, the limit and config drift');
    }
    {   // summary degrade paths are logged
        const w = world(); w.missingSeen = true; await w.make().summary({ userId: 'member', tenantId: 'org' });
        ok(w.logs.warn.some(m => m.includes('summary degraded')), 'missing 023 logged');
        const w2 = world(); w2.bento.nodesByIds = async () => { throw new GraphUnavailableError('paused'); };
        await w2.make().summary({ userId: 'member', tenantId: 'org' });
        ok(w2.logs.warn.some(m => m.includes('summary degraded: graph unavailable')), 'graph paused logged');
    }

    // ── 413 module + every nodes_by_ids caller ───────────────────────────────────────────────
    {
        const quiet = { error() {} };
        const e = Object.assign(new Error('Bento /nodes_by_ids → 413'), { status: 413, body: { count: 201, limit: 200 } });
        const t = asLimitError(e, 'x', quiet);
        ok(t instanceof NodeIdsLimitError && t.status === 413 && t.count === 201 && t.limit === 200, '413 becomes NodeIdsLimitError with count and limit');
        const other = Object.assign(new Error('boom'), { status: 500 });
        eq(asLimitError(other, 'x', quiet), other, 'other errors pass through unchanged');
        eq(asLimitError(t, 'second', quiet), t, 'an existing limit error is not re-wrapped (first caller kept)');
        await rejects(() => limitAware(async () => { throw e; }, 'y', quiet)(), isNodeIdsLimit, 'limitAware converts');
        eq(await limitAware(async a => a + 1, 'y', quiet)(1), 2, 'limitAware passes results through');
    }
    {
        const index = read('index.js');
        const direct = [...index.matchAll(/bentoPost\('\/nodes_by_ids'/g)].length;
        eq(direct, 1, 'index.js reads /nodes_by_ids in ONE place (the 413-aware wrapper)');
        for (const caller of ['share_links', 'transfers', 'received_shares']) {
            ok(new RegExp(`bentoNodesByIds\\('${caller}'`).test(index), `index.js caller ${caller} goes through the wrapper`);
        }
        ok(/transferRoute[\s\S]{0,600}isNodeIdsLimit\(err\)\) return res\.status\(413\)/.test(index), 'transfers route answers 413 with a clear message');
        ok(/app\.get\('\/api\/share\/graph-link\/:token'[\s\S]{0,2600}isNodeIdsLimit\(err\)\) return res\.status\(413\)/.test(index), 'link view answers 413');
        ok(/graph-link\/expand\]'[\s\S]{0,0}/.test(index) && /isNodeIdsLimit\(err\)\) return res\.status\(413\)[\s\S]{0,200}graph-link\/expand/.test(index), 'link expand answers 413');
        ok(/PARTIALLY CHECKED \(first/.test(read('scripts/migrate_graph_share_links.js')), 'migration script reports a partial check');
        ok(/'\/shared_view'/.test(index), 'sharedView reads Bento /shared_view');
        // Python limit mirrored: view cap
        const py = read('../src/mcp_server/schema_guard.py');
        eq(LIMITS.view_max_nodes, Number(/^SHARED_VIEW_MAX_NODES\s*=\s*(\d+)/m.exec(py)[1]), 'config mirrors schema_guard.SHARED_VIEW_MAX_NODES');

        // routes: behind authMiddleware, uncached, guests refused, identity from the gateway only
        for (const r of ['/api/share/received', '/api/share/received/summary', '/api/share/received/:grantId/view']) {
            ok(new RegExp(`app\\.get\\('${r.replace(/[/:]/g, m => '\\' + m)}', authMiddleware, noStore,`).test(index), `${r}: authMiddleware + no-store`);
        }
        ok(/app\.post\('\/api\/share\/received\/seen', authMiddleware, noStore,/.test(index), 'seen: authMiddleware + no-store');
        const block = index.slice(index.indexOf("app.get('/api/share/received'"), index.indexOf("app.get('/api/share/graph-links'"));
        ok(!/req\.body|req\.query/.test(block), 'the shared-with-me routes read no body and no query (the seen write takes no body)');
        ok((block.match(/req\.guestAuth === true/g) || []).length === 4, 'every route refuses/empties guests');
        ok(/markSeen\(\{ userId: req\.headers\['x-user-id'\], tenantId: req\.headers\['x-tenant-id'\] \}\)/.test(block), 'seen: verified identity only (AP-23)');
        ok(/grantId: req\.params\.grantId/.test(block) && /status\(404\)\.json\(\{ error: 'This share is not available'/.test(block), 'view: neutral 404');
        // no dashboard sidebar mount
        ok(!/SharedWithMe/.test(read('../cortex-chat-ui/app/dashboard/page.tsx')), 'dashboard has no SharedWithMe import or mount');
        ok(!/openSharedItem/.test(read('../cortex-chat-ui/app/dashboard/page.tsx')), 'dashboard has no openSharedItem (title lookup)');
        ok(/received_shares_seen/.test(read('utils/offboarding.js')), 'offboarding deletes the seen row');
        ok(/CREATE TABLE IF NOT EXISTS received_shares_seen/.test(read('../scripts/migrations/023_received_shares_seen.sql')), 'migration 023 present, idempotent');
    }
    console.log(`verify_shared_with_me_view: ${passed} checks passed`);
})().catch(err => { console.error('FAIL:', err.stack || err.message); process.exit(1); });
