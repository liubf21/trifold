import { diagnostic, failureMessage } from '../lib/diagnostics.ts';
import { tr } from '../lib/i18n.ts';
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
import type { Edge, Point, Run, Task } from '../../../shared/types.ts';
import { formatRelativeTime } from '../lib/api.ts';
import {
  computeStaleBlastRadius,
  getHarnessShortName,
} from '../lib/layout.ts';

interface InboxViewProps {
  tasks: Task[];
  points: Point[];
  edges: Edge[];
  runsByPoint: Record<string, Run[]>;
  onAnswerPoint: (
    pointId: string,
    body: {
      answer: string;
      rerunPoint?: boolean;
    },
  ) => Promise<boolean>;
  unfinishedInputTitles: (pointId: string) => string[];
  onRunPoint: (pointId: string, options?: { mode: 'fresh' | 'resume' }) => Promise<void>;
  onRunAllStale: () => Promise<void>;
  onSelectPoint: (pointId: string, tab?: 'overview' | 'session') => void;
  onReturnToGraph: () => void;
}

export function InboxView({
  tasks,
  points,
  edges,
  runsByPoint,
  onAnswerPoint,
  unfinishedInputTitles,
  onRunPoint,
  onRunAllStale,
  onSelectPoint,
  onReturnToGraph,
}: InboxViewProps) {
  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const needsHumanPoints = useMemo(
    () => points.filter((p) => p.status === 'needs_human'),
    [points],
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
              <span className="tf-badge tf-badge-needs_human tf-mono tf-tabular">
                {needsHumanPoints.length}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {needsHumanPoints.map((point) => (
                <NeedsHumanCard
                  key={point.id}
                  point={point}
                  taskTitle={taskMap.get(point.taskId)?.title}
                  downstreamCount={computeStaleBlastRadius(point.id, edges).size}
                  onAnswer={onAnswerPoint}
                  onOpenDetail={() => onSelectPoint(point.id, 'overview')}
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
                  {tr('已过期 · 需要重算')}
                </h2>
                <span className="tf-badge tf-badge-stale tf-mono tf-tabular">
                  {stalePoints.length}
                </span>
              </div>

              {stalePoints.length > 1 && (
                <button
                  type="button"
                  className="tf-btn tf-btn-sm tf-btn-stale"
                  disabled={rerunningAllStale}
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
                  <span>{tr('重算所有就绪过期点')}</span>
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
                    style={{
                      padding: '14px 16px',
                      borderRadius: 'var(--radius-card)',
                      border: '1.5px dashed var(--color-stale)',
                      background: 'var(--color-surface)',
                      display: 'flex',
                      alignItems: 'flex-start',
                      justifyContent: 'space-between',
                      gap: 16,
                      flexWrap: 'wrap',
                    }}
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
                          {getHarnessShortName(point.harness)}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 'var(--text-caption)',
                          color: 'var(--color-stale)',
                          lineHeight: 1.5,
                        }}
                      >
                        {tr('过期原因：')}{point.staleReason ? diagnostic(point.staleReason) : tr('上游探索点已变更')}
                      </div>
                      {unfinished.length > 0 && (
                        <div style={{ fontSize: 'var(--text-caption)', overflowWrap: 'anywhere' }}>
                          {tr('等待前置：{0}', unfinished.join(tr('，')))}
                        </div>
                      )}
                      {downstreamCount > 0 && (
                        <div
                          style={{
                            fontSize: 'var(--text-caption)',
                            color: 'var(--color-muted)',
                          }}
                        >
                          {tr('影响范围：还有')} {downstreamCount} {tr('个下游点依赖此节点结论')}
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
                        className={unfinished.length ? 'tf-btn tf-btn-sm' : 'tf-btn tf-btn-sm tf-btn-primary'}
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
              <span className="tf-badge tf-badge-failed tf-mono tf-tabular">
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
                    style={{
                      padding: '14px 16px',
                      borderRadius: 'var(--radius-card)',
                      border: '1px solid var(--color-danger)',
                      background: 'var(--color-surface)',
                      display: 'flex',
                      alignItems: 'flex-start',
                      justifyContent: 'space-between',
                      gap: 16,
                      flexWrap: 'wrap',
                    }}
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
                          {getHarnessShortName(point.harness)}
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
                          padding: '8px 10px',
                          borderRadius: 'var(--radius-tight)',
                          background: 'var(--color-danger-soft)',
                          color: 'var(--color-danger)',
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
                        className="tf-btn tf-btn-sm tf-btn-primary"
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

function NeedsHumanCard({
  point,
  taskTitle,
  downstreamCount,
  onAnswer,
  onOpenDetail,
}: {
  point: Point;
  taskTitle?: string;
  downstreamCount: number;
  onAnswer: (
    pointId: string,
    body: { answer: string; rerunPoint?: boolean },
  ) => Promise<boolean>;
  onOpenDetail: () => void;
}) {
  const q = point.pendingQuestion;
  const [answer, setAnswer] = useState('');
  const [submittingMode, setSubmittingMode] = useState<'save' | 'rerun' | null>(
    null,
  );

  const submitAnswer = async (rerunPoint: boolean) => {
    const text = answer.trim();
    if (!text || submittingMode !== null) return;
    setSubmittingMode(rerunPoint ? 'rerun' : 'save');
    try {
      const submitted = await onAnswer(point.id, {
        answer: text,
        rerunPoint,
      });
      if (submitted) setAnswer('');
    } finally {
      setSubmittingMode(null);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submitAnswer(true);
      }}
      style={{
        padding: '16px 18px',
        borderRadius: 'var(--radius-card)',
        border: '1.5px solid var(--color-warning)',
        background: 'var(--color-surface)',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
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
            {getHarnessShortName(point.harness)}
          </span>
          <span className="tf-mono" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
            v{point.version}
          </span>
        </div>

        <button
          type="button"
          className="tf-btn tf-btn-sm tf-btn-ghost"
          onClick={onOpenDetail}
        >
          {tr('打开详情')}
        </button>
      </div>

      {/* Agent Question */}
      <div
        style={{
          padding: '10px 12px',
          borderRadius: 'var(--radius-tight)',
          background: 'var(--color-warning-soft)',
          color: 'var(--color-ink)',
          lineHeight: 'var(--leading-prose)',
          whiteSpace: 'pre-wrap',
        }}
      >
        {q?.question || tr('Agent 请求人工确认后继续推进。')}
      </div>

      {/* Quick Options */}
      {q && q.options.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {q.options.map((opt, idx) => {
            const active = answer === opt;
            return (
              <button
                key={idx}
                type="button"
                className={`tf-btn tf-btn-sm ${active ? 'tf-btn-primary' : ''}`}
                onClick={() => setAnswer(opt)}
              >
                {opt}
              </button>
            );
          })}
        </div>
      )}

      {/* Custom Answer */}
      <textarea
        className="tf-textarea"
        rows={2}
        placeholder={tr('选择上方选项，或直接输入你的明确拍板结论…')}
        value={answer}
        onChange={(e) => setAnswer(e.target.value)}
        required
      />

      {/* Honest Note + Crisp Action Buttons */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <span
          style={{
            fontSize: 'var(--text-caption)',
            color: downstreamCount > 0 ? 'var(--color-stale)' : 'var(--color-muted)',
          }}
        >
          {downstreamCount > 0
            ? tr('确认后锁定，影响后续 {0} 步。「继续执行」会让 AI 运行这一步。', downstreamCount)
            : tr('决定将锁定。「继续执行」会让 AI 运行这一步。')}
        </span>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            className={point.lastRunId ? 'tf-btn' : 'tf-btn tf-btn-primary'}
            disabled={!answer.trim() || submittingMode !== null}
            onClick={() => void submitAnswer(false)}
          >
            {submittingMode === 'save' ? (
              <Loader2 size={14} className="animate-spin" />
            ) : null}
            <span>{tr('确认决定')}</span>
          </button>

          <button
            type="submit"
            className={point.lastRunId ? 'tf-btn tf-btn-primary' : 'tf-btn'}
            disabled={!answer.trim() || submittingMode !== null}
          >
            {submittingMode === 'rerun' ? (
              <Loader2 size={14} className="animate-spin" />
            ) : null}
            <span>{tr('确认并继续执行')}</span>
          </button>
        </div>
      </div>
    </form>
  );
}
