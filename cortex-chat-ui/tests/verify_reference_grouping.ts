/**
 * Reference links group under "References (N)" (D-25, 2026-12-02). Run: `npm test`.
 * Owner: podcast answers must not be crowded with reference-link nodes; they sit under one grouper that a
 * double-click expands (shared collapseToGroupers, the 2026-08-28 backbone design). No new grouping code.
 */
import assert from 'node:assert/strict';
import { collapseToGroupers, GROUPER_LABELS, GROUPER_MIN_COUNT } from '../utils/graphConstants.ts';

let passed = 0;
function ok(c: unknown, m: string) { assert.ok(c, m); passed++; }
const ep = { id: 'e1', name: 'Episode one', type: 'Episode' } as any;
const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, name: `link ${i}`, type: 'ReferenceLink' })) as any[];
const edges = (n: number) => Array.from({ length: n }, (_, i) => ({ source: 'e1', target: `r${i}` })) as any[];

ok(GROUPER_LABELS.ReferenceLink === 'References', 'ReferenceLink display label is "References"');
const many = collapseToGroupers([ep, ...refs(12)], edges(12));
const groupers = many.nodes.filter((n: any) => n.isGrouper);
ok(groupers.length === 1 && groupers[0].name === 'References (12)', 'twelve links → one "References (12)" grouper');
ok(many.nodes.filter((n: any) => n.type === 'ReferenceLink' && !n.isGrouper).length === 0, 'no loose link nodes');
ok(many.nodes.some((n: any) => n.id === 'e1'), 'the episode stays');
const one = collapseToGroupers([ep, ...refs(1)], edges(1));
ok(GROUPER_MIN_COUNT === 2 && one.nodes.some((n: any) => n.id === 'r0' && !n.isGrouper), 'a single link stays a plain node (min count 2)');

console.log(`verify_reference_grouping: ${passed} checks passed`);
