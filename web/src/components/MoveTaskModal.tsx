import { useEffect, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import type { Edge, Goal, Point, Task } from '../../../shared/types.ts';
import { getErrorMessage } from '../lib/api.ts';
import { tr } from '../lib/i18n.ts';
import { isPointLive } from '../lib/layout.ts';
import { goalLabel } from '../lib/starter.ts';

interface MoveTaskModalProps {
  task: Task;
  goals: Goal[];
  points: Point[];
  edges: Edge[];
  liveRunIds: string[];
  onClose: () => void;
  onConfirm: (taskId: string, targetGoal: Goal) => Promise<void>;
}

export function MoveTaskModal({
  task,
  goals,
  points,
  edges,
  liveRunIds,
  onClose,
  onConfirm,
}: MoveTaskModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const destinations = goals.filter((g) => !g.archived && g.id !== task.goalId);
  const [targetGoalId, setTargetGoalId] = useState(destinations[0]?.id ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  const targetGoal = destinations.find((g) => g.id === targetGoalId) ?? destinations[0];
  const taskPoints = points.filter((p) => p.taskId === task.id);
  const taskPointIds = new Set(taskPoints.map((p) => p.id));
  const internalEdgeCount = edges.filter(
    (e) => taskPointIds.has(e.fromPointId) && taskPointIds.has(e.toPointId),
  ).length;
  let incomingBoundaryEdgeCount = 0;
  let outgoingBoundaryEdgeCount = 0;
  for (const edge of edges) {
    const fromInside = taskPointIds.has(edge.fromPointId);
    const toInside = taskPointIds.has(edge.toPointId);
    if (fromInside && !toInside) outgoingBoundaryEdgeCount += 1;
    else if (!fromInside && toInside) incomingBoundaryEdgeCount += 1;
  }
  const boundaryEdgeCount = incomingBoundaryEdgeCount + outgoingBoundaryEdgeCount;
  const hasActiveRun = taskPoints.some(
    (p) => isPointLive(p, liveRunIds) || p.status === 'running' || Boolean(p.activeRunId),
  );
  const hasNativeSessions = taskPoints.some((p) => Boolean(p.nativeSessionId));

  function close() {
    if (!submitting) onClose();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!targetGoal || hasActiveRun || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      await onConfirm(task.id, targetGoal);
    } catch (err) {
      setError(tr('移动失败：{0}', getErrorMessage(err)));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="tf-modal-backdrop tf-dialog"
      aria-label={tr('移动任务')}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <form className="tf-modal tf-goal-form" style={{ maxWidth: 460 }} onSubmit={(e) => void submit(e)}>
        <header>
          <h2>{tr('移动任务')}</h2>
          <button
            type="button"
            className="tf-icon-btn"
            aria-label={tr('关闭窗口')}
            disabled={submitting}
            onClick={close}
          >
            <X size={16} />
          </button>
        </header>
        <div className="tf-goal-fields">
          <div style={{ fontSize: 'var(--text-body)', color: 'var(--color-ink)' }}>
            <strong>{task.title}</strong>
            <div style={{ marginTop: 4, fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
              {internalEdgeCount > 0
                ? tr('包含 {0} 个探索点，将保留 {1} 条任务内依赖连线。', taskPoints.length, internalEdgeCount)
                : tr('包含 {0} 个探索点。', taskPoints.length)}
            </div>
          </div>

          <div className="tf-field">
            <label htmlFor="move-task-goal">{tr('移入目标')}</label>
            {destinations.length > 0 ? (
              <select
                id="move-task-goal"
                className="tf-select"
                aria-label={tr('移入目标')}
                value={targetGoal?.id ?? ''}
                disabled={submitting}
                onChange={(e) => {
                  setTargetGoalId(e.target.value);
                  setError('');
                }}
              >
                {destinations.map((g) => (
                  <option key={g.id} value={g.id}>
                    {goalLabel(g)}
                  </option>
                ))}
              </select>
            ) : (
              <small>{tr('暂无其他可移入的活跃目标，请先新建目标。')}</small>
            )}
          </div>

          {hasActiveRun && (
            <div role="alert" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-danger)' }}>
              {tr('该任务中仍有运行中的探索点，请先停止后再移动。')}
            </div>
          )}

          {boundaryEdgeCount > 0 && (
            <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
              {outgoingBoundaryEdgeCount > 0
                ? tr('跨目标移动将断开本目标内的 {0} 条跨任务依赖连线，并使下游节点需要重跑。', boundaryEdgeCount)
                : tr('跨目标移动将断开本目标内的 {0} 条跨任务依赖连线。', boundaryEdgeCount)}
            </div>
          )}

          {hasNativeSessions && (
            <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
              {tr('移动后将保留完整运行历史，后续运行会在新目标下开启新会话。')}
            </div>
          )}

          {error && (
            <div role="alert" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-danger)' }}>
              {error}
            </div>
          )}
        </div>
        <footer>
          <button type="button" className="tf-btn tf-btn-ghost" disabled={submitting} onClick={close}>
            {tr('取消')}
          </button>
          <button
            type="submit"
            className="tf-btn tf-btn-primary"
            disabled={submitting || !targetGoal || hasActiveRun}
          >
            {submitting && <Loader2 size={14} className="animate-spin" />}
            {tr('确认移动')}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
