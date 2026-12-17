'use strict';
/**
 * Deploy check for the guest link deadline order (D-109, guest-grouped design 38.1): reads Bento `/health`
 * (link_read_budget_s) and compares it with config/share_links.json (utils/link_deadline_order.js).
 * Exit 0 = order holds; exit 1 = a deadline is out of order or Bento's /health is unreachable. Read-only; one GET.
 *
 *   BENTO_SERVER_URL=https://<candidate or live bento> BENTO_ID_TOKEN=$(gcloud auth print-identity-token) \
 *     node scripts/check_link_deadline_order.js
 */
const CONFIG = require('../config/share_links.json');
const { createBentoHealth } = require('../utils/bento_health');
const { operatorAuthorization } = require('../utils/link_bento');
const { deadlineOrderProblems } = require('../utils/link_deadline_order');

(async () => {
    const health = createBentoHealth({ getToken: base => operatorAuthorization(base), log: { warn: m => console.error(m) } });
    const r = await health.read({ force: true });
    const problems = deadlineOrderProblems(CONFIG, r && r.link_read_budget_s);
    if (problems.length) {
        for (const p of problems) console.error(`[DEADLINE-ORDER] FAIL: ${p}`);
        process.exit(1);
    }
    console.log(`[DEADLINE-ORDER] ok: Bento ${r.link_read_budget_s}s < gateway ${CONFIG.live_read_deadline_seconds}s < UI ${CONFIG.ui_link_fetch_wait_seconds}s`);
})().catch(e => { console.error('[DEADLINE-ORDER] FAIL:', e.message); process.exit(1); });
