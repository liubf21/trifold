import { createHash } from 'node:crypto';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import type { StoreLike, UpdatePointRuntimeInput } from '../../../shared/interfaces.ts';
import { archivedTaskIds, EFFORT_LEVELS, HARNESSES, isArchivedConclusion, isHarness, isReasoningEffort, isValidModelId } from '../../../shared/types.ts';
import type { Edge, Goal, GraphPatchOp, Point, PointConclusion, Run, StaleCode } from '../../../shared/types.ts';

export { getReadyPoints } from '../../../shared/ready-points.ts';

export class EdgeConflictError extends Error {}

function* downstream(edges: Edge[], start: string): Generator<string> {
  const children = new Map<string, string[]>();
  for (const { fromPointId, toPointId } of edges) {
    const list = children.get(fromPointId);
    if (list) list.push(toPointId);
    else children.set(fromPointId, [toPointId]);
  }
  const seen = new Set([start]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    for (const child of children.get(queue[i]) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
      yield child;
    }
  }
}

export function wouldCreateCycle(edges: Edge[], fromPointId: string, toPointId: string): boolean {
  if (fromPointId === toPointId) return true;
  for (const id of downstream(edges, toPointId)) {
    if (id === fromPointId) return true;
  }
  return false;
}

export function getDownstreamPointIds(edges: Edge[], startPointId: string): string[] {
  return [...downstream(edges, startPointId)];
}

export interface TransactionalStore extends StoreLike {
  transaction<T>(work: () => T): T;
  updatePointRuntime(id: string, input: UpdatePointRuntimeInput): Point | null;
}

function atomic<T>(store: StoreLike & Partial<TransactionalStore>, work: () => T): T {
  return store.transaction ? store.transaction(work) : work();
}

function requirePoint(store: StoreLike, id: string): Point {
  const point = store.getPoint(id);
  if (!point) throw new Error(`Point not found: ${id}`);
  return point;
}

/** Says why a planned gate cannot be answered yet, or returns null. */
export function gateNotDueReason(store: StoreLike, point: Point): string | null {
  if (point.status !== 'needs_human') return null;
  const points = new Map(store.listPoints(point.goalId).map(p => [p.id, p]));
  const edges = store.listEdges(point.goalId);
  if (isActiveHumanGate(point, points, edges)) return null;
  const unfinished = edges.filter(e => e.toPointId === point.id).map(e => points.get(e.fromPointId))
    .filter(p => p?.status !== 'done').map(p => p?.title);
  return `This decision is not due yet. Unfinished inputs: ${unfinished.join(', ')}`;
}

// Bind the decision to the brief, placement and direct inputs the operator saw.
export function questionId(p: Point, goal: Goal, taskDescription: string, edges: Edge[], byId: ReadonlyMap<string, Point>): string {
  const inputs = edges.filter(e => e.toPointId === p.id).map(e => [e.fromPointId, byId.get(e.fromPointId)?.version]);
  const context = [goal.id, goal.description, goal.cwd, goal.remote, p.taskId, taskDescription, p.id, p.version,
    p.title, p.prompt, p.pendingQuestion, inputs];
  return 'q_' + createHash('sha256').update(JSON.stringify(context)).digest('base64url');
}

/** What a finished Point becomes when its inputs or brief change: a person's decision is asked again, other work goes stale. */
export function outdatedPatch(
  { pendingQuestion: asked, staleCodes }: Point,
  staleReason: string,
  codes: readonly StaleCode[] = [],
) {
  const nextCodes = mergeStaleCodes(staleCodes, codes);
  return asked?.answeredAt
    ? { status: 'needs_human' as const, staleCodes: nextCodes, staleReason, pendingQuestion: { ...asked, askedAt: new Date().toISOString() } }
    : { status: 'stale' as const, staleCodes: nextCodes, staleReason };
}

function markStale(store: StoreLike, points: Point[], reason: string, codes: readonly StaleCode[] = []): string[] {
  // An unanswered question is not a completed result to invalidate.
  // One that is being asked again gets a new ID, so an answer meant for the previous change is refused.
  const changed = points.filter(point => point.status === 'done' ||
    (point.status === 'needs_human' && point.pendingQuestion?.answeredAt));
  for (const point of changed) {
    store.updatePoint(point.id, outdatedPatch(point, reason, codes));
  }
  return changed.map(point => point.id);
}

export function propagateStale(store: StoreLike, sourcePointId: string, reason: string): string[] {
  return atomic(store, () => {
    const source = requirePoint(store, sourcePointId);
    const edges = store.listEdges(source.goalId);
    const ids = getDownstreamPointIds(edges, sourcePointId);
    return markStale(store, ids.map(id => requirePoint(store, id)), reason);
  });
}

/** Marks completed descendants outside `sourceIds` stale (and reopens human-only decisions) before boundary edges are removed. */
export function propagateStaleOutside(
  store: StoreLike,
  goalId: string,
  sourceIds: ReadonlySet<string>,
  reason: string,
): string[] {
  if (sourceIds.size === 0) return [];
  return atomic(store, () => {
    const edges = store.listEdges(goalId);
    const children = new Map<string, string[]>();
    for (const { fromPointId, toPointId } of edges) {
      const list = children.get(fromPointId);
      if (list) list.push(toPointId);
      else children.set(fromPointId, [toPointId]);
    }
    const seen = new Set(sourceIds);
    const queue = [...sourceIds];
    const external: string[] = [];
    for (let i = 0; i < queue.length; i++) {
      for (const child of children.get(queue[i]) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        queue.push(child);
        external.push(child);
      }
    }
    return markStale(store, external.map(id => requirePoint(store, id)), reason);
  });
}

export function invalidateAddedPrerequisite(
  store: StoreLike,
  fromPointId: string,
  toPointId: string,
  edgesBefore: Edge[],
): string[] {
  return atomic(store, () => {
    const from = requirePoint(store, fromPointId);
    const to = requirePoint(store, toPointId);
    const reason = `新增前置依赖「${from.title}」`;
    const targets = [to, ...getDownstreamPointIds(edgesBefore, toPointId).map(id => requirePoint(store, id))];
    return markStale(store, targets, reason);
  });
}

export const GOAL_DESCRIPTION_CHANGED: StaleCode = 'goal_description_changed';
export const GOAL_CWD_CHANGED: StaleCode = 'goal_cwd_changed';
export const GOAL_REMOTE_CHANGED: StaleCode = 'goal_remote_changed';
export const TASK_DESCRIPTION_CHANGED: StaleCode = 'task_description_changed';

export const STALE_CODE_LABELS: Record<StaleCode, string> = {
  goal_description_changed: '目标描述已变更',
  goal_cwd_changed: '目标工作目录已变更',
  goal_remote_changed: '目标远端 SSH 配置已变更',
  task_description_changed: '任务描述已变更',
};

export function formatStaleCodes(codes: readonly StaleCode[]): string {
  return codes.map(code => STALE_CODE_LABELS[code]).join('；');
}

export function mergeStaleCodes(existing: readonly StaleCode[] | null | undefined, next: readonly StaleCode[]): StaleCode[] {
  const merged = existing ? [...existing] : [];
  for (const code of next) {
    if (!merged.includes(code)) merged.push(code);
  }
  return merged;
}

export function mergeReason(existing: string | null, next: string): string {
  if (!existing) return next;
  const parts = existing.split('；');
  for (const part of next.split('；')) {
    if (part && !parts.includes(part)) parts.push(part);
  }
  return parts.join('；');
}

function markContextChanged(store: StoreLike, points: Point[], codes: readonly StaleCode[], reason: string): void {
  const descriptionOnly = codes.length === 1 && codes[0] === GOAL_DESCRIPTION_CHANGED;
  for (const point of points) {
    const current = store.getPoint(point.id);
    if (!current) continue;
    if (current.status === 'running' || current.activeRunId ||
        (current.status === 'needs_human' && current.pendingQuestion?.runId)) {
      store.updatePoint(current.id, {
        staleCodes: mergeStaleCodes(current.staleCodes, codes),
        staleReason: mergeReason(current.staleReason, reason),
        bumpVersion: true,
      });
    } else if (current.nativeSessionId && (['stale', 'failed', 'needs_human'].includes(current.status) ||
        (current.status === 'done' && descriptionOnly))) {
      const nextCodes = mergeStaleCodes(current.staleCodes, codes);
      const nextReason = mergeReason(current.staleReason, reason);
      if (nextCodes.length !== current.staleCodes.length || nextReason !== current.staleReason) {
        store.updatePoint(current.id, { staleCodes: nextCodes, staleReason: nextReason });
      }
    }
  }
}

export function propagateGoalStale(
  store: StoreLike,
  goalId: string,
  codes: StaleCode | readonly StaleCode[],
  reason?: string,
): string[] {
  const list = Array.isArray(codes) ? [...new Set(codes)] : [codes];
  const displayReason = reason ?? formatStaleCodes(list);
  const descriptionOnly = list.length === 1 && list[0] === GOAL_DESCRIPTION_CHANGED;
  return atomic(store, () => {
    const points = store.listPoints(goalId);
    // A new brief alone preserves archived conclusions. Workspace changes still invalidate them.
    const archived = descriptionOnly ? archivedTaskIds(store.listTasks(goalId)) : null;
    const targets = archived
      ? points.filter(p => !isArchivedConclusion(p, archived))
      : points;
    const staled = markStale(store, targets, displayReason, list);
    markContextChanged(store, points, list, displayReason);
    return staled;
  });
}

export function propagateTaskStale(
  store: StoreLike,
  goalId: string,
  taskId: string,
  codes: StaleCode | readonly StaleCode[] = TASK_DESCRIPTION_CHANGED,
  reason?: string,
): string[] {
  const list = Array.isArray(codes) ? [...new Set(codes)] : [codes];
  const displayReason = reason ?? formatStaleCodes(list);
  return atomic(store, () => {
    const points = store.listPoints(goalId);
    const edges = store.listEdges(goalId);
    const taskPoints = points.filter(point => point.taskId === taskId);
    const taskPointIds = new Set(taskPoints.map(point => point.id));
    const downstreamIds = new Set<string>();
    for (const point of taskPoints) {
      for (const id of getDownstreamPointIds(edges, point.id)) {
        if (!taskPointIds.has(id)) downstreamIds.add(id);
      }
    }
    const crossTaskDownstream = points.filter(point => downstreamIds.has(point.id));
    const staled = [
      ...markStale(store, taskPoints, displayReason, list),
      ...markStale(store, crossTaskDownstream, displayReason),
    ];
    markContextChanged(store, taskPoints, list, displayReason);
    return staled;
  });
}

/** Says what changed since the Run read its inputs, or returns null. Without a Run, checks only that inputs are done. */
export function runDriftReason(store: StoreLike, point: Point, run: Run | null): string | null {
  if (run && point.version !== run.pointVersion) {
    return point.staleReason
      ? `运行期间${point.staleReason} (v${run.pointVersion} → v${point.version})`
      : `运行期间本节点指令或结论已变更 (v${run.pointVersion} → v${point.version})`;
  }
  const upstreamIds = new Set(store.listEdges(point.goalId)
    .filter(e => e.toPointId === point.id).map(e => e.fromPointId));
  for (const id of upstreamIds) {
    const upstream = requirePoint(store, id);
    if (upstream.status !== 'done') return `上游节点「${upstream.title}」未完成 (${upstream.status})`;
    if (!run) continue;
    const version = run.upstreamVersions[id];
    if (version === undefined) return `运行期间新增上游节点「${upstream.title}」`;
    if (version !== upstream.version) {
      return `上游节点「${upstream.title}」版本已变更 (v${version} → v${upstream.version})`;
    }
  }
  for (const id of Object.keys(run?.upstreamVersions ?? {})) {
    if (!upstreamIds.has(id)) return `运行期间移除了上游依赖 ${id}`;
  }
  return null;
}

// Both completion paths read the point and run and apply this patch in the same write transaction.
export function runConclusionPatch(
  store: TransactionalStore, point: Point, run: Run | null, conclusion: PointConclusion,
): UpdatePointRuntimeInput {
  const staleReason = runDriftReason(store, point, run);
  const ownVersionDrifted = Boolean(run && point.version !== run.pointVersion);
  return {
    status: staleReason ? 'stale' : 'done',
    staleReason,
    staleCodes: staleReason ? point.staleCodes : [],
    pendingQuestion: null,
    conclusion, bumpVersion: true,
    sessionVersion: run?.nativeSessionId && run.id === point.activeRunId
      ? (ownVersionDrifted ? run.pointVersion : point.version + 1)
      : undefined,
  };
}

export function forkPoint(
  store: StoreLike,
  sourcePointId: string,
  overrides: Partial<Pick<Point, 'title' | 'prompt' | 'harness' | 'model' | 'effort'>> = {},
): { point: Point; edges: Edge[] } {
  if (overrides.model !== undefined && overrides.model !== null && !isValidModelId(overrides.model)) {
    throw new InvalidPatchError('Invalid model');
  }
  const normalizedModel = typeof overrides.model === 'string' ? overrides.model.trim() : overrides.model;
  return atomic(store, () => {
    const source = requirePoint(store, sourcePointId);
    const { goalId, taskId } = source;
    const harness = overrides.harness ?? source.harness;
    const dependsOn = store.listEdges(goalId).filter(e => e.toPointId === sourcePointId).map(e => e.fromPointId);
    return store.createPoint({
      goalId, taskId, dependsOn, lockedByHuman: source.lockedByHuman, decisions: source.decisions,
      title: overrides.title ?? `${source.title} (alternative)`,
      prompt: overrides.prompt ?? source.prompt, harness,
      model: normalizedModel === undefined && harness === source.harness ? source.model : normalizedModel,
      effort: overrides.effort === undefined && harness === source.harness
        ? source.effort : overrides.effort,
    });
  });
}

export const graphPatchFields: Record<GraphPatchOp['op'], { required: string[]; optional: string[] }> = {
  create_task: { required: ['title'], optional: ['tempId', 'description'] },
  create_point: { required: ['taskId', 'title', 'prompt'], optional: ['tempId', 'harness', 'model', 'effort', 'effortReason', 'dependsOn'] },
  update_point: { required: ['pointId'], optional: ['title', 'prompt', 'harness', 'model', 'effort'] },
  add_edge: { required: ['fromPointId', 'toPointId'], optional: [] },
  remove_edge: { required: ['fromPointId', 'toPointId'], optional: [] },
  delete_point: { required: ['pointId'], optional: [] },
  move_point: { required: ['pointId', 'taskId'], optional: [] },
  update_task: { required: ['taskId'], optional: ['title', 'description'] },
  archive_task: { required: ['taskId'], optional: [] },
  delete_task: { required: ['taskId'], optional: [] },
};

/** Operations a plan never applies without review. */
export const REVIEWED_OPS: readonly GraphPatchOp['op'][] = ['remove_edge', 'delete_point', 'archive_task', 'delete_task'];

function opProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || !('op' in value) || typeof value.op !== 'string' ||
      !Object.hasOwn(graphPatchFields, value.op)) return `op must be one of ${Object.keys(graphPatchFields).join(', ')}`;
  const { required, optional } = graphPatchFields[value.op as GraphPatchOp['op']];
  const missing = required.filter(key => !Object.hasOwn(value, key));
  if (missing.length) return `${value.op} needs ${missing.join(', ')}`;
  for (const [key, field] of Object.entries(value)) {
    if (key === 'op') continue;
    if (!required.includes(key) && !optional.includes(key)) return `${value.op} has no field ${key}`;
    if (key === 'dependsOn') {
      if (!Array.isArray(field) || !field.every(v => typeof v === 'string' && v.trim())) return 'dependsOn must be an array of IDs';
    } else if (key === 'effort') {
      if (field !== null && !isReasoningEffort(field)) return `effort must be one of ${EFFORT_LEVELS.join(', ')}, or null`;
    } else if (key === 'harness') {
      if (!isHarness(field)) return `harness must be one of ${HARNESSES.join(', ')}`;
    } else if (key === 'model') {
      if (!isValidModelId(field)) return 'model must be a valid model ID';
    } else if (typeof field !== 'string' || (!field.trim() && key !== 'description')) return `${key} must be a non-empty string`;
  }
  return null;
}

/** Names the first malformed operation, or returns null. */
export function graphPatchProblem(ops: unknown): string | null {
  if (!Array.isArray(ops)) return 'ops must be an array';
  for (const [i, op] of ops.entries()) {
    const problem = opProblem(op);
    if (problem) return `operation ${i + 1}: ${problem}`;
  }
  return null;
}

export class PreviewChangedError extends Error {}
/** The patch refers to something that is not in this Goal. */
export class InvalidPatchError extends Error {}
const PREVIEW_CHANGED = 'The graph changed after this preview. Preview the change again before applying it';
class Rollback extends Error {}

type PatchEffect = { staledPointIds: string[]; inputLostPointIds: string[]; deletedRunCount: number };

function previewId(ops: GraphPatchOp[], basis: unknown[], e: PatchEffect): string {
  const effect = [[...e.staledPointIds].sort(), [...e.inputLostPointIds].sort(), e.deletedRunCount];
  return 'v_' + createHash('sha256').update(JSON.stringify([ops, basis, ...effect])).digest('base64url');
}

/** What the effect of a patch depends on, besides the finished Points it would outdate. */
function patchBasis(store: StoreLike, goalId: string, ops: GraphPatchOp[]): unknown[] {
  const ids = new Set(ops.flatMap(op => op.op === 'create_point' ? [op.taskId, ...op.dependsOn ?? []]
    : op.op === 'update_task' || op.op === 'archive_task' || op.op === 'delete_task' ? [op.taskId]
    : op.op === 'update_point' || op.op === 'delete_point' ? [op.pointId] : op.op === 'move_point' ? [op.pointId, op.taskId]
    : op.op === 'add_edge' || op.op === 'remove_edge' ? [op.fromPointId, op.toPointId] : []));
  // Changing a Point while it runs outdates that run, which is not finished and so not in the stale list. A running Point cannot be deleted.
  const changed = new Set(ops.map(op => op.op === 'update_point' || op.op === 'delete_point' || op.op === 'move_point' ? op.pointId
    : op.op === 'add_edge' ? op.toPointId : op.op === 'update_task' && op.description !== undefined ? op.taskId : null));
  const doomed = new Set(ops.flatMap(op => op.op === 'delete_task' ? [op.taskId] : []));
  const named = [...ids].sort().map(id => {
    const point = store.getPoint(id);
    // A decision is part of what a Point says, like its brief: a plan made before a new answer must be previewed again.
    if (point) return [id, point.taskId, point.title, point.prompt, point.decisions, point.harness, point.model, point.effort,
      point.lockedByHuman, changed.has(id) && (point.activeRunId ?? point.status === 'running')];
    const task = store.getTask(id);
    // A new description also outdates runs still going in the Task, which are not in the stale list.
    return [id, task?.title, task?.description, task?.archived,
      changed.has(id) && store.listPoints(goalId).some(p => p.taskId === id && (p.activeRunId || p.status === 'running')),
      // Deleting a Task takes whatever is in it at that moment: a Point added since the preview must not go unseen.
      doomed.has(id) && store.listPoints(goalId).filter(p => p.taskId === id).map(p => [p.id, p.title, p.lockedByHuman])];
  });
  const usesDefault = ops.some(op => op.op === 'create_point' && !op.harness);
  return [goalId, named, usesDefault && store.getSettings().defaultHarness];
}

/** Applies the patch and rolls it back, so the preview follows exactly the rules of the real change. */
export function previewGraphPatch(store: TransactionalStore, goalId: string, ops: GraphPatchOp[]): PatchEffect & {
  deletedPointIds: string[]; previewId: string;
} {
  let preview: ReturnType<typeof previewGraphPatch> | undefined;
  try {
    store.transaction(() => {
      const basis = patchBasis(store, goalId, ops);
      const { staledPointIds, deletedPointIds, inputLostPointIds, deletedRunCount } = applyGraphPatch(store, goalId, ops);
      const effect = { staledPointIds, inputLostPointIds, deletedRunCount };
      preview = { ...effect, deletedPointIds, previewId: previewId(ops, basis, effect) };
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return preview!;
}

export function applyGraphPatch(
  store: TransactionalStore, goalId: string, ops: GraphPatchOp[], reason = 'Graph updated', expectedPreviewId?: string,
): PatchEffect & { createdTaskIds: string[]; createdPointIds: string[]; deletedPointIds: string[] } {
  return store.transaction(() => {
    const basis = expectedPreviewId === undefined ? [] : patchBasis(store, goalId, ops);
    if (!store.getGoal(goalId)) throw new Error(`Goal not found: ${goalId}`);
    const createdTaskIds: string[] = [];
    const createdPointIds: string[] = [];
    const deletedPointIds: string[] = [];
    // Points left with one input fewer, and the Run records deleted with their Points.
    const inputLost = new Set<string>();
    let deletedRunCount = 0;
    const staled = new Set<string>();
    const tempIds = new Map<string, string>();
    const resolve = (id: string) => tempIds.get(id) ?? id;
    function register(tempId: string | undefined, id: string) {
      if (!tempId) return;
      if (tempIds.has(tempId)) throw new InvalidPatchError(`Duplicate tempId: ${tempId}`);
      tempIds.set(tempId, id);
    }

    // The rules of DELETE /api/points/:pointId, except that a plan never deletes a locked or running Point.
    const deletePoint = (point: Point) => {
      if (point.lockedByHuman) throw new EdgeConflictError(`"${point.title}" is locked by a person and cannot be deleted by a plan`);
      if (point.activeRunId || point.status === 'running') {
        throw new EdgeConflictError(`"${point.title}" is running. Stop it before deleting`);
      }
      for (const e of store.listEdges(goalId)) if (e.fromPointId === point.id) inputLost.add(e.toPointId);
      deletedRunCount += store.listRunsForPoint(point.id).length;
      store.deletePoint(point.id);
      deletedPointIds.push(point.id);
      staled.delete(point.id);
    };
    const applyOp = (op: GraphPatchOp) => {
      switch (op.op) {
        case 'create_task': {
          const task = store.createTask({ goalId, title: op.title, description: op.description });
          createdTaskIds.push(task.id);
          register(op.tempId, task.id);
          break;
        }
        case 'create_point': {
          const { point } = store.createPoint({
            goalId, taskId: resolve(op.taskId), title: op.title, prompt: op.prompt,
            harness: op.harness, model: op.model, effort: op.effort, dependsOn: op.dependsOn?.map(resolve),
          });
          createdPointIds.push(point.id);
          register(op.tempId, point.id);
          break;
        }
        case 'add_edge': {
          const prevStatus = new Map(store.listPoints(goalId).map(p => [p.id, p.status]));
          store.createEdge({ goalId, fromPointId: resolve(op.fromPointId), toPointId: resolve(op.toPointId) });
          for (const p of store.listPoints(goalId)) {
            if (p.status !== 'done' && prevStatus.get(p.id) === 'done') staled.add(p.id);
          }
          break;
        }
        case 'update_point': {
          const point = store.getPoint(resolve(op.pointId));
          if (point?.goalId !== goalId) throw new InvalidPatchError(`Point not found in this goal: ${op.pointId}`);
          const title = point.lockedByHuman ? undefined : op.title;
          const prompt = point.lockedByHuman ? undefined : op.prompt;
          const changed = (prompt !== undefined && prompt !== point.prompt) ||
            (op.harness !== undefined && op.harness !== point.harness) ||
            (op.model !== undefined && op.model !== point.model);
          const effortChanged = op.effort !== undefined && op.effort !== point.effort;
          if (!changed && !effortChanged && (title === undefined || title === point.title)) break;
          const invalidate = changed && point.status === 'done';
          store.updatePoint(point.id, {
            title, prompt, harness: op.harness, model: op.model, effort: op.effort,
            bumpVersion: changed, ...(invalidate && outdatedPatch(point, reason)),
          });
          if (invalidate) staled.add(point.id);
          if (changed) {
            for (const id of propagateStale(store, point.id, reason)) staled.add(id);
          }
          break;
        }
        // Both follow the person's own DELETE routes: nothing downstream is marked stale.
        case 'remove_edge': {
          const from = resolve(op.fromPointId), to = resolve(op.toPointId);
          const edge = store.listEdges(goalId).find(e => e.fromPointId === from && e.toPointId === to);
          if (!edge) throw new InvalidPatchError('Edge not found');
          store.deleteEdge(edge.id);
          inputLost.add(to);
          break;
        }
        case 'delete_point': {
          const point = store.getPoint(resolve(op.pointId));
          if (point?.goalId !== goalId) throw new InvalidPatchError(`Point not found in this goal: ${op.pointId}`);
          deletePoint(point);
          break;
        }
        // Same rules as a same-Goal POST /api/points/:pointId/move: edges stay and nothing is marked stale.
        case 'move_point': {
          const point = store.getPoint(resolve(op.pointId));
          if (point?.goalId !== goalId) throw new InvalidPatchError(`Point not found in this goal: ${op.pointId}`);
          const taskId = resolve(op.taskId);
          if (store.getTask(taskId)?.goalId !== goalId) throw new InvalidPatchError(`Task not found in this goal: ${op.taskId}`);
          if (point.activeRunId || point.status === 'running') throw new EdgeConflictError(`"${point.title}" is running. Stop it before moving`);
          store.updatePoint(point.id, { taskId });
          break;
        }
        // Both follow PATCH /api/tasks/:taskId.
        case 'update_task': {
          const task = store.getTask(resolve(op.taskId));
          if (task?.goalId !== goalId) throw new InvalidPatchError(`Task not found in this goal: ${op.taskId}`);
          const description = op.description?.trim();
          store.updateTask(task.id, { title: op.title?.trim(), description });
          if (description !== undefined && description !== task.description) {
            for (const id of propagateTaskStale(store, goalId, task.id)) staled.add(id);
          }
          break;
        }
        case 'archive_task': {
          const task = store.getTask(resolve(op.taskId));
          if (task?.goalId !== goalId) throw new InvalidPatchError(`Task not found in this goal: ${op.taskId}`);
          store.updateTask(task.id, { archived: true });
          break;
        }
        // Every Point in the Task goes as delete_point would take it, then the Task itself.
        case 'delete_task': {
          const task = store.getTask(resolve(op.taskId));
          if (task?.goalId !== goalId) throw new InvalidPatchError(`Task not found in this goal: ${op.taskId}`);
          for (const point of store.listPoints(goalId)) if (point.taskId === task.id) deletePoint(point);
          store.deleteTask(task.id);
          break;
        }
        default:
          throw new Error('Unsupported graph operation');
      }
    };
    for (const [i, op] of ops.entries()) {
      try {
        applyOp(op);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        // Change only the message: the router maps the class to a status.
        error.message = `Operation ${i + 1} (${op.op}): ${error.message}`;
        // The preview of these operations succeeded, so the graph is what changed.
        if (expectedPreviewId !== undefined) throw new PreviewChangedError(`${PREVIEW_CHANGED}. ${error.message}`);
        throw error;
      }
    }
    const effect = {
      staledPointIds: [...staled],
      inputLostPointIds: [...inputLost].filter(id => !deletedPointIds.includes(id)),
      deletedRunCount,
    };
    if (expectedPreviewId !== undefined && expectedPreviewId !== previewId(ops, basis, effect)) {
      throw new PreviewChangedError(PREVIEW_CHANGED);
    }
    return { createdTaskIds, createdPointIds, deletedPointIds, ...effect };
  });
}
