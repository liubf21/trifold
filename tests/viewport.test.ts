import assert from 'node:assert/strict';
import test from 'node:test';
import { hold, inReach, nearest, reveal, revealWithInput, shows, zoomAt } from '../web/src/lib/viewport.ts';

const pane = { width: 800, height: 600 };
const card = { x: 700, y: 100, width: 276, height: 124 };

test('reveal pans only as far as needed, at any zoom', () => {
  const view = { x: 0, y: 0, scale: 1 };
  assert.deepEqual(reveal(view, card, pane), { x: -192, y: 0, scale: 1 });
  const half = { x: 0, y: 0, scale: 0.5 };
  assert.equal(reveal(half, card, pane), half);
  assert.deepEqual(reveal({ x: 0, y: 450, scale: 1 }, { ...card, x: 100 }, pane), { x: 0, y: 312, scale: 1 });
  // Revealing is stable: the result never needs a second pan, whatever the rounding.
  for (let i = 1; i < 200; i++) {
    const once = reveal({ x: i / 7, y: -i / 3, scale: 0.35 + i / 137 }, card, pane);
    assert.equal(reveal(once, card, pane), once);
  }
  // Wider than the pane: show its leading edge instead of oscillating.
  assert.equal(reveal(view, card, { width: 200, height: 600 }).x, 16 - 700);
});

test('reveal gives up padding before clipping a card at the narrowest split', () => {
  const narrow = { width: 252, height: 500 };
  const node = { ...card, width: 250 };
  const view = reveal({ x: 0, y: 0, scale: 1 }, node, narrow);
  assert.ok(shows(view, node, narrow));
  assert.equal(reveal(view, node, narrow), view);
});

test('hold cancels pane and layout movement on screen', () => {
  const view = { x: 10, y: 20, scale: 0.5 };
  // The planner pushed the pane down 200px and the sidebar freed 216px.
  assert.deepEqual(hold(view, { left: 216, top: 100 }, { left: 0, top: 300 }), { x: 226, y: -180, scale: 0.5 });
  assert.deepEqual(hold(view, { left: 0, top: 0 }, { left: 0, top: 0 }, card, { x: 700, y: 248 }), { x: 10, y: -54, scale: 0.5 });
  assert.equal(hold(view, { left: 5, top: 5 }, { left: 5, top: 5 }), view);
});

test('nearest ignores cards that are gone', () => {
  const nodes = [{ point: { id: 'a' }, ...card, x: 260, y: 240 }, { point: { id: 'b' }, ...card, x: 0 }];
  const view = { x: 0, y: 0, scale: 1 };
  assert.equal(nearest(view, pane, nodes, () => true)?.point.id, 'a');
  assert.equal(nearest(view, pane, nodes, id => id === 'b')?.point.id, 'b');
  assert.equal(nearest(view, pane, nodes, () => false), undefined);
});

test('inReach never leaves an empty pane, and leaves an ordinary view alone', () => {
  const world = { width: 1094, height: 725 };
  const view = { x: -300, y: 40, scale: 1 };
  assert.equal(inReach(view, world, pane), view);
  assert.deepEqual(inReach({ x: -9000, y: 9000, scale: 1 }, world, pane), { x: 160 - 1094, y: 600 - 160, scale: 1 });
  // A graph smaller than the margin stays entirely visible.
  assert.deepEqual(inReach({ x: 9000, y: -9000, scale: 0.1 }, world, pane), { x: 800 - 109.4, y: 0, scale: 0.1 });
});

test('zoomAt keeps the given point of the pane in place', () => {
  assert.deepEqual(zoomAt({ x: 100, y: 50, scale: 1 }, 2, 300, 150), { x: -100, y: -50, scale: 2 });
});

test('shows counts a card that touches the edge, and not one that crosses it', () => {
  const view = { x: -700, y: -100, scale: 1 };
  assert.equal(shows(view, card, pane), true);
  assert.equal(shows({ ...view, x: -701 }, card, pane), false);
});

test('opening details reveals the closest fitting input without zooming or sacrificing the selection', () => {
  const view = { x: -100, y: 0, scale: 1 };
  const selected = { ...card, x: 380, width: 250 };
  const input = { ...selected, x: 4 };
  const far = { ...input, y: 980 };
  const laptop = { width: 730, height: 600 };
  const both = revealWithInput(view, selected, laptop, [far, { ...input, x: -20 }, input]);
  assert.deepEqual(both, { x: 12, y: 0, scale: 1 });
  assert.equal(revealWithInput(both, selected, laptop, [input]), both);
  assert.equal(revealWithInput(view, selected, laptop, [far]), view);
  const narrow = { ...laptop, width: 510 };
  assert.deepEqual(revealWithInput(view, selected, narrow, [input]), reveal(view, selected, narrow));
});
