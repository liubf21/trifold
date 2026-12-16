import type { Edge, Point } from './types.ts';

/**
 * IDs of Points with unfinished work anywhere before them. Direct inputs are not enough: while earlier work is being
 * redone, the steps after it still hold results, or a person's decision, based on the old version.
 */
export function blockedPointIds(points: Point[], edges: Edge[]): Set<string> {
  const done = new Set(points.filter(p => p.status === 'done').map(p => p.id));
  const blocked = new Set(edges.filter(e => !done.has(e.fromPointId)).map(e => e.toPointId));
  // A Set visits the IDs added during the loop too.
  for (const id of blocked) {
    for (const edge of edges) if (edge.fromPointId === id) blocked.add(edge.toPointId);
  }
  return blocked;
}

export function getReadyPoints(points: Point[], edges: Edge[], includeStale = false): Point[] {
  const blocked = blockedPointIds(points, edges);
  return points.filter(p => !blocked.has(p.id) &&
    (p.status === 'pending' || (includeStale && p.status === 'stale')));
}
