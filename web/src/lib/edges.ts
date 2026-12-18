import {
  BADGE_CLEARANCE,
  LANE_HEADER_HEIGHT,
  NODE_WIDTH,
  ROW_GAP,
  type LayoutLane,
  type LayoutNode,
} from './layout.ts';

interface Link { id: string; from: LayoutNode; to: LayoutNode }
type Interval = readonly [number, number];

const INITIAL_CLEAR = 8;
const MIN_CLEAR = 6;
const LANE_SEP = 6;
const MAX_OFFSET_STEPS = 4;
const PORT_STEP = 12;
const MAX_PORT_HALF_SPAN = 28;

const middle = (n: LayoutNode) => n.y + n.height / 2;
const isBlocked = (y: number, taken: readonly Interval[], pad: number) =>
  taken.some(([top, bottom]) => y > top - pad && y < bottom + pad);

/** Level at both ends, so every line leaves and enters a card the same way. */
const curve = (x1: number, y1: number, x2: number, y2: number) => {
  if (Math.abs(y1 - y2) < 0.5) return ` L ${x2} ${y2}`;
  const bend = (x2 - x1) / 2;
  return ` C ${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
};

const mergeIntervals = (raw: Interval[]): Interval[] => {
  raw.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [top, bottom] of raw) {
    const prev = merged[merged.length - 1];
    if (prev && top <= prev[1]) prev[1] = Math.max(prev[1], bottom);
    else merged.push([top, bottom]);
  }
  return merged;
};

const compareByAim = (aim: (l: Link) => number, fallback: (l: Link) => number) => (a: Link, b: Link) => {
  const d1 = aim(a) - aim(b);
  if (Math.abs(d1) > 0.5) return d1;
  const d2 = fallback(a) - fallback(b);
  if (Math.abs(d2) > 0.5) return d2;
  return a.id.localeCompare(b.id);
};

/**
 * Spreads endpoints across a card's flat side edge so fan-out/fan-in arrows stay distinct.
 * Same-row spine edges stay anchored at 0 (razor-straight) while angled branches spread above and below.
 */
const distributePorts = (
  selfY: number,
  group: readonly Link[],
  aim: (link: Link) => number,
  fallback: (link: Link) => number,
  out: Map<string, number>,
) => {
  if (group.length <= 1) return;
  const order = compareByAim(aim, fallback);
  const above = group.filter(l => aim(l) < selfY - 0.5).sort(order);
  const below = group.filter(l => aim(l) > selfY + 0.5).sort(order);
  const straightCount = group.length - above.length - below.length;

  if (straightCount === 0) {
    const sorted = [...group].sort(order);
    const step = Math.min(PORT_STEP, (MAX_PORT_HALF_SPAN * 2) / (sorted.length - 1));
    const half = ((sorted.length - 1) * step) / 2;
    sorted.forEach((link, i) => out.set(link.id, i * step - half));
    return;
  }

  if (above.length) {
    const step = Math.min(PORT_STEP, MAX_PORT_HALF_SPAN / above.length);
    above.forEach((link, i) => out.set(link.id, -(above.length - i) * step));
  }
  if (below.length) {
    const step = Math.min(PORT_STEP, MAX_PORT_HALF_SPAN / below.length);
    below.forEach((link, i) => out.set(link.id, (i + 1) * step));
  }
};

/**
 * Lines from left to right, all drawn one way: they rise and fall only in the space between two columns. A line that
 * passes other columns crosses them level, at the height free of cards, headers, and badges that takes it least out of
 * its way. Same-Task trunks stay inside their lane box whenever a clear corridor exists there, and share the preferred
 * corridor once its free gap is full.
 */
export function routeEdges(
  links: Link[],
  nodes: LayoutNode[],
  lanes: LayoutLane[],
  columnX: number[],
  badgedNodeIds?: ReadonlySet<string>,
): Map<string, string> {
  // Read layout.ts constants lazily because layout.ts imports routeEdges before initializing them.
  const clear = ROW_GAP / 2;
  const columns: Interval[][] = columnX.map((_x, col) =>
    nodes
      .filter(n => n.col === col)
      .map(n => [
        n.y - (badgedNodeIds?.has(n.point.id) ? BADGE_CLEARANCE : 0),
        n.y + n.height,
      ] as const),
  );
  // Collect each lane header once per spanned link rather than repeating it per column.
  const laneHeaders = lanes.map(l => ({
    left: l.x,
    right: l.x + l.width,
    span: [l.y, l.y + LANE_HEADER_HEIGHT] as const,
  }));
  const lanesByTaskId = new Map(lanes.map(l => [l.taskId, l]));

  const findPreferred = ({ from, to }: Link, taken: readonly Interval[], minY: number, maxY: number) => {
    const [y1, y2] = [middle(from), middle(to)];
    const detour = (y: number) => Math.abs(y - y1) + Math.abs(y - y2);
    const raw = [y1, y2, ...taken.flatMap(([top, bottom]) => [top - clear, bottom + clear])];
    // Include midpoints of consecutive obstacle gaps (e.g., the 20px strip between a 44px header and row 0).
    for (let i = 0; i + 1 < taken.length; i++) {
      raw.push((taken[i]![1] + taken[i + 1]![0]) / 2);
    }
    const valid = raw.filter(y => !isBlocked(y, taken, INITIAL_CLEAR));
    const inLane = valid.filter(y => y >= minY && y <= maxY);
    const pool = inLane.length ? inLane : valid;
    return pool.reduce((best, y) => (detour(y) < detour(best) - 0.5 ? y : best));
  };

  // Lines from one card share a trunk when they pick the same corridor. Others stay separated by LANE_SEP.
  const runs: { from: LayoutNode; start: number; end: number; y: number; baseY: number }[] = [];
  const levels = new Map<string, number>();
  const crossLinks = links
    .filter(l => l.to.col - l.from.col > 1)
    .sort((a, b) => a.from.col - b.from.col || a.to.col - b.to.col || a.id.localeCompare(b.id));

  for (const link of crossLinks) {
    const { from, to } = link;
    const startCol = from.col + 1;
    const endCol = to.col;
    const spanStart = columnX[startCol]!;
    const spanEnd = columnX[endCol - 1]! + NODE_WIDTH;
    const taken = mergeIntervals([
      ...columns.slice(startCol, endCol).flat(),
      ...laneHeaders.filter(l => l.left < spanEnd && l.right > spanStart).map(l => l.span),
    ]);
    const lane = from.taskId === to.taskId ? lanesByTaskId.get(from.taskId) : undefined;
    const minY = lane ? lane.y + LANE_HEADER_HEIGHT + MIN_CLEAR : -Infinity;
    const maxY = lane ? lane.y + lane.height - MIN_CLEAR : Infinity;
    const preferred = findPreferred(link, taken, minY, maxY);
    const overlaps = runs.filter(r => r.end > startCol && r.start < endCol);

    const shared = overlaps.find(
      r => r.from === from && Math.abs(r.baseY - preferred) < LANE_SEP && !isBlocked(r.y, taken, MIN_CLEAR),
    );
    if (shared) {
      shared.end = Math.max(shared.end, endCol);
      levels.set(link.id, shared.y);
      continue;
    }

    const canPlace = (y: number) =>
      y >= minY && y <= maxY
      && !isBlocked(y, taken, MIN_CLEAR)
      && !overlaps.some(r => Math.abs(r.y - y) < LANE_SEP - 0.1);

    let chosen: number | undefined = canPlace(preferred) ? preferred : undefined;
    if (chosen === undefined) {
      let upOpen = true;
      let downOpen = true;
      for (let step = 1; step <= MAX_OFFSET_STEPS && (upOpen || downOpen); step++) {
        const delta = step * LANE_SEP;
        if (upOpen) {
          const y = preferred - delta;
          if (y < minY || isBlocked(y, taken, MIN_CLEAR)) upOpen = false;
          else if (!overlaps.some(r => Math.abs(r.y - y) < LANE_SEP - 0.1)) { chosen = y; break; }
        }
        if (downOpen) {
          const y = preferred + delta;
          if (y > maxY || isBlocked(y, taken, MIN_CLEAR)) downOpen = false;
          else if (!overlaps.some(r => Math.abs(r.y - y) < LANE_SEP - 0.1)) { chosen = y; break; }
        }
      }
    }
    // Share the preferred corridor once its free gap is full instead of spilling outside the lane.
    const y = chosen ?? preferred;
    runs.push({ from, start: startCol, end: endCol, y, baseY: preferred });
    levels.set(link.id, y);
  }

  const outgoing = new Map<LayoutNode, Link[]>();
  const incoming = new Map<LayoutNode, Link[]>();
  for (const link of links) {
    const outList = outgoing.get(link.from);
    if (outList) outList.push(link);
    else outgoing.set(link.from, [link]);
    const inList = incoming.get(link.to);
    if (inList) inList.push(link);
    else incoming.set(link.to, [link]);
  }
  const outOffsets = new Map<string, number>();
  const inOffsets = new Map<string, number>();
  for (const [node, group] of outgoing.entries()) {
    distributePorts(middle(node), group, l => levels.get(l.id) ?? middle(l.to), l => middle(l.to), outOffsets);
  }
  for (const [node, group] of incoming.entries()) {
    distributePorts(middle(node), group, l => levels.get(l.id) ?? middle(l.from), l => middle(l.from), inOffsets);
  }

  return new Map(links.map(({ id, from, to }) => {
    const x1 = from.x + from.width;
    const y1 = middle(from) + (outOffsets.get(id) ?? 0);
    const x2 = to.x;
    const y2 = middle(to) + (inOffsets.get(id) ?? 0);
    const y = levels.get(id);
    if (y === undefined) return [id, `M ${x1} ${y1}${curve(x1, y1, x2, y2)}`];
    const [start, end] = [columnX[from.col + 1]!, columnX[to.col - 1]! + NODE_WIDTH];
    return [id, `M ${x1} ${y1}${curve(x1, y1, start, y)} L ${end} ${y}${curve(end, y, x2, y2)}`];
  }));
}
