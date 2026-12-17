import type { Edge, Point } from './types.ts';

/** A question from a worker is due at once. A planned gate waits for all its direct inputs. */
export function isActiveHumanGate(point: Point, pointsById: ReadonlyMap<string, Point>, edges: readonly Edge[],
  archivedTasks?: ReadonlySet<string>): boolean {
  if (point.status !== 'needs_human') return false;
  // Archiving hides planned work in operator views, not questions from workers already dispatched.
  if (point.pendingQuestion?.runId) return true;
  return !archivedTasks?.has(point.taskId) &&
    edges.every(e => e.toPointId !== point.id || pointsById.get(e.fromPointId)?.status === 'done');
}
