import { PointEffort } from './PointEffort.tsx';
import { tr } from '../lib/i18n.ts';
import { useMemo, useState } from 'react';
import { Loader2, Play, X } from 'lucide-react';
import {
  type HarnessKind,
  type HarnessStatus,
  type Point,
  type ReasoningEffort,
  type Task,
} from '../../../shared/types.ts';
import { defaultModelLabel, getHarnessDisplayName } from '../lib/layout.ts';

interface CreatePointModalProps {
  checking: boolean;
  checkFailed: boolean;
  onOpenHarnesses: () => void;
  tasks: Task[];
  points: Point[];
  harnesses: HarnessStatus[];
  defaultHarness?: HarnessKind;
  defaultEffort?: ReasoningEffort;
  defaultTaskId?: string | null;
  continueFromPoint?: Point | null;
  onClose: () => void;
  onCreate: (data: {
    taskId?: string;
    newTaskTitle?: string;
    title: string;
    prompt: string;
    harness?: HarnessKind;
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    dependsOn: string[];
    insertBefore: string[];
    autoRun?: boolean;
  }) => Promise<void>;
}

const NEW_TASK_OPTION = '__new__';

function deriveTitleFromPrompt(prompt: string): string {
  const firstLine = prompt
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find(Boolean) ?? '';
  if (firstLine.length <= 80) return firstLine;
  return firstLine.slice(0, 79).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function CreatePointModal({
  checking,
  checkFailed,
  onOpenHarnesses,
  tasks,
  points,
  harnesses,
  defaultHarness,
  defaultEffort = 'high',
  defaultTaskId,
  continueFromPoint = null,
  onClose,
  onCreate,
}: CreatePointModalProps) {
  const ready = checking || checkFailed ? [] : harnesses.filter(h => h.available);
  const preferredTaskId = continueFromPoint?.taskId ?? defaultTaskId;
  const [taskId, setTaskId] = useState(
    tasks.find(t => t.id === preferredTaskId)?.id ?? tasks[0]?.id ?? NEW_TASK_OPTION,
  );
  const [newTaskTitle, setNewTaskTitle] = useState(tasks.length ? '' : tr('默认任务'));
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [{ harness = defaultHarness, model }, setChoice] = useState({
    harness: continueFromPoint?.harness,
    model: continueFromPoint?.model || 'default',
  });
  const [reasoningEffort, setEffort] = useState(continueFromPoint?.reasoningEffort ?? null);
  const [dependsOn, setDependsOn] = useState<string[]>(continueFromPoint ? [continueFromPoint.id] : []);
  const [insertBefore, setInsertBefore] = useState<string[]>([]);
  const [linkTab, setLinkTab] = useState<'dependsOn' | 'insertBefore'>('dependsOn');
  const [submittingMode, setSubmittingMode] = useState<'create' | 'run' | null>(null);

  const orderedPoints = useMemo(() => {
    if (!continueFromPoint) return points;
    const pinned = points.find((p) => p.id === continueFromPoint.id);
    if (!pinned) return points;
    return [pinned, ...points.filter((p) => p.id !== continueFromPoint.id)];
  }, [points, continueFromPoint?.id]);

  const submitting = submittingMode !== null;
  const creatingNewTask = tasks.length === 0 || taskId === NEW_TASK_OPTION;
  // Never silently redirect a continuation or a paid shortcut after a health refresh.
  const harnessInfo = ready.find(h => h.kind === harness);
  const availableModels = harnessInfo?.models.filter(m => m !== 'default') ?? [];
  const useDefault = model === 'default';
  const defaultId = harnessInfo?.defaultModel;
  const validDefault = !defaultId || defaultId === 'default' || !availableModels.length || availableModels.includes(defaultId);
  const validModel = useDefault ? validDefault : availableModels.includes(model);
  const manualOnly = ready.length === 0;
  const validSelection = Boolean(harnessInfo) && validModel;
  const pointsById = new Map(points.map((p) => [p.id, p]));
  const canRunNow = validSelection && dependsOn.every((id) => pointsById.get(id)?.status === 'done');
  const primaryAutoRun = Boolean(continueFromPoint) && canRunNow;

  const toggleLink = (id: string) => {
    if (linkTab === 'dependsOn') {
      setDependsOn((prev) =>
        prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
      );
      setInsertBefore((prev) => prev.filter((item) => item !== id));
    } else {
      setInsertBefore((prev) =>
        prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
      );
      setDependsOn((prev) => prev.filter((item) => item !== id));
    }
  };

  const trimmedTitle = title.trim();
  const trimmedPrompt = prompt.trim();
  const hasBrief = Boolean(trimmedTitle || trimmedPrompt);
  const validTask = creatingNewTask ? Boolean(newTaskTitle.trim()) : tasks.some(t => t.id === taskId);
  const canSubmit = (manualOnly || validSelection) && hasBrief && validTask && !submitting;

  const submitWith = async (autoRun: boolean) => {
    if (!canSubmit || (autoRun && !canRunNow)) return;
    const finalTitle = trimmedTitle || deriveTitleFromPrompt(trimmedPrompt);
    const finalPrompt = trimmedPrompt || finalTitle;
    setSubmittingMode(autoRun ? 'run' : 'create');
    try {
      await onCreate({
        taskId: creatingNewTask ? undefined : taskId || undefined,
        newTaskTitle: creatingNewTask ? newTaskTitle.trim() : undefined,
        title: finalTitle,
        prompt: finalPrompt,
        harness,
        model: manualOnly || useDefault ? null : model,
        reasoningEffort,
        dependsOn,
        insertBefore,
        autoRun,
      });
      onClose();
    } finally {
      setSubmittingMode(null);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitWith(primaryAutoRun);
  };

  const handleShortcutKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submitWith(primaryAutoRun);
    }
  };

  return (
    <div
      className="tf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={continueFromPoint ? tr('续接探索点') : tr('新建探索点')}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="tf-modal" onSubmit={handleSubmit} onKeyDown={handleShortcutKeyDown}>
        {/* Header */}
        <div
          style={{
            padding: '14px 18px',
            borderBottom: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: 'var(--text-lead)', fontWeight: 600, flexShrink: 0 }}>
              {continueFromPoint ? tr('续接探索点') : tr('新建探索点')}
            </h2>
            {continueFromPoint && (
              <span
                className="tf-badge tf-clamp-1"
                title={tr('承接：{0}', continueFromPoint.title)}
                style={{ maxWidth: 280 }}
              >
                {tr('承接 ·')} {continueFromPoint.title}
              </span>
            )}
          </div>
          <button
            type="button"
            className="tf-icon-btn"
            onClick={onClose}
            aria-label={tr('关闭窗口')}
          >
            <X size={16} />
          </button>
        </div>

        {/* Form Body */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            padding: '16px 18px',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          <div className="tf-create-fields">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <label
                htmlFor="cp-task"
                style={{ fontSize: 'var(--text-caption)', color: 'var(--color-body)', fontWeight: 500 }}
              >
                {tr('所属任务')}
              </label>
              {tasks.length > 0 ? (
                <>
                  <select
                    id="cp-task"
                    className="tf-select"
                    value={taskId}
                    onChange={(e) => setTaskId(e.target.value)}
                  >
                    {tasks.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title}
                      </option>
                    ))}
                    <option value={NEW_TASK_OPTION}>{tr('+ 新建任务…')}</option>
                  </select>
                  {creatingNewTask && (
                    <input
                      className="tf-input"
                      value={newTaskTitle}
                      onChange={(e) => setNewTaskTitle(e.target.value)}
                      placeholder={tr('新任务名称（必填）')}
                      aria-label={tr('新任务名称')}
                      autoFocus
                      required
                    />
                  )}
                </>
              ) : (
                <input
                  id="cp-task"
                  className="tf-input"
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                  placeholder={tr('新建任务名称')}
                  required
                />
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div className="tf-settings-label-row">
                <span>{tr('执行器与模型')}</span>
                <button type="button" className="tf-btn tf-btn-sm" onClick={onOpenHarnesses}>
                  {tr('本地执行器')}
                </button>
              </div>
              {manualOnly ? (
                <div role="status" style={{ color: 'var(--color-muted)' }}>
                  {checking ? tr('正在检测本地执行器') : checkFailed ? tr('执行器未连接') : tr('无可用执行器')}
                  {tr('。仅创建，不立即运行。')}
                  {harness && tr('绑定 {0}，可稍后更改。', getHarnessDisplayName(harness))}
                </div>
              ) : (
                <div style={{ display: 'flex', gap: 6 }}>
                  <select
                    id="cp-harness"
                    className="tf-select"
                    aria-label={tr('执行器')}
                    style={{ width: harnessInfo ? 126 : '100%' }}
                    value={harnessInfo?.kind ?? ''}
                    onChange={(e) => {
                      setChoice({ harness: e.target.value as HarnessKind, model: 'default' });
                      setEffort(null);
                    }}
                  >
                    {!harnessInfo && <option value="" disabled>{tr('执行器不可用，请重新选择')}</option>}
                    {ready.map(({ kind }) => (
                      <option key={kind} value={kind}>{getHarnessDisplayName(kind)}</option>
                    ))}
                  </select>
                  {harnessInfo && (
                    <select
                      className="tf-select tf-mono"
                      style={{ flex: 1, minWidth: 0, fontSize: 'var(--text-caption)' }}
                      value={validModel ? model : ''}
                      onChange={(e) => setChoice({ harness: harnessInfo.kind, model: e.target.value })}
                      disabled={!availableModels.length && validModel}
                      aria-label={tr('模型')}
                    >
                      {!validModel && <option value="" disabled>{tr('请重新选择模型')}</option>}
                      {validDefault && (
                        <option value="default">{defaultModelLabel(harnessInfo.kind, harnessInfo, defaultEffort, reasoningEffort)}</option>
                      )}
                      {availableModels.map((m) => (
                        <option key={m} value={m}>{harnessInfo.modelLabels?.[m] ?? m}</option>
                      ))}
                    </select>
                  )}
                </div>
              )}
              {harnessInfo && <PointEffort harness={harnessInfo.kind} value={reasoningEffort} onChange={setEffort} />}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label
              htmlFor="cp-title"
              style={{ fontSize: 'var(--text-caption)', color: 'var(--color-body)', fontWeight: 500 }}
            >
              {tr('标题')}
            </label>
            <input
              id="cp-title"
              className="tf-input"
              placeholder={tr('例如：测试批量完成')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              autoFocus={!continueFromPoint}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label
              htmlFor="cp-prompt"
              style={{ fontSize: 'var(--text-caption)', color: 'var(--color-body)', fontWeight: 500 }}
            >
              {tr('想让 AI 做什么？（标题与要求至少填一项）')}
            </label>
            <textarea
              id="cp-prompt"
              className="tf-textarea"
              rows={4}
              placeholder={tr('例如：为批量完成待办事项写两个测试用例，列出操作和预期结果。')}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              autoFocus={Boolean(continueFromPoint)}
            />
          </div>

          {/* Upstream / Downstream Links */}
          {points.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <span
                  style={{
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-body)',
                    fontWeight: 500,
                  }}
                >
                  {tr('上下游关联（可选）')}
                </span>
                <div className="tf-segmented" role="tablist" aria-label={tr('关联方向')}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={linkTab === 'dependsOn'}
                    className="tf-segmented-item"
                    data-active={linkTab === 'dependsOn' ? 'true' : 'false'}
                    style={{ height: 24, padding: '0 8px', fontSize: 'var(--text-caption)' }}
                    onClick={() => setLinkTab('dependsOn')}
                  >
                    {tr('前置')}{dependsOn.length > 0 ? ` (${dependsOn.length})` : ''}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={linkTab === 'insertBefore'}
                    className="tf-segmented-item"
                    data-active={linkTab === 'insertBefore' ? 'true' : 'false'}
                    style={{ height: 24, padding: '0 8px', fontSize: 'var(--text-caption)' }}
                    onClick={() => setLinkTab('insertBefore')}
                  >
                    {tr('下游')}{insertBefore.length > 0 ? ` (${insertBefore.length})` : ''}
                  </button>
                </div>
              </div>
              <div
                style={{
                  maxHeight: 148,
                  overflowY: 'auto',
                  border: '1px solid var(--color-border)',
                  borderRadius: 'var(--radius-tight)',
                  padding: 6,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                }}
              >
                {orderedPoints.map((p) => {
                  const activeList = linkTab === 'dependsOn' ? dependsOn : insertBefore;
                  const oppositeList = linkTab === 'dependsOn' ? insertBefore : dependsOn;
                  const checked = activeList.includes(p.id);
                  const onOpposite = oppositeList.includes(p.id);
                  const taskName =
                    tasks.find((t) => t.id === p.taskId)?.title ?? '';
                  return (
                    <label
                      key={p.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '5px 8px',
                        borderRadius: 4,
                        cursor: 'pointer',
                        background: checked
                          ? 'var(--color-surface-soft)'
                          : 'transparent',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleLink(p.id)}
                      />
                      <span className="tf-clamp-1" style={{ flex: 1 }}>
                        {p.title}
                      </span>
                      {onOpposite ? (
                        <span
                          style={{
                            fontSize: 'var(--text-caption)',
                            color: 'var(--color-muted)',
                            flexShrink: 0,
                          }}
                        >
                          {linkTab === 'dependsOn' ? tr('已选下游') : tr('已选前置')}
                        </span>
                      ) : taskName ? (
                        <span
                          style={{
                            fontSize: 'var(--text-caption)',
                            color: 'var(--color-muted)',
                            flexShrink: 0,
                          }}
                        >
                          {taskName}
                        </span>
                      ) : null}
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '12px 18px',
            borderTop: '1px solid var(--color-border)',
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8,
          }}
        >
          <button
            type="button"
            className="tf-btn tf-btn-ghost"
            onClick={onClose}
            disabled={submitting}
          >
            {tr('取消')}
          </button>
          {primaryAutoRun ? (
            <>
              <button
                type="button"
                className="tf-btn"
                disabled={!canSubmit}
                onClick={() => void submitWith(false)}
              >
                {submittingMode === 'create' ? <Loader2 size={14} className="animate-spin" /> : null}
                <span>{tr('仅创建')}</span>
              </button>
              <button
                type="submit"
                className="tf-btn tf-btn-primary"
                disabled={!canSubmit}
                title={tr('创建并立即续跑（⌘/Ctrl+Enter）')}
              >
                {submittingMode === 'run' ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Play size={13} />
                )}
                <span>{tr('创建并运行')}</span>
              </button>
            </>
          ) : (
            <>
              {canRunNow && (
                <button
                  type="button"
                  className="tf-btn"
                  disabled={!canSubmit}
                  onClick={() => void submitWith(true)}
                >
                  {submittingMode === 'run' ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Play size={13} />
                  )}
                  <span>{tr('创建并运行')}</span>
                </button>
              )}
              <button
                type="submit"
                className="tf-btn tf-btn-primary"
                disabled={!canSubmit}
              >
                {submittingMode === 'create' ? <Loader2 size={14} className="animate-spin" /> : null}
                <span>{tr('创建探索点')}</span>
              </button>
            </>
          )}
        </div>
      </form>
    </div>
  );
}
