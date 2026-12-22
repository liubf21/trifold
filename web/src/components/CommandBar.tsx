import { HarnessIcon } from './HarnessIcon.tsx';
import { tr } from '../lib/i18n.ts';
import { useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  Box,
  Check,
  ChevronDown,
  Loader2,
  Play,
  RotateCcw,
  X,
} from 'lucide-react';
import {
  HARNESSES,
  type Edge,
  type Goal,
  type GraphPatchOp,
  type HarnessKind,
  type HarnessStatus,
  type PlanResult,
  type Point,
  type RunUsage,
} from '../../../shared/types.ts';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { getHarnessShortName } from '../lib/layout.ts';
import { planCounts } from './PlanReview.tsx';
import type { RemovedItems } from '../lib/plan-preview.ts';
import { COST_NOTE, formatCost } from './UsagePanel.tsx';
import { formatDuration } from '../lib/api.ts';

interface RunActionsProps {
  disabled: boolean;
  goal: Goal;
  onToggleAutoAdvance: (autoAdvance: boolean) => Promise<void>;
  harnesses?: HarnessStatus[];
  readyPointIds: string[];
  staleCount: number;
  /** Ready Points counting stale ones: what the button that also reruns stale Points would start. */
  readyWithStaleCount: number;
  /** Points of this Goal with a live worker. */
  runningCount: number;
  /** Auto-advance is on but waits for a failed Point, so nothing left over starts by itself. */
  paused: boolean;
  /** Some ready Point is one auto-advance would start by itself; a Point a person stopped is not. */
  refillable: boolean;
  runningReady: boolean;
  onRunReady: (includeStale: boolean) => Promise<void>;
  children?: React.ReactNode;
}

interface PlanDraft {
  instruction: string;
  harness?: HarnessKind;
  preview?: {
    /** `plan.ops` are the items still in it, as sent to the server. */
    plan: PlanResult;
    instruction: string;
    /** The instructions behind the plan this one revised, oldest first. */
    earlier?: string[];
    /** The planner's items with the person's edits, removed ones included, and which are removed. */
    items: GraphPatchOp[];
    removed: RemovedItems;
    /** A recheck of the current items is under way: their preview ID is not known yet. */
    checking?: boolean;
    /** Tells a new plan from an adjusted one. */
    createdAt: number;
    /** An item was taken out or rewritten since the planner wrote its summary. */
    adjusted?: boolean;
  };
  busy?: 'planning' | 'applying';
}

// Requests outlive the mounted composer. Only the composer needs to render on each keystroke.
export function createPlanDrafts() {
  const drafts = new Map<string, PlanDraft>();
  const empty: PlanDraft = { instruction: '' };
  const get = (id: string) => drafts.get(id) ?? empty;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get,
    update(id: string, changes: Partial<PlanDraft>) {
      drafts.set(id, { ...get(id), ...changes });
      notify();
    },
    /** Drops the preview and gives back the words it started from, unless new ones were typed. */
    dismiss(id: string) {
      const { preview, instruction } = get(id);
      if (preview) this.update(id, { preview: undefined, instruction: instruction.trim() ? instruction : preview.earlier?.[0] ?? preview.instruction });
    },
    delete(id: string) {
      if (drafts.delete(id)) notify();
    },
    /** A plan that a reload would lose: one being generated, or a preview not applied yet. */
    unsaved: () => [...drafts.values()].some(d => d.preview || d.busy),
    prune(goals: Goal[]) {
      const ids = new Set(goals.map(g => g.id));
      for (const id of drafts.keys()) if (!ids.has(id)) this.delete(id);
    },
  };
}

interface CommandBarProps extends Pick<RunActionsProps, 'disabled' | 'goal' | 'harnesses' | 'readyPointIds'> {
  defaultHarness?: HarnessKind;
  /** Points of Tasks that are not archived. */
  activePoints: Point[];
  drafts: ReturnType<typeof createPlanDrafts>;
  onOpenPoint: (pointId: string) => void;
  onOpenHarnesses: () => void;
  pointsById: Map<string, Point>;
  edges: Edge[];
  reviewOpen: boolean;
  onToggleReview: () => void;
  onPlan: (instruction: string, harness: HarnessKind) => Promise<void>;
  /** Stops the planner; no new preview is left. */
  onCancelPlan: () => void;
  onApplyPreview: (plan: PlanResult) => Promise<void>;
  onOpenInbox?: () => void;
}

/** A Goal's limit only holds while it auto-advances; with that off, run-ready starts every ready Point. */
export const runLimit = (goal: Goal): number | null => goal.autoAdvance ? goal.maxConcurrency : null;

/** Hover text of a button that also reruns stale Points. Auto-advance never queues those, so it promises no refill. */
export function runWithStaleTitle(limit: number | null, running: number, count: number): string {
  if (limit === null) return tr('运行全部 {0} 个就绪的待执行点和过期点，可能消耗额度', count);
  return running >= limit
    ? tr('已有 {0} 个在运行，达到上限 {1}，可在目标设置中调整上限', running, limit)
    : tr('运行所有就绪的待执行点和就绪的过期点，最多同时运行 {0} 个，可能消耗额度', limit);
}

/** Says why a run-ready button is disabled; a hover alone would not reach touch screens. */
export function RunLimitFull({ limit, running }: { limit: number; running: number }) {
  return <span className="tf-tabular" style={{ color: 'var(--color-faint)' }}>{tr('· 已满 {0}/{1}', running, limit)}</span>;
}

/** Everything that starts work on the whole Goal, next to the view switch. */
export function RunActions({
  disabled, goal, onToggleAutoAdvance, harnesses, readyPointIds, staleCount, readyWithStaleCount, runningCount, paused, refillable,
  runningReady, onRunReady, children,
}: RunActionsProps) {
  const [savingAutoAdvance, setSavingAutoAdvance] = useState(false);
  const noHarness = !harnesses?.some(h => h.available);
  const readyCount = readyPointIds.length;
  const limit = runLimit(goal);
  const full = limit !== null && runningCount >= limit;

  const handleToggleAutoAdvance = async () => {
    setSavingAutoAdvance(true);
    try {
      await onToggleAutoAdvance(!goal.autoAdvance);
    } catch {
      // App reports the error; keep displaying the server's last confirmed setting.
    } finally {
      setSavingAutoAdvance(false);
    }
  };

  return (
    <div className="tf-graph-actions">
      <button
        type="button"
        className="tf-btn tf-btn-ghost tf-switch"
        disabled={disabled || savingAutoAdvance || goal.archived || (!goal.autoAdvance && noHarness)}
        aria-pressed={goal.autoAdvance}
        onClick={() => void handleToggleAutoAdvance()}
        title={tr('开启或重启服务均可触发计费。失败暂停推进，临时失败或中断最多自动续跑两次。待拍板仅阻断下游，归档任务不自动运行。')}
      >
        <span>{tr('自动推进')}</span>
        <span className="tf-switch-track" aria-hidden="true" />
      </button>
      <button
        type="button"
        className="tf-btn"
        disabled={disabled || runningReady || noHarness || readyCount === 0 || full}
        data-idle={readyCount === 0 && !runningReady}
        onClick={() => void onRunReady(false)}
        title={
          readyCount === 0
            ? tr('没有就绪的探索点，请先完成上游')
            : full
              // Over the limit, one finishing frees no slot yet.
              ? paused || !refillable || runningCount > limit
                ? tr('已有 {0} 个在运行，达到上限 {1}，可在目标设置中调整上限', runningCount, limit)
                : tr('已有 {0} 个在运行，达到上限 {1}。跑完一个会自动补上，可在目标设置中调整上限', runningCount, limit)
              : limit === null
                ? tr('启动全部 {0} 个就绪点，可能消耗额度', readyCount)
                : paused
                  ? tr('最多同时运行 {0} 个。自动推进已暂停，处理完失败点才会继续补上。可能消耗额度', limit)
                  : refillable
                    ? tr('最多同时运行 {0} 个，其余排队，跑完一个自动补上。可能消耗额度', limit)
                    : tr('最多同时运行 {0} 个。可能消耗额度', limit)
        }
      >
        {runningReady ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />}
        <span>
          {tr('运行就绪点')}
          {readyCount > 0 ? ` (${readyCount})` : ''}
        </span>
        {full && readyCount > 0 && <RunLimitFull limit={limit} running={runningCount} />}
      </button>
      {staleCount > 0 && (
        <button
          type="button"
          className="tf-btn"
          disabled={disabled || runningReady || full}
          onClick={() => void onRunReady(true)}
          title={runWithStaleTitle(limit, runningCount, readyWithStaleCount)}
        >
          <RotateCcw size={16} />
          <span className="tf-tabular">{tr('运行就绪点（含过期点 {0}）', staleCount)}</span>
          {full && <RunLimitFull limit={limit} running={runningCount} />}
        </button>
      )}
      {children}
    </div>
  );
}

export function CommandBar({
  disabled,
  goal,
  harnesses,
  defaultHarness,
  readyPointIds,
  activePoints: points,
  onOpenPoint,
  onOpenHarnesses,
  pointsById,
  edges,
  reviewOpen,
  onToggleReview,
  onPlan,
  onCancelPlan,
  onApplyPreview,
  onOpenInbox,
  drafts,
}: CommandBarProps) {
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(goal.id));
  const { instruction, harness: chosenHarness, preview, busy } = draft;
  const previewPlan = preview?.plan;
  const planning = busy === 'planning';
  const applyingPreview = busy === 'applying';
  const available = harnesses?.filter(h => h.available);
  const planners = harnesses?.filter(h => h.plannerAvailable ?? h.available);
  const harness = planners?.find(h => h.kind === (chosenHarness ?? defaultHarness))?.kind;
  const readyCount = readyPointIds.length;
  const offline = available && readyPointIds.find(id =>
    !available.some(h => h.kind === pointsById.get(id)?.harness),
  );

  const counts = planCounts(previewPlan?.ops ?? []);
  const gates = points.filter((p) => isActiveHumanGate(p, pointsById, edges));
  // Mirrors maybeAutoAdvance on the server: only failures pause new automatic starts Goal-wide.
  const failures = points.filter((p) => p.status === 'failed').length;
  const pausedBy = goal.autoAdvance && failures
    ? tr('{0} 个点执行失败', failures)
    : '';

  const gettingStarted = !goal.autoAdvance && !points.some(p => p.lastRunId || p.activeRunId);
  const noHarness = !available?.length;
  const noPlanner = !planners?.length;
  const canSubmit = !disabled && !busy && !!harness && instruction.trim().length > 0;

  const handlePlan = async () => {
    if (!canSubmit || !harness) return;
    await onPlan(instruction, harness);
  };

  return (
    <div className="tf-commandbar-wrap">
      {!disabled && !previewPlan && (
        <div className="tf-next-step">
          {gettingStarted && gates.length > 0 && (
            <>
              <button type="button" className="tf-btn tf-btn-sm tf-btn-primary" onClick={() => onOpenPoint(gates[0].id)}>
                {tr('先做选择')} <ArrowRight size={13} />
              </button>
              <span>{tr('每张卡片是一步，箭头指向下一步。点「确认决定」只保存选择，不调用 AI。')}</span>
            </>
          )}
          {!available ? (
            <span>{tr('检测中')}</span>
          ) : noHarness ? (
            <>
              <span>
                {noPlanner
                  ? tr('暂无就绪的执行器。可以先用「新建点」手写探索点。')
                  : tr('暂无就绪的执行器，但仍可使用下方 AI 规划或手动「新建点」。')}
              </span>
              <button type="button" className="tf-btn tf-btn-sm" onClick={onOpenHarnesses}>{tr('查看安装提示')}</button>
            </>
          ) : !points.length ? (
            <span>{tr('点「新建点」手写第一步，或在下方输入「帮我把这个目标拆成三步」，点「生成改动预览」。AI 预览可能消耗额度。')}</span>
          ) : offline ? (
            <button type="button" className="tf-btn tf-btn-sm" onClick={() => onOpenPoint(offline)}>
              {tr('有探索点的执行器离线，点此切换')}
            </button>
          ) : instruction.trim() ? (
            <span>{tr('AI 会先给出计划，点「应用改动」才会保存。按 Enter 生成预览（可能消耗额度），Shift+Enter 换行。')}</span>
          ) : gettingStarted && !gates.length && readyCount > 0 ? (
            <span>{tr('点开卡片可单独运行，或点「运行就绪点」批量开始。完成后点开卡片看结果。运行可能消耗额度。')}</span>
          ) : null}
        </div>
      )}

      {pausedBy && (
        <div role="status" className="tf-notice" data-tone="warning">
          <AlertTriangle size={14} style={{ flexShrink: 0 }} />
          <span>{tr('自动推进已暂停：')}{pausedBy}{tr('。处理完才会继续。')}</span>
          {onOpenInbox && (
            <button type="button" className="tf-btn tf-btn-sm" onClick={onOpenInbox}>
              {tr('去处理')}
            </button>
          )}
        </div>
      )}

      {/* The plan itself is drawn on the graph and itemised in the side panel. This bar stays put. */}
      {previewPlan && (
        <div role="region" aria-label={tr('计划预览 · 尚未应用')} className="tf-plan-bar">
          <span style={{ fontWeight: 600 }}>{tr('计划预览 · 尚未应用')}</span>
          {previewPlan.summary && <span className="tf-plan-bar-summary" title={previewPlan.summary}>{previewPlan.summary}</span>}
          {preview?.adjusted && previewPlan.summary && (
            <span className="tf-plan-bar-note">{tr('这句说明写于你调整之前，以明细为准。')}</span>
          )}
          {previewPlan.ops.length === 0 ? (
            <span className="tf-plan-bar-note">{preview?.items.length
              ? tr('所有条目都已去掉。打开改动明细可以恢复，或者取消这份计划。')
              : tr('计划没有变化。试试说得更具体，例如「写完初稿后，增加一步检查错别字」。')}</span>
          ) : (
            <span className="tf-plan-counts tf-mono tf-tabular">
              {(['added', 'changed', 'removed'] as const).map(kind => counts[kind] > 0 &&
                <span key={kind} data-kind={kind}>{{ added: '+', changed: '~', removed: '−' }[kind]}{counts[kind]}</span>)}
            </span>
          )}
          {previewPlan.problem && (
            <span role="alert" className="tf-plan-bar-note" style={{ color: 'var(--color-stale)' }}>
              {tr('这份计划不能应用：{0}', previewPlan.problem)}
            </span>
          )}
          {preview?.checking && (
            <span role="status" className="tf-plan-bar-note"><Loader2 size={14} className="animate-spin" />{tr('正在重新核对改动…')}</span>
          )}
          {previewPlan.staledPointIds.length > 0 && (
            <span className="tf-plan-bar-note" style={{ color: 'var(--color-stale)' }}>
              <AlertTriangle size={14} />
              {tr('应用后有 {0} 个已完成的步骤会过期或需要重新拍板。', previewPlan.staledPointIds.length)}
            </span>
          )}
          {!!previewPlan.deletedPointIds?.length && (
            <span className="tf-plan-bar-note" style={{ color: 'var(--color-danger)' }}>
              <AlertTriangle size={14} />
              {previewPlan.deletedRunCount
                ? tr('会删除 {0} 个点和 {1} 条运行记录，不能恢复。', previewPlan.deletedPointIds.length, previewPlan.deletedRunCount)
                : tr('会删除 {0} 个点，不能恢复。', previewPlan.deletedPointIds.length)}
            </span>
          )}
          {previewPlan.ops.some(op => op.op === 'delete_task') && (
            <span className="tf-plan-bar-note" style={{ color: 'var(--color-danger)' }}>
              <AlertTriangle size={14} />
              {tr('会删除 {0} 个任务，不能恢复。', previewPlan.ops.filter(op => op.op === 'delete_task').length)}
            </span>
          )}
          {previewPlan.ops.some(op => op.op === 'archive_task') && (
            <span className="tf-plan-bar-note">
              {tr('会归档 {0} 个任务，之后可以恢复。', previewPlan.ops.filter(op => op.op === 'archive_task').length)}
            </span>
          )}
          {goal.autoAdvance && previewPlan.ops.some(op => op.op === 'create_point') && (
            <span className="tf-plan-bar-note" style={{ color: 'var(--color-stale)' }}>
              <AlertTriangle size={14} />
              {tr('自动推进已开启：新点就绪后可能自动启动，可能消耗额度。')}
            </span>
          )}
          {previewPlan.usage && <PlanUsage usage={previewPlan.usage} />}
          <span className="tf-plan-bar-actions">
            {!!preview?.items.length && (
              <button type="button" className="tf-btn" aria-pressed={reviewOpen} onClick={onToggleReview}>
                {reviewOpen ? tr('收起明细') : tr('改动明细')}
              </button>
            )}
            <button type="button" className="tf-btn" onClick={() => drafts.dismiss(goal.id)} disabled={applyingPreview}>
              <X size={14} />
              <span>{tr('取消')}</span>
            </button>
            <button
              type="button"
              className="tf-btn tf-btn-primary"
              disabled={!!busy || !!preview?.checking || previewPlan.ops.length === 0}
              onClick={() => void onApplyPreview(previewPlan)}
            >
              {applyingPreview ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
              <span>{previewPlan.problem ? tr('重新检查') : tr('应用改动')}</span>
            </button>
          </span>
        </div>
      )}
      <form
        className="tf-command-form"
        onSubmit={(e) => {
          e.preventDefault();
          void handlePlan();
        }}
      >
        <textarea
          className="tf-command-input"
          rows={1}
          disabled={disabled || planning}
          value={instruction}
          onChange={(e) => drafts.update(goal.id, { instruction: e.target.value })}
          onKeyDown={(e) => {
            // Enter also confirms a word in a Chinese or Japanese input method.
            // Safari ends the composition first, and then only keyCode 229 tells.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              void handlePlan();
            }
          }}
          placeholder={previewPlan ? tr('接着说，比如：不要第二步') : tr('想做什么？比如写份周报')}
          aria-label={tr('告诉 AI 你想完成什么，或想怎样调整计划')}
        />
        <label className="tf-command-harness">
          {harness ? <HarnessIcon kind={harness} /> : <Box size={16} aria-hidden="true" />}
          <select
            value={harness ?? ''}
            title={harness ? tr('规划执行器') : tr('执行器不可用，请重新选择')}
            onChange={(e) => drafts.update(goal.id, { harness: e.target.value as HarnessKind })}
            disabled={disabled || planning || noPlanner}
            aria-label={tr('规划执行器')}
          >
            {!harness && <option value="" disabled>{noPlanner ? tr('无可用执行器') : tr('请选择')}</option>}
            {HARNESSES.map((kind) => (
              <option key={kind} value={kind} disabled={Boolean(planners && !planners.some(h => h.kind === kind))}>
                {getHarnessShortName(kind)}
              </option>
            ))}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </label>
        {planning ? (
          // Its own key: reused as the submit button, the node would submit the form with the same click.
          <button key="stop" type="button" className="tf-btn" onClick={onCancelPlan} title={tr('停止规划，不留预览，不再消耗额度。')}>
            <Loader2 size={16} className="animate-spin" />
            <span>{tr('取消生成')}</span>
          </button>
        ) : (
          <button
            type="submit"
            className="tf-btn tf-btn-primary"
            disabled={!canSubmit}
            title={previewPlan
              ? tr('让 AI 按这句话修改当前计划，没被否定的部分保留。会再消耗一次额度，确认前不会改动图。')
              : tr('让 AI 拆成探索点或调整计划。预览会消耗额度，确认前不会改动计划。')}
          >
            <ArrowUp size={16} />
            <span>{previewPlan ? tr('修改计划') : tr('生成改动预览')}</span>
          </button>
        )}
      </form>
    </div>
  );
}

/** Only what the planner reported: a missing count is left out, never shown as 0. */
function PlanUsage({ usage }: { usage: RunUsage }) {
  const { durationMs, inputTokens, outputTokens, costUsd } = usage;
  const parts = [
    durationMs !== undefined && tr('用时 {0}', formatDuration(durationMs)),
    inputTokens !== undefined && tr('输入 {0}', inputTokens.toLocaleString()),
    outputTokens !== undefined && tr('输出 {0}', outputTokens.toLocaleString()),
  ].filter(Boolean);
  if (!parts.length && costUsd === undefined) return null;
  return (
    <span className="tf-plan-bar-note tf-tabular" aria-label={tr('这次规划的耗时和用量')}>
      {parts.map(part => <span key={part as string}>{part}</span>)}
      {costUsd !== undefined && <span title={tr(COST_NOTE)}>{formatCost(costUsd)}</span>}
    </span>
  );
}
