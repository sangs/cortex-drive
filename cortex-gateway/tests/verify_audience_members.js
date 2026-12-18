'use strict';
/** N5 (2026-12-10) + code review: every revoke clears the cache of each person who lost access (group members
 *  included), bumps each affected organization, resolves before committing, and never lets one failure skip the rest.
 *  node tests/verify_audience_members.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { affectedByAudience, usersForAudience, invalidateAffected } = require('../utils/audience_members');
let passed = 0; const eq = (a, b, m) => { assert.deepStrictEqual(a, b, m); passed++; };
const G1 = '11111111-2222-3333-4444-555555555555', G2 = '66666666-7777-8888-9999-000000000000';
(async () => {
    const calls = [];
    const db = { async query(sql, p) { calls.push([sql.split(' ').slice(0, 4).join(' '), p[0]]);
        return /group_members/.test(sql) ? { rows: [{ user_sub: 'gina' }, { user_sub: 'mia' }] } : { rows: [{ org_id: 'orgX' }] }; } };
    const a = await affectedByAudience(db, [{ type: 'user', id: 'mia' }, { type: 'group', id: G1 }, { type: 'group', id: G2 }, { type: 'group', id: 'not-a-uuid' }]);
    eq([a.users.sort(), a.tenants], [['gina', 'mia'], ['orgX']], 'users + group members de-duplicated; group orgs');
    eq(calls.map(c => c[1]), [[G1, G2], [G1, G2]], 'one members query + one orgs query for all groups; non-UUID ids ignored');
    eq(await usersForAudience({ async query() { throw new Error('no db call expected'); } }, [{ type: 'user', id: 'u' }]), ['u'], 'users only: no query');
    // invalidateAffected never throws and still bumps versions when user invalidation fails
    const done = [];
    const redis = { async del() { throw new Error('redis down'); }, async incr(k) { done.push(k); } };
    const errors = [];
    eq(await invalidateAffected(redis, { users: ['u1'], tenants: ['orgX'] }, { extraTenants: ['orgY'], log: { error: m => errors.push(m) } }), false, 'reports failure');
    eq([done.sort(), errors.length > 0], [['perm_version:orgX', 'perm_version:orgY'], true], 'versions still bumped; failure logged loudly');
    // Source guards
    const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    assert.ok(!/filter\(m => m\.assignee_type === 'user'\)/.test(src), 'no revoke path invalidates users only'); passed++;
    assert.ok((src.match(/affected = await affectedByAudience\(db,/g) || []).length >= 2, 'both revoke routes resolve the audience'); passed++;
    const full = src.slice(src.indexOf("app.delete('/api/share/grants/:grant_id'"), src.indexOf("app.patch('/api/share/grants/:grant_id/expiry'"));
    assert.ok(full.indexOf('affectedByAudience') < full.indexOf('revokeRows'), 'resolved BEFORE the revoke is committed'); passed++;
    assert.ok(/affectedByAudience/.test(fs.readFileSync(path.join(__dirname, '..', 'utils', 'share_expiry.js'), 'utf8')), 'expiry sweep uses the helper'); passed++;
    console.log(`verify_audience_members: ${passed} checks passed`);
})().catch(e => { console.error('verify_audience_members FAILED:', e.message); process.exit(1); });
