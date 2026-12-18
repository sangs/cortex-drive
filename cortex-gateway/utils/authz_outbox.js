'use strict';
/**
 * Authorization outbox (D-40 step 3, security/share-records-authorization-and-expiry-design-2026-12-09.md §3.2, §3.2.1).
 *
 * A change to who may see what touches two systems: Cloud SQL (the record) and Permify (the check). No transaction
 * spans both, so writing them one after the other can leave them disagreeing. Instead the caller writes its rows AND
 * the Permify changes still to make (outbox rows) in ONE Cloud SQL transaction (enqueue(client, ops)); the relay then
 * applies unsent rows to Permify in id order with exact-match calls (AP-28) and marks them sent. A failed row stays
 * unsent and is retried; every operation is idempotent, so a retry after a partial success is harmless.
 *
 *   op: { op: 'write'|'delete', entity: {type, id}, relation, subject: {type, id, relation?}, reason, ref?, by? }
 *
 * Phase A: behind AUTHZ_OUTBOX_ENABLED (config/authz_outbox.json), off by default; writers move in phase B.
 */
const CONFIG = require('../config/authz_outbox.json');

function enabled(env = process.env) { return String(env.AUTHZ_OUTBOX_ENABLED || '').toLowerCase() === 'true'; }

function validate(o) {
    const ok = o && (o.op === 'write' || o.op === 'delete') && o.entity && o.entity.type && o.entity.id && o.relation
        && o.subject && o.subject.type && o.subject.id && o.reason;
    if (!ok) throw new Error(`authz outbox: incomplete operation ${JSON.stringify(o)}`);
    return o;
}

function createAuthzOutbox({ db, permify, log = console, cfg = CONFIG }) {
    /** Insert outbox rows using the caller's transaction client (same commit as the business rows). */
    async function enqueue(client, ops) {
        const list = (ops || []).map(validate);
        for (const o of list) {
            await client.query(
                `INSERT INTO authz_outbox (op, entity_type, entity_id, relation, subject_type, subject_id, subject_relation, reason, ref, created_by)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                [o.op, o.entity.type, String(o.entity.id), o.relation, o.subject.type, String(o.subject.id),
                 o.subject.relation || '', o.reason, o.ref || null, o.by || null]);
        }
        return list.length;
    }

    /**
     * Apply unsent rows to Permify, oldest first. Stops at the first failure so later operations never overtake an
     * earlier one on the same tuple (a revoke must not run before the grant it undoes). Returns { sent, failed }.
     */
    async function relay({ limit = cfg.relay_batch } = {}) {
        const { rows } = await db.query(
            `SELECT * FROM authz_outbox WHERE sent_at IS NULL AND abandoned_at IS NULL ORDER BY id LIMIT $1`, [limit]);
        let sent = 0;
        for (const r of rows) {
            const subject = { type: r.subject_type, id: r.subject_id, ...(r.subject_relation ? { relation: r.subject_relation } : {}) };
            try {
                if (r.op === 'write') await permify.writeTuple(r.entity_type, r.entity_id, r.relation, subject);
                else await permify.deleteTuple(r.entity_type, r.entity_id, r.relation, subject);
                await db.query('UPDATE authz_outbox SET sent_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1', [r.id]);
                sent += 1;
            } catch (err) {
                await db.query('UPDATE authz_outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1',
                    [r.id, String(err.message).slice(0, 500)]);
                log.error(`[AUTHZ-OUTBOX] row ${r.id} (${r.op} ${r.entity_type}:${r.entity_id}#${r.relation}) failed: ${err.message}`);
                return { sent, failed: 1, stoppedAt: r.id };
            }
        }
        if (sent) log.log(`[AUTHZ-OUTBOX] relayed ${sent} row(s)`);
        return { sent, failed: 0 };
    }

    /** Health for alerts: unsent count, oldest unsent age (s), rows over the attempt limit. */
    async function stats() {
        const { rows: [r] } = await db.query(
            `SELECT count(*)::int AS unsent,
                    COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::int AS oldest_unsent_s,
                    count(*) FILTER (WHERE attempts >= $1)::int AS stuck
               FROM authz_outbox WHERE sent_at IS NULL AND abandoned_at IS NULL`, [cfg.alert_attempts]);
        return { ...r, alert: r.oldest_unsent_s > cfg.alert_oldest_unsent_seconds || r.stuck > 0 };
    }

    /** Rows still waiting (oldest first), for the operator: id, operation, attempts, last error. */
    async function pending({ limit = 50 } = {}) {
        const { rows } = await db.query(
            `SELECT id, op, entity_type, entity_id, relation, subject_type, subject_id, subject_relation, reason, ref,
                    created_at, attempts, last_error
               FROM authz_outbox WHERE sent_at IS NULL AND abandoned_at IS NULL ORDER BY id LIMIT $1`, [limit]);
        return rows;
    }

    /**
     * Dead-letter ONE row after investigation (it can never succeed, e.g. it names something that no longer exists).
     * Requires who and why; the row is kept, never deleted. Returns false when the row is not pending.
     */
    async function abandon(id, { by, reason }) {
        if (!by || !reason || String(reason).trim().length < 10) throw new Error('abandon needs --by and a reason of at least 10 characters');
        const { rowCount } = await db.query(
            `UPDATE authz_outbox SET abandoned_at = now(), abandoned_by = $2, abandoned_reason = $3
              WHERE id = $1 AND sent_at IS NULL AND abandoned_at IS NULL`, [id, by, String(reason).trim()]);
        if (rowCount) log.log(`[AUTHZ-OUTBOX] row ${id} abandoned by ${by}: ${reason}`);
        return rowCount === 1;
    }

    return { enqueue, relay, stats, pending, abandon };
}

module.exports = { createAuthzOutbox, enabled, validate };
