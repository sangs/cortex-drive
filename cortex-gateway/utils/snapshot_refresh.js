'use strict';
/**
 * Daily refresh of saved link copies (guest-grouped design 30, 36.3). Run by scripts/refresh_link_snapshots.js ON DEMAND
 * (scripts/refresh-link-copies.sh, owner decision D-103; config snapshot_refresh_schedule); also the backfill for links that have no copy (a missing row counts as stale).
 *
 *   - selects active links whose copy is missing or older than snapshot_refresh_max_age_hours (batch from config);
 *   - ONE probe first: graph unavailable -> skip the whole step, exit success (D-7: never wakes Neo4j, no retries);
 *   - bounded concurrency; no new link is started after snapshot_refresh_budget_seconds (rest deferred to tomorrow);
 *   - reads each view as the LINK principal through readLinkGraph and writes through save() (public tiers, active-link
 *     guard): acts above no one;
 *   - dry run (apply=false) lists the candidates and makes no Bento call and no write;
 *   - on apply, emits the freshness alert link_snapshot_refresh_stale (copy age only) from staleSummary (SQL only, also when skipped).
 */
const CONFIG = require('../config/share_links.json');
const { logEvent: defaultLogEvent, LOG_EVENTS } = require('./log_event');
const { isFatalToolError } = require('./user_errors');

function createSnapshotRefresh({ snapshots, shareLinks, log = console, now = () => Date.now(), logEvent = defaultLogEvent, config = CONFIG }) {
    async function run({ apply = false } = {}) {
        const summary = { apply, candidates: 0, saved: 0, failed: 0, skipped: 0, deferred: 0, unavailable: false };
        const ids = await snapshots.staleLinkIds({ maxAgeHours: config.snapshot_refresh_max_age_hours, limit: config.snapshot_refresh_batch });
        summary.candidates = ids.length;
        log.log(`[LINK-SNAPSHOT-REFRESH] ${apply ? 'refresh' : 'dry run'}: ${ids.length} link(s) with a missing or older-than-${config.snapshot_refresh_max_age_hours}h copy (batch ${config.snapshot_refresh_batch})`);
        if (apply && ids.length) {
            const links = await shareLinks.activeLinksByIds(ids);
            summary.skipped += ids.length - links.length;   // revoked or expired between the select and now
            if (links.length) await refreshLinks(links, summary);
        }
        if (apply) await reportFreshness(summary);
        log.log(`[LINK-SNAPSHOT-REFRESH] ${apply ? 'done' : 'dry run done'}: saved=${summary.saved} failed=${summary.failed} skipped=${summary.skipped} deferred=${summary.deferred}${summary.unavailable ? ' graph-unavailable' : ''}`);
        return summary;
    }

    async function refreshLinks(links, summary) {
        const started = now();
        try {
            await shareLinks.probeLink(links[0]);   // one probe; a paused graph ends the step quietly
        } catch (err) {
            if (!isFatalToolError(err)) throw err;
            summary.unavailable = true; summary.deferred = links.length;
            log.log('[LINK-SNAPSHOT-REFRESH] graph unavailable: step skipped, nothing woken (D-7)');
            return;
        }
        let next = 0, stop = false;
        const worker = async () => {
            while (!stop && next < links.length) {
                const link = links[next++];
                if (now() - started > config.snapshot_refresh_budget_seconds * 1000) { next--; stop = true; break; }
                const outcome = await refreshOne(link);
                if (outcome === 'unavailable') { summary.unavailable = true; stop = true; summary.deferred += 1; continue; }
                summary[outcome === 'saved' ? 'saved' : outcome === 'failed' ? 'failed' : 'skipped'] += 1;
                log.log(`[LINK-SNAPSHOT-REFRESH] ${link.link_id} ${outcome}`);
            }
        };
        await Promise.all(Array.from({ length: Math.max(1, Math.min(config.snapshot_refresh_concurrency, links.length)) }, worker));
        summary.deferred += links.length - next;   // not started: budget reached or graph went away
        if (links.length - next > 0) log.log(`[LINK-SNAPSHOT-REFRESH] ${links.length - next} link(s) deferred to the next run`);
    }

    async function refreshOne(link) {
        const started = now();
        try {
            const graph = await shareLinks.readLinkGraph(link);
            const r = await snapshots.saveWithOutcome(link, graph, (id, o) => shareLinks.groupMembers(link, id, o), { force: true });
            if (r.outcome === 'saved') return 'saved';
            if (r.outcome === 'error') {
                if (isFatalToolError(r.error)) return 'unavailable';
                logEvent(LOG_EVENTS.LINK_SNAPSHOT_CAPTURE_FAILED, { phase: 'refresh', reason: 'error', status: r.error && r.error.status, duration_ms: now() - started });
                return 'failed';
            }
            return 'skipped';   // removed (empty view), refused (own alert), inactive
        } catch (err) {
            if (isFatalToolError(err)) return 'unavailable';
            log.error(`[LINK-SNAPSHOT-REFRESH] ${link.link_id} read failed:`, err.message);
            logEvent(LOG_EVENTS.LINK_SNAPSHOT_CAPTURE_FAILED, { phase: 'refresh', reason: 'read', status: err && err.status, duration_ms: now() - started });
            return 'failed';
        }
    }

    /** Freshness alert: refresh not running, or links with no copy for N days. Ids go in text lines, never the event. */
    async function reportFreshness(summary) {
        const f = await snapshots.staleSummary({ maxAgeHours: config.snapshot_max_age_hours, noCopyDays: config.snapshot_no_copy_alert_days });
        summary.freshness = f;
        // Operator lines only: a link with no copy for N days (the next refresh writes it). The ALERT is copy age only (D-103).
        for (const n of f.noCopyIds) log.log(`[SHARE-LINK] no copy ${n.link_id} age_days=${n.age_days}`);
        if (!f.stale) return;
        logEvent(LOG_EVENTS.LINK_SNAPSHOT_REFRESH_STALE, { stale_links: f.stale, oldest_age_hours: f.oldestAgeHours, limit_hours: f.limitHours });
    }

    return { run };
}

module.exports = { createSnapshotRefresh };
