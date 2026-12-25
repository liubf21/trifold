import type { Point, Task } from '../../../shared/types.ts';

export type LinkCandidate = Pick<Point, 'id' | 'title' | 'prompt' | 'taskId'>;

export interface FilterLinkCandidatesOptions {
  /** Task ID whose points should appear ahead of cross-task matches with the same match quality. */
  preferredTaskId?: string | null;
}

/**
 * Filter and rank candidate Points for upstream/downstream linking.
 *
 * Matches space-separated tokens case-insensitively across title, task title,
 * point ID, and prompt. Ranking prefers title matches over task/ID/prompt
 * matches and preserves original relative order within equal ranks.
 */
export function filterLinkCandidates<T extends LinkCandidate>(
  points: readonly T[],
  tasksById: ReadonlyMap<string, Pick<Task, 'title'>>,
  query: string,
  options?: FilterLinkCandidatesOptions,
): T[] {
  const preferredTaskId = options?.preferredTaskId ?? null;
  const normalized = query.trim().toLowerCase();

  if (!normalized) {
    if (!preferredTaskId) return [...points];
    const sameTask: T[] = [];
    const otherTasks: T[] = [];
    for (const point of points) {
      if (point.taskId === preferredTaskId) sameTask.push(point);
      else otherTasks.push(point);
    }
    return [...sameTask, ...otherTasks];
  }

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const scored: Array<{ point: T; rank: number; taskPenalty: number; index: number }> = [];

  for (let index = 0; index < points.length; index++) {
    const point = points[index];
    const title = point.title.toLowerCase();
    const taskTitle = (tasksById.get(point.taskId)?.title ?? '').toLowerCase();
    const id = point.id.toLowerCase();
    const prompt = point.prompt.toLowerCase();

    let allInTitle = true;
    let allInTitleOrTask = true;
    let allInMeta = true;
    let matched = true;

    for (const token of tokens) {
      const inTitle = title.includes(token);
      if (!inTitle) allInTitle = false;
      const inTask = inTitle || taskTitle.includes(token);
      if (!inTask) allInTitleOrTask = false;
      const inMeta = inTask || id.includes(token);
      if (!inMeta) allInMeta = false;
      if (!inMeta && !prompt.includes(token)) {
        matched = false;
        break;
      }
    }

    if (!matched) continue;

    let rank: number;
    if (title.startsWith(normalized)) rank = 0;
    else if (title.includes(normalized)) rank = 1;
    else if (allInTitle) rank = 2;
    else if (allInTitleOrTask) rank = 3;
    else if (allInMeta) rank = 4;
    else rank = 5;

    const taskPenalty = preferredTaskId && point.taskId === preferredTaskId ? 0 : 1;
    scored.push({ point, rank, taskPenalty, index });
  }

  scored.sort((a, b) => (a.rank - b.rank) || (a.taskPenalty - b.taskPenalty) || (a.index - b.index));
  return scored.map((entry) => entry.point);
}
