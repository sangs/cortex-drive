'use strict';
/**
 * Daily refresh of saved guest-link copies (guest-grouped design 30, 36.3), run ON DEMAND by scripts/refresh-link-copies.sh
 * (owner decision D-103; not in the daily chain unless config snapshot_refresh_schedule is changed to 'daily' and wired).
 * Standalone and importable on purpose: a later change may call main()/run() from a config-driven maintenance entry.
 *
 *   node scripts/refresh_link_snapshots.js            dry run: counts the links whose copy is missing or too old
 *   node scripts/refresh_link_snapshots.js --apply    refresh them (probe first; graph unavailable -> skipped, exit 0)
 *
 * Env: DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD, REDIS_URL, BENTO_SERVER_URL (the job's service account fetches the
 * IAM token, AP-18). Never wakes Neo4j. Exit 1 only when a link's copy failed while the graph was up.
 */
const Redis = require('ioredis');
const db = require('../utils/db');
const { createBentoClient, operatorAuthorization } = require('../utils/link_bento');
const { createShareLinks } = require('../utils/share_links');
const { createLinkSnapshots } = require('../utils/link_snapshots');
const { createSnapshotRefresh } = require('../utils/snapshot_refresh');

async function main(argv = process.argv) {
    for (const n of ['REDIS_URL', 'BENTO_SERVER_URL']) if (!process.env[n]) throw new Error(`${n} is not set`);
    const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 2 });
    try {
        const { linkBento } = createBentoClient({ authorization: operatorAuthorization });
        const snapshots = createLinkSnapshots({ db, redis });
        // Reads only: no Permify, no secret needed (a link write path is never called from here).
        const shareLinks = createShareLinks({ db, permify: null, bento: linkBento, redis, snapshots });
        const r = await createSnapshotRefresh({ snapshots, shareLinks }).run({ apply: argv.includes('--apply') });
        return r.failed ? 1 : 0;
    } finally { redis.disconnect(); }
}

if (require.main === module) {
    main().then(code => process.exit(code)).catch(e => { console.error('[LINK-SNAPSHOT-REFRESH] FAILED:', e.message); process.exit(1); });
}
module.exports = { main };
