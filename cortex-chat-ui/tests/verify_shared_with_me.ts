/**
 * "Shared with me" (design shared-with-me-view-design-2026-12-11 Rev 3/3.1, owner decision 2026-12-16): a tab on Settings →
 * Sharing & Access, not a dashboard sidebar list. Behaviour of the routes is tested in the gateway
 * (verify_shared_with_me_view.js, verify_received_shares.js); here: the pure helpers and source checks. Run: `npm test`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    DASHBOARD_PATH, askHref, badgeLabel, filterItems, graphPathFor, groupItems, questionForAsk, readAskParams, readShareParam,
    readSummary, seenUpTo, shareOpenHref, SHARED_WITH_ME_TAB, SHARING_PATH, sharedWithMeHref, sortItems, viewNote, type SharedItem,
} from '../utils/receivedShares.ts';

let passed = 0;
const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); passed++; };
const eq = (a: unknown, b: unknown, msg: string) => { assert.deepStrictEqual(a, b, msg); passed++; };
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const G = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const N = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const item = (o: Partial<SharedItem>): SharedItem => ({
    grantId: G, nodeId: N, title: 'BERT', type: 'DocumentSource', description: '', nodeCount: 10, sharedBy: 'Sangeetha R',
    sharedAt: '2026-12-10T00:00:00Z', expiresAt: null, via: { direct: true }, questions: ['Summarise BERT.', 'What are the main findings of BERT?'], ...o,
});

// ── deep links: validated, no free text, only the dashboard ───────────────────────────────────────────
eq(shareOpenHref(G), `/dashboard?share=${G}`, 'Open link carries the grant id only');
eq(shareOpenHref('x"><script>'), DASHBOARD_PATH, 'a malformed grant id never reaches a URL');
eq(readShareParam(`?share=${G}`), G, '?share= uuid accepted');
eq(readShareParam('?share=../../etc'), null, '?share= non-uuid dropped');
eq(readShareParam(''), null, 'no param');
eq(askHref(item({}), 1), `/dashboard?ask=DocumentSource.1&node=${N}`, 'Ask link: type.index + node id, no question text');
ok(!askHref(item({}), 0).includes('Summarise'), 'no question text in the URL');
eq(askHref(item({ type: 'Bad Type!' }), 0), DASHBOARD_PATH, 'bad type: plain dashboard');
eq(askHref(item({ nodeId: 'not-a-uuid' }), 0), DASHBOARD_PATH, 'bad node id: plain dashboard');
eq(askHref(item({}), -1), DASHBOARD_PATH, 'negative index: plain dashboard');
eq(readAskParams(`?ask=DocumentSource.1&node=${N}`), { type: 'DocumentSource', index: 1, nodeId: N }, 'ask parsed');
eq(readAskParams(`?ask=DocumentSource.1`), null, 'ask without node dropped');
eq(readAskParams(`?ask=Summarise%20this&node=${N}`), null, 'free text in ask dropped');
eq(readAskParams(`?ask=DocumentSource.1&node=${encodeURIComponent('<b>')}`), null, 'node id must be a uuid');
eq(readAskParams(`?ask=DocumentSource.123&node=${N}`), null, 'index is at most two digits');
eq(questionForAsk([item({})], { type: 'DocumentSource', index: 1, nodeId: N }), 'What are the main findings of BERT?', 'question = the server-built one for that item');
eq(questionForAsk([item({})], { type: 'DocumentSource', index: 5, nodeId: N }), null, 'index beyond the item questions: dropped');
eq(questionForAsk([item({})], { type: 'Project', index: 0, nodeId: N }), null, 'type must match the received item: dropped');
eq(questionForAsk([item({})], { type: 'DocumentSource', index: 0, nodeId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }), null, 'a node not in the caller\'s received list: dropped');
eq(graphPathFor({ kind: 'share', grantId: G }), `/api/share/received/${G}/view`, 'share graph path');

eq([SHARED_WITH_ME_TAB, sharedWithMeHref(), SHARING_PATH], ['shared-with-me', '/settings/sharing?tab=shared-with-me', '/settings/sharing'], 'tab id and link from one module');

eq(seenUpTo([]), null, 'nothing loaded: nothing to mark seen');
eq(seenUpTo([item({ sharedAt: '2026-12-01T00:00:00Z' }), item({ sharedAt: '2026-12-02T00:00:00Z', receivedAt: '2026-12-09T00:00:00Z' })]), '2026-12-09T00:00:00.000Z', 'seen up to the newest arrival (receivedAt, not now)');

// ── badge ─────────────────────────────────────────────────────────────────────────────────────────
eq([badgeLabel(0), badgeLabel(3), badgeLabel(250), badgeLabel(-1), badgeLabel(1.5)], ['', '3 new', '99+ new', '', ''], 'badge label');
eq(readSummary({ new: 2, total: 5 }), { new: 2, total: 5 }, 'summary read');
eq(readSummary({ new: 'x', total: -1 }), { new: 0, total: 0 }, 'malformed summary counts as nothing');
eq(readSummary(null), { new: 0, total: 0 }, 'null summary');

// ── notes under an opened share ──────────────────────────────────────────────────────────────────
eq(viewNote({ shared: 3, visible: 3, total: 40, capped: false, nodes: new Array(40) }), '', 'whole share shown: no note');
eq(viewNote({ shared: 3, visible: 3, total: 1240, capped: true, nodes: new Array(500) }), 'Showing 500 of 1240 items. Open a part of it to see more.', 'cap: "Showing N of M"');
eq(viewNote({ shared: 3, visible: 3, total: 500, capped: true, nodes: new Array(500) }), 'Showing 500 items; more are not shown. Open a part of it to see more.', '"of M" only when M is larger than what is shown');
eq(viewNote({ shared: 520, visible: 500, unreadRoots: 20, total: 500, capped: false, nodes: new Array(500) }), 'Part of this share could not be loaded here.', 'unread roots: honest wording, no claim that more is visible');
eq(viewNote({ shared: 522, visible: 500, unreadRoots: 20, total: 500, capped: false, nodes: new Array(500) }), '2 shared items are no longer available. Part of this share could not be loaded here.', 'hidden counted without the unread roots');
eq(viewNote({ shared: 10, visible: 8, total: 8, capped: false, nodes: new Array(8) }), '2 shared items are no longer available.', 'hidden items counted');
eq(viewNote({ shared: 2, visible: 1, total: 1, capped: false, nodes: new Array(1) }), '1 shared item is no longer available.', 'singular');

// ── table: search, sort, group ───────────────────────────────────────────────────────────────────
const rows = [
    item({ grantId: 'g1', title: 'BERT', sharedBy: 'Zed', sharedAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-30T00:00:00Z' }),
    item({ grantId: 'g2', title: 'Cortex-Drive', type: 'Project', sharedBy: 'Amy', sharedAt: '2026-12-09T00:00:00Z', expiresAt: '2026-12-20T00:00:00Z', via: { group: 'Core' } }),
    item({ grantId: 'g3', title: 'Wikipedia', type: 'WebsiteSource', sharedBy: 'Amy', sharedAt: '2026-12-05T00:00:00Z', via: { group: 'Core' } }),
];
eq(filterItems(rows, 'cortex').map(r => r.grantId), ['g2'], 'search by title');
eq(filterItems(rows, 'amy').map(r => r.grantId), ['g2', 'g3'], 'search by person');
eq(filterItems(rows, 'core').map(r => r.grantId), ['g2', 'g3'], 'search by group');
eq(filterItems(rows, '  ').length, 3, 'blank search shows all');
eq(sortItems(rows, 'newest').map(r => r.grantId), ['g2', 'g3', 'g1'], 'newest first');
eq(sortItems([item({ grantId: 'a', sharedAt: '2026-12-01T00:00:00Z', receivedAt: '2026-12-12T00:00:00Z' }), item({ grantId: 'b', sharedAt: '2026-12-10T00:00:00Z' })], 'newest').map(r => r.grantId), ['a', 'b'], 'newest sorts by when it reached the user (receivedAt), falling back to sharedAt');
eq(sortItems(rows, 'expiring').map(r => r.grantId), ['g2', 'g1', 'g3'], 'expiring soon first, never-expiring last');
eq(sortItems(rows, 'sharer').map(r => r.grantId), ['g2', 'g3', 'g1'], 'by sharer, newest within');
eq(groupItems(rows, 'sharer').map(g => [g.label, g.items.length]), [['Zed', 1], ['Amy', 2]], 'group by sharer');
eq(groupItems(rows, 'group').map(g => [g.label, g.items.length]), [['Shared with you directly', 1], ['Via Core', 2]], 'group by group / direct');
eq(groupItems(rows, 'none').length, 1, 'no grouping');

// ── source checks ────────────────────────────────────────────────────────────────────────────────
const comp = read('components/SharedWithMe.tsx');
ok(/\/api\/share\/received`/.test(comp), 'reads the received shares from the gateway');
ok(/addEventListener\('focus', load\)/.test(comp), 'refreshes when the window regains focus (new shares appear, revoked disappear)');
ok(/Nothing has been shared with you yet/.test(comp), 'empty state lives in the tab (moved from the sidebar)');
ok(/item\.questions\.map/.test(comp) && !/openai|gpt|llm/i.test(comp), 'suggested questions come from the server; nothing generated here');
ok(/Showing \{counts.shown\} of \{counts.total\}/.test(comp) && /some results could not be shown/.test(comp) && /counts.truncated/.test(comp), 'truncated list says "Showing N of M" (A4-M2)');
ok(/Array.isArray\(body\) \? body/.test(comp) && /Array.isArray\(body\?.items\)/.test(comp), 'accepts both the array and the {items} response shapes');
ok(comp.indexOf('if (counts.truncated) return') > 0 && comp.indexOf('if (counts.truncated) return') < comp.indexOf('Nothing has been shared with you yet'), 'the truncated note is shown before the empty state');
ok(/resp\.status >= 500 && reported\.current === upTo\) reported\.current = null/.test(comp) && /catch \{ if \(reported\.current === upTo\) reported\.current = null/.test(comp) && /item\.receivedAt \|\| item\.sharedAt/.test(comp), 'a failed seen call (5xx/network) is retried only if no newer upTo was sent, a 4xx is final; the date column uses receivedAt');
ok(/api\/share\/received\/seen`/.test(comp) && /items === null\) return;/.test(comp) && /JSON\.stringify\(\{ upTo \}\)/.test(comp), 'seen is posted only after the list loaded, with the newest arrival it showed (a timestamp, no identity)');
ok(/shareOpenHref\(item\.grantId\)/.test(comp) && /askHref\(item, i\)/.test(comp), 'Open and Ask are links built by the validated helpers');

const page = read('app/settings/sharing/page.tsx');
ok(/type Tab = 'public-links' \| 'named-shares' \| 'pending-invites' \| 'shared-with-me';/.test(page), 'tab joins the Tab union');
ok(/\{tab === 'shared-with-me' && <SharedWithMe onSeen=\{received\.refresh\} \/>\}/.test(page), 'tab body is SharedWithMe');
ok(/<ReceivedBadge count=\{received\.new\} \/>/.test(page), 'badge on the tab');

const dash = read('app/dashboard/page.tsx');
ok(!/SharedWithMe/.test(dash) && !/openSharedItem/.test(dash), 'dashboard has no SharedWithMe import or mount and no title lookup');
ok(!/get_cluster_context", \{ node_name: item\.title/.test(dash), 'Open never searches by title');
ok(/readShareParam\(window\.location\.search\)/.test(dash) && /kind: 'share'/.test(dash), 'dashboard reads ?share=');
ok(/window\.history\.replaceState\(null, '', DASHBOARD_PATH\);\s*openGraphFromGateway\(link\)/.test(dash), '?share= / ?transfer= stripped right after reading');
ok(/questionForAsk\(list, ask\)/.test(dash) && /api\/share\/received`/.test(dash), 'ask uses the question from the caller\'s own received list');
ok(/That question is not available\./.test(dash) && /This share is not available\./.test(dash), 'neutral notices for dropped links');
ok(/const received = useReceivedSummary\(\)/.test(dash) && /<ReceivedBadge count=\{received\.new\} \/>/.test(dash), 'badge on the Sharing & Access link');
ok(!/localStorage|sessionStorage/.test(read('hooks/use-received-summary.ts')), 'badge state is server-side, never browser storage');

ok(/userId && \(\s*<Link href=\{!\(caps\.share \|\| caps\.manageGroups\) \|\| received\.new > 0 \? sharedWithMeHref\(\) : SHARING_PATH\}/.test(dash), 'Sharing link for every signed-in user; collaborators go straight to the tab');
ok(/latest\.current/.test(read('hooks/use-received-summary.ts')) && /addEventListener\('focus', refresh\)/.test(read('hooks/use-received-summary.ts')), 'stale summary responses are ignored; the badge refetches on focus');

const gv = read('app/graph-view/[token]/page.tsx');
ok(/loadGeneration\.current \+= 1;/.test(gv) && /generation !== loadGeneration\.current\) return;/.test(gv), 'a stale expand response after a reload is dropped');
ok(/touched: layoutTouched\.current/.test(gv) && /layoutTouched\.current = snap\.touched;/.test(gv), 'undo restores the initial-layout flag from the snapshot');
ok(!/setUndoStack\(prev => \{[^}]*expandedKeys/.test(gv), 'no side effects inside the undo state updater');
ok(/undoRef\.current = pushBounded\(undoRef\.current/.test(gv) && /undoRef\.current\[undoRef\.current\.length - 1\]/.test(gv) && /undoRef\.current = undoRef\.current\.slice\(0, -1\)/.test(gv), 'undo reads the top of the stack from a ref and updates it in the handler');
ok((gv.match(/loadGeneration\.current \+= 1;/g) || []).length === 3, 'reload, collapse and undo each invalidate a pending expand');
ok(/setExpandingKey\(current => \(current === key \? null : current\)\)/.test(gv), 'an expand clears only its own expanding key');
ok(/setUndoStack\(\[\]\)/.test(gv) && /contributions\.current = new Map\(\);/.test(gv), 'a reload clears undo, expanded keys and contributions');
ok(/undoRef\.current = \[\];[^\n]*\n\s*setUndoStack\(\[\]\)/.test(gv), 'a reload empties the undo ref too (Undo right after a live reload must not restore the old layout)');
ok(!/[^t]setGraphData\(/.test(gv.replace(/const \[graphData, setGraphData\]/, '')) || (gv.match(/setGraphData\(/g) || []).length === 1, 'every graph write goes through commitGraph (one setGraphData, inside it): the graph ref is current before the next render');
ok((gv.match(/commitGraph\(/g) || []).length >= 4 && /graphDataRef\.current = value;\s*\n\s*setGraphData\(value\)/.test(gv), 'commitGraph updates graphDataRef and the state together (reload, undo, collapse, expand)');

console.log(`verify_shared_with_me: ${passed} checks passed`);
