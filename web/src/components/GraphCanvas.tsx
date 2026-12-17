import { ArchiveTaskButton, ArchivedInputBadge } from './TaskArchive.tsx';
import { language, tr } from '../lib/i18n.ts';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import {
  BookOpen,
  ChevronRight,
  FolderClosed,
  LockKeyhole,
  Minus,
  Plus,
  Scan,
} from 'lucide-react';
import type {
  CrossReadRecord,
  Edge,
  HarnessStatus,
  GoalGraphSnapshot,
  Point,
  Task,
} from '../../../shared/types.ts';
import {
  CANVAS_PAD,
  LANE_PADDING_X,
  computeFocusLineage,
  computeGraphLayout,
  getHarnessShortName,
  pointModel,
  getStatusPresentation,
  isFutureHumanGate,
  isPointLive,
  runningRunId,
} from '../lib/layout.ts';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { inReach, shows, touches, zoomAt, hold, nearest, reveal, type ViewportTransform } from '../lib/viewport.ts';
import { pointPreview } from './MarkdownView.tsx';
import { RunProgress } from './RunProgress.tsx';
import { StatusLabel } from './StatusIcon.tsx';

interface GraphCanvasProps {
  goalId: string;
  harnesses?: HarnessStatus[];
  viewports: React.RefObject<Map<string, ViewportTransform>>;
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
  onSelectPoint: (pointId: string, tab?: 'overview' | 'session') => void;
  onOpenCreatePoint: (taskId?: string) => void;
  onContinuePoint: (point: Point) => void;
}

/** Dots at fixed places on the canvas. Zooming out drops every other one, so they never crowd together. */
function dotStep(scale: number) {
  let step = DOT_STEP * scale;
  while (step < DOT_STEP * 0.75) step *= 2;
  return step;
}

function dots({ x, y, scale }: ViewportTransform) {
  const step = dotStep(scale);
  return { backgroundSize: `${step}px ${step}px`, backgroundPosition: `${x - step / 2}px ${y - step / 2}px` };
}
const DOT_STEP = 28;

/** The same dots seen through a lane. A lane is drawn at canvas scale, so undo that for the size of a dot. */
function laneDots(lane: { x: number; y: number }, scale: number): React.CSSProperties {
  const step = dotStep(scale) / scale;
  return {
    '--dot': `${1.1 / scale}px`,
    backgroundSize: `${step}px ${step}px`,
    // Positions start inside the 1px border.
    backgroundPosition: `${-lane.x - 1 - step / 2}px ${-lane.y - 1 - step / 2}px`,
  } as React.CSSProperties;
}
/** Fitting a wide graph can go below the limit for zooming by hand. Zooming out stops there, and never jumps back in. */
const clampScale = (scale: number, from: number) => Math.min(MAX_SCALE, Math.max(Math.min(MIN_SCALE, from), scale));
const toCss = (view: ViewportTransform) => `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;

const UNFITTED_VIEW: ViewportTransform = { x: 24, y: 24, scale: 1 };
const MIN_SCALE = 0.35;
const MAX_SCALE = 1.8;
const READABLE_MIN_SCALE = 0.85;

export function GraphCanvas({
  goalId,
  harnesses,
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
  onSelectPoint,
  onOpenCreatePoint,
  onContinuePoint,
}: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const [transform, setTransform] = useState(UNFITTED_VIEW);
  const [panning, setPanning] = useState(false);
  const panStartRef = useRef<{
    pointerId: number;
    clientX: number;
    clientY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const [hoveredPointId, setHoveredPointId] = useState<string | null>(null);
  // Coming back to a fitted graph is not picking a task again.
  const lastFocusedTaskRef = useRef<string | null>(viewports.current.get(goalId)?.whole ? focusedTaskId ?? null : null);

  const layout = useMemo(
    () => computeGraphLayout(tasks, points, edges, crossReads, archivedInputs),
    [tasks, points, edges, crossReads, archivedInputs, language()],
  );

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

  const fitFor = useCallback(
    (mode: 'readable' | 'overview', rect: DOMRect): ViewportTransform => {
      const pad = rect.width < 640 ? 8 : 16;
      const availW = Math.max(1, rect.width - pad * 2);
      // 适配 also keeps the last row clear of the zoom controls.
      const availH = Math.max(1, rect.height - pad - (mode === 'overview' ? 60 : pad));
      // The world already includes CANVAS_PAD on each side of the lanes.
      const contentW = Math.max(1, layout.width - 2 * CANVAS_PAD);
      const contentH = Math.max(1, layout.height - 2 * CANVAS_PAD);
      const rawFitScale = Math.min(availW / contentW, availH / contentH);
      const scale = Math.min(1, mode === 'overview' ? rawFitScale : Math.max(READABLE_MIN_SCALE, rawFitScale));

      const focusNode =
        mode === 'readable'
          ? (selectedPointId ? layout.nodesById.get(selectedPointId) : undefined) ??
            layout.nodes.find((n) => isPointLive(n.point, liveRunIds)) ??
            layout.nodes.find((n) => isActiveHumanGate(n.point, pointsById, edges)) ??
            layout.nodes.find((n) => n.point.status === 'failed' || n.point.status === 'stale')
          : undefined;

      // Start at the top left, and pan only as far as the point that needs attention.
      const start = { x: pad - CANVAS_PAD * scale, y: pad - CANVAS_PAD * scale, scale };
      const fitsX = contentW * scale <= availW;
      const fitsY = contentH * scale <= availH;
      if (fitsX) start.x = 0;
      if (fitsY) start.y = 0;
      if (mode === 'overview') return { x: 0, y: 0, scale, whole: true };
      return focusNode && !(fitsX && fitsY) ? reveal(start, focusNode, rect) : start;
    },
    [layout.width, layout.height, layout.nodes, layout.nodesById, selectedPointId, liveRunIds, pointsById, edges],
  );

  // A trackpad keeps sending wheel events after the fingers lift. They belong to the old view.
  const lastWheel = useRef(0);
  const ignoreWheel = useRef(false);
  const fitView = useCallback((mode: 'readable' | 'overview' = 'readable') => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return;
    ignoreWheel.current = true;
    setTransform(fitFor(mode, rect));
  }, [fitFor]);

  const worldSize = useRef(layout);
  worldSize.current = layout;
  const lanesRef = useRef(layout.lanes);
  lanesRef.current = layout.lanes;

  // The canvas remounts on Goal switches. Restore before paint, fitting only on first visit.
  useLayoutEffect(() => {
    if (transform !== UNFITTED_VIEW) {
      viewports.current.set(goalId, detour.current?.view === transform ? detour.current.home : transform);
      return;
    }
    const saved = viewports.current.get(goalId);
    // The pane may have changed while another view was open.
    if (saved && !saved.whole) setTransform(saved);
    else fitView(saved ? 'overview' : 'readable');
  }, [goalId, viewports, transform, fitView]);

  const viewRef = useRef(transform);
  viewRef.current = transform;
  // A pan made only to uncover the selected card, and where the reader was before it.
  const detour = useRef<{ view: ViewportTransform; home: ViewportTransform } | null>(null);
  const settled = useRef<{
    pane: DOMRect; layout: typeof layout; selected: string | null; beside: boolean; wide: boolean;
    view: ViewportTransform; pushed: number;
  } | null>(null);

  // Opening a panel, resizing the window or adding a card must not move what the reader is looking at.
  const settle = useCallback(() => {
    const el = containerRef.current;
    const pane = el?.getBoundingClientRect();
    const view = viewRef.current;
    if (!el || !pane?.width || view === UNFITTED_VIEW) return;
    const last = settled.current;
    // The same breakpoints as trifold.css: below 1080px the panel covers the canvas, from 1440px the sidebar is docked.
    const beside = matchMedia('(width >= 1080px)').matches;
    const wide = matchMedia('(width >= 1440px)').matches;
    // A card deleted elsewhere stays in selectedPointId, but its panel is gone.
    const node = selectedPointId ? layout.nodesById.get(selectedPointId) : undefined;
    const selectedId = node?.point.id ?? null;
    el.parentElement!.inert = !!node && !beside;

    const selectionChanged = selectedId !== (last?.selected ?? null);
    const before = last?.selected ? last.layout.nodesById.get(last.selected) : undefined;
    const wasVisible = !!last && !!before && reveal(view, before, last.pane) === view;
    const anchor = !last || last.layout === layout ? undefined
      : before && layout.nodesById.has(before.point.id) ? before
      : nearest(view, last.pane, last.layout.nodes.filter(n => touches(view, n, last.pane)), id => layout.nodesById.has(id));
    const held = (v: ViewportTransform) =>
      last ? hold(v, last.pane, pane, anchor, anchor && layout.nodesById.get(anchor.point.id)) : v;

    // A sidebar that appears would cover the first column. Push the graph clear of it, and take exactly that push
    // back when a shrinking window removes the sidebar again, unless the reader has moved the graph since.
    let push = 0;
    let pushed = last?.view === view ? last.pushed : 0;
    if (last && pane.left > last.pane.left) {
      const edge = (CANVAS_PAD + LANE_PADDING_X) * view.scale;
      if (view.x + edge >= 0 && held(view).x + edge < 0) pushed = push = view.x - held(view).x;
    } else if (last?.wide && !wide) {
      if (pane.left < last.pane.left) push = -pushed;
      pushed = 0;
    }
    const moved = (v: ViewportTransform) => (push ? { ...held(v), x: held(v).x + push } : held(v));
    // Closing the panel undoes the detour. Panning by hand or moving on to another card makes it permanent.
    const shown = moved(view);
    let home = detour.current?.view === view && !(selectionChanged && last?.selected && selectedId)
      ? moved(detour.current.home) : undefined;
    const selected = beside ? node : undefined;
    let next = shown;
    if (!selected) {
      next = home ?? shown;
      home = undefined;
    } else if (selectionChanged || wasVisible || !last?.beside) {
      next = reveal(shown, selected, pane);
      if (next !== shown) home ??= shown;
    }
    // Whoever asked for the whole graph keeps seeing it while panels open and close and Points come and go.
    if (view.whole && last && (pane.width !== last.pane.width || pane.height !== last.pane.height || layout !== last.layout)) {
      next = fitFor('overview', pane);
      home = undefined;
    }
    // Whatever the reader was looking at may be gone, for example with an archived Task.
    if (last && layout !== last.layout) next = inReach(next, layout, pane);
    detour.current = home ? { view: next, home } : null;
    settled.current = { pane, layout, selected: selectedId, beside, wide, view: next, pushed };
    viewports.current.set(goalId, home ?? next);
    if (next === view) return;
    setTransform(next);
    if ((selectionChanged || next.scale !== view.scale) && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const glide = { duration: 180, easing: 'ease-out' };
      worldRef.current?.animate([{ transform: toCss(shown) }, { transform: toCss(next) }], glide);
      el.animate([dots(shown), dots(next)], glide);
    }
  }, [goalId, viewports, layout, selectedPointId, fitFor]);

  // Tab makes the browser scroll this clipped box to the focused card. Keep one source of truth for the position.
  const absorbScroll = () => {
    const el = containerRef.current;
    if (!el || (!el.scrollLeft && !el.scrollTop)) return;
    const { scrollLeft, scrollTop } = el;
    flushSync(() => setTransform(prev => ({ x: prev.x - scrollLeft, y: prev.y - scrollTop, scale: prev.scale })));
    el.scrollTo(0, 0);
  };

  // The browser cannot scroll back past zero, so a card left of or above the pane needs a pan of its own.
  const revealFocused = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const id = e.key === 'Tab' && (e.target as HTMLElement).closest<HTMLElement>('[data-point-id]')?.dataset.pointId;
    const node = id && layout.nodesById.get(id);
    if (!node) return;
    absorbScroll();
    const pane = e.currentTarget.getBoundingClientRect();
    setTransform(prev => reveal(prev, node, pane));
  };

  const fitted = transform !== UNFITTED_VIEW;
  useLayoutEffect(settle, [settle, fitted]);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // Before paint, so a resized pane never shows a frame with the cards in the wrong place.
    const settleNow = () => flushSync(settle);
    const observer = new ResizeObserver(settleNow);
    observer.observe(el);
    // Crossing this can leave the pane exactly as large as it was.
    const beside = matchMedia('(width >= 1080px)');
    beside.addEventListener('change', settleNow);
    return () => {
      observer.disconnect();
      beside.removeEventListener('change', settleNow);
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
    setTransform((prev) => ({
      scale: prev.scale,
      x: Math.min(40, rect.width / 2 - (lane.x + lane.width / 2) * prev.scale),
      y: Math.max(24, rect.height * 0.25 - lane.y * prev.scale),
    }));
  }, [focusedTaskId]);

  const empty = points.length === 0 && tasks.length === 0;

  // Non-passive native wheel listener so pinch/Ctrl+wheel zooms canvas without zooming the browser page
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      ignoreWheel.current &&= e.timeStamp - lastWheel.current < 120;
      lastWheel.current = e.timeStamp;
      if (ignoreWheel.current) return;
      const rect = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        const pointerX = e.clientX - rect.left;
        const pointerY = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.09 : 0.91;
        setTransform((prev) => inReach(zoomAt(prev, clampScale(prev.scale * factor, prev.scale), pointerX, pointerY), worldSize.current, rect));
      } else {
        setTransform((prev) => inReach({ x: prev.x - e.deltaX, y: prev.y - e.deltaY, scale: prev.scale }, worldSize.current, rect));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [empty]);

  // Zoom around the selected card while it is on screen, otherwise around the middle.
  const zoomBy = (factor: number) => {
    const pane = containerRef.current?.getBoundingClientRect();
    if (!pane) return;
    const node = selectedPointId ? layout.nodesById.get(selectedPointId) : undefined;
    setTransform((prev) => {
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
    e.currentTarget.setPointerCapture(e.pointerId);
    panStartRef.current = {
      pointerId: e.pointerId,
      clientX: e.clientX,
      clientY: e.clientY,
      originX: transform.x,
      originY: transform.y,
    };
    setPanning(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = panStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    const dx = e.clientX - start.clientX;
    const dy = e.clientY - start.clientY;
    const pane = e.currentTarget.getBoundingClientRect();
    setTransform((prev) => inReach({ x: start.originX + dx, y: start.originY + dy, scale: prev.scale }, layout, pane));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = panStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    panStartRef.current = null;
    setPanning(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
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
      style={dots(transform)}
      data-panning={panning ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onScroll={absorbScroll}
      onKeyUp={revealFocused}
      aria-label={tr('探索点关系图谱画布')}
    >
      {/* Transformed World Plane */}
      <div
        ref={worldRef}
        data-far={transform.scale < 0.8}
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: layout.width,
          height: layout.height,
          transform: toCss(transform),
          transformOrigin: '0 0',
        }}
      >
        {/* 0. Cross-Task Structural Edges (behind Task swimlanes so they never slash over other Task blocks) */}
        <svg
          width={layout.width}
          height={layout.height}
          data-edge-layer="under-lanes"
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 0,
            pointerEvents: 'none',
            overflow: 'visible',
          }}
        >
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

          {layout.edges
            .filter(({ edge }) => {
              const fromTask = layout.nodesById.get(edge.fromPointId)?.taskId;
              const toTask = layout.nodesById.get(edge.toPointId)?.taskId;
              const isHighlighted = focusLineage?.highlightedEdgeIds.has(edge.id) ?? false;
              return fromTask !== toTask && !isHighlighted;
            })
            .map(({ edge, path }) => {
              const dimmed = focusLineage !== null;
              return (
                <path
                  key={edge.id}
                  d={path}
                  fill="none"
                  stroke="var(--color-edge)"
                  strokeWidth={1.6}
                  markerEnd="url(#tf-arrow-default)"
                  opacity={dimmed ? (isHoverFocus ? 0.16 : 0.42) : 0.9}
                  style={{ transition: 'opacity 160ms ease, stroke 160ms ease, stroke-width 160ms ease' }}
                />
              );
            })}
        </svg>

        {/* 1. Task Swimlanes */}
        {layout.lanes.map((lane) => {
          const isFocused = focusedTaskId === lane.taskId;
          return (
            <div
              key={lane.taskId}
              className="tf-lane"
              data-focused={isFocused ? 'true' : 'false'}
              style={{
                left: lane.x,
                top: lane.y,
                width: lane.width,
                height: lane.height,
                zIndex: 1,
                ...laneDots(lane, transform.scale),
              }}
            >
              <div className="tf-lane-header">
                <FolderClosed size={18} aria-hidden="true" />
                <span className="tf-lane-title tf-clamp-1" title={lane.title}>{lane.title}</span>
                <span className="tf-lane-count tf-tabular">{lane.doneCount}/{lane.pointCount}</span>
                {lane.description && <span className="tf-lane-count tf-clamp-1">· {lane.description}</span>}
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

              {lane.pointCount === 0 && (
                <div
                  style={{
                    height: lane.height - 54,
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

        {/* 2. Same-Task & Highlighted Lineage Edges (above Task swimlanes, below Point cards) */}
        <svg
          width={layout.width}
          height={layout.height}
          data-edge-layer="over-lanes"
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 2,
            pointerEvents: 'none',
            overflow: 'visible',
          }}
        >
          {/* ONE crisp 1px structural cubic bezier line per linked (A, B) pair */}
          {layout.edges
            .filter(({ edge }) => {
              const fromTask = layout.nodesById.get(edge.fromPointId)?.taskId;
              const toTask = layout.nodesById.get(edge.toPointId)?.taskId;
              const isHighlighted = focusLineage?.highlightedEdgeIds.has(edge.id) ?? false;
              return fromTask === toTask || isHighlighted;
            })
            .map(({ edge, path }) => {
            const isHighlighted =
              focusLineage?.highlightedEdgeIds.has(edge.id) ?? false;
            const isReadEdge = focusLineage?.readEdgeIds.has(edge.id) ?? false;
            const isBlastEdge =
              focusLineage !== null &&
              (edge.fromPointId === focusLineage.activeId ||
                focusLineage.downstreamBlastIds.has(edge.fromPointId)) &&
              focusLineage.downstreamBlastIds.has(edge.toPointId);
            const dimmed = focusLineage !== null && !isHighlighted;

            let stroke = 'var(--color-edge)';
            let marker = 'url(#tf-arrow-default)';
            let strokeWidth = 1.6;
            let opacity = 0.9;

            if (isReadEdge) {
              // Active card actually read this upstream node's Session
              stroke = 'var(--color-link)';
              marker = 'url(#tf-arrow-xread)';
              strokeWidth = 2.2;
              opacity = 0.96;
            } else if (isHoverFocus && isBlastEdge) {
              stroke = 'var(--color-stale)';
              marker = 'url(#tf-arrow-blast)';
              strokeWidth = 2.2;
              opacity = 0.95;
            } else if (isHighlighted) {
              stroke = 'var(--color-accent)';
              marker = 'url(#tf-arrow-ink)';
              strokeWidth = 2.2;
              opacity = 1;
            } else if (dimmed) {
              opacity = isHoverFocus ? 0.16 : 0.42;
            }

            return (
              <path
                key={edge.id}
                d={path}
                fill="none"
                stroke={stroke}
                strokeWidth={strokeWidth}
                markerEnd={marker}
                opacity={opacity}
                style={{ transition: 'opacity 160ms ease, stroke 160ms ease, stroke-width 160ms ease' }}
              />
            );
          })}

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

          const continueVisible = hoveredPointId === point.id || selected;

          return (
            <div key={point.id} style={{ display: 'contents' }}>
              <button
                type="button"
                className="tf-node-card"
                data-point-id={point.id}
                data-status={notDue ? 'pending' : point.status}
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
                      <span className="tf-badge tf-badge-xread tf-tabular" title={tr('已读取 {0} 个上游 Session', xReadCount)}>
                        <BookOpen size={11} />
                        <span>{xReadCount}</span>
                      </span>
                    )}
                    {point.lockedByHuman && (
                      <span title={tr('人工已锁定')} aria-label={tr('人工已锁定')}><LockKeyhole size={16} /></span>
                    )}
                  </span>
                </span>
                <span className="tf-node-title" title={point.title}>
                  <span className="tf-clamp-1">{point.title}</span>
                  <ChevronRight size={16} aria-hidden="true" />
                </span>
                {runningId ? <RunProgress runId={runningId} /> : (
                  <>
                    <span className="tf-node-preview tf-clamp-1">{pointPreview(point, runsByPoint[point.id]?.[0])}</span>
                    <span className="tf-node-model tf-clamp-1">
                      {getHarnessShortName(point.harness)}<i>/</i>{pointModel(point, harnesses?.find(h => h.kind === point.harness))}
                    </span>
                  </>
                )}
              </button>

              {archivedInputs.has(point.id) && (
                <div style={{ position: 'absolute', left: node.x, top: node.y - 23, zIndex: 4 }}>
                  <ArchivedInputBadge inputs={archivedInputs.get(point.id)} onSelect={onSelectPoint} />
                </div>
              )}

              <button
                type="button"
                className="tf-node-continue-btn"
                data-visible={continueVisible ? 'true' : 'false'}
                style={{
                  left: node.x + node.width - 10,
                  top: node.y + node.height / 2 - 11,
                }}
                aria-label={tr('在「{0}」后续接探索点', point.title)}
                title={tr('在此节点后续接新探索点')}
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
            </div>
          );
        })}
      </div>

      </div>

      <div className="tf-canvas-tools" title={tr('空白处拖动平移，⌘/Ctrl + 滚轮缩放')}>
        <button type="button" className="tf-btn tf-btn-square" onClick={() => zoomBy(0.85)}
          aria-label={tr('缩小画布')} title={tr('缩小')}>
          <Minus size={15} />
        </button>
        <span className="tf-zoom tf-tabular">{Math.round(transform.scale * 100)}%</span>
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
      </div>
    </div>
  );
}
