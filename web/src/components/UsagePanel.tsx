import { useEffect, useMemo, useRef, useState } from 'react';
import type { FreshReason, GoalGraphSnapshot, GoalUsageLedger, RunSummary, SessionStrategy, UsageSummary } from '../../../shared/types.ts';
import { fetchGoalUsage } from '../lib/api.ts';
import { tr, type Message } from '../lib/i18n.ts';

export const COST_NOTE = '执行器按 API 标价估算，订阅账号不按此扣费';
export const formatCost = (usd: number) => `≈$${usd < 1 ? usd.toFixed(4) : usd.toFixed(2)}`;
export const SESSION_STRATEGY_LABEL: Record<SessionStrategy | 'unknown', Message> = {
  fork_upstream: '分叉继承',
  append_upstream: '同线程续接',
  resume_self: '续跑探索点',
  fresh: '洁净新会话',
  unknown: '未知',
};
export const FRESH_REASON_LABEL: Record<FreshReason | 'unknown', Message> = {
  explicit_fresh: '显式新建',
  no_upstream: '无上游起点',
  no_inheritable_session: '上游无可继承会话',
  cross_harness: '跨执行器',
  compaction_fallback: '上游已压缩降级',
  compaction_unverifiable: '压缩状态未确认',
  session_conflict: '会话冲突',
  fork_unsupported: '执行器不支持分叉',
  anchor_fork_unsupported: '不支持中间锚点分叉',
  unknown: '原因未记录',
};
export const FRESH_REASON_DETAIL: Partial<Record<FreshReason, Message>> = {
  anchor_fork_unsupported: '上游位于共享会话中间锚点，当前执行器不支持从历史锚点热分叉，已安全降级为洁净新会话。',
};

export function useUsageLedger(snapshot: GoalGraphSnapshot | null) {
  const id = snapshot?.goal.id;
  const request = useRef<AbortController | null>(null);
  const [result, setResult] = useState<{ id: string; ledger: GoalUsageLedger | null }>();
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    void fetchGoalUsage(id, signal).then(
      ledger => { if (!signal.aborted) setResult({ id, ledger }); },
      () => { if (!signal.aborted) setResult({ id, ledger: null }); },
    );
    return () => controller.abort();
  }, [id, snapshot?.runsByPoint]);
  return {
    ledger: result?.id === id ? result?.ledger : undefined,
    cancel: () => request.current?.abort(),
  };
}

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
export const formatCompactTokens = (n: number) => compactTokens.format(n).replace('K', 'k');
const compact = formatCompactTokens;
const percent = (rate: number) => (rate * 100).toFixed(1) + '%';

export function usageBadge(usage?: UsageSummary) {
  if (!usage) return null;
  const { inputTokens, outputTokens, cachedInputTokens, hitRate, costUsd, observed, runCount } = usage;
  const parts: string[] = [];
  const details: string[] = [];
  if (inputTokens !== null) {
    parts.push('in ' + compact(inputTokens));
    details.push(tr('输入 {0} Token', inputTokens.toLocaleString()));
  }
  if (outputTokens !== null) {
    parts.push('out ' + compact(outputTokens));
    details.push(tr('输出 {0} Token', outputTokens.toLocaleString()));
  }
  if (cachedInputTokens !== null) details.push(tr('缓存读取 {0} Token', cachedInputTokens.toLocaleString()));
  if (hitRate !== null) {
    parts.push('cache ' + percent(hitRate));
    details.push(tr('KV Cache 命中率 {0}（{1}/{2} 次运行可比）', percent(hitRate), observed.hitRate, runCount));
  } else if (cachedInputTokens !== null) {
    parts.push(tr('缓存读取 {0}', compact(cachedInputTokens)));
  }
  if (costUsd !== null) {
    parts.push(observed.costUsd < runCount ? tr('部分费用 {0}', formatCost(costUsd)) : formatCost(costUsd));
    details.push(tr('费用 {0}（仅含报告了费用的 {1} 次运行；{2}）', formatCost(costUsd), observed.costUsd, tr(COST_NOTE)));
  }
  return parts.length ? { label: parts.join(' · '), detail: details.join('\n') } : null;
}

const metrics = [
  ['inputTokens', '总输入'], ['cachedInputTokens', '缓存读取'], ['uncachedInputTokens', '新增未命中'],
  ['outputTokens', '输出'], ['reasoningTokens', '推理'], ['costUsd', '费用'],
] as const;

export function zeroOutput(run: RunSummary) {
  return run.status !== 'running' && (run.usage?.inputTokens ?? 0) > 0 && run.usage?.outputTokens === 0;
}

export function UsagePanel({ usage, runs, point = false }: {
  usage: UsageSummary | null | undefined;
  runs: RunSummary[];
  point?: boolean;
}) {
  const zero = useMemo(() => runs.filter(zeroOutput).length, [runs]);
  const partial = useMemo(() => runs.filter(run => run.usage?.partial).length, [runs]);
  if (!usage) return <span className="tf-ledger-note">{usage === null ? tr('用量账本加载失败') : tr('正在加载用量…')}</span>;
  const { hitRate, observed, strategies, runCount } = usage;
  const title = tr('KV Cache 命中率 {0}（{1}/{2} 次运行可比）',
    hitRate === null ? '—' : percent(hitRate), observed.hitRate, runCount);
  const body = (
    <div className="tf-ledger-body">
      {hitRate !== null && <div className="tf-hit-rate"><div style={{ width: hitRate * 100 + '%' }} /></div>}
      <dl>
        {metrics.map(([key, label]) => {
          const value = usage[key];
          return <div key={key}>
            <dt>{tr(label)} <small>{observed[key]}/{runCount}</small></dt>
            <dd title={key === 'costUsd' ? tr(COST_NOTE) : undefined}>
              {value === null ? '—' : key === 'costUsd' ? formatCost(value) : value.toLocaleString()}
            </dd>
          </div>;
        })}
      </dl>
      <div className="tf-ledger-note">{tr('Token 与费用按已报告次数汇总。命中率按可比输入加权，推理可能已含在输出中。')}</div>
      {partial > 0 && <div className="tf-ledger-note">{tr('用量不完整的运行：{0} 次', partial)}</div>}
      <strong>{tr('实际启动策略')}</strong>
      <div className="tf-strategies">
        {Object.entries(strategies).map(([key, count]) => count > 0 &&
          <span key={key}>{tr(SESSION_STRATEGY_LABEL[key as keyof typeof strategies])} <b>{count}</b></span>)}
        {!runCount && '—'}
      </div>
      {usage.compactionFallbacks !== null &&
        <span>{tr('其中压缩降级 {0} 次', usage.compactionFallbacks)}</span>}
      {strategies.fresh > 0 && usage.freshReasons && (
        <>
          <strong>{tr('洁净新会话原因')}</strong>
          <div className="tf-strategies">
            {Object.entries(usage.freshReasons).map(([key, count]) => {
              if (count <= 0) return null;
              const reason = key as keyof typeof FRESH_REASON_LABEL;
              const detail = reason !== 'unknown' ? FRESH_REASON_DETAIL[reason] : undefined;
              return (
                <span key={key} title={detail ? tr(detail) : undefined}>
                  {tr(FRESH_REASON_LABEL[reason])} <b>{count}</b>
                </span>
              );
            })}
          </div>
        </>
      )}
      {zero > 0 && <strong className="tf-zero-output">{tr('有输入但输出为零：{0} 次', zero)}</strong>}
    </div>
  );
  return point ? (
    <details className="tf-ledger tf-tabular">
      <summary>{tr('探索点累计')} · {title}</summary>
      {body}
    </details>
  ) : (
    <section className="tf-ledger tf-tabular">
      <strong>{title}</strong>
      {body}
    </section>
  );
}
