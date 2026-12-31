import { ArrowRight, ChevronDown, ChevronUp, Pin, PinOff, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState, useSyncExternalStore, type RefObject } from 'react';
import type { Goal, GoalGraphSnapshot, GoalInboxSummary, Point } from '../../../shared/types.ts';
import { fetchInbox, formatRelativeTime, getErrorMessage, updatePoint } from '../lib/api.ts';
import { diagnostic, failureMessage } from '../lib/diagnostics.ts';
import {
  inboxEffectiveStatus,
  isRecentDone,
  RECENT_DONE_PREVIEW_LIMIT,
  RECENT_DONE_WINDOW_HOURS_OPTIONS,
  selectGlobalInboxPoints,
  sortGlobalInboxSections,
} from '../../../shared/global-inbox.ts';
import { language, tr } from '../lib/i18n.ts';
import { computeStaleBlastRadius, directInputs, getStatusPresentation, isFutureHumanGate, isPointLive } from '../lib/layout.ts';
import {
  recentDoneWindowHours,
  recentWindowLabel,
  setRecentDoneWindowHours,
  subscribeRecentDoneWindow,
} from '../lib/overview-window.ts';
import { displayTasks, goalLabel, showEnglishStarter, starterPoint } from '../lib/starter.ts';
import type { AnswerPoint } from './DecisionForm.tsx';
import { RemoteFiles } from './PointFile.tsx';
import { NeedsHumanCard } from './InboxView.tsx';
import { markdownPreview } from './MarkdownView.tsx';

export interface DecisionScope {
  goal: Goal;
  inputs: Point[];
  downstreamCount: number;
}

// Cache all unarchived completion frontiers for the current Goal so widening the window is instant.
function projectInbox({ goal, points, tasks, edges, runsByPoint, liveRunIds }: GoalGraphSnapshot) {
  const titles = new Map(displayTasks(goal, tasks).map(t => [
    t.id, t.archived ? t.title + ' · ' + tr('已归档') : t.title,
  ]));
  const all = showEnglishStarter(goal) ? points.map(starterPoint) : points;
  const byId = new Map(all.map(p => [p.id, p]));
  return selectGlobalInboxPoints({ points: all, tasks, edges, runsByPoint, liveRunIds }, Date.now(), Number.POSITIVE_INFINITY)
    .map(({ point, doneAt, pinnedFollow }) => {
      const live = isPointLive(point, liveRunIds);
      const status = inboxEffectiveStatus(point, live);
      const notDue = isFutureHumanGate(point, byId, edges);
      return {
        point,
        task: titles.get(point.taskId),
        live,
        notDue,
        doneAt,
        pinnedFollow,
        detail: status === 'failed'
          ? failureMessage(runsByPoint[point.id]?.[0]).split('\n')[0]
          : status === 'done'
            ? markdownPreview(point.conclusion?.summary || point.conclusion?.highlights.at(-1) || '') || null
            : status === 'stale'
              ? (point.staleReason ? diagnostic(point.staleReason) : null)
              : pinnedFollow
                ? markdownPreview(point.prompt) || null
                : null,
        decision: status === 'needs_human' && !pinnedFollow ? {
          goal, inputs: directInputs(point.id, edges, byId),
          downstreamCount: computeStaleBlastRadius(point.id, edges).size,
        } : null,
      };
    });
}

function projectInboxSummary({ goal, items }: GoalInboxSummary) {
  const english = showEnglishStarter(goal);
  return items.map(({ point: rawPoint, task: rawTask, live, doneAt, pinnedFollow = false, latestRun, inputs, downstreamCount }) => {
    const [task] = displayTasks(goal, [rawTask]);
    const point = english ? starterPoint(rawPoint) : rawPoint;
    const status = inboxEffectiveStatus(point, live);
    const notDue = status === 'needs_human' && pinnedFollow;
    return {
      point,
      task: task ? (task.archived ? task.title + ' · ' + tr('已归档') : task.title) : undefined,
      live,
      notDue,
      doneAt,
      pinnedFollow,
      detail: status === 'failed'
        ? failureMessage(latestRun).split('\n')[0]
        : status === 'done'
          ? markdownPreview(point.conclusion?.summary || point.conclusion?.highlights.at(-1) || '') || null
          : status === 'stale'
            ? (point.staleReason ? diagnostic(point.staleReason) : null)
            : pinnedFollow
              ? markdownPreview(point.prompt) || null
              : null,
      decision: status === 'needs_human' && !pinnedFollow ? {
        goal,
        inputs: english ? (inputs ?? []).map(starterPoint) : (inputs ?? []),
        downstreamCount: downstreamCount ?? 0,
      } : null,
    };
  });
}

type Group = ReturnType<typeof projectInbox> | { error: string };
type Refresh = (id?: string) => void;

export function GlobalInbox({ goals, current, refreshRef, onOpen, onAnswer, onPointUpdated, onError }: {
  goals: Goal[];
  current: GoalGraphSnapshot | null;
  refreshRef: RefObject<Refresh | null>;
  onOpen: (point: Point) => void;
  onAnswer: (scope: DecisionScope, ...args: Parameters<AnswerPoint>) => ReturnType<AnswerPoint>;
  onPointUpdated?: (point: Point) => void;
  onError?: (message: string) => void;
}) {
  const active = goals.filter(g => !g.archived);
  const currentId = current?.goal.id ?? null;
  const ids = active.map(g => g.id).filter(id => id !== currentId).sort().join(',');
  const [groups, setGroups] = useState(new Map<string, Group>());
  const [expandedGoals, setExpandedGoals] = useState(() => new Set<string>());
  const [busyIds, setBusyIds] = useState(() => new Set<string>());
  const [now, setNow] = useState(() => Date.now());
  const windowHours = useSyncExternalStore(subscribeRecentDoneWindow, recentDoneWindowHours);
  const windowMs = windowHours * 60 * 60 * 1000;
  const windowLabel = recentWindowLabel(windowHours);
  const locale = language();
  const selected = useMemo(() => current && projectInbox(current), [current, locale]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const targets = new Set(ids.split(',').filter(Boolean));
    if (!targets.size) {
      setGroups(new Map());
      refreshRef.current = null;
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let fetching = false;
    let dirty = false;

    async function load() {
      if (fetching || signal.aborted) {
        dirty = true;
        return;
      }
      fetching = true;
      dirty = false;
      try {
        const res = await fetchInbox(signal, windowHours);
        if (signal.aborted) return;
        const next = new Map<string, Group>();
        const byGoal = new Map(res.goals.map(g => [g.goal.id, g]));
        for (const id of targets) {
          const summary = byGoal.get(id);
          next.set(id, summary ? projectInboxSummary(summary) : []);
        }
        setGroups(next);
      } catch (error) {
        if (signal.aborted) return;
        const message = getErrorMessage(error);
        const next = new Map<string, Group>();
        for (const id of targets) next.set(id, { error: message });
        setGroups(next);
      } finally {
        fetching = false;
        if (dirty && !signal.aborted) {
          dirty = false;
          timer ??= window.setTimeout(() => { timer = undefined; void load(); }, 180);
        }
      }
    }

    refreshRef.current = id => {
      if (id && !targets.has(id)) return;
      timer ??= window.setTimeout(() => { timer = undefined; void load(); }, 180);
    };
    setGroups(prev => new Map([...prev].filter(([id]) => targets.has(id))));
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      refreshRef.current = null;
    };
  }, [ids, locale, windowHours, refreshRef]);

  const toggleGoal = (goalId: string) => setExpandedGoals(prev => {
    const next = new Set(prev);
    if (next.has(goalId)) next.delete(goalId);
    else next.add(goalId);
    return next;
  });

  const handleTogglePin = async (point: Point) => {
    const nextPinned = !point.pinned;
    setBusyIds(prev => new Set(prev).add(point.id));
    try {
      const { point: saved } = await updatePoint(point.id, { pinned: nextPinned });
      if (saved.goalId === current?.goal.id) {
        onPointUpdated?.(saved);
      } else {
        const res = await fetchInbox(undefined, windowHours);
        const targets = new Set(ids.split(',').filter(Boolean));
        const byGoal = new Map(res.goals.map(g => [g.goal.id, g]));
        setGroups(() => {
          const next = new Map<string, Group>();
          for (const id of targets) {
            const summary = byGoal.get(id);
            next.set(id, summary ? projectInboxSummary(summary) : []);
          }
          return next;
        });
      }
    } catch (error) {
      onError?.(tr('更新关注状态失败：{0}', getErrorMessage(error)));
    } finally {
      setBusyIds(prev => {
        const next = new Set(prev);
        next.delete(point.id);
        return next;
      });
    }
  };

  const prune = (rows: Group | null | undefined): Group | null | undefined =>
    Array.isArray(rows)
      ? rows.filter(r => r.pinnedFollow || inboxEffectiveStatus(r.point, r.live) !== 'done' || isRecentDone(r.doneAt, now, windowMs))
      : rows;

  const sections = active.map(goal => ({
    goal, rows: prune(goal.id === current?.goal.id ? selected : groups.get(goal.id)),
  }));
  const loading = sections.some(s => !s.rows);
  const nonempty = sortGlobalInboxSections(
    sections.filter((s): s is { goal: Goal; rows: Group } => Boolean(s.rows && ('error' in s.rows || s.rows.length))),
  );
  const items = sections.flatMap(({ rows }) => Array.isArray(rows) ? rows : []);
  const pinnedCount = items.filter(r => r.pinnedFollow).length;

  return (
    <div className="tf-inbox-view">
      <div className="tf-global-inbox">
        <div className="tf-global-header">
          <h2>{tr('总览')} · {tr('{0} 个未归档目标', active.length)}</h2>
          <label className="tf-global-window">
            <span>{tr('近期窗口')}</span>
            <select
              className="tf-select tf-global-window-select"
              aria-label={tr('近期完成窗口')}
              value={windowHours}
              onChange={e => setRecentDoneWindowHours(Number(e.target.value))}
            >
              {RECENT_DONE_WINDOW_HOURS_OPTIONS.map(hours => (
                <option key={hours} value={hours}>{recentWindowLabel(hours)}</option>
              ))}
            </select>
          </label>
        </div>
        {items.length > 0 && <div className="tf-global-counts">
          {(['running', 'needs_human', 'failed'] as const).map(key => {
            const count = items.filter(({ point, live, pinnedFollow }) =>
              !pinnedFollow && inboxEffectiveStatus(point, live) === key && (key !== 'running' || live)).length;
            const status = getStatusPresentation(key, key === 'running');
            return <span key={key} className={`tf-badge ${status.badgeClass}`}>{status.label} {count}</span>;
          })}
          {pinnedCount > 0 && (
            <span className="tf-badge tf-badge-pinned">
              <Pin size={11} aria-hidden="true" />
              {tr('持续关注')} {pinnedCount}
            </span>
          )}
          {(() => {
            const count = items.filter(({ point, live, pinnedFollow }) =>
              !pinnedFollow && inboxEffectiveStatus(point, live) === 'done').length;
            const status = getStatusPresentation('done', false);
            return <span className={`tf-badge ${status.badgeClass}`}>{tr('最近完成')} {count}</span>;
          })()}
        </div>}
        {loading && <span role="status">{tr('正在汇总目标…')}</span>}
        {!loading && !nonempty.length && <p>{tr('没有运行中、待拍板、失败、持续关注或最近 {0} 完成的探索点。', windowLabel)}</p>}
        {nonempty.map(({ goal, rows }) => {
          const isError = 'error' in rows;
          const totalRecentDone = isError
            ? 0
            : rows.reduce((n, r) => n + (!r.pinnedFollow && inboxEffectiveStatus(r.point, r.live) === 'done' ? 1 : 0), 0);
          const expanded = expandedGoals.has(goal.id);
          const overflow = totalRecentDone - RECENT_DONE_PREVIEW_LIMIT;
          let shownRecentDone = 0;
          const visible = isError ? [] : rows.filter(
            r => r.pinnedFollow || inboxEffectiveStatus(r.point, r.live) !== 'done' || expanded || ++shownRecentDone <= RECENT_DONE_PREVIEW_LIMIT,
          );
          return (
            <section key={goal.id} aria-label={goalLabel(goal)}>
              <h3>{goalLabel(goal)}</h3>
              {isError ? (
                <div role="alert">{rows.error}{' '}
                  <button className="tf-btn tf-btn-sm" onClick={() => refreshRef.current?.(goal.id)}>
                    <RefreshCw size={13} />{tr('重试')}
                  </button>
                </div>
              ) : <>
                {visible.map(({ point, task, live, notDue, doneAt, pinnedFollow, detail, decision }) => {
                  const statusKey = inboxEffectiveStatus(point, live);
                  const status = getStatusPresentation(point.status, live, notDue);
                  if (decision) return <RemoteFiles.Provider key={point.id} value={!!decision.goal.remote}>
                    <NeedsHumanCard point={point} taskTitle={task}
                      downstreamCount={decision.downstreamCount} autoAdvance={goal.autoAdvance}
                      inputs={decision.inputs} onOpenDetail={onOpen}
                      onAnswer={(id, body) => onAnswer(decision, id, body)} />
                  </RemoteFiles.Provider>;
                  const time = doneAt ?? (pinnedFollow ? point.updatedAt : null);
                  const showPin = statusKey === 'done' || pinnedFollow;
                  if (showPin) {
                    const pinned = Boolean(point.pinned);
                    return (
                      <div className="tf-global-row-wrap" data-status={statusKey} data-pinned={pinned ? 'true' : undefined} key={point.id}>
                        <button type="button" className="tf-global-row" data-status={statusKey} data-pinned={pinned ? 'true' : undefined} onClick={() => onOpen(point)}>
                          <span className={`tf-badge ${status.badgeClass}`}>
                            <span className={`tf-dot ${status.dotClass}`} />{status.label}
                          </span>
                          <span className="tf-global-row-body">
                            <span className="tf-global-row-head">
                              {pinned && <Pin size={12} aria-label={tr('已持续关注')} className="tf-global-pin-mark" />}
                              <b>{point.title}</b>
                              {task && <small>{task}</small>}
                              {time && <small className="tf-tabular">{formatRelativeTime(time)}</small>}
                            </span>
                            {detail && <span className="tf-clamp-2">{detail}</span>}
                          </span>
                          <ArrowRight size={15} />
                        </button>
                        <button
                          type="button"
                          className="tf-btn tf-btn-ghost tf-btn-sm tf-global-pin"
                          aria-pressed={pinned}
                          disabled={busyIds.has(point.id)}
                          aria-label={pinned ? tr('取消持续关注「{0}」', point.title) : tr('持续关注「{0}」', point.title)}
                          title={pinned
                            ? tr('取消持续关注：恢复由总览按最近 {0} 窗口自动管理', windowLabel)
                            : tr('持续关注：固定在总览中，超过 {0} 也不会自动隐藏', windowLabel)}
                          onClick={() => void handleTogglePin(point)}
                        >
                          {pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
                          <span>{pinned ? tr('取消关注') : tr('持续关注')}</span>
                        </button>
                      </div>
                    );
                  }
                  return (
                    <button type="button" className="tf-global-row" data-status={statusKey} key={point.id} onClick={() => onOpen(point)}>
                      <span className={`tf-badge ${status.badgeClass}`}>
                        <span className={`tf-dot ${status.dotClass}`} />{status.label}
                      </span>
                      <span className="tf-global-row-body">
                        <span className="tf-global-row-head">
                          <b>{point.title}</b>
                          {task && <small>{task}</small>}
                          {time && <small className="tf-tabular">{formatRelativeTime(time)}</small>}
                        </span>
                        {detail && <span className="tf-clamp-2">{detail}</span>}
                      </span>
                      <ArrowRight size={15} />
                    </button>
                  );
                })}
                {overflow > 0 && (
                  <button type="button" className="tf-btn tf-btn-ghost tf-btn-sm tf-global-more"
                    aria-expanded={expanded} onClick={() => toggleGoal(goal.id)}>
                    {expanded
                      ? <><ChevronUp size={14} />{tr('收起')}</>
                      : <><ChevronDown size={14} />{tr('展开其余 {0} 条', overflow)}</>}
                  </button>
                )}
              </>}
            </section>
          );
        })}
      </div>
    </div>
  );
}
