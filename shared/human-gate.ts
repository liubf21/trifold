import type { Edge, Point } from './types.ts';

// Editing a future gate changes its version, not whether work has started.
export function hasGateWork(point: Point): boolean {
  return Boolean(point.activeRunId || point.lastRunId || point.conclusion);
}

export function isActiveHumanGate(point: Point, pointsById: ReadonlyMap<string, Point>, edges: readonly Edge[]): boolean {
  if (point.status !== 'needs_human') return false;
  return hasGateWork(point) ||
    edges.every(e => e.toPointId !== point.id || pointsById.get(e.fromPointId)?.status === 'done');
}
