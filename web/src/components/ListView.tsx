import { usageBadge } from './UsagePanel.tsx';
import { ArchiveTaskButton, ArchivedInputBadge } from './TaskArchive.tsx';
import { pointPreview } from './MarkdownView.tsx';
import { RunProgress } from './RunProgress.tsx';
import { language, tr, type Message } from '../lib/i18n.ts';
import { useCallback, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Lock,
  Play,
  Search,
  Square,
} from 'lucide-react';
import type {
  CrossReadRecord,
  Edge,
  GoalGraphSnapshot,
  Point,
  PointStatus,
  GoalUsageLedger,
  Task,
} from '../../../shared/types.ts';
import {
  getHarnessShortName,
  getStatusPresentation,
  isFutureHumanGate,
  isPointLive,
  runningRunId,
} from '../lib/layout.ts';

interface ListViewProps {
  pointsById: Map<string, Point>;
  archivedInputs: Map<string, Point[]>;
  onArchiveTask: (id: string) => void;
  tasks: Task[];
  points: Point[];
  edges: Edge[];
  usageByPoint?: GoalUsageLedger['byPoint'];
  runsByPoint: GoalGraphSnapshot['runsByPoint'];
  crossReads: CrossReadRecord[];
  liveRunIds: string[];
  selectedPointId: string | null;
  focusedTaskId: string | null;
  onSelectPoint: (pointId: string, tab?: 'overview' | 'session') => void;
  onRunPoint: (pointId: string) => Promise<void>;
  onStopPoint: (pointId: string) => Promise<void>;
}

const STATUS_FILTERS: { key: 'all' | PointStatus; label: Message }[] = [
  { key: 'all', label: '全部' },
  { key: 'running', label: '运行中' },
  { key: 'needs_human', label: '待拍板' },
  { key: 'stale', label: '已过期' },
  { key: 'failed', label: '失败' },
  { key: 'pending', label: '待执行' },
  { key: 'done', label: '已完成' },
];

export function ListView({
  pointsById,
  archivedInputs,
  onArchiveTask,
  tasks,
  points,
  edges,
  runsByPoint,
  usageByPoint,
  crossReads,
  liveRunIds,
  selectedPointId,
  focusedTaskId,
  onSelectPoint,
  onRunPoint,
  onStopPoint,
}: ListViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | PointStatus>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());

  const depCounts = useMemo(() => {
    const incoming = new Map<string, number>();
    const outgoing = new Map<string, number>();
    for (const e of edges) {
      incoming.set(e.toPointId, (incoming.get(e.toPointId) ?? 0) + 1);
      outgoing.set(e.fromPointId, (outgoing.get(e.fromPointId) ?? 0) + 1);
    }
    return { incoming, outgoing };
  }, [edges]);

  const xReadCounts = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const cr of crossReads) {
      let set = map.get(cr.callerPointId);
      if (!set) {
        set = new Set();
        map.set(cr.callerPointId, set);
      }
      set.add(cr.targetPointId);
    }
    return map;
  }, [crossReads]);

  const filterStatus = useCallback((p: Point) =>
    isFutureHumanGate(p, pointsById, edges) ? 'pending' : p.status, [pointsById, edges]);
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = { all: points.length };
    for (const p of points) {
      const status = filterStatus(p);
      counts[status] = (counts[status] ?? 0) + 1;
    }
    return counts;
  }, [points, filterStatus]);

  const filteredPoints = useMemo(() => {
    const q = search.trim().toLowerCase();
    return points.filter((p) => {
      if (focusedTaskId && p.taskId !== focusedTaskId) return false;
      if (statusFilter !== 'all' && filterStatus(p) !== statusFilter) return false;
      if (!q) return true;
      return (
        p.title.toLowerCase().includes(q) ||
        p.prompt.toLowerCase().includes(q) ||
        (p.conclusion?.summary ?? '').toLowerCase().includes(q)
      );
    });
  }, [points, focusedTaskId, statusFilter, search, filterStatus]);

  const grouped = useMemo(() => {
    const sortedTasks = [...tasks].sort((a, b) => {
      if (a.position !== b.position) return a.position - b.position;
      return a.createdAt.localeCompare(b.createdAt);
    });

    const groups: { taskId: string; title: string; items: Point[] }[] = [];
    const knownIds = new Set(sortedTasks.map((t) => t.id));

    for (const t of sortedTasks) {
      const items = filteredPoints.filter((p) => p.taskId === t.id);
      if (items.length > 0) {
        groups.push({ taskId: t.id, title: t.title, items });
      }
    }

    const orphans = filteredPoints.filter((p) => !knownIds.has(p.taskId));
    if (orphans.length > 0) {
      groups.push({
        taskId: '__unassigned__',
        title: tr('未分组探索点'),
        items: orphans,
      });
    }

    return groups;
  }, [tasks, filteredPoints, language()]);

  const flatOrder = useMemo(
    () => grouped.flatMap((g) => g.items.map((p) => p.id)),
    [grouped],
  );

  const handleRowKeyDown = (
    e: React.KeyboardEvent<HTMLTableRowElement>,
    pointId: string,
  ) => {
    if (e.target !== e.currentTarget) return;
    const idx = flatOrder.indexOf(pointId);
    if (e.key === 'ArrowDown' && idx >= 0 && idx < flatOrder.length - 1) {
      e.preventDefault();
      const nextId = flatOrder[idx + 1]!;
      rowRefs.current.get(nextId)?.focus();
    } else if (e.key === 'ArrowUp' && idx > 0) {
      e.preventDefault();
      const prevId = flatOrder[idx - 1]!;
      rowRefs.current.get(prevId)?.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelectPoint(pointId);
    }
  };

  return (
    <div className="tf-list-view">
      <div
        style={{
          maxWidth: 1120,
          margin: '0 auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        }}
      >
        {/* Compact Filter Bar */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {STATUS_FILTERS.filter(
              (f) => f.key === 'all' || (statusCounts[f.key] ?? 0) > 0,
            ).map((f) => {
              const active = statusFilter === f.key;
              return (
                <button
                  key={f.key}
                  type="button"
                  className={`tf-btn tf-btn-sm ${active ? 'tf-btn-primary' : ''}`}
                  onClick={() => setStatusFilter(f.key)}
                >
                  <span>{tr(f.label)}</span>
                  <span className="tf-mono tf-tabular" style={{ opacity: 0.78 }}>
                    {statusCounts[f.key] ?? 0}
                  </span>
                </button>
              );
            })}
          </div>

          <div style={{ position: 'relative', width: 240, maxWidth: '100%' }}>
            <Search
              size={14}
              aria-hidden="true"
              style={{
                position: 'absolute',
                left: 10,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--color-muted)',
                pointerEvents: 'none',
              }}
            />
            <input
              className="tf-input"
              style={{ paddingLeft: 32, height: 30 }}
              placeholder={tr('筛选标题、要求或结论…')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label={tr('筛选探索点')}
            />
          </div>
        </div>

        {/* Grouped Tables */}
        {grouped.length === 0 ? (
          <div
            style={{
              padding: '40px 16px',
              textAlign: 'center',
              color: 'var(--color-muted)',
              border: '1px solid var(--color-border)',
              borderRadius: 'var(--radius-card)',
              background: 'var(--color-surface)',
            }}
          >
            {tr('没有符合当前条件的探索点。')}
          </div>
        ) : (
          grouped.map((group) => (
            <div
              key={group.taskId}
              style={{
                borderRadius: 'var(--radius-card)',
                border: '1px solid var(--color-border)',
                background: 'var(--color-surface)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  padding: '10px 14px',
                  borderBottom: '1px solid var(--color-border)',
                  background: 'var(--color-canvas)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span style={{ fontWeight: 600, fontSize: 'var(--text-body)' }}>
                  {group.title}
                </span>
                {group.taskId !== '__unassigned__' && (
                  <ArchiveTaskButton taskId={group.taskId} title={group.title} onArchive={onArchiveTask} />
                )}
                <span
                  className="tf-mono tf-tabular"
                  style={{
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-muted)',
                  }}
                >
                  {tr('{0} 个探索点', group.items.length)}
                </span>
              </div>

              <div style={{ overflowX: 'auto' }}>
                <table
                  style={{
                    width: '100%',
                    borderCollapse: 'collapse',
                    textAlign: 'left',
                  }}
                >
                  <thead>
                    <tr
                      style={{
                        borderBottom: '1px solid var(--color-border)',
                        fontSize: 'var(--text-caption)',
                        color: 'var(--color-muted)',
                      }}
                    >
                      <th style={{ padding: '8px 14px', fontWeight: 500, width: 112 }}>
                        {tr('状态')}
                      </th>
                      <th style={{ padding: '8px 14px', fontWeight: 500 }}>
                        {tr('探索点与结论摘要')}
                      </th>
                      <th style={{ padding: '8px 14px', fontWeight: 500, width: 112 }}>
                        {tr('执行器')}
                      </th>
                      <th style={{ padding: '8px 14px', fontWeight: 500, width: 100 }}>
                        {tr('锁定 / 跨读')}
                      </th>
                      <th style={{ padding: '8px 14px', fontWeight: 500, width: 92 }}>
                        {tr('依赖 / 版本')}
                      </th>
                      <th
                        style={{
                          padding: '8px 14px',
                          fontWeight: 500,
                          width: 96,
                          textAlign: 'right',
                        }}
                      >
                        {tr('操作')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {group.items.map((point) => {
                      const live = isPointLive(point, liveRunIds);
                      const runningId = runningRunId(point, liveRunIds);
                      const notDue = isFutureHumanGate(point, pointsById, edges);
                      const statusMeta = getStatusPresentation(point.status, live, notDue);
                      const selected = selectedPointId === point.id;
                      const inCount = depCounts.incoming.get(point.id) ?? 0;
                      const outCount = depCounts.outgoing.get(point.id) ?? 0;
                      const xCount = xReadCounts.get(point.id)?.size ?? 0;
                      const isBusy = busyId === point.id;
                      const runs = runsByPoint[point.id] ?? [];
                      const usage = usageBadge(usageByPoint?.[point.id]);

                      return (
                        <tr
                          key={point.id}
                          ref={(el) => {
                            if (el) rowRefs.current.set(point.id, el);
                            else rowRefs.current.delete(point.id);
                          }}
                          tabIndex={0}
                          onClick={() => onSelectPoint(point.id)}
                          onKeyDown={e => { if (e.target === e.currentTarget) handleRowKeyDown(e, point.id); }}
                          style={{
                            borderBottom: '1px solid var(--color-border)',
                            cursor: 'pointer',
                            background: selected
                              ? 'var(--color-surface-soft)'
                              : 'transparent',
                          }}
                        >
                          <td>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 6,
                                fontSize: 'var(--text-caption)',
                              }}
                            >
                              <span className={`tf-dot ${statusMeta.dotClass}`} />
                              <span>{statusMeta.label}</span>
                            </span>
                          </td>

                          <td className="tf-list-summary">
                            <ArchivedInputBadge inputs={archivedInputs.get(point.id)} onSelect={onSelectPoint} />
                            <div className="tf-list-title">
                              <span
                                className="tf-clamp-1"
                                style={{ fontWeight: 500, color: 'var(--color-ink)' }}
                              >
                                {point.title}
                              </span>
                              {usage && (
                                <span
                                  className="tf-mono tf-tabular tf-clamp-1"
                                  title={tr('本点累计\n{0}', usage.detail)}
                                  style={{
                                    marginLeft: 'auto',
                                    flexShrink: 0,
                                    fontSize: 'var(--text-caption)',
                                    color: 'var(--color-muted)',
                                  }}
                                >
                                  {usage.label}
                                </span>
                              )}
                            </div>
                            <div
                              className="tf-clamp-1"
                              style={{
                                fontSize: 'var(--text-caption)',
                                color:
                                  (point.status === 'needs_human' && !notDue) ||
                                  point.status === 'stale'
                                    ? 'var(--color-stale)'
                                    : 'var(--color-muted)',
                                marginTop: 2,
                              }}
                            >
                              {runningId
                                ? <RunProgress runId={runningId} />
                                : pointPreview(point, runs[0])}
                            </div>
                          </td>

                          <td>
                            <span className="tf-badge tf-mono">
                              {getHarnessShortName(point.harness)}
                            </span>
                          </td>

                          <td>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              {point.lockedByHuman && (
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    color: 'var(--color-muted)',
                                  }}
                                  title={tr('人工已锁定')}
                                  aria-label={tr('人工已锁定')}
                                >
                                  <Lock size={12} />
                                </span>
                              )}
                              {xCount > 0 && (
                                <span
                                  className="tf-badge tf-badge-xread tf-mono"
                                  title={tr('已读取 {0} 个上游 Session', xCount)}
                                >
                                  <BookOpen size={11} />
                                  {xCount}
                                </span>
                              )}
                              {!point.lockedByHuman && xCount === 0 && (
                                <span style={{ color: 'var(--color-faint)' }}>—</span>
                              )}
                            </div>
                          </td>

                          <td
                            className="tf-mono tf-tabular"
                            style={{
                              fontSize: 'var(--text-caption)',
                              color: 'var(--color-muted)',
                            }}
                          >
                            {inCount}→{outCount} · v{point.version}
                          </td>

                          <td
                            style={{ textAlign: 'right' }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            {live ? (
                              <button
                                type="button"
                                className="tf-btn tf-btn-sm tf-btn-danger"
                                disabled={isBusy}
                                onClick={async () => {
                                  setBusyId(point.id);
                                  try {
                                    await onStopPoint(point.id);
                                  } finally {
                                    setBusyId(null);
                                  }
                                }}
                              >
                                <Square size={11} />
                                <span>{tr('停止')}</span>
                              </button>
                            ) : !notDue && (
                              <button
                                type="button"
                                className="tf-btn tf-btn-sm"
                                disabled={isBusy || point.status === 'needs_human'}
                                onClick={async () => {
                                  setBusyId(point.id);
                                  try {
                                    await onRunPoint(point.id);
                                  } finally {
                                    setBusyId(null);
                                  }
                                }}
                              >
                                <Play size={11} />
                                <span>{tr('运行')}</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
