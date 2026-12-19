import { ArrowRight, X } from 'lucide-react';
import type { Edge, GraphPatchOp, HarnessKind, PlanResult, Point, Run, Task } from '../../../shared/types.ts';
import { tr } from '../lib/i18n.ts';
import { getHarnessShortName } from '../lib/layout.ts';
import { HarnessIcon } from './HarnessIcon.tsx';

/** The card a change is about, so the graph can bring it into view. */
export function planTarget(op: GraphPatchOp, index: number): string | null {
  switch (op.op) {
    case 'create_task': case 'update_task': case 'archive_task': return null;
    case 'create_point': return op.tempId ?? `preview point ${index}`;
    case 'update_point': case 'delete_point': case 'move_point': return op.pointId;
    default: return op.toPointId;
  }
}

const SIGN = {
  create_task: '+', create_point: '+', add_edge: '+', update_point: '~', move_point: '~', update_task: '~',
  remove_edge: '−', delete_point: '−', archive_task: '−',
} as const;

export function planCounts(ops: GraphPatchOp[]) {
  const count = (sign: string) => ops.filter(op => SIGN[op.op] === sign).length;
  return { added: count('+'), changed: count('~'), removed: count('−') };
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="tf-plan-field"><span>{label}</span><div>{children}</div></div>;
}

function Change({ label, before, after }: { label: string; before: string; after: string }) {
  return (
    <Field label={label}>
      <del>{before || tr('（空）')}</del>
      <ins>{after}</ins>
    </Field>
  );
}

export function PlanReview({
  plan, before, after, tasksBefore, tasks, edges, runsByPoint, defaultHarness, focus, onFocus, onClose,
}: {
  plan: PlanResult;
  /** Points as they are now, and as the plan would leave them (planned ones included). */
  before: Map<string, Point>;
  after: Map<string, Point>;
  /** Tasks as they are now, and as the plan would leave them. */
  tasksBefore: Task[];
  tasks: Task[];
  /** Edges and Runs as they are now, to say what a deletion takes with it. */
  edges: Edge[];
  runsByPoint: Record<string, Run[]>;
  defaultHarness: HarnessKind;
  focus: string | null;
  onFocus: (pointId: string | null) => void;
  onClose: () => void;
}) {
  const title = (id: string) => after.get(id)?.title ?? id;
  const taskWas = (id: string) => tasksBefore.find(t => t.id === id);
  const taskTitle = (id: string) => tasks.find(t => t.id === id)?.title ?? id;
  const running = (p?: Point) => !!p && (!!p.activeRunId || p.status === 'running');
  // Points the plan leaves alone but still affects. The server works these out; the graph marks them too.
  const effects = [
    ...plan.staledPointIds.map(id => ({ id, kind: 'stale', label: before.get(id)?.pendingQuestion ? tr('要重新拍板') : tr('将过期') })),
    ...(plan.inputLostPointIds ?? []).map(id => ({ id, kind: 'input-lost', label: tr('少一个输入') })),
  ];
  const harness = (kind: HarnessKind) => <><HarnessIcon kind={kind} />{getHarnessShortName(kind)}</>;

  const row = (op: GraphPatchOp): { name: React.ReactNode; detail: React.ReactNode; refused?: string } => {
    switch (op.op) {
      case 'create_task':
        return { name: op.title, detail: op.description && <Field label={tr('说明')}>{op.description}</Field> };
      case 'create_point':
        return {
          name: op.title,
          detail: <>
            <Field label={tr('任务')}>{tasks.find(t => t.id === op.taskId)?.title ?? op.taskId}</Field>
            <Field label={tr('执行器')}>
              {harness(op.harness ?? defaultHarness)}{!op.harness && <> {tr('（默认）')}</>}{op.model && <> / {op.model}</>}{op.effort && <> / {op.effort}</>}
            </Field>
            {op.dependsOn?.length ? <Field label={tr('前置')}>{op.dependsOn.map(title).join('、')}</Field> : null}
            <Field label={tr('意图与要求')}><p>{op.prompt}</p></Field>
          </>,
        };
      case 'update_point': {
        const was = before.get(op.pointId);
        const locked = was?.lockedByHuman;
        return {
          name: was?.title ?? op.pointId,
          detail: <>
            {locked && (op.title || op.prompt) && <p className="tf-plan-note">{tr('这个点已锁定，标题和要求不会被改。')}</p>}
            {!locked && op.title && op.title !== was?.title && <Change label={tr('标题')} before={was?.title ?? ''} after={op.title} />}
            {!locked && op.prompt && op.prompt !== was?.prompt && <Change label={tr('意图与要求')} before={was?.prompt ?? ''} after={op.prompt} />}
            {op.harness && op.harness !== was?.harness && <Change label={tr('执行器')} before={was ? getHarnessShortName(was.harness) : ''} after={getHarnessShortName(op.harness)} />}
            {op.model && op.model !== was?.model && <Change label={tr('模型')} before={was?.model ?? ''} after={op.model} />}
            {op.effort !== undefined && op.effort !== was?.effort && <Change label={tr('思考强度')} before={was?.effort ?? ''} after={op.effort ?? tr('默认值')} />}
          </>,
        };
      }
      case 'delete_point': {
        const was = before.get(op.pointId);
        return {
          name: was?.title ?? op.pointId,
          detail: <p className="tf-plan-note">{tr('连同 {0} 条连线和 {1} 条运行记录一起删除，不能恢复。',
            edges.filter(e => e.fromPointId === op.pointId || e.toPointId === op.pointId).length,
            runsByPoint[op.pointId]?.length ?? 0)}</p>,
          refused: was?.lockedByHuman ? tr('这个点已锁定，计划不能删它。应用会被拒绝。')
            : running(was) ? tr('这个点正在运行，应用会被拒绝。先停止它。') : undefined,
        };
      }
      case 'move_point': {
        const was = before.get(op.pointId);
        return {
          name: was?.title ?? op.pointId,
          detail: <Change label={tr('任务')} before={was ? taskWas(was.taskId)?.title ?? was.taskId : ''} after={taskTitle(op.taskId)} />,
          refused: running(was) ? tr('这个点正在运行，应用会被拒绝。先停止它。') : undefined,
        };
      }
      case 'update_task': {
        const was = taskWas(op.taskId);
        const description = op.description?.trim();
        return {
          name: was?.title ?? taskTitle(op.taskId),
          detail: <>
            {op.title?.trim() && op.title.trim() !== was?.title && <Change label={tr('标题')} before={was?.title ?? ''} after={op.title.trim()} />}
            {description !== undefined && description !== was?.description && <>
              <Change label={tr('说明')} before={was?.description ?? ''} after={description || tr('（空）')} />
              {was && <p className="tf-plan-note">{tr('改说明会让这个任务里已完成的点过期。')}</p>}
            </>}
          </>,
        };
      }
      case 'archive_task': {
        const inside = [...after.values()].filter(p => p.taskId === op.taskId);
        return {
          name: taskTitle(op.taskId),
          detail: <p className="tf-plan-note">
            {inside.length ? tr('这 {0} 个点会随任务一起收起，之后可以恢复：{1}', inside.length, inside.map(p => p.title).join(tr('、')))
              : tr('任务会被收起，之后可以恢复。')}
          </p>,
        };
      }
      default:
        return {
          name: <>{title(op.fromPointId)}<ArrowRight size={12} />{title(op.toPointId)}</>,
          detail: <p className="tf-plan-note">{op.op === 'add_edge' ? tr('「{0}」将以「{1}」为前置。', title(op.toPointId), title(op.fromPointId)) : tr('「{0}」不再以「{1}」为前置。', title(op.toPointId), title(op.fromPointId))}</p>,
        };
    }
  };

  return (
    <aside className="tf-drawer tf-plan-review" aria-label={tr('图谱改动预览')}>
      <header className="tf-plan-review-head">
        <h2>{tr('计划的改动')}</h2>
        <button type="button" className="tf-icon-btn" aria-label={tr('收起明细')} title={tr('收起明细')} onClick={onClose}><X size={16} /></button>
      </header>
      <ol className="tf-plan-rows">
        {plan.ops.map((op, index) => {
          const target = planTarget(op, index);
          const { name, detail, refused } = row(op);
          const open = target !== null && target === focus;
          return (
            <li key={index} data-sign={SIGN[op.op]} data-open={open}>
              <button type="button" aria-expanded={open} onClick={() => onFocus(open ? null : target)}>
                <span className="tf-plan-sign" aria-hidden="true">{SIGN[op.op]}</span>
                <span className="tf-plan-kind">
                  {op.op === 'add_edge' || op.op === 'remove_edge' ? tr('连线')
                    : op.op === 'create_task' || op.op === 'update_task' || op.op === 'archive_task' ? tr('任务') : tr('点')}
                </span>
                <span className="tf-plan-name">{name}</span>
              </button>
              {refused && <p className="tf-plan-refused">{refused}</p>}
              {(open || target === null) && detail ? <div className="tf-plan-detail">{detail}</div> : null}
            </li>
          );
        })}
      </ol>
      {effects.length > 0 && (
        <section className="tf-plan-effects" aria-label={tr('应用后的影响')}>
          <h3>{tr('应用后的影响')}</h3>
          <ul>
            {effects.map(({ id, kind, label }) => (
              <li key={id} data-kind={kind}>
                <button type="button" aria-pressed={focus === id} onClick={() => onFocus(focus === id ? null : id)}>
                  <span className="tf-plan-effect-label">{label}</span>
                  <span className="tf-plan-name">{title(id)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </aside>
  );
}
