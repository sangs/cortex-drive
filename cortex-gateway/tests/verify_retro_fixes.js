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
