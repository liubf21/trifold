import type { Edge, Point } from './types.ts';

// Editing a future gate changes its version, not whether work has started.
export function hasGateWork(point: Point): boolean {
  return Boolean(point.activeRunId || point.lastRunId || point.conclusion);
}

/** A question from a worker is due at once. A planned gate waits for all its direct inputs. */
export function isActiveHumanGate(point: Point, pointsById: ReadonlyMap<string, Point>, edges: readonly Edge[]): boolean {
  return point.status === 'needs_human' && (Boolean(point.pendingQuestion?.runId) ||
    edges.every(e => e.toPointId !== point.id || pointsById.get(e.fromPointId)?.status === 'done'));
}

/** A gate with earlier work pauses auto-advance for the whole Goal even before it is due. */
export function isPausingHumanGate(point: Point, pointsById: ReadonlyMap<string, Point>, edges: readonly Edge[]): boolean {
  return point.status === 'needs_human' && Boolean(point.activeRunId || point.lastRunId || point.conclusion) ||
    isActiveHumanGate(point, pointsById, edges);
}
