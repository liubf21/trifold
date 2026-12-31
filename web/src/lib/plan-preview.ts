import type { Edge, GraphPatchOp, HarnessKind, PlanResult, Point, Task } from '../../../shared/types.ts';

export interface PlanPreviewGraph {
  tasks: Task[];
  points: Point[];
  edges: Edge[];
  /** IDs of Tasks, Points and edges that exist only in the plan. */
  added: Set<string>;
  /** IDs of existing Points the plan edits. */
  changed: Set<string>;
  /** IDs of Points and edges the plan removes. They stay in the drawing so the loss is visible. */
  removed: Set<string>;
  /** IDs of finished Points the server says would become stale or ask for a decision again. */
  stale: Set<string>;
  /** IDs of Points left with one input fewer. They are not marked stale. */
  inputLost: Set<string>;
  /** Moved Points, with the title of the Task they leave. */
  movedFrom: Map<string, string>;
  /** IDs of existing Tasks the plan renames or describes anew, and of those it archives. */
  changedTasks: Set<string>;
  archivedTasks: Set<string>;
  /** IDs of Tasks the plan deletes. Their Points are in `removed`. */
  deletedTasks: Set<string>;
}

/** The graph as it would look after the plan, for drawing only. The server stays the judge of what applies. */
export function previewGraph(
  goalId: string, tasks: Task[], points: Point[], edges: Edge[], plan: PlanResult, defaultHarness: HarnessKind,
): PlanPreviewGraph {
  const { ops } = plan;
  const next = {
    tasks: [...tasks], points: [...points], edges: [...edges], added: new Set<string>(), changed: new Set<string>(), removed: new Set<string>(),
    stale: new Set(plan.staledPointIds), inputLost: new Set(plan.inputLostPointIds),
    movedFrom: new Map<string, string>(), changedTasks: new Set<string>(), archivedTasks: new Set<string>(), deletedTasks: new Set<string>(),
  };
  const taskTitle = (id: string) => next.tasks.find(t => t.id === id)?.title;
  const at = '';
  const link = (fromPointId: string, toPointId: string) => {
    const known = (id: string) => next.points.some(p => p.id === id);
    if (!known(fromPointId) || !known(toPointId)) return;
    const id = `preview ${fromPointId} ${toPointId}`;
    next.edges.push({ id, goalId, fromPointId, toPointId, createdAt: at });
    next.added.add(id);
  };
  ops.forEach((op, index) => {
    if (op.op === 'create_task') {
      const id = op.tempId ?? `preview task ${index}`;
      next.tasks.push({
        id, goalId, title: op.title, description: op.description ?? '',
        archived: false, position: next.tasks.length, createdAt: at, updatedAt: at,
      });
      next.added.add(id);
    } else if (op.op === 'create_point') {
      if (!next.tasks.some(t => t.id === op.taskId)) return;
      const id = op.tempId ?? `preview point ${index}`;
      next.points.push({
        id, goalId, taskId: op.taskId, title: op.title, prompt: op.prompt, lockedByHuman: false, pinned: false,
        harness: op.harness ?? defaultHarness, model: op.model ?? null, effort: op.effort ?? null,
        status: 'pending', conclusion: null, pendingQuestion: null, decisions: [], staleReason: null, staleCodes: [], version: 1,
        activeRunId: null, lastRunId: null, spawnedByRunId: null, nativeSessionId: null, nativeAnchorId: null, nativeSessionPath: null,
        sessionVersion: null, createdAt: at, updatedAt: at,
      });
      next.added.add(id);
      for (const from of op.dependsOn ?? []) link(from, id);
    } else if (op.op === 'update_point') {
      const { op: _, pointId, ...fields } = op;
      next.points = next.points.map(p => p.id === pointId
        // A model and an effort belong to their harness, as on the server.
        ? { ...p, ...(fields.harness && fields.harness !== p.harness && { model: null, effort: null }), ...(p.lockedByHuman ? { ...fields, title: p.title, prompt: p.prompt } : fields) } : p);
      next.changed.add(pointId);
    } else if (op.op === 'add_edge') {
      link(op.fromPointId, op.toPointId);
    } else if (op.op === 'move_point') {
      const point = next.points.find(p => p.id === op.pointId);
      if (!point || !taskTitle(op.taskId) || point.taskId === op.taskId) return;
      // Moved twice, it still came from the first Task.
      if (!next.movedFrom.has(point.id)) next.movedFrom.set(point.id, taskTitle(point.taskId) ?? point.taskId);
      next.points = next.points.map(p => p === point ? { ...p, taskId: op.taskId } : p);
      next.changed.add(point.id);
    } else if (op.op === 'update_task') {
      next.tasks = next.tasks.map(t => t.id === op.taskId
        ? { ...t, title: op.title?.trim() ?? t.title, description: op.description?.trim() ?? t.description } : t);
      if (!next.added.has(op.taskId)) next.changedTasks.add(op.taskId);
    } else if (op.op === 'archive_task') {
      // Drawn until applied, so the reader sees what goes away with it.
      next.archivedTasks.add(op.taskId);
    } else if (op.op === 'delete_task') {
      // Drawn until applied as well, with every Point in it marked as deleted.
      next.deletedTasks.add(op.taskId);
      const gone = new Set(next.points.filter(p => p.taskId === op.taskId).map(p => p.id));
      for (const id of gone) next.removed.add(id);
      for (const e of next.edges) if (gone.has(e.fromPointId) || gone.has(e.toPointId)) next.removed.add(e.id);
    } else {
      const gone = (e: Edge) => op.op === 'delete_point'
        ? e.fromPointId === op.pointId || e.toPointId === op.pointId
        : e.fromPointId === op.fromPointId && e.toPointId === op.toPointId;
      if (op.op === 'delete_point') next.removed.add(op.pointId);
      for (const e of next.edges) if (gone(e)) next.removed.add(e.id);
    }
  });
  return next;
}

/** Each removed item, by its index in the planner's list: the item whose removal took it along, or null if removed itself. */
export type RemovedItems = Record<number, number | null>;

/** Gives every created Task and Point a tempId, so the items that use it can be found whatever is removed. */
export function withTempIds(ops: GraphPatchOp[]): GraphPatchOp[] {
  return ops.map((op, i) => (op.op === 'create_task' || op.op === 'create_point') && !op.tempId ? { ...op, tempId: `~${i + 1}` } : op);
}

const created = (op: GraphPatchOp) => op.op === 'create_task' || op.op === 'create_point' ? op.tempId : undefined;
const names = (op: GraphPatchOp): string[] => op.op === 'create_task' ? []
  : op.op === 'create_point' ? [op.taskId, ...op.dependsOn ?? []]
  : op.op === 'update_point' || op.op === 'delete_point' ? [op.pointId]
  : op.op === 'move_point' ? [op.pointId, op.taskId]
  : op.op === 'update_task' || op.op === 'archive_task' || op.op === 'delete_task' ? [op.taskId] : [op.fromPointId, op.toPointId];

/**
 * Removes an item and every item that names something it creates. Kept, those would fail, or a planned
 * step would lose its input and become ready too early.
 */
export function dropItem(ops: GraphPatchOp[], removed: RemovedItems, index: number): RemovedItems {
  const next: RemovedItems = { ...removed, [index]: null };
  for (let changed = true; changed;) {
    changed = false;
    const gone = new Map(ops.flatMap((op, i) => i in next && created(op) ? [[created(op)!, i] as const] : []));
    ops.forEach((op, i) => {
      const cause = names(op).find(id => gone.has(id));
      if (!(i in next) && cause !== undefined) { next[i] = gone.get(cause)!; changed = true; }
    });
  }
  return next;
}

/** Brings an item back with what it needs and with what was removed only because of it. */
export function restoreItem(ops: GraphPatchOp[], removed: RemovedItems, index: number): RemovedItems {
  const next = { ...removed };
  const restore = (i: number) => {
    if (!(i in next)) return;
    delete next[i];
    const needs = new Set(names(ops[i]));
    ops.forEach((op, j) => { if (needs.has(created(op) ?? '')) restore(j); });
    for (const [j, cause] of Object.entries(next)) if (cause === i) restore(Number(j));
  };
  restore(index);
  return next;
}

export const keptOps = (ops: GraphPatchOp[], removed: RemovedItems) => ops.filter((_, i) => !(i in removed));
