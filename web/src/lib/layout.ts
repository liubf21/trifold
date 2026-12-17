import { tr } from './i18n.ts';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { HARNESS_NAMES } from '../../../shared/types.ts';
import type {
  CrossReadRecord,
  Edge,
  HarnessKind,
  HarnessStatus,
  ReasoningEffort,
  Point,
  PointStatus,
  Task,
} from '../../../shared/types.ts';

export const NODE_WIDTH = 276;
export const NODE_HEIGHT = 124;
export const COL_GAP = 88;
export const ROW_GAP = 24;
export const LANE_PADDING_X = 24;
export const LANE_PADDING_TOP = 46;
export const LANE_PADDING_BOTTOM = 22;
export const LANE_GAP = 24;
export const CANVAS_PAD = 40;

export interface LayoutNode {
  point: Point;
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
}

export interface LayoutEdge {
  edge: Edge;
  path: string;
  labelX: number;
  labelY: number;
  crossReadCount: number;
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
export function isPointLive(point: Point, liveRunIds: string[]): boolean {
  return Boolean(point.activeRunId && liveRunIds.includes(point.activeRunId));
}

// An early commit settles the Point before its process exits.
export function runningRunId(point: Point, liveRunIds: string[]): string | null {
  return point.status === 'running' && isPointLive(point, liveRunIds) ? point.activeRunId : null;
}

export function unfinishedInputs(pointId: string, edges: Edge[], points: Map<string, Point>) {
  return edges.filter(e => e.toPointId === pointId)
    .map(e => points.get(e.fromPointId))
    .flatMap(p => p && p.status !== 'done' ? [p.title] : []);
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

export function defaultModelLabel(
  kind: HarnessKind, info: HarnessStatus | undefined, effort: ReasoningEffort, preference: ReasoningEffort | null = null,
) {
  if (kind === 'dsh') return tr('由 dsh 配置');
  const model = info?.defaultModel;
  if (kind === 'cursor') return model || tr('自动（CLI 默认）');
  const label = model && (info.modelLabels?.[model] ?? model);
  if (preference) return label || tr('默认模型');
  return tr('默认 ({0}{1})', info?.defaultEffort ?? effort, label ? ' · ' + label : '');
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

export function isFutureHumanGate(point: Point, pointsById: Map<string, Point>, edges: Edge[]): boolean {
  return point.status === 'needs_human' && !isActiveHumanGate(point, pointsById, edges);
}

function buildEdgePath(from: LayoutNode, to: LayoutNode): {
  path: string;
  labelX: number;
  labelY: number;
} {
  const sameCol = Math.abs(from.x - to.x) < 4;
  const forward = to.x > from.x + 4;

  if (forward) {
    const x1 = from.x + from.width;
    const y1 = from.y + from.height / 2;
    const x2 = to.x;
    // Separate converging arrowheads without moving them onto the rounded corners.
    const inset = to.height / 3;
    const offset = Math.max(-inset, Math.min(inset, (from.y - to.y) / 10));
    const y2 = to.y + to.height / 2 + offset;
    const dx = Math.max(40, (x2 - x1) * 0.48);
    return {
      path: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
      labelX: (x1 + x2) / 2,
      labelY: (y1 + y2) / 2,
    };
  }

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
      return {
        path: `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`,
        labelX: x1 + 8,
        labelY: cy,
      };
    }

    // Distant vertical nodes in same column: route along right edge cleanly
    const rx = from.x + from.width;
    const ry1 = from.y + from.height / 2;
    const ry2 = to.y + to.height / 2;
    const offset = Math.min(64, Math.max(36, dist * 0.16));
    return {
      path: `M ${rx} ${ry1} C ${rx + offset} ${ry1}, ${rx + offset} ${ry2}, ${rx} ${ry2}`,
      labelX: rx + offset * 0.78,
      labelY: (ry1 + ry2) / 2,
    };
  }

  // Backward edge (e.g., layout fallback): smooth top arch
  const x1 = from.x + from.width * 0.5;
  const y1 = from.y;
  const x2 = to.x + to.width * 0.5;
  const y2 = to.y;
  const archY = Math.min(y1, y2) - Math.min(72, Math.max(38, Math.abs(x1 - x2) * 0.14));
  return {
    path: `M ${x1} ${y1} C ${x1} ${archY}, ${x2} ${archY}, ${x2} ${y2}`,
    labelX: (x1 + x2) / 2,
    labelY: archY + 8,
  };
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

/**
 * Deterministic topological layered DAG layout grouped into Task swimlanes.
 */
export function computeGraphLayout(
  tasks: Task[],
  points: Point[],
  edges: Edge[],
  crossReads: CrossReadRecord[],
  archivedInputs: ReadonlyMap<string, Point[]>,
): GraphLayout {
  const sortedTasks = [...tasks].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    return a.createdAt.localeCompare(b.createdAt);
  });

  const taskRank = new Map<string, number>();
  sortedTasks.forEach((t, idx) => taskRank.set(t.id, idx));

  const pointById = new Map(points.map((p) => [p.id, p]));
  const deterministicCompare = (a: Point, b: Point): number => {
    const ra = taskRank.get(a.taskId) ?? Number.MAX_SAFE_INTEGER;
    const rb = taskRank.get(b.taskId) ?? Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    const timeCmp = a.createdAt.localeCompare(b.createdAt);
    if (timeCmp !== 0) return timeCmp;
    return a.id.localeCompare(b.id);
  };

  // Compute topological depth (column index) using Kahn's algorithm on all directed edges
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const p of points) {
    inDegree.set(p.id, 0);
    outgoing.set(p.id, []);
  }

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

  for (const e of uniqueEdges) {
    outgoing.get(e.fromPointId)!.push(e.toPointId);
    inDegree.set(e.toPointId, (inDegree.get(e.toPointId) ?? 0) + 1);
  }

  const depth = new Map<string, number>();
  const queue = points.filter((p) => (inDegree.get(p.id) ?? 0) === 0);
  const visited = new Set<string>();

  for (const p of queue) {
    depth.set(p.id, 0);
  }

  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    const curDepth = depth.get(cur.id) ?? 0;

    for (const nextId of outgoing.get(cur.id) ?? []) {
      const nextDepth = Math.max(depth.get(nextId) ?? 0, curDepth + 1);
      depth.set(nextId, nextDepth);
      const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg <= 0) {
        const nextPoint = pointById.get(nextId);
        if (nextPoint) queue.push(nextPoint);
      }
    }
  }

  // Fallback for any nodes trapped in a cycle
  const remaining = points
    .filter((p) => !visited.has(p.id))
    .sort(deterministicCompare);
  for (const p of remaining) {
    if (!depth.has(p.id)) {
      depth.set(p.id, 0);
    }
  }

  let maxCol = 0;
  for (const d of depth.values()) {
    if (d > maxCol) maxCol = d;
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

  for (const p of [...points].sort(deterministicCompare)) {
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

  // Widen only the gutters with archived inputs, keeping columns aligned across lanes.
  const gutters = Array<number>(maxCol + 1).fill(COL_GAP);
  gutters[0] = LANE_PADDING_X;
  for (const [id, inputs] of archivedInputs) {
    const col = depth.get(id);
    if (col === undefined) continue;
    const badgeWidth = inputs.length > 1 ? 220 : 128;
    gutters[col] = Math.max(gutters[col], badgeWidth + LANE_PADDING_X);
  }
  let laneWidth = 0;
  const columnX = gutters.map(gap => {
    const x = CANVAS_PAD + laneWidth + gap;
    laneWidth += gap + NODE_WIDTH;
    return x;
  });
  laneWidth += LANE_PADDING_X;

  const nodes: LayoutNode[] = [];
  const nodesById = new Map<string, LayoutNode>();
  const lanes: LayoutLane[] = [];

  let cursorY = CANVAS_PAD;

  for (const bucket of laneBuckets) {
    // Group bucket points by topological column
    const cols = new Map<number, Point[]>();
    for (const p of bucket.points) {
      const col = depth.get(p.id) ?? 0;
      const list = cols.get(col);
      if (list) list.push(p);
      else cols.set(col, [p]);
    }

    let maxRowsInLane = 1;
    for (const list of cols.values()) {
      if (list.length > maxRowsInLane) maxRowsInLane = list.length;
    }

    const contentHeight =
      bucket.points.length === 0
        ? 64
        : maxRowsInLane * NODE_HEIGHT +
          Math.max(0, maxRowsInLane - 1) * ROW_GAP;
    const laneHeight = LANE_PADDING_TOP + contentHeight + LANE_PADDING_BOTTOM;

    lanes.push({
      taskId: bucket.taskId,
      title: bucket.title,
      description: bucket.description,
      isVirtual: bucket.isVirtual,
      x: CANVAS_PAD,
      y: cursorY,
      width: laneWidth,
      height: laneHeight,
      pointCount: bucket.points.length,
      doneCount: bucket.points.filter((p) => p.status === 'done').length,
    });

    for (const [col, list] of cols.entries()) {
      list.forEach((point, rowIdx) => {
        const x = columnX[col];
        const y =
          cursorY + LANE_PADDING_TOP + rowIdx * (NODE_HEIGHT + ROW_GAP);
        const node: LayoutNode = {
          point,
          taskId: bucket.taskId,
          col,
          rowInCol: rowIdx,
          x,
          y,
          width: NODE_WIDTH,
          height: NODE_HEIGHT,
        };
        nodes.push(node);
        nodesById.set(point.id, node);
      });
    }

    cursorY += laneHeight + LANE_GAP;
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
  for (const edge of uniqueEdges) {
    const from = nodesById.get(edge.fromPointId);
    const to = nodesById.get(edge.toPointId);
    if (!from || !to) continue;
    const geom = buildEdgePath(from, to);
    const pairKey = `${edge.fromPointId}=>${edge.toPointId}`;
    layoutEdges.push({
      edge,
      path: geom.path,
      labelX: geom.labelX,
      labelY: geom.labelY,
      crossReadCount: crossByPair.get(pairKey)?.length ?? 0,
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

  const totalWidth = CANVAS_PAD * 2 + laneWidth;
  const totalHeight = Math.max(360, cursorY - LANE_GAP + CANVAS_PAD);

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

export interface ViewportTransform {
  x: number;
  y: number;
  scale: number;
}

export const MIN_VIEWPORT_SCALE = 0.35;
export const MAX_VIEWPORT_SCALE = 1.8;
export const READABLE_MIN_SCALE = 0.85;

/**
 * Fit the graph or center a focus node within the unobstructed canvas area.
 * When a right-hand drawer overlays the canvas, keep the target clear of it
 * unless the remaining strip would be narrower than 200px (e.g. mobile).
 */
export function computeFitViewport({
  viewportWidth,
  viewportHeight,
  rightInset = 0,
  layoutWidth,
  layoutHeight,
  focusNode,
  mode = 'readable',
}: {
  viewportWidth: number;
  viewportHeight: number;
  rightInset?: number;
  layoutWidth: number;
  layoutHeight: number;
  focusNode?: Pick<LayoutNode, 'x' | 'y' | 'width' | 'height'>;
  mode?: 'readable' | 'overview';
}): ViewportTransform {
  const visibleW =
    rightInset > 0 && viewportWidth - rightInset >= 200
      ? viewportWidth - rightInset
      : viewportWidth;
  const pad = visibleW < 640 ? 8 : 16;
  const availW = Math.max(120, visibleW - pad * 2);
  const availH = Math.max(120, viewportHeight - pad * 2);
  // The world already includes CANVAS_PAD on each side of the lanes.
  const contentW = Math.max(1, layoutWidth - 2 * CANVAS_PAD);
  const contentH = Math.max(1, layoutHeight - 2 * CANVAS_PAD);
  const rawFitScale = Math.min(availW / contentW, availH / contentH);
  const floor = mode === 'overview' ? MIN_VIEWPORT_SCALE : READABLE_MIN_SCALE;
  const scale = Math.min(1, Math.max(floor, rawFitScale));

  const minX = visibleW - pad - (layoutWidth - CANVAS_PAD) * scale;
  const maxX = pad - CANVAS_PAD * scale;
  let x: number;
  if (contentW * scale <= availW) {
    x = Math.round((visibleW - layoutWidth * scale) / 2);
  } else if (focusNode) {
    const centered = visibleW / 2 - (focusNode.x + focusNode.width / 2) * scale;
    x = Math.round(Math.min(maxX, Math.max(minX, centered)));
  } else {
    x = Math.round(maxX);
  }

  const minY = viewportHeight - pad - (layoutHeight - CANVAS_PAD) * scale;
  const maxY = pad - CANVAS_PAD * scale;
  let y: number;
  if (contentH * scale <= availH) {
    y = Math.round(Math.max(maxY, Math.min(48, (viewportHeight - layoutHeight * scale) / 2)));
  } else if (focusNode) {
    const centered = viewportHeight * 0.42 - (focusNode.y + focusNode.height / 2) * scale;
    y = Math.round(Math.min(maxY, Math.max(minY, centered)));
  } else {
    y = Math.round(maxY);
  }

  return { x, y, scale };
}
