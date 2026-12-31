import { goalLabel } from '../lib/starter.ts';
import { recentDoneWindowHours, recentWindowLabel, subscribeRecentDoneWindow } from '../lib/overview-window.ts';
import { languagePreference, setLanguage, tr } from '../lib/i18n.ts';
import { useState, useSyncExternalStore } from 'react';
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  FolderClosed,
  FolderInput,
  Globe,
  Import,
  Languages,
  Laptop,
  Moon,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Settings,
  Sun,
  Terminal,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { UpdateGoalInput } from '../../../shared/interfaces.ts';
import { HARNESSES, resolveModelChoice } from '../../../shared/types.ts';
import type {
  Edge,
  Goal,
  HarnessKind,
  Point,
  Task,
  TrifoldSettings,
} from '../../../shared/types.ts';
import {
  type HealthResponse,
  type SseConnectionState,
} from '../lib/api.ts';
import { getHarnessShortName, getStatusPresentation, harnessStatusLabel, modelName, isFutureHumanGate, isPointLive } from '../lib/layout.ts';
import { StatusLabel } from './StatusIcon.tsx';
import type { SettingsTab } from './SettingsModal.tsx';
import { ResizeHandle } from './ResizeHandle.tsx';

interface SidebarProps {
  open: boolean;
  onCloseMobile: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  health: HealthResponse | null;
  healthError: string | null;
  sseState: SseConnectionState;
  goals: Goal[];
  selectedGoalId: string | null;
  onSelectGoal: (goalId: string) => void;
  globalOpen: boolean;
  onOpenGlobal: () => void;
  onNewGoal: () => void;
  onEditGoal: (goal: Goal) => void;
  onUpdateGoal: (goalId: string, data: UpdateGoalInput) => Promise<void>;
  onDeleteGoal: (goalId: string) => Promise<void>;
  tasks: Task[];
  points: Point[];
  edges: Edge[];
  pointsById: ReadonlyMap<string, Point>;
  liveRunIds: string[];
  selectedPointId: string | null;
  onSelectPoint: (pointId: string) => void;
  focusedTaskId: string | null;
  onFocusTask: (taskId: string | null) => void;
  onCreateTask: (data: { title: string; description?: string }) => Promise<void>;
  onUpdateTask: (taskId: string, data: { title?: string; description?: string }) => Promise<void>;
  onMoveTask: (taskId: string) => void;
  onDeleteTask: (taskId: string) => Promise<void>;
  onOpenCreatePoint: (taskId?: string) => void;
  onOpenImportSession: () => void;
  onOpenSettings: (tab: SettingsTab) => void;
}

// Geometry mirrors web/src/trifold.svg (used for the browser favicon); rendered inline so
// fill="currentColor" follows in-app light/dark theme toggling across all browsers.
export function TrifoldLogo({
  size = 20,
  style,
}: {
  size?: number;
  style?: React.CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      style={{ flexShrink: 0, ...style }}
    >
      <path d="M0 1H24A7 7 0 0 1 17 8H7Z" />
      <path d="M0 4L6 10V16A6 6 0 0 1 0 10Z" />
      <path d="M8 10H17V23A9 9 0 0 1 8 14Z" />
    </svg>
  );
}

/** A section title that folds what is under it. */
function NavToggle({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: React.ReactNode }) {
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <button type="button" className="tf-nav-fold" aria-expanded={open} onClick={onToggle}>
      <span>{children}</span>
      <Icon size={14} aria-hidden="true" />
    </button>
  );
}

function GoalAction({ icon: Icon, label, onClick, disabled }: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className="tf-icon-btn" style={{ width: 24, height: 24 }}
      aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <Icon size={13} />
    </button>
  );
}

export function Sidebar({
  open,
  onCloseMobile,
  theme,
  onToggleTheme,
  health,
  healthError,
  sseState,
  goals,
  selectedGoalId,
  onSelectGoal,
  globalOpen,
  onOpenGlobal,
  onNewGoal,
  onEditGoal,
  onUpdateGoal,
  onDeleteGoal,
  tasks,
  points,
  edges,
  pointsById,
  liveRunIds,
  selectedPointId,
  onSelectPoint,
  focusedTaskId,
  onFocusTask,
  onCreateTask,
  onUpdateTask,
  onMoveTask,
  onDeleteTask,
  onOpenCreatePoint,
  onOpenImportSession,
  onOpenSettings,
}: SidebarProps) {
  const [savingGoal, setSavingGoal] = useState(false);
  const recentHours = useSyncExternalStore(subscribeRecentDoneWindow, recentDoneWindowHours);

  const [archiveOpen, setArchiveOpen] = useState(false);
  const [goalsOpen, setGoalsOpen] = useState(true);
  const [tasksOpen, setTasksOpen] = useState(true);
  const [openTasks, setOpenTasks] = useState<ReadonlySet<string>>(new Set());
  const visibleGoals = goals.filter(g => !g.archived)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const archivedGoals = goals.filter(g => g.archived);

  const [confirmDeleteGoalId, setConfirmDeleteGoalId] = useState<string | null>(
    null,
  );

  const [showNewTask, setShowNewTask] = useState(false);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDesc, setTaskDesc] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [editTaskTitle, setEditTaskTitle] = useState<string | null>(null);
  const [editTaskDesc, setEditTaskDesc] = useState('');
  const [savingTask, setSavingTask] = useState(false);
  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<string | null>(null);

  const sortedTasks = [...tasks].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    return a.createdAt.localeCompare(b.createdAt);
  });

  const selectGoal = (id: string) => {
    onSelectGoal(id);
    setConfirmDeleteGoalId(null);
    setEditingTaskId(null);
    setConfirmDeleteTaskId(null);
    onCloseMobile();
  };

  const changeGoalFlags = async (id: string, flags: Pick<UpdateGoalInput, 'pinned' | 'archived'>) => {
    setSavingGoal(true);
    try {
      await onUpdateGoal(id, flags);
    } catch {
      // App reports the error and keeps the last confirmed flags.
    } finally {
      setSavingGoal(false);
    }
  };

  const handleSubmitTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = taskTitle.trim();
    if (!trimmed || creatingTask) return;
    setCreatingTask(true);
    try {
      await onCreateTask({
        title: trimmed,
        description: taskDesc.trim() || undefined,
      });
      setTaskTitle('');
      setTaskDesc('');
      setShowNewTask(false);
    } finally {
      setCreatingTask(false);
    }
  };

  const beginEditTask = (t: Task) => {
    setConfirmDeleteTaskId(null);
    setEditingTaskId(t.id);
    setEditTaskTitle(null);
    setEditTaskDesc(t.description ?? '');
  };

  const handleSaveEditTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTaskId || editTaskTitle?.trim() === '' || savingTask) return;
    setSavingTask(true);
    try {
      await onUpdateTask(editingTaskId, {
        // An untouched title may be a localized display label, not stored text.
        title: editTaskTitle?.trim(),
        description: editTaskDesc.trim(),
      });
      setEditingTaskId(null);
    } finally {
      setSavingTask(false);
    }
  };

  const harnesses = health?.harnesses ?? [];

  return (
    <>
      {open && (
        <div
          className="tf-sidebar-scrim"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}
      <aside id="tf-sidebar" className="tf-sidebar" data-open={open ? 'true' : 'false'}>
        {/* Brand Header */}
        <div className="tf-brand">
          <TrifoldLogo size={22} style={{ transform: 'translateY(1px)' }} />
          <span>Trifold</span>
          <button
            type="button"
            className="tf-icon-btn tf-mobile-only"
            onClick={onCloseMobile}
            aria-label={tr('关闭侧边栏')}
          >
            <X size={16} />
          </button>
        </div>

        {/* Scrollable Goals + Tasks */}
        <div className="tf-nav">
          {/* Not about one Goal, so it stands above them all. */}
          <div className="tf-nav-row" data-current={globalOpen}>
            <button type="button" aria-current={globalOpen} title={tr('所有目标中运行中、待拍板、失败、持续关注及最近 {0} 完成的探索点', recentWindowLabel(recentHours))} onClick={onOpenGlobal}>
              <Globe size={16} aria-hidden="true" />
              <span>{tr('总览')}</span>
            </button>
          </div>

          {/* Goals Section */}
          <section aria-label={tr('目标列表')}>
            <div className="tf-nav-heading">
              <NavToggle open={goalsOpen} onToggle={() => setGoalsOpen(v => !v)}>{tr('目标')}</NavToggle>
              <button
                type="button"
                className="tf-icon-btn"
                onClick={onNewGoal}
                aria-haspopup="dialog"
                aria-label={tr('新建目标')}
                title={tr('新建目标')}
              >
                <Plus size={16} />
              </button>
            </div>

            <div hidden={!goalsOpen} className="tf-nav-list">
              {goals.length === 0 ? (
                <div
                  style={{
                    padding: '10px 8px',
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-muted)',
                  }}
                >
                  {tr('暂无目标')}
                </div>
              ) : (
                visibleGoals.map((g) => {
                  const selected = g.id === selectedGoalId && !globalOpen;
                  const isConfirmingDel = confirmDeleteGoalId === g.id;

                  return (
                    <div
                      key={g.id}
                      className="tf-nav-row tf-nav-goal"
                      data-current={selected}
                      data-pinned={g.pinned || undefined}
                    >
                      <FolderClosed size={16} className="tf-nav-goal-icon" aria-hidden="true" />
                      {g.pinned && (
                        <button
                          type="button"
                          className="tf-icon-btn tf-nav-pin-btn"
                          aria-label={tr('取消置顶')}
                          title={tr('取消置顶')}
                          disabled={savingGoal}
                          onClick={() => void changeGoalFlags(g.id, { pinned: false })}
                        >
                          <Pin size={12} className="tf-nav-pin-icon" aria-hidden="true" />
                          <PinOff size={13} className="tf-nav-unpin-icon" aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => selectGoal(g.id)}
                        title={
                          g.remote
                            ? `${goalLabel(g)}\nSSH ${g.remote.sshTarget}:${g.remote.remoteCwd}`
                            : goalLabel(g)
                        }
                        aria-current={selected}
                      >
                        {g.remote && <Terminal size={12} aria-label={tr('远端 SSH 目标')} style={{ flexShrink: 0, color: 'var(--color-muted)' }} />}
                        <span className="tf-clamp-1">
                          {goalLabel(g)}
                        </span>
                      </button>

                      {selected && !isConfirmingDel && (
                        <div className="tf-nav-actions">
                          {!g.pinned && (
                            <GoalAction icon={Pin} label={tr('置顶')}
                              disabled={savingGoal} onClick={() => void changeGoalFlags(g.id, { pinned: true })} />
                          )}
                          <GoalAction icon={Archive} label={tr('归档')} disabled={savingGoal}
                            onClick={() => void changeGoalFlags(g.id, { archived: true })} />
                          <GoalAction icon={Pencil} label={tr('编辑目标')} onClick={() => { setConfirmDeleteGoalId(null); onEditGoal(g); }} />
                          <GoalAction icon={Trash2} label={tr('删除目标')} onClick={() => setConfirmDeleteGoalId(g.id)} />
                        </div>
                      )}

                      {isConfirmingDel && (
                        <div className="tf-nav-confirm" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <button
                            type="button"
                            className="tf-btn tf-btn-sm tf-btn-danger"
                            style={{ height: 24, padding: '0 6px' }}
                            onClick={async () => {
                              await onDeleteGoal(g.id);
                              setConfirmDeleteGoalId(null);
                            }}
                          >
                            <Check size={12} />
                            {tr('删除')}
                          </button>
                          <button
                            type="button"
                            className="tf-icon-btn"
                            style={{ width: 24, height: 24 }}
                            onClick={() => setConfirmDeleteGoalId(null)}
                            aria-label={tr('取消删除')}
                          >
                            <X size={13} />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
              {archivedGoals.length > 0 && (
                <>
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-ghost"
                    style={{ justifyContent: 'flex-start', padding: '0 6px', marginTop: 4, color: 'var(--color-muted)' }}
                    aria-expanded={archiveOpen}
                    onClick={() => setArchiveOpen((open) => !open)}
                  >
                    {archiveOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    {tr('已归档 (')}{archivedGoals.length})
                  </button>
                  {archiveOpen && archivedGoals.map((g) => (
                    <div key={g.id} style={{
                      display: 'flex', alignItems: 'center', padding: '3px 8px 3px 24px',
                      borderRadius: 'var(--radius-tight)',
                      background: g.id === selectedGoalId ? 'var(--color-surface-soft)' : 'transparent',
                    }}>
                      <button
                        type="button"
                        title={goalLabel(g)}
                        aria-current={g.id === selectedGoalId}
                        className="tf-btn tf-btn-sm tf-btn-ghost"
                        style={{ flex: 1, minWidth: 0, justifyContent: 'flex-start', padding: 0, color: 'var(--color-muted)' }}
                        onClick={() => selectGoal(g.id)}
                      >
                        <span className="tf-clamp-1">{goalLabel(g)}</span>
                      </button>
                      <GoalAction icon={ArchiveRestore} label={tr('取消归档')} disabled={savingGoal}
                        onClick={() => void changeGoalFlags(g.id, { archived: false })} />
                    </div>
                  ))}
                </>
              )}
            </div>
          </section>

          {/* Tasks Under Selected Goal */}
          {selectedGoalId && (
            <section aria-label={tr('任务列表')}>
              <div className="tf-nav-heading">
                <NavToggle open={tasksOpen} onToggle={() => setTasksOpen(v => !v)}>{tr('任务')}<i>/</i>{sortedTasks.length}</NavToggle>
                <button
                  type="button"
                  className="tf-icon-btn"
                  onClick={() => { setTasksOpen(true); setShowNewTask((v) => !v); }}
                  aria-label={tr('新建任务')}
                  title={tr('新建任务')}
                >
                  {showNewTask ? <X size={16} /> : <Plus size={16} />}
                </button>
              </div>

              {showNewTask && (
                <form
                  onSubmit={handleSubmitTask}
                  style={{
                    padding: 10,
                    marginBottom: 8,
                    borderRadius: 'var(--radius-tight)',
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-canvas)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <input
                    className="tf-input"
                    placeholder={tr('任务名称（如：数据架构探索）')}
                    value={taskTitle}
                    onChange={(e) => setTaskTitle(e.target.value)}
                    autoFocus
                    required
                  />
                  <input
                    className="tf-input"
                    style={{ fontSize: 'var(--text-caption)' }}
                    placeholder={tr('简短描述（可选）')}
                    value={taskDesc}
                    onChange={(e) => setTaskDesc(e.target.value)}
                  />
                  <div
                    style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}
                  >
                    <button
                      type="button"
                      className="tf-btn tf-btn-sm tf-btn-ghost"
                      onClick={() => setShowNewTask(false)}
                    >
                      {tr('取消')}
                    </button>
                    <button
                      type="submit"
                      className="tf-btn tf-btn-sm tf-btn-primary"
                      disabled={!taskTitle.trim() || creatingTask}
                    >
                      {creatingTask ? tr('添加…') : tr('添加')}
                    </button>
                  </div>
                </form>
              )}

              <div hidden={!tasksOpen} className="tf-nav-list">
                {sortedTasks.length === 0 ? (
                  <div
                    style={{
                      padding: '8px 6px',
                      fontSize: 'var(--text-caption)',
                      color: 'var(--color-muted)',
                    }}
                  >
                    {tr('暂无任务，点右上角 + 创建')}
                  </div>
                ) : (
                  sortedTasks.map((t) => {
                    const taskPoints = points.filter((p) => p.taskId === t.id);
                    const doneCount = taskPoints.filter(
                      (p) => p.status === 'done' && !isPointLive(p, liveRunIds),
                    ).length;
                    const focused = focusedTaskId === t.id;
                    const isEditing = editingTaskId === t.id;
                    const isConfirmingDel = confirmDeleteTaskId === t.id;

                    if (isEditing) {
                      return (
                        <form
                          key={t.id}
                          onSubmit={handleSaveEditTask}
                          style={{
                            padding: 10,
                            borderRadius: 'var(--radius-tight)',
                            border: '1px solid var(--color-border-strong)',
                            background: 'var(--color-canvas)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                          }}
                        >
                          <input
                            className="tf-input"
                            placeholder={tr('任务名称')}
                            value={editTaskTitle ?? t.title}
                            onChange={(e) => setEditTaskTitle(e.target.value === t.title ? null : e.target.value)}
                            autoFocus
                            required
                          />
                          <input
                            className="tf-input"
                            style={{ fontSize: 'var(--text-caption)' }}
                            placeholder={tr('任务描述（可选）')}
                            value={editTaskDesc}
                            onChange={(e) => setEditTaskDesc(e.target.value)}
                          />
                          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                            <button
                              type="button"
                              className="tf-btn tf-btn-sm tf-btn-ghost"
                              style={{ marginRight: 'auto', padding: '0 6px', color: 'var(--color-muted)' }}
                              aria-label={tr('移动任务「{0}」', t.title)}
                              title={tr('移动任务到其他目标')}
                              disabled={savingTask}
                              onClick={() => {
                                setEditingTaskId(null);
                                onMoveTask(t.id);
                              }}
                            >
                              <FolderInput size={13} />
                              <span>{tr('移动')}</span>
                            </button>
                            <button
                              type="button"
                              className="tf-btn tf-btn-sm tf-btn-ghost"
                              onClick={() => setEditingTaskId(null)}
                            >
                              {tr('取消')}
                            </button>
                            <button
                              type="submit"
                              className="tf-btn tf-btn-sm tf-btn-primary"
                              disabled={editTaskTitle?.trim() === '' || savingTask}
                            >
                              {savingTask ? tr('保存…') : tr('保存')}
                            </button>
                          </div>
                        </form>
                      );
                    }

                    return (
                      <div key={t.id}>
                      <div
                        className="tf-nav-row tf-nav-task"
                        data-current={focused}
                      >
                        {/* Folding and jumping are separate: the arrow only folds, the name only jumps. */}
                        <button type="button" className="tf-icon-btn" disabled={!taskPoints.length}
                          aria-expanded={openTasks.has(t.id)} aria-label={tr('{0} 的探索点', t.title)}
                          onClick={() => setOpenTasks(prev => {
                            const next = new Set(prev);
                            if (!next.delete(t.id)) next.add(t.id);
                            return next;
                          })}>
                          {openTasks.has(t.id) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </button>
                        <button
                          type="button"
                          onClick={() => onFocusTask(focused ? null : t.id)}
                          title={t.description ? `${t.title}\n${t.description}` : t.title}
                        >
                          <span className="tf-clamp-1">{t.title}</span>
                          <span className="tf-nav-count tf-tabular">{doneCount}/{taskPoints.length}</span>
                        </button>

                        {!isConfirmingDel ? (
                          <div className="tf-nav-actions">
                            <button
                              type="button"
                              className="tf-icon-btn tf-icon-btn-sm"
                              onClick={() => onOpenCreatePoint(t.id)}
                              aria-label={tr('在 {0} 下新建探索点', t.title)}
                              title={tr('在此任务下新建探索点')}
                            >
                              <Plus size={13} />
                            </button>
                            <button
                              type="button"
                              className="tf-icon-btn tf-icon-btn-sm"
                              onClick={() => beginEditTask(t)}
                              aria-label={tr('编辑任务 {0}', t.title)}
                              title={tr('编辑任务')}
                            >
                              <Pencil size={12} />
                            </button>
                            <button
                              type="button"
                              className="tf-icon-btn tf-icon-btn-sm"
                              onClick={() => setConfirmDeleteTaskId(t.id)}
                              aria-label={tr('删除任务 {0}', t.title)}
                              title={taskPoints.length > 0 ? tr('删除任务（含 {0} 个探索点）', taskPoints.length) : tr('删除任务')}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        ) : (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                            <button
                              type="button"
                              className="tf-btn tf-btn-sm tf-btn-danger"
                              style={{ height: 24, padding: '0 6px', whiteSpace: 'nowrap' }}
                              title={taskPoints.length > 0 ? tr('将同时删除该任务下的 {0} 个探索点', taskPoints.length) : tr('确认删除任务')}
                              onClick={async () => {
                                await onDeleteTask(t.id);
                                setConfirmDeleteTaskId(null);
                              }}
                            >
                              <Check size={12} />
                              {tr('删除')}
                            </button>
                            <button
                              type="button"
                              className="tf-icon-btn"
                              style={{ width: 24, height: 24 }}
                              onClick={() => setConfirmDeleteTaskId(null)}
                              aria-label={tr('取消删除任务')}
                            >
                              <X size={13} />
                            </button>
                          </div>
                        )}
                      </div>
                      {openTasks.has(t.id) && (
                        <ul className="tf-nav-points">
                          {taskPoints.map(p => (
                            <li key={p.id}>
                              <button type="button" title={p.title} data-current={p.id === selectedPointId} onClick={() => onSelectPoint(p.id)}>
                                <StatusLabel meta={getStatusPresentation(p.status, isPointLive(p, liveRunIds), isFutureHumanGate(p, pointsById, edges))} />
                                <span className="tf-clamp-1">{p.title}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          )}
        </div>

        <div className="tf-nav-footer">
          {healthError && <p data-tone="danger">{tr('后端检测失败：')}{healthError}</p>}
          <button type="button" onClick={onOpenImportSession}>
            <Import size={17} aria-hidden="true" />
            <span>{tr('导入原生 Session')}</span>
          </button>
          <HarnessSummaryBar
            harnesses={harnesses}
            settings={health?.settings}
            loaded={Boolean(health)}
            hasError={Boolean(healthError)}
            onOpenSettings={() => onOpenSettings('harnesses')}
          />
          {sseState.reconnecting && (
            <p role="status" data-tone="warning" title={tr('页面内容可能不是最新，正在自动重试。')}>
              <RefreshCw size={17} aria-hidden="true" /> {tr('正在重新连接')}
            </p>
          )}
          <div className="tf-nav-settings">
            <button type="button" onClick={() => onOpenSettings('run')} aria-label={tr('打开设置')} title={tr('全局默认与当前目标设置')}>
              <Settings size={17} aria-hidden="true" />
              <span>{tr('设置')}</span>
            </button>
            <label className="tf-icon-btn tf-language-icon">
              <Languages size={16} aria-hidden="true" />
              <select
                className="tf-language"
                aria-label={tr('界面语言')}
                title={tr('界面语言')}
                value={languagePreference()}
                onChange={e => setLanguage(e.target.value)}
              >
                <option value="auto">{tr('跟随浏览器')}</option>
                <option value="en" lang="en">English</option>
                <option value="zh-CN" lang="zh-CN">简体中文</option>
              </select>
            </label>
            <button
              type="button"
              className="tf-icon-btn"
              onClick={onToggleTheme}
              aria-label={theme === 'dark' ? tr('切换浅色外观') : tr('切换深色外观')}
              title={theme === 'dark' ? tr('切换浅色外观') : tr('切换深色外观')}
            >
              {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </div>
        </div>
        <ResizeHandle name="sidebar" edge="right" min={180} max={420} label={tr('调整侧边栏宽度')} />
      </aside>
    </>
  );
}

function HarnessSummaryBar({
  harnesses,
  settings,
  loaded,
  hasError,
  onOpenSettings,
}: {
  harnesses: HealthResponse['harnesses'];
  settings?: TrifoldSettings;
  loaded: boolean;
  hasError: boolean;
  onOpenSettings: () => void;
}) {
  const ready = harnesses.filter(h => h.available);
  const total = HARNESSES.length;
  const summary = !loaded
    ? hasError ? tr('未连接') : tr('检测中')
    : ready.length ? tr('{0}/{1} 就绪', ready.length, total) : tr('均不可用');

  const tooltipLines = harnesses.map((h) => {
    const name = getHarnessShortName(h.kind);
    const label = h.kind === settings?.defaultHarness ? tr('{0}（默认）', name) : name;
    const choice = settings && resolveModelChoice(h.kind, h, settings);
    const model = choice?.model && [modelName(h, choice.model), choice.effort].filter(Boolean).join(' ');
    return h.available
      ? tr('{0}：就绪{1}{2}', label, h.version ? ` (${h.version})` : '', model ? ` · ${model}` : '')
      : tr('{0}：{1}{2}', label, harnessStatusLabel(h), h.detail ? `（${h.detail}）` : '');
  });
  const titleText = [
    ...(tooltipLines.length ? tooltipLines : [tr('正在检测本地执行器')]),
    tr('点击打开设置查看详情或重新检测'),
  ].join('\n');

  return (
    <button
      type="button"
      className="tf-harness-summary"
      title={titleText}
      aria-haspopup="dialog"
      onClick={onOpenSettings}
      data-tone={hasError || (loaded && ready.length === 0) ? 'danger' : undefined}
    >
      <Laptop size={17} aria-hidden="true" />
      <span>{tr('执行器')}</span>
      <span className="tf-tabular">{summary}</span>
    </button>
  );
}
