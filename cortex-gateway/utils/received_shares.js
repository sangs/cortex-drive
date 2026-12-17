'use strict';
/**
 * "Shared with me" (unified shares phase 2, 2026-10-29; design security/unified-shares-design-2026-10-29.md §5).
 *
 * What a signed-in user has received: active grants to them directly or through a group they belong
 * to, each listed only if they can STILL open its root right now (Bento /nodes_by_ids under their own
 * Permify allowlist), so a revoked or newly private item disappears on the next refresh.
 * Suggested questions are deterministic templates (config/suggested_questions.json): never an LLM.
 *
 * Also (design shared-with-me-view-design-2026-12-11 Rev 3/3.1): view() = the live items of ONE received grant (Open),
 * summary() = the "N new" badge count, markSeen() = clears it. One SQL (receivedSql) and one root-visibility check
 * (resolveRoots) feed list, view and summary, so the badge always equals the rows the tab shows.
 *
 * Built from injected dependencies so it can be unit-tested without a server.
 */
const { accessNodeIds, GRANT_ACCESS_COLUMNS } = require('./share_access');
const { isUndefinedTable } = require('./pg_errors');
const { asLimitError } = require('./bento_limits');
const { isFatalToolError } = require('./user_errors');
const { permGenKey, permVersionKey } = require('./access_invalidation');
const SUGGESTED = require('../config/suggested_questions.json');
const LIMITS = require('./received_shares_config');   // validated at load; nodes_by_ids_max_ids mirrors schema_guard.NODES_BY_IDS_MAX_IDS

/** Suggested questions for one shared item: templates for its node type, filled with its exact title. */
function suggestedQuestions(type, title) {
    const name = String(title || '').trim();
    if (!name) return [];
    const templates = SUGGESTED.by_type[type] || SUGGESTED.default;
    return templates.slice(0, SUGGESTED.max_per_item).map(t => t.split('{title}').join(name));
}

// Every share_grants column accessNodeIds() needs (share_access.GRANT_ACCESS_COLUMNS, incl. child_node_ids for legacy islands).
const ACCESS_COLUMNS = GRANT_ACCESS_COLUMNS.split(',').map(c => `sg.${c.trim()}`).join(', ');

// Active grants to the user or to a group they are in; never their own shares.
const receivedSql = (extraWhere = '') => `
    SELECT sg.grant_id, sg.root_node_id, sg.grant_type, COALESCE(array_length(sg.child_node_ids, 1), 1) AS node_count,
           ${ACCESS_COLUMNS},
           sg.issued_by, sg.issued_at, sg.expires_at, ra.expires_at AS assignment_expires_at, ra.assignee_type, g.name AS group_name,
           -- When this grant reached THIS user through THIS path: the latest of the share, the assignment, and (for a group share) their
           -- joining the group. A grant reaching them by two paths keeps the EARLIEST (visibleGrants).
           -- GREATEST ignores NULLs. The "N new" badge compares this, so joining a group that already had shares counts as new.
           GREATEST(sg.issued_at, ra.assigned_at,
                    CASE WHEN ra.assignee_type = 'group'
                         THEN (SELECT gm.added_at FROM group_members gm WHERE gm.group_id::text = ra.assignee_id AND gm.user_sub = $1) END) AS received_at
    FROM role_assignments ra
    JOIN share_grants sg ON ra.resource_type = 'grant' AND ra.resource_id = sg.grant_id::text
    LEFT JOIN groups g ON ra.assignee_type = 'group' AND g.group_id::text = ra.assignee_id
    WHERE ra.status = 'active' AND sg.status = 'active'
      AND (sg.expires_at IS NULL OR sg.expires_at > now())
      AND (ra.expires_at IS NULL OR ra.expires_at > now())
      AND sg.issued_by <> $1${extraWhere}
      AND ((ra.assignee_type = 'user' AND ra.assignee_id = $1)
        OR (ra.assignee_type = 'group' AND ra.assignee_id IN (SELECT group_id::text FROM group_members WHERE user_sub = $1)))
    ORDER BY sg.issued_at DESC`;
const RECEIVED_SQL = receivedSql();
// One grant, same rules (assignee directly or through a CURRENT group membership; active; unexpired at read time; not the
// caller's own share). grant_id is cast from text so a malformed id can never reach the uuid column as an error.
const RECEIVED_ONE_SQL = receivedSql(' AND sg.grant_id::text = $2');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEEN_SELECT_SQL = 'SELECT last_seen_at FROM received_shares_seen WHERE user_sub = $1 AND org_id = $2';
const SEEN_UPSERT_SQL = `INSERT INTO received_shares_seen (user_sub, org_id, last_seen_at) VALUES ($1, $2, LEAST(COALESCE($3::timestamptz, now()), now()))
                         ON CONFLICT (user_sub, org_id) DO UPDATE SET last_seen_at = GREATEST(received_shares_seen.last_seen_at, EXCLUDED.last_seen_at)`;
// perm_gen (per user) and perm_version (per tenant, as in query_cache) both change the key, so any access change makes a cached count unreachable.
const summaryKey = (userId, tenantId, gen, version) => `recv_summary:${userId}:${tenantId}:${gen}:${version}`;

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** `upTo` was present but not a timestamp. */
class InvalidSeenTimeError extends Error {}

/** The seen-table is missing (deploy order): the badge is unavailable, the tab still works. */
class SeenUnavailableError extends Error {}
/**
 * @param {object} deps
 *   db        { query(sql, params) }
 *   bento     { nodesByIds(nodeIds, tenantId, principalId), sharedView(rootIds, tenantId, principalId) } — both run under the
 *             principal's own permissions
 *   redis     optional { get, set, del }: caches the badge count (key carries perm_gen, TTL in config)
 *   userName  async (sub) → display name of the sharer (best effort)
 */
function createReceivedShares({ db, bento, userName = async () => '', log = console, redis = null }) {
    /** Resolve roots in chunks of the Bento id cap (A4-M2); roots past max_roots are left unchecked and counted. */
    async function resolveRoots(roots, tenantId, userId) {
        const checked = roots.slice(0, LIMITS.max_roots);
        const visible = new Map();
        for (let i = 0; i < checked.length; i += LIMITS.nodes_by_ids_max_ids) {
            let graph;
            try {
                graph = await bento.nodesByIds(checked.slice(i, i + LIMITS.nodes_by_ids_max_ids), tenantId, userId);
            } catch (err) { throw asLimitError(err, 'received_shares.list', log); }   // 413 is an error, never "nothing shared" 
            for (const n of (graph.nodes || [])) visible.set(n.node_id, n);
        }
        return { visible, unchecked: new Set(roots.slice(LIMITS.max_roots)) };
    }

    /** Grants reaching the user (one per grant, by the earliest-received path; ordered by issued_at, newest first) whose root they can still open, no names resolved. */
    async function visibleGrants({ userId, tenantId }) {
        const { rows } = await db.query(RECEIVED_SQL, [userId]);
        if (!rows.length) return { grants: [], visible: new Map(), unchecked: new Set(), expiries: [] };
        // One grant can reach a user twice (directly and through a group): keep the WHOLE row of the path that reached them
        // EARLIEST (its via, received_at and expiry stay together: the user had the grant from then). Expiries of EVERY row
        // are returned too, so the badge cache never outlives a dropped path's expiry.
        const byGrant = new Map();
        const expiries = [];
        for (const r of rows) {
            for (const d of [r.expires_at, r.assignment_expires_at]) if (d) expiries.push(new Date(d).getTime());
            const kept = byGrant.get(r.grant_id);
            if (!kept || new Date(r.received_at) < new Date(kept.received_at)) byGrant.set(r.grant_id, r);
        }
        const grants = [...byGrant.values()];
        const { visible, unchecked } = await resolveRoots([...new Set(grants.map(g => g.root_node_id))], tenantId, userId);
        return { grants, visible, unchecked, expiries };
    }

    /** @returns {{items, total, shown, truncated}}: total = shown + grants whose root could not be checked. */
    async function list({ userId, tenantId }) {
        const { grants, visible, unchecked } = await visibleGrants({ userId, tenantId });
        if (!grants.length) return { items: [], total: 0, shown: 0, truncated: false };
        const names = new Map();
        for (const sub of new Set(grants.map(g => g.issued_by))) {
            names.set(sub, await userName(sub).catch(() => '') || 'Someone');
        }
        const items = [];
        for (const g of grants) {
            const node = visible.get(g.root_node_id);
            if (!node) continue;   // revoked in Permify, made private, or deleted: not shown
            items.push({
                grantId: g.grant_id,
                nodeId: g.root_node_id,
                title: node.name,
                type: node.type,
                description: node.description || '',
                nodeCount: Number(g.node_count) || 1,
                sharedBy: names.get(g.issued_by),
                sharedAt: g.issued_at,
                receivedAt: g.received_at || g.issued_at,   // the badge and "seen" compare this, not sharedAt
                expiresAt: g.expires_at,
                via: g.assignee_type === 'group' ? { group: g.group_name || 'a group' } : { direct: true },
                questions: suggestedQuestions(node.type, node.name),
            });
        }
        const notChecked = grants.filter(g => unchecked.has(g.root_node_id)).length;
        if (notChecked) log.warn(`[SHARED-WITH-ME] user=${userId} ${notChecked} shared item(s) beyond max_roots=${LIMITS.max_roots} were not checked`);
        log.log(`[SHARED-WITH-ME] user=${userId} grants=${grants.length} visible=${items.length}`);
        return { items, total: items.length + notChecked, shown: items.length, truncated: notChecked > 0 };
    }

    /**
     * Open: the live items of ONE received grant (design Rev 2 B3 / Rev 3.1). Returns null (the route answers 404, always the
     * same neutral answer) when the id is not a uuid, the grant does not reach this user now (not assigned, group membership
     * gone, revoked, expired, their own share), or none of its roots is still openable by them. Otherwise
     * {grantId, title, nodes, links, shared, visible, unreadRoots, total, capped}: `shared` = ALL roots the grant covers, `visible` = how
     * many of the roots READ the caller still sees (shared - visible - unreadRoots = made private or deleted), `unreadRoots` =
     * roots not read (more than the bounded slices), `total`/`capped` = the live visible reach vs the Bento cap.
     */
    async function view({ userId, tenantId, grantId }) {
        if (!userId || typeof grantId !== 'string' || !UUID_RE.test(grantId)) return null;
        const { rows } = await db.query(RECEIVED_ONE_SQL, [userId, grantId]);
        if (!rows.length) return null;
        const grant = rows[0];
        let roots;
        try { roots = accessNodeIds(grant); } catch (err) {
            // A malformed grant record (no authz_model / empty access set) is a data problem, never a 500 to the recipient: logged, 404.
            log.error(`[SHARED-WITH-ME-VIEW] grant=${grantId} unreadable access set: ${err.message}`);
            return null;
        }
        // Roots are read in slices of the cap, in stored order. A slice with nothing visible (all revoked/private/deleted) is
        // skipped and the next one is read, up to view_max_slices (bounded), before the grant is reported as not available.
        const cap = LIMITS.view_max_nodes;
        let graph = null, read = [], visible = 0, offset = 0;
        for (let slice = 0; slice < LIMITS.view_max_slices && offset < roots.length; slice++, offset += cap) {
            read = roots.slice(offset, offset + cap);
            try {
                // ONE call as the caller's real id (never an owner mapping, AP-27).
                graph = await bento.sharedView(read, tenantId, userId);
            } catch (err) { throw asLimitError(err, 'received_shares.view', log); }
            const present = new Set(((graph && graph.nodes) || []).map(n => n.node_id));
            visible = read.filter(id => present.has(id)).length;
            if (visible > 0) break;
        }
        if (!graph || visible === 0) {
            // Same answer as a revoked grant (the list no longer shows it either). Roots left unread after the bounded slices are logged.
            const unread = Math.max(0, roots.length - offset);
            if (unread > 0) log.warn(`[SHARED-WITH-ME-VIEW] slices exhausted, unread=${unread} grant=${grantId}`);
            return null;
        }
        const nodes = graph.nodes || [];
        if (visible < read.length) {
            log.warn(`[SHARED-WITH-ME-VIEW] grant=${grantId} shared=${read.length} visible=${visible}`);
        }
        // total = the VISIBLE reach Bento reported for the slice read (never the roots asked for); more slices unread = a lower bound.
        const total = Number(graph.total ?? nodes.length);
        // Roots left unread (a legacy grant with more roots than one page) are reported as `unreadRoots`, separately from `capped`
        // (which is only "the visible reach is larger than the page"). The recipient was GRANTED those roots, so the number leaks
        // nothing (the security review accepted the `shared` count); the UI says part of the share could not be loaded here, it
        // does not claim more is visible. No probe.
        const unreadRoots = Math.max(0, roots.length - (offset + cap));
        const capped = Boolean(graph.capped) || total > cap;
        if (capped || unreadRoots) log.warn(`[SHARED-WITH-ME-VIEW] capped grant=${grantId} unread=${unreadRoots} total>=${total} limit=${cap}`);
        const rootNode = nodes.find(n => n.node_id === grant.root_node_id) || nodes.find(n => read.includes(n.node_id));
        return { grantId, title: rootNode ? rootNode.name : '', nodes, links: graph.links || [], shared: roots.length, visible, unreadRoots, total, capped };
    }

    async function lastSeen(userId, tenantId) {
        try {
            const { rows } = await db.query(SEEN_SELECT_SQL, [userId, tenantId]);
            return rows.length ? rows[0].last_seen_at : null;
        } catch (e) {
            if (isUndefinedTable(e)) throw new SeenUnavailableError('received_shares_seen is missing (migration 023 not applied)');
            throw e;
        }
    }

    /**
     * The badge: {new, total}. new = received, active, unexpired grants whose root the user can open and whose received_at (earliest
     * arrival: share, assignment or group join) is later than their last-seen time (no row: all of them). Cached per user in Redis under a key carrying perm_gen, so any
     * access change (invalidateUserAccess bumps it) makes the old count unreachable at once; the TTL bounds the rest; markSeen
     * deletes it. Cost uncached: one indexed grants query, one Bento nodes_by_ids per 200 roots, one seen-row read.
     */
    async function summary({ userId, tenantId }) {
        // Never fails the badge: migration 023 missing, or the graph paused, means "nothing new" (the tab still works).
        let seen = null, seenOk = true;
        try { seen = await lastSeen(userId, tenantId); } catch (e) {
            if (!(e instanceof SeenUnavailableError)) throw e;
            log.warn(`[SHARED-WITH-ME] summary degraded: ${e.message}`);
            seenOk = false;
        }
        // The key carries last_seen_at, so a count computed before markSeen can never be read after it (no write race).
        let key = null;
        if (redis && seenOk) {
            try {
                key = summaryKey(userId, tenantId, (await redis.get(permGenKey(userId))) || '0', (await redis.get(permVersionKey(tenantId))) || '0')
                    + `:${seen ? new Date(seen).getTime() : 0}`;
                const hit = await redis.get(key);
                if (hit) return JSON.parse(hit);
            } catch (err) { log.warn(`[SHARED-WITH-ME] summary cache read failed: ${err.message}`); key = null; }
        }
        let grants, visible, expiries;
        try { ({ grants, visible, expiries } = await visibleGrants({ userId, tenantId })); } catch (e) {
            if (isFatalToolError(e)) { log.warn(`[SHARED-WITH-ME] summary degraded: graph unavailable (${e.message})`); return { new: 0, total: 0 }; }
            throw e;
        }
        const shown = grants.filter(g => visible.has(g.root_node_id));
        const since = seen ? new Date(seen).getTime() : -Infinity;
        const result = { new: seenOk ? shown.filter(g => new Date(g.received_at || g.issued_at).getTime() > since).length : 0, total: shown.length };
        // TTL = min(config, seconds until the soonest expiry among the user's grants), so an expiring share never outlives its count.
        const ttl = Math.max(1, Math.min(LIMITS.summary_cache_ttl_seconds, ...expiries.map(t => Math.ceil((t - Date.now()) / 1000))));
        if (key) await redis.set(key, JSON.stringify(result), 'EX', ttl).catch(err => log.warn(`[SHARED-WITH-ME] summary cache write failed: ${err.message}`));
        return result;
    }

    /** Opening the tab: last-seen = now for this user and organization (identity from the verified token only). */
    async function markSeen({ userId, tenantId, upTo = null }) {
        // `upTo` = the newest receivedAt of the list the user actually loaded (a timestamp, never an identity). A share that arrived
        // between loading the list and this call stays "new". Clamped to now and never moves last-seen backwards (GREATEST in SQL).
        // Absent = now. An invalid timestamp is refused (the route answers 400), never read as "now". The clamp to now is in SQL
        // (LEAST(..., now())): one clock, the database's.
        // Normalised to canonical ISO before it reaches Postgres, so a string Date.parse accepts but timestamptz rejects
        // (e.g. a 6-digit or negative year) is a 400 here, never a 503 from the database.
        let at = null;
        if (upTo !== null && upTo !== undefined) {
            // Strict ISO-8601 with an explicit zone (Z or +hh:mm): no locale strings, no zone-less local time. Year 0000 does not
            // exist in timestamptz, so years below 1 are refused too.
            const ms = typeof upTo === 'string' && ISO_TIMESTAMP_RE.test(upTo) ? Date.parse(upTo) : NaN;
            const d = Number.isFinite(ms) ? new Date(ms) : null;
            if (!d || d.getUTCFullYear() < 1 || d.getUTCFullYear() > 9999) throw new InvalidSeenTimeError('upTo must be an ISO timestamp');
            at = d.toISOString();
        }
        try {
            await db.query(SEEN_UPSERT_SQL, [userId, tenantId, at]);
        } catch (e) {
            if (isUndefinedTable(e)) throw new SeenUnavailableError('received_shares_seen is missing (migration 023 not applied)');
            throw e;
        }
        // No cache delete needed: the summary key carries last_seen_at, so the old count is unreachable.
    }
    return { list, view, summary, markSeen };
}

module.exports = { createReceivedShares, RECEIVED_SHARES_LIMITS: LIMITS, suggestedQuestions, RECEIVED_SQL, RECEIVED_ONE_SQL,
                   SeenUnavailableError, InvalidSeenTimeError, UUID_RE };
