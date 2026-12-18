export interface ViewportTransform {
  x: number;
  y: number;
  scale: number;
  /** Made by 适配: keep showing the whole graph. Panning and zooming build a view without it. */
  whole?: boolean;
}

interface Box { x: number; y: number; width: number; height: number }
type Size = Pick<Box, 'width' | 'height'>;

const PAD = 16;
/** The zoom controls float over the bottom of the canvas. */
const PAD_BOTTOM = 64;

const overflow = (start: number, length: number, min: number, max: number) =>
  // A card larger than the pane keeps its leading edge visible.
  start < min || length > max - min ? min - start : Math.min(0, max - start - length);

/** The smallest pan that shows the whole card. Returns the same object when it already fits. */
export function reveal(view: ViewportTransform, node: Box, pane: Size): ViewportTransform {
  const width = node.width * view.scale;
  const inset = width <= pane.width ? Math.min(PAD, (pane.width - width) / 2) : PAD;
  const dx = overflow(view.x + node.x * view.scale, width, inset, pane.width - inset);
  const dy = overflow(view.y + node.y * view.scale, node.height * view.scale, PAD, pane.height - PAD_BOTTOM);
  // Half a pixel of rounding is not hidden. Without this a card just revealed can count as cut off.
  return Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5 ? { ...view, x: view.x + dx, y: view.y + dy } : view;
}

/** On opening details, keep one direct input in view if it fits at the current zoom. */
export function revealWithInput(view: ViewportTransform, node: Box, pane: Size, inputs: Box[]): ViewportTransform {
  const selected = reveal(view, node, pane);
  let best = selected;
  let distance = Infinity;
  for (const input of inputs) {
    const candidate = reveal(selected, input, pane);
    if (candidate === selected) return selected;
    if (reveal(candidate, node, pane) !== candidate) continue;
    const pan = Math.hypot(candidate.x - view.x, candidate.y - view.y);
    if (pan < distance) {
      best = candidate;
      distance = pan;
    }
  }
  return best;
}

/** Whether the whole card is on screen, however close to the edge. */
export function shows(view: ViewportTransform, node: Box, pane: Size): boolean {
  const x = view.x + node.x * view.scale;
  const y = view.y + node.y * view.scale;
  return x >= 0 && y >= 0 && x + node.width * view.scale <= pane.width && y + node.height * view.scale <= pane.height;
}

/** Whether any of the card is on screen. */
export function touches(view: ViewportTransform, node: Box, pane: Size): boolean {
  const x = view.x + node.x * view.scale;
  const y = view.y + node.y * view.scale;
  return x < pane.width && y < pane.height && x + node.width * view.scale > 0 && y + node.height * view.scale > 0;
}

/** Keep the same content under the same screen pixel after the pane's origin or a card's layout position moved. */
export function hold(
  view: ViewportTransform, pane: { left: number; top: number }, nextPane: { left: number; top: number },
  anchor?: Pick<Box, 'x' | 'y'>, nextAnchor?: Pick<Box, 'x' | 'y'>,
): ViewportTransform {
  const x = view.x + pane.left - nextPane.left + (anchor && nextAnchor ? (anchor.x - nextAnchor.x) * view.scale : 0);
  const y = view.y + pane.top - nextPane.top + (anchor && nextAnchor ? (anchor.y - nextAnchor.y) * view.scale : 0);
  return x === view.x && y === view.y ? view : { ...view, x, y };
}

/** The surviving card closest to the middle of the pane: what the reader is most likely looking at. */
export function nearest<T extends Box & { point: { id: string } }>(
  view: ViewportTransform, pane: Size, nodes: T[], survives: (id: string) => boolean,
): T | undefined {
  const distance = (n: T) => Math.hypot(
    view.x + (n.x + n.width / 2) * view.scale - pane.width / 2,
    view.y + (n.y + n.height / 2) * view.scale - pane.height / 2);
  return nodes.filter(n => survives(n.point.id)).sort((a, b) => distance(a) - distance(b))[0];
}

/** Keep part of the graph in the pane, so no scroll, drag or zoom can leave the reader with an empty canvas. */
export function inReach(view: ViewportTransform, world: Size, pane: Size): ViewportTransform {
  const keep = (start: number, length: number, room: number) => {
    const part = Math.min(160, length, room);
    return Math.max(part - length, Math.min(room - part, start));
  };
  const x = keep(view.x, world.width * view.scale, pane.width);
  const y = keep(view.y, world.height * view.scale, pane.height);
  return x === view.x && y === view.y ? view : { ...view, x, y };
}

/** Zoom while the given point of the pane stays where it is. */
export function zoomAt(view: ViewportTransform, scale: number, x: number, y: number): ViewportTransform {
  const ratio = scale / view.scale;
  return { scale, x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio };
}
