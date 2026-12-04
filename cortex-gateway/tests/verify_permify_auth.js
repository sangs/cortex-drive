'use strict';

/**
 * T1 (documents/security/permify-service-authentication.md §7): PERMIFY_API_TOKEN is a local override only.
 * Locally it is sent; on Cloud Run (K_SERVICE / CLOUD_RUN_JOB set) it is ignored and never reaches Permify.
 * Run: `node tests/verify_permify_auth.js` or `npm test`. A local HTTP server stands in for Permify; no network.
 * NODE_ENV=test keeps the real Google token fetch out of the test (it returns no header instead).
 */

const assert = require('assert');
const http = require('http');

const OVERRIDE = 'local-override-token';
const seen = [];
const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization || null);
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
});

function clearCloudRun() { delete process.env.K_SERVICE; delete process.env.CLOUD_RUN_JOB; }

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    process.env.PERMIFY_API_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.PERMIFY_TENANT_ID = 'cortex-drive';
    process.env.NODE_ENV = 'test';
    process.env.PERMIFY_API_TOKEN = OVERRIDE;
    const permify = require('../utils/permify_gateway.js');
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    let passed = 0;
    try {
        clearCloudRun();
        await permify.makeNodeTenantWide('n1', 'org_a');
        assert.strictEqual(seen[0], `Bearer ${OVERRIDE}`, 'local: the override is sent'); passed++;

        process.env.K_SERVICE = 'cortex-gateway';
        await permify.makeNodeTenantWide('n2', 'org_a');
        assert.strictEqual(seen[1], null, 'Cloud Run service: the override is NOT sent'); passed++;

        clearCloudRun(); process.env.CLOUD_RUN_JOB = 'cortex-maintenance';
        await permify.makeNodeTenantWide('n3', 'org_a');
        assert.strictEqual(seen[2], null, 'Cloud Run job: the override is NOT sent'); passed++;

        const ignored = warnings.filter(w => w.includes('PERMIFY_API_TOKEN is ignored on Cloud Run'));
        assert.strictEqual(ignored.length, 1, 'warned exactly once per process'); passed++;
        assert.ok(!warnings.some(w => w.includes(OVERRIDE)), 'the token value is never logged'); passed++;
    } finally {
        console.warn = realWarn;
        server.close();
        clearCloudRun();
        delete process.env.PERMIFY_API_TOKEN;
    }
    console.log(`verify_permify_auth: ${passed} passed`);
})().catch(e => { console.error(e); process.exit(1); });
