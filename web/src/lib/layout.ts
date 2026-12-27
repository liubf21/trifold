import { tr } from './i18n.ts';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { agyModelEffort, CURSOR_AUTO, HARNESS_NAMES } from '../../../shared/types.ts';
import type {
  CrossReadRecord,
  Edge,
  HarnessKind,
  HarnessStatus,
  Point,
  PointStatus,
  RunSummary,
  Task,
} from '../../../shared/types.ts';

import { routeEdges } from './edges.ts';
import type { FoldSummary, GraphFoldProjection } from './graph-fold.ts';

export const NODE_WIDTH = 250;
export const NODE_HEIGHT = 122;
export const COL_GAP = Math.round(NODE_WIDTH * (1 - 0.618));
export const ROW_GAP = 25;
export const LANE_PADDING_X = 24;
export const LANE_PADDING_TOP = 64;
export const LANE_HEADER_HEIGHT = 44;
export const COLLAPSED_LANE_WIDTH = 560;
export const BADGE_CLEARANCE = 23;
export const LANE_PADDING_BOTTOM = 24;
export const LANE_GAP = 21;
export const CANVAS_PAD = 22;

export interface LayoutNode {
  point: Point;
  /** Present only on a deck, counting its hidden descendants, not the card itself. */
  foldSummary?: FoldSummary;
  taskId: string;
  col: number;
  rowInCol: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutLane {
  taskId: string;
  title: string;
  description: string;
  isVirtual: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  pointCount: number;
  doneCount: number;
  collapsed?: boolean;
  treeCount?: number;
  foldSummary?: FoldSummary;
}

export interface LayoutEdge {
  edge: Edge;
  path: string;
  crossReadCount: number;
  /** The real dependency behind a projected link. Navigation must use its endpoints. */
  proxyFor?: Edge;
  /** Cross-Task edge whose target lies in the same or an earlier column; collapsed into a badge until focused. */
  crossTaskReturn?: boolean;
}

export interface LayoutCrossReadArc {
  key: string;
  fromPointId: string; // unlinked target session that was read
  toPointId: string; // caller point that read it
  count: number;
  latestLevel: CrossReadRecord['level'];
  records: CrossReadRecord[];
  path: string;
  midX: number;
  midY: number;
}

export interface GraphLayout {
  nodes: LayoutNode[];
  nodesById: Map<string, LayoutNode>;
  lanes: LayoutLane[];
  edges: LayoutEdge[];
  unlinkedCrossReadArcs: LayoutCrossReadArc[];
  width: number;
  height: number;
}

export interface FocusLineage {
  activeId: string;
  upstreamIds: Set<string>;
  downstreamBlastIds: Set<string>;
  highlightedEdgeIds: Set<string>;
  readEdgeIds: Set<string>;
  unlinkedReadArcKeys: Set<string>;
  unlinkedReadSourceIds: Set<string>;
}

/**
 * Honest liveness from observation: a stored 'running' status without an
 * observed live run ID is never animated as active execution.
 */
export function isPointLive(point: Point, liveRunIds: readonly string[]): boolean {
  return Boolean(point.activeRunId && liveRunIds.includes(point.activeRunId));
}

// An early commit settles the Point before its process exits.
export function runningRunId(point: Point, liveRunIds: string[]): string | null {
  return point.status === 'running' && isPointLive(point, liveRunIds) ? point.activeRunId : null;
}

export function directInputs(pointId: string, edges: Edge[], points: ReadonlyMap<string, Point>) {
  return edges.filter(e => e.toPointId === pointId)
    .map(e => points.get(e.fromPointId))
    .filter(p => p !== undefined);
}

export interface StatusPresentation {
  label: string;
  shortLabel: string;
  dotClass: string;
  badgeClass: string;
}

export function getStatusPresentation(
  status: PointStatus,
  isLive: boolean,
  notDue = false,
): StatusPresentation {
  if (status === 'running') {
    if (isLive) {
      return {
        label: tr('运行中'),
        shortLabel: tr('运行中'),
        dotClass: 'tf-dot-running-live',
        badgeClass: 'tf-badge-running',
      };
    }
    return {
      label: tr('状态未观测'),
      shortLabel: tr('未观测'),
      dotClass: 'tf-dot-running-unobserved',
      badgeClass: '',
    };
  }
  switch (status) {
    case 'needs_human':
      if (notDue) {
        return {
          label: tr('尚未轮到拍板'),
          shortLabel: tr('尚未轮到拍板'),
          dotClass: 'tf-dot-pending',
          badgeClass: '',
        };
      }
      return {
        label: tr('待拍板'),
        shortLabel: tr('待拍板'),
        dotClass: 'tf-dot-needs_human',
        badgeClass: 'tf-badge-needs_human',
      };
    case 'stale':
      return {
        label: tr('已过期'),
        shortLabel: tr('过期'),
        dotClass: 'tf-dot-stale',
        badgeClass: 'tf-badge-stale',
      };
    case 'failed':
      return {
        label: tr('执行失败'),
        shortLabel: tr('失败'),
        dotClass: 'tf-dot-failed',
        badgeClass: 'tf-badge-failed',
      };
    case 'done':
      return {
        label: tr('已完成'),
        shortLabel: tr('完成'),
        dotClass: 'tf-dot-done',
        badgeClass: 'tf-badge-done',
      };
    case 'pending':
    default:
      return {
        label: tr('待执行'),
        shortLabel: tr('待执行'),
        dotClass: 'tf-dot-pending',
        badgeClass: '',
      };
  }
}

export function getHarnessShortName(harness: HarnessKind): string {
  return harness === 'claude' ? 'Claude' : getHarnessDisplayName(harness);
}

export function harnessStatusLabel(info: HarnessStatus): string {
  return info.available ? tr('就绪') : info.version ? tr('受限') : tr('离线');
}

export function getHarnessDisplayName(harness: HarnessKind): string {
  return harness === 'agy' ? 'AGY' : HARNESS_NAMES[harness];
}

export function modelName(info: HarnessStatus | undefined, model: string): string {
  return info?.modelLabels?.[model] ?? (info?.kind === 'cursor' && model === CURSOR_AUTO ? 'Auto' : model);
}

/** What a Run recorded about its model: null for what it did not, never what the settings say now. */
export function runModel(run: RunSummary, info: HarnessStatus | undefined) {
  if (run.model === 'default' || run.model === 'native') return { model: null, effort: run.effort ?? null, fixed: false };
  // Older AGY runs recorded the effort as the end of the model's name.
  const inName = run.harness === 'agy' && !run.effort && !info?.modelEfforts?.[run.model] ? agyModelEffort(run.model) : null;
  const base = inName ? run.model.slice(0, -inName.length - 1) : run.model;
  const split = inName && info?.modelEfforts?.[base];
  const model = split ? base : run.model;
  return {
    model: modelName(info, model),
    effort: run.effort ?? inName,
    /** The model has no effort setting, so there was nothing to record. */
    fixed: info?.modelEfforts?.[model]?.length === 0,
  };
}

export function runModelText(run: RunSummary, info: HarnessStatus | undefined): string {
  const { model, effort, fixed } = runModel(run, info);
  if (!model && !effort) return tr('未记录');
  return [model ?? tr('模型未记录'), effort ?? (fixed ? null : tr('强度未记录'))].filter(Boolean).join(' · ');
}

/**
 * Transitive downstream blast radius over directed edges.
 * Editing a point's brief/conclusion invalidates these downstream points.
 */
export function computeStaleBlastRadius(
  pointId: string,
  edges: Edge[],
): Set<string> {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.fromPointId);
    if (list) list.push(e.toPointId);
    else adj.set(e.fromPointId, [e.toPointId]);
  }

  const visited = new Set<string>();
  const queue: string[] = [pointId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const nexts = adj.get(cur);
    if (!nexts) continue;
    for (const next of nexts) {
      if (next === pointId || visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return visited;
}

/**
 * Computes upstream ancestors, downstream blast radius, read structural edges,
 * and unlinked dynamic cross-reads for an active (hovered or selected) card.
 */
export function computeFocusLineage(
  activeId: string,
  layoutEdges: LayoutEdge[],
  unlinkedCrossReadArcs: LayoutCrossReadArc[],
): FocusLineage {
  const incoming = new Map<string, LayoutEdge[]>();
  const outgoing = new Map<string, LayoutEdge[]>();
  for (const le of layoutEdges) {
    const inList = incoming.get(le.edge.toPointId);
    if (inList) inList.push(le);
    else incoming.set(le.edge.toPointId, [le]);

    const outList = outgoing.get(le.edge.fromPointId);
    if (outList) outList.push(le);
    else outgoing.set(le.edge.fromPointId, [le]);
  }

  const upstreamIds = new Set<string>();
  const highlightedEdgeIds = new Set<string>();
  const readEdgeIds = new Set<string>();

  // Walk upstream ancestors
  const upQueue = [activeId];
  while (upQueue.length > 0) {
    const cur = upQueue.shift()!;
    for (const le of incoming.get(cur) ?? []) {
      const { edge } = le;
      highlightedEdgeIds.add(edge.id);
      if (edge.toPointId === activeId && le.crossReadCount > 0) {
        readEdgeIds.add(edge.id);
      }
      if (edge.fromPointId !== activeId && !upstreamIds.has(edge.fromPointId)) {
        upstreamIds.add(edge.fromPointId);
        upQueue.push(edge.fromPointId);
      }
    }
  }

  // Walk downstream blast radius
  const downstreamBlastIds = new Set<string>();
  const downQueue = [activeId];
  while (downQueue.length > 0) {
    const cur = downQueue.shift()!;
    for (const le of outgoing.get(cur) ?? []) {
      const { edge } = le;
      highlightedEdgeIds.add(edge.id);
      if (
        edge.toPointId !== activeId &&
        !downstreamBlastIds.has(edge.toPointId)
      ) {
        downstreamBlastIds.add(edge.toPointId);
        downQueue.push(edge.toPointId);
      }
    }
  }

  // Unlinked dynamic reads strictly into the active card
  const unlinkedReadArcKeys = new Set<string>();
  const unlinkedReadSourceIds = new Set<string>();
  for (const arc of unlinkedCrossReadArcs) {
    if (arc.toPointId === activeId) {
      unlinkedReadArcKeys.add(arc.key);
      unlinkedReadSourceIds.add(arc.fromPointId);
    }
  }

  return {
    activeId,
    upstreamIds,
    downstreamBlastIds,
    highlightedEdgeIds,
    readEdgeIds,
    unlinkedReadArcKeys,
    unlinkedReadSourceIds,
  };
}

// The archive only changes visibility. Keep the complete graph for input checks and inspection.
export function projectTasks(tasks: Task[], points: Point[], edges: Edge[]) {
  const groups = new Map(tasks.filter(t => t.archived).map(task => [task.id, { task, points: [] as Point[] }]));
  const hidden = new Map<string, Point>();
  const activePoints: Point[] = [];
  for (const p of points) {
    const group = groups.get(p.taskId);
    if (group) {
      group.points.push(p);
      hidden.set(p.id, p);
    } else activePoints.push(p);
  }
  const archivedInputs = new Map<string, Point[]>();
  for (const edge of edges) {
    const source = hidden.get(edge.fromPointId);
    if (!source || hidden.has(edge.toPointId)) continue;
    const inputs = archivedInputs.get(edge.toPointId);
    if (inputs) inputs.push(source);
    else archivedInputs.set(edge.toPointId, [source]);
  }
  return {
    activeTasks: tasks.filter(t => !t.archived), activePoints,
    archivedTasks: [...groups.values()], archivedInputs,
  };
}

export function isFutureHumanGate(point: Point, pointsById: ReadonlyMap<string, Point>, edges: readonly Edge[]): boolean {
  return point.status === 'needs_human' && !isActiveHumanGate(point, pointsById, edges);
}

/** Smooth dashed overlay arc for cross-Task links with to.col <= from.col (shown on hover/selection). */
function buildCrossTaskReturnArc(from: LayoutNode, to: LayoutNode): string {
  const goingDown = to.y >= from.y;
  const sx = from.x + from.width / 2;
  const sy = goingDown ? from.y + from.height : from.y;
  const tx = to.x + to.width / 2;
  const ty = goingDown ? to.y - BADGE_CLEARANCE : to.y + to.height;
  const dy = Math.abs(ty - sy);
  const midY = (sy + ty) / 2;
  const pull = Math.min(120, dy * 0.12);
  const c1y = goingDown ? Math.max(sy + 48, midY + pull) : Math.min(sy - 48, midY - pull);
  const c2y = goingDown ? Math.min(ty - 48, midY - pull) : Math.max(ty + 48, midY + pull);
  const bowX = Math.abs(tx - sx) < 4 ? Math.min(64, Math.max(36, dy * 0.08)) : 0;
  return `M ${sx} ${sy} C ${sx + bowX} ${c1y} ${tx + bowX} ${c2y} ${tx} ${ty}`;
}

/** Fallback for same-Task links that stay in the same column or point backward (e.g. cycle recovery). */
function buildEdgePath(from: LayoutNode, to: LayoutNode): string {
  const sameCol = Math.abs(from.x - to.x) < 4;

  if (sameCol) {
    const goingDown = to.y > from.y;
    const x1 = from.x + from.width / 2;
    const y1 = goingDown ? from.y + from.height : from.y;
    const x2 = to.x + to.width / 2;
    const y2 = goingDown ? to.y : to.y + to.height;
    const dist = Math.abs(y2 - y1);

    // Adjacent vertical nodes in same column: direct subtle curve
    if (dist <= ROW_GAP + LANE_GAP + LANE_PADDING_TOP + 24) {
      const cy = (y1 + y2) / 2;
      return `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`;
    }

    // Distant vertical nodes in same column: route along right edge cleanly
    const rx = from.x + from.width;
    const ry1 = from.y + from.height / 2;
    const ry2 = to.y + to.height / 2;
    const offset = Math.min(64, Math.max(36, dist * 0.16));
    return `M ${rx} ${ry1} C ${rx + offset} ${ry1}, ${rx + offset} ${ry2}, ${rx} ${ry2}`;
  }

  // Backward edge (e.g., layout fallback): smooth top arch
  const x1 = from.x + from.width * 0.5;
  const y1 = from.y;
  const x2 = to.x + to.width * 0.5;
  const y2 = to.y;
  const archY = Math.min(y1, y2) - Math.min(72, Math.max(38, Math.abs(x1 - x2) * 0.14));
  return `M ${x1} ${y1} C ${x1} ${archY}, ${x2} ${archY}, ${x2} ${y2}`;
}

function buildCrossReadArcPath(from: LayoutNode, to: LayoutNode): {
  path: string;
  midX: number;
  midY: number;
} {
  // Route unlinked cross-session reads cleanly through the column gutter
  // so dashed blue arcs never slice across sibling cards or Task lane headers.
  if (from.col < to.col) {
    const x1 = from.x + from.width;
    const y1 = from.y + from.height * 0.72;
    const x2 = to.x;
    const y2 = to.y + to.height * 0.72;
    const dx = Math.max(48, (x2 - x1) * 0.56);
    const bow = Math.abs(y2 - y1) < 20 ? 22 : 12;
    return {
      path: `M ${x1} ${y1} C ${x1 + dx} ${y1 + bow}, ${x2 - dx} ${y2 + bow}, ${x2} ${y2}`,
      midX: (x1 + x2) / 2,
      midY: (y1 + y2) / 2 + bow * 0.75,
    };
  }

  // Same column or backward read: gentle arch along the right outer gutter
  const rx1 = from.x + from.width;
  const ry1 = from.y + from.height * 0.68;
  const rx2 = to.x + to.width;
  const ry2 = to.y + to.height * 0.68;
  const outerX = Math.max(rx1, rx2) + 46;
  return {
    path: `M ${rx1} ${ry1} C ${outerX} ${ry1}, ${outerX} ${ry2}, ${rx2} ${ry2}`,
    midX: outerX,
    midY: (ry1 + ry2) / 2,
  };
}

export function comparePointOrder(a: Point, b: Point): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/**
 * Deterministic topological layered DAG layout grouped into Task swimlanes.
 */
export function computeGraphLayout(
  tasks: Task[],
  points: Point[],
  edges: Edge[],
  crossReads: CrossReadRecord[],
  archivedInputs: ReadonlyMap<string, Point[]>,
  foldProjection?: GraphFoldProjection,
): GraphLayout {
  const sortedTasks = [...tasks].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    return a.createdAt.localeCompare(b.createdAt);
  });

  const pointById = new Map(points.map((p) => [p.id, p]));
  const seenEdgePairs = new Set<string>();
  const uniqueEdges: Edge[] = [];
  for (const e of edges) {
    if (
      e.fromPointId === e.toPointId ||
      !pointById.has(e.fromPointId) ||
      !pointById.has(e.toPointId)
    ) {
      continue;
    }
    const pairKey = `${e.fromPointId}=>${e.toPointId}`;
    if (seenEdgePairs.has(pairKey)) continue;
    seenEdgePairs.add(pairKey);
    uniqueEdges.push(e);
  }

  // Group points by Task swimlane; keep any orphaned taskIds in an explicit bucket so nothing is dropped
  const laneBuckets: {
    taskId: string;
    title: string;
    description: string;
    isVirtual: boolean;
    points: Point[];
  }[] = sortedTasks.map((t) => ({
    taskId: t.id,
    title: t.title,
    description: t.description,
    isVirtual: false,
    points: [],
  }));

  const bucketByTaskId = new Map(laneBuckets.map((b) => [b.taskId, b]));
  const orphanPoints: Point[] = [];

  for (const p of points) {
    const bucket = bucketByTaskId.get(p.taskId);
    if (bucket) bucket.points.push(p);
    else orphanPoints.push(p);
  }

  if (orphanPoints.length > 0) {
    laneBuckets.push({
      taskId: '__unassigned__',
      title: tr('未分组探索点'),
      description: '',
      isVirtual: true,
      points: orphanPoints,
    });
  }

  // Keep full-lane totals (including the virtual bucket), but lay out only visible cards.
  const visibleBuckets = laneBuckets.map(bucket => {
    const summary = foldProjection?.taskFoldSummaries.get(bucket.taskId);
    const visible = foldProjection ? bucket.points.filter(p => foldProjection.visiblePointIds.has(p.id)) : bucket.points;
    return {
      ...bucket,
      points: visible.sort(comparePointOrder),
      pointCount: summary?.total ?? bucket.points.length,
      doneCount: summary?.done ?? bucket.points.filter(p => p.status === 'done').length,
      summary,
    };
  });

  // Index each point's assigned bucket key so in-Task edges can be grouped in O(E).
  const bucketKeyByPointId = new Map<string, string>();
  for (const bucket of visibleBuckets) {
    for (const p of bucket.points) {
      bucketKeyByPointId.set(p.id, bucket.taskId);
    }
  }
  const representatives = foldProjection?.hiddenRepresentativeByPointId;
  const proxyPairs = new Set<string>();
  const projectedEdges: { edge: Edge; proxyFor?: Edge }[] = [];
  const inLaneEdgesByBucket = new Map<string, Edge[]>();
  for (const original of uniqueEdges) {
    const fromPointId = representatives?.get(original.fromPointId) ?? original.fromPointId;
    const toPointId = representatives?.get(original.toPointId) ?? original.toPointId;
    const fromBucket = bucketKeyByPointId.get(fromPointId);
    const toBucket = bucketKeyByPointId.get(toPointId);
    if (!fromBucket || !toBucket) continue;
    const sameBucket = fromBucket === toBucket;
    const proxied = fromPointId !== original.fromPointId || toPointId !== original.toPointId;
    if (proxied) {
      const toProxied = toPointId !== original.toPointId;
      const pair = `${fromPointId}=>${toPointId}`;
      // Within a Task, project only hidden inputs feeding a visible join; never project into a folded target.
      // A real link always wins. Keep proxies out of seenEdgePairs: they cannot turn a read into a linked one.
      if (fromPointId === toPointId || (sameBucket && toProxied) || seenEdgePairs.has(pair) || proxyPairs.has(pair)) {
        continue;
      }
      proxyPairs.add(pair);
    }
    const edge = proxied ? { ...original, fromPointId, toPointId } : original;
    projectedEdges.push({ edge, proxyFor: proxied ? original : undefined });
    if (sameBucket) {
      const list = inLaneEdgesByBucket.get(fromBucket);
      if (list) list.push(edge);
      else inLaneEdgesByBucket.set(fromBucket, [edge]);
    }
  }

  // Compute each Task's columns and rows independently on a strict integer grid.
  // Cross-Task edges do not push a lane right; backward/same-column cross-Task edges are allowed.
  const depth = new Map<string, number>();
  let maxCol = 0;
  const lanePlans = visibleBuckets.map((bucket) => {
    const inDegree = new Map<string, number>();
    const outgoing = new Map<string, string[]>();
    const incoming = new Map<string, string[]>();
    for (const p of bucket.points) {
      inDegree.set(p.id, 0);
      outgoing.set(p.id, []);
      incoming.set(p.id, []);
    }
    for (const e of inLaneEdgesByBucket.get(bucket.taskId) ?? []) {
      outgoing.get(e.fromPointId)!.push(e.toPointId);
      incoming.get(e.toPointId)!.push(e.fromPointId);
      inDegree.set(e.toPointId, (inDegree.get(e.toPointId) ?? 0) + 1);
    }

    // Kahn's topological order breaking ties by creation order (comparePointOrder),
    // so appending a newer node never shifts already-placed nodes' rows.
    const ready = bucket.points.filter((p) => (inDegree.get(p.id) ?? 0) === 0);
    for (const p of ready) depth.set(p.id, 0);
    const visited = new Set<string>();
    const order: Point[] = [];

    while (ready.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < ready.length; i++) {
        if (comparePointOrder(ready[i]!, ready[bestIdx]!) < 0) bestIdx = i;
      }
      const cur = ready.splice(bestIdx, 1)[0]!;
      if (visited.has(cur.id)) continue;
      visited.add(cur.id);
      order.push(cur);
      const curDepth = depth.get(cur.id) ?? 0;

      for (const nextId of outgoing.get(cur.id) ?? []) {
        const nextDepth = Math.max(depth.get(nextId) ?? 0, curDepth + 1);
        depth.set(nextId, nextDepth);
        const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
        inDegree.set(nextId, nextDeg);
        if (nextDeg <= 0) {
          const nextPoint = pointById.get(nextId);
          if (nextPoint) ready.push(nextPoint);
        }
      }
    }

    // Fallback for any nodes trapped in a cycle
    for (const p of bucket.points) {
      if (!visited.has(p.id)) {
        if (!depth.has(p.id)) depth.set(p.id, 0);
        order.push(p);
      }
    }

    // Within a Task, a source node with outgoing edges sits right before the earliest node it feeds.
    for (const p of bucket.points) {
      const next = outgoing.get(p.id)!;
      if (visited.has(p.id) && next.length > 0 && incoming.get(p.id)!.length === 0) {
        depth.set(p.id, Math.max(0, Math.min(...next.map((id) => depth.get(id) ?? 0)) - 1));
      }
    }

    let laneMaxCol = 0;
    for (const p of bucket.points) {
      const d = depth.get(p.id) ?? 0;
      if (d > laneMaxCol) laneMaxCol = d;
    }
    if (laneMaxCol > maxCol) maxCol = laneMaxCol;

    // Assign stable integer rows: start at the parent's row (or 0 for roots) and walk downward
    // to the first free row in the same column, so nothing drifts to the center or shifts existing nodes.
    const takenByCol = new Map<number, Set<number>>();
    const rowByPoint = new Map<string, number>();
    let maxRowInLane = 0;
    for (const point of order) {
      const col = depth.get(point.id) ?? 0;
      let taken = takenByCol.get(col);
      if (!taken) {
        taken = new Set();
        takenByCol.set(col, taken);
      }
      const parentRows: number[] = [];
      for (const parentId of incoming.get(point.id) ?? []) {
        const parentRow = rowByPoint.get(parentId);
        if (parentRow !== undefined) parentRows.push(parentRow);
      }
      let row = parentRows.length > 0 ? Math.min(...parentRows) : 0;
      while (taken.has(row)) row++;
      taken.add(row);
      rowByPoint.set(point.id, row);
      if (row > maxRowInLane) maxRowInLane = row;
    }

    return { bucket, rowByPoint, rowCount: maxRowInLane + 1, maxCol: laneMaxCol };
  });

  // Widen only the gutters with archived inputs, keeping columns aligned across all lanes.
  const badgeSpace = (id: string) => {
    const count = archivedInputs.get(id)?.length ?? 0;
    return count ? (count > 1 ? 220 : 128) : 0;
  };
  const gutters = Array<number>(maxCol + 1).fill(COL_GAP);
  gutters[0] = LANE_PADDING_X;
  for (const id of archivedInputs.keys()) {
    const col = depth.get(id);
    if (col === undefined) continue;
    gutters[col] = Math.max(gutters[col]!, badgeSpace(id) + LANE_PADDING_X);
  }
  let maxLaneWidth = 0;
  const columnX = gutters.map((gap) => {
    const x = CANVAS_PAD + maxLaneWidth + gap;
    maxLaneWidth += gap + NODE_WIDTH;
    return x;
  });
  maxLaneWidth += LANE_PADDING_X;

  const nodes: LayoutNode[] = [];
  const nodesById = new Map<string, LayoutNode>();
  const lanes: LayoutLane[] = [];

  // Stack every Task as a left-aligned horizontal swimlane sized to its own column span.
  let cursorY = CANVAS_PAD;
  for (const { bucket, rowByPoint, rowCount, maxCol: laneMaxCol } of lanePlans) {
    const contentHeight =
      bucket.points.length === 0
        ? 64
        : rowCount * NODE_HEIGHT + Math.max(0, rowCount - 1) * ROW_GAP;
    const collapsed = foldProjection?.collapsedTaskIds.has(bucket.taskId);
    const laneHeight = collapsed ? LANE_HEADER_HEIGHT : LANE_PADDING_TOP + contentHeight + LANE_PADDING_BOTTOM;
    const gridWidth = columnX[laneMaxCol]! - CANVAS_PAD + NODE_WIDTH + LANE_PADDING_X;
    const laneWidth = collapsed ? Math.max(COLLAPSED_LANE_WIDTH, gridWidth) : gridWidth;
    maxLaneWidth = Math.max(maxLaneWidth, laneWidth);
    const laneY = cursorY;
    cursorY += laneHeight + LANE_GAP;

    lanes.push({
      taskId: bucket.taskId,
      title: bucket.title,
      description: bucket.description,
      isVirtual: bucket.isVirtual,
      x: CANVAS_PAD,
      y: laneY,
      width: laneWidth,
      height: laneHeight,
      pointCount: bucket.pointCount,
      doneCount: bucket.doneCount,
      ...(collapsed && { collapsed, treeCount: foldProjection?.treeCountByTask.get(bucket.taskId), foldSummary: bucket.summary }),
    });

    const orderedNodes = [...bucket.points].sort((a, b) => {
      const colDiff = (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0);
      if (colDiff !== 0) return colDiff;
      return (rowByPoint.get(a.id) ?? 0) - (rowByPoint.get(b.id) ?? 0);
    });
    for (const point of orderedNodes) {
      const col = depth.get(point.id) ?? 0;
      const row = rowByPoint.get(point.id) ?? 0;
      const foldSummary = foldProjection?.nodeFoldSummaries.get(point.id);
      const node: LayoutNode = {
        point,
        ...(foldSummary && { foldSummary }),
        taskId: bucket.taskId,
        col,
        rowInCol: row,
        x: columnX[col]!,
        y: laneY + LANE_PADDING_TOP + row * (NODE_HEIGHT + ROW_GAP),
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
      };
      nodes.push(node);
      nodesById.set(point.id, node);
    }
  }

  // Index observed cross-session reads by (targetPointId => callerPointId)
  const crossByPair = new Map<string, CrossReadRecord[]>();
  for (const rec of crossReads) {
    if (rec.callerPointId === rec.targetPointId) continue;
    if (!nodesById.has(rec.callerPointId) || !nodesById.has(rec.targetPointId)) {
      continue;
    }
    const key = `${rec.targetPointId}=>${rec.callerPointId}`;
    const list = crossByPair.get(key);
    if (list) list.push(rec);
    else crossByPair.set(key, [rec]);
  }

  // ONE crisp structural edge per linked (fromPointId, toPointId) pair
  const layoutEdges: LayoutEdge[] = [];
  const links = projectedEdges.map(({ edge, proxyFor }) => ({
    id: edge.id,
    edge,
    from: nodesById.get(edge.fromPointId)!,
    to: nodesById.get(edge.toPointId)!,
    proxyFor,
  }));
  const badgedNodeIds = new Set<string>(archivedInputs.keys());
  for (const { from, to } of links) {
    if (from.taskId !== to.taskId && to.col <= from.col) {
      badgedNodeIds.add(from.point.id);
      badgedNodeIds.add(to.point.id);
    }
  }
  const routes = routeEdges(
    links.filter(l => l.to.col > l.from.col),
    nodes,
    lanes,
    columnX,
    badgedNodeIds.size ? badgedNodeIds : undefined,
  );
  for (const { edge, from, to, proxyFor } of links) {
    const pairKey = `${edge.fromPointId}=>${edge.toPointId}`;
    const routed = routes.get(edge.id);
    const crossTaskReturn = !routed && from.taskId !== to.taskId;
    layoutEdges.push({
      edge,
      path: routed ?? (crossTaskReturn ? buildCrossTaskReturnArc(from, to) : buildEdgePath(from, to)),
      crossReadCount: proxyFor ? 0 : crossByPair.get(pairKey)?.length ?? 0,
      ...(proxyFor && { proxyFor }),
      ...(crossTaskReturn ? { crossTaskReturn: true } : {}),
    });
  }

  // Unlinked dynamic cross-read arcs ONLY (rendered strictly on hover/selection of caller)
  const unlinkedCrossReadArcs: LayoutCrossReadArc[] = [];
  for (const [key, records] of crossByPair.entries()) {
    if (seenEdgePairs.has(key)) continue;
    const sorted = [...records].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    const latest = sorted[0]!;
    const fromNode = nodesById.get(latest.targetPointId)!;
    const toNode = nodesById.get(latest.callerPointId)!;
    const geom = buildCrossReadArcPath(fromNode, toNode);
    unlinkedCrossReadArcs.push({
      key,
      fromPointId: latest.targetPointId,
      toPointId: latest.callerPointId,
      count: sorted.length,
      latestLevel: latest.level,
      records: sorted,
      path: geom.path,
      midX: geom.midX,
      midY: geom.midY,
    });
  }

  const totalWidth = CANVAS_PAD * 2 + maxLaneWidth;
  const totalHeight = lanes.length > 0 ? cursorY - LANE_GAP + CANVAS_PAD : CANVAS_PAD * 2;

  return {
    nodes,
    nodesById,
    lanes,
    edges: layoutEdges,
    unlinkedCrossReadArcs,
    width: totalWidth,
    height: totalHeight,
  };
}
