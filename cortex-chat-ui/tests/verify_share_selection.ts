// D-42 step 2: a view's share sends real node ids only. node --experimental-strip-types --no-warnings tests/verify_share_selection.ts
import assert from 'node:assert';
import { realNodeIds } from '../utils/graphConstants.ts';
const view = [
    { node_id: 'bert', id: 'e:1' },
    { id: 'grouper:Section', isGrouper: true, children: [{ node_id: 's1' }, { node_id: 's2' }] },
    { id: 'grouper:Concept', isGrouper: true, children: [{ node_id: 'c1' }, { node_id: 'bert' }] },
    { id: 'layout-helper' },
    { node_id: 'acme', isGrouper: true, children: [{ node_id: 'p1' }] },   // Company grouper: a real node
];
const r = realNodeIds(view);
assert.deepStrictEqual(r.ids.sort(), ['acme', 'bert', 'c1', 'p1', 's1', 's2'], 'children included; real groupers (Company) kept; duplicates removed');
assert.ok(!r.ids.some(i => i.startsWith('group-') || i.startsWith('grouper:')), 'synthetic grouper ids never sent');
assert.strictEqual(r.displayOnly, 3, 'two groupers + one id-less node counted as display-only');
assert.deepStrictEqual(realNodeIds([]).ids, [], 'empty view');
console.log('verify_share_selection: 4 checks passed');
