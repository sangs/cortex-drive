'use strict';
/**
 * AP-23 behaviour, not just list membership: a client-sent identity header (x-schema-readable: true in particular)
 * never survives into a route. Covers the strip itself, that authMiddleware strips before anything reads identity,
 * and the admin gate of the org-wide cache flush (member test M-B3, 2026-11-30). Run: node tests/verify_identity_headers.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { GATEWAY_ASSIGNED_HEADERS, stripClientIdentityHeaders } = require('../utils/identity_headers');

let passed = 0;
const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const ok = (c, m) => { assert.ok(c, m); passed++; };

// 1. Every trusted header a client sends is removed; other headers stay.
const spoofed = { authorization: 'Bearer member', 'content-type': 'application/json', 'x-schema-readable': 'true',
                  'x-user-id': 'user_OWNER', 'x-tenant-id': 'org_OTHER', 'x-raw-user-id': 'user_OWNER',
                  'x-guest-share-anchor': 'n1', 'x-user-type': 'owner', 'x-authz-token': 'GhUKEzE2' };
const req = { headers: { ...spoofed } };
stripClientIdentityHeaders(req);
for (const h of GATEWAY_ASSIGNED_HEADERS) ok(!(h in req.headers), `client-sent ${h} is removed`);
eq(req.headers, { authorization: 'Bearer member', 'content-type': 'application/json' }, 'non-identity headers untouched');
ok(Object.isFrozen(GATEWAY_ASSIGNED_HEADERS), 'the list cannot be changed at run time');

// 2. authMiddleware strips before it reads any identity, and only sets x-schema-readable for an org admin.
const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const mw = src.slice(src.indexOf('const authMiddleware = async'));
const stripAt = mw.indexOf('stripClientIdentityHeaders(req)');
ok(stripAt > 0, 'authMiddleware calls the strip');
ok(stripAt < mw.indexOf("req.headers.authorization"), 'strip runs before the credentials are read');
ok(stripAt < mw.indexOf("req.headers['x-schema-readable'] = 'true'"), 'strip runs before the admin flag is set');
ok(/if \(principal\.isOrgAdmin\) \{\s*req\.headers\['x-schema-readable'\] = 'true';/.test(mw), 'admin flag set only from the verified principal');
ok(!/require\('\.\/utils\/identity_headers'\)[\s\S]*GATEWAY_ASSIGNED_HEADERS = \[/.test(src), 'one list only (no copy left in index.js)');

// 3. The org-wide flush gate: a member whose spoofed flag was stripped is refused (same check as the route).
const flushAllowed = r => r.guestAuth !== true && r.headers['x-schema-readable'] === 'true';
const memberReq = { headers: { 'x-schema-readable': 'true' } };
stripClientIdentityHeaders(memberReq);              // what authMiddleware does first
ok(!flushAllowed(memberReq), 'member with a spoofed x-schema-readable cannot flush the org cache');
ok(/scope === 'all'\) \{\s*if \(req\.guestAuth === true \|\| req\.headers\['x-schema-readable'\] !== 'true'\)/.test(src),
   'the flush route checks exactly this condition');
const adminReq = { headers: {} };
stripClientIdentityHeaders(adminReq);
adminReq.headers['x-schema-readable'] = 'true';     // set by authMiddleware for a verified org admin
ok(flushAllowed(adminReq), 'verified org admin may flush');

console.log(`verify_identity_headers: ${passed} checks passed`);
