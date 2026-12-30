import { ArrowRight, ChevronDown, ChevronUp, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState, type RefObject } from 'react';
import type { Goal, GoalGraphSnapshot, GoalInboxSummary, Point } from '../../../shared/types.ts';
import { fetchInbox, formatRelativeTime, getErrorMessage } from '../lib/api.ts';
import { failureMessage } from '../lib/diagnostics.ts';
import {
  inboxEffectiveStatus, isRecentDone, RECENT_DONE_PREVIEW_LIMIT, selectGlobalInboxPoints, sortGlobalInboxSections,
} from '../../../shared/global-inbox.ts';
import { language, tr } from '../lib/i18n.ts';
import { computeStaleBlastRadius, directInputs, getStatusPresentation, isPointLive } from '../lib/layout.ts';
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

// Keep actionable rows and recent unarchived completion frontiers, not full history.
function projectInbox({ goal, points, tasks, edges, runsByPoint, liveRunIds }: GoalGraphSnapshot) {
  const titles = new Map(displayTasks(goal, tasks).map(t => [
    t.id, t.archived ? t.title + ' · ' + tr('已归档') : t.title,
  ]));
  const all = showEnglishStarter(goal) ? points.map(starterPoint) : points;
  const byId = new Map(all.map(p => [p.id, p]));
  return selectGlobalInboxPoints({ points: all, tasks, edges, runsByPoint, liveRunIds })
    .map(({ point, doneAt }) => {
      const live = isPointLive(point, liveRunIds);
      const status = inboxEffectiveStatus(point, live);
      return {
        point, task: titles.get(point.taskId), live, doneAt,
        detail: status === 'failed'
          ? failureMessage(runsByPoint[point.id]?.[0]).split('\n')[0]
          : status === 'done'
            ? markdownPreview(point.conclusion?.summary || point.conclusion?.highlights.at(-1) || '') || null
            : null,
        decision: status === 'needs_human' ? {
          goal, inputs: directInputs(point.id, edges, byId),
          downstreamCount: computeStaleBlastRadius(point.id, edges).size,
        } : null,
      };
    });
}

function projectInboxSummary({ goal, items }: GoalInboxSummary) {
  const english = showEnglishStarter(goal);
  return items.map(({ point: rawPoint, task: rawTask, live, doneAt, latestRun, inputs, downstreamCount }) => {
    const [task] = displayTasks(goal, [rawTask]);
    const point = english ? starterPoint(rawPoint) : rawPoint;
    const status = inboxEffectiveStatus(point, live);
    return {
      point,
      task: task ? (task.archived ? task.title + ' · ' + tr('已归档') : task.title) : undefined,
      live,
      doneAt,
      detail: status === 'failed'
        ? failureMessage(latestRun).split('\n')[0]
        : status === 'done'
          ? markdownPreview(point.conclusion?.summary || point.conclusion?.highlights.at(-1) || '') || null
          : null,
      decision: status === 'needs_human' ? {
        goal,
        inputs: english ? (inputs ?? []).map(starterPoint) : (inputs ?? []),
        downstreamCount: downstreamCount ?? 0,
      } : null,
    };
  });
}

type Group = ReturnType<typeof projectInbox> | { error: string };
type Refresh = (id?: string) => void;

export function GlobalInbox({ goals, current, refreshRef, onOpen, onAnswer }: {
  goals: Goal[];
  current: GoalGraphSnapshot | null;
  refreshRef: RefObject<Refresh | null>;
  onOpen: (point: Point) => void;
  onAnswer: (scope: DecisionScope, ...args: Parameters<AnswerPoint>) => ReturnType<AnswerPoint>;
}) {
  const active = goals.filter(g => !g.archived);
  const currentId = current?.goal.id ?? null;
  const ids = active.map(g => g.id).filter(id => id !== currentId).sort().join(',');
  const [groups, setGroups] = useState(new Map<string, Group>());
  const [expandedGoals, setExpandedGoals] = useState(() => new Set<string>());
  const [now, setNow] = useState(() => Date.now());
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
        const res = await fetchInbox(signal);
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
  }, [ids, locale, refreshRef]);

  const toggleGoal = (goalId: string) => setExpandedGoals(prev => {
    const next = new Set(prev);
    if (next.has(goalId)) next.delete(goalId);
    else next.add(goalId);
    return next;
  });

  const prune = (rows: Group | null | undefined): Group | null | undefined =>
    Array.isArray(rows)
      ? rows.filter(r => inboxEffectiveStatus(r.point, r.live) !== 'done' || isRecentDone(r.doneAt, now))
      : rows;

  const sections = active.map(goal => ({
    goal, rows: prune(goal.id === current?.goal.id ? selected : groups.get(goal.id)),
  }));
  const loading = sections.some(s => !s.rows);
  const nonempty = sortGlobalInboxSections(
    sections.filter((s): s is { goal: Goal; rows: Group } => Boolean(s.rows && ('error' in s.rows || s.rows.length))),
  );
  const items = sections.flatMap(({ rows }) => Array.isArray(rows) ? rows : []);
  return (
    <div className="tf-inbox-view">
      <div className="tf-global-inbox">
        <h2>{tr('总览')} · {tr('{0} 个未归档目标', active.length)}</h2>
        {items.length > 0 && <div className="tf-global-counts">
          {(['running', 'needs_human', 'failed', 'done'] as const).map(key => {
            const count = items.filter(({ point, live }) => inboxEffectiveStatus(point, live) === key && (key !== 'running' || live)).length;
            const status = getStatusPresentation(key, key === 'running');
            const label = key === 'done' ? tr('最近完成') : status.label;
            return <span key={key} className={`tf-badge ${status.badgeClass}`}>{label} {count}</span>;
          })}
        </div>}
        {loading && <span role="status">{tr('正在汇总目标…')}</span>}
        {!loading && !nonempty.length && <p>{tr('没有运行中、待拍板、失败或最近 2 小时完成的探索点。')}</p>}
        {nonempty.map(({ goal, rows }) => {
          const isError = 'error' in rows;
          const totalDone = isError ? 0 : rows.reduce((n, r) => n + (inboxEffectiveStatus(r.point, r.live) === 'done' ? 1 : 0), 0);
          const expanded = expandedGoals.has(goal.id);
          const overflow = totalDone - RECENT_DONE_PREVIEW_LIMIT;
          let shownDone = 0;
          const visible = isError ? [] : rows.filter(
            r => inboxEffectiveStatus(r.point, r.live) !== 'done' || expanded || ++shownDone <= RECENT_DONE_PREVIEW_LIMIT,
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
                {visible.map(({ point, task, live, doneAt, detail, decision }) => {
                  const statusKey = inboxEffectiveStatus(point, live);
                  const status = getStatusPresentation(point.status, live);
                  if (decision) return <RemoteFiles.Provider key={point.id} value={!!decision.goal.remote}>
                    <NeedsHumanCard point={point} taskTitle={task}
                      downstreamCount={decision.downstreamCount} autoAdvance={goal.autoAdvance}
                      inputs={decision.inputs} onOpenDetail={onOpen}
                      onAnswer={(id, body) => onAnswer(decision, id, body)} />
                  </RemoteFiles.Provider>;
                  return (
                    <button className="tf-global-row" data-status={statusKey} key={point.id} onClick={() => onOpen(point)}>
                      <span className={`tf-badge ${status.badgeClass}`}>
                        <span className={`tf-dot ${status.dotClass}`} />{status.label}
                      </span>
                      <span className="tf-global-row-body">
                        <span className="tf-global-row-head">
                          <b>{point.title}</b>
                          {task && <small>{task}</small>}
                          {doneAt && <small className="tf-tabular">{formatRelativeTime(doneAt)}</small>}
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
