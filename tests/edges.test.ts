import assert from 'node:assert/strict';
import test from 'node:test';
import type { Edge, Point, Task } from '../shared/types.ts';
import { expandAll, resolveGraphFold, type GoalFoldState } from '../web/src/lib/graph-fold.ts';
import {
  BADGE_CLEARANCE,
  CANVAS_PAD,
  COL_GAP,
  COLLAPSED_LANE_WIDTH,
  LANE_GAP,
  LANE_HEADER_HEIGHT,
  LANE_PADDING_X,
  NODE_WIDTH,
  computeFocusLineage,
  computeGraphLayout,
} from '../web/src/lib/layout.ts';

/** Points along a path through its control points. The line itself stays inside them. */
function* along(path: string) {
  let last: number[] | undefined;
  for (const [, x, y] of path.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)) {
    const next = [Number(x), Number(y)];
    if (last) for (let t = 0; t <= 1; t += 0.01) yield { x: last[0]! + (next[0]! - last[0]!) * t, y: last[1]! + (next[1]! - last[1]!) * t };
    last = next;
  }
}

test('no line runs behind a card it does not join', () => {
  const tasks = [0, 1, 2].map(i => ({ id: `t${i}`, title: `T${i}`, position: i }) as unknown as Task);
  const points = tasks.flatMap(task => [0, 1, 2, 3, 4].map(i => ({ id: `${task.id}-${i}`, taskId: task.id, title: '', status: 'pending', createdAt: String(i) }) as unknown as Point));
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;
  const edges = [
    ...points.filter(p => !p.id.endsWith('-4')).map(p => link(p.id, p.id.slice(0, 3) + (Number(p.id.slice(3)) + 1))),
    link('t0-0', 't0-3'), link('t0-0', 't2-4'), link('t0-1', 't1-3'), link('t2-0', 't0-4'), link('t2-1', 't1-4'), link('t0-2', 't2-3'),
    link('t0-3', 't1-0'), link('t2-4', 't1-0'), link('t2-2', 't0-2'), link('t0-4', 't1-1'),
  ];
  const { edges: drawn, nodes } = computeGraphLayout(tasks, points, edges, [], new Map());
  assert.equal(drawn.length, edges.length);
  for (const { edge, path, crossTaskReturn } of drawn) {
    if (crossTaskReturn) continue;
    for (const { x, y } of along(path)) {
      const hit = nodes.find(n => n.point.id !== edge.fromPointId && n.point.id !== edge.toPointId &&
        x > n.x && x < n.x + n.width && y > n.y && y < n.y + n.height);
      assert.equal(hit?.point.id, undefined, `${edge.id} passes behind a card`);
    }
  }
});

test('each Task gets a left-aligned horizontal lane sized to its own span and boxes never overlap', () => {
  const tasks = [0, 1, 2, 3].map(i => ({ id: `t${i}`, title: '', position: i }) as unknown as Task);
  const points = ['t0-a', 't0-b', 't1-c', 't1-d', 't2-e'].map((id, i) => ({ id, taskId: id.slice(0, 2), title: '', status: 'pending', createdAt: String(i) }) as unknown as Point);
  const edges = [['t0-a', 't0-b'], ['t0-b', 't1-c'], ['t1-c', 't1-d'], ['t0-a', 't2-e']].map(([from, to]) =>
    ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge);
  assert.equal(COL_GAP, Math.round(NODE_WIDTH * (1 - 0.618)));
  for (const archived of [new Map(), new Map([['t1-c', [points[0]!]]])]) {
    const { lanes, nodes, nodesById, edges: drawn, width } = computeGraphLayout(tasks, points, edges, [], archived);
    assert.equal(drawn.length, edges.length);
    for (const n of nodes) {
      const l = lanes.find(lane => lane.taskId === n.taskId)!;
      assert.ok(n.x > l.x && n.x + n.width < l.x + l.width && n.y > l.y && n.y + n.height < l.y + l.height);
    }
    for (const [i, a] of lanes.entries()) for (const b of lanes.slice(i + 1)) {
      assert.equal(a.x, b.x, 'lanes share the same left edge');
      assert.ok(a.y + a.height < b.y, `${b.taskId} stacks strictly below ${a.taskId}`);
    }
    // Each lane hugs its own rightmost column rather than stretching to the widest Task.
    const [t0, t1, t2, t3] = lanes;
    assert.equal(t0!.width, t1!.width, 'lanes with the same column depth share the same width');
    assert.ok(t2!.width < t0!.width, 'a 1-column lane stays narrower than a 2-column lane');
    assert.equal(t3!.width, t2!.width, 'an empty lane matches a 1-column lane width');
    for (const lane of lanes) {
      const laneNodes = nodes.filter(n => n.taskId === lane.taskId);
      if (laneNodes.length === 0) continue;
      const rightEdge = Math.max(...laneNodes.map(n => n.x + n.width));
      assert.equal(lane.x + lane.width, rightEdge + LANE_PADDING_X, `${lane.taskId} ends LANE_PADDING_X past its rightmost card`);
    }
    assert.equal(width, Math.max(...lanes.map(l => l.x + l.width)) + CANVAS_PAD);
    assert.equal(nodesById.get('t0-b')!.x - (nodesById.get('t0-a')!.x + NODE_WIDTH), COL_GAP);
    // Cross-Task downstream still starts at column 0 in its own lane (backward edge is allowed).
    assert.equal(nodesById.get('t1-c')!.col, 0);
    assert.equal(nodesById.get('t1-c')!.x, nodesById.get('t0-a')!.x);
  }
});

test('lines into a card mirror lines out of one', () => {
  const task = { id: 't', title: 'T', position: 0 } as unknown as Task;
  const points = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, taskId: 't', title: '', status: 'pending', createdAt: String(i) }) as unknown as Point);
  const edges = [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']].map(([from, to]) =>
    ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge);
  const { edges: drawn, nodesById } = computeGraphLayout([task], points, edges, [], new Map());
  const [a, d] = [nodesById.get('a')!, nodesById.get('d')!];
  const axis = (a.x + a.width + d.x) / 2;
  const round = (n: number) => Math.round(n * 10) / 10;
  const path = (id: string) => [...along(drawn.find(e => e.edge.id === id)!.path)];
  for (const [out, back] of [['a>b', 'b>d'], ['a>c', 'c>d']]) {
    const mirrored = new Set(path(out!).map(p => `${round(2 * axis - p.x)} ${round(p.y)}`));
    for (const p of path(back!).filter((_, i) => i % 25 === 0)) {
      assert.ok([...mirrored].some(m => { const [x, y] = m.split(' ').map(Number); return Math.hypot(x! - p.x, y! - p.y) < 3; }), `${back} is not the mirror of ${out}`);
    }
  }
});

test('a change on the right never reorders the first column', () => {
  const task = { id: 't', title: 'T', position: 0 } as unknown as Task;
  const points = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, taskId: 't', title: '', status: 'pending', createdAt: String(i) }) as unknown as Point);
  const link = ([from, to]: string[]) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;
  for (const pairs of [[['a', 'c'], ['b', 'd']], [['a', 'd'], ['b', 'c']], [['a', 'd'], ['b', 'c'], ['b', 'd']]]) {
    const { nodesById } = computeGraphLayout([task], points, pairs.map(link), [], new Map());
    assert.ok(nodesById.get('a')!.y < nodesById.get('b')!.y);
  }
});

test('new children extend straight right without drifting to the vertical middle', () => {
  const task = { id: 't', title: 'T', position: 0 } as unknown as Task;
  const pt = (id: string, i: number) => ({ id, taskId: 't', title: '', status: 'pending', createdAt: String(i).padStart(2, '0') }) as unknown as Point;
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;

  const base = computeGraphLayout([task], [pt('a', 0), pt('b', 1), pt('a1', 2)], [link('a', 'a1')], [], new Map());
  assert.equal(base.nodesById.get('a1')!.y, base.nodesById.get('a')!.y);

  const extended = computeGraphLayout(
    [task],
    [pt('a', 0), pt('b', 1), pt('a1', 2), pt('b1', 3), pt('a2', 4)],
    [link('a', 'a1'), link('b', 'b1'), link('a1', 'a2')],
    [],
    new Map(),
  );
  for (const id of ['a', 'b', 'a1']) {
    assert.equal(extended.nodesById.get(id)!.y, base.nodesById.get(id)!.y, `${id} shifted vertically`);
  }
  assert.equal(extended.nodesById.get('b1')!.y, extended.nodesById.get('b')!.y);
  assert.equal(extended.nodesById.get('a2')!.y, extended.nodesById.get('a1')!.y);
});

test('fan-out takes the first free row downward in the same column without moving existing nodes', () => {
  const task = { id: 't', title: 'T', position: 0 } as unknown as Task;
  const pt = (id: string, i: number) => ({ id, taskId: 't', title: '', status: 'pending', createdAt: String(i).padStart(2, '0') }) as unknown as Point;
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;

  // Fan-out from A picks (1, 1) (first free in col 1); B -> B1 then drops to (1, 2); existing nodes stay pinned.
  const before = computeGraphLayout(
    [task],
    [pt('a', 0), pt('b', 1), pt('a1', 2)],
    [link('a', 'a1')],
    [],
    new Map(),
  );
  const afterFanOut = computeGraphLayout(
    [task],
    [pt('a', 0), pt('b', 1), pt('a1', 2), pt('a2', 3), pt('b1', 4)],
    [link('a', 'a1'), link('a', 'a2'), link('b', 'b1')],
    [],
    new Map(),
  );
  for (const id of ['a', 'b', 'a1']) {
    assert.equal(afterFanOut.nodesById.get(id)!.y, before.nodesById.get(id)!.y, `${id} shifted vertically`);
  }
  assert.equal(afterFanOut.nodesById.get('a2')!.rowInCol, 1);
  assert.equal(afterFanOut.nodesById.get('b1')!.rowInCol, 2);

  // An earlier branch occupying row 1 at col 1 does not leave an empty gap at col 3.
  const distant = computeGraphLayout(
    [task],
    [pt('a', 0), pt('a1', 1), pt('old', 2), pt('a2', 3), pt('a3', 4), pt('branch', 5)],
    [link('a', 'a1'), link('a', 'old'), link('a1', 'a2'), link('a2', 'a3'), link('a2', 'branch')],
    [],
    new Map(),
  );
  assert.equal(distant.nodesById.get('old')!.rowInCol, 1);
  assert.equal(distant.nodesById.get('branch')!.col, 3);
  assert.equal(distant.nodesById.get('branch')!.rowInCol, 1);
});

test('sparse assigned rows stay inside the lane bounds', () => {
  const task = { id: 't', title: 'T', position: 0 } as unknown as Task;
  const pt = (id: string, i: number) => ({ id, taskId: 't', title: '', status: 'pending', createdAt: String(i).padStart(2, '0') }) as unknown as Point;
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;

  const layout = computeGraphLayout(
    [task],
    [pt('a', 0), pt('b', 1), pt('c', 2), pt('c1', 3)],
    [link('c', 'c1')],
    [],
    new Map(),
  );
  const lane = layout.lanes[0]!;
  for (const n of layout.nodes) {
    assert.ok(n.y >= lane.y && n.y + n.height <= lane.y + lane.height, `${n.point.id} overflowed lane`);
  }
  assert.equal(layout.nodesById.get('c1')!.y, layout.nodesById.get('c')!.y);
});

test('cross-column horizontal segments clear the full lane header and archived-input badges', () => {
  const tasks = [0, 1].map(i => ({ id: `t${i}`, title: `T${i}`, position: i }) as unknown as Task);
  const points = [
    { id: 't0-0', taskId: 't0', createdAt: '0' },
    { id: 't0-1', taskId: 't0', createdAt: '1' },
    { id: 't0-2', taskId: 't0', createdAt: '2' },
    { id: 't1-0', taskId: 't1', createdAt: '3' },
    { id: 't1-1', taskId: 't1', createdAt: '4' },
  ].map(p => ({ ...p, title: '', status: 'pending' }) as unknown as Point);
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;
  const edges = [
    link('t0-0', 't0-1'), link('t0-1', 't0-2'),
    link('t1-0', 't1-1'),
    link('t0-0', 't0-2'),
  ];
  const archived = new Map([['t0-1', [points[0]!]], ['t1-1', [points[0]!]]]);
  const { edges: drawn, nodesById, lanes } = computeGraphLayout(tasks, points, edges, [], archived);
  const skip = drawn.find(e => e.edge.id === 't0-0>t0-2')!;
  const match = skip.path.match(/ L [\d.-]+ ([\d.-]+) /);
  assert.ok(match, 'expected a horizontal segment for cross-column edge');
  const y = Number(match![1]);
  const mid = nodesById.get('t0-1')!;
  const lane = lanes.find(l => l.taskId === 't0')!;
  assert.ok(y <= lane.y - 6 || y >= lane.y + LANE_HEADER_HEIGHT + 6, `edge y=${y} slices lane header [${lane.y}, ${lane.y + LANE_HEADER_HEIGHT}]`);
  assert.ok(y <= mid.y - BADGE_CLEARANCE - 6 || y >= mid.y + mid.height + 6, `edge y=${y} slices archived badge above t0-1`);
});

test('fan-out and fan-in endpoints spread cleanly and overlapping trunks stay separated inside their gap', () => {
  const task = { id: 't', title: 'T', position: 0 } as unknown as Task;
  const mk = (id: string, i: number) => ({ id, taskId: 't', title: '', status: 'pending', createdAt: String(i).padStart(2, '0') }) as unknown as Point;
  const points = [
    mk('s0', 0), mk('s1', 1), mk('s2', 2), mk('s3', 3),
    mk('m0', 4), mk('m1', 5), mk('m2', 6), mk('m3', 7),
    mk('e0', 8), mk('e1', 9), mk('e2', 10), mk('e3', 11),
  ];
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;
  const edges = [
    link('s0', 'm0'), link('m0', 'e0'),
    link('s1', 'm1'), link('m1', 'e1'),
    link('s2', 'm2'), link('m2', 'e2'),
    link('s3', 'm3'), link('m3', 'e3'),
    link('s1', 'm0'), link('m0', 'e1'),
    // Three distinct-source cross-column edges competing for the 25px ROW_GAP between m1 and m2.
    link('s1', 'e2'), link('s2', 'e1'), link('s0', 'e3'),
  ];
  const { edges: drawn, nodesById } = computeGraphLayout([task], points, edges, [], new Map());

  const startY = (id: string) => Number(drawn.find(e => e.edge.id === id)!.path.match(/^M [\d.-]+ ([\d.-]+)/)![1]);
  const endY = (id: string) => Number(drawn.find(e => e.edge.id === id)!.path.match(/([\d.-]+)$/)![1]);
  assert.notEqual(endY('s0>m0'), endY('s1>m0'), 'fan-in arrows into m0 should separate');
  assert.notEqual(startY('m0>e0'), startY('m0>e1'), 'fan-out arrows from m0 should separate');

  const trunks = ['s1>e2', 's2>e1', 's0>e3'].map(id =>
    Number(drawn.find(e => e.edge.id === id)!.path.match(/ L [\d.-]+ ([\d.-]+) /)![1]),
  );
  for (let i = 0; i < trunks.length; i++) {
    for (let j = i + 1; j < trunks.length; j++) {
      assert.ok(Math.abs(trunks[i]! - trunks[j]!) >= 5.9, `trunks too close: ${trunks[i]} vs ${trunks[j]}`);
    }
    for (const midId of ['m0', 'm1', 'm2', 'm3']) {
      const n = nodesById.get(midId)!;
      assert.ok(trunks[i]! <= n.y - 6 || trunks[i]! >= n.y + n.height + 6, `trunk ${trunks[i]} crowds ${midId}`);
    }
  }
});

test('dense single-row same-Task fan-in trunks stay inside their lane box', () => {
  const tasks = [0, 1].map(i => ({ id: `t${i}`, title: `T${i}`, position: i }) as unknown as Task);
  const pt = (id: string, taskId: string, i: number) => ({ id, taskId, title: id, status: 'pending', createdAt: String(i).padStart(2, '0') }) as unknown as Point;
  const n = 14;
  const points = [
    ...Array.from({ length: n }, (_, i) => pt(`c${i}`, 't0', i)),
    pt('other', 't1', n),
  ];
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;
  const edges = [
    ...Array.from({ length: n - 1 }, (_, i) => link(`c${i}`, `c${i + 1}`)),
    ...Array.from({ length: n - 2 }, (_, i) => link(`c${i}`, `c${n - 1}`)),
  ];
  const { edges: drawn, lanes } = computeGraphLayout(tasks, points, edges, [], new Map());
  const lane = lanes.find(l => l.taskId === 't0')!;
  for (let i = 0; i < n - 2; i++) {
    const path = drawn.find(e => e.edge.id === `c${i}>c${n - 1}`)!.path;
    const match = path.match(/ L [\d.-]+ ([\d.-]+) /);
    assert.ok(match, `expected horizontal trunk for c${i}>c${n - 1}`);
    const y = Number(match![1]);
    assert.ok(y >= lane.y + LANE_HEADER_HEIGHT + 6, `c${i}>c${n - 1} trunk y=${y} spilled above/into lane header`);
    assert.ok(y <= lane.y + lane.height - 6, `c${i}>c${n - 1} trunk y=${y} spilled below lane bottom ${lane.y + lane.height}`);
  }
});

test('cross-Task return edges (to.col <= from.col) collapse to hover overlay arcs while preserving lineage', () => {
  const tasks = [0, 1].map(i => ({ id: `t${i}`, title: `T${i}`, position: i }) as unknown as Task);
  const pt = (id: string, taskId: string, i: number) => ({ id, taskId, title: id, status: 'pending', createdAt: String(i).padStart(2, '0') }) as unknown as Point;
  const points = [
    pt('a0', 't0', 0), pt('a1', 't0', 1), pt('a2', 't0', 2),
    pt('b0', 't1', 3), pt('b1', 't1', 4), pt('b2', 't1', 5), pt('b3', 't1', 6),
  ];
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;
  const edges = [
    link('a0', 'a1'), link('a1', 'a2'),
    link('b0', 'b1'), link('b1', 'b2'), link('b2', 'b3'),
    link('a2', 'b0'), // backward cross-Task (col 2 -> col 0)
    link('a1', 'b1'), // same-column cross-Task (col 1 -> col 1)
    link('a0', 'b3'), // forward cross-Task (col 0 -> col 3)
  ];
  const { edges: drawn, nodesById } = computeGraphLayout(tasks, points, edges, [], new Map());
  const byId = new Map(drawn.map(e => [e.edge.id, e]));
  assert.equal(byId.get('a2>b0')?.crossTaskReturn, true);
  assert.equal(byId.get('a1>b1')?.crossTaskReturn, true);
  assert.equal(byId.get('a0>b3')?.crossTaskReturn, undefined);
  assert.equal(byId.get('a0>a1')?.crossTaskReturn, undefined);
  assert.ok(byId.get('a2>b0')!.path.includes(' C '), 'return edge uses a smooth cubic arc');
  const b0 = nodesById.get('b0')!;
  const downwardEndY = Number(byId.get('a2>b0')!.path.match(/([\d.-]+)$/)![1]);
  assert.equal(downwardEndY, b0.y - BADGE_CLEARANCE, 'downward return arc terminates above target input badge');

  // Focus lineage still traverses collapsed cross-Task return edges in both directions.
  const fromB0 = computeFocusLineage('b0', drawn, []);
  assert.ok(fromB0.upstreamIds.has('a2'));
  assert.ok(fromB0.highlightedEdgeIds.has('a2>b0'));
  const fromA2 = computeFocusLineage('a2', drawn, []);
  assert.ok(fromA2.downstreamBlastIds.has('b0'));
  assert.ok(fromA2.highlightedEdgeIds.has('a2>b0'));
});

test('same-row spine edges stay dead straight when a card fans out, and bottom return badges are cleared', () => {
  const tasks = [0, 1].map(i => ({ id: `t${i}`, title: `T${i}`, position: i }) as unknown as Task);
  const pt = (id: string, taskId: string, i: number) => ({ id, taskId, title: id, status: 'pending', createdAt: String(i).padStart(2, '0') }) as unknown as Point;
  const points = [
    pt('a0', 't0', 0), pt('a1', 't0', 1), pt('a2', 't0', 2), pt('a3', 't0', 3),
    pt('a1b', 't0', 4),
    pt('b0', 't1', 5),
  ];
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;
  const edges = [
    link('a0', 'a1'), link('a1', 'a2'), link('a2', 'a3'),
    link('a0', 'a1b'), // fan-out downward from a0
    link('a1', 'b0'), // cross-Task return gives a1 a bottom outgoing badge
    link('a1b', 'a2'),
    link('a0', 'a2'), // cross-column over a1 (must clear a1's bottom badge or route above)
  ];
  const { edges: drawn, nodesById } = computeGraphLayout(tasks, points, edges, [], new Map());
  const spine = drawn.find(e => e.edge.id === 'a0>a1')!;
  assert.ok(!spine.path.includes(' C '), `same-row spine a0>a1 should remain straight, got: ${spine.path}`);
  const fan = drawn.find(e => e.edge.id === 'a0>a1b')!;
  const spineY = Number(spine.path.match(/^M [\d.-]+ ([\d.-]+)/)![1]);
  const fanY = Number(fan.path.match(/^M [\d.-]+ ([\d.-]+)/)![1]);
  assert.ok(fanY > spineY + 6, `downward fan-out should start below spine (${fanY} vs ${spineY})`);

  const skip = drawn.find(e => e.edge.id === 'a0>a2')!;
  const skipY = Number(skip.path.match(/ L [\d.-]+ ([\d.-]+) /)![1]);
  const a1 = nodesById.get('a1')!;
  assert.ok(skipY <= a1.y - BADGE_CLEARANCE - 6 || skipY >= a1.y + a1.height + 6, `skip y=${skipY} slices a1 top outgoing badge`);
});

function foldFixture() {
  const tasks = ['t0', 't1', 't2'].map((id, position) => ({ id, position }) as Task);
  const points = [['a', 'b', 'c'], ['h', 'i', 'j'], ['x', 'y', 'z', 'q']].flatMap((ids, index) =>
    ids.map(id => ({ id, taskId: tasks[index].id, createdAt: id, status: id === 'b' || id === 'i' ? 'done' : 'pending' }) as Point));
  const edges = [
    ['a', 'b'], ['b', 'c'], ['h', 'i'], ['x', 'y'], ['y', 'z'], ['z', 'q'],
    ['b', 'h'], ['h', 'x'], ['b', 'q'], ['c', 'x'],
  ].map(([fromPointId, toPointId]) => ({ id: fromPointId + '>' + toPointId, fromPointId, toPointId }) as Edge);
  const archived = new Map([['c', [points[0]]]]);
  const draw = (state?: GoalFoldState) => computeGraphLayout(tasks, points, edges, [], archived,
    state && resolveGraphFold(tasks, points, edges, [], state, 'trees'));
  return draw;
}

test('fully expanded layout is unchanged; folded lanes and trees keep full counts but no empty grid space', () => {
  const draw = foldFixture();
  assert.deepEqual(draw(expandAll()), draw());
  const trees = draw({ ...expandAll(), baseMode: 'trees' });
  const oneColumn = NODE_WIDTH + 2 * LANE_PADDING_X;
  assert.equal(trees.width, oneColumn + 2 * CANVAS_PAD);
  assert.ok(trees.lanes.every(l => l.width === oneColumn));
  assert.ok(trees.nodes.every(n => n.col === 0));
  assert.equal(trees.nodesById.get('a')?.foldSummary?.total, 2);
  assert.equal(trees.nodesById.get('j')?.foldSummary, undefined);
  assert.equal(trees.lanes[0].pointCount, 3);
  assert.equal(trees.lanes[0].doneCount, 1);
  const layout = draw({ ...expandAll(), baseMode: 'trees', collapsedTaskIds: ['t1'] });
  const [a, folded, last] = layout.lanes;
  assert.equal(folded.collapsed, true);
  assert.equal(folded.height, LANE_HEADER_HEIGHT);
  assert.equal(folded.width, COLLAPSED_LANE_WIDTH);
  assert.equal(folded.width, 560);
  assert.equal(folded.treeCount, 2);
  assert.equal(folded.foldSummary?.total, 3);
  assert.equal(folded.foldSummary?.done, 1);
  assert.equal(folded.y, a.y + a.height + LANE_GAP);
  assert.equal(last.y, folded.y + folded.height + LANE_GAP);
  assert.equal(layout.width, folded.width + 2 * CANVAS_PAD);
  assert.equal(layout.height, last.y + last.height + CANVAS_PAD);
  assert.deepEqual(layout.nodes.map(n => n.point.id), ['a', 'x']);
  assert.equal(layout.edges.length, 1);
  assert.equal(layout.edges[0].crossTaskReturn, true);
  assert.equal(layout.edges[0].proxyFor?.fromPointId, 'b');
  const closed = draw({ ...expandAll(), collapsedTaskIds: ['t0', 't1', 't2'] });
  assert.equal(closed.nodes.length, 0);
  assert.equal(closed.edges.length, 0);
  assert.equal(closed.height, 2 * CANVAS_PAD + 3 * LANE_HEADER_HEIGHT + 2 * LANE_GAP);
});

test('forward proxies use visible ports, clear unrelated cards and keep horizontal trunks out of folded headers', () => {
  const draw = foldFixture();
  const { edges, lanes, nodes, nodesById } = draw({ ...expandAll(), collapsedPointIds: ['a'], collapsedTaskIds: ['t1'] });
  const forward = edges.find(l => l.proxyFor && !l.crossTaskReturn)!;
  assert.deepEqual([forward.edge.fromPointId, forward.edge.toPointId], ['a', 'q']);
  const source = nodesById.get('a')!;
  assert.ok(forward.path.startsWith('M ' + (source.x + source.width) + ' '));
  const y = Number(forward.path.match(/ L [\d.-]+ ([\d.-]+) /)![1]);
  const header = lanes[1];
  assert.ok(y <= header.y - 6 || y >= header.y + header.height + 6);
  for (const { edge, path, crossTaskReturn } of edges) {
    assert.ok(nodesById.has(edge.fromPointId) && nodesById.has(edge.toPointId));
    if (crossTaskReturn) continue;
    for (const p of along(path)) {
      assert.ok(!nodes.some(n => n.point.id !== edge.fromPointId && n.point.id !== edge.toPointId
        && p.x > n.x && p.x < n.x + n.width && p.y > n.y && p.y < n.y + n.height), edge.id);
    }
  }
  assert.deepEqual(computeFocusLineage('a', edges, []).downstreamBlastIds, new Set(['x', 'y', 'z', 'q']));
});

test('same-Task folded branch projects a dashed proxy edge into a visible join, without inventing sibling proxies', () => {
  const task = { id: 't', title: 'T', position: 0 } as unknown as Task;
  const pt = (id: string, i: number) => ({ id, taskId: 't', title: id, status: 'pending', createdAt: String(i).padStart(2, '0') }) as unknown as Point;
  const link = (from: string, to: string) => ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge;

  // Chain 1: r -> a (folded, hides b and b2) -> b/b2 -> m -> d; Chain 2: x -> m -> d (open, keeps m visible).
  const points = [pt('r', 0), pt('a', 1), pt('b', 2), pt('b2', 3), pt('x', 4), pt('m', 5), pt('d', 6)];
  const edges = [link('r', 'a'), link('a', 'b'), link('b', 'm'), link('a', 'b2'), link('b2', 'm'), link('x', 'm'), link('m', 'd')];
  const reads = [{ id: 'read', callerPointId: 'm', targetPointId: 'a', level: 'card' as const, createdAt: '' }];
  const draw = (collapsedPointIds: string[], extraEdges: Edge[] = []) => {
    const allEdges = [...edges, ...extraEdges];
    const fold = resolveGraphFold([task], points, allEdges, [], { ...expandAll(), collapsedPointIds }, 'expanded');
    return computeGraphLayout([task], points, allEdges, reads, new Map(), fold);
  };

  const oneFolded = draw(['a']);
  const proxies = oneFolded.edges.filter(e => e.proxyFor);
  assert.equal(proxies.length, 1, 'multiple hidden paths between a and m deduplicate to one proxy');
  const [proxy] = proxies;
  assert.deepEqual([proxy!.edge.fromPointId, proxy!.edge.toPointId], ['a', 'm']);
  assert.equal(proxy!.proxyFor?.fromPointId, 'b');
  assert.equal(proxy!.proxyFor?.toPointId, 'm');
  assert.equal(proxy!.crossTaskReturn, undefined);
  assert.equal(proxy!.crossReadCount, 0);
  assert.equal(oneFolded.unlinkedCrossReadArcs.length, 1, 'a same-Task proxy does not absorb an unlinked read');
  assert.ok(oneFolded.nodesById.get('m')!.col > oneFolded.nodesById.get('a')!.col, 'visible join stays strictly right of folded upstream');
  for (const p of along(proxy!.path)) {
    assert.ok(!oneFolded.nodes.some(n => n.point.id !== 'a' && n.point.id !== 'm'
      && p.x > n.x && p.x < n.x + n.width && p.y > n.y && p.y < n.y + n.height), 'same-Task proxy passes behind a card');
  }
  assert.deepEqual(computeFocusLineage('a', oneFolded.edges, []).downstreamBlastIds, new Set(['m', 'd']));
  assert.ok(computeFocusLineage('m', oneFolded.edges, []).upstreamIds.has('a'));

  // A direct real edge a -> m takes precedence over the hidden proxy b -> m.
  const withDirect = draw(['a'], [link('a', 'm')]);
  assert.equal(withDirect.edges.filter(e => e.edge.fromPointId === 'a' && e.edge.toPointId === 'm').length, 1);
  assert.equal(withDirect.edges.find(e => e.edge.fromPointId === 'a' && e.edge.toPointId === 'm')?.proxyFor, undefined);

  // A cycle back to the folded representative never emits a self-loop proxy.
  const withCycle = draw(['a'], [link('b', 'a')]);
  assert.equal(withCycle.edges.some(e => e.edge.fromPointId === e.edge.toPointId), false);

  // When both chains are folded so m itself is hidden, no bogus proxy edge is invented between a and x.
  const bothFolded = draw(['a', 'x']);
  assert.equal(bothFolded.edges.some(e => e.proxyFor), false, 'folding both converging chains must not link sibling roots');
  assert.equal(bothFolded.edges.some(e => e.edge.fromPointId === 'a' && e.edge.toPointId === 'x'), false);
  assert.equal(bothFolded.edges.some(e => e.edge.fromPointId === 'x' && e.edge.toPointId === 'a'), false);
});

test('unassigned Points keep their full lane counts while a stale Task fold cannot hide them', () => {
  const points = ['a', 'b'].map(id => ({ id, createdAt: id, taskId: 'missing', status: id === 'a' ? 'pending' : 'done' }) as Point);
  const edges = [{ id: 'a>b', fromPointId: 'a', toPointId: 'b' } as Edge];
  const projection = resolveGraphFold([], points, edges, [], { ...expandAll(), baseMode: 'trees', collapsedTaskIds: ['missing'] }, 'expanded');
  const { lanes, nodes } = computeGraphLayout([], points, edges, [], new Map(), projection);
  assert.equal(lanes[0].isVirtual, true);
  assert.equal(lanes[0].pointCount, 2);
  assert.equal(lanes[0].doneCount, 1);
  assert.deepEqual(nodes.map(n => n.point.id), ['a']);
});
