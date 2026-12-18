import assert from 'node:assert/strict';
import test from 'node:test';
import type { Edge, Point, Task } from '../shared/types.ts';
import { computeGraphLayout } from '../web/src/lib/layout.ts';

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
  for (const { edge, path } of drawn) {
    for (const { x, y } of along(path)) {
      const hit = nodes.find(n => n.point.id !== edge.fromPointId && n.point.id !== edge.toPointId &&
        x > n.x && x < n.x + n.width && y > n.y && y < n.y + n.height);
      assert.equal(hit?.point.id, undefined, `${edge.id} passes behind a card`);
    }
  }
});

test('each Task gets a full-width left-aligned horizontal lane and boxes never overlap', () => {
  const tasks = [0, 1, 2].map(i => ({ id: `t${i}`, title: '', position: i }) as unknown as Task);
  const points = ['t0-a', 't0-b', 't1-c', 't1-d', 't2-e'].map((id, i) => ({ id, taskId: id.slice(0, 2), title: '', status: 'pending', createdAt: String(i) }) as unknown as Point);
  const edges = [['t0-a', 't0-b'], ['t0-b', 't1-c'], ['t1-c', 't1-d'], ['t0-a', 't2-e']].map(([from, to]) =>
    ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge);
  for (const archived of [new Map(), new Map([['t1-c', [points[0]!]]])]) {
    const { lanes, nodes, nodesById, edges: drawn } = computeGraphLayout(tasks, points, edges, [], archived);
    assert.equal(drawn.length, edges.length);
    for (const n of nodes) {
      const l = lanes.find(lane => lane.taskId === n.taskId)!;
      assert.ok(n.x > l.x && n.x + n.width < l.x + l.width && n.y > l.y && n.y + n.height < l.y + l.height);
    }
    for (const [i, a] of lanes.entries()) for (const b of lanes.slice(i + 1)) {
      assert.equal(a.x, b.x, 'lanes share the same left edge');
      assert.equal(a.width, b.width, 'lanes share the same width');
      assert.ok(a.y + a.height < b.y, `${b.taskId} stacks strictly below ${a.taskId}`);
    }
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
