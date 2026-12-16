'use strict';
/**
 * Retro fixes 2026-12-16: RB-1 (URL audit with empty seen-set, trailing asterisk or underscore), RA-2 (privacy route uses the shared share
 * check and invalidates the whole audience; index.js cannot be loaded in a unit test, so the route source is checked).
 *   node tests/verify_retro_fixes.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { auditResponseUrls, PLACEHOLDER } = require('../utils/response_url_audit');
const quiet = { warn() {} };
let n = 0;
const eq = (a, b, m) => { assert.strictEqual(a, b, m); n++; };

eq(auditResponseUrls('See https://evil.example/x now', new Set(), quiet), `See ${PLACEHOLDER} now`, 'empty seen-set strips bare URL');
eq(auditResponseUrls('See [site](https://evil.example/x).', new Set(), quiet), 'See site.', 'empty seen-set unwraps link');
eq(auditResponseUrls('Go to www.evil.example/a', new Set(), quiet), `Go to ${PLACEHOLDER}`, 'www URL stripped');
eq(auditResponseUrls('Go to https://ok.example/a', new Set(['https://ok.example/a']), quiet), 'Go to https://ok.example/a', 'seen URL kept');
eq(auditResponseUrls('**https://ok.example/a**', new Set(['https://ok.example/a']), quiet), '**https://ok.example/a**', 'trailing ** normalised');
eq(auditResponseUrls('_https://ok.example/a_ x', new Set(['https://ok.example/a']), quiet), '_https://ok.example/a_ x', 'trailing _ normalised');
eq(auditResponseUrls('https://ok.example/a/', new Set(['https://ok.example/a']), quiet), 'https://ok.example/a/', 'trailing slash ignored');
eq(auditResponseUrls('', new Set(), quiet), '', 'empty content');
eq(auditResponseUrls('no urls here', undefined, quiet), 'no urls here', 'undefined seen-set tolerated');

const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const start = src.indexOf("app.patch('/api/nodes/:nodeId/privacy'");
const route = src.slice(start, src.indexOf("app.get('/api/user/resolve'"));
assert.ok(start > 0); n++;
assert.ok(/shareAuthz\.requireNodeShare\(/.test(route), 'privacy uses the shared share check'); n++;
assert.ok(!/permify\.checkPermission\(/.test(route), 'no ad-hoc Permify check'); n++;
assert.ok(/affectedByAudience\(/.test(route) && /invalidateAffected\(/.test(route), 'whole audience invalidated'); n++;
assert.ok(route.indexOf('affectedByAudience(') < route.indexOf('writePrivacyAttribute('), 'audience resolved before the change'); n++;
assert.ok(!/function auditResponseUrls/.test(src), 'index.js reuses the module'); n++;
console.log(`verify_retro_fixes: ${n} checks passed`);
// Review fixes: grounded podcast/chunk/node shapes are kept; email-like www not matched; trailing punctuation kept outside.
{
    const { extractUrlsDeep } = require('../utils/response_url_audit');
    const seen = extractUrlsDeep({ episodes: [{ title: 'E', episode_link: 'https://pod.example/e1' }],
        chunks: [{ text: 'see https://c.example/x.' }], node: { properties: { url: 'https://n.example/p' } },
        refs: { urls: ['www.r.example/a'], links: [{ x_link: 'https://l.example/' }] } });
    const ans = 'https://pod.example/e1, https://c.example/x, https://n.example/p, www.r.example/a, https://l.example/ and https://bad.example/z.';
    eq(auditResponseUrls(ans, seen, quiet), `https://pod.example/e1, https://c.example/x, https://n.example/p, www.r.example/a, https://l.example/ and ${PLACEHOLDER}.`, 'nested shapes kept, bad stripped, period kept');
    eq(auditResponseUrls('mail me@www.example.com', new Set(), quiet), 'mail me@www.example.com', 'www after @ not matched');
    const r = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    const pr = r.slice(r.indexOf("app.patch('/api/nodes/:nodeId/privacy'"), r.indexOf("app.get('/api/user/resolve'"));
    const ok2 = !/redis\.incr/.test(pr) && /accessNodeIds\(g\)/.test(pr) && /child_node_ids/.test(pr);
    assert.ok(ok2, 'privacy audience uses accessNodeIds + child_node_ids, no separate incr'); n++;
    console.log(`verify_retro_fixes (review): ${n} checks passed`);
}
