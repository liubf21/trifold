import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import {
  archivedTaskIds,
  type Edge,
  type Goal,
  type GoalGraphSnapshot,
  type Point,
  type Run,
} from '../../../shared/types.ts';

export const RECENT_DONE_WINDOW_MS = 60 * 60 * 1000;
export const RECENT_DONE_LIMIT_PER_GOAL = 3;

export interface GlobalInboxEntry {
  point: Point;
  doneAt: string | null;
}

const RANK: Record<Point['status'], number> = {
  needs_human: 0,
  failed: 1,
  running: 2,
  done: 3,
  stale: 4,
  pending: 5,
};

export function pointDoneAt(point: Point, runs: readonly Run[] = []): string | null {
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

function isUnrerunNativeImport(point: Point, runs: readonly Run[] = []): boolean {
  if (point.conclusion?.source === 'native_import') return true;
  const latestDone = runs.find(r => r.status === 'done');
  return Boolean(latestDone && latestDone.model === 'native' && latestDone.sessionStrategy === null);
}

function isSupersedingChild(
  child: Point | undefined,
  byId: ReadonlyMap<string, Point>,
  edges: readonly Edge[],
  archived: ReadonlySet<string>,
): boolean {
  if (!child || archived.has(child.taskId)) return false;
  return child.status === 'running'
    || child.status === 'done'
    || child.status === 'failed'
    || isActiveHumanGate(child, byId, edges);
}

/**
 * Select actionable items plus recently completed unarchived frontier points.
 * A completed point is hidden once any unarchived downstream point has progressed
 * past it (running, done, failed, or an active human gate), keeping at most `maxDone`
 * newest frontier completions within `windowMs` for the Goal.
 */
export function selectGlobalInboxPoints(
  snapshot: Pick<GoalGraphSnapshot, 'points' | 'tasks' | 'edges' | 'runsByPoint'>,
  now = Date.now(),
  windowMs = RECENT_DONE_WINDOW_MS,
  maxDone = RECENT_DONE_LIMIT_PER_GOAL,
): GlobalInboxEntry[] {
  const { points, tasks, edges, runsByPoint } = snapshot;
  const archived = archivedTaskIds(tasks);
  const byId = new Map(points.map(p => [p.id, p]));
  const childrenByFrom = new Map<string, Point[]>();
  for (const edge of edges) {
    const child = byId.get(edge.toPointId);
    if (!child) continue;
    const list = childrenByFrom.get(edge.fromPointId);
    if (list) list.push(child);
    else childrenByFrom.set(edge.fromPointId, [child]);
  }

  const entries: GlobalInboxEntry[] = [];
  for (const point of points) {
    if (point.status === 'running' || isActiveHumanGate(point, byId, edges) || point.status === 'failed') {
      entries.push({ point, doneAt: null });
      continue;
    }
    if (point.status !== 'done' || archived.has(point.taskId)) continue;
    const runs = runsByPoint[point.id];
    if (isUnrerunNativeImport(point, runs)) continue;
    const children = childrenByFrom.get(point.id);
    if (children?.some(child => isSupersedingChild(child, byId, edges, archived))) continue;
    const doneAt = pointDoneAt(point, runs);
    if (!isRecentDone(doneAt, now, windowMs)) continue;
    entries.push({ point, doneAt });
  }

  entries.sort((a, b) => {
    const rankDiff = RANK[a.point.status] - RANK[b.point.status];
    if (rankDiff !== 0) return rankDiff;
    if (a.point.status === 'done' && b.point.status === 'done') {
      return Date.parse(b.doneAt!) - Date.parse(a.doneAt!);
    }
    return 0;
  });

  let doneCount = 0;
  return entries.filter(entry => entry.point.status !== 'done' || ++doneCount <= maxDone);
}

/**
 * Keep Goals with active work or load errors ahead of Goals that only have recent completions,
 * and order completion-only Goals by their newest completion first.
 */
export function sortGlobalInboxSections<
  T extends { goal: Goal; rows: readonly { point: Point; doneAt: string | null }[] | { error: string } },
>(sections: readonly T[]): T[] {
  const activeOrError: T[] = [];
  const doneOnly: { section: T; latestMs: number }[] = [];
  for (const section of sections) {
    if ('error' in section.rows || section.rows.some(r => r.point.status !== 'done')) {
      activeOrError.push(section);
    } else {
      const latestMs = section.rows.reduce((max, r) => Math.max(max, r.doneAt ? Date.parse(r.doneAt) : 0), 0);
      doneOnly.push({ section, latestMs });
    }
  }
  doneOnly.sort((a, b) => b.latestMs - a.latestMs);
  return [...activeOrError, ...doneOnly.map(d => d.section)];
}
