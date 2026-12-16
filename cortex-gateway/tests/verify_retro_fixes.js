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
        chunks: [{ text: 'see https://c.example/x.', chunk_url: 'https://c.example/x' }], node: { properties: { url: 'https://n.example/p' } },
        refs: { urls: ['www.r.example/a'], links: [{ x_link: 'https://l.example/' }] } });
    const ans = 'https://pod.example/e1, https://c.example/x, https://n.example/p, www.r.example/a, https://l.example/ and https://bad.example/z.';
    eq(auditResponseUrls(ans, seen, quiet), `https://pod.example/e1, https://c.example/x, https://n.example/p, www.r.example/a, https://l.example/ and ${PLACEHOLDER}.`, 'nested shapes kept, bad stripped, period kept');
    eq(auditResponseUrls('mail me@www.example.com', new Set(), quiet), 'mail me@www.example.com', 'www after @ not matched');
    const r = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    const pr = r.slice(r.indexOf("app.patch('/api/nodes/:nodeId/privacy'"), r.indexOf("app.get('/api/user/resolve'"));
    const ok2 = !/redis\.incr/.test(pr) && /privacyAudience\(/.test(pr)  && !/accessNodeIds/.test(pr) && /if \(!invalidated\)/.test(pr) && /503/.test(pr);
    assert.ok(ok2, 'privacy route: shared audience module, no separate incr, no ad-hoc accessNodeIds, 503 when invalidation fails'); n++;
    // Review 2: error results never ground a URL; echo/metadata keys are skipped; '_' is a boundary.
    const src2 = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    assert.ok(/if \(isToolErrorResult\(parsed\)\) return urls;/.test(src2), 'extractToolUrls refuses error results'); n++;
    const echo = extractUrlsDeep({ query: 'https://evil.example/phish', metadata: { args: 'https://evil.example/phish' }, nodes: [{ name: 'a', url: 'https://ok.example/a' }] });
    eq(echo.has('https://evil.example/phish'), false, 'echoed args are not grounded');
    eq(echo.has('https://ok.example/a'), true, 'node url grounded');
    eq(auditResponseUrls('_www.evil.example_', new Set(), quiet), `_${PLACEHOLDER}_`, '_www... matched; underscores kept outside');
    eq(extractUrlsDeep({ error: 'bad node https://evil.example/phish', tool: 'get_node_details' }).size, 0, 'error text grounds nothing');
    eq(auditResponseUrls('<https://evil.example/x>', new Set(), quiet), `<${PLACEHOLDER}>`, 'autolink > excluded');
        // Security review M3: free text is never a source; every markdown image is stripped (none is allowlisted today).
    const free = extractUrlsDeep({ chunks: [{ text: 'read https://evil.example/t', content: 'https://evil.example/c', transcript: 'https://evil.example/tr', summary: 'https://evil.example/s', description: 'https://evil.example/d' }], error: 'https://evil.example/e' });
    eq(free.size, 0, 'free-text fields ground nothing');
    eq(auditResponseUrls('![x](https://evil.example/p.png) and ![y](https://ok.example/i.png)', new Set(['https://ok.example/i.png']), quiet), 'x and y', 'every markdown image is stripped (alt kept), even one from a structured field');
    eq(auditResponseUrls('![](data:image/png;base64,AAA)', new Set(), quiet), '', 'non-http image target dropped');
    console.log(`verify_retro_fixes (review): ${n} checks passed`);
}

// Review M1/M2: privacy audience (grant on an ancestor, caller-issued grants) and everyone-visible exemption.
(async () => {
    const { privacyAudience } = require('../utils/privacy_audience');
    const { affectedByAudience, invalidateAffected } = require('../utils/audience_members');
    const { permCacheKey } = require('../utils/access_invalidation');
    const { createShareAuthz } = require('../utils/share_authz');
    const grants = [
        { grant_id: 'gA', status: 'active', root_node_id: 'ancestor', access_node_ids: null, child_node_ids: [], issued_by: 'owner1', who: ['bob'] },
        { grant_id: 'gB', status: 'active', root_node_id: 'other', access_node_ids: null, child_node_ids: [], issued_by: 'owner1', who: ['carol'] },
        { grant_id: 'gC', status: 'active', root_node_id: 'other2', access_node_ids: null, child_node_ids: [], issued_by: 'someone', who: ['dave'] },
    ];
    const db = { query: async (sql, [scope, userId]) => ({ rows: grants.filter(g => scope.includes(g.root_node_id) || g.issued_by === userId)
        .flatMap(g => g.who.map(w => ({ assignee_type: 'user', assignee_id: w }))) }) };
    const permify = { listNodeAncestors: async id => (id === 'child' ? ['parent', 'ancestor'] : []) };
    const aud = await privacyAudience({ db, permify, nodeId: 'child', userId: 'owner1' });
    assert.deepStrictEqual(aud.map(a => a.id).sort(), ['bob', 'carol'], 'ancestor grantee + caller-issued grantee, not unrelated'); n++;
    const deleted = [];
    const redis = { del: async (...k) => { deleted.push(...k); }, incr: async () => 1 };
    const ok = await invalidateAffected(redis, await affectedByAudience(db, aud), { extraTenants: ['t1'], log: quiet });
    assert.ok(ok && deleted.includes(permCacheKey('bob')), 'grantee of the ancestor grant has the cached allowlist cleared'); n++;
    const authz = createShareAuthz({ db, permify: { configured: () => true, checkPermission: async () => false }, isOwner: u => u === 'owner1',
        nodesInTenant: async () => ({ own: [], everyone: ['pub1'] }), log: { error() {}, warn() {} } });
    const v1 = await authz.canShareAll(['pub1'], 'owner1', 't1');
    eq(v1.status, 409, 'sharing an everyone-visible node is still refused');
    // M2 reverted: SYSTEM/PUBLIC nodes stay 409 for every caller, privacy included (Invariant 9: the read path ignores is_private there).
    const v3 = await authz.canShareAll(['pub1'], 'stranger', 't1');
    eq(v3.ok, false, 'a non-owner is still refused');
    const reqs = []; let nextCalled = false;
    const res = { status(c) { reqs.push(c); return this; }, json(b) { reqs.push(b.error); } };
    await authz.requireNodeShare(() => 'pub1', { everyoneVisibleError: 'privacy message' })({ headers: { 'x-user-id': 'owner1', 'x-tenant-id': 't1' }, method: 'PATCH', path: '/p' }, res, () => { nextCalled = true; });
    assert.deepStrictEqual(reqs, [409, 'privacy message']); n++;
    eq(nextCalled, false, 'privacy on an everyone-visible node is refused');
    const src3 = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    assert.ok(/everyoneVisibleError: PRIVACY_EVERYONE_VISIBLE_ERROR/.test(src3) && !/allowEveryoneVisible/.test(src3), 'route keeps the 409 with its own message'); n++;
    const { extractUrlsDeep: x2 } = require('../utils/response_url_audit');
    const x4 = x2({ nodes: [{ properties: { photographer_url: 'https://p.example/a', logo: { url: 'https://n.example/logo-page' }, photos: ['https://i.example/9.png'] } }] });
    eq(x4.has('https://p.example/a'), true, 'whole-token match: photographer_url is not an image key');
    eq(x4.has('https://n.example/logo-page'), false, 'objects under an image-named key are skipped');
    eq(x4.has('https://i.example/9.png'), false, 'photos (token) leaf list skipped');
    const x5 = x2({ nodes: [{ properties: { images: [{ url: 'https://i.example/a.png' }], thumbnails: [{ url: 'https://i.example/t.png' }], logo: { url: 'https://i.example/l.png' }, site_url: 'https://s.example' } }] });
    eq(x5.has('https://i.example/a.png') || x5.has('https://i.example/t.png') || x5.has('https://i.example/l.png'), false, 'objects under image-named keys are never grounded');
    eq(x5.has('https://s.example'), true, 'sibling URL fields still grounded');
    const { imageAllowed } = require('../utils/response_url_audit');
    eq(auditResponseUrls('![a][r] ![b][] ![c] and ![d](https://x.example/i.png)\n\n[r]: https://evil.example/i.png', new Set(), quiet).split('\n')[0], 'a b c and d', 'reference-style images stripped');
    eq(imageAllowed('https://cdn.example/img/a.png', ['https://cdn.example/img/']), true, 'allowlisted origin and path');
    eq(imageAllowed('https://cdn.example.evil.example/img/a.png', ['https://cdn.example/img/']), false, 'host prefix trick refused');
    eq(imageAllowed('https://cdn.example/other/a.png', ['https://cdn.example/img/']), false, 'path outside the prefix');
    eq(imageAllowed('https://cdn.example/img/a.png', []), false, 'empty allowlist (today)');
    eq(imageAllowed('https://cdn.example/imgx/a.png', ['https://cdn.example/img']), false, 'path prefix is segment-aware');
    eq(imageAllowed('https://cdn.example/img/a.png', ['https://cdn.example/img']), true, 'segment match without trailing slash');
    eq(auditResponseUrls('see ![c]: not an image', new Set(), quiet), 'see c: not an image', 'shortcut image regex no longer needs the colon lookahead');
    const warned = []; auditResponseUrls('![a][r]', new Set(), { warn: m => warned.push(m) });
    eq(warned.some(w => /reference-style/.test(w)), true, 'reference-style strips are logged as [GROUNDING]');
    const x3 = x2({ nodes: [{ properties: { linkedin: 'https://l.example/in/a', image_urls: ['https://i.example/1.png'], reference_url: 'https://r.example', og_image: 'https://i.example/2.png' } }] });
    eq(x3.has('https://l.example/in/a') && x3.has('https://r.example'), true, 'linkedin and _url keys are URL-typed');
    eq(x3.has('https://i.example/1.png') || x3.has('https://i.example/2.png'), false, 'image lists are never grounded (hotlinked images stay stripped)');
    // ancestor walk: depth cap with an unexplored parent throws; a chain that ends exactly at the cap does not
    const pg = require('../utils/permify_gateway');
    const chainRead = len => async id => { const i = Number(id.slice(1)); return i < len ? [{ relation: 'parent', subject: { type: 'node', id: 'n' + (i + 1) } }] : []; };
    assert.deepStrictEqual(await pg.listNodeAncestors('n0', 3, chainRead(3)), ['n1', 'n2', 'n3']); n++;   // ends exactly at the cap
    await assert.rejects(pg.listNodeAncestors('n0', 3, chainRead(4)), /deeper than 3/); n++;               // still a parent beyond the cap
    assert.deepStrictEqual(await pg.listNodeAncestors('n0', 3, chainRead(0)), []); n++;
    await assert.rejects(pg.listNodeAncestors('n0', 3, chainRead(4)), e => e.code === 'ANCESTOR_DEPTH_EXCEEDED'); n++;
    assert.ok(/permify\.ANCESTOR_DEPTH_EXCEEDED\) return sendSafeError/.test(src3), 'route answers through sendSafeError (409 + user_error event)'); n++;
    const { classifyError } = require('../utils/user_errors');
    const ce = classifyError(Object.assign(new Error('deep'), { code: pg.ANCESTOR_DEPTH_EXCEEDED }));
    eq(ce.status, 409, 'ancestor depth is a 409'); eq(ce.code, 'ancestor_depth_exceeded', 'distinct class');
    assert.ok(/nested too deeply/.test(ce.message), 'message comes from config/user_errors.json'); n++;
    console.log(`verify_retro_fixes (M1/M2 reverted): ${n} checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
