'use strict';
/**
 * Share-tuple audit (decision D-20, 2026-11-30). READ-ONLY: lists every `shared_viewer` tuple in Permify and says
 * whether the app's records still justify it. Deletes nothing; any clean-up is a separate, owner-approved step.
 *
 *   node scripts/audit_share_tuples.js            summary + every tuple that is not expected
 *
 * Categories (expected tuples follow utils/share_access.js: an item share has ONE tuple on its root, a graph island
 * one per chosen node; a link has one per root node):
 *   expected          an active grant + active audience member (or an active link) explains it
 *   revoked_leftover  only revoked/expired grants, assignments or links explain it (access that should be gone)
 *   legacy_child      on a PART of an item share (old per-child model); inheritance from the root already covers it
 *   unreferenced      nothing in the app database mentions this node + audience
 * Prints node ids, subject ids and grant/link ids only, never emails.
 *
 * Env: PERMIFY_API_URL (+ PERMIFY_API_TOKEN), DB_HOST/DB_PORT/DB_USER/DB_PASSWORD (Cloud SQL Auth Proxy).
 */
const permify = require('../utils/permify_gateway');
const db = require('../utils/db');
const { accessNodeIds } = require('../utils/share_access');

const RELATION = 'shared_viewer';
const PAGE = 100;

async function allShareTuples() {
    const out = [];
    let token = '';
    do {
        const res = await fetch(`${process.env.PERMIFY_API_URL.replace(/\/$/, '')}/v1/tenants/${process.env.PERMIFY_TENANT_ID || 'cortex-drive'}/data/relationships/read`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(process.env.PERMIFY_API_TOKEN ? { Authorization: `Bearer ${process.env.PERMIFY_API_TOKEN}` } : {}) },
            body: JSON.stringify({ metadata: { snap_token: '' }, filter: { entity: { type: 'node', ids: [] }, relation: RELATION }, page_size: PAGE, continuous_token: token }),
        });
        if (!res.ok) throw new Error(`Permify read → ${res.status}`);
        const d = await res.json();
        for (const t of d.tuples || []) out.push({ node: t.entity.id, type: t.subject.type, id: t.subject.id });
        token = d.continuous_token || '';
    } while (token);
    return out;
}

async function main() {
    for (const n of ['PERMIFY_API_URL', 'DB_HOST']) if (!process.env[n]) throw new Error(`${n} is not set`);
    void permify;   // same config/env as the app; reads go through allShareTuples() for pagination
    const tuples = await allShareTuples();

    const { rows: grants } = await db.query(
        `SELECT grant_id::text AS grant_id, grant_type, root_node_id, child_node_ids, authz_model, access_node_ids, status,
                (expires_at IS NOT NULL AND expires_at < now()) AS expired FROM share_grants`);
    const { rows: assigns } = await db.query(
        `SELECT resource_id, assignee_type, assignee_id, status FROM role_assignments WHERE resource_type = 'grant'`);
    const { rows: links } = await db.query(
        `SELECT link_id::text AS link_id, root_node_ids, (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS active FROM share_links`);

    const grantById = new Map(grants.map(g => [g.grant_id, g]));
    const why = new Map();   // "node|type:id" → [{ kind, active, ref }]
    const note = (node, type, id, kind, active, ref) => {
        const k = `${node}|${type}:${id}`;
        if (!why.has(k)) why.set(k, []);
        why.get(k).push({ kind, active, ref });
    };
    for (const a of assigns) {
        const g = grantById.get(a.resource_id);
        if (!g) continue;
        const active = g.status === 'active' && !g.expired && a.status === 'active';
        let access = [];
        try { access = accessNodeIds(g); } catch { /* malformed grant: treated as unreferenced */ }
        for (const n of access) note(n, a.assignee_type, a.assignee_id, 'access', active, g.grant_id);
        if (g.grant_type === 'node') {
            for (const n of g.child_node_ids || []) if (!access.includes(String(n))) note(n, a.assignee_type, a.assignee_id, 'part', active, g.grant_id);
        }
    }
    for (const l of links) for (const n of l.root_node_ids || []) note(n, 'share_link', l.link_id, 'access', l.active, l.link_id);

    const counts = { expected: 0, revoked_leftover: 0, legacy_child: 0, unreferenced: 0 };
    const findings = [];
    for (const t of tuples) {
        const reasons = why.get(`${t.node}|${t.type}:${t.id}`) || [];
        let cat;
        if (reasons.some(r => r.kind === 'access' && r.active)) cat = 'expected';
        else if (reasons.some(r => r.kind === 'part')) cat = 'legacy_child';
        else if (reasons.some(r => r.kind === 'access')) cat = 'revoked_leftover';
        else cat = 'unreferenced';
        counts[cat] += 1;
        if (cat !== 'expected') findings.push({ cat, node: t.node, subject: `${t.type}:${t.id}`, refs: [...new Set(reasons.map(r => r.ref))].join(',') || '-' });
    }
    console.log(`[SHARE-AUDIT] ${tuples.length} shared_viewer tuple(s): ` + Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' '));
    for (const f of findings.sort((a, b) => a.cat.localeCompare(b.cat) || a.subject.localeCompare(b.subject))) {
        console.log(`[SHARE-AUDIT] ${f.cat.padEnd(16)} node:${f.node} ${f.subject} (grant/link ${f.refs})`);
    }
}

main().then(() => process.exit(0)).catch(e => { console.error('[SHARE-AUDIT] FAILED:', e.message); process.exit(1); });
