import { tr } from '../lib/i18n.ts';
import { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Circle,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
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

interface CommandBarProps {
  disabled: boolean;
  goal: Goal;
  onToggleAutoAdvance: (autoAdvance: boolean) => Promise<void>;
  harnesses?: HarnessStatus[];
  defaultHarness?: HarnessKind;
  readyPointIds: string[];
  onOpenPoint: (pointId: string) => void;
  onOpenHarnesses: () => void;
  staleCount: number;
  activePoints: Point[];
  pointsById: Map<string, Point>;
  edges: Edge[];
  previewPlan: PlanResult | null;
  planning: boolean;
  applyingPreview: boolean;
  runningReady: boolean;
  onPlan: (instruction: string, harness: HarnessKind) => Promise<void>;
  /** Resolves to false when nothing was applied. */
  onApplyPreview: (plan: PlanResult) => Promise<boolean>;
  onDismissPreview: () => void;
  onOpenInbox?: () => void;
  onOpenCreatePoint: () => void;
  onRunReady: (includeStale: boolean) => Promise<void>;
}

export function CommandBar({
  disabled,
  goal,
  onToggleAutoAdvance,
  harnesses,
  defaultHarness,
  readyPointIds,
  onOpenPoint,
  onOpenHarnesses,
  staleCount,
  activePoints: points,
  pointsById,
  edges,
  previewPlan,
  planning,
  applyingPreview,
  runningReady,
  onPlan,
  onApplyPreview,
  onDismissPreview,
  onOpenInbox,
  onOpenCreatePoint,
  onRunReady,
}: CommandBarProps) {
  const [instruction, setInstruction] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const plannerAction = collapsed ? tr('展开规划栏') : tr('收起规划栏');
  const [chosenHarness, setHarness] = useState<HarnessKind>();
  const [savingAutoAdvance, setSavingAutoAdvance] = useState(false);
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

  const handlePlan = async () => {
    const text = instruction.trim();
    if (!canSubmit || !harness) return;
    await onPlan(text, harness);
  };

  return (
    <div className="tf-commandbar-wrap">
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 8,
        }}
      >
        {/* Natural Language Steering Bar */}
        <form
          id="tf-planner"
          hidden={collapsed}
          className="tf-command-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handlePlan();
          }}
        >
          <div className="tf-command-input-wrap">
            <Sparkles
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
              style={{ paddingLeft: 32 }}
              disabled={disabled || planning}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handlePlan();
                }
              }}
              placeholder={tr('想做什么？比如写份周报')}
              aria-label={tr('告诉 AI 你想完成什么，或想怎样调整计划')}
            />
          </div>

          <select
            className="tf-select tf-mono"
            style={{ width: 92, flexShrink: 0, fontSize: 'var(--text-caption)' }}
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

          <button
            type="submit"
            className="tf-btn tf-btn-primary"
            disabled={!canSubmit}
            title={tr('让 AI 拆成步骤或调整计划。预览会消耗额度，确认前不会改动计划。')}
          >
            {planning ? <Loader2 size={14} className="animate-spin" /> : null}
            <span>{tr('生成改动预览')}</span>
          </button>
        </form>

        {/* Primary Graph Actions */}
        <div className="tf-graph-actions">
          <button type="button" className="tf-btn tf-btn-ghost tf-planner-toggle"
            aria-controls="tf-planner" aria-expanded={!collapsed}
            aria-label={plannerAction} title={plannerAction}
            onClick={() => setCollapsed(value => !value)}>
            {planning && collapsed ? <Loader2 size={14} className="animate-spin" /> :
              collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            <span>{tr('规划')}</span>
          </button>
          <button
            type="button"
            className="tf-btn"
            disabled={disabled}
            onClick={onOpenCreatePoint}
          >
            <Plus size={14} />
            <span>{tr('新建点')}</span>
          </button>

          <button
            type="button"
            className="tf-btn"
            disabled={disabled || runningReady || noHarness || readyCount === 0}
            onClick={() => void onRunReady(false)}
            title={
              readyCount === 0
                ? tr('还没有可以开始的步骤，请先完成前面的卡片')
                : tr('只运行准备好的步骤，最多同时运行 3 个，可能消耗额度')
            }
          >
            {runningReady ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Play size={13} />
            )}
            <span>
              {tr('运行就绪步骤')}
              {readyCount > 0 ? ` (${readyCount})` : ''}
            </span>
          </button>

          <button
            type="button"
            className={goal.autoAdvance ? 'tf-btn tf-btn-primary' : 'tf-btn'}
            disabled={disabled || savingAutoAdvance || goal.archived || (!goal.autoAdvance && noHarness)}
            aria-pressed={goal.autoAdvance}
            onClick={() => void handleToggleAutoAdvance()}
            title={tr('开启或重启服务均可触发计费。失败暂停推进，临时失败或中断最多自动续跑两次。待拍板仅阻断下游，归档任务不自动运行。')}
          >
            <Circle size={10} fill={goal.autoAdvance ? 'currentColor' : 'none'} aria-hidden="true" />
            <span>{tr('自动推进')}</span>
          </button>

          {staleCount > 0 && (
            <button
              type="button"
              className="tf-btn tf-btn-stale"
              disabled={disabled || runningReady}
              onClick={() => void onRunReady(true)}
              title={tr('包含已过期节点，重算受影响的下游')}
            >
              <RefreshCw size={13} />
              <span className="tf-tabular">{tr('重算过期点 ({0})', staleCount)}</span>
            </button>
          )}
        </div>
      </div>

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
                  ? tr('暂无就绪的 AI 工具。可以先用「新建点」手写步骤。')
                  : tr('暂无就绪的执行器运行步骤，但仍可使用上方 AI 规划或手动「新建点」。')}
              </span>
              <button type="button" className="tf-btn tf-btn-sm" onClick={onOpenHarnesses}>{tr('查看安装提示')}</button>
            </>
          ) : !points.length && !collapsed ? (
            <span>{tr('点「新建点」手写第一步，或在上方输入「帮我把这个目标拆成三步」，点「生成改动预览」。AI 预览可能消耗额度。')}</span>
          ) : offline ? (
            <button type="button" className="tf-btn tf-btn-sm" onClick={() => onOpenPoint(offline)}>
              {tr('有步骤的执行器离线，点此切换')}
            </button>
          ) : instruction.trim() && !collapsed ? (
            <span>{tr('AI 会先给出计划，点「应用改动」才会保存。生成预览可能消耗额度。')}</span>
          ) : gettingStarted && !gates.length && readyCount > 0 ? (
            <span>{tr('点开卡片可单独运行，或点「运行就绪步骤」批量开始。完成后点开卡片看结果。运行可能消耗额度。')}</span>
          ) : null}
        </div>
      )}

      {pausedBy && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginTop: 8,
            fontSize: 'var(--text-caption)',
            color: 'var(--color-stale)',
          }}
        >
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
          style={{
            marginTop: 10,
            padding: '12px 14px',
            borderRadius: 'var(--radius-card)',
            border: '1px solid var(--color-border-strong)',
            background: 'var(--color-canvas)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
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
                <span style={{ fontWeight: 600 }}>{tr('计划预览')}</span>
                <span className="tf-badge tf-mono">
                  {getHarnessShortName(previewPlan.plannerHarness)}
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

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="tf-btn tf-btn-sm tf-btn-ghost"
                onClick={onDismissPreview}
                disabled={applyingPreview}
              >
                <X size={14} />
                <span>{tr('取消')}</span>
              </button>
              <button
                type="button"
                className="tf-btn tf-btn-sm tf-btn-primary"
                disabled={applyingPreview || previewPlan.ops.length === 0}
                onClick={async () => {
                  if (await onApplyPreview(previewPlan)) setInstruction('');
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
                maxHeight: 220,
                overflowY: 'auto',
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
              {tr('前置 {0} 项', op.dependsOn.length)}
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
