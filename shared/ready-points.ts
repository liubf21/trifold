import type { Edge, Point, RunSummary } from './types.ts';

// Shutdown is not a user stop. Only the latter rules out automatic dispatch.
export const SHUT_DOWN = 'Trifold shut down before completion';
export function stoppedByPerson(run: RunSummary | undefined): boolean {
  return run?.status === 'stopped' && run.error !== SHUT_DOWN;
}

/**
 * IDs of Points with unfinished work anywhere before them. Direct inputs are not enough: while earlier work is being
 * redone, the steps after it still hold results, or a person's decision, based on the old version.
 */
export function blockedPointIds(points: Point[], edges: Edge[]): Set<string> {
  const done = new Set(points.filter(p => p.status === 'done').map(p => p.id));
  const outgoing = new Map<string, string[]>();
  const blocked = new Set<string>();
  for (const { fromPointId, toPointId } of edges) {
    const list = outgoing.get(fromPointId);
    if (list) list.push(toPointId);
    else outgoing.set(fromPointId, [toPointId]);
    if (!done.has(fromPointId)) blocked.add(toPointId);
  }
  // A Set visits the IDs added during the loop too.
  for (const id of blocked) {
    for (const next of outgoing.get(id) ?? []) blocked.add(next);
  }
  return blocked;
}

export function getReadyPoints(points: Point[], edges: Edge[], includeStale = false): Point[] {
  const blocked = blockedPointIds(points, edges);
  return points.filter(p => !blocked.has(p.id) &&
    (p.status === 'pending' || (includeStale && p.status === 'stale')));
}
