import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import type { GoalGraphSnapshot, Point } from '../../../shared/types.ts';
import { archivedTaskIds } from '../../../shared/types.ts';
import { getReadyPoints } from './graph.ts';

export type AttentionReason = 'needs_human' | 'failed' | 'done' | 'idle' | 'changed';
type Phase = 'active' | 'done' | 'idle';

export const INITIAL_CURSOR = 'active';
export const isCursor = (value: string) => /^(active|done|idle)(,[\w-]+@[\w-]*)*$/.test(value);

const brief = ({ id, title }: Point) => ({ id, title });
const clip = (text: string | null | undefined) =>
  text && text.length > 400 ? text.slice(0, 400) + '…' : text || null;

/**
 * What in a Goal needs its operator, relative to what a previous cursor already reported.
 * `reason` is null while there is nothing new. The cursor is the phase plus each open question or
 * failure, so asking again or failing again counts as new.
 */
export function assessGoal(
  // resumingPointIds: Points Trifold will resume by itself. Servers without auto-resume omit it.
  graph: GoalGraphSnapshot & { resumingPointIds?: string[] },
  after = INITIAL_CURSOR,
) {
  const { goal, points, edges, runsByPoint } = graph;
  const byId = new Map(points.map(p => [p.id, p]));
  const live = new Set(graph.liveRunIds);
  const resumingIds = new Set(graph.resumingPointIds);
  const runs = (point: Point) => runsByPoint[point.id] ?? [];

  const archived = archivedTaskIds(graph.tasks);
  const active = points.filter(p => !archived.has(p.taskId));
  const gates = points.filter(p => isActiveHumanGate(p, byId, edges, archived));
  const failed = active.filter(p => p.status === 'failed' && !resumingIds.has(p.id));
  // A Point can be done while its process is still exiting.
  const running = points.filter(p => p.status === 'running' || runs(p).some(r => live.has(r.id)));
  const resuming = points.filter(p => resumingIds.has(p.id));
  const doneCount = active.filter(p => p.status === 'done').length;

  const phase: Phase = running.length || resuming.length ? 'active'
    : active.length && doneCount === active.length ? 'done' : 'idle';
  const gateItems = gates.map(p => `${p.id}@${p.questionId!}`);
  // Runs are newest first. After a crash lastRunId can still name the run before the interrupted one.
  const failedItems = failed.map(p => `${p.id}@${runs(p)[0]?.id ?? ''}`);
  const items = [...gateItems, ...failedItems];
  const cursor = [phase, ...items].join();

  const [seenPhase, ...seenItems] = after.split(',');
  const isNew = (item: string) => !seenItems.includes(item);
  const open = new Set([...gates, ...failed].map(p => p.id));
  const gone = seenItems.filter(item => !items.includes(item));
  const reason: AttentionReason | null = gateItems.some(isNew) ? 'needs_human'
    : failedItems.some(isNew) ? 'failed'
    : phase !== seenPhase && phase !== 'active' ? phase
    : phase !== seenPhase || gone.length ? 'changed' : null;

  return {
    reason, cursor, phase,
    goal: { id: goal.id, title: goal.title, cwd: goal.cwd, remote: goal.remote, autoAdvance: goal.autoAdvance },
    progress: { done: doneCount, total: active.length },
    needsHuman: gates.map(p => ({
      ...brief(p), questionId: p.questionId!,
      question: p.pendingQuestion?.question || p.prompt, options: p.pendingQuestion?.options ?? [],
      // Set when earlier work changed after the person had decided.
      previousAnswer: p.pendingQuestion?.answer ?? null, askedAgain: p.pendingQuestion?.answeredAt ? p.staleReason : null,
      // A worker that asked mid-run continues with the answer. A gate without runs only records it.
      rerunsAfterAnswer: p.pendingQuestion?.unconfirmedReply ? null : runs(p).length > 0,
    })),
    failed: failed.map(p => ({ ...brief(p), error: clip(runs(p)[0]?.error) })),
    running: running.map(p => ({
      ...brief(p), harness: p.harness, startedAt: runs(p).find(r => live.has(r.id))?.startedAt ?? null,
    })),
    resuming: resuming.map(brief),
    stale: active.filter(p => p.status === 'stale').map(p => ({ ...brief(p), reason: p.staleReason })),
    ready: getReadyPoints(points, edges).filter(p => !archived.has(p.taskId)).map(brief),
    // Reported earlier and settled since, for example answered in the web UI.
    resolved: [...new Set(gone.map(item => item.split('@')[0]))].filter(id => !open.has(id)).map(id => {
      const point = byId.get(id);
      const conclusion = point?.conclusion;
      return {
        id, title: point?.title ?? null, status: point?.status ?? 'deleted',
        // The last highlight of a human answer is "question → answer". Cutting it would lose the answer.
        outcome: conclusion?.source === 'human_edit' ? conclusion.highlights.at(-1) ?? null : clip(conclusion?.summary),
      };
    }),
  };
}

export type GoalAttention = ReturnType<typeof assessGoal>;
