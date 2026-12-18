import { HarnessIcon } from './HarnessIcon.tsx';
import { tr } from '../lib/i18n.ts';
import { useState, type RefObject } from 'react';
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
} from '../../../shared/types.ts';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { getHarnessShortName } from '../lib/layout.ts';

interface RunActionsProps {
  disabled: boolean;
  goal: Goal;
  onToggleAutoAdvance: (autoAdvance: boolean) => Promise<void>;
  harnesses?: HarnessStatus[];
  readyPointIds: string[];
  staleCount: number;
  runningReady: boolean;
  onRunReady: (includeStale: boolean) => Promise<void>;
  children?: React.ReactNode;
}

export interface PlanDraft { instruction: string; harness?: HarnessKind }

interface CommandBarProps extends Pick<RunActionsProps, 'disabled' | 'goal' | 'harnesses' | 'readyPointIds'> {
  defaultHarness?: HarnessKind;
  /** Points of Tasks that are not archived. */
  activePoints: Point[];
  drafts: RefObject<Map<string, PlanDraft>>;
  onOpenPoint: (pointId: string) => void;
  onOpenHarnesses: () => void;
  pointsById: Map<string, Point>;
  edges: Edge[];
  previewPlan: PlanResult | null;
  /** The words that produced previewPlan. */
  previewInstruction?: string;
  planning: boolean;
  applyingPreview: boolean;
  onPlan: (instruction: string, harness: HarnessKind) => Promise<void>;
  /** Resolves to whether the plan was applied. */
  onApplyPreview: (plan: PlanResult) => Promise<boolean>;
  onDismissPreview: () => void;
  onOpenInbox?: () => void;
}

/** Everything that starts work on the whole Goal, next to the view switch. */
export function RunActions({
  disabled, goal, onToggleAutoAdvance, harnesses, readyPointIds, staleCount, runningReady, onRunReady, children,
}: RunActionsProps) {
  const [savingAutoAdvance, setSavingAutoAdvance] = useState(false);
  const noHarness = !harnesses?.some(h => h.available);
  const readyCount = readyPointIds.length;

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
        disabled={disabled || runningReady || noHarness || readyCount === 0}
        data-idle={readyCount === 0 && !runningReady}
        onClick={() => void onRunReady(false)}
        title={
          readyCount === 0
            ? tr('没有就绪的探索点，请先完成上游')
            : tr('只运行就绪的探索点，最多同时运行 3 个，可能消耗额度')
        }
      >
        {runningReady ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />}
        <span>
          {tr('运行就绪点')}
          {readyCount > 0 ? ` (${readyCount})` : ''}
        </span>
      </button>
      {staleCount > 0 && (
        <button
          type="button"
          className="tf-btn"
          disabled={disabled || runningReady}
          onClick={() => void onRunReady(true)}
          title={tr('运行所有就绪的待执行点（含曾人工停止的点）和就绪的过期点，最多同时运行 3 个，可能消耗额度')}
        >
          <RotateCcw size={16} />
          <span className="tf-tabular">{tr('运行就绪点（含过期点 {0}）', staleCount)}</span>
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
  previewPlan,
  previewInstruction,
  planning,
  applyingPreview,
  onPlan,
  onApplyPreview,
  onDismissPreview,
  onOpenInbox,
  drafts,
}: CommandBarProps) {
  const [draft, setDraft] = useState<PlanDraft>(() => drafts.current.get(goal.id) ?? { instruction: '' });
  const updateDraft = (update: (prev: PlanDraft) => PlanDraft, targetGoalId = goal.id) => {
    const next = update(drafts.current.get(targetGoalId) ?? { instruction: '' });
    drafts.current.set(targetGoalId, next);
    if (targetGoalId === goal.id) setDraft(next);
  };
  const { instruction, harness: chosenHarness } = draft;
  const setInstruction = (instruction: string) => updateDraft(d => ({ ...d, instruction }));
  const setHarness = (harness: HarnessKind) => updateDraft(d => ({ ...d, harness }));
  const available = harnesses?.filter(h => h.available);
  const planners = harnesses?.filter(h => h.plannerAvailable ?? h.available);
  const harness = planners?.find(h => h.kind === (chosenHarness ?? defaultHarness))?.kind;
  const readyCount = readyPointIds.length;
  const offline = available && readyPointIds.find(id =>
    !available.some(h => h.kind === pointsById.get(id)?.harness),
  );

  const gates = points.filter((p) => isActiveHumanGate(p, pointsById, edges));
  // Mirrors maybeAutoAdvance on the server: only failures pause new automatic starts Goal-wide.
  const failures = points.filter((p) => p.status === 'failed').length;
  const pausedBy = goal.autoAdvance && failures
    ? tr('{0} 个点执行失败', failures)
    : '';

  const gettingStarted = !goal.autoAdvance && !points.some(p => p.lastRunId || p.activeRunId);
  const noHarness = !available?.length;
  const noPlanner = !planners?.length;
  const canSubmit = !disabled && !planning && !!harness && instruction.trim().length > 0;

  const handlePlan = async () => {
    const text = instruction.trim();
    if (!canSubmit || !harness) return;
    await onPlan(text, harness);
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

      {/* Plan Preview Drawer — Appears ONLY when a preview plan exists */}
      {previewPlan && (
        <div
          role="region"
          aria-label={tr('图谱改动预览')}
          className="tf-plan-preview"
        >
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontWeight: 600 }}>{tr('计划预览 · 尚未应用')}</span>
                <span className="tf-badge tf-mono">
                  <HarnessIcon kind={previewPlan.plannerHarness} />{getHarnessShortName(previewPlan.plannerHarness)}
                </span>
                <span
                  className="tf-mono tf-tabular"
                  style={{
                    fontSize: 'var(--text-caption)',
                    color: 'var(--color-muted)',
                  }}
                >
                  {tr('{0} 项操作', previewPlan.ops.length)}
                </span>
              </div>
              {previewPlan.summary && (
                <p
                  style={{
                    margin: 0,
                    color: 'var(--color-body)',
                    lineHeight: 'var(--leading-prose)',
                  }}
                >
                  {previewPlan.summary}
                </p>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
              <button
                type="button"
                className="tf-btn"
                onClick={onDismissPreview}
                disabled={applyingPreview}
              >
                <X size={14} />
                <span>{tr('取消')}</span>
              </button>
              <button
                type="button"
                className="tf-btn tf-btn-primary"
                disabled={applyingPreview || previewPlan.ops.length === 0}
                onClick={async () => {
                  // Keep the words after a failure, and whatever was typed since this preview was asked for.
                  const planned = previewInstruction;
                  const targetGoalId = goal.id;
                  if (await onApplyPreview(previewPlan)) {
                    updateDraft(d => d.instruction.trim() === planned ? { ...d, instruction: '' } : d, targetGoalId);
                  }
                }}
              >
                {applyingPreview ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Check size={13} />
                )}
                <span>{previewPlan.problem ? tr('重新检查') : tr('应用改动')}</span>
              </button>
            </div>
          </div>

          {previewPlan.ops.length === 0 ? (
            <div
              style={{
                fontSize: 'var(--text-caption)',
                color: 'var(--color-muted)',
              }}
            >
              {tr('计划没有变化。试试说得更具体，例如「写完初稿后，增加一步检查错别字」。')}
            </div>
          ) : (
            <ul
              style={{
                margin: 0,
                padding: 0,
                listStyle: 'none',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              {previewPlan.ops.map((op, idx) => (
                <li
                  key={idx}
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 'var(--radius-tight)',
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-surface)',
                    fontSize: 'var(--text-caption)',
                  }}
                >
                  <PlanOpSummary op={op} pointsById={pointsById} />
                </li>
              ))}
            </ul>
          )}

          {previewPlan.problem && (
            <div role="alert" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-stale)' }}>
              {tr('这份计划不能应用：{0}', previewPlan.problem)}
            </div>
          )}

          {previewPlan.staledPointIds.length > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 'var(--text-caption)',
                color: 'var(--color-stale)',
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>
                {tr('应用后有 {0} 个已完成的步骤会过期或需要重新拍板。', previewPlan.staledPointIds.length)}
              </span>
            </div>
          )}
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
          onChange={(e) => setInstruction(e.target.value)}
          onKeyDown={(e) => {
            // Enter also confirms a word in a Chinese or Japanese input method.
            // Safari ends the composition first, and then only keyCode 229 tells.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              void handlePlan();
            }
          }}
          placeholder={tr('想做什么？比如写份周报')}
          aria-label={tr('告诉 AI 你想完成什么，或想怎样调整计划')}
        />
        <label className="tf-command-harness">
          {harness ? <HarnessIcon kind={harness} /> : <Box size={16} aria-hidden="true" />}
          <select
            value={harness ?? ''}
            title={!harness ? tr('执行器不可用，请重新选择') : undefined}
            onChange={(e) => setHarness(e.target.value as HarnessKind)}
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
        <button
          type="submit"
          className="tf-btn tf-btn-primary"
          disabled={!canSubmit}
          title={tr('让 AI 拆成探索点或调整计划。预览会消耗额度，确认前不会改动计划。')}
        >
          {planning ? <Loader2 size={16} className="animate-spin" /> : <ArrowUp size={16} />}
          <span>{tr('生成改动预览')}</span>
        </button>
      </form>
    </div>
  );
}

function PlanOpSummary({
  op,
  pointsById,
}: {
  op: GraphPatchOp;
  pointsById: Map<string, Point>;
}) {
  switch (op.op) {
    case 'create_task':
      return (
        <>
          <span className="tf-badge tf-mono">{tr('+ 任务')}</span>
          <span style={{ fontWeight: 500, color: 'var(--color-ink)' }}>
            {op.title}
          </span>
          {op.description && (
            <span className="tf-clamp-1" style={{ color: 'var(--color-muted)' }}>
              {op.description}
            </span>
          )}
        </>
      );

    case 'create_point':
      return (
        <>
          <span className="tf-badge tf-mono">{tr('+ 探索点')}</span>
          <span style={{ fontWeight: 500, color: 'var(--color-ink)' }}>
            {op.title}
          </span>
          {op.harness && (
            <span className="tf-mono" style={{ color: 'var(--color-muted)' }}>
              [{getHarnessShortName(op.harness)}]
            </span>
          )}
          {op.dependsOn && op.dependsOn.length > 0 && (
            <span style={{ color: 'var(--color-muted)' }}>
              {tr('上游 {0} 项', op.dependsOn.length)}
            </span>
          )}
        </>
      );

    case 'update_point': {
      const target = pointsById.get(op.pointId);
      const changes: string[] = [];
      if (op.title) changes.push(tr('标题 → {0}', op.title));
      if (op.prompt) changes.push(tr('更新意图与要求'));
      if (op.harness) changes.push(tr('执行器 → {0}', getHarnessShortName(op.harness)));
      if (op.model) changes.push(tr('模型 → {0}', op.model));
      return (
        <>
          <span className="tf-badge tf-badge-stale tf-mono">{tr('~ 更新点')}</span>
          <span style={{ fontWeight: 500, color: 'var(--color-ink)' }}>
            {target?.title ?? op.pointId}
          </span>
          <span style={{ color: 'var(--color-body)' }}>{changes.join(' · ')}</span>
        </>
      );
    }

    case 'add_edge': {
      const fromTitle = pointsById.get(op.fromPointId)?.title ?? op.fromPointId;
      const toTitle = pointsById.get(op.toPointId)?.title ?? op.toPointId;
      return (
        <>
          <span className="tf-badge tf-mono">{tr('→ 关联')}</span>
          <span style={{ color: 'var(--color-ink)' }}>{fromTitle}</span>
          <ArrowRight size={12} style={{ color: 'var(--color-muted)', flexShrink: 0 }} />
          <span style={{ color: 'var(--color-ink)' }}>{toTitle}</span>
        </>
      );
    }
  }
}
