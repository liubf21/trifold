import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Edge, Point, Task } from '../shared/types.ts';
import {
  autoExpandForPoint, countDescendants, expandAll, expandNodeForChild, foldAllTrees, getDefaultGraphFold,
  loadGoalFoldState, resolveGraphFold, saveGoalFoldState, setDefaultGraphFold,
  subscribeDefaultGraphFold, toggleNodeFold, toggleTaskFold, type GoalFoldState,
} from '../web/src/lib/graph-fold.ts';
import { computeGraphLayout, getStatusPresentation, runningRunId } from '../web/src/lib/layout.ts';

const task = (id: string, position = 0) => ({ id, position, createdAt: id }) as Task;
const point = (id: string, fields: Partial<Point> = {}) =>
  ({ id, taskId: 't', createdAt: id, status: 'pending', ...fields }) as Point;
const edge = (fromPointId: string, toPointId: string): Edge =>
  ({ id: fromPointId + '>' + toPointId, fromPointId, toPointId, goalId: 'g', createdAt: '' });
const tasks = [task('t'), task('u', 1)];
const state = (fields: Partial<GoalFoldState> = {}): GoalFoldState =>
  ({ expandedPointIds: [], collapsedPointIds: [], collapsedTaskIds: [], ...fields });

test('global defaults fold only roots; an explicit Goal mode wins and nested folds survive reopening', () => {
  const points = ['a', 'b', 'c', 'd'].map(id => point(id));
  const edges = [edge('a', 'b'), edge('b', 'c'), edge('c', 'd')];
  const project = (fold: GoalFoldState) => resolveGraphFold(tasks, points, edges, [], fold, 'trees');
  const folded = project(state());
  assert.deepEqual(folded.rootPointIds, new Set(['a']));
  assert.deepEqual(folded.visiblePointIds, new Set(['a']));
  assert.deepEqual(new Set(folded.branches.keys()), new Set(['a', 'b', 'c']));
  assert.equal(countDescendants(folded, 'a'), 3);
  assert.equal(countDescendants(folded, 'd'), 0);
  assert.equal(folded.anyFoldable, true);
  assert.equal(folded.allTreesFolded, true);

  const open = toggleNodeFold(state(), 'a', folded);
  assert.equal(project(open).visiblePointIds.size, 4);
  const inner = toggleNodeFold(open, 'b', project(open));
  const nested = toggleNodeFold(inner, 'a', project(inner));
  assert.deepEqual(project(nested).hiddenByNode, new Map([['a', new Set(['b', 'c', 'd'])]]));
  const reopened = project(toggleNodeFold(nested, 'a', project(nested)));
  assert.deepEqual(reopened.visiblePointIds, new Set(['a', 'b']));
  assert.equal(reopened.hiddenRepresentativeByPointId.get('d'), 'b');
  assert.equal(reopened.allTreesFolded, false);
  assert.deepEqual(open, state({ expandedPointIds: ['a'] }), 'no in-place mutation');
  assert.deepEqual(foldAllTrees(toggleTaskFold(inner, 't')), state({ baseMode: 'trees', collapsedTaskIds: ['t'] }));
  assert.deepEqual(expandAll(), state({ baseMode: 'expanded' }));
  assert.equal(project(expandAll()).visiblePointIds.size, 4);
});

test('branches, multiple roots and isolated Points count weak components, not sources or paths', () => {
  const points = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => point(id));
  const edges = [edge('a', 'c'), edge('a', 'd'), edge('b', 'c'), edge('c', 'e'), edge('d', 'e'),
    edge('a', 'c'), edge('f', 'f'), edge('missing', 'a')];
  const fold = resolveGraphFold(tasks, points, edges, [], state(), 'trees');
  assert.deepEqual(fold.treeCountByTask, new Map([['t', 2], ['u', 0]]));
  assert.deepEqual(fold.visiblePointIds, new Set(['a', 'b', 'f']));
  assert.deepEqual(fold.hiddenByNode.get('a'), new Set(['c', 'd', 'e']));
  assert.deepEqual(fold.hiddenByNode.get('b'), new Set(['c', 'e']));
  assert.equal(countDescendants(fold, 'a'), 3);
  assert.equal(fold.nodeFoldSummaries.get('a')?.total, 3);
  assert.equal(fold.branches.has('f'), false);
  const single = resolveGraphFold(tasks, [point('f')], [], [], state(), 'trees');
  assert.equal(single.anyFoldable, false);
  assert.equal(single.allTreesFolded, false);
});

test('a diamond has no +0 stack; shared descendants use the nearest visible fold, then creation order', () => {
  const points = ['r', 'a', 'b', 'm', 'd', 'e'].map(id => point(id));
  const edges = [edge('r', 'a'), edge('r', 'b'), edge('a', 'm'), edge('b', 'm'), edge('m', 'd'), edge('d', 'e')];
  const one = resolveGraphFold(tasks, points, edges, [], state({ collapsedPointIds: ['a'] }), 'expanded');
  assert.equal(one.visiblePointIds.size, points.length);
  assert.equal(one.hiddenByNode.size, 0);
  assert.equal(one.nodeFoldSummaries.size, 0);
  assert.equal(one.hiddenRepresentativeByPointId.size, 0);

  const both = state({ collapsedPointIds: ['b', 'a'] });
  const fold = resolveGraphFold(tasks, points, edges, [], both, 'expanded');
  assert.equal(fold.hiddenRepresentativeByPointId.get('e'), 'a');
  assert.deepEqual(fold.hiddenByNode.get('b'), new Set(['m', 'd', 'e']));
  const shuffled = resolveGraphFold(tasks, [...points].reverse(), [...edges].reverse(), [], both, 'expanded');
  assert.deepEqual(shuffled, fold);
  const shortcut = resolveGraphFold(tasks, points, [...edges, edge('b', 'd')], [], both, 'expanded');
  assert.equal(shortcut.hiddenRepresentativeByPointId.get('e'), 'b');
  const nested = resolveGraphFold(tasks, points, edges, [], state({ collapsedPointIds: ['a', 'm'] }), 'expanded');
  assert.equal(nested.hiddenByNode.has('a'), false, 'a visible join stops an upstream fold from claiming its hidden subtree');
  assert.deepEqual(nested.hiddenByNode.get('m'), new Set(['d', 'e']));
  assert.equal(nested.hiddenRepresentativeByPointId.get('d'), 'm');

  // With an exclusive hidden node before a visible folded join, each fold owns only its own hidden segment.
  const crossPoints = ['a', 'b', 'x', 'y', 'm', 'd'].map(id => point(id));
  const crossEdges = [edge('a', 'b'), edge('b', 'm'), edge('x', 'y'), edge('y', 'm'), edge('m', 'd')];
  const segmented = resolveGraphFold(tasks, crossPoints, crossEdges, [], state({ collapsedPointIds: ['a', 'm'] }), 'expanded');
  assert.deepEqual(segmented.hiddenByNode.get('a'), new Set(['b']));
  assert.deepEqual(segmented.hiddenByNode.get('m'), new Set(['d']));
  assert.equal(segmented.hiddenRepresentativeByPointId.get('b'), 'a');
  assert.equal(segmented.hiddenRepresentativeByPointId.get('d'), 'm');
});

test('cycle fallback is deterministic and never drops Points in expanded mode, even with mixed components', () => {
  const points = [point('a'), point('b', { createdAt: '0' }), point('c'), point('x'), point('y'), point('z')];
  const edges = [edge('a', 'b'), edge('b', 'a'), edge('c', 'z'), edge('x', 'y'), edge('y', 'x'), edge('y', 'z')];
  const open = resolveGraphFold(tasks, points, edges, [], state(), 'expanded');
  assert.deepEqual(open.visiblePointIds, new Set(points.map(p => p.id)));
  const fold = resolveGraphFold(tasks, points, edges, [], state(), 'trees');
  assert.equal(fold.treeCountByTask.get('t'), 2);
  assert.deepEqual(fold.visiblePointIds, new Set(['b', 'c', 'x']));
  assert.equal(countDescendants(fold, 'b'), 1);
  assert.deepEqual(fold.hiddenByNode.get('b'), new Set(['a']));
  const revealed = resolveGraphFold(tasks, points, edges, [], state(), 'trees', { autoRevealPointIds: new Set(['a']) });
  assert.ok(revealed.visiblePointIds.has('a'));
});

test('fold summaries use observed runs and full direct inputs, including archived and cross-Task inputs', () => {
  const root = point('root', { status: 'done' });
  const children = [
    point('live', { status: 'running', activeRunId: 'r' }),
    point('unobserved', { status: 'running', activeRunId: 'lost' }),
    point('gate', { status: 'needs_human' }),
    point('future', { status: 'needs_human' }),
    point('asked', { status: 'needs_human', pendingQuestion: { runId: 'old', question: '?', askedAt: '', options: [] } }),
    point('bad', { status: 'failed' }), point('stale', { status: 'stale' }), point('next'),
    point('early', { status: 'done', activeRunId: 'exiting' }),
  ];
  const points = [root, ...children, point('blocker', { taskId: 'u' })];
  const pointsById = new Map([...points, point('archived', { taskId: 'archive', status: 'done' })].map(p => [p.id, p]));
  const edges = [...children.map(p => edge('root', p.id)), edge('archived', 'gate'), edge('blocker', 'future'), edge('bad', 'asked')];
  const project = (fold: GoalFoldState) =>
    resolveGraphFold(tasks, points, edges, ['r', 'exiting'], fold, 'trees', { pointsById });
  const expected = { total: 9, done: 0, live: 2, needsHuman: 2, failed: 1, stale: 1, pending: 2 };
  const open = project(state());
  assert.deepEqual(open.nodeFoldSummaries.get('root'), expected);
  const lane = project(toggleTaskFold(state(), 't'));
  assert.deepEqual(lane.taskFoldSummaries.get('t'), { ...expected, total: 10, done: 1 });
  assert.deepEqual(lane.visiblePointIds, new Set(['blocker']));
  assert.equal(lane.hiddenByNode.size, 0);
  assert.equal(lane.hiddenRepresentativeByPointId.size, 0);
});

test('a saved lane fold cannot strand an empty Task after its last Point moves away', () => {
  const fold = resolveGraphFold(tasks, [point('x', { taskId: 'u' })], [], [], toggleTaskFold(state(), 't'), 'expanded');
  assert.equal(fold.collapsedTaskIds.has('t'), false);
});

test('selection and plan preview temporarily open lanes and all strict ancestors, not the target or unrelated trees', () => {
  const points = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => point(id))
    .concat(point('x', { taskId: 'u' }), point('y', { taskId: 'u' }));
  const edges = [edge('a', 'b'), edge('b', 'd'), edge('c', 'd'), edge('d', 'e'), edge('a', 'f'),
    edge('x', 'y'), edge('y', 'a')];
  const saved = state({ collapsedPointIds: ['b', 'd'], collapsedTaskIds: ['t', 'u', 'gone'] });
  const options = { autoRevealPointIds: new Set(['d', 'unknown']), autoRevealTaskIds: new Set(['u']) };
  const preview = resolveGraphFold(tasks, points, edges, [], saved, 'trees', options);
  assert.deepEqual(preview.visiblePointIds, new Set(['a', 'b', 'c', 'd', 'f', 'x']));
  assert.deepEqual(preview.collapsedTaskIds, new Set());
  assert.deepEqual(preview.hiddenByNode.get('d'), new Set(['e']));
  assert.deepEqual(preview.hiddenByNode.get('x'), new Set(['y']));
  const original = resolveGraphFold(tasks, points, edges, [], saved, 'trees');
  assert.deepEqual(original.collapsedTaskIds, new Set(['t', 'u']));
  assert.equal(original.visiblePointIds.size, 0);
  assert.deepEqual(saved.collapsedTaskIds, ['t', 'u', 'gone']);
});

test('persistent navigation opens the fewest folds on one path; continuing from a leaf can create a new tree', () => {
  const points = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => point(id));
  const edges = [edge('a', 'b'), edge('b', 'd'), edge('c', 'd'), edge('d', 'e')];
  const saved = state({ collapsedPointIds: ['b', 'd'], collapsedTaskIds: ['t', 'u'] });
  const next = autoExpandForPoint(saved, 'd', points, edges, 'trees');
  assert.deepEqual(next, state({ expandedPointIds: ['c'], collapsedPointIds: ['b', 'd'], collapsedTaskIds: ['u'] }));
  assert.deepEqual(resolveGraphFold(tasks, points, edges, [], next, 'trees').visiblePointIds, new Set(['a', 'c', 'd', 'f']));
  assert.equal(autoExpandForPoint(next, 'd', points, edges, 'trees'), next);
  assert.equal(autoExpandForPoint(next, 'missing', points, edges, 'trees'), next);
  const projection = resolveGraphFold(tasks, points, edges, [], next, 'trees');
  const continued = expandNodeForChild(next, 'f', projection);
  const after = resolveGraphFold(tasks, [...points, point('child')], [...edges, edge('f', 'child')], [], continued, 'trees');
  assert.ok(after.visiblePointIds.has('child'));
  assert.ok(resolveGraphFold(tasks, points, edges, [], expandNodeForChild(next, 'd', projection), 'trees').visiblePointIds.has('e'));
});

test('cross-Task edges project both endpoints once, without mutating dependencies or inventing observed reads', () => {
  const points = [point('a'), point('b'), point('c'), point('x', { taskId: 'u' }), point('y', { taskId: 'u' })];
  const edges = [edge('a', 'b'), edge('b', 'c'), edge('x', 'y'), edge('b', 'y'), edge('c', 'y')];
  const reads = [{ id: 'read', callerPointId: 'x', targetPointId: 'a', level: 'card' as const, createdAt: '' }];
  const draw = (links: Edge[], fold: GoalFoldState) =>
    computeGraphLayout(tasks, points, links, reads, new Map(), resolveGraphFold(tasks, points, links, [], fold, 'trees'));
  const layout = draw(edges, state());
  assert.equal(layout.edges.length, 1);
  const [proxy] = layout.edges;
  assert.equal(proxy.proxyFor, edges[3]);
  assert.deepEqual([proxy.edge.fromPointId, proxy.edge.toPointId], ['a', 'x']);
  assert.equal(proxy.crossReadCount, 0);
  assert.equal(layout.unlinkedCrossReadArcs.length, 1, 'reading the representative is not reading the hidden input');
  assert.equal(edges[3].fromPointId, 'b');
  assert.equal(edges[3].toPointId, 'y');
  const direct = draw([...edges, edge('a', 'x')], state());
  assert.equal(direct.edges.length, 1);
  assert.equal(direct.edges[0].proxyFor, undefined, 'a real link takes precedence over a proxy');
  assert.equal(direct.edges[0].crossReadCount, 1);
  assert.equal(draw(edges, toggleTaskFold(state(), 't')).edges.length, 0);
  assert.deepEqual(draw(edges, expandAll()), computeGraphLayout(tasks, points, edges, reads, new Map()));
});

const defaultKey = 'trifold-graph-default-fold';
const goalsKey = 'trifold-graph-fold-v1';
function browser(t: TestContext) {
  const data = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { localStorage }) });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  return data;
}

test('no browser is required, and unavailable storage cannot break the page', t => {
  assert.equal(getDefaultGraphFold(), 'expanded');
  subscribeDefaultGraphFold(() => assert.fail())();
  setDefaultGraphFold('trees');
  saveGoalFoldState('g', foldAllTrees(state()));
  assert.deepEqual(loadGoalFoldState('g'), state());
  browser(t);
  const storage = window.localStorage;
  Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new Error('denied'); } });
  assert.equal(getDefaultGraphFold(), 'expanded');
  setDefaultGraphFold('trees');
  assert.equal(getDefaultGraphFold(), 'trees');
  saveGoalFoldState('g', state());
  assert.deepEqual(loadGoalFoldState('g'), state());
  Object.defineProperty(window, 'localStorage', { value: storage });
  setDefaultGraphFold('expanded');
});

test('browser preference validates stored modes, notifies subscribers and unsubscribes', t => {
  const data = browser(t);
  data.set(defaultKey, 'trees');
  assert.equal(getDefaultGraphFold(), 'trees');
  data.set(defaultKey, 'bad');
  assert.equal(getDefaultGraphFold(), 'expanded');
  let changes = 0;
  const unsubscribe = subscribeDefaultGraphFold(() => changes++);
  setDefaultGraphFold('trees');
  assert.equal(data.get(defaultKey), 'trees');
  assert.equal(getDefaultGraphFold(), 'trees');
  assert.equal(changes, 1);
  unsubscribe();
  setDefaultGraphFold('expanded');
  assert.equal(changes, 1);
});

test('Goal storage survives malformed data and evicts the least recently saved of 40 Goals', t => {
  const data = browser(t);
  for (const bad of ['{', 'null', '{}', '[["g",{"collapsedTaskIds":"t"}]]']) {
    data.set(goalsKey, bad);
    assert.deepEqual(loadGoalFoldState('g'), state());
  }
  const saved = state({ baseMode: 'trees', expandedPointIds: ['a'], collapsedPointIds: ['b'], collapsedTaskIds: ['u'] });
  for (let i = 0; i < 40; i++) saveGoalFoldState('g' + i, saved);
  saveGoalFoldState('g0', expandAll());
  saveGoalFoldState('g40', saved);
  assert.deepEqual(loadGoalFoldState('g0'), expandAll());
  assert.deepEqual(loadGoalFoldState('g1'), state());
  assert.deepEqual(loadGoalFoldState('g2'), saved);
  assert.deepEqual(loadGoalFoldState('g40'), saved);
});

test('deep branches with a join count descendants on demand without recursion or a transitive closure', () => {
  const points = Array.from({ length: 12000 }, (_, i) => point(String(i)));
  const edges = points.slice(1).map((p, i) => edge(points[i].id, p.id));
  edges.push(edge('0', '2'));
  const fold = resolveGraphFold(tasks, points, edges, [], state(), 'trees');
  assert.equal(countDescendants(fold, '0'), points.length - 1);
  assert.equal(countDescendants(fold, '5999'), 6000);
  assert.equal(fold.hiddenRepresentativeByPointId.get('11999'), '0');
  assert.equal(fold.nodeFoldSummaries.get('0')?.total, points.length - 1);
});

test('equally cheap persistent reveal paths are stable under reordered edges', () => {
  const points = ['a', 'b', 'c'].map(id => point(id));
  const edges = [edge('b', 'c'), edge('a', 'c')];
  const open = autoExpandForPoint(state(), 'c', points, edges, 'trees');
  assert.deepEqual(open, autoExpandForPoint(state(), 'c', points, edges.reverse(), 'trees'));
  assert.deepEqual(open.expandedPointIds, ['a']);
});

test('opening a branch does not pin it open under a future browser preference', () => {
  const points = ['a', 'b', 'c'].map(id => point(id));
  const edges = [edge('a', 'b'), edge('b', 'c')];
  const saved = state({ collapsedPointIds: ['a', 'b'] });
  const open = autoExpandForPoint(saved, 'c', points, edges, 'expanded');
  assert.deepEqual(open, state());
  const tree = autoExpandForPoint(saved, 'c', points, edges, 'trees');
  assert.deepEqual(tree, state({ expandedPointIds: ['a'] }));
  const fold = resolveGraphFold(tasks, points, edges, [], state(), 'expanded');
  assert.deepEqual(expandNodeForChild(state(), 'b', fold), state());
});

test('early-committed live runs stay running in status presentation, fold summaries and lane done counts until exit', () => {
  const earlyDone = point('a', { status: 'done', activeRunId: 'r_live' });
  const earlyStale = point('b', { status: 'stale', activeRunId: 'r_stale' });
  const liveGate = point('c', {
    status: 'needs_human', activeRunId: 'r_gate',
    pendingQuestion: { runId: 'r_gate', question: 'Continue?', options: [], askedAt: '2026-12-29T00:00:00Z' },
  });
  const settledDone = point('d', { status: 'done', activeRunId: null });
  const liveRunIds = ['r_live', 'r_stale', 'r_gate'];

  assert.equal(runningRunId(earlyDone, liveRunIds), 'r_live');
  assert.equal(runningRunId(earlyStale, liveRunIds), 'r_stale');
  assert.equal(runningRunId(liveGate, liveRunIds), null);
  assert.equal(runningRunId(settledDone, liveRunIds), null);

  assert.equal(getStatusPresentation('done', true).dotClass, 'tf-dot-running-live');
  assert.equal(getStatusPresentation('done', true).label, '运行中');
  assert.equal(getStatusPresentation('stale', true).dotClass, 'tf-dot-running-live');
  assert.equal(getStatusPresentation('needs_human', true).dotClass, 'tf-dot-needs_human');
  assert.equal(getStatusPresentation('done', false).dotClass, 'tf-dot-done');
  assert.equal(getStatusPresentation('running', false).dotClass, 'tf-dot-running-unobserved');

  const points = [earlyDone, earlyStale, liveGate, settledDone];
  const edges = [edge('a', 'b'), edge('a', 'c'), edge('a', 'd')];
  const whileLive = resolveGraphFold(tasks, points, edges, liveRunIds, state(), 'trees');
  const laneSummary = whileLive.taskFoldSummaries.get('t')!;
  assert.equal(laneSummary.total, 4);
  assert.equal(laneSummary.live, 3);
  assert.equal(laneSummary.done, 1, 'live early-committed done must not be double-counted as done');
  assert.equal(laneSummary.stale, 0, 'live early-committed stale must not be double-counted as stale');
  assert.equal(laneSummary.needsHuman, 1);

  const layoutWhileLive = computeGraphLayout(tasks, points, edges, [], new Map(), whileLive);
  assert.equal(layoutWhileLive.lanes[0]?.doneCount, 1);

  const afterExit = resolveGraphFold(tasks, points, edges, [], state(), 'trees');
  const laneAfter = afterExit.taskFoldSummaries.get('t')!;
  assert.equal(laneAfter.live, 0);
  assert.equal(laneAfter.done, 2);
  assert.equal(laneAfter.stale, 1);
  const layoutAfterExit = computeGraphLayout(tasks, points, edges, [], new Map(), afterExit);
  assert.equal(layoutAfterExit.lanes[0]?.doneCount, 2);
});
