'use strict';
/**
 * S3-7 (security/guest-links-public-only-design-2026-12-05.md §1.3 step 2): a guest link routes on SYSTEM/PUBLIC catalog
 * names only, even when its Permify allowlist names organization items. A member with the same allowlist is unchanged.
 *
 *   node tests/verify_routing_lookups_link.js
 */
const assert = require('assert');
const { buildRoutingLookups } = require('../utils/intent_classifier.js');

const entry = (name, domain, node_id, tier = 'org') => ({ name, domain, type: 'Episode', node_id, tier, owner_id: 'user_owner' });
const CATALOG = { entries: [
    entry('Org Strategy Episode', 'podcast', 'o1'),
    entry('Public Graph Episode', 'podcast', 'p1', 'PUBLIC'),
] };
const names = lk => [...lk.titles.map(t => t.name)].sort();

const link = buildRoutingLookups(CATALOG, { isOwner: false, userId: 'share_link:abc', allowedIds: ['o1', 'p1'] });
assert.deepStrictEqual(names(link), ['Public Graph Episode'], 'link: organization names never route');
const linkOwnerFlag = buildRoutingLookups(CATALOG, { isOwner: true, userId: 'share_link:abc', allowedIds: ['o1'] });
assert.deepStrictEqual(names(linkOwnerFlag), ['Public Graph Episode'], 'link: an owner flag cannot widen it');
const member = buildRoutingLookups(CATALOG, { isOwner: false, userId: 'user_m', allowedIds: ['o1'] });
assert.deepStrictEqual(names(member), ['Org Strategy Episode', 'Public Graph Episode'], 'member: allowlist still applies');
console.log('verify_routing_lookups_link: 3 checks passed');
