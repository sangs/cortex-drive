'use strict';
/**
 * Freshness check for saved guest-link copies, SQL only (no Bento, no Neo4j, no Redis): zero cost, runs in the 15-minute
 * maintenance chain (scripts/deploy-maintenance-job.sh) so an old or missing copy raises link_snapshot.refresh_stale
 * within 15 minutes instead of only when someone runs the on-demand refresh (D-103). Standalone and importable
 * (main), so a config-driven chain can call it later. Reads through utils/link_freshness.js.
 *
 *   node scripts/check_link_copy_freshness.js          (the check is read-only; there is no --apply)
 *
 * Env: DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD. Exit 1 only when the query fails, so the scheduler alerts.
 */
const { createLinkSnapshots } = require('../utils/link_snapshots');
const { createLinkFreshness } = require('../utils/link_freshness');

async function main({ db = require('../utils/db'), log = console, logEvent } = {}) {
    const snapshots = createLinkSnapshots({ db, log, ...(logEvent ? { logEvent } : {}) });   // staleSummary needs no redis
    const f = await createLinkFreshness({ snapshots, log, ...(logEvent ? { logEvent } : {}) }).report();
    log.log(`[LINK-FRESHNESS] active=${f.total} stale=${f.stale} no_copy=${f.noCopy} limit_hours=${f.limitHours}`);
    return f;
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch(e => { console.error('[LINK-FRESHNESS] FAILED:', e.message); process.exit(1); });
}

module.exports = { main };
