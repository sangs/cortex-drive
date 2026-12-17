'use strict';
/**
 * Bento `/health` reader (D-109, guest-grouped design 38.1, 38.2): `{ status, link_read_budget_s, graph_instance }`.
 * `graph_instance` keys the Redis pause marker (a pause belongs to the database, not a tenant); `link_read_budget_s`
 * feeds the deadline order check. Bento has min-instances 0, so `/health` can be cold at gateway boot or fail: the read is
 * cached once it succeeds and RETRIED LAZILY (not before bento_health_retry_seconds since the last try) by whoever asks next.
 * Unknown (never read, or the call failed) is reported as null: the caller sets no marker and takes no lock (fail closed
 * towards "try live"). The call carries the Cloud Run OIDC token (AP-18: Bento is IAM-locked).
 *
 * `noteContact()` records a successful Bento answer (a link read or this read); `likelyCold()` says whether Bento has had
 * no contact for bento_cold_after_idle_seconds, i.e. whether a timeout is probably a cold start (alert class, 38.2).
 */
const CONFIG = require('../config/share_links.json');
const { getCloudRunToken } = require('./cloud_run_token');
const { LOCAL_BENTO_URL } = require('./link_bento');

function createBentoHealth({ baseUrl = () => String(process.env.BENTO_SERVER_URL || LOCAL_BENTO_URL).replace(/\/$/, ''),
                             getToken = getCloudRunToken, fetchImpl = fetch, config = CONFIG, now = Date.now, log = console } = {}) {
    let cached = null;          // { link_read_budget_s, graph_instance }
    let lastTryAt = -Infinity;
    let lastContactAt = -Infinity;
    let inflight = null;

    async function fetchOnce(signal) {
        const base = baseUrl();
        const token = await getToken(base);
        const res = await fetchImpl(`${base}/health`, {
            headers: token ? { Authorization: token } : {},
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(config.bento_health_timeout_seconds * 1000)])
                           : AbortSignal.timeout(config.bento_health_timeout_seconds * 1000),
        });
        if (!res.ok) throw new Error(`Bento /health -> ${res.status}`);
        const body = await res.json();
        const budget = Number(body.link_read_budget_s);
        const instance = typeof body.graph_instance === 'string' ? body.graph_instance : '';
        // An older Bento answers {status:'ok'} only. Caching that would pin "unknown" until the gateway restarts, so BOTH values
        // must be valid or the read counts as failed: logged loudly below, retried after bento_health_retry_seconds.
        if (!(Number.isFinite(budget) && budget > 0) || !instance) {
            throw new Error('Bento /health lacks a valid link_read_budget_s and graph_instance (old revision?)');
        }
        return { link_read_budget_s: budget, graph_instance: instance };
    }

    /** { link_read_budget_s, graph_instance } or null when unknown. `force`: ignore the retry spacing (boot, deploy check). */
    async function read({ signal, force = false } = {}) {
        if (cached) return cached;
        if (!force && now() - lastTryAt < config.bento_health_retry_seconds * 1000) return null;
        if (inflight) return inflight;
        lastTryAt = now();
        inflight = fetchOnce(signal).then(r => { cached = r; lastContactAt = now(); return r; })
            .catch(err => { log.warn(`[SHARE-LINK] Bento /health unknown (${err.message}): no pause marker until it answers`); return null; })
            .finally(() => { inflight = null; });
        return inflight;
    }

    return {
        read,
        graphInstance: async () => { const r = await read(); return r && r.graph_instance || null; },
        noteContact: () => { lastContactAt = now(); },
        likelyCold: () => now() - lastContactAt > config.bento_cold_after_idle_seconds * 1000,
    };
}

module.exports = { createBentoHealth };
