import { COL_GAP, LANE_GAP, ROW_GAP, type LayoutLane, type LayoutNode } from './layout.ts';

interface Link { id: string; from: LayoutNode; to: LayoutNode }
/** A vertical stretch in the space after one column. Stretches with one key share a track. */
interface Rise { key: string; y1: number; y2: number }

const CORNER = 14;
const middle = (n: LayoutNode) => n.y + n.height / 2;
const straight = ({ from, to }: Link) => to.col - from.col === 1 && Math.abs(from.y - to.y) < 1;
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/**
 * Where each line enters its card: in the middle, the mirror image of how lines leave one. If the card before it in
 * the same row sends lines elsewhere, the middle would mix them up, so lines from above and below enter beside it.
 */
function ports(links: Link[]) {
  const busy = new Set(links.filter(l => !straight(l)).map(({ from }) => `${from.col} ${Math.round(from.y)}`));
  return new Map(links.map(link => {
    const { id, from, to } = link;
    const beside = !straight(link) && busy.has(`${to.col - 1} ${Math.round(to.y)}`);
    return [id, middle(to) + (beside ? (from.y <= to.y ? -14 : 14) : 0)];
  }));
}

/** How badly two stretches get in each other's way when `a` is left of `b`: crossings, and worse, lines on top of each other. */
function conflicts(a: Rise[], b: Rise[]) {
  const hit = (y: number, r: Rise) => {
    const [low, high] = [Math.min(r.y1, r.y2), Math.max(r.y1, r.y2)];
    return y > low + 1 && y < high - 1 ? 1 : 0;
  };
  let cost = 0;
  for (const p of a) for (const q of b) cost += hit(p.y2, q) + hit(q.y1, p) + (Math.abs(p.y2 - q.y1) <= 1 ? 3 : 0);
  return cost;
}

/** Offsets from the left of one column gap, by key. */
function tracks(rises: Rise[]) {
  const groups = new Map<string, Rise[]>();
  for (const rise of rises) push(groups, rise.key, rise);
  // ponytail: each stretch goes where it crosses the fewest so far. Good, not optimal.
  const order: Rise[][] = [];
  for (const group of groups.values()) {
    let best = 0;
    let least = Infinity;
    for (let i = 0; i <= order.length; i++) {
      const cost = order.reduce((sum, other, j) => sum + (j < i ? conflicts(other, group) : conflicts(group, other)), 0);
      if (cost < least) [best, least] = [i, cost];
    }
    order.splice(best, 0, group);
  }
  const spans = order.map(g => {
    const ys = g.flatMap(r => [r.y1, r.y2]);
    return [Math.min(...ys) - CORNER, Math.max(...ys) + CORNER] as const;
  });
  // Stretches that never meet can share a track.
  const level: number[] = [];
  spans.forEach(([top, bottom], i) => {
    level[i] = 1 + Math.max(-1, ...spans.slice(0, i).flatMap(([t, b], j) => t < bottom && b > top ? [level[j]!] : []));
  });
  const last = Math.max(0, ...level);
  const step = Math.min(14, (COL_GAP - 46) / Math.max(1, last));
  return new Map(order.map((g, i) => [g[0]!.key, COL_GAP / 2 + (level[i]! - last / 2) * step]));
}

/** Right angles with rounded corners through the given points. */
function rounded(points: [number, number][]) {
  let path = `M ${points[0]![0]} ${points[0]![1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [[x0, y0], [x, y], [x2, y2]] = [points[i - 1]!, points[i]!, points[i + 1]!];
    const r = Math.min(CORNER, Math.hypot(x - x0, y - y0) / 2, Math.hypot(x2 - x, y2 - y) / 2);
    path += ` L ${x - Math.sign(x - x0) * r} ${y - Math.sign(y - y0) * r}` +
      ` Q ${x} ${y} ${x + Math.sign(x2 - x) * r} ${y + Math.sign(y2 - y) * r}`;
  }
  return `${path} L ${points.at(-1)!.join(' ')}`;
}

/** The way out of one card is the mirror image of the way into the next. */
function curve(x1: number, y1: number, x2: number, y2: number) {
  const reach = Math.max(40, (x2 - x1) * 0.48);
  return `M ${x1} ${y1} C ${x1 + reach} ${y1} ${x2 - reach} ${y2} ${x2} ${y2}`;
}

/**
 * Lines from left to right. The steps of one Task are joined by plain curves. Lines between Tasks, or around other
 * cards, keep to tracks: they rise and fall only between columns, and pass other cards only between rows or Task
 * boxes, so no line runs behind a card it does not join.
 */
export function routeEdges(links: Link[], nodes: LayoutNode[], lanes: LayoutLane[]): Map<string, string> {
  const end = ports(links);
  const laneOf = new Map(lanes.map(l => [l.taskId, l]));
  const channel = new Map<string, number>();
  const channels = new Map<number, Link[]>();
  for (const link of links) {
    const { from, to } = link;
    if (to.col - from.col < 2) continue;
    const below = from.y > to.y;
    if (from.taskId !== to.taskId) {
      const lane = laneOf.get(to.taskId)!;
      push(channels, below ? lane.y + lane.height + LANE_GAP / 2 : lane.y - LANE_GAP / 2, link);
    } else if (nodes.some(n => n.col > from.col && n.col < to.col && n.y <= Math.max(from.y, to.y) && n.y + n.height > Math.min(from.y, to.y))) {
      push(channels, below ? to.y + to.height + ROW_GAP / 2 : to.y - ROW_GAP / 2, link);
    }
  }
  for (const [y, list] of channels) {
    const reach: number[] = [];
    for (const link of list.sort((a, b) => a.from.col - b.from.col)) {
      let slot = reach.findIndex(col => col <= link.from.col);
      if (slot < 0) slot = reach.length;
      reach[slot] = link.to.col;
      // ponytail: three lines fit side by side. A fourth one over the same stretch shares the first.
      channel.set(link.id, y + [0, -6, 6][slot % 3]!);
    }
  }

  const curved = (l: Link) => l.from.taskId === l.to.taskId && !channel.has(l.id);
  // Lines out of one card share a trunk, and so do lines into one card.
  const bent = links.filter(l => !straight(l) && !curved(l));
  const leaving = new Map<string, Link[]>();
  for (const link of bent) push(leaving, link.from.point.id, link);
  const outOf = ({ from }: Link) => `from ${from.point.id}`;
  const into = (link: Link) => channel.has(link.id) || leaving.get(link.from.point.id)!.length === 1
    ? `to ${link.to.point.id} ${end.get(link.id)}` : outOf(link);

  const gaps = new Map<number, Rise[]>();
  for (const link of bent) {
    const via = channel.get(link.id);
    if (via !== undefined) push(gaps, link.from.col, { key: outOf(link), y1: middle(link.from), y2: via });
    push(gaps, link.to.col - 1, { key: into(link), y1: via ?? middle(link.from), y2: end.get(link.id)! });
  }
  const x = new Map([...gaps].map(([col, rises]) => [col, tracks(rises)]));

  return new Map(links.map(link => {
    const { id, from, to } = link;
    const [x1, y1, x2, y2] = [from.x + from.width, middle(from), to.x, end.get(id)!];
    if (curved(link)) return [id, curve(x1, y1, x2, middle(to))];
    if (straight(link)) return [id, `M ${x1} ${y1} L ${x2} ${y2}`];
    const via = channel.get(id);
    const last = x2 - COL_GAP + x.get(to.col - 1)!.get(into(link))!;
    if (via === undefined) return [id, rounded([[x1, y1], [last, y1], [last, y2], [x2, y2]])];
    const first = x1 + x.get(from.col)!.get(outOf(link))!;
    return [id, rounded([[x1, y1], [first, y1], [first, via], [last, via], [last, y2], [x2, y2]])];
  }));
}
