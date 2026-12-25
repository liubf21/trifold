import { ReviewInputs } from './ReviewInputs.tsx';
import { HarnessIcon } from './HarnessIcon.tsx';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { decisionKey, DecisionForm, type AnswerPoint } from './DecisionForm.tsx';
import { diagnostic, failureMessage } from '../lib/diagnostics.ts';
import { tr } from '../lib/i18n.ts';
import { RunLimitFull, runWithStaleTitle } from './CommandBar.tsx';
import { useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  MessageSquare,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import type { Edge, Point, RunSummary, Task } from '../../../shared/types.ts';
import { formatRelativeTime } from '../lib/api.ts';
import {
  computeStaleBlastRadius,
  directInputs,
  getHarnessShortName,
} from '../lib/layout.ts';

interface InboxViewProps {
  pointsById: ReadonlyMap<string, Point>;
  autoAdvance?: boolean;
  /** Null while the Goal has no limit, as `runLimit` gives it. */
  runLimit: number | null;
  runningCount: number;
  readyWithStaleCount: number;
  tasks: Task[];
  points: Point[];
  edges: Edge[];
  runsByPoint: Record<string, RunSummary[]>;
  onAnswerPoint: AnswerPoint;
  unfinishedInputTitles: (pointId: string) => string[];
  selectedPointId: string | null;
  onRunPoint: (pointId: string, options?: { mode: 'fresh' | 'resume' }) => Promise<void>;
  onRunAllStale: () => Promise<void>;
  onSelectPoint: (pointId: string, tab?: 'overview' | 'session') => void;
  onReturnToGraph: () => void;
}

export function InboxView({
  pointsById,
  autoAdvance,
  runLimit,
  runningCount,
  readyWithStaleCount,
  tasks,
  points,
  edges,
  runsByPoint,
  onAnswerPoint,
  unfinishedInputTitles,
  selectedPointId,
  onRunPoint,
  onRunAllStale,
  onSelectPoint,
  onReturnToGraph,
}: InboxViewProps) {
  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const runFull = runLimit !== null && runningCount >= runLimit;

  const needsHumanPoints = useMemo(
    () => points.filter((p) => isActiveHumanGate(p, pointsById, edges)),
    [points, pointsById, edges],
  );
  const stalePoints = useMemo(
    () => points.filter((p) => p.status === 'stale'),
    [points],
  );
  const failedPoints = useMemo(
    () => points.filter((p) => p.status === 'failed'),
    [points],
  );

  const [runningId, setRunningId] = useState<string | null>(null);
  const [rerunningAllStale, setRerunningAllStale] = useState(false);

  const totalItems =
    needsHumanPoints.length + stalePoints.length + failedPoints.length;

  if (totalItems === 0) {
    return (
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 32,
          overflowY: 'auto',
        }}
      >
        <div
          style={{
            maxWidth: 400,
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <CheckCircle2 size={24} style={{ color: 'var(--color-muted)' }} />
          <div style={{ fontWeight: 600, fontSize: 'var(--text-lead)' }}>
            {tr('暂无待人工处理项')}
          </div>
          <p style={{ margin: 0, color: 'var(--color-body)' }}>
            {tr('当前没有待拍板、已过期或执行失败的探索点。')}
          </p>
          <button
            type="button"
            className="tf-btn"
            onClick={onReturnToGraph}
          >
            <span>{tr('返回图谱')}</span>
            <ArrowRight size={14} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="tf-inbox-view">
      <div
        style={{
          maxWidth: 840,
          margin: '0 auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 28,
        }}
      >
        {/* 1. Needs Human Section */}
        {needsHumanPoints.length > 0 && (
          <section aria-label={tr('待人工拍板')}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                marginBottom: 12,
              }}
            >
              <MessageSquare size={16} style={{ color: 'var(--color-warning)' }} />
              <h2 style={{ margin: 0, fontSize: 'var(--text-lead)', fontWeight: 600 }}>
                {tr('待人工拍板')}
              </h2>
              <span className="tf-badge tf-mono tf-tabular">
                {needsHumanPoints.length}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {needsHumanPoints.map((point) => (
                <NeedsHumanCard
                  key={point.id}
                  point={point}
                  inputs={directInputs(point.id, edges, pointsById)}
                  taskTitle={taskMap.get(point.taskId)?.title}
                  downstreamCount={computeStaleBlastRadius(point.id, edges).size}
                  autoAdvance={autoAdvance}
                  open={point.id === selectedPointId}
                  onAnswer={onAnswerPoint}
                  onOpenDetail={target => onSelectPoint(target.id, 'overview')}
                />
              ))}
            </div>
          </section>
        )}

        {/* 2. Stale Section */}
        {stalePoints.length > 0 && (
          <section aria-label={tr('受上游更新影响的过期点')}>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                marginBottom: 12,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertTriangle size={16} style={{ color: 'var(--color-stale)' }} />
                <h2 style={{ margin: 0, fontSize: 'var(--text-lead)', fontWeight: 600 }}>
                  {tr('已过期 · 需要重跑')}
                </h2>
                <span className="tf-badge tf-mono tf-tabular">
                  {stalePoints.length}
                </span>
              </div>

              {stalePoints.length > 1 && (
                <button
                  type="button"
                  className="tf-btn tf-btn-sm"
                  disabled={rerunningAllStale || runFull}
                  title={runWithStaleTitle(runLimit, runningCount, readyWithStaleCount)}
                  onClick={async () => {
                    setRerunningAllStale(true);
                    try {
                      await onRunAllStale();
                    } finally {
                      setRerunningAllStale(false);
                    }
                  }}
                >
                  {rerunningAllStale ? (
                    <Loader2 size={13} className="animate-spin" />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                  <span>{tr('运行就绪点（含过期点）')}</span>
                  {runFull && <RunLimitFull limit={runLimit} running={runningCount} />}
                </button>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {stalePoints.map((point) => {
                const unfinished = unfinishedInputTitles(point.id);
                const downstreamCount = computeStaleBlastRadius(
                  point.id,
                  edges,
                ).size;
                const busy = runningId === point.id;
                return (
                  <article
                    key={point.id}
                    aria-label={point.title}
                    className="tf-inbox-card"
                  >
                    <div
                      style={{
                        flex: '1 1 320px',
                        minWidth: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>{point.title}</span>
                        {taskMap.get(point.taskId) && (
                          <span
                            style={{
                              fontSize: 'var(--text-caption)',
                              color: 'var(--color-muted)',
                            }}
                          >
                            {taskMap.get(point.taskId)?.title}
                          </span>
                        )}
                        <span className="tf-badge tf-mono">
                          <HarnessIcon kind={point.harness} />{getHarnessShortName(point.harness)}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 'var(--text-caption)',
                          lineHeight: 1.5,
                        }}
                      >
                        {tr('过期原因：')}{point.staleReason ? diagnostic(point.staleReason) : tr('上游探索点已变更')}
                      </div>
                      {unfinished.length > 0 && (
                        <div style={{ fontSize: 'var(--text-caption)', overflowWrap: 'anywhere' }}>
                          {tr('等待上游：{0}', unfinished.join(tr('，')))}
                        </div>
                      )}
                      {downstreamCount > 0 && (
                        <div
                          style={{
                            fontSize: 'var(--text-caption)',
                            color: 'var(--color-muted)',
                          }}
                        >
                          {tr('影响范围：还有')} {downstreamCount} {tr('个下游探索点依赖此结论')}
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                      <button
                        type="button"
                        className="tf-btn tf-btn-sm"
                        onClick={() => onSelectPoint(point.id, 'overview')}
                      >
                        {tr('查看详情')}
                      </button>
                      <button
                        type="button"
                        className="tf-btn tf-btn-sm"
                        disabled={busy}
                        onClick={async () => {
                          setRunningId(point.id);
                          try {
                            await onRunPoint(point.id);
                          } finally {
                            setRunningId(null);
                          }
                        }}
                      >
                        {busy ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <RefreshCw size={13} />
                        )}
                        <span>{unfinished.length ? tr('仍要重跑') : tr('立即重跑')}</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        )}

        {/* 3. Failed Section */}
        {failedPoints.length > 0 && (
          <section aria-label={tr('执行失败')}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                marginBottom: 12,
              }}
            >
              <AlertCircle size={16} style={{ color: 'var(--color-danger)' }} />
              <h2 style={{ margin: 0, fontSize: 'var(--text-lead)', fontWeight: 600 }}>
                {tr('执行失败')}
              </h2>
              <span className="tf-badge tf-mono tf-tabular">
                {failedPoints.length}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {failedPoints.map((point) => {
                const runs = runsByPoint[point.id] ?? [];
                const latestRun = runs[0];
                const busy = runningId === point.id;
                return (
                  <div
                    key={point.id}
                    className="tf-inbox-card"
                  >
                    <div
                      style={{
                        flex: '1 1 320px',
                        minWidth: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>{point.title}</span>
                        {taskMap.get(point.taskId) && (
                          <span
                            style={{
                              fontSize: 'var(--text-caption)',
                              color: 'var(--color-muted)',
                            }}
                          >
                            {taskMap.get(point.taskId)?.title}
                          </span>
                        )}
                        <span className="tf-badge tf-mono">
                          <HarnessIcon kind={point.harness} />{getHarnessShortName(point.harness)}
                        </span>
                        {latestRun && (
                          <span
                            style={{
                              fontSize: 'var(--text-caption)',
                              color: 'var(--color-muted)',
                            }}
                          >
                            {formatRelativeTime(latestRun.endedAt ?? latestRun.startedAt)}
                          </span>
                        )}
                      </div>

                      <div
                        className={latestRun?.status === 'interrupted' ? undefined : 'tf-mono'}
                        style={{
                          fontSize: 'var(--text-caption)',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        }}
                      >
                        {failureMessage(latestRun)}
                      </div>
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                      <button
                        type="button"
                        className="tf-btn tf-btn-sm"
                        onClick={() => onSelectPoint(point.id, 'session')}
                      >
                        {tr('查看轨迹')}
                      </button>
                      <button
                        type="button"
                        className="tf-btn tf-btn-sm"
                        disabled={busy}
                        onClick={async () => {
                          setRunningId(point.id);
                          try {
                            const mode =
                              latestRun?.status === 'interrupted' && point.nativeSessionId
                                ? 'resume'
                                : 'fresh';
                            await onRunPoint(point.id, { mode });
                          } finally {
                            setRunningId(null);
                          }
                        }}
                      >
                        {busy ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <RotateCcw size={13} />
                        )}
                        <span>
                          {latestRun?.status === 'interrupted' && point.nativeSessionId
                            ? tr('从断点续跑')
                            : tr('重试')}
                        </span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

export function NeedsHumanCard({
  point,
  inputs,
  taskTitle,
  downstreamCount,
  autoAdvance,
  open,
  onAnswer,
  onOpenDetail,
}: {
  point: Point;
  inputs: Point[];
  taskTitle?: string;
  downstreamCount: number;
  autoAdvance?: boolean;
  /** Its panel is open, and that is where the question is answered. */
  open?: boolean;
  onAnswer: AnswerPoint;
  onOpenDetail: (target: Point) => void;
}) {
  const heading = (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 600 }}>{point.title}</span>
          {taskTitle && (
            <span
              style={{
                fontSize: 'var(--text-caption)',
                color: 'var(--color-muted)',
              }}
            >
              {taskTitle}
            </span>
          )}
          <span className="tf-badge tf-mono">
            <HarnessIcon kind={point.harness} />{getHarnessShortName(point.harness)}
          </span>
        </div>

        {!open && (
        <button
          type="button"
          className="tf-btn tf-btn-sm"
          onClick={() => onOpenDetail(point)}
        >
          {tr('查看详情')}
        </button>
        )}
      </div>
  );
  if (open) {
    return (
      <div className="tf-point-decision">
        <div className="tf-decision-kicker">{tr('待拍板')}</div>
        {heading}
        <div className="tf-decision-question">{point.pendingQuestion?.question || tr('请输入你的决定。')}</div>
        <span className="tf-status" style={{ color: 'var(--color-accent)' }}>{tr('已在详情面板中打开，请在面板中回答')}<ArrowRight size={14} /></span>
      </div>
    );
  }
  return (
    <DecisionForm
      key={decisionKey(point)}
      point={point}
      downstreamCount={downstreamCount}
      autoAdvance={autoAdvance}
      onAnswer={onAnswer}
    >
      {heading}
      <ReviewInputs inputs={inputs} onOpen={onOpenDetail} collapsible />
    </DecisionForm>
  );
}
