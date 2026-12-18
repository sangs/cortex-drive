'use strict';
/**
 * Freshness of saved link copies (guest-grouped design 30, D-103): ONE reader of the metric, used by the on-demand refresh
 * (utils/snapshot_refresh.js) and by the SQL-only check in the 15-minute maintenance chain (scripts/check_link_copy_freshness.js).
 * SQL only: no Bento, no Neo4j, so it costs nothing and works while the graph is paused.
 *
 * Counts active profile links whose copy is older than snapshot_max_age_hours, or MISSING for at least
 * snapshot_no_copy_alert_days (a grace so a link whose copy is still pending is not an alert). Emits the existing
 * link_snapshot.refresh_stale event; link ids go in operator text lines, never in the event. Never a refusal.
 */
const CONFIG = require('../config/share_links.json');
const { logEvent: defaultLogEvent, LOG_EVENTS } = require('./log_event');

function createLinkFreshness({ snapshots, log = console, logEvent = defaultLogEvent, config = CONFIG }) {
    async function report() {
        const f = await snapshots.staleSummary({ maxAgeHours: config.snapshot_max_age_hours, noCopyDays: config.snapshot_no_copy_alert_days });
        for (const n of f.noCopyIds) log.log(`[SHARE-LINK] no copy ${n.link_id} age_days=${n.age_days}`);
        if (f.stale || f.noCopy) {
            logEvent(LOG_EVENTS.LINK_SNAPSHOT_REFRESH_STALE, {
                stale_links: f.stale, no_copy_links: f.noCopy, oldest_age_hours: f.oldestAgeHours, limit_hours: f.limitHours });
        }
        return f;
    }
    return { report };
}

module.exports = { createLinkFreshness };
