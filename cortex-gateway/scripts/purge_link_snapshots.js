'use strict';
/**
 * S3-7 rollout, D-38 Q1 (owner 2026-12-09: purge all at rollout). Saved copies of guest links (`share_link_snapshots`)
 * were made before links became public-only and may hold organization or Private nodes. This deletes every row; a copy
 * is saved again, public-only, on the next live view (utils/link_snapshots.js save()).
 *
 *   node scripts/purge_link_snapshots.js            dry run: counts only
 *   node scripts/purge_link_snapshots.js --apply    delete all rows
 *
 * Env: DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD (Cloud SQL Auth Proxy). Run once, after the S3-7 MCP rule is live.
 */
const db = require('../utils/db');

(async () => {
    const apply = process.argv.includes('--apply');
    const before = (await db.query('SELECT count(*)::int AS n FROM share_link_snapshots')).rows[0].n;
    console.log(`[SNAPSHOT-PURGE] ${before} saved cop${before === 1 ? 'y' : 'ies'}${apply ? '' : ' (dry run; --apply deletes them)'}`);
    if (apply && before) {
        const { rowCount } = await db.query('DELETE FROM share_link_snapshots');
        const after = (await db.query('SELECT count(*)::int AS n FROM share_link_snapshots')).rows[0].n;
        console.log(`[SNAPSHOT-PURGE] deleted ${rowCount}; remaining ${after}`);
        if (after !== 0) process.exitCode = 1;
    }
})().then(() => process.exit(process.exitCode || 0)).catch(e => { console.error('[SNAPSHOT-PURGE] failed:', e.message); process.exit(1); });
