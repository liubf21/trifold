import { HarnessIcon } from './HarnessIcon.tsx';
import { ArchiveTaskButton, ArchivedInputBadge } from './TaskArchive.tsx';
import { language, tr } from '../lib/i18n.ts';
import { resolveModelChoice } from '../../../shared/types.ts';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  FoldHorizontal,
  FolderClosed,
  LockKeyhole,
  Minus,
  Plus,
  Scan,
  UnfoldHorizontal,
} from 'lucide-react';
import type {
  CrossReadRecord,
  Edge,
  HarnessStatus,
  GoalGraphSnapshot,
  Point,
  Task,
  TrifoldSettings,
} from '../../../shared/types.ts';
import type { PlanPreviewGraph } from '../lib/plan-preview.ts';
import {
  BADGE_CLEARANCE,
  CANVAS_PAD,
  LANE_HEADER_HEIGHT,
  LANE_PADDING_X,
  computeFocusLineage,
  type FocusLineage,
  computeGraphLayout,
  getHarnessShortName,
  modelName,
  runModel,
  runModelText,
  getStatusPresentation,
  isFutureHumanGate,
  isPointLive,
  runningRunId,
} from '../lib/layout.ts';
import {
  expandAll,
  foldAllTrees,
  resolveGraphFold,
  toggleNodeFold,
  toggleTaskFold,
  type FoldSummary,
  type GoalFoldState,
  type GraphDefaultFold,
} from '../lib/graph-fold.ts';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { inReach, shows, touches, zoomAt, hold, nearest, reveal, revealWithInput, type ViewportTransform } from '../lib/viewport.ts';
import { pointPreview } from './MarkdownView.tsx';
import { RunProgress } from './RunProgress.tsx';
import { StatusLabel } from './StatusIcon.tsx';

export interface SavedViewport extends ViewportTransform {
  paneLeft?: number;
  paneTop?: number;
}

interface GraphCanvasProps {
  goalId: string;
  harnesses?: HarnessStatus[];
  settings?: TrifoldSettings;
  viewports: React.RefObject<Map<string, SavedViewport>>;
  pointsById: Map<string, Point>;
  archivedInputs: Map<string, Point[]>;
  onArchiveTask: (id: string) => void;
  tasks: Task[];
  points: Point[];
  edges: Edge[];
  crossReads: CrossReadRecord[];
  liveRunIds: string[];
  runsByPoint: GoalGraphSnapshot['runsByPoint'];
  selectedPointId: string | null;
  focusedTaskId: string | null;
  foldState: GoalFoldState;
  defaultGraphFold: GraphDefaultFold;
  onUpdateFoldState: (updater: (prev: GoalFoldState) => GoalFoldState) => void;
  onSelectPoint: (pointId: string, tab?: 'overview' | 'session') => void;
  /** A click on the empty canvas, as opposed to a drag that pans it. */
  onClearSelection?: () => void;
  onOpenCreatePoint: (taskId?: string) => void;
  onContinuePoint: (point: Point) => void;
  /** A plan drawn on the graph before it is applied. */
  preview?: Pick<PlanPreviewGraph, 'added' | 'changed' | 'removed' | 'stale' | 'inputLost' | 'movedFrom' | 'changedTasks' | 'archivedTasks' | 'deletedTasks'> | null;
  /** Changes with each new plan preview; the view then moves to what the plan changes. */
  previewKey?: number;
}

/** Dots at fixed places on the canvas. Zooming out drops every other one, so they never crowd together. */
function dotStep(scale: number) {
  let step = DOT_STEP * scale;
  while (step < DOT_STEP * 0.75) step *= 2;
  return step;
}

function dots({ x, y, scale }: ViewportTransform) {
  const step = dotStep(scale);
  const ox = (((x - step / 2) % step) + step) % step - step;
  const oy = (((y - step / 2) % step) + step) % step - step;
  return { backgroundSize: `${step}px ${step}px`, transform: `translate(${ox}px, ${oy}px)` };
}
const DOT_STEP = 28;

/** Fitting a wide graph can go below the limit for zooming by hand. Zooming out stops there, and never jumps back in. */
const clampScale = (scale: number, from: number) => Math.min(MAX_SCALE, Math.max(Math.min(MIN_SCALE, from), scale));
const toCss = (view: ViewportTransform) => `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;

const UNFITTED_VIEW: ViewportTransform = { x: 24, y: 24, scale: 1 };
const MIN_SCALE = 0.35;
const MAX_SCALE = 1.8;
const READABLE_MIN_SCALE = 0.85;
const OPEN_WHOLE_SCALE = 0.6;
const splitView = matchMedia('(width >= 780px)');

interface CrossTaskReturnItem {
  edgeId: string;
  point: Point;
  taskTitle: string;
  above: boolean;
}

function CrossTaskReturnBadge({
  direction,
  items,
  active,
  dimmed,
  alignRight = false,
  onSelect,
  onHover,
}: {
  direction: 'in' | 'out';
  items: CrossTaskReturnItem[];
  active: boolean;
  dimmed: boolean;
  alignRight?: boolean;
  onSelect: (id: string) => void;
  onHover: (hovering: boolean) => void;
}) {
  const arrowFor = (above: boolean) =>
    direction === 'in' ? (above ? '↙' : '↖') : (above ? '↗' : '↘');
  const formatItem = (item: CrossTaskReturnItem) =>
    direction === 'in'
      ? tr('来自 {0} · {1}', item.taskTitle, item.point.title)
      : tr('前往 {0} · {1}', item.taskTitle, item.point.title);
  const style = alignRight ? { marginLeft: 'auto' } : undefined;

  if (items.length === 1) {
    const item = items[0]!;
    const label = formatItem(item);
    return (
      <button
        type="button"
        className="tf-badge tf-return-badge"
        data-active={active ? 'true' : 'false'}
        data-dimmed={dimmed ? 'true' : 'false'}
        style={style}
        title={label}
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          onSelect(item.point.id);
        }}
        onMouseEnter={() => onHover(true)}
        onMouseLeave={() => onHover(false)}
        onFocus={() => onHover(true)}
        onBlur={() => onHover(false)}
      >
        <span aria-hidden="true">{arrowFor(item.above)}</span>
        <span className="tf-clamp-1">{label}</span>
      </button>
    );
  }

  const allAbove = items.every((i) => i.above);
  const summary = direction === 'in'
    ? tr('跨任务上游 · {0}', items.length)
    : tr('跨任务下游 · {0}', items.length);
  return (
    <select
      className="tf-badge tf-return-badge"
      data-active={active ? 'true' : 'false'}
      data-dimmed={dimmed ? 'true' : 'false'}
      style={style}
      title={summary}
      aria-label={summary}
      value=""
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => e.target.value && onSelect(e.target.value)}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      onFocus={() => onHover(true)}
      onBlur={() => onHover(false)}
    >
      <option value="" disabled>{`${arrowFor(allAbove)} ${summary}`}</option>
      {items.map((item) => (
        <option key={item.edgeId} value={item.point.id}>
          {formatItem(item)}
        </option>
      ))}
    </select>
  );
}

type FoldPillTone = 'running' | 'needs_human' | 'failed' | 'stale';

function foldPillTone(summary: FoldSummary): FoldPillTone | undefined {
  if (summary.live > 0) return 'running';
  if (summary.needsHuman > 0) return 'needs_human';
  if (summary.failed > 0) return 'failed';
  if (summary.stale > 0) return 'stale';
  return undefined;
}

function foldPillDotClass(tone: FoldPillTone): string {
  switch (tone) {
    case 'running':
      return 'tf-dot tf-dot-running-live';
    case 'needs_human':
      return 'tf-dot tf-dot-needs_human';
    case 'failed':
      return 'tf-dot tf-dot-failed';
    case 'stale':
      return 'tf-dot tf-dot-stale';
  }
}

function formatFoldSummaryTooltip(summary: FoldSummary): string {
  const parts = [tr('展开后续 {0} 个探索点', summary.total)];
  if (summary.done > 0) parts.push(tr('{0} 已完成', summary.done));
  if (summary.live > 0) parts.push(tr('{0} 运行中', summary.live));
  if (summary.needsHuman > 0) parts.push(tr('{0} 待拍板', summary.needsHuman));
  if (summary.failed > 0) parts.push(tr('{0} 失败', summary.failed));
  if (summary.stale > 0) parts.push(tr('{0} 已过期', summary.stale));
  if (summary.pending > 0) parts.push(tr('{0} 待执行', summary.pending));
  return parts.join(' · ');
}

function edgeHighlightStyle(
  edge: Edge,
  focusLineage: FocusLineage | null,
): { stroke: string; marker: string; opacity: number } | null {
  if (!focusLineage || !focusLineage.highlightedEdgeIds.has(edge.id)) return null;
  if (focusLineage.readEdgeIds.has(edge.id)) {
    return { stroke: 'var(--color-link)', marker: 'url(#tf-arrow-xread)', opacity: 0.96 };
  }
  const isBlastEdge =
    (edge.fromPointId === focusLineage.activeId ||
      focusLineage.downstreamBlastIds.has(edge.fromPointId)) &&
    focusLineage.downstreamBlastIds.has(edge.toPointId);
  // Downstream keeps its own colour when the Point is selected too, so the two directions read apart.
  if (isBlastEdge) {
    return { stroke: 'var(--color-stale)', marker: 'url(#tf-arrow-blast)', opacity: 0.95 };
  }
  return { stroke: 'var(--color-accent)', marker: 'url(#tf-arrow-ink)', opacity: 1 };
}

export function GraphCanvas({
  goalId,
  harnesses,
  settings,
  viewports,
  pointsById,
  archivedInputs,
  onArchiveTask,
  tasks,
  points,
  edges,
  crossReads,
  liveRunIds,
  runsByPoint,
  selectedPointId,
  focusedTaskId,
  foldState,
  defaultGraphFold,
  onUpdateFoldState,
  onSelectPoint,
  onClearSelection,
  onOpenCreatePoint,
  onContinuePoint,
  preview,
  previewKey,
}: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const dotsRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef<HTMLSpanElement | null>(null);
  const viewRef = useRef<ViewportTransform>(UNFITTED_VIEW);
  const paneRectRef = useRef<DOMRect | null>(null);
  const animsRef = useRef<Animation[]>([]);
  const [fitted, setFitted] = useState(false);
  const panStartRef = useRef<{
    pointerId: number;
    clientX: number;
    clientY: number;
    originX: number;
    originY: number;
    dragged: boolean;
  } | null>(null);
  const [hoveredPointId, setHoveredPointId] = useState<string | null>(null);
  const foldAnchorRef = useRef<
    | { kind: 'point'; id: string }
    | { kind: 'lane'; id: string }
    | { kind: 'bulk' }
    | null
  >(null);
  // Coming back to a fitted graph is not picking a task again.
  const lastFocusedTaskRef = useRef<string | null>(viewports.current.get(goalId)?.whole ? focusedTaskId ?? null : null);

  const empty = points.length === 0 && tasks.length === 0;

  const foldProjection = useMemo(() => {
    const autoRevealPointIds = new Set<string>();
    const autoRevealTaskIds = new Set<string>();
    if (selectedPointId) autoRevealPointIds.add(selectedPointId);
    if (preview) {
      const taskIds = new Set(tasks.map((t) => t.id));
      for (const id of preview.added) {
        if (taskIds.has(id)) autoRevealTaskIds.add(id);
        else autoRevealPointIds.add(id);
      }
      for (const id of preview.changed) autoRevealPointIds.add(id);
      for (const id of preview.removed) autoRevealPointIds.add(id);
      for (const id of preview.stale) autoRevealPointIds.add(id);
      for (const id of preview.inputLost) autoRevealPointIds.add(id);
      for (const id of preview.movedFrom.keys()) autoRevealPointIds.add(id);
      for (const id of preview.changedTasks) autoRevealTaskIds.add(id);
      for (const id of preview.archivedTasks) autoRevealTaskIds.add(id);
      for (const id of preview.deletedTasks) autoRevealTaskIds.add(id);
    }
    return resolveGraphFold(tasks, points, edges, liveRunIds, foldState, defaultGraphFold, {
      autoRevealPointIds: autoRevealPointIds.size ? autoRevealPointIds : undefined,
      autoRevealTaskIds: autoRevealTaskIds.size ? autoRevealTaskIds : undefined,
      pointsById,
    });
  }, [tasks, points, edges, liveRunIds, foldState, defaultGraphFold, selectedPointId, preview, pointsById]);

  const handleToggleNodeFold = useCallback((pointId: string) => {
    foldAnchorRef.current = { kind: 'point', id: pointId };
    // The clicked pill or collapse button unmounts on toggle, so its mouseLeave/blur never fires.
    setHoveredPointId((cur) => (cur === pointId ? null : cur));
    onUpdateFoldState((prev) => toggleNodeFold(prev, pointId, foldProjection));
  }, [foldProjection, onUpdateFoldState]);

  const handleToggleTaskFold = useCallback((taskId: string) => {
    foldAnchorRef.current = { kind: 'lane', id: taskId };
    setHoveredPointId((cur) => (cur && pointsById.get(cur)?.taskId === taskId ? null : cur));
    onUpdateFoldState((prev) => toggleTaskFold(prev, taskId));
  }, [onUpdateFoldState, pointsById]);

  const handleBulkFold = useCallback((expand: boolean) => {
    foldAnchorRef.current = { kind: 'bulk' };
    setHoveredPointId(null);
    onUpdateFoldState((prev) => (expand ? expandAll() : foldAllTrees(prev)));
  }, [onUpdateFoldState]);

  const layout = useMemo(
    () => computeGraphLayout(tasks, points, edges, crossReads, archivedInputs, foldProjection),
    [tasks, points, edges, crossReads, archivedInputs, foldProjection, language()],
  );

  const previews = useMemo(() => {
    const map = new Map<string, string>();
    for (const { point } of layout.nodes) {
      map.set(point.id, pointPreview(point, runsByPoint[point.id]?.[0]));
    }
    return map;
  }, [layout.nodes, runsByPoint]);

  const harnessesByKind = useMemo(
    () => new Map(harnesses?.map((h) => [h.kind, h])),
    [harnesses],
  );
  // Worked out here, not per card in the render: hovering and panning render every card again.
  const models = useMemo(() => new Map(layout.nodes.map(({ point }) => {
    const info = harnessesByKind.get(point.harness);
    const run = runsByPoint[point.id]?.[0];
    if (run) {
      const ranOn = harnessesByKind.get(run.harness);
      const used = runModel(run, ranOn);
      const text = runModelText(run, ranOn);
      const effort = point.effort && used.effort;
      return [point.id, { text, short: effort ? used.model : text, effort }];
    }
    if (!info || !settings) return [point.id, { text: point.model ?? '', short: point.model, effort: null }];
    const choice = resolveModelChoice(point.harness, info, settings, point);
    const name = choice.model ? modelName(info, choice.model) : tr('未读取到模型');
    return [point.id, {
      text: [name, choice.effort].filter(Boolean).join(' · '), short: name, effort: point.effort && choice.effort,
    }];
  })), [layout.nodes, runsByPoint, harnessesByKind, settings, language()]);

  // Map callerPointId -> count of distinct target points read
  const crossReadsByCaller = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const cr of crossReads) {
      if (cr.callerPointId === cr.targetPointId) continue;
      let set = map.get(cr.callerPointId);
      if (!set) {
        set = new Set();
        map.set(cr.callerPointId, set);
      }
      set.add(cr.targetPointId);
    }
    return map;
  }, [crossReads]);

  const activePointId = hoveredPointId ?? selectedPointId;
  const isHoverFocus = hoveredPointId !== null;

  const focusLineage = useMemo(() => {
    if (!activePointId) return null;
    return computeFocusLineage(
      activePointId,
      layout.edges,
      layout.unlinkedCrossReadArcs,
    );
  }, [activePointId, layout.edges, layout.unlinkedCrossReadArcs]);

  const crossTaskReturns = useMemo(() => {
    const laneTitles = new Map(layout.lanes.map((l) => [l.taskId, l.title]));
    const inputs = new Map<string, CrossTaskReturnItem[]>();
    const outputs = new Map<string, CrossTaskReturnItem[]>();
    for (const le of layout.edges) {
      if (!le.crossTaskReturn) continue;
      const from = layout.nodesById.get(le.edge.fromPointId);
      const to = layout.nodesById.get(le.edge.toPointId);
      if (!from || !to) continue;
      const fromAbove = from.y <= to.y;
      const inItem: CrossTaskReturnItem = {
        edgeId: le.edge.id,
        point: from.point,
        taskTitle: laneTitles.get(from.taskId) ?? '',
        above: fromAbove,
      };
      const inList = inputs.get(to.point.id);
      if (inList) inList.push(inItem);
      else inputs.set(to.point.id, [inItem]);

      const outItem: CrossTaskReturnItem = {
        edgeId: le.edge.id,
        point: to.point,
        taskTitle: laneTitles.get(to.taskId) ?? '',
        above: !fromAbove,
      };
      const outList = outputs.get(from.point.id);
      if (outList) outList.push(outItem);
      else outputs.set(from.point.id, [outItem]);
    }
    return { inputs, outputs };
  }, [layout.edges, layout.lanes, layout.nodesById]);

  const fitFor = useCallback(
    (mode: 'readable' | 'overview', rect: DOMRect): ViewportTransform => {
      const pad = rect.width < 640 ? 8 : 16;
      const availW = Math.max(1, rect.width - pad * 2);
      // Keep the last row clear of the zoom controls.
      const availH = Math.max(1, rect.height - pad - 60);
      // The world already includes CANVAS_PAD on each side of the lanes.
      const contentW = Math.max(1, layout.width - 2 * CANVAS_PAD);
      const contentH = Math.max(1, layout.height - 2 * CANVAS_PAD);
      const all = Math.min(1, availW / contentW, availH / contentH);
      // A Goal opens on its whole graph, unless that would be too small to read.
      const scale = mode === 'overview' || all >= OPEN_WHOLE_SCALE ? all : READABLE_MIN_SCALE;

      const focusNode =
        mode === 'readable'
          ? (selectedPointId ? layout.nodesById.get(selectedPointId) : undefined) ??
            layout.nodes.find((n) => isPointLive(n.point, liveRunIds)) ??
            layout.nodes.find((n) => isActiveHumanGate(n.point, pointsById, edges)) ??
            layout.nodes.find((n) => n.point.status === 'failed' || n.point.status === 'stale')
          : undefined;

      // In the middle where there is room. Otherwise from the top left.
      const place = (content: number, avail: number) => pad - CANVAS_PAD * scale + Math.max(0, avail - content * scale) / 2;
      const start = { x: place(contentW, availW), y: place(contentH, availH), scale };
      if (mode === 'overview') return { ...start, whole: true };
      if (!focusNode || scale <= all) return start;
      // Put that point in the middle, without showing empty space past the edge of the graph.
      const centre = (at: number, size: number, from: number, content: number, avail: number) =>
        Math.min(from, Math.max(from + Math.min(0, avail - content * scale), pad + avail / 2 - (at + size / 2) * scale));
      return reveal({
        x: centre(focusNode.x, focusNode.width, start.x, contentW, availW),
        y: centre(focusNode.y, focusNode.height, start.y, contentH, availH), scale,
      }, focusNode, rect);
    },
    [layout.width, layout.height, layout.nodes, layout.nodesById, selectedPointId, liveRunIds, pointsById, edges],
  );

  // A trackpad keeps sending wheel events after the fingers lift. They belong to the old view.
  const lastWheel = useRef(0);
  const ignoreWheel = useRef(false);
  // A pan made only to uncover the selected card, and where the reader was before it.
  const detour = useRef<{ view: ViewportTransform; home: ViewportTransform } | null>(null);
  const cancelAnimations = useCallback(() => {
    for (const anim of animsRef.current) anim.cancel();
    animsRef.current = [];
  }, []);
  useEffect(() => cancelAnimations, [cancelAnimations]);

  // Apply viewport transforms directly to the DOM so pan/zoom/resize never re-render every card.
  const applyTransform = useCallback((next: ViewportTransform) => {
    viewRef.current = next;
    const cached = detour.current?.view === next ? detour.current.home : next;
    const rect = paneRectRef.current;
    viewports.current.set(goalId, rect ? { ...cached, paneLeft: rect.left, paneTop: rect.top } : cached);
    const world = worldRef.current;
    if (world) {
      world.style.transform = toCss(next);
      const far = String(next.scale < 0.8);
      if (world.dataset.far !== far) world.dataset.far = far;
      const tiny = String(next.scale < 0.5);
      if (world.dataset.tiny !== tiny) world.dataset.tiny = tiny;
    }
    const dotsEl = dotsRef.current;
    if (dotsEl) {
      const bg = dots(next);
      if (dotsEl.style.backgroundSize !== bg.backgroundSize) dotsEl.style.backgroundSize = bg.backgroundSize;
      dotsEl.style.transform = bg.transform;
    }
    const zoomEl = zoomRef.current;
    if (zoomEl) {
      const text = `${Math.round(next.scale * 100)}%`;
      if (zoomEl.textContent !== text) zoomEl.textContent = text;
    }
  }, [goalId, viewports]);

  const updateTransform = useCallback((
    nextOrFn: ViewportTransform | ((prev: ViewportTransform) => ViewportTransform),
  ) => {
    const prev = viewRef.current;
    const next = typeof nextOrFn === 'function' ? nextOrFn(prev) : nextOrFn;
    if (next === prev) return;
    applyTransform(next);
    if (prev === UNFITTED_VIEW) setFitted(true);
  }, [applyTransform]);

  const fitView = useCallback((mode: 'readable' | 'overview' = 'readable') => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return;
    paneRectRef.current = rect;
    ignoreWheel.current = true;
    cancelAnimations();
    updateTransform(fitFor(mode, rect));
  }, [fitFor, cancelAnimations, updateTransform]);

  const worldSize = useRef(layout);
  worldSize.current = layout;
  const lanesRef = useRef(layout.lanes);
  lanesRef.current = layout.lanes;

  // The canvas remounts on Goal switches. Restore before paint, fitting only on first visit.
  useLayoutEffect(() => {
    if (empty) return;
    if (viewRef.current !== UNFITTED_VIEW) {
      applyTransform(viewRef.current);
      return;
    }
    const saved = viewports.current.get(goalId);
    // The pane may have shifted (e.g. sidebar or viewbar wrapped) while another view was open.
    if (saved && !saved.whole) {
      const rect = containerRef.current?.getBoundingClientRect();
      const { paneLeft, paneTop, ...view } = saved;
      const moved = rect?.width && paneLeft !== undefined && paneTop !== undefined
        ? hold(view, { left: paneLeft, top: paneTop }, rect)
        : view;
      const restored = rect?.width && moved !== view ? inReach(moved, worldSize.current, rect) : moved;
      if (rect?.width) paneRectRef.current = rect;
      updateTransform(restored);
    } else fitView(saved ? 'overview' : 'readable');
  }, [goalId, empty, viewports, applyTransform, updateTransform, fitView]);

  const settled = useRef<{
    pane: DOMRect; layout: typeof layout; selected: string | null; beside: boolean;
    view: ViewportTransform; pushed: number; covered: boolean;
  } | null>(null);

  // Tab makes the browser scroll this clipped box to the focused card. Keep one source of truth for the position.
  const absorbScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el || (!el.scrollLeft && !el.scrollTop)) return;
    const { scrollLeft, scrollTop } = el;
    cancelAnimations();
    updateTransform(prev => ({ x: prev.x - scrollLeft, y: prev.y - scrollTop, scale: prev.scale }));
    el.scrollTo(0, 0);
  }, [cancelAnimations, updateTransform]);

  // Opening a panel, resizing the window or adding a card must not move what the reader is looking at.
  const settle = useCallback((animate = true) => {
    // Focus can scroll the box before its scroll event arrives; count that scroll first.
    absorbScroll();
    const el = containerRef.current;
    const pane = el?.getBoundingClientRect();
    const view = viewRef.current;
    if (!el || !pane?.width) return;
    paneRectRef.current = pane;
    if (view === UNFITTED_VIEW) return;
    const last = settled.current;
    const beside = splitView.matches;
    // A card deleted elsewhere stays in selectedPointId, but its panel is gone.
    const node = selectedPointId ? layout.nodesById.get(selectedPointId) : undefined;
    const selectedId = node?.point.id ?? null;
    el.parentElement!.inert = !!node && !beside;

    const selectionChanged = selectedId !== (last?.selected ?? null);
    const layoutChanged = !!last && last.layout !== layout;
    const foldAnchor = layoutChanged ? foldAnchorRef.current : null;
    if (layoutChanged) foldAnchorRef.current = null;
    const before = last?.selected ? last.layout.nodesById.get(last.selected) : undefined;
    const wasVisible = !!last && !!before && reveal(view, before, last.pane) === view;
    let anchorBefore: { x: number; y: number } | undefined;
    let anchorAfter: { x: number; y: number } | undefined;
    if (layoutChanged) {
      if (foldAnchor?.kind === 'point') {
        anchorBefore = last.layout.nodesById.get(foldAnchor.id);
        anchorAfter = layout.nodesById.get(foldAnchor.id);
      } else if (foldAnchor?.kind === 'lane') {
        anchorBefore = last.layout.lanes.find((l) => l.taskId === foldAnchor.id);
        anchorAfter = layout.lanes.find((l) => l.taskId === foldAnchor.id);
      }
      if (!anchorBefore || !anchorAfter) {
        const nodeAnchor = before && layout.nodesById.has(before.point.id)
          ? before
          : nearest(view, last.pane, last.layout.nodes.filter(n => touches(view, n, last.pane)), id => layout.nodesById.has(id));
        anchorBefore = nodeAnchor;
        anchorAfter = nodeAnchor && layout.nodesById.get(nodeAnchor.point.id);
      }
    }
    const explicitFoldAnchor = Boolean((foldAnchor?.kind === 'point' || foldAnchor?.kind === 'lane') && anchorBefore && anchorAfter);
    const held = (v: ViewportTransform) =>
      last ? hold(v, last.pane, pane, anchorBefore, anchorAfter) : v;

    // A sidebar that appears would cover the first column. Push the graph clear of it, and take exactly that push
    // back when the sidebar leaves the layout, unless the reader has moved the graph since.
    const selected = beside ? node : undefined;
    const restore = detour.current?.view === view && !(selectionChanged && last?.selected && selectedId)
      ? detour.current.home : undefined;
    let push = 0;
    let pushed = last?.view === view ? last.pushed : 0;
    let covered = last?.view === view ? last.covered : false;
    if (last && pane.left > last.pane.left) {
      // On close, protect the original first column unless it was already off screen before collapse.
      const origin = selected ? view : restore ?? view;
      const edge = (CANVAS_PAD + LANE_PADDING_X) * origin.scale;
      if (!covered && origin.x + edge >= 0 && held(origin).x + edge < 0) pushed = push = origin.x - held(origin).x;
      covered = false;
    } else if (last && pane.left === 0 && last.pane.left > 0) {
      const origin = restore ?? view;
      covered = origin.x + (CANVAS_PAD + LANE_PADDING_X) * origin.scale < 0;
      push = -pushed;
      pushed = 0;
    }
    const moved = (v: ViewportTransform) => (push ? { ...held(v), x: held(v).x + push } : held(v));
    // Closing the panel undoes the detour. Panning by hand or moving on to another card makes it permanent.
    const shown = moved(view);
    let home = restore && moved(restore);
    let next = shown;
    if (!selected) {
      next = home ?? shown;
      home = undefined;
    } else if (!explicitFoldAnchor && (selectionChanged || wasVisible || !last?.beside)) {
      if (last && !last.selected && !view.whole) {
        const inputs = layout.edges
          .filter(({ edge }) => edge.toPointId === selectedId)
          .map(({ edge }) => layout.nodesById.get(edge.fromPointId)!);
        next = revealWithInput(shown, selected, pane, inputs);
      } else {
        next = reveal(shown, selected, pane);
      }
      if (next !== shown) home ??= shown;
    }
    // Whoever asked for the whole graph keeps seeing it while panels open and close and Points come and go.
    if (view.whole && !explicitFoldAnchor && last && (pane.width !== last.pane.width || pane.height !== last.pane.height || layout !== last.layout)) {
      next = fitFor('overview', pane);
      home = undefined;
    } else if (explicitFoldAnchor && next.whole) {
      next = { x: next.x, y: next.y, scale: next.scale };
    }
    // The first Points of an empty Goal.
    if (last && !last.layout.nodes.length && layout.nodes.length) next = fitFor('readable', pane);
    // Whatever the reader was looking at may be gone, for example with an archived Task or returning sidebar.
    if (last && (layout !== last.layout || pane.left !== last.pane.left)) next = inReach(next, layout, pane);
    detour.current = home ? { view: next, home } : null;
    settled.current = { pane, layout, selected: selectedId, beside, view: next, pushed, covered };
    viewports.current.set(goalId, { ...(home ?? next), paneLeft: pane.left, paneTop: pane.top });
    if (next === view) return;
    cancelAnimations();
    applyTransform(next);
    if (animate && (selectionChanged || next.scale !== view.scale || (foldAnchor?.kind === 'bulk' && next !== shown)) && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const glide = { duration: 180, easing: 'ease-out' };
      const worldAnim = worldRef.current?.animate([{ transform: toCss(shown) }, { transform: toCss(next) }], glide);
      const dotsAnim = dotsRef.current?.animate([dots(shown), dots(next)], glide);
      if (worldAnim) animsRef.current.push(worldAnim);
      if (dotsAnim) animsRef.current.push(dotsAnim);
    }
  }, [goalId, viewports, layout, selectedPointId, fitFor, cancelAnimations, applyTransform, absorbScroll]);

  // A new plan preview: show the whole graph when that is readable, otherwise the cards the plan touches.
  useEffect(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (previewKey === undefined || !preview || !rect?.width) return;
    const whole = fitFor('overview', rect);
    const hit = layout.nodes.filter(({ point: p }) => preview.added.has(p.id) || preview.changed.has(p.id) || preview.removed.has(p.id)
      || preview.movedFrom.has(p.id) || preview.stale.has(p.id) || preview.inputLost.has(p.id));
    let next = whole;
    if (whole.scale < OPEN_WHOLE_SCALE && hit.length) {
      const pad = 48;
      const left = Math.min(...hit.map(n => n.x)), top = Math.min(...hit.map(n => n.y));
      const w = Math.max(...hit.map(n => n.x + n.width)) - left, h = Math.max(...hit.map(n => n.y + n.height)) - top;
      const availW = Math.max(1, rect.width - 2 * pad), availH = Math.max(1, rect.height - pad - 60);
      // No closer than the readable size, so the cards around the changes stay in the picture.
      const fit = Math.min(READABLE_MIN_SCALE, availW / w, availH / h);
      // Changes too far apart to read together: start at the first one, at the smallest size that still reads.
      const scale = Math.max(OPEN_WHOLE_SCALE, fit);
      const [bx, by, bw, bh] = fit < scale ? [hit[0].x, hit[0].y, hit[0].width, hit[0].height] : [left, top, w, h];
      next = inReach({ x: pad + (availW - bw * scale) / 2 - bx * scale, y: pad + (availH - bh * scale) / 2 - by * scale, scale }, layout, rect);
    }
    cancelAnimations();
    updateTransform(next);
    // Only a new plan moves the view; adjusting one leaves it where the reader put it.
  }, [previewKey]);

  // The browser cannot scroll back past zero, so a card left of or above the pane needs a pan of its own.
  const revealFocused = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const id = e.key === 'Tab' && (e.target as HTMLElement).closest<HTMLElement>('[data-point-id]')?.dataset.pointId;
    const node = id && layout.nodesById.get(id);
    if (!node) return;
    absorbScroll();
    const pane = e.currentTarget.getBoundingClientRect();
    paneRectRef.current = pane;
    updateTransform(prev => reveal(prev, node, pane));
  };

  useLayoutEffect(() => {
    settle(true);
  }, [settle, fitted]);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // Before paint, without gliding on every resize pixel.
    const settleNow = () => settle(false);
    const observer = new ResizeObserver(settleNow);
    observer.observe(el);
    // Crossing this can leave the pane exactly as large as it was.
    splitView.addEventListener('change', settleNow);
    return () => {
      observer.disconnect();
      splitView.removeEventListener('change', settleNow);
    };
  }, [settle]);

  // Pan to focused task swimlane only when the user actively picks a new task in Sidebar.
  useEffect(() => {
    if (!focusedTaskId) {
      lastFocusedTaskRef.current = null;
      return;
    }
    if (lastFocusedTaskRef.current === focusedTaskId) return;
    lastFocusedTaskRef.current = focusedTaskId;
    const lane = lanesRef.current.find((l) => l.taskId === focusedTaskId);
    const el = containerRef.current;
    if (!lane || !el) return;
    const rect = el.getBoundingClientRect();
    paneRectRef.current = rect;
    cancelAnimations();
    // A box wider than the pane shows its start.
    updateTransform((prev) => ({
      scale: prev.scale,
      x: Math.max(40, (rect.width - lane.width * prev.scale) / 2) - lane.x * prev.scale,
      y: Math.min(24, rect.height * 0.25 - lane.y * prev.scale),
    }));
  }, [focusedTaskId, cancelAnimations, updateTransform]);

  // Non-passive native wheel listener so pinch/Ctrl+wheel zooms canvas without zooming the browser page
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      ignoreWheel.current &&= e.timeStamp - lastWheel.current < 120;
      lastWheel.current = e.timeStamp;
      if (ignoreWheel.current) return;
      const rect = paneRectRef.current ?? el.getBoundingClientRect();
      paneRectRef.current = rect;
      cancelAnimations();
      if (e.ctrlKey || e.metaKey) {
        const pointerX = e.clientX - rect.left;
        const pointerY = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.09 : 0.91;
        updateTransform((prev) => inReach(zoomAt(prev, clampScale(prev.scale * factor, prev.scale), pointerX, pointerY), worldSize.current, rect));
      } else {
        updateTransform((prev) => inReach({ x: prev.x - e.deltaX, y: prev.y - e.deltaY, scale: prev.scale }, worldSize.current, rect));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [empty, cancelAnimations, updateTransform]);

  // Zoom around the selected card while it is on screen, otherwise around the middle.
  const zoomBy = (factor: number) => {
    const pane = containerRef.current?.getBoundingClientRect();
    if (!pane) return;
    paneRectRef.current = pane;
    cancelAnimations();
    const node = selectedPointId ? layout.nodesById.get(selectedPointId) : undefined;
    updateTransform((prev) => {
      const scale = clampScale(prev.scale * factor, prev.scale);
      if (!node || !shows(prev, node, pane)) {
        return inReach(zoomAt(prev, scale, pane.width / 2, pane.height / 2), layout, pane);
      }
      const x = prev.x + (node.x + node.width / 2) * prev.scale;
      const y = prev.y + (node.y + node.height / 2) * prev.scale;
      return reveal(zoomAt(prev, scale, x, y), node, pane);
    });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Only initiate canvas pan when pressing on background/lane surface, not interactive controls
    const target = e.target as HTMLElement;
    if (target.closest('button, a, input, select, textarea')) return;
    if (e.button !== 0 && e.button !== 1) return;
    paneRectRef.current = e.currentTarget.getBoundingClientRect();
    cancelAnimations();
    panStartRef.current = {
      pointerId: e.pointerId,
      clientX: e.clientX,
      clientY: e.clientY,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
      dragged: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = panStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    const dx = e.clientX - start.clientX;
    const dy = e.clientY - start.clientY;
    if (!start.dragged) {
      if (Math.hypot(dx, dy) < 3) return;
      start.dragged = true;
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.dataset.panning = 'true';
    }
    const pane = paneRectRef.current ?? e.currentTarget.getBoundingClientRect();
    paneRectRef.current = pane;
    updateTransform((prev) => inReach({ x: start.originX + dx, y: start.originY + dy, scale: prev.scale }, layout, pane));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = panStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    panStartRef.current = null;
    e.currentTarget.dataset.panning = 'false';
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!start.dragged && e.button === 0 && Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) < 4) onClearSelection?.();
  };

  if (empty) {
    return (
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 32,
          background: 'var(--color-canvas)',
        }}
      >
        <div
          style={{
            maxWidth: 420,
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <p
            style={{
              margin: 0,
              fontSize: 'var(--text-lead)',
              fontWeight: 600,
              color: 'var(--color-ink)',
            }}
          >
            {tr('你想先完成什么？')}
          </p>
          <button
            type="button"
            className="tf-btn tf-btn-primary"
            onClick={() => onOpenCreatePoint()}
          >
            <Plus size={14} />
            <span>{tr('自己写第一步（新建点）')}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="tf-canvas">
    <div
      ref={containerRef}
      className="tf-canvas-viewport"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onLostPointerCapture={handlePointerUp}
      onScroll={absorbScroll}
      onKeyUp={revealFocused}
      aria-label={tr('探索点关系图谱画布')}
    >
      {/* Transformed World Plane */}
      <div
        ref={worldRef}
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          zIndex: 1,
          width: layout.width,
          height: layout.height,
          transformOrigin: '0 0',
          willChange: 'transform',
        }}
      >
        {/* 0. Arrowheads */}
        <svg width={0} height={0} style={{ position: 'absolute' }} aria-hidden="true">
          <defs>
            <marker
              id="tf-arrow-default"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="5.5"
              markerHeight="5.5"
              orient="auto-start-reverse"
            >
              <path d="M 2 1.5 L 8 5 L 2 8.5" fill="none" stroke="var(--color-edge)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </marker>
            <marker
              id="tf-arrow-ink"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 2 1.5 L 8 5 L 2 8.5" fill="none" stroke="var(--color-accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </marker>
            <marker
              id="tf-arrow-blast"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 2 1.5 L 8 5 L 2 8.5" fill="none" stroke="var(--color-stale)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </marker>
            <marker
              id="tf-arrow-xread"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 2 1.5 L 8 5 L 2 8.5" fill="none" stroke="var(--color-link)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </marker>
          </defs>
        </svg>

        {/* 1. Task Swimlanes */}
        {layout.lanes.map((lane) => {
          const isFocused = focusedTaskId === lane.taskId;
          const isCollapsed = Boolean(lane.collapsed);
          const canCollapseLane = !lane.isVirtual && lane.pointCount > 0;
          const summary = lane.foldSummary;
          const hasLaneSignals = isCollapsed && summary && (summary.live > 0 || summary.needsHuman > 0 || summary.failed > 0 || summary.stale > 0);
          const lanePreview = preview?.added.has(lane.taskId) ? 'new' : preview?.deletedTasks.has(lane.taskId) ? 'deleted' : preview?.archivedTasks.has(lane.taskId) ? 'archived'
            : preview?.changedTasks.has(lane.taskId) ? 'changed' : undefined;
          return (
            <div
              key={lane.taskId}
              className="tf-lane"
              data-focused={isFocused ? 'true' : 'false'}
              data-collapsed={isCollapsed ? 'true' : 'false'}
              data-preview={lanePreview}
              style={{
                left: lane.x,
                top: lane.y,
                width: lane.width,
                height: lane.height,
              }}
            >
              <div
                className="tf-lane-header"
                style={{ height: LANE_HEADER_HEIGHT }}
                onDoubleClick={(e) => {
                  if (!canCollapseLane) return;
                  if ((e.target as HTMLElement).closest('button, a, input, select')) return;
                  e.stopPropagation();
                  handleToggleTaskFold(lane.taskId);
                }}
              >
                {canCollapseLane && (
                  <button
                    type="button"
                    className="tf-icon-btn tf-lane-fold-btn"
                    aria-expanded={!isCollapsed}
                    aria-label={isCollapsed ? tr('展开任务泳道「{0}」', lane.title) : tr('折叠任务泳道「{0}」', lane.title)}
                    title={isCollapsed ? tr('展开任务泳道「{0}」', lane.title) : tr('折叠任务泳道「{0}」', lane.title)}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleToggleTaskFold(lane.taskId);
                    }}
                  >
                    {isCollapsed ? <ChevronRight size={15} aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
                  </button>
                )}
                <FolderClosed size={17} aria-hidden="true" />
                <span className="tf-lane-title tf-clamp-1" title={lane.title}>{lane.title}</span>
                {lanePreview && (
                  <span className="tf-lane-preview">
                    {lanePreview === 'new' ? tr('新任务') : lanePreview === 'deleted' ? tr('将删除，不能恢复') : lanePreview === 'archived' ? tr('将归档') : tr('有改动')}
                  </span>
                )}
                <span className="tf-lane-count tf-tabular">{lane.doneCount}/{lane.pointCount}</span>
                {isCollapsed && (lane.treeCount ?? 0) > 1 && (
                  <span className="tf-lane-count tf-tabular">· {tr('{0} 棵树', lane.treeCount!)}</span>
                )}
                {hasLaneSignals && summary && (
                  <span className="tf-lane-signals">
                    {summary.live > 0 && (
                      <span className="tf-lane-signal tf-tabular" data-tone="running" title={tr('{0} 运行中', summary.live)}>
                        <span className="tf-dot tf-dot-running-live" aria-hidden="true" />
                        <span>{summary.live}</span>
                      </span>
                    )}
                    {summary.needsHuman > 0 && (
                      <span className="tf-lane-signal tf-tabular" data-tone="needs_human" title={tr('{0} 待拍板', summary.needsHuman)}>
                        <span className="tf-dot tf-dot-needs_human" aria-hidden="true" />
                        <span>{summary.needsHuman}</span>
                      </span>
                    )}
                    {summary.failed > 0 && (
                      <span className="tf-lane-signal tf-tabular" data-tone="failed" title={tr('{0} 失败', summary.failed)}>
                        <span className="tf-dot tf-dot-failed" aria-hidden="true" />
                        <span>{summary.failed}</span>
                      </span>
                    )}
                    {summary.stale > 0 && (
                      <span className="tf-lane-signal tf-tabular" data-tone="stale" title={tr('{0} 已过期', summary.stale)}>
                        <span className="tf-dot tf-dot-stale" aria-hidden="true" />
                        <span>{summary.stale}</span>
                      </span>
                    )}
                  </span>
                )}
                {!isCollapsed && lane.description && <span className="tf-lane-count tf-clamp-1">· {lane.description}</span>}
                {!lane.isVirtual && (
                  <ArchiveTaskButton taskId={lane.taskId} title={lane.title} onArchive={onArchiveTask} />
                )}
                {!lane.isVirtual && lane.pointCount > 0 && (
                  <button
                    type="button"
                    className="tf-icon-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenCreatePoint(lane.taskId);
                    }}
                    aria-label={tr('在 {0} 中新增探索点', lane.title)}
                    title={tr('在此任务下新建探索点')}
                  >
                    <Plus size={17} />
                  </button>
                )}
              </div>

              {!isCollapsed && lane.pointCount === 0 && (
                <div
                  style={{
                    flex: 1,
                    display: 'flex',
                    alignItems: 'center',
                    padding: '0 24px',
                    justifyContent: points.length ? 'flex-start' : 'center',
                  }}
                >
                  <button
                    type="button"
                    className="tf-btn"
                    onClick={() => onOpenCreatePoint(lane.taskId)}
                    aria-label={tr('在 {0} 中新增探索点', lane.title)}
                  >
                    <Plus size={14} />
                    {tr('自己写第一步（新建点）')}
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {/* 2. Every edge, above the Task boxes and below their titles and the Point cards */}
        <svg
          width={layout.width}
          height={layout.height}
          shapeRendering="geometricPrecision"
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 2,
            pointerEvents: 'none',
            overflow: 'visible',
          }}
        >
          {/* Keep base paths in stable DOM order; draw highlighted edges on top in a separate group. */}
          {(() => {
            const raised: ReactNode[] = [];
            const base = layout.edges.map(({ edge, path, crossTaskReturn, proxied }) => {
              if (crossTaskReturn) return null;
              // A dependency the plan removes keeps that look, even on the focused card's lineage.
              const removed = preview?.removed.has(edge.id) ?? false;
              const highlight = removed ? null : edgeHighlightStyle(edge, focusLineage);
              const dimmed = !removed && focusLineage !== null && highlight === null;
              // The steps of one Task are the main line. What a Task takes from another stays quieter until asked for.
              const crossTask = layout.nodesById.get(edge.fromPointId)?.taskId !== layout.nodesById.get(edge.toPointId)?.taskId;
              const baseOpacity = dimmed
                ? (isHoverFocus ? (proxied ? 0.12 : 0.16) : (proxied ? 0.34 : 0.42))
                : (proxied ? 0.48 : crossTask ? 0.6 : 0.95);

              const haloStroke = crossTask ? 'var(--color-canvas)' : 'var(--color-lane)';
              if (highlight !== null) {
                raised.push(
                  <Fragment key={edge.id}>
                    <path
                      d={path}
                      fill="none"
                      stroke={haloStroke}
                      strokeWidth={5}
                      strokeLinecap="round"
                      opacity={0.9}
                    />
                    <path
                      d={path}
                      fill="none"
                      stroke={highlight.stroke}
                      strokeWidth={2.2}
                      strokeLinecap="round"
                      markerEnd={highlight.marker}
                      opacity={highlight.opacity}
                      {...(proxied && { strokeDasharray: '4 4' })}
                    />
                  </Fragment>,
                );
              }

              return (
                <path
                  key={edge.id}
                  d={path}
                  fill="none"
                  stroke="var(--color-edge)"
                  strokeWidth={1.6}
                  strokeLinecap="round"
                  markerEnd="url(#tf-arrow-default)"
                  opacity={highlight !== null ? 0 : baseOpacity}
                  {...(proxied && !preview?.added.has(edge.id) && !removed && { strokeDasharray: '4 4' })}
                  {...(preview?.added.has(edge.id) && { strokeDasharray: '6 4', strokeWidth: 2 })}
                  {...(removed && { strokeDasharray: '2 5', stroke: 'var(--color-danger)', markerEnd: undefined })}
                  style={{ transition: 'opacity 160ms ease' }}
                />
              );
            });
            return (
              <>
                {base}
                {raised.length > 0 && <g aria-hidden="true">{raised}</g>}
              </>
            );
          })()}

          {/* Unlinked dynamic cross-reads: rendered STRICTLY while caller B is hovered or selected */}
          {focusLineage &&
            layout.unlinkedCrossReadArcs
              .filter((arc) => focusLineage.unlinkedReadArcKeys.has(arc.key))
              .map((arc) => (
                <path
                  key={arc.key}
                  d={arc.path}
                  fill="none"
                  stroke="var(--color-link)"
                  strokeWidth={1.35}
                  strokeDasharray="4 3"
                  markerEnd="url(#tf-arrow-xread)"
                  opacity={0.85}
                  style={{ transition: 'opacity 140ms ease' }}
                />
              ))}
        </svg>

        {/* 3. Point Cards (HTML Layer) */}
        {layout.nodes.map((node) => {
          const { point } = node;
          const live = isPointLive(point, liveRunIds);
          const runningId = runningRunId(point, liveRunIds);
          const notDue = isFutureHumanGate(point, pointsById, edges);
          const statusMeta = getStatusPresentation(point.status, live, notDue);
          const selected = selectedPointId === point.id;
          const model = models.get(point.id);
          const xReadCount = crossReadsByCaller.get(point.id)?.size ?? 0;

          const isActive = focusLineage?.activeId === point.id;
          const isUpstream =
            isHoverFocus && (focusLineage?.upstreamIds.has(point.id) ?? false);
          const isBlast =
            isHoverFocus &&
            (focusLineage?.downstreamBlastIds.has(point.id) ?? false);
          const isUnlinkedReadSource =
            focusLineage?.unlinkedReadSourceIds.has(point.id) ?? false;
          const isDimmed =
            isHoverFocus &&
            focusLineage !== null &&
            !isActive &&
            !isUpstream &&
            !isBlast &&
            !isUnlinkedReadSource;

          const planned = preview?.added.has(point.id) ?? false;
          // What the plan does to this card besides the sign: the strongest effect sets the outline, every one is named.
          const effect = preview?.stale.has(point.id) ? 'stale' : preview?.inputLost.has(point.id) ? 'input-lost'
            : preview?.movedFrom.has(point.id) || preview?.archivedTasks.has(point.taskId) || preview?.deletedTasks.has(point.taskId) ? 'note' : undefined;
          const effectLabel = effect && [
            preview?.stale.has(point.id) && (point.pendingQuestion ? tr('要重新拍板') : tr('将过期')),
            preview?.inputLost.has(point.id) && tr('少一个输入'),
            preview?.movedFrom.has(point.id) && tr('原在「{0}」', preview.movedFrom.get(point.id)!),
            // A deleted Point does not come back with its Task.
            preview?.deletedTasks.has(point.taskId) ? tr('随任务删除，不能恢复')
              : preview?.archivedTasks.has(point.taskId) && (preview.removed.has(point.id) ? tr('将删除，不能恢复') : tr('随任务归档')),
          ].filter(Boolean).join(' · ');
          // The row of badges above a card fills the gap to the card before it, so a label there joins the row.
          const hasBadges = archivedInputs.has(point.id) || crossTaskReturns.inputs.has(point.id) || crossTaskReturns.outputs.has(point.id);
          const foldSummary = node.foldSummary;
          const hiddenCount = foldSummary?.total ?? 0;
          const isFolded = hiddenCount > 0;
          const descendantCount = foldProjection.descendantCountByPoint.get(point.id) ?? 0;
          const canCollapse = !planned && !isFolded && foldProjection.foldablePointIds.has(point.id) && descendantCount > 0;
          const continueVisible = !planned && !isFolded && (hoveredPointId === point.id || selected);
          const collapseVisible = canCollapse && hoveredPointId === point.id;

          return (
            <div key={point.id} style={{ display: 'contents' }}>
              {isFolded && (
                <div
                  className="tf-fold-deck"
                  aria-hidden="true"
                  data-hovered={hoveredPointId === point.id ? 'true' : 'false'}
                  data-selected={selected ? 'true' : 'false'}
                  data-dimmed={isDimmed ? 'true' : 'false'}
                >
                  {hiddenCount >= 2 && (
                    <span
                      className="tf-fold-sheet"
                      data-layer="2"
                      style={{
                        left: node.x + 10,
                        top: node.y + 6,
                        width: node.width,
                        height: node.height - 12,
                      }}
                    />
                  )}
                  <span
                    className="tf-fold-sheet"
                    data-layer="1"
                    style={{
                      left: node.x + 5,
                      top: node.y + 3,
                      width: node.width,
                      height: node.height - 6,
                    }}
                  />
                </div>
              )}

              <button
                type="button"
                className="tf-node-card"
                data-point-id={point.id}
                data-status={notDue ? 'pending' : point.status}
                data-folded={isFolded ? 'true' : undefined}
                data-preview={planned ? 'new' : preview?.removed.has(point.id) ? 'removed' : preview?.changed.has(point.id) ? 'changed' : undefined}
                data-preview-effect={effect}
                data-effect-label={effectLabel || undefined}
                data-badges={hasBadges ? 'true' : undefined}
                data-live={live ? 'true' : 'false'}
                data-selected={selected ? 'true' : 'false'}
                data-dimmed={isDimmed ? 'true' : 'false'}
                data-blast={isBlast ? 'true' : 'false'}
                data-upstream={isUpstream ? 'true' : 'false'}
                style={{
                  left: node.x,
                  top: node.y,
                  width: node.width,
                  height: node.height,
                }}
                onClick={(e) => {
                  // Safari does not focus a clicked button, and the panel takes focus over from the card.
                  e.currentTarget.focus({ preventScroll: true });
                  onSelectPoint(point.id);
                }}
                onMouseEnter={() => setHoveredPointId(point.id)}
                onMouseLeave={() =>
                  setHoveredPointId((cur) => (cur === point.id ? null : cur))
                }
                // Focus handed back after a mouse click must not leave the graph dimmed.
                onFocus={(e) => e.currentTarget.matches(':focus-visible') && setHoveredPointId(point.id)}
                onBlur={() =>
                  setHoveredPointId((cur) => (cur === point.id ? null : cur))
                }
              >
                <span className="tf-node-top">
                  <StatusLabel meta={statusMeta} />
                  <span className="tf-node-marks">
                    {point.spawnedByRunId && (
                      <span className="tf-badge tf-badge-spawned">{tr('自动派生')}</span>
                    )}
                    {xReadCount > 0 && (
                      <span className="tf-badge tf-badge-xread tf-tabular" title={tr('已跨读 {0} 个上游 Session', xReadCount)}>
                        <BookOpen size={11} />
                        <span>{xReadCount}</span>
                      </span>
                    )}
                    {point.lockedByHuman && (
                      <span className="tf-node-lock" title={tr('人工已锁定：AI 规划不会改写标题和意图与要求，不影响运行')}><LockKeyhole size={15} role="img" aria-label={tr('人工已锁定')} /></span>
                    )}
                    <span className="tf-node-harness" title={[getHarnessShortName(point.harness), model?.text].filter(Boolean).join(' / ')}>
                      <span className="tf-node-model tf-clamp-1">{model?.short}</span>
                      {model?.effort && <span className="tf-node-effort tf-mono">{model.effort}</span>}
                      <HarnessIcon kind={point.harness} />
                    </span>
                  </span>
                </span>
                <span className="tf-node-title" title={point.title}>
                  <span className="tf-clamp-1">{point.title}</span>
                  <ChevronRight size={16} aria-hidden="true" />
                </span>
                {runningId ? <RunProgress runId={runningId} /> : (
                  <span className="tf-node-preview tf-clamp-2">{previews.get(point.id) ?? '—'}</span>
                )}
              </button>

              {hasBadges && (() => {
                const inItems = crossTaskReturns.inputs.get(point.id);
                const outItems = crossTaskReturns.outputs.get(point.id);
                const inActive = inItems?.some((item) => focusLineage?.highlightedEdgeIds.has(item.edgeId)) ?? false;
                const outActive = outItems?.some((item) => focusLineage?.highlightedEdgeIds.has(item.edgeId)) ?? false;
                const inDimmed = isHoverFocus && focusLineage !== null && !inActive && !isActive;
                const outDimmed = isHoverFocus && focusLineage !== null && !outActive && !isActive;
                const onHoverCard = (hovering: boolean) =>
                  setHoveredPointId((cur) => (hovering ? point.id : cur === point.id ? null : cur));
                return (
                  <div
                    className="tf-card-badge-row"
                    style={{
                      position: 'absolute',
                      left: node.x,
                      top: node.y - BADGE_CLEARANCE,
                      width: node.width,
                      zIndex: 5,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 4,
                      pointerEvents: 'none',
                    }}
                  >
                    {archivedInputs.has(point.id) && (
                      <ArchivedInputBadge inputs={archivedInputs.get(point.id)} onSelect={onSelectPoint} />
                    )}
                    {inItems && (
                      <CrossTaskReturnBadge
                        direction="in"
                        items={inItems}
                        active={inActive}
                        dimmed={inDimmed}
                        onSelect={onSelectPoint}
                        onHover={onHoverCard}
                      />
                    )}
                    {outItems && (
                      <CrossTaskReturnBadge
                        direction="out"
                        items={outItems}
                        active={outActive}
                        dimmed={outDimmed}
                        alignRight
                        onSelect={onSelectPoint}
                        onHover={onHoverCard}
                      />
                    )}
                    {effectLabel && <span className="tf-preview-label" data-kind={effect}>{effectLabel}</span>}
                  </div>
                );
              })()}

              {isFolded && foldSummary && (() => {
                const tone = foldPillTone(foldSummary);
                const tooltip = formatFoldSummaryTooltip(foldSummary);
                return (
                  <button
                    type="button"
                    className="tf-fold-pill"
                    data-tone={tone}
                    data-dimmed={isDimmed ? 'true' : 'false'}
                    style={{
                      left: node.x + node.width + 4,
                      top: node.y + node.height / 2,
                    }}
                    aria-label={tooltip}
                    title={tooltip}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleToggleNodeFold(point.id);
                    }}
                    onMouseEnter={() => setHoveredPointId(point.id)}
                    onMouseLeave={() =>
                      setHoveredPointId((cur) => (cur === point.id ? null : cur))
                    }
                    onFocus={() => setHoveredPointId(point.id)}
                    onBlur={() =>
                      setHoveredPointId((cur) => (cur === point.id ? null : cur))
                    }
                  >
                    {tone && <span className={foldPillDotClass(tone)} aria-hidden="true" />}
                    <span className="tf-fold-pill-count tf-tabular">+{hiddenCount}</span>
                    <ChevronRight size={12} className="tf-fold-pill-chevron" aria-hidden="true" />
                  </button>
                );
              })()}

              {!isFolded && (
                <button
                  type="button"
                  className="tf-node-continue-btn"
                  data-visible={continueVisible ? 'true' : 'false'}
                  style={{
                    left: node.x + node.width - 10,
                    top: node.y + node.height / 2 - 11,
                  }}
                  aria-label={tr('在「{0}」后续接探索点', point.title)}
                  title={tr('在此探索点后续接新探索点')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onContinuePoint(point);
                  }}
                  onMouseEnter={() => setHoveredPointId(point.id)}
                  onMouseLeave={() =>
                    setHoveredPointId((cur) => (cur === point.id ? null : cur))
                  }
                  onFocus={() => setHoveredPointId(point.id)}
                  onBlur={() =>
                    setHoveredPointId((cur) => (cur === point.id ? null : cur))
                  }
                >
                  <Plus size={13} />
                </button>
              )}

              {canCollapse && (
                <button
                  type="button"
                  className="tf-fold-collapse-btn"
                  data-visible={collapseVisible ? 'true' : 'false'}
                  style={{
                    left: node.x + node.width - 10,
                    top: node.y + node.height - 34,
                  }}
                  aria-label={tr('折叠后续 {0} 个探索点', descendantCount)}
                  title={tr('折叠后续 {0} 个探索点', descendantCount)}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleToggleNodeFold(point.id);
                  }}
                  onMouseEnter={() => setHoveredPointId(point.id)}
                  onMouseLeave={() =>
                    setHoveredPointId((cur) => (cur === point.id ? null : cur))
                  }
                  onFocus={() => setHoveredPointId(point.id)}
                  onBlur={() =>
                    setHoveredPointId((cur) => (cur === point.id ? null : cur))
                  }
                >
                  <ChevronsLeft size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}
        {/* 4. Highlighted cross-Task return arcs, drawn above cards/headers on hover or selection */}
        {focusLineage && (() => {
          const arcs = layout.edges.filter(
            (le) => le.crossTaskReturn && focusLineage.highlightedEdgeIds.has(le.edge.id),
          );
          if (!arcs.length) return null;
          return (
            <svg
              width={layout.width}
              height={layout.height}
              aria-hidden="true"
              shapeRendering="geometricPrecision"
              style={{
                position: 'absolute',
                inset: 0,
                zIndex: 4,
                pointerEvents: 'none',
                overflow: 'visible',
              }}
            >
              {arcs.map(({ edge, path, proxied }) => {
                const highlight = !preview?.removed.has(edge.id) && edgeHighlightStyle(edge, focusLineage);
                if (!highlight) return null;
                return (
                  <Fragment key={edge.id}>
                    <path
                      d={path}
                      fill="none"
                      stroke="var(--color-canvas)"
                      strokeWidth={4.8}
                      strokeLinecap="round"
                      opacity={0.82}
                    />
                    <path
                      d={path}
                      fill="none"
                      stroke={highlight.stroke}
                      strokeWidth={2.4}
                      strokeDasharray={proxied ? '4 4' : '7 5'}
                      strokeLinecap="round"
                      markerEnd={highlight.marker}
                      opacity={Math.min(0.96, highlight.opacity)}
                    />
                  </Fragment>
                );
              })}
            </svg>
          );
        })()}
      </div>

      {/* Rendered after worldRef so `.tf-canvas-viewport > div` continues to select the world plane; painted beneath via z-index. */}
      <div ref={dotsRef} className="tf-canvas-dots" aria-hidden="true" />
      </div>

      <div className="tf-canvas-tools" title={tr('空白处拖动平移，⌘/Ctrl + 滚轮缩放')}>
        <button type="button" className="tf-btn tf-btn-square" onClick={() => zoomBy(0.85)}
          aria-label={tr('缩小画布')} title={tr('缩小')}>
          <Minus size={15} />
        </button>
        <span ref={zoomRef} className="tf-zoom tf-tabular">100%</span>
        <button type="button" className="tf-btn tf-btn-square" onClick={() => zoomBy(1.18)}
          aria-label={tr('放大画布')} title={tr('放大')}>
          <Plus size={15} />
        </button>
        <button type="button" className="tf-btn" onClick={() => fitView('overview')} title={tr('查看全图')}>
          <Scan size={15} />
          <span>{tr('适配')}</span>
        </button>
        <button type="button" className="tf-btn" onClick={() => fitView('readable')} title={tr('回到适读大小 (85%+)')}>
          {tr('重置')}
        </button>
        {(foldProjection.anyFoldable || foldProjection.collapsedTaskIds.size > 0) && (() => {
          const showExpandAll = foldProjection.allTreesFolded
            || (!foldProjection.anyFoldable && foldProjection.collapsedTaskIds.size > 0);
          return (
            <>
              <span className="tf-canvas-tools-sep" aria-hidden="true" />
              <button
                type="button"
                className="tf-btn"
                onClick={() => handleBulkFold(showExpandAll)}
                title={showExpandAll ? tr('展开所有折叠的树与任务泳道') : tr('折叠所有任务内的树，仅保留每棵树的起点')}
              >
                {showExpandAll
                  ? <UnfoldHorizontal size={15} aria-hidden="true" />
                  : <FoldHorizontal size={15} aria-hidden="true" />}
                <span>{showExpandAll ? tr('展开全部') : tr('折叠树')}</span>
              </button>
            </>
          );
        })()}
      </div>
    </div>
  );
}
