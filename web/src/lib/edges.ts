import { LANE_PADDING_TOP, NODE_WIDTH, ROW_GAP, type LayoutLane, type LayoutNode } from './layout.ts';

interface Link { id: string; from: LayoutNode; to: LayoutNode }

const middle = (n: LayoutNode) => n.y + n.height / 2;
/** Level at both ends, so every line leaves and enters a card the same way. */
const curve = (x1: number, y1: number, x2: number, y2: number) => {
  if (Math.abs(y1 - y2) < 0.5) return ` L ${x2} ${y2}`;
  const bend = (x2 - x1) / 2;
  return ` C ${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
};

/**
 * Lines from left to right, all drawn one way: they rise and fall only in the space between two columns. A line that
 * passes other columns crosses them level, at the height free of cards that takes it least out of its way.
 */
export function routeEdges(links: Link[], nodes: LayoutNode[], lanes: LayoutLane[], columnX: number[]): Map<string, string> {
  const CLEAR = ROW_GAP / 2;
  // The part of a Task box that holds its name.
  const HEADER = LANE_PADDING_TOP - 2 * CLEAR;
  const columns = columnX.map((_x, col) =>
    nodes.filter(n => n.col === col).map(n => [n.y, n.y + n.height] as const),
  );
  // Collect each lane header once per spanned link rather than repeating it per column.
  const laneHeaders = lanes.map(l => ({ left: l.x, right: l.x + l.width, span: [l.y + 2, l.y + HEADER] as const }));
  const level = ({ from, to }: Link) => {
    const [y1, y2] = [middle(from), middle(to)];
    const spanStart = columnX[from.col + 1]!;
    const spanEnd = columnX[to.col - 1]! + NODE_WIDTH;
    const raw = [
      ...columns.slice(from.col + 1, to.col).flat(),
      ...laneHeaders.filter(l => l.left < spanEnd && l.right > spanStart).map(l => l.span),
    ].sort((a, b) => a[0] - b[0]);
    const taken: [number, number][] = [];
    for (const [top, bottom] of raw) {
      const prev = taken[taken.length - 1];
      if (prev && top <= prev[1]) prev[1] = Math.max(prev[1], bottom);
      else taken.push([top, bottom]);
    }
    const detour = (y: number) => Math.abs(y - y1) + Math.abs(y - y2);
    return [y1, y2, ...taken.flatMap(([top, bottom]) => [top - CLEAR, bottom + CLEAR])]
      .filter(y => !taken.some(([top, bottom]) => y > top - 8 && y < bottom + 8))
      .reduce((best, y) => (detour(y) < detour(best) - 0.5 ? y : best));
  };

  // Lines from one card share a level. Others over the same stretch run beside it.
  const runs = new Map<number, { from: LayoutNode; start: number; end: number; slot: number }[]>();
  const levels = new Map<string, number>();
  for (const link of links.filter(l => l.to.col - l.from.col > 1).sort((a, b) => a.from.col - b.from.col)) {
    const { from, to } = link;
    const y = level(link);
    const key = Math.round(y);
    const list = runs.get(key) ?? [];
    runs.set(key, list);
    let run = list.find(r => r.from === from);
    if (run) run.end = Math.max(run.end, to.col);
    else {
      const busy = new Set(list.filter(r => r.end > from.col + 1 && r.start < to.col).map(r => r.slot));
      // ponytail: three lines fit side by side. A fourth one over the same stretch shares the first.
      run = { from, start: from.col + 1, end: to.col, slot: [0, 1, 2].find(s => !busy.has(s)) ?? 0 };
      list.push(run);
    }
    levels.set(link.id, y + [0, -6, 6][run.slot]!);
  }

  return new Map(links.map(({ id, from, to }) => {
    const [x1, y1, x2, y2] = [from.x + from.width, middle(from), to.x, middle(to)];
    const y = levels.get(id);
    if (y === undefined) return [id, `M ${x1} ${y1}${curve(x1, y1, x2, y2)}`];
    const [start, end] = [columnX[from.col + 1]!, columnX[to.col - 1]! + NODE_WIDTH];
    return [id, `M ${x1} ${y1}${curve(x1, y1, start, y)} L ${end} ${y}${curve(end, y, x2, y2)}`];
  }));
}
