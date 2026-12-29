import { isActiveHumanGate } from './human-gate.ts';
import {
  archivedTaskIds,
  type Edge,
  type Goal,
  type GoalGraphSnapshot,
  type Point,
  type RunSummary,
  type Task,
} from './types.ts';

export const RECENT_DONE_WINDOW_MS = 2 * 60 * 60 * 1000;
export const RECENT_DONE_PREVIEW_LIMIT = 3;

export type InboxRunLike = Pick<RunSummary, 'status' | 'model' | 'sessionStrategy' | 'endedAt'>;

export interface GlobalInboxEntry {
  point: Point;
  doneAt: string | null;
}

export interface InboxGraphInput {
  points: readonly Point[];
  tasks: readonly Task[];
  edges: readonly Edge[];
  liveRunIds?: readonly string[];
}

export interface InboxSelectionInput extends InboxGraphInput {
  runsByPoint: Readonly<Record<string, readonly InboxRunLike[] | undefined>>;
}

const RANK: Record<Point['status'], number> = {
  needs_human: 0,
  failed: 1,
  running: 2,
  done: 3,
  stale: 4,
  pending: 5,
};

/** True while a live worker is still executing this Point (including post-commit reply streaming). */
export function isPointRunningLive(
  point: Pick<Point, 'status' | 'activeRunId'>,
  live: ReadonlySet<string> | boolean,
): boolean {
  const isLive = typeof live === 'boolean' ? live : Boolean(point.activeRunId && live.has(point.activeRunId));
  return isLive && point.status !== 'needs_human';
}

/** User-facing status for inbox classification and display: an early commit stays running until exit. */
export function inboxEffectiveStatus(
  point: Pick<Point, 'status' | 'activeRunId'>,
  live: ReadonlySet<string> | boolean,
): Point['status'] {
  return isPointRunningLive(point, live) ? 'running' : point.status;
}

export function pointDoneAt(point: Point, runs: readonly InboxRunLike[] = []): string | null {
  if (point.status !== 'done') return null;
  return point.conclusion?.updatedAt ?? runs.find(r => r.status === 'done')?.endedAt ?? point.updatedAt;
}

export function isRecentDone(
  doneAt: string | null,
  now = Date.now(),
  windowMs = RECENT_DONE_WINDOW_MS,
): boolean {
  const ms = doneAt ? Date.parse(doneAt) : Number.NaN;
  return !Number.isNaN(ms) && now - ms <= windowMs;
}

function isUnrerunNativeImport(point: Point, runs: readonly InboxRunLike[] = []): boolean {
  if (point.conclusion?.source === 'native_import') return true;
  const latestDone = runs.find(r => r.status === 'done');
  return Boolean(latestDone && latestDone.model === 'native' && latestDone.sessionStrategy === null);
}

function isSupersedingChild(
  child: Point | undefined,
  byId: ReadonlyMap<string, Point>,
  edges: readonly Edge[],
  archived: ReadonlySet<string>,
  live: ReadonlySet<string>,
): boolean {
  if (!child || archived.has(child.taskId)) return false;
  return inboxEffectiveStatus(child, live) === 'running'
    || child.status === 'done'
    || child.status === 'failed'
    || isActiveHumanGate(child, byId, edges);
}

/**
 * Return direct upstream input Points for `pointId` in edge order.
 */
export function directInputPoints(
  pointId: string,
  edges: readonly Edge[],
  pointsById: ReadonlyMap<string, Point>,
): Point[] {
  return edges
    .filter(e => e.toPointId === pointId)
    .map(e => pointsById.get(e.fromPointId))
    .filter((p): p is Point => p !== undefined);
}

/**
 * Build an outgoing adjacency list (`fromPointId -> toPointId[]`) for directed edges.
 */
export function buildOutgoingAdjacency(edges: readonly Edge[]): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.fromPointId);
    if (list) list.push(e.toPointId);
    else adj.set(e.fromPointId, [e.toPointId]);
  }
  return adj;
}

/**
 * Transitive downstream blast radius over directed edges (excluding `pointId` itself).
 */
export function downstreamPointIds(
  pointId: string,
  edges: readonly Edge[],
  adj: ReadonlyMap<string, readonly string[]> = buildOutgoingAdjacency(edges),
): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [pointId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const nexts = adj.get(cur);
    if (!nexts) continue;
    for (const next of nexts) {
      if (next === pointId || visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return visited;
}

/**
 * Pre-select candidate inbox points using only graph state (no runs required).
 * Includes actionable points (`running`, `failed`, active `needs_human`) plus unarchived,
 * non-superseded `done` frontier points whose conclusion is not `native_import`.
 */
export function selectGlobalInboxCandidates({ points, tasks, edges, liveRunIds }: InboxGraphInput): Point[] {
  const archived = archivedTaskIds(tasks);
  const live = new Set(liveRunIds);
  const byId = new Map(points.map(p => [p.id, p]));
  const childrenByFrom = new Map<string, Point[]>();
  for (const edge of edges) {
    const child = byId.get(edge.toPointId);
    if (!child) continue;
    const list = childrenByFrom.get(edge.fromPointId);
    if (list) list.push(child);
    else childrenByFrom.set(edge.fromPointId, [child]);
  }

  const candidates: Point[] = [];
  for (const point of points) {
    const status = inboxEffectiveStatus(point, live);
    if (status === 'running' || isActiveHumanGate(point, byId, edges) || status === 'failed') {
      candidates.push(point);
      continue;
    }
    if (status !== 'done' || archived.has(point.taskId)) continue;
    if (point.conclusion?.source === 'native_import') continue;
    const children = childrenByFrom.get(point.id);
    if (children?.some(child => isSupersedingChild(child, byId, edges, archived, live))) continue;
    candidates.push(point);
  }
  return candidates;
}

/**
 * Select actionable items plus recently completed unarchived frontier points.
 * A completed point is hidden once any unarchived downstream point has progressed
 * past it (running, done, failed, or an active human gate), keeping every frontier
 * completion within `windowMs`; `GlobalInbox` shows the newest
 * `RECENT_DONE_PREVIEW_LIMIT` and collapses the rest.
 */
export function selectGlobalInboxPoints(
  snapshot: InboxSelectionInput | Pick<GoalGraphSnapshot, 'points' | 'tasks' | 'edges' | 'runsByPoint' | 'liveRunIds'>,
  now = Date.now(),
  windowMs = RECENT_DONE_WINDOW_MS,
): GlobalInboxEntry[] {
  const candidates = selectGlobalInboxCandidates(snapshot);
  const live = new Set(snapshot.liveRunIds);
  const { runsByPoint } = snapshot;

  const entries: GlobalInboxEntry[] = [];
  for (const point of candidates) {
    if (inboxEffectiveStatus(point, live) !== 'done') {
      entries.push({ point, doneAt: null });
      continue;
    }
    const runs = runsByPoint[point.id];
    if (isUnrerunNativeImport(point, runs)) continue;
    const doneAt = pointDoneAt(point, runs);
    if (!isRecentDone(doneAt, now, windowMs)) continue;
    entries.push({ point, doneAt });
  }

  entries.sort((a, b) => {
    const statusA = inboxEffectiveStatus(a.point, live);
    const statusB = inboxEffectiveStatus(b.point, live);
    const rankDiff = RANK[statusA] - RANK[statusB];
    if (rankDiff !== 0) return rankDiff;
    if (statusA === 'done' && statusB === 'done') {
      return Date.parse(b.doneAt!) - Date.parse(a.doneAt!);
    }
    return 0;
  });

  return entries;
}

/**
 * Keep Goals with active work or load errors ahead of Goals that only have recent completions,
 * and order completion-only Goals by their newest completion first.
 */
export function sortGlobalInboxSections<
  T extends { goal: Goal; rows: readonly { point: Point; doneAt: string | null; live?: boolean }[] | { error: string } },
>(sections: readonly T[]): T[] {
  const activeOrError: T[] = [];
  const doneOnly: { section: T; latestMs: number }[] = [];
  for (const section of sections) {
    if ('error' in section.rows || section.rows.some(r => inboxEffectiveStatus(r.point, Boolean(r.live)) !== 'done')) {
      activeOrError.push(section);
    } else {
      const latestMs = section.rows.reduce((max, r) => Math.max(max, r.doneAt ? Date.parse(r.doneAt) : 0), 0);
      doneOnly.push({ section, latestMs });
    }
  }
  doneOnly.sort((a, b) => b.latestMs - a.latestMs);
  return [...activeOrError, ...doneOnly.map(d => d.section)];
}
