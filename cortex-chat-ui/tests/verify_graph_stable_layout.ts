/**
 * Stable graph layout (D-24, 2026-12-01). Run: `npm test`.
 * The graph jumped because the chart option was rebuilt on every render (new formatter functions are never equal),
 * restarting the force layout. Now: nodes already on screen keep their position (fixed), new nodes start on a ring
 * around the node they connect to, and the option is only re-sent when its real inputs change.
 * Pure planPositions() + source checks on EnterpriseGraph.tsx (shared by the dashboard and the share-link page).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planPositions, STABLE_LAYOUT_RING_RADIUS } from '../utils/graphConstants.ts';

let passed = 0;
const ok = (c: unknown, m: string) => { assert.ok(c, m); passed++; };
const eq = (a: unknown, b: unknown, m: string) => { assert.deepEqual(a, b, m); passed++; };

// 1. Nodes already on screen keep their exact position and are fixed.
const stored = new Map([['paper', { x: 10, y: 20 }], ['s1', { x: 300, y: -40 }]]);
let plan = planPositions([{ id: 'paper' }, { id: 's1' }], [{ source: 'paper', target: 's1' }], stored);
eq(plan.get('paper'), { x: 10, y: 20, fixed: true }, 'existing node keeps its position, fixed');
eq(plan.get('s1'), { x: 300, y: -40, fixed: true }, 'every existing node is fixed (clicks never move it)');

// 2. Expand: new nodes start on a ring around their parent, not fixed (only they settle).
plan = planPositions([{ id: 'paper' }, { id: 'a' }, { id: 'b' }, { id: 'c' }],
    [{ source: 'paper', target: 'a' }, { source: 'paper', target: 'b' }, { target: 'paper', source: 'c' }], stored);
for (const id of ['a', 'b', 'c']) {
    const p = plan.get(id)!;
    ok(p && !p.fixed, `${id}: new node free to settle`);
    const d = Math.hypot(p.x - 10, p.y - 20);
    ok(Math.abs(d - STABLE_LAYOUT_RING_RADIUS) <= 1, `${id}: starts on the ring around its parent (${d.toFixed(1)})`);
}
ok(new Set(['a', 'b', 'c'].map(id => `${plan.get(id)!.x},${plan.get(id)!.y}`)).size === 3, 'siblings spread, not stacked');

// 3. Collapse / undo: a node coming back reuses its last position.
const back = planPositions([{ id: 's1' }], [], stored);
eq(back.get('s1'), { x: 300, y: -40, fixed: true }, 'returning node goes back where it was');

// 4. First view (nothing stored): nothing planned, the force layout places nodes as before.
eq(planPositions([{ id: 'x' }, { id: 'y' }], [{ source: 'x', target: 'y' }], new Map()).size, 0, 'first layout unchanged');
// Links given as objects (ECharts can rewrite them) still work.
ok(planPositions([{ id: 'n' }], [{ source: { id: 'paper' }, target: { id: 'n' } }], stored).has('n'), 'object link ends handled');

// 5. Source checks: the option is memoised and only re-sent when it changes; functions are module-level.
const src = readFileSync(new URL('../components/EnterpriseGraph.tsx', import.meta.url), 'utf8');
ok(/const option = useMemo\(/.test(src) && /option=\{option\}/.test(src) && !/option=\{getOption\(\)\}/.test(src), 'option memoised (no rebuild per render)');
ok(/shouldSetOption=\{sendOptionWhenChanged\}/.test(src), 're-send only when the option object changes');
ok(/onEvents=\{onEvents\}/.test(src) && /const onEvents = useMemo\(/.test(src), 'event handlers stable (no re-bind per render)');
ok(/^function graphTooltipFormatter\(/m.test(src) && /^function graphNodeLabelFormatter\(/m.test(src) && /^function graphLinkLabelFormatter\(/m.test(src),
   'formatters at module scope (never a new function)');
const optionBody = src.slice(src.indexOf('const option = useMemo('), src.indexOf('}, [visibleNodes, processed.links'));
ok(!/=>\s*\{?[^]*?formatter:\s*\(/.test(optionBody.replace(/symbol:\s*graphNodeSymbol/, '')) || !/formatter:\s*\((params|p): any\)/.test(optionBody),
   'no inline formatter closures inside the option');
ok(!/symbolSize:\s*\(/.test(optionBody), 'symbolSize is a per-node value, not a function');
ok(/planPositions\(visibleNodes, processed\.links, positionsRef\.current\)/.test(src), 'positions planned from the last layout');
ok(/'graphroam'/.test(src), 'mouse-wheel zoom remembered (no snap-back)');
// Behaviours that must stay (regression guard).
ok(/pos = \{ x: 0, y: 0, fixed: true \}/.test(src), 'identity anchor still pinned at the centre');
ok(/PIN_DRAG_MIN_PX/.test(src) && /pinnedRef\.current\.has\(node\.id\)/.test(src), 'drag-to-pin kept');
ok(/layout: viewMode === 'spine' \? 'none' : 'force'/.test(src), 'spine mode keeps fixed coordinates');
ok(/key=\{data\.nodes\.length > 0 \? 'populated' : 'empty'\}/.test(src), 'empty → populated rebuild kept');
ok(/fitToContent\(e, graphZoomRef\.current, GRAPH_AUTOFIT_MIN_ZOOM, GRAPH_AUTOFIT_MAX_ZOOM\)/.test(src), 'auto-fit kept');

console.log(`verify_graph_stable_layout: ${passed} checks passed`);
