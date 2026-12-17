import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState, type RefObject } from 'react';
import type { Goal, GoalGraphSnapshot, Point } from '../../../shared/types.ts';
import { fetchGoalGraph, getErrorMessage } from '../lib/api.ts';
import { failureMessage } from '../lib/diagnostics.ts';
import { language, tr } from '../lib/i18n.ts';
import { computeStaleBlastRadius, getStatusPresentation, isPointLive, unfinishedInputs } from '../lib/layout.ts';
import { displayTasks, goalLabel, showEnglishStarter, starterPoint } from '../lib/starter.ts';
import type { AnswerPoint } from './DecisionForm.tsx';
import { NeedsHumanCard } from './InboxView.tsx';

export interface DecisionScope {
  goal: Goal;
  unfinished: string[];
  downstreamCount: number;
}

// Keep only actionable rows, not every Goal's compiled prompts and run history.
function projectInbox({ goal, points, tasks, edges, runsByPoint, liveRunIds }: GoalGraphSnapshot) {
  const titles = new Map(displayTasks(goal, tasks).map(t => [
    t.id, t.archived ? t.title + ' · ' + tr('已归档') : t.title,
  ]));
  const all = showEnglishStarter(goal) ? points.map(starterPoint) : points;
  const byId = new Map(all.map(p => [p.id, p]));
  return all.filter(p => p.status === 'running' || isActiveHumanGate(p, byId, edges) || p.status === 'failed')
    .map(point => ({
      point, task: titles.get(point.taskId), live: isPointLive(point, liveRunIds),
      failure: point.status === 'failed' ? failureMessage(runsByPoint[point.id]?.[0]).split('\n')[0] : null,
      decision: point.status === 'needs_human' ? {
        goal, unfinished: unfinishedInputs(point.id, edges, byId),
        downstreamCount: computeStaleBlastRadius(point.id, edges).size,
      } : null,
    }));
}

type Group = ReturnType<typeof projectInbox> | { error: string };
type Refresh = (id?: string) => void;

export function GlobalInbox({ goals, current, refreshRef, onOpen, onAnswer }: {
  goals: Goal[];
  current: GoalGraphSnapshot | null;
  refreshRef: RefObject<Refresh | null>;
  onOpen: (point: Point) => void;
  onAnswer: (scope: DecisionScope, ...args: Parameters<AnswerPoint>) => Promise<boolean>;
}) {
  const active = goals.filter(g => !g.archived);
  const ids = active.map(g => g.id).filter(id => id !== current?.goal.id).sort().join(',');
  const [groups, setGroups] = useState(new Map<string, Group>());
  const locale = language();
  const selected = useMemo(() => current && projectInbox(current), [current, locale]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const targets = new Set(ids.split(',').filter(Boolean));
    const pending = new Set(targets);
    let timer: number | undefined;
    let fetching = false;
    // Serialize refreshes per Goal, coalescing SSE bursts and bounding graph downloads.
    async function drain() {
      if (fetching || signal.aborted) return;
      fetching = true;
      while (pending.size && !signal.aborted) {
        const batch = Array.from(pending).slice(0, 4);
        for (const id of batch) pending.delete(id);
        await Promise.all(batch.map(async id => {
          let group: Group;
          try {
            group = projectInbox(await fetchGoalGraph(id, signal));
          } catch (error) {
            group = { error: getErrorMessage(error) };
          }
          if (!signal.aborted && !pending.has(id)) setGroups(prev => new Map(prev).set(id, group));
        }));
      }
      fetching = false;
    }
    refreshRef.current = id => {
      if (id && !targets.has(id)) return;
      if (id) pending.add(id);
      else for (const target of targets) pending.add(target);
      timer ??= window.setTimeout(() => { timer = undefined; void drain(); }, 180);
    };
    setGroups(prev => new Map([...prev].filter(([id]) => targets.has(id))));
    void drain();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      refreshRef.current = null;
    };
  }, [ids, locale, refreshRef]);

  const sections = active.map(goal => ({
    goal, rows: goal.id === current?.goal.id ? selected : groups.get(goal.id),
  }));
  const loading = sections.some(s => !s.rows);
  const nonempty = sections.filter(({ rows }) => rows && ('error' in rows || rows.length));
  const items = sections.flatMap(({ rows }) => Array.isArray(rows) ? rows : []);
  return (
    <div className="tf-inbox-view">
      <div className="tf-global-inbox">
        <h2>{tr('全局指挥台')} · {tr('{0} 个未归档目标', active.length)}</h2>
        {items.length > 0 && <div className="tf-global-counts">
          {(['running', 'needs_human', 'failed'] as const).map(key => {
            const count = items.filter(({ point, live }) => point.status === key && (key !== 'running' || live)).length;
            const status = getStatusPresentation(key, true);
            return <span key={key} className={`tf-badge ${status.badgeClass}`}>{status.label} {count}</span>;
          })}
        </div>}
        {loading && <span role="status">{tr('正在汇总目标…')}</span>}
        {!loading && !nonempty.length && <p>{tr('没有运行中、待拍板或失败的探索点。')}</p>}
        {nonempty.map(({ goal, rows }) => rows && (
          <section key={goal.id} aria-label={goalLabel(goal)}>
            <h3>{goalLabel(goal)}</h3>
            {'error' in rows ? (
              <div role="alert">{rows.error}{' '}
                <button className="tf-btn tf-btn-sm" onClick={() => refreshRef.current?.(goal.id)}>
                  <RefreshCw size={13} />{tr('重试')}
                </button>
              </div>
            ) : rows.map(({ point, task, live, failure, decision }) => {
              const status = getStatusPresentation(point.status, live);
              if (decision) return <NeedsHumanCard key={point.id} point={point} taskTitle={task}
                downstreamCount={decision.downstreamCount} onOpenDetail={() => onOpen(point)}
                onAnswer={(id, body) => onAnswer(decision, id, body)} />;
              return (
                <button className="tf-global-row" key={point.id} onClick={() => onOpen(point)}>
                  <span className={`tf-badge ${status.badgeClass}`}>
                    <span className={`tf-dot ${status.dotClass}`} />{status.label}
                  </span>
                  <span>
                    <b>{point.title}</b> {task && <small>{task}</small>}
                    {failure && <span className="tf-clamp-2">{failure}</span>}
                  </span>
                  <ArrowRight size={15} />
                </button>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}
