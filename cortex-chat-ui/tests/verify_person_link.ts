/**
 * Settings → Profile, "This is me" (design 2026-12-15 §3.2b, D-67a, D-68). Run: `npm test`.
 * - payloads validated (a link needs a node id and a name; search results likewise);
 * - the page uses only the gateway routes, saves by node_id (never a name), no browser dialogs;
 * - reachable from Sharing & Access and from the account menu.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { choiceLabel, readPersonLink, readSearchResults } from '../utils/personLink.ts';

let passed = 0;
const ok = (c: unknown, m: string) => { assert.ok(c, m); passed++; };
const eq = (a: unknown, b: unknown, m: string) => { assert.deepEqual(a, b, m); passed++; };

eq(readPersonLink({ linked: true, person: { node_id: 'p1', name: 'Ada', tier: 'Public', short_id: 'abc123' } }),
   { linked: true, stale: false, person: { node_id: 'p1', name: 'Ada', tier: 'Public', short_id: 'abc123' } }, 'linked');
eq(readPersonLink({ linked: false, stale: true }), { linked: false, stale: true, person: null }, 'stale link reads as not linked');
eq(readPersonLink({ linked: true, person: { name: 'No id' } }), { linked: false, stale: false, person: null }, 'a link without a node id is not a link');
eq(readPersonLink(null), { linked: false, stale: false, person: null }, 'garbage reads as no link');
eq(readSearchResults({ results: [{ node_id: 'p1', name: 'Ada', tier: 'Public', short_id: 'x' }, { name: 'x' }, null] }).map(p => p.node_id), ['p1'], 'search results validated');
eq(readSearchResults(undefined), [], 'no results');
eq(choiceLabel({ node_id: 'p1', name: 'Ada', tier: 'Your organization', short_id: 'abc123' }), 'Ada (Your organization, …abc123)', 'two people with one name are told apart');

const page = readFileSync(new URL('../app/settings/profile/page.tsx', import.meta.url), 'utf8');
ok(page.includes("'/api/me/person'") && page.includes("'PUT', { node_id: p.node_id }") && page.includes("'DELETE'"), 'gateway routes; saves by node_id');
ok(!/window\.confirm|alert\(/.test(page), 'no browser dialogs');
const sharing = readFileSync(new URL('../app/settings/sharing/page.tsx', import.meta.url), 'utf8');
ok(sharing.includes('href="/settings/profile"'), 'linked from Sharing & Access');
const menu = readFileSync(new URL('../components/AccountMenu.tsx', import.meta.url), 'utf8');
ok(menu.includes("'/settings/profile'") && menu.includes('{profileLink}'), 'linked from the account menu');

console.log(`verify_person_link: ${passed} checks passed`);
