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

test('a Task box covers only its own columns, and boxes never overlap', () => {
  const tasks = [0, 1, 2].map(i => ({ id: `t${i}`, title: '', position: i }) as unknown as Task);
  const points = ['t0-a', 't0-b', 't1-c', 't1-d', 't2-e'].map((id, i) => ({ id, taskId: id.slice(0, 2), title: '', status: 'pending', createdAt: String(i) }) as unknown as Point);
  const edges = [['t0-a', 't0-b'], ['t0-b', 't1-c'], ['t1-c', 't1-d'], ['t0-a', 't2-e']].map(([from, to]) =>
    ({ id: `${from}>${to}`, fromPointId: from, toPointId: to }) as unknown as Edge);
  for (const archived of [new Map(), new Map([['t1-c', [points[0]!]]])]) {
    const { lanes, nodes } = computeGraphLayout(tasks, points, edges, [], archived);
    for (const n of nodes) {
      const l = lanes.find(lane => lane.taskId === n.taskId)!;
      assert.ok(n.x > l.x && n.x + n.width < l.x + l.width && n.y > l.y && n.y + n.height < l.y + l.height);
    }
    for (const [i, a] of lanes.entries()) for (const b of lanes.slice(i + 1)) {
      assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, `${a.taskId} overlaps ${b.taskId}`);
    }
    assert.equal(lanes[1]!.y, lanes[0]!.y, 'a later step sits beside the first, not below it');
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
