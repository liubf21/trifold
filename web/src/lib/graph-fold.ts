import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import type { Edge, Point, Task } from '../../../shared/types.ts';
import { comparePointOrder, isPointLive } from './layout.ts';

export type GraphDefaultFold = 'expanded' | 'trees';

export interface GoalFoldState {
  /** Omit to inherit the browser preference. */
  baseMode?: GraphDefaultFold;
  /** Only roots opened against the 'trees' default need a persistent exception. */
  expandedPointIds: string[];
  collapsedPointIds: string[];
  collapsedTaskIds: string[];
}

export interface FoldSummary {
  total: number;
  done: number;
  /** Observed processes, independent of status (a committed Point may still be exiting). */
  live: number;
  needsHuman: number;
  failed: number;
  stale: number;
  /** Pending Points and future gates. Unobserved running Points are neither live nor pending. */
  pending: number;
}

export interface GraphFoldOptions {
  /** Reveal strict in-Task ancestors as well as the containing lane, without saving the override. */
  autoRevealPointIds?: ReadonlySet<string>;
  /** Open these lanes without disturbing tree folds. */
  autoRevealTaskIds?: ReadonlySet<string>;
  /** Supply GraphCanvas's full index when archived inputs are absent from the drawing. */
  pointsById?: ReadonlyMap<string, Point>;
}

export interface GraphFoldProjection {
  effectiveMode: GraphDefaultFold;
  treeCountByTask: ReadonlyMap<string, number>;
  rootPointIds: ReadonlySet<string>;
  /** Only Points with in-Task children. Count a branch on demand, not on every graph refresh. */
  branches: ReadonlyMap<string, ReadonlySet<string>>;
  /** Propagation stops, including redundant cuts in diamonds. Render decks only for hiddenByNode. */
  collapsedPointIds: ReadonlySet<string>;
  collapsedTaskIds: ReadonlySet<string>;
  visiblePointIds: ReadonlySet<string>;
  /** Overlap is intentional: a hidden join may be reachable from several folded cards. */
  hiddenByNode: ReadonlyMap<string, ReadonlySet<string>>;
  hiddenRepresentativeByPointId: ReadonlyMap<string, string>;
  nodeFoldSummaries: ReadonlyMap<string, FoldSummary>;
  /** Whole-lane counts, including hidden Points, whether the lane is open or closed. */
  taskFoldSummaries: ReadonlyMap<string, FoldSummary>;
  anyFoldable: boolean;
  /** Tree toggle state before temporary reveals, independent of the lane toggles. */
  allTreesFolded: boolean;
}

const defaultKey = 'trifold-graph-default-fold';
const goalsKey = 'trifold-graph-fold-v1';
const maxGoals = 40;
let unsavedDefault: GraphDefaultFold | undefined;

export function getDefaultGraphFold(): GraphDefaultFold {
  if (typeof window === 'undefined') return 'expanded';
  if (unsavedDefault) return unsavedDefault;
  try {
    return window.localStorage.getItem(defaultKey) === 'trees' ? 'trees' : 'expanded';
  } catch {
    return 'expanded';
  }
}

export function setDefaultGraphFold(mode: GraphDefaultFold) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(defaultKey, mode);
    unsavedDefault = undefined;
  } catch {
    unsavedDefault = mode;
  }
  window.dispatchEvent(new Event(defaultKey));
}

export function subscribeDefaultGraphFold(refresh: () => void) {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === defaultKey || event.key === null) refresh();
  };
  window.addEventListener(defaultKey, refresh);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(defaultKey, refresh);
    window.removeEventListener('storage', onStorage);
  };
}

function emptyState(): GoalFoldState {
  return { expandedPointIds: [], collapsedPointIds: [], collapsedTaskIds: [] };
}

function validState(value: unknown): value is GoalFoldState {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<GoalFoldState>;
  return (s.baseMode === undefined || s.baseMode === 'trees' || s.baseMode === 'expanded')
    && [s.expandedPointIds, s.collapsedPointIds, s.collapsedTaskIds].every(
      ids => Array.isArray(ids) && ids.every(id => typeof id === 'string'));
}

function savedGoals(): Map<string, GoalFoldState> {
  const goals = new Map<string, GoalFoldState>();
  if (typeof window === 'undefined') return goals;
  try {
    const entries: unknown = JSON.parse(window.localStorage.getItem(goalsKey) ?? '[]');
    if (Array.isArray(entries)) {
      for (const entry of entries.slice(-maxGoals)) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && validState(entry[1])) goals.set(entry[0], entry[1]);
      }
    }
  } catch {
    // Damaged JSON or blocked storage: inherit the browser default.
  }
  return goals;
}

export function loadGoalFoldState(goalId: string): GoalFoldState {
  return savedGoals().get(goalId) ?? emptyState();
}

export function saveGoalFoldState(goalId: string, state: GoalFoldState) {
  if (typeof window === 'undefined') return;
  const goals = savedGoals();
  goals.delete(goalId);
  goals.set(goalId, state);
  try {
    window.localStorage.setItem(goalsKey, JSON.stringify([...goals].slice(-maxGoals)));
  } catch {
    // The caller's in-memory state still works when storage is denied or full.
  }
}

export function toggleTaskFold(state: GoalFoldState, taskId: string): GoalFoldState {
  const ids = state.collapsedTaskIds;
  return { ...state, collapsedTaskIds: ids.includes(taskId) ? ids.filter(id => id !== taskId) : [...ids, taskId] };
}

function openPoints(state: GoalFoldState, ids: ReadonlySet<string>, root?: string): GoalFoldState {
  const expandedPointIds = root && !state.expandedPointIds.includes(root)
    ? [...state.expandedPointIds, root] : state.expandedPointIds;
  const collapsedPointIds = state.collapsedPointIds.filter(id => !ids.has(id));
  if (expandedPointIds === state.expandedPointIds && collapsedPointIds.length === state.collapsedPointIds.length) return state;
  return { ...state, expandedPointIds, collapsedPointIds };
}

/** An isolated Point can become a foldable root as soon as its first child arrives. */
export function expandNodeForChild(state: GoalFoldState, pointId: string, projection: GraphFoldProjection): GoalFoldState {
  const root = projection.effectiveMode === 'trees' && projection.rootPointIds.has(pointId);
  return openPoints(state, new Set([pointId]), root ? pointId : undefined);
}

export function toggleNodeFold(state: GoalFoldState, pointId: string, projection: GraphFoldProjection): GoalFoldState {
  if (!projection.branches.has(pointId)) return state;
  if (projection.collapsedPointIds.has(pointId)) return expandNodeForChild(state, pointId, projection);
  return {
    ...state,
    expandedPointIds: state.expandedPointIds.filter(id => id !== pointId),
    collapsedPointIds: [...new Set([...state.collapsedPointIds, pointId])],
  };
}

export function foldAllTrees(state: GoalFoldState): GoalFoldState {
  return { ...emptyState(), baseMode: 'trees', collapsedTaskIds: state.collapsedTaskIds };
}

export function expandAll(): GoalFoldState {
  return { ...emptyState(), baseMode: 'expanded' };
}

type Adjacency = ReadonlyMap<string, Iterable<string>>;

// Set iteration visits newly appended entries in BFS order, including on cyclic input.
function walk(seeds: Iterable<string>, links: Adjacency, stops?: ReadonlySet<string>) {
  const reached = new Set(seeds);
  for (const id of reached) {
    if (stops?.has(id)) continue;
    for (const next of links.get(id) ?? []) reached.add(next);
  }
  return reached;
}

export function countDescendants(projection: GraphFoldProjection, pointId: string): number {
  return walk([pointId], projection.branches).size - 1;
}

function indexGraph(points: readonly Point[], edges: readonly Edge[], state: GoalFoldState, defaultMode: GraphDefaultFold) {
  const byId = new Map([...points].sort(comparePointOrder).map(p => [p.id, p]));
  const children = new Map<string, Set<string>>();
  const parents = new Map<string, string[]>();
  for (const id of byId.keys()) parents.set(id, []);
  for (const { fromPointId: from, toPointId: to } of edges) {
    const source = byId.get(from);
    if (!source || from === to || source.taskId !== byId.get(to)?.taskId) continue;
    const outputs = children.get(from) ?? new Set<string>();
    if (outputs.has(to)) continue;
    outputs.add(to);
    children.set(from, outputs);
    parents.get(to)!.push(from);
  }

  const roots = new Set<string>();
  for (const id of byId.keys()) {
    if (!parents.get(id)!.length) roots.add(id);
  }
  // Do this before applying any folds. A cycle can also feed a join in a rooted component.
  const covered = walk(roots, children);
  for (const id of byId.keys()) {
    if (covered.has(id)) continue;
    roots.add(id);
    for (const next of walk([id], children, covered)) covered.add(next);
  }

  const effectiveMode = state.baseMode ?? defaultMode;
  const collapsed = new Set(state.collapsedPointIds.filter(id => children.has(id)));
  if (effectiveMode === 'trees') {
    const expanded = new Set(state.expandedPointIds);
    for (const id of roots) if (children.has(id) && !expanded.has(id)) collapsed.add(id);
  }
  return { byId, children, parents, roots, collapsed, effectiveMode };
}

/** Persist one path with the fewest closed ancestors. Preview/selection overrides instead reveal every input path. */
export function autoExpandForPoint(
  state: GoalFoldState, pointId: string, points: readonly Point[], edges: readonly Edge[], defaultMode: GraphDefaultFold,
): GoalFoldState {
  if ((state.baseMode ?? defaultMode) === 'expanded' && !state.collapsedTaskIds.length && !state.collapsedPointIds.length) return state;
  const { byId, parents, roots, collapsed, effectiveMode } = indexGraph(points, edges, state, defaultMode);
  const point = byId.get(pointId);
  if (!point) return state;
  const open = state.collapsedTaskIds.includes(point.taskId) ? toggleTaskFold(state, point.taskId) : state;

  // Reverse BFS by number of folds crossed. Open parents cost nothing and stay in the current layer.
  const towardTarget = new Map<string, string>();
  let layer = new Set([pointId]);
  while (layer.size) {
    const deferred = new Set<string>();
    for (const id of layer) {
      if (roots.has(id)) {
        const path = new Set<string>();
        for (let cur = id; cur !== pointId; cur = towardTarget.get(cur)!) {
          if (collapsed.has(cur)) path.add(cur);
        }
        return openPoints(open, path, effectiveMode === 'trees' && path.has(id) ? id : undefined);
      }
      const inputs = parents.get(id)!;
      if (inputs.length > 1) inputs.sort((a, b) => comparePointOrder(byId.get(a)!, byId.get(b)!));
      for (const parent of inputs) {
        if (parent === pointId || towardTarget.has(parent)) continue;
        towardTarget.set(parent, id);
        (collapsed.has(parent) ? deferred : layer).add(parent);
      }
    }
    layer = deferred;
  }
  return open;
}

function countComponents(tasks: readonly Task[], graph: ReturnType<typeof indexGraph>) {
  const { byId, roots, parents, children } = graph;
  const treeCountByTask = new Map(tasks.map(t => [t.id, 0]));
  const seen = new Set<string>();
  for (const root of roots) {
    if (seen.has(root)) continue;
    const taskId = byId.get(root)!.taskId;
    const count = treeCountByTask.get(taskId);
    if (count === undefined) continue;
    treeCountByTask.set(taskId, count + 1);
    const component = new Set([root]);
    for (const id of component) {
      seen.add(id);
      for (const next of children.get(id) ?? []) component.add(next);
      for (const prev of parents.get(id)!) component.add(prev);
    }
  }
  return treeCountByTask;
}

function emptySummary(): FoldSummary {
  return { total: 0, done: 0, live: 0, needsHuman: 0, failed: 0, stale: 0, pending: 0 };
}

export function resolveGraphFold(
  tasks: readonly Task[], points: readonly Point[], edges: readonly Edge[], liveRunIds: readonly string[],
  foldState: GoalFoldState, defaultMode: GraphDefaultFold, options: GraphFoldOptions = {},
): GraphFoldProjection {
  const graph = indexGraph(points, edges, foldState, defaultMode);
  const { byId, children, parents, roots, collapsed, effectiveMode } = graph;
  const treeCountByTask = countComponents(tasks, graph);
  const allTreesFolded = children.size > 0 && [...roots].every(id => !children.has(id) || collapsed.has(id));
  const taskFoldSummaries = new Map(tasks.map(t => [t.id, emptySummary()]));
  const collapsedTaskIds = new Set(foldState.collapsedTaskIds.filter(id => treeCountByTask.get(id)));
  for (const id of options.autoRevealTaskIds ?? []) collapsedTaskIds.delete(id);
  const inputs = new Set<string>();
  for (const id of options.autoRevealPointIds ?? []) {
    const p = byId.get(id);
    if (!p) continue;
    collapsedTaskIds.delete(p.taskId);
    if (collapsed.size) for (const parent of parents.get(id)!) inputs.add(parent);
  }
  // A whole Task may be in the preview. Traverse shared paths just once.
  for (const ancestor of walk(inputs, parents)) collapsed.delete(ancestor);
  const openRoots = [...roots].filter(id => !collapsedTaskIds.has(byId.get(id)!.taskId));
  const visiblePointIds = walk(openRoots, children, collapsed);

  const addPoint = (summary: FoldSummary, p: Point) => {
    summary.total++;
    const live = isPointLive(p, liveRunIds);
    if (live) summary.live++;
    if (p.status === 'needs_human') {
      if (isActiveHumanGate(p, options.pointsById ?? byId, edges)) summary.needsHuman++;
      else summary.pending++;
    } else if (!live && p.status !== 'running') summary[p.status]++;
  };
  const nodeFoldSummaries = new Map<string, FoldSummary>();
  const hiddenByNode = new Map<string, Set<string>>();
  for (const [id, point] of byId) {
    const lane = taskFoldSummaries.get(point.taskId);
    if (lane) addPoint(lane, point);
    if (!collapsed.has(id) || !visiblePointIds.has(id)) continue;
    // Stop at visible descendants so an upstream fold never claims nodes already hidden behind a visible downstream fold.
    const seeds = [...(children.get(id) ?? [])].filter(next => !visiblePointIds.has(next));
    if (!seeds.length) continue;
    const descendants = walk(seeds, children, visiblePointIds);
    for (const child of descendants) if (visiblePointIds.has(child)) descendants.delete(child);
    hiddenByNode.set(id, descendants);
    const summary = emptySummary();
    for (const child of descendants) addPoint(summary, byId.get(child)!);
    nodeFoldSummaries.set(id, summary);
  }

  // Multi-source BFS: the first wave to arrive wins. Equal distances break by card order, never by edge order.
  const hiddenRepresentativeByPointId = new Map<string, string>();
  const queue = [...hiddenByNode.keys()];
  for (const id of queue) {
    for (const next of children.get(id) ?? []) {
      if (visiblePointIds.has(next) || hiddenRepresentativeByPointId.has(next)) continue;
      hiddenRepresentativeByPointId.set(next, hiddenRepresentativeByPointId.get(id) ?? id);
      queue.push(next);
    }
  }
  return {
    effectiveMode, treeCountByTask, rootPointIds: roots, branches: children,
    collapsedPointIds: collapsed, collapsedTaskIds, visiblePointIds, hiddenByNode, hiddenRepresentativeByPointId,
    nodeFoldSummaries, taskFoldSummaries, anyFoldable: children.size > 0, allTreesFolded,
  };
}
