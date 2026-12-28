import { ArrowRight, RotateCcw, X } from 'lucide-react';
import { dropItem, restoreItem, type RemovedItems } from '../lib/plan-preview.ts';
import type {
  Edge, GraphPatchOp, HarnessKind, HarnessStatus, PlanResult, Point, ReasoningEffort, RunSummary, Task, TrifoldSettings,
} from '../../../shared/types.ts';
import { tr } from '../lib/i18n.ts';
import { getHarnessShortName, modelName } from '../lib/layout.ts';
import { HarnessIcon } from './HarnessIcon.tsx';
import { choose, EffortSelect, type ModelOverride } from './ModelEffort.tsx';
import { ResizeHandle } from './ResizeHandle.tsx';

/** The card a change is about, so the graph can bring it into view. */
export function planTarget(op: GraphPatchOp, index: number): string | null {
  switch (op.op) {
    case 'create_task': case 'update_task': case 'archive_task': case 'delete_task': return null;
    case 'create_point': return op.tempId ?? `preview point ${index}`;
    case 'update_point': case 'delete_point': case 'move_point': return op.pointId;
    default: return op.toPointId;
  }
}

const SIGN = {
  create_task: '+', create_point: '+', add_edge: '+', update_point: '~', move_point: '~', update_task: '~',
  remove_edge: '−', delete_point: '−', archive_task: '−', delete_task: '−',
} as const;

export function planCounts(ops: GraphPatchOp[]) {
  const count = (sign: string) => ops.filter(op => SIGN[op.op] === sign).length;
  return { added: count('+'), changed: count('~'), removed: count('−') };
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="tf-plan-field"><span>{label}</span><div>{children}</div></div>;
}

/** Text the person can rewrite. Saved when the field loses focus, so typing does not recheck the plan on each key. */
function Editable({ label, before, value, multiline, onSave }: {
  label: string; before?: string; value: string; multiline?: boolean; onSave: (value: string) => void;
}) {
  const props = {
    key: value, defaultValue: value, 'aria-label': label, className: 'tf-plan-edit',
    onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const next = e.target.value.trim();
      // A Point needs a title and a brief: an emptied field goes back to what it was.
      if (!next) e.target.value = value;
      else if (next !== value) onSave(next);
    },
  };
  return (
    <Field label={label}>
      {before !== undefined && before !== value && <del>{before || tr('（空）')}</del>}
      {multiline ? <textarea rows={3} {...props} /> : <input {...props} />}
    </Field>
  );
}

function Change({ label, before, after }: { label: string; before: string; after: string }) {
  return (
    <Field label={label}>
      {before !== after && <del>{before || tr('（空）')}</del>}
      <ins>{after}</ins>
    </Field>
  );
}

export function PlanReview({
  plan, instructions, adjusted, items, removed, checking, onAdjust, before, after, tasksBefore, tasks, edges, runsByPoint, defaultHarness, harnesses, settings, focus, onFocus, onClose,
}: {
  plan: PlanResult;
  /** What the person asked for, oldest first, to read against what the plan does. */
  instructions: string[];
  adjusted: boolean;
  /** The planner's items with the person's edits, and which are taken out. `plan.ops` are the rest. */
  items: GraphPatchOp[];
  removed: RemovedItems;
  checking: boolean;
  onAdjust: (change: (items: GraphPatchOp[], removed: RemovedItems) => { items: GraphPatchOp[]; removed: RemovedItems }) => void;
  /** Points as they are now, and as the plan would leave them (planned ones included). */
  before: Map<string, Point>;
  after: Map<string, Point>;
  /** Tasks as they are now, and as the plan would leave them. */
  tasksBefore: Task[];
  tasks: Task[];
  /** Edges and Runs as they are now, to say what a deletion takes with it. */
  edges: Edge[];
  runsByPoint: Record<string, RunSummary[]>;
  defaultHarness: HarnessKind;
  harnesses: HarnessStatus[];
  settings: TrifoldSettings | undefined;
  focus: string | null;
  onFocus: (pointId: string | null) => void;
  onClose: () => void;
}) {
  const title = (id: string) => after.get(id)?.title ?? items.flatMap(op =>
    (op.op === 'create_point' || op.op === 'create_task') && op.tempId === id ? [op.title] : [])[0] ?? id;
  const edit = (index: number, change: { title?: string; prompt?: string; effort?: ReasoningEffort; effortReason?: undefined }) =>
    onAdjust((items, removed) => ({ items: items.map((op, i) => i === index ? { ...op, ...change } as GraphPatchOp : op), removed }));
  const taskWas = (id: string) => tasksBefore.find(t => t.id === id);
  const taskTitle = (id: string) => tasks.find(t => t.id === id)?.title ?? id;
  const running = (p?: Point) => !!p && (!!p.activeRunId || p.status === 'running');
  // Points the plan leaves alone but still affects. The server works these out; the graph marks them too.
  const effects = [
    ...plan.staledPointIds.map(id => ({ id, kind: 'stale', label: before.get(id)?.pendingQuestion ? tr('要重新拍板') : tr('将过期') })),
    ...(plan.inputLostPointIds ?? []).map(id => ({ id, kind: 'input-lost', label: tr('少一个输入') })),
  ];
  const infoOf = (kind: HarnessKind) => harnesses.find(h => h.kind === kind);
  /** What a Point will use, by name: its own values, else those in the settings. */
  const uses = (kind: HarnessKind, value: ModelOverride) => {
    const info = infoOf(kind);
    const { model, effort, efforts } = choose({ harness: kind, info, settings, value });
    const loaded = info && settings;
    return {
      model: model ? modelName(info, model) : loaded ? tr('未读取到模型') : '—',
      effort: effort ?? (efforts ? tr('不可调') : loaded ? tr('未知') : '—'),
    };
  };

  /** Who will run a new Point and how hard it thinks. A level set here is the person's, so the planner's reason goes. */
  const run = (op: Extract<GraphPatchOp, { op: 'create_point' }>, index: number) => {
    const kind = op.harness ?? defaultHarness;
    const value = { model: op.model ?? null, effort: op.effort ?? null };
    return (
      <div className="tf-plan-run">
        <HarnessIcon kind={kind} />
        <span className="tf-plan-run-name">{getHarnessShortName(kind)} <span className="tf-mono">{uses(kind, value).model}</span></span>
        <EffortSelect harness={kind} info={infoOf(kind)} settings={settings} value={value}
          label={tr('「{0}」的思考强度', op.title)}
          onChange={({ effort }) => edit(index, { effort, effortReason: undefined })} />
        {op.effort && op.effortReason && <p className="tf-plan-note">{op.effortReason}</p>}
      </div>
    );
  };

  const row = (op: GraphPatchOp, index: number): { name: React.ReactNode; detail: React.ReactNode; refused?: string } => {
    switch (op.op) {
      case 'create_task':
        return { name: op.title, detail: op.description && <Field label={tr('说明')}>{op.description}</Field> };
      case 'create_point':
        return {
          name: op.title,
          detail: <>
            <Field label={tr('任务')}>{tasks.find(t => t.id === op.taskId)?.title ?? op.taskId}</Field>
            {op.dependsOn?.length ? <Field label={tr('前置')}>{op.dependsOn.map(title).join('、')}</Field> : null}
            <Editable label={tr('标题')} value={op.title} onSave={title => edit(index, { title })} />
            <Editable label={tr('意图与要求')} value={op.prompt} multiline onSave={prompt => edit(index, { prompt })} />
          </>,
        };
      case 'update_point': {
        const was = before.get(op.pointId);
        const locked = was?.lockedByHuman;
        // Changing the harness drops the model and effort set for the old one.
        const kept = was && (!op.harness || op.harness === was.harness) ? was : { model: null, effort: null };
        const [old, now] = [was && uses(was.harness, was), uses(op.harness ?? was?.harness ?? defaultHarness,
          { model: op.model ?? kept.model, effort: op.effort === undefined ? kept.effort : op.effort })];
        const switched = !!op.harness && op.harness !== was?.harness;
        const touched = (field: 'model' | 'effort') => (op[field] !== undefined && op[field] !== was?.[field]) ||
          ((switched || !!op.model) && old?.[field] !== now[field]);
        return {
          name: was?.title ?? op.pointId,
          detail: <>
            {locked && (op.title || op.prompt) && <p className="tf-plan-note">{tr('这个点已锁定，标题和要求不会被改。')}</p>}
            {!locked && was && <>
              {/* Writing back what the Point already says drops that change from the plan. */}
              <Editable label={tr('标题')} before={was.title} value={op.title ?? was.title}
                onSave={title => edit(index, { title: title === was.title ? undefined : title })} />
              <Editable label={tr('意图与要求')} before={was.prompt} value={op.prompt ?? was.prompt} multiline
                onSave={prompt => edit(index, { prompt: prompt === was.prompt ? undefined : prompt })} />
            </>}
            {op.harness && op.harness !== was?.harness && <Change label={tr('执行器')} before={was ? getHarnessShortName(was.harness) : ''} after={getHarnessShortName(op.harness)} />}
            {touched('model') && <Change label={tr('模型')} before={old?.model ?? ''} after={now.model} />}
            {touched('effort') && <Change label={tr('思考强度')} before={old?.effort ?? ''} after={now.effort} />}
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
        // Deleted Points stay in the drawing, but they do not come back with the Task.
        const deleted = new Set(plan.ops.flatMap(o => o.op === 'delete_point' ? [o.pointId] : []));
        const all = [...after.values()].filter(p => p.taskId === op.taskId);
        const inside = all.filter(p => !deleted.has(p.id));
        return {
          name: taskTitle(op.taskId),
          detail: <>
            <p className="tf-plan-note">
              {inside.length ? tr('这 {0} 个点会随任务一起收起，之后可以恢复：{1}', inside.length, inside.map(p => p.title).join(tr('、')))
                : tr('任务会被收起，之后可以恢复。')}
            </p>
            {all.length > inside.length && <p className="tf-plan-note">{tr('这个任务里另有 {0} 个点会被这份计划删除，不能恢复。', all.length - inside.length)}</p>}
          </>,
        };
      }
      case 'delete_task': {
        // As the server takes it: every Point in the Task at that moment, with its edges and Run records.
        const inside = [...after.values()].filter(p => p.taskId === op.taskId);
        const ids = new Set(inside.map(p => p.id));
        const blocked = inside.find(p => p.lockedByHuman) ?? inside.find(running);
        return {
          name: taskWas(op.taskId)?.title ?? taskTitle(op.taskId),
          detail: <>
            <p className="tf-plan-note">{inside.length
              ? tr('任务和里面的 {0} 个点一起删除，不能恢复：{1}', inside.length, inside.map(p => p.title).join(tr('、')))
              : tr('任务会被删除，不能恢复。里面没有点。')}</p>
            {inside.length > 0 && <p className="tf-plan-note">{tr('连同 {0} 条连线和 {1} 条运行记录一起删除，不能恢复。',
              edges.filter(e => ids.has(e.fromPointId) || ids.has(e.toPointId)).length,
              inside.reduce((n, p) => n + (runsByPoint[p.id]?.length ?? 0), 0))}</p>}
          </>,
          refused: blocked && (blocked.lockedByHuman ? tr('「{0}」已锁定，计划不能删它。应用会被拒绝。', blocked.title)
            : tr('「{0}」正在运行，应用会被拒绝。先停止它。', blocked.title)),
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
      <section className="tf-plan-asked" aria-label={tr('要求和说明')}>
        <Field label={tr('你的要求')}>{instructions.map((text, i) => <p key={i}>{text}</p>)}</Field>
        {plan.summary && <Field label={tr('AI 的说明')}><p>{plan.summary}</p></Field>}
        {adjusted && plan.summary && <p className="tf-plan-note">{tr('这句说明写于你调整之前，以明细为准。')}</p>}
      </section>
      <ol className="tf-plan-rows">
        {items.map((op, index) => {
          const out = index in removed;
          const cause = removed[index];
          const target = out ? null : planTarget(op, index);
          const { name, detail, refused } = row(op, index);
          const open = target !== null && target === focus;
          const kind = op.op === 'add_edge' || op.op === 'remove_edge' ? tr('连线') : op.op === 'create_task' || op.op === 'update_task' || op.op === 'archive_task' || op.op === 'delete_task' ? tr('任务') : tr('点');
          return (
            <li key={index} data-sign={SIGN[op.op]} data-open={open} data-removed={out}>
              <div className="tf-plan-row">
                <button type="button" aria-expanded={out ? undefined : open} disabled={out} onClick={() => onFocus(open ? null : target)}>
                  <span className="tf-plan-sign" aria-hidden="true">{SIGN[op.op]}</span>
                  <span className="tf-plan-kind">{kind}</span>
                  <span className="tf-plan-name">{name}</span>
                </button>
                <button
                  type="button" className="tf-btn tf-btn-sm tf-btn-ghost"
                  onClick={() => onAdjust((items, removed) => ({
                    items, removed: index in removed ? restoreItem(items, removed, index) : dropItem(items, removed, index),
                  }))}
                  aria-label={out ? tr('恢复这一项') : tr('去掉这一项')}
                >
                  {out ? <><RotateCcw size={13} />{tr('恢复')}</> : <><X size={13} />{tr('去掉')}</>}
                </button>
              </div>
              {out ? (
                <p className="tf-plan-note tf-plan-out">
                  {cause === null ? tr('已去掉，应用时不包括这一项。')
                    : tr('它用到了已去掉的「{0}」，所以一起去掉。', String(row(items[cause], cause).name))}
                </p>
              ) : <>
                {refused && <p className="tf-plan-refused">{refused}</p>}
                {op.op === 'create_point' && run(op, index)}
                {(open || target === null) && detail ? <div className="tf-plan-detail">{detail}</div> : null}
              </>}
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
      <ResizeHandle name="plan" edge="left" min={320} max={900} label={tr('调整改动明细宽度')} />
    </aside>
  );
}
