'use strict';
/**
 * D-40 expiry sweep, scheduled run (security/share-records-authorization-and-expiry-design-2026-12-09.md §3.3).
 * Removes Permify access for expired person/group shares and expired guest links, through utils/share_expiry.js
 * (the same module as the on-demand POST /api/admin/share-expiry/sweep).
 *
 *   node scripts/sweep_expired_shares.js            dry run: lists what would be removed
 *   node scripts/sweep_expired_shares.js --apply    remove access, mark records expired
 *
 * Env: the engine settings (config/authz_engine.json), DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD, REDIS_URL.
 * Exit 1 when any removal failed, so the scheduler alerts.
 */
const Redis = require('ioredis');
const permify = require('../utils/authz_engine');
permify.initFromEnv();   // spicedb mode: shared ZedToken store from REDIS_URL, before configured(); no-op in permify mode
const db = require('../utils/db');
const { createShareAccess } = require('../utils/share_access');
const { createShareExpiry } = require('../utils/share_expiry');
const { createLinkSnapshots } = require('../utils/link_snapshots');

permify.runScript(async () => {
    for (const n of ['REDIS_URL']) if (!process.env[n]) throw new Error(`${n} is not set`);
    if (!permify.configured()) throw new Error('the authorization engine is not configured (see config/authz_engine.json "env")');
    const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 2 });
    try {
        // Only removeInactive is used here (a SQL delete); no email or Bento dependency is needed (design 29).
        const snapshots = createLinkSnapshots({ db, redis });
        const expiry = createShareExpiry({ db, permify, shareAccess: createShareAccess({ permify }), redis, snapshots });
        const apply = process.argv.includes('--apply');
        const r = await expiry.sweep({ apply, actor: 'scheduler' });
        console.log(`[SHARE-EXPIRY] saved copies of revoked/expired links: ${r.snapshots}${apply ? ' removed' : ' (dry run)'}`);
        for (const i of r.items) console.log(`[SHARE-EXPIRY] ${i.kind} ${i.grant_id || i.link_id}${i.audience ? ' ' + i.audience : ''} nodes=${i.nodes}${i.failed ? ' FAILED=' + i.failed : ''}`);
        process.exitCode = r.failed ? 1 : 0;
    } finally { redis.disconnect(); }
}, '[SHARE-EXPIRY]', { closers: [db.close] });
