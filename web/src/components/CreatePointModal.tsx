import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronUp, GripHorizontal, Loader2, Minus, Play, X } from 'lucide-react';
import {
  REMOTE_HARNESS_KINDS,
  supportsRemoteHarness,
  type HarnessKind,
  type HarnessStatus,
  type Point,
  type ReasoningEffort,
  type RemoteExecutionMode,
  type Task,
} from '../../../shared/types.ts';
import { confirmAction } from '../lib/confirm.ts';
import { tr } from '../lib/i18n.ts';
import { defaultModelLabel, getHarnessDisplayName } from '../lib/layout.ts';
import { usePastedImages } from './PastedImages.tsx';
import { PointEffort } from './PointEffort.tsx';

export const NEW_TASK_OPTION = '__new__';

export interface CreatePointDraft {
  goalId: string;
  taskId: string;
  newTaskTitle: string;
  title: string;
  prompt: string;
  harness?: HarnessKind;
  model: string;
  effort: ReasoningEffort | null;
  dependsOn: string[];
  insertBefore: string[];
  linkTab: 'dependsOn' | 'insertBefore';
  continueFromPointId: string | null;
  minimized: boolean;
  offset: { x: number; y: number };
  images: File[];
  focusToken: number;
}

export function createInitialPointDraft(opts: {
  goalId: string;
  tasks: Task[];
  defaultTaskId?: string | null;
  continueFromPoint?: Point | null;
  remoteExecutionMode?: RemoteExecutionMode;
  focusToken: number;
}): CreatePointDraft {
  const { goalId, tasks, defaultTaskId, continueFromPoint = null, remoteExecutionMode, focusToken } = opts;
  const isRemoteHarness = remoteExecutionMode === 'remote-harness';
  const preferredTaskId = continueFromPoint?.taskId ?? defaultTaskId;
  const initialHarness = isRemoteHarness
    ? (continueFromPoint?.harness && supportsRemoteHarness(continueFromPoint.harness)
        ? continueFromPoint.harness
        : REMOTE_HARNESS_KINDS[0])
    : continueFromPoint?.harness;
  return {
    goalId,
    taskId: tasks.find((t) => t.id === preferredTaskId)?.id ?? tasks[0]?.id ?? NEW_TASK_OPTION,
    newTaskTitle: tasks.length ? '' : tr('默认任务'),
    title: '',
    prompt: '',
    harness: initialHarness,
    model: isRemoteHarness && continueFromPoint?.harness && !supportsRemoteHarness(continueFromPoint.harness)
      ? 'default'
      : continueFromPoint?.model || 'default',
    effort: continueFromPoint?.effort ?? null,
    dependsOn: continueFromPoint ? [continueFromPoint.id] : [],
    insertBefore: [],
    linkTab: 'dependsOn',
    continueFromPointId: continueFromPoint?.id ?? null,
    minimized: false,
    offset: { x: 0, y: 0 },
    images: [],
    focusToken,
  };
}

export function hasUnsavedCreateDraft(draft: CreatePointDraft | null): boolean {
  if (!draft) return false;
  return Boolean(draft.title.trim() || draft.prompt.trim() || draft.images.length > 0);
}

interface CreatePointModalProps {
  draft: CreatePointDraft;
  inert?: boolean;
  checking: boolean;
  checkFailed: boolean;
  onOpenHarnesses: () => void;
  tasks: Task[];
  points: Point[];
  harnesses: HarnessStatus[];
  remoteExecutionMode?: RemoteExecutionMode;
  defaultHarness?: HarnessKind;
  defaultEffort?: ReasoningEffort;
  continueFromPoint?: Point | null;
  onUpdateDraft: (updater: (prev: CreatePointDraft) => CreatePointDraft) => void;
  onToggleMinimize: (minimized: boolean) => void;
  onClose: () => void;
  onCreate: (data: {
    taskId?: string;
    newTaskTitle?: string;
    title: string;
    prompt: string;
    harness?: HarnessKind;
    model?: string | null;
    effort?: ReasoningEffort | null;
    dependsOn: string[];
    insertBefore: string[];
    autoRun?: boolean;
    images: File[];
  }) => Promise<void>;
}

function deriveTitleFromPrompt(prompt: string): string {
  const firstLine = prompt
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find(Boolean) ?? '';
  if (firstLine.length <= 80) return firstLine;
  return firstLine.slice(0, 79).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function CreatePointModal({
  draft,
  inert = false,
  checking,
  checkFailed,
  onOpenHarnesses,
  tasks,
  points,
  harnesses,
  remoteExecutionMode,
  defaultHarness,
  defaultEffort = 'high',
  continueFromPoint = null,
  onUpdateDraft,
  onToggleMinimize,
  onClose,
  onCreate,
}: CreatePointModalProps) {
  const [submittingMode, setSubmittingMode] = useState<'create' | 'run' | null>(null);
  const [dragging, setDragging] = useState(false);
  const dockRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const lastFocusTokenRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    currentX: number;
    currentY: number;
  } | null>(null);

  const clampOffset = useCallback((dx: number, dy: number) => {
    const el = dockRef.current;
    if (!el || window.innerWidth < 780) return { x: 0, y: 0 };
    const margin = 8;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    const baseLeft = (window.innerWidth - width) / 2;
    const baseTop = (window.innerHeight - height) / 2;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);
    const clampedLeft = Math.min(maxLeft, Math.max(margin, baseLeft + dx));
    const clampedTop = Math.min(maxTop, Math.max(margin, baseTop + dy));
    return {
      x: Math.round(clampedLeft - baseLeft),
      y: Math.round(clampedTop - baseTop),
    };
  }, []);

  useEffect(() => {
    if (draft.minimized) return;
    const onResize = () => {
      if (draft.offset.x === 0 && draft.offset.y === 0) return;
      const next = clampOffset(draft.offset.x, draft.offset.y);
      if (next.x !== draft.offset.x || next.y !== draft.offset.y) {
        onUpdateDraft((prev) => ({ ...prev, offset: next }));
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [draft.minimized, draft.offset.x, draft.offset.y, clampOffset, onUpdateDraft]);

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || window.innerWidth < 780) return;
    if (e.target instanceof Element && e.target.closest('button, input, select, textarea, a')) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic PointerEvents in automated checks may not have an active browser pointer.
    }
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: draft.offset.x,
      originY: draft.offset.y,
      currentX: draft.offset.x,
      currentY: draft.offset.y,
    };
    setDragging(true);
  };

  const handleHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const next = clampOffset(
      drag.originX + (e.clientX - drag.startX),
      drag.originY + (e.clientY - drag.startY),
    );
    drag.currentX = next.x;
    drag.currentY = next.y;
    const el = dockRef.current;
    if (el) {
      el.style.setProperty('--dock-dx', `${next.x}px`);
      el.style.setProperty('--dock-dy', `${next.y}px`);
    }
  };

  const finishHeaderDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore synthetic pointer capture cleanup errors.
    }
    const finalOffset = { x: drag.currentX, y: drag.currentY };
    if (finalOffset.x !== draft.offset.x || finalOffset.y !== draft.offset.y) {
      onUpdateDraft((prev) => ({ ...prev, offset: finalOffset }));
    }
  };

  const handleHeaderDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target instanceof Element && e.target.closest('button, input, select, textarea, a')) return;
    if (draft.offset.x !== 0 || draft.offset.y !== 0) {
      onUpdateDraft((prev) => ({ ...prev, offset: { x: 0, y: 0 } }));
    }
  };

  const isRemoteHarness = remoteExecutionMode === 'remote-harness';
  const ready = checking || checkFailed ? [] : harnesses.filter(h => h.available);
  const resolvedTaskId = draft.taskId === NEW_TASK_OPTION
    ? NEW_TASK_OPTION
    : tasks.some((t) => t.id === draft.taskId)
      ? draft.taskId
      : (tasks[0]?.id ?? NEW_TASK_OPTION);
  const harness = isRemoteHarness
    ? (draft.harness && supportsRemoteHarness(draft.harness) ? draft.harness : REMOTE_HARNESS_KINDS[0])
    : (draft.harness ?? defaultHarness);
  const model = isRemoteHarness && draft.harness && !supportsRemoteHarness(draft.harness) ? 'default' : draft.model;
  const effort = draft.effort;
  const linkTab = draft.linkTab;

  const orderedPoints = useMemo(() => {
    if (!continueFromPoint) return points;
    return [continueFromPoint, ...points.filter((p) => p.id !== continueFromPoint.id)];
  }, [points, continueFromPoint]);

  const pointsById = useMemo(
    () => new Map(orderedPoints.map((p) => [p.id, p])),
    [orderedPoints],
  );
  // Drop links whose target Point was deleted while the dock stayed open.
  const dependsOn = useMemo(
    () => draft.dependsOn.filter((id) => pointsById.has(id)),
    [draft.dependsOn, pointsById],
  );
  const insertBefore = useMemo(
    () => draft.insertBefore.filter((id) => pointsById.has(id)),
    [draft.insertBefore, pointsById],
  );

  useEffect(() => {
    if (draft.minimized) return;
    if (lastFocusTokenRef.current === draft.focusToken) return;
    lastFocusTokenRef.current = draft.focusToken;
    const target = continueFromPoint ? promptRef.current : titleRef.current;
    target?.focus();
  }, [draft.focusToken, draft.minimized, continueFromPoint]);

  const submitting = submittingMode !== null;
  const creatingNewTask = tasks.length === 0 || resolvedTaskId === NEW_TASK_OPTION;
  // Never silently redirect a continuation or a paid shortcut after a health refresh.
  const harnessInfo = isRemoteHarness
    ? harnesses.find(h => h.kind === harness) ?? { kind: REMOTE_HARNESS_KINDS[0], available: true, binaryPath: null, version: null, defaultModel: 'default', defaultEffort: 'high', efforts: ['low', 'medium', 'high', 'xhigh'], models: [] }
    : ready.find(h => h.kind === harness);
  const availableModels = isRemoteHarness ? [] : harnessInfo?.models.filter(m => m !== 'default') ?? [];
  const useDefault = model === 'default';
  const defaultId = harnessInfo?.defaultModel;
  const validDefault = isRemoteHarness || !defaultId || defaultId === 'default' || !availableModels.length || availableModels.includes(defaultId);
  const validModel = useDefault ? validDefault : isRemoteHarness ? Boolean(model) : availableModels.includes(model);
  const manualOnly = !isRemoteHarness && ready.length === 0;
  const validSelection = isRemoteHarness ? Boolean(harness && supportsRemoteHarness(harness)) : Boolean(harnessInfo) && validModel;
  const canRunNow = validSelection && dependsOn.every((id) => pointsById.get(id)?.status === 'done');
  const images = usePastedImages([], '', [
    draft.images,
    (files) => onUpdateDraft((prev) => ({ ...prev, images: files })),
  ]);
  const hasImages = images.files.length > 0;
  const primaryAutoRun = Boolean(continueFromPoint) && canRunNow;

  const toggleLink = (id: string) => {
    onUpdateDraft((prev) => {
      if (prev.linkTab === 'dependsOn') {
        const nextDeps = prev.dependsOn.includes(id)
          ? prev.dependsOn.filter((item) => item !== id)
          : [...prev.dependsOn, id];
        return {
          ...prev,
          dependsOn: nextDeps,
          insertBefore: prev.insertBefore.filter((item) => item !== id),
        };
      }
      const nextAfter = prev.insertBefore.includes(id)
        ? prev.insertBefore.filter((item) => item !== id)
        : [...prev.insertBefore, id];
      return {
        ...prev,
        insertBefore: nextAfter,
        dependsOn: prev.dependsOn.filter((item) => item !== id),
      };
    });
  };

  const trimmedTitle = draft.title.trim();
  const trimmedPrompt = draft.prompt.trim();
  const hasUnsaved = hasUnsavedCreateDraft(draft);
  const hasBrief = Boolean(trimmedTitle || trimmedPrompt || hasImages);
  const validTask = creatingNewTask ? Boolean(draft.newTaskTitle.trim()) : tasks.some(t => t.id === resolvedTaskId);
  const canSubmit = (manualOnly || validSelection) && hasBrief && validTask && !submitting;
  const heading = continueFromPoint ? tr('续接探索点') : tr('新建探索点');
  const draftSummary = trimmedTitle
    || (trimmedPrompt ? deriveTitleFromPrompt(trimmedPrompt) : '')
    || (hasImages ? tr('图片 ({0})', images.files.length) : '')
    || (continueFromPoint ? `${tr('上游 ·')} ${continueFromPoint.title}` : '');

  const requestClose = async () => {
    if (submitting || closingRef.current) return;
    if (hasUnsaved) {
      closingRef.current = true;
      try {
        if (!(await confirmAction(tr('放弃未保存的草稿？'), tr('放弃草稿')))) return;
      } finally {
        closingRef.current = false;
      }
    }
    onClose();
  };

  const submitWith = async (autoRun: boolean) => {
    if (!canSubmit || (autoRun && !canRunNow)) return;
    const finalTitle = trimmedTitle || (trimmedPrompt ? deriveTitleFromPrompt(trimmedPrompt) : tr('图片'));
    const finalPrompt = trimmedPrompt || (hasImages ? '' : finalTitle);
    setSubmittingMode(autoRun ? 'run' : 'create');
    try {
      await onCreate({
        taskId: creatingNewTask ? undefined : resolvedTaskId || undefined,
        newTaskTitle: creatingNewTask ? draft.newTaskTitle.trim() : undefined,
        title: finalTitle,
        prompt: finalPrompt,
        harness,
        model: manualOnly || useDefault ? null : model,
        effort,
        dependsOn,
        insertBefore,
        autoRun,
        images: images.files,
      });
      onClose();
    } catch {
      // App reports the failure. Keep the draft for retry.
    } finally {
      setSubmittingMode(null);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitWith(primaryAutoRun);
  };

  const handleDockKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (e.defaultPrevented || document.querySelector(':popover-open')) return;
      e.preventDefault();
      e.stopPropagation();
      void requestClose();
      return;
    }
    if (!draft.minimized && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submitWith(primaryAutoRun);
    }
  };

  return (
    <section
      ref={dockRef}
      className="tf-create-dock"
      role="dialog"
      aria-modal="false"
      aria-label={heading}
      data-minimized={draft.minimized ? 'true' : 'false'}
      data-dragging={dragging ? 'true' : 'false'}
      style={
        draft.minimized
          ? undefined
          : ({
              '--dock-dx': `${draft.offset.x}px`,
              '--dock-dy': `${draft.offset.y}px`,
            } as React.CSSProperties)
      }
      inert={inert}
      onKeyDown={handleDockKeyDown}
    >
      {draft.minimized ? (
        <div className="tf-create-dock-bar">
          <button
            type="button"
            className="tf-create-dock-summary"
            onClick={() => onToggleMinimize(false)}
            title={tr('展开窗口')}
          >
            {hasUnsaved && <span className="tf-create-dock-dot" aria-hidden="true" />}
            <span className="tf-create-dock-bar-title">{heading}</span>
            {draftSummary && (
              <span className="tf-create-dock-bar-preview tf-clamp-1">{draftSummary}</span>
            )}
            {hasUnsaved && <span className="tf-badge">{tr('未保存')}</span>}
          </button>
          <div className="tf-create-dock-actions">
            <button
              type="button"
              className="tf-icon-btn"
              onClick={() => onToggleMinimize(false)}
              aria-label={tr('展开窗口')}
              title={tr('展开')}
            >
              <ChevronUp size={16} />
            </button>
            <button
              type="button"
              className="tf-icon-btn"
              onClick={() => void requestClose()}
              aria-label={tr('关闭窗口')}
              title={tr('关闭')}
              disabled={submitting}
            >
              <X size={16} />
            </button>
          </div>
        </div>
      ) : (
        <form className="tf-create-dock-card" onSubmit={handleSubmit}>
          {/* Header */}
          <div
            className="tf-create-dock-header"
            title={tr('拖动移动窗口，双击回到居中')}
            onPointerDown={handleHeaderPointerDown}
            onPointerMove={handleHeaderPointerMove}
            onPointerUp={finishHeaderDrag}
            onPointerCancel={finishHeaderDrag}
            onLostPointerCapture={finishHeaderDrag}
            onDoubleClick={handleHeaderDoubleClick}
          >
            <div className="tf-create-dock-heading">
              <GripHorizontal size={15} className="tf-create-dock-grip" aria-hidden="true" />
              <h2>{heading}</h2>
              {continueFromPoint && (
                <span
                  className="tf-badge tf-clamp-1"
                  title={tr('上游：{0}', continueFromPoint.title)}
                  style={{ maxWidth: 220 }}
                >
                  {tr('上游 ·')} {continueFromPoint.title}
                </span>
              )}
            </div>
            <div className="tf-create-dock-actions">
              <button
                type="button"
                className="tf-icon-btn"
                onClick={() => onToggleMinimize(true)}
                aria-label={tr('最小化窗口')}
                title={tr('最小化')}
                disabled={submitting}
              >
                <Minus size={16} />
              </button>
              <button
                type="button"
                className="tf-icon-btn"
                onClick={() => void requestClose()}
                aria-label={tr('关闭窗口')}
                title={tr('关闭')}
                disabled={submitting}
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {/* Form Body */}
          <div className="tf-create-dock-body">
            <div className="tf-create-fields">
              <div className="tf-field">
                <label htmlFor="cp-task">
                  {tr('所属任务')}
                </label>
                {tasks.length > 0 ? (
                  <>
                    <select
                      id="cp-task"
                      className="tf-select"
                      value={resolvedTaskId}
                      onChange={(e) => onUpdateDraft((prev) => ({ ...prev, taskId: e.target.value }))}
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
                        value={draft.newTaskTitle}
                        onChange={(e) => onUpdateDraft((prev) => ({ ...prev, newTaskTitle: e.target.value }))}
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
                    value={draft.newTaskTitle}
                    onChange={(e) => onUpdateDraft((prev) => ({ ...prev, newTaskTitle: e.target.value }))}
                    placeholder={tr('新建任务名称')}
                    required
                  />
                )}
              </div>

              <div className="tf-field">
                <div className="tf-settings-label-row">
                  <span>{tr('执行器与模型')}</span>
                  {isRemoteHarness ? (
                    <span className="tf-badge">{tr('远端执行器')}</span>
                  ) : (
                    <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost" onClick={onOpenHarnesses}>
                      {tr('本地执行器')}
                    </button>
                  )}
                </div>
                {manualOnly ? (
                  <div role="status" style={{ color: 'var(--color-muted)' }}>
                    {checking ? tr('正在检测本地执行器') : checkFailed ? tr('执行器未连接') : tr('无可用执行器')}
                    {tr('。仅创建，不立即运行。')}
                    {harness && tr('绑定 {0}，可稍后更改。', getHarnessDisplayName(harness))}
                  </div>
                ) : (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <select
                      id="cp-harness"
                      className="tf-select"
                      aria-label={tr('执行器')}
                      style={{ width: harnessInfo ? '40%' : '100%', minWidth: 0 }}
                      value={harnessInfo?.kind ?? ''}
                      onChange={(e) => {
                        const nextHarness = e.target.value as HarnessKind;
                        onUpdateDraft((prev) => ({
                          ...prev,
                          harness: nextHarness,
                          model: 'default',
                          effort: null,
                        }));
                      }}
                    >
                      {!harnessInfo && <option value="" disabled>{tr('执行器不可用，请重新选择')}</option>}
                      {(isRemoteHarness ? REMOTE_HARNESS_KINDS : ready.map(h => h.kind)).map((kind) => (
                        <option key={kind} value={kind}>{getHarnessDisplayName(kind)}</option>
                      ))}
                    </select>
                    {harnessInfo && (
                      <select
                        className="tf-select tf-mono"
                        style={{ flex: 1, minWidth: 0 }}
                        value={validModel ? model : ''}
                        onChange={(e) => {
                          const nextModel = e.target.value;
                          onUpdateDraft((prev) => ({
                            ...prev,
                            harness: harnessInfo.kind,
                            model: nextModel,
                          }));
                        }}
                        disabled={!availableModels.length && validModel}
                        aria-label={tr('模型')}
                      >
                        {!validModel && <option value="" disabled>{tr('请重新选择模型')}</option>}
                        {validDefault && (
                          <option value="default">{defaultModelLabel(harnessInfo.kind, harnessInfo, defaultEffort, effort)}</option>
                        )}
                        {availableModels.map((m) => (
                          <option key={m} value={m}>{harnessInfo.modelLabels?.[m] ?? m}</option>
                        ))}
                        {isRemoteHarness && !useDefault && !availableModels.includes(model) && (
                          <option value={model}>{model}</option>
                        )}
                      </select>
                    )}
                  </div>
                )}
                {isRemoteHarness && <small>{tr('在远端主机直接运行 Codex，不依赖本机安装的执行器。')}</small>}
                {harnessInfo && (
                  <PointEffort
                    harness={harnessInfo.kind}
                    value={effort}
                    onChange={(nextEffort) => onUpdateDraft((prev) => ({ ...prev, effort: nextEffort }))}
                  />
                )}
              </div>
            </div>

            <div className="tf-field">
              <label htmlFor="cp-title">
                {tr('标题')}
              </label>
              <input
                ref={titleRef}
                id="cp-title"
                className="tf-input"
                placeholder={tr('例如：测试批量完成')}
                value={draft.title}
                onChange={(e) => onUpdateDraft((prev) => ({ ...prev, title: e.target.value }))}
              />
            </div>

            <div className="tf-field">
              <label htmlFor="cp-prompt">
                {tr('想让 AI 做什么？（标题与要求至少填一项）')}
              </label>
              <textarea
                ref={promptRef}
                id="cp-prompt"
                className="tf-textarea"
                rows={4}
                placeholder={tr('例如：为批量完成待办事项写两个测试用例，列出操作和预期结果。')}
                value={draft.prompt}
                disabled={submitting}
                onPaste={images.onPaste}
                onChange={(e) => onUpdateDraft((prev) => ({ ...prev, prompt: e.target.value }))}
              />
              {images.preview(submitting)}
            </div>

            {/* Upstream / Downstream Links */}
            {orderedPoints.length > 0 && (
              <div className="tf-field">
                <span>{tr('上下游关联（可选）')}</span>
                <div className="tf-segmented tf-link-tabs" role="tablist" aria-label={tr('关联方向')}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={linkTab === 'dependsOn'}
                    className="tf-segmented-item"
                    data-active={linkTab === 'dependsOn' ? 'true' : 'false'}
                    onClick={() => onUpdateDraft((prev) => ({ ...prev, linkTab: 'dependsOn' }))}
                  >
                    {tr('上游')}{dependsOn.length > 0 ? ` (${dependsOn.length})` : ''}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={linkTab === 'insertBefore'}
                    className="tf-segmented-item"
                    data-active={linkTab === 'insertBefore' ? 'true' : 'false'}
                    onClick={() => onUpdateDraft((prev) => ({ ...prev, linkTab: 'insertBefore' }))}
                  >
                    {tr('下游')}{insertBefore.length > 0 ? ` (${insertBefore.length})` : ''}
                  </button>
                </div>
                <div className="tf-create-dock-links">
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
                          padding: '7px 10px',
                          borderRadius: 6,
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
                            {linkTab === 'dependsOn' ? tr('已选下游') : tr('已选上游')}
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
          <div className="tf-create-dock-footer">
            <button
              type="button"
              className="tf-btn tf-btn-ghost"
              onClick={() => void requestClose()}
              disabled={submitting}
            >
              {tr('取消')}
            </button>
            {/* Keep action order fixed across entry points; only primary styling/submit switches. */}
            <button
              type={primaryAutoRun ? 'button' : 'submit'}
              className={primaryAutoRun ? 'tf-btn' : 'tf-btn tf-btn-primary'}
              disabled={!canSubmit}
              onClick={primaryAutoRun ? () => void submitWith(false) : undefined}
            >
              {submittingMode === 'create' ? <Loader2 size={14} className="animate-spin" /> : null}
              <span>{tr('仅创建')}</span>
            </button>
            {canRunNow && (
              <button
                type={primaryAutoRun ? 'submit' : 'button'}
                className={primaryAutoRun ? 'tf-btn tf-btn-primary' : 'tf-btn'}
                disabled={!canSubmit}
                title={primaryAutoRun ? (continueFromPoint ? tr('创建并立即续跑（⌘/Ctrl+Enter）') : tr('创建并立即运行（⌘/Ctrl+Enter）')) : undefined}
                onClick={primaryAutoRun ? undefined : () => void submitWith(true)}
              >
                {submittingMode === 'run' ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Play size={13} />
                )}
                <span>{tr('创建并运行')}</span>
              </button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
