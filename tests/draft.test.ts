import assert from 'node:assert/strict';
import test from 'node:test';
import { hideImageLinks, nextImageNumber } from '../web/src/lib/attachments.ts';
import { draftText, isDirty, openDraft, reduceDraft, type Draft, type DraftEvent } from '../web/src/lib/draft.ts';

// A small model of what a draft lives in: one person at one box, a server others also write to, and requests that
// arrive in any order. Every step is one thing that can happen next; a step that cannot happen now returns nothing.
const url = (image: number) => `/api/attachments/${image.toString(16).padStart(64, '0')}.png`;
// The same few texts are read over and over: remember how each shows.
const seen = new Map<string, ReturnType<typeof hideImageLinks>>();
const hide = (text: string) => seen.get(text) ?? seen.set(text, hideImageLinks(text)).get(text)!;
const shown = (text: string) => hide(text).shown;
const stamp = (clock: number) => String(clock).padStart(6, '0');

interface Saved { text: string; at: string }
interface World {
  client: Draft<number>;
  server: Saved;
  /** The newest saved text the page was given. */
  known: Saved;
  /** The save on its way: what it sent, whether the person typed since and, once the server has handled it, the result (null: rejected). */
  patch?: { id: number; text: string; images: number[]; typed?: boolean; result?: Saved | null };
  /** A read of the graph still on its way. It may be stale by the time it shows. */
  fetched?: Saved;
  /** What the person typed last, while it is not saved. */
  intent: string | null;
  /** Each pasted image the person has not thrown away: uploaded, its label shown to them, given up to a newer text. */
  images: { image: number; saved?: boolean; shown?: boolean; released?: boolean }[];
  clock: number;
  count: number;
}

const start = (text: string): World => {
  const saved = { text, at: stamp(0) };
  // The image already in the text counts as pasted, saved and shown.
  const images = text.includes(url(0)) ? [{ image: 0, saved: true, shown: true }] : [];
  return { client: openDraft(text, saved.at, hide), server: saved, known: saved, intent: null, images, clock: 0, count: 0 };
};
const send = (w: World, e: DraftEvent<number>) => reduceDraft(w.client, e, hide);
/** The page is given a saved text. A person with nothing unsaved gives up the images it no longer holds. */
const give = (w: World, saved: Saved): World => saved.at < w.known.at ? w : {
  ...w, known: saved,
  images: w.intent === null ? w.images.map(i => i.saved && !saved.text.includes(url(i.image)) ? { ...i, released: true } : i) : w.images,
};
const edit = (w: World, text: string): World =>
  ({ ...w, client: send(w, { type: 'edit', text }), intent: text, patch: w.patch && { ...w.patch, typed: true } });
const write = (w: World, text: string): World => ({ ...w, server: { text, at: stamp(w.clock + 1) }, clock: w.clock + 1 });

const steps: Record<string, (w: World) => World | undefined> = {
  type: w => ({ ...edit(w, `${w.client.draft} w${w.count}`), count: w.count + 1 }),
  // Typing an old text back in, which also deletes every image label.
  back: w => w.client.draft === 'Brief' ? undefined : { ...edit(w, 'Brief'), images: w.images.filter(i => !i.shown) },
  paste: w => ({ ...w, client: send(w, { type: 'stage', images: [...w.client.staged, w.count + 1] }), images: [...w.images, { image: w.count + 1 }], count: w.count + 1 }),
  save: w => w.patch || !isDirty(w.client, hide) ? undefined : {
    ...w, client: send(w, { type: 'save', id: w.count }), count: w.count + 1,
    patch: { id: w.count, text: draftText(w.client), images: w.client.staged },
  },
  // The server saves the text and adds the images after it, as the web client's upload does.
  land: w => {
    if (!w.patch || w.patch.result !== undefined) return;
    const { text, images, typed } = w.patch;
    const first = nextImageNumber(text);
    const next = write(w, [text, ...images.map((image, index) => `![图片 ${first + index}](${url(image)})`)].filter(Boolean).join('\n\n'));
    return {
      // What was sent is saved now. What was typed after sending is not, even if it reads the same.
      ...next, patch: { ...w.patch, result: next.server }, intent: typed ? w.intent : null,
      images: w.images.map(i => images.includes(i.image) ? { ...i, saved: true } : i),
    };
  },
  reject: w => w.patch && w.patch.result === undefined ? { ...w, patch: { ...w.patch, result: null } } : undefined,
  reply: w => {
    if (!w.patch?.result && w.patch?.result !== null) return;
    const { id, result, images } = w.patch;
    if (!result) return { ...w, patch: undefined, client: send(w, { type: 'failed', id }) };
    const next = give({ ...w, patch: undefined, client: send(w, { type: 'saved', id, ...result }) }, result);
    return { ...next, images: next.images.map(i => images.includes(i.image) ? { ...i, shown: true } : i) };
  },
  elsewhere: w => ({ ...write(w, `Elsewhere ${w.count}`), count: w.count + 1 }),
  // Someone else deletes the images and leaves the words.
  unpaste: w => shown(w.server.text) === w.server.text ? undefined : write(w, w.server.text.replace(/\s*!\[[^\]]*\]\([^)]*\)/g, '')),
  fetch: w => w.fetched?.at === w.server.at ? undefined : { ...w, fetched: w.server },
  show: w => w.fetched && { ...give({ ...w, client: send(w, { type: 'server', ...w.fetched }) }, w.fetched), fetched: undefined },
};

function step(w: World, name: string) {
  const next = steps[name](w);
  // Nothing is unsaved once the draft reads as the newest text the page was given. While a save is on its way that
  // text is about to change, so what is typed then stays unsaved until the answer.
  return next && (!next.patch && shown(next.known.text) === next.client.draft ? { ...next, intent: null } : next);
}

function check(w: World, path: string[]) {
  const { client, intent } = w;
  const where = `after ${path.join(', ')}`;
  assert.equal(client.base, w.known.text, `the newest saved text is the base ${where}`);
  // Typed text that is not saved stays, and can still be saved. A save may add its image labels after it.
  if (intent !== null) {
    assert.ok(client.draft.startsWith(intent) && /^(\n\n\[图片 \d+\])*$/.test(client.draft.slice(intent.length)),
      `unsaved text ${JSON.stringify(intent)} became ${JSON.stringify(client.draft)} ${where}`);
    assert.ok(w.patch || isDirty(client, hide), `unsaved text cannot be saved ${where}`);
  }
  // A pasted image waits with the draft until its save succeeds, then stays in what the draft saves.
  for (const { image, saved, shown, released } of w.images) {
    if (!saved || !shown) assert.ok(client.staged.includes(image), `pasted image ${image} is gone ${where}`);
    else if (!released) assert.ok(draftText(client).includes(url(image)), `the next save drops image ${image} ${where}`);
  }
}

/** Once every request is answered and the page is up to date, a box with nothing unsaved shows the saved text. */
function settles(w: World, path: string[]) {
  let end = w;
  for (const name of ['reply', 'fetch', 'show']) end = step(end, name) ?? end;
  check(end, [...path, '(settle)']);
  assert.equal(end.client.base, end.server.text, `the page ends up to date after ${path.join(', ')}`);
  if (end.intent === null && !end.patch && !end.client.staged.length) {
    assert.equal(end.client.draft, shown(end.server.text), `a box with nothing unsaved shows the saved text after ${path.join(', ')}`);
  }
}

const withImage = `Brief ![图片 1](${url(0)})`;

test('no order of typing, pasting, saving and updates from elsewhere loses text or an image', t => {
  const LONGEST = 7;
  let orders = 0;
  const explore = (w: World, path: string[]) => {
    check(w, path);
    settles(w, path);
    if (path.length === LONGEST) return;
    for (const name of Object.keys(steps)) {
      const next = step(w, name);
      if (!next) continue;
      orders++;
      explore(next, [...path, name]);
    }
  };
  for (const text of ['Brief', withImage]) explore(start(text), []);
  t.diagnostic(`checked ${orders} orders of up to ${LONGEST} events`);
  // Fewer would mean the steps stopped applying and the search went quiet.
  assert.ok(orders > 500_000);
});

/** Runs the named steps, each of which must be possible, checking after every one. */
function run(text: string, ...names: string[]) {
  let w = start(text);
  names.forEach((name, index) => {
    const next = step(w, name);
    assert.ok(next, `${name} cannot happen at step ${index + 1}`);
    w = next;
    check(w, names.slice(0, index + 1));
  });
  return w;
}

test('saving text with a pasted image leaves nothing to save', () => {
  // First review: the saved text gained a link the draft lacked, so the draft read as an edit and a second save dropped the image.
  const w = run('Brief', 'type', 'paste', 'save', 'land', 'reply');
  assert.equal(w.client.draft, 'Brief w0\n\n[图片 1]');
  assert.ok(!isDirty(w.client, hide));
  assert.equal(draftText(w.client), w.server.text);
});

test('the saved text typed again after a change from elsewhere is an edit', () => {
  // Second review: save A, B arrives, type A again, C arrives.
  let w = run('Brief', 'type', 'save', 'land', 'reply', 'elsewhere', 'fetch', 'show');
  assert.equal(w.client.draft, 'Elsewhere 2');
  w = { ...w, client: send(w, { type: 'edit', text: 'Brief w0' }), intent: 'Brief w0' };
  for (const name of ['elsewhere', 'fetch', 'show']) w = step(w, name)!;
  check(w, ['save A', 'B', 'type A', 'C']);
  assert.equal(w.client.draft, 'Brief w0');
  assert.ok(isDirty(w.client, hide));
});

test('text typed after a save, before the page shows it, keeps the image that save uploaded', () => {
  // Third review, first finding: the save is answered while the graph still shows the old text.
  const w = run('Brief', 'fetch', 'type', 'paste', 'save', 'land', 'reply', 'type', 'show', 'fetch', 'show', 'save', 'land', 'reply');
  assert.equal(w.client.draft, 'Brief w0\n\n[图片 1] w3');
  assert.ok(w.server.text.includes(url(2)), 'the second save keeps the image');
  assert.ok(!isDirty(w.client, hide));
});

test('a save rejected after a change from elsewhere showed keeps the draft and its images', () => {
  // Third review, second finding.
  const w = run('Brief', 'type', 'paste', 'save', 'elsewhere', 'fetch', 'show', 'reject', 'reply');
  assert.equal(w.client.draft, 'Brief w0');
  assert.deepEqual(w.client.staged, [2]);
  assert.equal(w.client.base, 'Elsewhere 3');
  assert.ok(isDirty(w.client, hide));
});

test('a change from elsewhere that lands after a save, yet shows before its answer, ends up in the box', () => {
  const w = run('Brief', 'type', 'save', 'land', 'elsewhere', 'fetch', 'show', 'reply');
  assert.equal(w.client.draft, 'Elsewhere 2');
  assert.ok(!isDirty(w.client, hide));
});

test('text typed while a save is on its way stays, with the images that save uploaded', () => {
  // Third review: a result typed in while it saved was dropped when the save finished.
  let result = openDraft('Done.', stamp(0));
  result = reduceDraft(result, { type: 'edit', text: 'Done, mostly.' });
  result = reduceDraft(result, { type: 'save', id: 1 });
  result = reduceDraft(result, { type: 'edit', text: 'Done, mostly. One gap.' });
  result = reduceDraft(result, { type: 'saved', id: 1, text: 'Done, mostly.', at: stamp(1) });
  assert.equal(result.draft, 'Done, mostly. One gap.');
  assert.ok(isDirty(result));
  // The same words typed again are typing too: the draft is not replaced by a text that happens to match.
  const w = run('Brief', 'paste', 'save', 'type', 'land', 'paste', 'reply');
  assert.equal(w.client.draft, 'Brief w2\n\n[图片 1]');
  assert.deepEqual(w.client.staged, [4]);
});

test('an image deleted elsewhere stays in an edited draft and leaves a draft without edits', () => {
  // Third review: the label left in the draft was saved back as plain text.
  const edited = run(withImage, 'type', 'unpaste', 'fetch', 'show', 'save', 'land', 'reply');
  assert.equal(edited.server.text, `${withImage} w0`);
  const untouched = run(withImage, 'unpaste', 'fetch', 'show');
  assert.equal(untouched.client.draft, 'Brief');
  assert.ok(!isDirty(untouched.client, hide));
});

test('spaces count as text, as they do when saved', () => {
  // Third review: four leading spaces saved fine and were stripped when a change arrived from elsewhere.
  const indented = reduceDraft(openDraft('x', stamp(0)), { type: 'server', text: '    x\n', at: stamp(1) });
  assert.equal(indented.draft, '    x\n');
  const edit = reduceDraft(indented, { type: 'edit', text: 'x' });
  assert.ok(isDirty(edit));
  assert.equal(reduceDraft(edit, { type: 'server', text: 'y', at: stamp(2) }).draft, 'x');
});

test('an older text shown late, a stale answer and an undo', () => {
  let draft = reduceDraft(openDraft<number>('new', stamp(2)), { type: 'server', text: 'old', at: stamp(1) });
  assert.equal(draft.draft, 'new');
  draft = reduceDraft(reduceDraft(draft, { type: 'edit', text: 'mine' }), { type: 'stage', images: [1] });
  assert.equal(reduceDraft(draft, { type: 'saved', id: 9, text: 'other', at: stamp(3) }), draft);
  assert.equal(reduceDraft(draft, { type: 'failed', id: 9 }), draft);
  const undone = reduceDraft(draft, { type: 'reset' });
  assert.deepEqual([undone.draft, undone.staged, isDirty(undone)], ['new', [], false]);
});
