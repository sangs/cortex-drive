'use strict';
/**
 * Deploy check for the guest link deadline order (D-109, guest-grouped design 38.1): reads Bento `/health`
 * (link_read_budget_s) and compares it with config/share_links.json (utils/link_deadline_order.js).
 * Exit 0 = order holds; exit 1 = a deadline is out of order or Bento's /health is unreachable. Read-only; one GET.
 *
 *   BENTO_SERVER_URL=https://<candidate or live bento> BENTO_ID_TOKEN=$(gcloud auth print-identity-token) \
 *     node scripts/check_link_deadline_order.js
 *   node scripts/check_link_deadline_order.js --budget 9        (Bento's budget from its source, no network)
 *
 * Called by scripts/build-deploy-gateway.sh and scripts/build-deploy-bento.sh BEFORE the build, so a wrong order fails the
 * deploy before any traffic (tests/verify_image_scripts.js checks both call it).
 */
const CONFIG = require('../config/share_links.json');
const { createBentoHealth } = require('../utils/bento_health');
const { operatorAuthorization } = require('../utils/link_bento');
const { deadlineOrderProblems } = require('../utils/link_deadline_order');

(async () => {
    // --budget <seconds>: the Bento budget from its source (domain_registry.LINK_READ_BUDGET_S), for the Bento deploy, which
    // runs before the new revision can answer /health. Without it the live Bento /health is read (the gateway deploy).
    const i = process.argv.indexOf('--budget');
    let r;
    if (i > 0) r = { link_read_budget_s: Number(process.argv[i + 1]) };
    else {
        const health = createBentoHealth({ getToken: base => operatorAuthorization(base), log: { warn: m => console.error(m) } });
        r = await health.read({ force: true });
    }
    const problems = deadlineOrderProblems(CONFIG, r && r.link_read_budget_s);
    if (problems.length) {
        for (const p of problems) console.error(`[DEADLINE-ORDER] FAIL: ${p}`);
        process.exit(1);
    }
    console.log(`[DEADLINE-ORDER] ok: Bento ${r.link_read_budget_s}s < gateway ${CONFIG.live_read_deadline_seconds}s < UI ${CONFIG.ui_link_fetch_wait_seconds}s`);
})().catch(e => { console.error('[DEADLINE-ORDER] FAIL:', e.message); process.exit(1); });
