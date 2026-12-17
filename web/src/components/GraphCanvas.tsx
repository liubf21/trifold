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
import {
  BookOpen,
  Lock,
  Maximize2,
  Minus,
  Plus,
} from 'lucide-react';
import type {
  CrossReadRecord,
  Edge,
  GoalGraphSnapshot,
  Point,
  Task,
} from '../../../shared/types.ts';
import {
  CANVAS_PAD,
  computeFocusLineage,
  computeGraphLayout,
  getHarnessShortName,
  getStatusPresentation,
  isFutureHumanGate,
  isPointLive,
  runningRunId,
} from '../lib/layout.ts';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { pointPreview } from './MarkdownView.tsx';
import { RunProgress } from './RunProgress.tsx';

interface GraphCanvasProps {
  goalId: string;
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

export interface ViewportTransform {
  x: number;
  y: number;
  scale: number;
}

const UNFITTED_VIEW: ViewportTransform = { x: 24, y: 24, scale: 1 };
const MIN_SCALE = 0.35;
const MAX_SCALE = 1.8;
const READABLE_MIN_SCALE = 0.85;

export function GraphCanvas({
  goalId,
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
  const lastFocusedTaskRef = useRef<string | null>(null);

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

  const fitView = useCallback(
    (mode: 'readable' | 'overview' = 'readable') => {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const pad = rect.width < 640 ? 8 : 16;
      const availW = Math.max(200, rect.width - pad * 2);
      const availH = Math.max(200, rect.height - pad * 2);
      // The world already includes CANVAS_PAD on each side of the lanes.
      const contentW = Math.max(1, layout.width - 2 * CANVAS_PAD);
      const contentH = Math.max(1, layout.height - 2 * CANVAS_PAD);
      const rawFitScale = Math.min(availW / contentW, availH / contentH);
      const floor = mode === 'overview' ? MIN_SCALE : READABLE_MIN_SCALE;
      const scale = Math.min(1, Math.max(floor, rawFitScale));

      const focusNode =
        mode === 'readable'
          ? (selectedPointId ? layout.nodesById.get(selectedPointId) : undefined) ??
            layout.nodes.find((n) => isPointLive(n.point, liveRunIds)) ??
            layout.nodes.find((n) => isActiveHumanGate(n.point, pointsById, edges)) ??
            layout.nodes.find((n) => n.point.status === 'failed' || n.point.status === 'stale')
          : undefined;

      const minX = rect.width - pad - (layout.width - CANVAS_PAD) * scale;
      const maxX = pad - CANVAS_PAD * scale;
      let x: number;
      if (contentW * scale <= availW) {
        x = Math.round((rect.width - layout.width * scale) / 2);
      } else if (focusNode) {
        const centered = rect.width / 2 - (focusNode.x + focusNode.width / 2) * scale;
        x = Math.round(Math.min(maxX, Math.max(minX, centered)));
      } else {
        x = Math.round(maxX);
      }

      const minY = rect.height - pad - (layout.height - CANVAS_PAD) * scale;
      const maxY = pad - CANVAS_PAD * scale;
      let y: number;
      if (contentH * scale <= availH) {
        y = Math.round(Math.max(pad, Math.min(48, (rect.height - layout.height * scale) / 2)));
      } else if (focusNode) {
        const centered = rect.height * 0.42 - (focusNode.y + focusNode.height / 2) * scale;
        y = Math.round(Math.min(maxY, Math.max(minY, centered)));
      } else {
        y = Math.round(maxY);
      }

      setTransform({ x, y, scale });
    },
    [layout.width, layout.height, layout.nodes, layout.nodesById, selectedPointId, liveRunIds, pointsById, edges],
  );

  const lanesRef = useRef(layout.lanes);
  lanesRef.current = layout.lanes;

  const handleToggleFit = () => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = rect.width < 640 ? 8 : 16;
    const availW = Math.max(200, rect.width - pad * 2);
    const availH = Math.max(200, rect.height - pad * 2);
    const rawFitScale = Math.min(
      availW / Math.max(1, layout.width - 2 * CANVAS_PAD),
      availH / Math.max(1, layout.height - 2 * CANVAS_PAD),
    );
    const canZoomOutToOverview = rawFitScale < READABLE_MIN_SCALE - 0.02;
    const atReadableZoom = transform.scale >= READABLE_MIN_SCALE - 0.02;
    fitView(canZoomOutToOverview && atReadableZoom ? 'overview' : 'readable');
  };

  // The canvas remounts on Goal switches. Restore before paint, fitting only on first visit.
  useLayoutEffect(() => {
    if (transform !== UNFITTED_VIEW) {
      viewports.current.set(goalId, transform);
      return;
    }
    const saved = viewports.current.get(goalId);
    if (saved) setTransform(saved);
    else fitView();
  }, [goalId, viewports, transform, fitView]);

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
      ...prev,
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
      const rect = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        const pointerX = e.clientX - rect.left;
        const pointerY = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.09 : 0.91;
        setTransform((prev) => {
          const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, prev.scale * factor));
          const ratio = nextScale / prev.scale;
          return {
            scale: nextScale,
            x: pointerX - (pointerX - prev.x) * ratio,
            y: pointerY - (pointerY - prev.y) * ratio,
          };
        });
      } else {
        setTransform((prev) => ({
          ...prev,
          x: prev.x - e.deltaX,
          y: prev.y - e.deltaY,
        }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [empty]);

  const zoomBy = (factor: number) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    setTransform((prev) => {
      const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, prev.scale * factor));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: cx - (cx - prev.x) * ratio,
        y: cy - (cy - prev.y) * ratio,
      };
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
    setTransform((prev) => ({
      ...prev,
      x: start.originX + dx,
      y: start.originY + dy,
    }));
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
    <div
      ref={containerRef}
      className="tf-canvas-viewport"
      data-panning={panning ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      aria-label={tr('探索点关系图谱画布')}
    >
      {/* Transformed World Plane */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: layout.width,
          height: layout.height,
          transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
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
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--color-edge)" />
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
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--color-ink)" />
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
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--color-stale)" />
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
              <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--color-link)" />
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
                  strokeWidth={1}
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
              }}
            >
              <div
                style={{
                  height: 36,
                  padding: '0 14px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  borderBottom: '1px solid var(--color-border)',
                  background: 'var(--color-surface)',
                  borderRadius: 'var(--radius-card) var(--radius-card) 0 0',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span
                    className="tf-clamp-1"
                    style={{
                      fontSize: 'var(--text-caption)',
                      fontWeight: 600,
                      color: 'var(--color-ink)',
                    }}
                  >
                    {lane.title}
                  </span>
                  <span
                    className="tf-mono tf-tabular"
                    style={{
                      fontSize: 'var(--text-caption)',
                      color: 'var(--color-muted)',
                    }}
                  >
                    {lane.doneCount}/{lane.pointCount}
                  </span>
                  {lane.description && (
                    <span
                      className="tf-clamp-1"
                      style={{
                        fontSize: 'var(--text-caption)',
                        color: 'var(--color-muted)',
                      }}
                    >
                      · {lane.description}
                    </span>
                  )}
                </div>

                {!lane.isVirtual && (
                  <ArchiveTaskButton taskId={lane.taskId} title={lane.title} onArchive={onArchiveTask} />
                )}
                {!lane.isVirtual && lane.pointCount > 0 && (
                  <button
                    type="button"
                    className="tf-icon-btn"
                    style={{ width: 24, height: 24 }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenCreatePoint(lane.taskId);
                    }}
                    aria-label={tr('在 {0} 中新增探索点', lane.title)}
                    title={tr('在此任务下新建探索点')}
                  >
                    <Plus size={13} />
                  </button>
                )}
              </div>

              {lane.pointCount === 0 && (
                <div
                  style={{
                    height: lane.height - 36,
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
            let strokeWidth = 1;
            let opacity = 0.9;

            if (isReadEdge) {
              // Active card actually read this upstream node's Session
              stroke = 'var(--color-link)';
              marker = 'url(#tf-arrow-xread)';
              strokeWidth = 1.6;
              opacity = 0.96;
            } else if (isHoverFocus && isBlastEdge) {
              stroke = 'var(--color-stale)';
              marker = 'url(#tf-arrow-blast)';
              strokeWidth = 1.6;
              opacity = 0.95;
            } else if (isHighlighted) {
              stroke = 'var(--color-ink)';
              marker = 'url(#tf-arrow-ink)';
              strokeWidth = 1.4;
              opacity = 0.9;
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

          const showStatusText =
            point.status === 'needs_human' ||
            point.status === 'stale' ||
            point.status === 'failed' ||
            point.status === 'running';

          const continueVisible = hoveredPointId === point.id || selected;

          return (
            <div key={point.id} style={{ display: 'contents' }}>
              <button
                type="button"
                className="tf-node-card"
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
                onClick={() => onSelectPoint(point.id)}
                onMouseEnter={() => setHoveredPointId(point.id)}
                onMouseLeave={() =>
                  setHoveredPointId((cur) => (cur === point.id ? null : cur))
                }
                onFocus={() => setHoveredPointId(point.id)}
                onBlur={() =>
                  setHoveredPointId((cur) => (cur === point.id ? null : cur))
                }
              >
                {/* Card Top Meta Row */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    width: '100%',
                  }}
                >
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      minWidth: 0,
                    }}
                  >
                    <span
                      className={`tf-dot ${statusMeta.dotClass}`}
                      title={statusMeta.label}
                    />
                    {showStatusText && (
                      <span
                        style={{
                          fontSize: 'var(--text-caption)',
                          fontWeight: 500,
                          color:
                            point.status === 'failed'
                              ? 'var(--color-danger)'
                              : (point.status === 'needs_human' && !notDue) ||
                                  point.status === 'stale'
                                ? 'var(--color-stale)'
                                : live
                                  ? 'var(--color-running)'
                                  : 'var(--color-muted)',
                        }}
                      >
                        {statusMeta.shortLabel}
                      </span>
                    )}
                  </div>

                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      flexShrink: 0,
                    }}
                  >
                    {point.spawnedByRunId && (
                      <span className="tf-badge tf-badge-spawned">{tr('自动派生')}</span>
                    )}
                    {point.lockedByHuman && (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: 'var(--color-muted)',
                          padding: '0 2px',
                        }}
                        title={tr('人工已锁定')}
                        aria-label={tr('人工已锁定')}
                      >
                        <Lock size={12} />
                      </span>
                    )}
                    {xReadCount > 0 && (
                      <span
                        className="tf-badge tf-badge-xread tf-mono"
                        style={{ height: 20, padding: '0 5px' }}
                        title={tr('已读取 {0} 个上游 Session', xReadCount)}
                      >
                        <BookOpen size={11} />
                        <span>{xReadCount}</span>
                      </span>
                    )}
                    <span
                      className="tf-badge tf-mono"
                      style={{ height: 20, padding: '0 6px' }}
                    >
                      {getHarnessShortName(point.harness)}
                    </span>
                  </div>
                </div>

                {/* Card Title */}
                <div
                  className="tf-clamp-2"
                  style={{
                    fontWeight: 600,
                    color: 'var(--color-ink)',
                    fontSize: 'var(--text-body)',
                    lineHeight: 'var(--leading-body)',
                    marginTop: 'auto',
                    textWrap: 'balance',
                    width: '100%',
                  }}
                >
                  {point.title}
                </div>

                {/* Conclusion / Question / Prompt Preview */}
                <div
                  className="tf-clamp-2"
                  style={{
                    fontSize: 'var(--text-caption)',
                    lineHeight: 'var(--leading-caption)',
                    marginBottom: 'auto',
                    width: '100%',
                    color:
                      point.status === 'needs_human' || point.status === 'stale'
                        ? 'var(--color-stale)'
                        : point.status === 'failed' || point.conclusion?.summary
                          ? 'var(--color-body)'
                          : 'var(--color-muted)',
                  }}
                >
                  {runningId
                    ? <RunProgress runId={runningId} />
                    : pointPreview(point, runsByPoint[point.id]?.[0])}
                </div>
              </button>

              {archivedInputs.has(point.id) && (
                <div style={{ position: 'absolute', left: node.x - 8, top: node.y + 6, transform: 'translateX(-100%)', zIndex: 4 }}>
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

      {/* Floating Bottom-Left Viewport Zoom & Fit Controls */}
      <div
        style={{
          position: 'absolute',
          left: 16,
          bottom: 16,
          display: 'flex',
          alignItems: 'center',
          gap: 2,
          padding: 3,
          borderRadius: 'var(--radius-tight)',
          border: '1px solid var(--color-border)',
          background: 'var(--color-surface)',
          boxShadow: 'var(--shadow-float)',
          zIndex: 10,
        }}
      >
        <button
          type="button"
          className="tf-icon-btn"
          style={{ width: 28, height: 28 }}
          onClick={() => zoomBy(0.85)}
          aria-label={tr('缩小画布')}
          title={tr('缩小')}
        >
          <Minus size={14} />
        </button>
        <span
          className="tf-mono tf-tabular"
          style={{
            minWidth: 44,
            textAlign: 'center',
            fontSize: 'var(--text-caption)',
            color: 'var(--color-body)',
          }}
        >
          {Math.round(transform.scale * 100)}%
        </span>
        <button
          type="button"
          className="tf-icon-btn"
          style={{ width: 28, height: 28 }}
          onClick={() => zoomBy(1.18)}
          aria-label={tr('放大画布')}
          title={tr('放大')}
        >
          <Plus size={14} />
        </button>
        <div
          style={{
            width: 1,
            height: 16,
            background: 'var(--color-border)',
            margin: '0 2px',
          }}
        />
        <button
          type="button"
          className="tf-icon-btn"
          style={{ width: 28, height: 28 }}
          onClick={handleToggleFit}
          aria-label={tr('切换适读视图与全景概览')}
          title={transform.scale >= READABLE_MIN_SCALE - 0.02 ? tr('全景概览 / 重置视图') : tr('回到适读大小 (85%+)')}
        >
          <Maximize2 size={14} />
        </button>
      </div>
    </div>
  );
}
