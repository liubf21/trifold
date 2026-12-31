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

export const RECENT_DONE_WINDOW_HOURS_OPTIONS = [1, 2, 6, 24, 72, 168] as const;
export type RecentDoneWindowHours = (typeof RECENT_DONE_WINDOW_HOURS_OPTIONS)[number];
export const DEFAULT_RECENT_DONE_HOURS: RecentDoneWindowHours = 2;
export const RECENT_DONE_WINDOW_MS = DEFAULT_RECENT_DONE_HOURS * 60 * 60 * 1000;
export const RECENT_DONE_PREVIEW_LIMIT = 3;

export function parseRecentDoneHours(value: unknown): RecentDoneWindowHours {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  return (RECENT_DONE_WINDOW_HOURS_OPTIONS as readonly number[]).includes(n)
    ? (n as RecentDoneWindowHours)
    : DEFAULT_RECENT_DONE_HOURS;
}

export type InboxRunLike = Pick<RunSummary, 'status' | 'model' | 'sessionStrategy' | 'endedAt'>;

export interface GlobalInboxEntry {
  point: Point;
  doneAt: string | null;
  /** True when kept in Overview via explicit human follow (`point.pinned`) outside active operational states. */
  pinnedFollow: boolean;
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

function parseMs(iso: string | null | undefined): number {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? 0 : ms;
}

function buildChildrenMap(points: readonly Point[], edges: readonly Edge[]) {
  const byId = new Map(points.map(p => [p.id, p]));
  const childrenByFrom = new Map<string, Point[]>();
  for (const edge of edges) {
    const child = byId.get(edge.toPointId);
    if (!child) continue;
    const list = childrenByFrom.get(edge.fromPointId);
    if (list) list.push(child);
    else childrenByFrom.set(edge.fromPointId, [child]);
  }
  return { byId, childrenByFrom };
}

/** Whether a completed Point is an unarchived frontier (no unarchived downstream has progressed past it). */
export function isDoneFrontierPoint(
  point: Point,
  snapshot: InboxGraphInput,
): boolean {
  const live = new Set(snapshot.liveRunIds);
  if (inboxEffectiveStatus(point, live) !== 'done') return false;
  const archived = archivedTaskIds(snapshot.tasks);
  if (archived.has(point.taskId)) return false;
  const { byId, childrenByFrom } = buildChildrenMap(snapshot.points, snapshot.edges);
  const children = childrenByFrom.get(point.id);
  return !children?.some(child => isSupersedingChild(child, byId, snapshot.edges, archived, live));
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
 * Includes actionable points (`running`, `failed`, active `needs_human`), explicitly pinned
 * unarchived points (unless a completed point was superseded downstream), and unarchived,
 * non-superseded `done` frontier points whose conclusion is not `native_import`.
 */
export function selectGlobalInboxCandidates({ points, tasks, edges, liveRunIds }: InboxGraphInput): Point[] {
  const archived = archivedTaskIds(tasks);
  const live = new Set(liveRunIds);
  const { byId, childrenByFrom } = buildChildrenMap(points, edges);

  const candidates: Point[] = [];
  for (const point of points) {
    const status = inboxEffectiveStatus(point, live);
    if (status === 'running' || isActiveHumanGate(point, byId, edges) || status === 'failed') {
      candidates.push(point);
      continue;
    }
    if (archived.has(point.taskId)) continue;
    if (status === 'done') {
      const children = childrenByFrom.get(point.id);
      if (children?.some(child => isSupersedingChild(child, byId, edges, archived, live))) continue;
      if (!point.pinned && point.conclusion?.source === 'native_import') continue;
      candidates.push(point);
      continue;
    }
    if (point.pinned) {
      candidates.push(point);
    }
  }
  return candidates;
}

function entryRank(entry: GlobalInboxEntry, live: ReadonlySet<string>): number {
  if (entry.pinnedFollow) return 3;
  switch (inboxEffectiveStatus(entry.point, live)) {
    case 'needs_human': return 0;
    case 'failed': return 1;
    case 'running': return 2;
    case 'done': return 4;
    case 'stale': return 5;
    case 'pending': return 6;
  }
}

/**
 * Select actionable items, explicitly pinned follow-up points (exempt from the recent window),
 * and recently completed unarchived frontier points within `windowMs`.
 */
export function selectGlobalInboxPoints(
  snapshot: InboxSelectionInput | Pick<GoalGraphSnapshot, 'points' | 'tasks' | 'edges' | 'runsByPoint' | 'liveRunIds'>,
  now = Date.now(),
  windowMs = RECENT_DONE_WINDOW_MS,
): GlobalInboxEntry[] {
  const candidates = selectGlobalInboxCandidates(snapshot);
  const live = new Set(snapshot.liveRunIds);
  const byId = new Map(snapshot.points.map(p => [p.id, p]));
  const { runsByPoint, edges } = snapshot;

  const entries: GlobalInboxEntry[] = [];
  for (const point of candidates) {
    const status = inboxEffectiveStatus(point, live);
    if (status === 'running' || isActiveHumanGate(point, byId, edges) || status === 'failed') {
      entries.push({ point, doneAt: null, pinnedFollow: false });
      continue;
    }
    if (status === 'done') {
      const runs = runsByPoint[point.id];
      const doneAt = pointDoneAt(point, runs);
      if (point.pinned) {
        entries.push({ point, doneAt, pinnedFollow: true });
        continue;
      }
      if (isUnrerunNativeImport(point, runs)) continue;
      if (!isRecentDone(doneAt, now, windowMs)) continue;
      entries.push({ point, doneAt, pinnedFollow: false });
      continue;
    }
    if (point.pinned) {
      entries.push({ point, doneAt: null, pinnedFollow: true });
    }
  }

  entries.sort((a, b) => {
    const rankDiff = entryRank(a, live) - entryRank(b, live);
    if (rankDiff !== 0) return rankDiff;
    if (a.pinnedFollow || inboxEffectiveStatus(a.point, live) === 'done') {
      return parseMs(b.doneAt ?? b.point.updatedAt) - parseMs(a.doneAt ?? a.point.updatedAt);
    }
    return 0;
  });

  return entries;
}

/**
 * Keep Goals with active work or load errors first, then Goals with pinned follow-ups
 * (newest first), then Goals that only have recent completions (newest first).
 */
export function sortGlobalInboxSections<
  T extends { goal: Goal; rows: readonly { point: Point; doneAt: string | null; live?: boolean; pinnedFollow?: boolean }[] | { error: string } },
>(sections: readonly T[]): T[] {
  const activeOrError: T[] = [];
  const pinnedOnly: { section: T; latestMs: number }[] = [];
  const doneOnly: { section: T; latestMs: number }[] = [];
  for (const section of sections) {
    if ('error' in section.rows || section.rows.some(r => !r.pinnedFollow && inboxEffectiveStatus(r.point, Boolean(r.live)) !== 'done')) {
      activeOrError.push(section);
    } else if (section.rows.some(r => r.pinnedFollow)) {
      const latestMs = section.rows.reduce(
        (max, r) => (r.pinnedFollow ? Math.max(max, parseMs(r.doneAt ?? r.point.updatedAt)) : max),
        0,
      );
      pinnedOnly.push({ section, latestMs });
    } else {
      const latestMs = section.rows.reduce((max, r) => Math.max(max, parseMs(r.doneAt)), 0);
      doneOnly.push({ section, latestMs });
    }
  }
  pinnedOnly.sort((a, b) => b.latestMs - a.latestMs);
  doneOnly.sort((a, b) => b.latestMs - a.latestMs);
  return [...activeOrError, ...pinnedOnly.map(d => d.section), ...doneOnly.map(d => d.section)];
}
