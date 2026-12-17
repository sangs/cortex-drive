'use strict';
/**
 * "Graph paused" marker, pause confirmation and /status probe (D-109 option C; guest-grouped design 38.2, 38.4, 38.11).
 * Neo4j pausing is expected (D-7); while it is paused every guest link read would wait for a timeout. The marker lets later
 * visitors go straight to the saved copy. One module owns the three Redis keys and the single-flight rules:
 *
 *   graph_paused:{env}:{graph_instance}          the marker. Holds no link or tenant data. TTL graph_paused_ttl_seconds.
 *   graph_confirm_lock:{env}:{graph_instance}    SET NX, TTL >= confirm_deadline_seconds: one confirmation at a time, fleet-wide.
 *   graph_probe_lock:{env}:{graph_instance}      SET NX, TTL = probe_deadline_seconds: one real probe per deadline, fleet-wide.
 *
 * SET only when Bento said "unavailable" (or a bare timeout) AND the bounded health check (checkGraphHealth, MCP /health ->
 * connection_check) says Neo4j is DOWN. Never on a timeout alone (a cold Bento looks like a pause), never by a guest, never
 * on "unknown". REMOVED by the probe (a real read succeeded), by the TTL, or by Redis being unavailable (= no marker).
 * REFRESHED (TTL only) by a probe that gets Bento's named 503 again; a probe timeout or any other failure does not refresh.
 * Redis down, unknown graph_instance, or an unreadable Bento /health: no marker and no lock, reads stay bounded by the live
 * deadline. Every Redis call is fail-fast (enableOfflineQueue:false, maxRetriesPerRequest:1) and wrapped: it never throws here.
 *
 * Built from injected dependencies so it can be unit-tested without a server.
 */
const CONFIG = require('../config/share_links.json');
const { classifyLiveReadFailure, deadlineSignal } = require('./live_read_fallback');
const { graphVerdict } = require('./graph_health');

const MARKER = 'graph_paused';
const CONFIRM_LOCK = 'graph_confirm_lock';
const PROBE_LOCK = 'graph_probe_lock';

function createGraphPause({ redis, getGraphInstance, checkGraphHealth, bentoLikelyCold = () => false, logEvent = () => {}, events = {},
                            env = process.env.K_SERVICE || process.env.NODE_ENV || 'local', config = CONFIG, log = console }) {
    const key = (prefix, instance) => `${prefix}:${env}:${instance}`;
    const ttl = seconds => Math.max(1, Math.ceil(seconds));

    async function instance() {
        try { return (await getGraphInstance()) || null; }
        catch (err) { log.warn(`[SHARE-LINK] graph instance unknown (${err.message}): no pause marker`); return null; }
    }

    /** SET NX with expiry; 'OK' means acquired. Redis errors count as "not acquired" (and are logged). */
    async function takeLock(prefix, inst, seconds) {
        try { return (await redis.set(key(prefix, inst), '1', 'EX', ttl(seconds), 'NX')) === 'OK'; }
        catch (err) { log.warn(`[SHARE-LINK] ${prefix} unavailable (Redis: ${err.message}): no lock, no marker`); return false; }
    }

    /** Is the marker set? Unknown instance or Redis down = false (a bounded live read, then the copy). */
    async function isPaused() {
        const inst = await instance();
        if (!inst) return false;
        try { return (await redis.get(key(MARKER, inst))) !== null; }
        catch (err) { log.warn(`[SHARE-LINK] marker read failed (Redis: ${err.message}): treated as no marker`); return false; }
    }

    async function setMarker(inst) {
        try { await redis.set(key(MARKER, inst), '1', 'EX', ttl(config.graph_paused_ttl_seconds)); return true; }
        catch (err) { log.warn(`[SHARE-LINK] marker not set (Redis: ${err.message})`); return false; }
    }
    async function clearMarker(inst) {
        try { await redis.del(key(MARKER, inst)); return true; }
        catch (err) { log.warn(`[SHARE-LINK] marker not cleared (Redis: ${err.message}); the TTL removes it`); return false; }
    }

    /**
     * Start (never await in a request) a single-flight confirmation after a live read failed. Outcome:
     *   'down'    marker set, `onDown()` (the sharer's email) runs;
     *   'up'      Neo4j is up: for a 'timeout' reason this is "timeout while Neo4j is up" (alert, or class cold_start);
     *   'unknown' health unreachable (MCP cold): never a marker; the sharer is emailed only after a NAMED pause (de-duplicated per link), a bare timeout stays silent;
     *   'locked' | 'no_instance' | 'redis_down' | 'disabled'  nothing ran.
     * Never throws. The returned promise exists for tests.
     */
    async function confirm({ kind = 'view', reason = 'timeout', onDown = async () => {} } = {}) {
        try {
            if (!checkGraphHealth) return 'disabled';
            const inst = await instance();
            if (!inst) return 'no_instance';
            if (!(await takeLock(CONFIRM_LOCK, inst, config.confirm_deadline_seconds))) return 'locked';
            const verdict = graphVerdict(await checkGraphHealth({ signal: deadlineSignal(config.confirm_deadline_seconds) }));
            if (verdict === 'down') {
                if (await setMarker(inst)) log.log(`[SHARE-LINK] graph paused marker set (confirmed down; ${kind}, ${reason})`);
                await onDown();
                return 'down';
            }
            if (verdict === 'up') {
                const classification = reason === 'timeout' && bentoLikelyCold() ? 'cold_start' : 'neo4j_up';
                log.warn(`[SHARE-LINK] live read ${kind} timed out while Neo4j is up (${reason}, ${classification})`);
                if (reason === 'timeout' && events.TIMEOUT_NEO4J_UP) logEvent(events.TIMEOUT_NEO4J_UP, { kind, reason, classification });
                return 'up';
            }
            // Unknown never sets the marker. A NAMED pause from Bento (the driver said "unavailable") with an unreadable health check
            // (a cold MCP) still tells the sharer: notifyPaused is de-duplicated per link, and a bare timeout stays silent.
            if (reason === 'named') {
                log.warn(`[SHARE-LINK] confirmation unknown after a named pause (${kind}): no marker, sharer notified`);
                await onDown();
            } else {
                log.warn(`[SHARE-LINK] confirmation unknown (${kind}, ${reason}): no marker, no email`);
            }
            return 'unknown';
        } catch (err) {
            log.error(`[SHARE-LINK] pause confirmation failed (non-fatal): ${err.message}`);
            return 'unknown';
        }
    }

    /**
     * The /status call (38.4). `probe({signal})` is the one-node read as the link: it returns { live: true } or { live: false }
     * (Bento's named 503) and throws for anything else. Marker set: one caller fleet-wide (lock) probes, success deletes the
     * marker, a named 503 refreshes its TTL, a timeout changes nothing. Marker not set: a bounded probe, no lock. A timeout or
     * network failure is { live: false }, never a 500; other errors are rethrown.
     */
    async function runProbe(probe) {
        const inst = await instance();
        const paused = inst ? await isPaused() : false;
        if (paused && !(await takeLock(PROBE_LOCK, inst, config.probe_deadline_seconds))) return { live: false };
        let result;
        try {
            result = await probe({ signal: deadlineSignal(config.probe_deadline_seconds) });
        } catch (err) {
            if (classifyLiveReadFailure(err)) { log.warn(`[SHARE-LINK] status probe did not answer in time (${err.name || 'error'}): not live`); return { live: false }; }
            throw err;
        }
        if (result && result.live) {
            if (paused && await clearMarker(inst)) log.log('[SHARE-LINK] graph paused marker cleared (probe read succeeded)');
            return { live: true };
        }
        if (paused) await setMarker(inst);   // the named 503 again: still paused, keep serving the copy instantly
        return { live: false };
    }

    return { isPaused, confirm, runProbe, keys: inst => ({ marker: key(MARKER, inst), confirmLock: key(CONFIRM_LOCK, inst), probeLock: key(PROBE_LOCK, inst) }) };
}

module.exports = { createGraphPause, MARKER, CONFIRM_LOCK, PROBE_LOCK };
