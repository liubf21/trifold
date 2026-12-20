import type { Edge, Point, PointDecision } from './types.ts';

/** The decisions that stand: the latest answer to each question, oldest first. Earlier answers to it are history. */
export function standingDecisions(decisions: readonly PointDecision[]): PointDecision[] {
  return decisions.filter((d, i) => !decisions.some((later, j) => j > i && later.question === d.question));
}

/** A question from a worker is due at once. A planned gate waits for all its direct inputs. */
export function isActiveHumanGate(point: Point, pointsById: ReadonlyMap<string, Point>, edges: readonly Edge[],
  archivedTasks?: ReadonlySet<string>): boolean {
  if (point.status !== 'needs_human') return false;
  if (point.pendingQuestion?.runId) return true;
  // Archive hides unstarted plans, not decisions that earlier work has reopened.
  if (archivedTasks?.has(point.taskId) && !point.pendingQuestion?.answeredAt) return false;
  return edges.every(e => e.toPointId !== point.id || pointsById.get(e.fromPointId)?.status === 'done');
}
