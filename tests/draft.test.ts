import assert from 'node:assert/strict';
import test from 'node:test';
import { hideImageLinks, nextImageNumber, showImageLinks } from '../web/src/lib/attachments.ts';
import { draftText, isDirty, madeAt, openDraft, reduceDraft, type Draft, type DraftEvent } from '../web/src/lib/draft.ts';

// A model of what a draft lives in: one person at one box, a server others also write to, and requests that arrive in
// any order. Every step is one thing that can happen next; a step that cannot happen now returns nothing.
//
// The model keeps its own account of the person (the text they mean to save: what they typed, with the image they were
// shown behind each label) and of the server (what it stored, what it told the page). What the draft must hold is
// worked out from that account alone. Nothing here is read back from the draft: a draft that drops text cannot make
// the model forget the text was typed.
const url = (image: number) => `/api/attachments/${image.toString(16).padStart(64, '0')}.png`;
const LINK = /!\[([^\]]*)\]\([^)]*\)/g;
// The same few texts are read over and over: remember how each shows.
const seen = new Map<string, ReturnType<typeof hideImageLinks>>();
const hide = (text: string) => seen.get(text) ?? seen.set(text, hideImageLinks(text)).get(text)!;
/** A text as the box saves it back: an image whose name was taken is saved under the label it was shown with. */
const stored = (text: string) => showImageLinks(hide(text).shown, hide(text).images);
const stamp = (clock: number) => String(clock).padStart(6, '0');

interface Saved { text: string; at: string }
interface World {
  /** The draft under test. No step reads it. */
  client: Draft<number>;
  /** A title or a result: no labels, no pasted images. */
  plain: boolean;
  server: Saved;
  /** The newest saved text the page was given. */
  known: Saved;
  /**
   * The saved text the person's own text was made on. It is `known` while the box holds just that text. Once it holds
   * something else, a newer text given to the page is one the person did not write on: only they can choose to.
   */
  made: Saved;
  /** The save on its way. */
  patch?: {
    id: number; text: string; images: number[];
    /** The time of the saved text the person's text was made on. The server refuses the save if it has stored another since. */
    base: string;
    /** The text was the person's own, not just the saved one. */
    edited: boolean;
    /** The person typed since. */
    typed: boolean;
    /** The box has taken up this save's stored text, so the labels of its images are in it already. */
    shown: boolean;
    /** Once the server has handled it: the stored text (null: refused) and the links it added for the images. */
    result?: Saved | null; links?: string[];
  };
  /** A read of the graph still on its way. It may be stale by the time it shows. */
  fetched?: Saved;
  /** The text the person means to save, while the server has not stored it: what they typed last, each label the image they saw. */
  intent: string | null;
  /** The pasted images waiting for a save. */
  held: number[];
  clock: number;
  count: number;
}

const start = (text: string, plain = false): World => {
  const saved = { text, at: stamp(0) };
  const client = plain ? openDraft<number>(text, saved.at) : openDraft<number>(text, saved.at, hide);
  return { client, plain, server: saved, known: saved, made: saved, intent: null, held: [], clock: 0, count: 0 };
};
const send = (w: World, e: DraftEvent<number>) => w.plain ? reduceDraft(w.client, e) : reduceDraft(w.client, e, hide);
const dirty = (w: World) => w.plain ? isDirty(w.client) : isDirty(w.client, hide);

/** What the box holds: the person's unsaved text, else the text they sent while its save waits, else the saved text. */
const box = (w: World) => w.intent ?? (w.patch?.edited ? w.patch.text : w.known.text);
/** A box that holds nothing of the person's own takes up each newer saved text. */
const follows = (w: World) => w.patch ? !(w.patch.edited || w.patch.typed) : w.intent === null;
const shownBy = (w: World, text: string) => !!w.patch?.result && w.patch.result.text === text;

/** The page is given a saved text. An older one than it has is ignored. */
const give = (w: World, saved: Saved): World => {
  if (saved.at < w.known.at) return w;
  return { ...w, known: saved, patch: w.patch && follows(w) ? { ...w.patch, shown: shownBy(w, saved.text) } : w.patch };
};
/** The person types `text`, each label meaning its image link. */
const edit = (w: World, text: string): World => ({
  ...w, client: send(w, { type: 'edit', text: w.plain ? text : hide(text).shown }), intent: text,
  patch: w.patch && { ...w.patch, typed: true },
});
/** `tie`: within the same millisecond as the write before. */
const write = (w: World, text: string, tie = false): World => {
  const clock = w.clock + (tie ? 0 : 1);
  return { ...w, server: { text, at: stamp(clock) }, clock };
};
/**
 * The server saves the text and adds the images after it, as the web client's upload does. It refuses a save made on
 * an older text than the one it holds, however the save got that late: held up on its way, or sent from a drawer since
 * closed and opened again. To the page that is one more save that failed.
 */
const land = (tie: boolean) => (w: World): World | undefined => {
  if (!w.patch || w.patch.result !== undefined) return;
  if (w.patch.base !== w.server.at) return { ...w, patch: { ...w.patch, result: null } };
  const { text, images, typed } = w.patch;
  const first = nextImageNumber(text);
  const links = images.map((image, index) => `![图片 ${first + index}](${url(image)})`);
  const next = write(w, [text, ...links].filter(Boolean).join('\n\n'), tie);
  // What was sent is saved now. What was typed after sending is not, even if it reads the same.
  return { ...next, patch: { ...w.patch, result: next.server, links }, intent: typed ? w.intent : null };
};
/** Someone else writes a text with another image behind every name. */
const otherImages = (w: World, text: string) => {
  let { count } = w;
  return { ...write(w, text.replace(LINK, (_, name) => `![${name}](${url(++count)})`)), count };
};

/** The person saves what the box holds, as an edit of the saved text it was made on. */
const save = (w: World, over = false): World => ({
  ...w, client: send(w, { type: 'save', id: w.count, over }), count: w.count + 1,
  patch: { id: w.count, text: box(w), images: w.held, base: w.made.at, edited: w.intent !== null, typed: false, shown: false },
});

const steps: Record<string, (w: World) => World | undefined> = {
  type: w => ({ ...edit(w, `${box(w)} w${w.count}`), count: w.count + 1 }),
  // Typing an old text back in, which also deletes every image label.
  back: w => box(w) === 'Brief' ? undefined : edit(w, 'Brief'),
  // Deleting everything in the box.
  clear: w => box(w) === '' ? undefined : edit(w, ''),
  paste: w => w.plain ? undefined : {
    ...w, client: send(w, { type: 'stage', images: [...w.held, w.count + 1] }), held: [...w.held, w.count + 1], count: w.count + 1,
  },
  // Undo, or Esc in a title: the person throws away the edit and the waiting images, also while a save is on its way.
  cancel: w => w.intent === null && !w.held.length && !w.patch ? undefined : {
    ...w, client: send(w, { type: 'reset' }), intent: null, held: [],
    patch: w.patch && { ...w.patch, edited: false, typed: false, shown: shownBy(w, w.known.text) },
  },
  // Also while a newer text than the one the person wrote on is known: the server will refuse it.
  save: w => w.patch || (w.intent === null && !w.held.length) ? undefined : save(w),
  // Shown that newer text, the person chooses to write theirs over it. Nothing else makes their text an edit of it.
  over: w => w.patch || w.made === w.known ? undefined : save({ ...w, made: w.known }, true),
  // Saving again while a save is on its way, as a title could: nothing more is sent.
  again: w => w.patch && { ...w, client: send(w, { type: 'save', id: w.count }), count: w.count + 1 },
  land: land(false),
  landTie: land(true),
  reject: w => w.patch && w.patch.result === undefined ? { ...w, patch: { ...w.patch, result: null } } : undefined,
  reply: w => {
    const sent = w.patch;
    if (!sent || sent.result === undefined) return;
    if (!sent.result) return { ...w, patch: undefined, client: send(w, { type: 'failed', id: sent.id }) };
    const next = {
      ...w, patch: undefined, client: send(w, { type: 'saved', id: sent.id, ...sent.result }),
      known: sent.result.at < w.known.at ? w.known : sent.result,
      // What was typed since was typed on the text this save wrote.
      made: sent.typed ? sent.result : w.made,
      held: w.held.filter(image => !sent.images.includes(image)),
    };
    // A box typed in since keeps that, and gains the images the save uploaded unless it shows them already. A box not
    // typed in since has nothing unsaved and shows the newest saved text.
    return sent.typed && sent.images.length && !sent.shown
      ? { ...next, intent: stored([w.intent, ...sent.links!].filter(Boolean).join('\n\n')) } : next;
  },
  elsewhere: w => ({ ...write(w, `Elsewhere ${w.count}`), count: w.count + 1 }),
  elsewhereTie: w => ({ ...write(w, `Elsewhere ${w.count}`, true), count: w.count + 1 }),
  // Someone else changes another part of the Point: the text stays, its time moves.
  touch: w => write(w, w.server.text),
  // Someone else deletes the images and leaves the words.
  unpaste: w => w.server.text.search(LINK) >= 0 ? write(w, w.server.text.replace(/\s*!\[[^\]]*\]\([^)]*\)/g, '')) : undefined,
  // Someone else puts another image behind each name and leaves the words.
  swap: w => w.server.text.search(LINK) >= 0 ? otherImages(w, w.server.text) : undefined,
  // Someone else writes the very words in the person's box, with another image behind each label.
  echo: w => w.intent === null ? undefined : otherImages(w, w.intent),
  fetch: w => w.fetched === w.server ? undefined : { ...w, fetched: w.server },
  show: w => w.fetched && { ...give({ ...w, client: send(w, { type: 'server', ...w.fetched }) }, w.fetched), fetched: undefined },
};

function step(w: World, name: string) {
  const stepped = steps[name](w);
  if (!stepped) return;
  // Nothing is unsaved once the text the person means to save is the newest one the page was given. While a save is on
  // its way that text is about to change, so what is typed then stays unsaved until the answer.
  const next = !stepped.patch && stepped.intent === stepped.known.text ? { ...stepped, intent: null } : stepped;
  // A box holding just the newest saved text holds nothing made on an older one. And a newer text that reads as the
  // one the person wrote on changes nothing under their text.
  return box(next) === next.known.text || next.known.text === next.made.text ? { ...next, made: next.known } : next;
}

function check(w: World, path: string[]) {
  const { client } = w;
  const where = `after ${path.join(', ')}`;
  assert.equal(client.base, w.known.text, `the newest saved text is the base ${where}`);
  assert.equal(client.at, w.known.at, `the time of the newest saved text ${where}`);
  // A save names the time of the text the person wrote on, not of a newer one they did not choose to write over.
  assert.equal(madeAt(client), w.made.at, `the time a save names ${where}`);
  // The choice to write over a newer text, or to take it, is offered exactly while there is one.
  if (!w.patch) assert.deepEqual(client.from, w.made === w.known ? undefined : w.made, `the saved text the edit was made on ${where}`);
  // Text typed and not saved stays as typed; a box with nothing typed shows the saved text.
  assert.equal(client.draft, w.plain ? box(w) : hide(box(w)).shown, `the box shows something else than the person's text ${where}`);
  // A save writes that text with, behind each label, the image the person was shown: none lost, swapped or added twice.
  assert.equal(draftText(client), w.plain ? box(w) : stored(box(w)), `a save would write something else ${where}`);
  assert.deepEqual(client.staged, w.held, `the pasted images waiting to be saved ${where}`);
  assert.equal(client.saving?.id, w.patch?.id, `the save on its way ${where}`);
  // Save and Undo are offered exactly while something is unsaved.
  if (!w.patch) assert.equal(dirty(w), w.intent !== null || w.held.length > 0, `unsaved, or not ${where}`);
}

/** Once every request is answered and the page is up to date, a box with nothing unsaved holds the saved text. */
function settles(w: World, path: string[]) {
  let end = w;
  for (const name of ['reply', 'fetch', 'show']) end = step(end, name) ?? end;
  check(end, [...path, '(settle)']);
  assert.equal(end.client.base, end.server.text, `the page ends up to date after ${path.join(', ')}`);
  if (end.intent === null && !end.patch && !end.held.length) {
    assert.equal(draftText(end.client), end.server.text, `a box with nothing unsaved saves as the saved text after ${path.join(', ')}`);
  }
}

const withImage = `Brief ![图片 1](${url(0)})`;

/** Tries every order of the named steps, up to `longest` of them, and returns how many it checked. */
function explore(w: World, names: string[], longest: number, path: string[] = []): number {
  check(w, path);
  settles(w, path);
  if (path.length === longest) return 0;
  let orders = 0;
  for (const name of names) {
    const next = step(w, name);
    if (next) orders += 1 + explore(next, names, longest, [...path, name]);
  }
  return orders;
}

const everyday = ['type', 'back', 'clear', 'paste', 'save', 'over', 'land', 'reject', 'reply', 'elsewhere', 'unpaste', 'fetch', 'show'];

test('no order of typing, pasting, saving and updates from elsewhere loses text or an image', t => {
  let orders = 0;
  for (const text of ['Brief', withImage]) orders += explore(start(text), everyday, 7);
  t.diagnostic(`checked ${orders} orders of up to 7 events`);
  // Fewer would mean the steps stopped applying and the search went quiet.
  assert.ok(orders > 500_000);
});

test('nor does any order with an undo or a second save while saving, a swapped image, or two writes in one millisecond', t => {
  let orders = 0;
  for (const text of ['Brief', withImage]) orders += explore(start(text), Object.keys(steps), 6);
  t.diagnostic(`checked ${orders} orders of up to 6 events`);
  assert.ok(orders > 500_000);
});

test('no order loses a title or a result, which have no images', t => {
  const orders = explore(start('Brief', true), Object.keys(steps), 7);
  t.diagnostic(`checked ${orders} orders of up to 7 events`);
  assert.ok(orders > 400_000);
});

/** Runs the named steps, each of which must be possible, checking after every one. */
function run(from: string | World, ...names: string[]) {
  let w = typeof from === 'string' ? start(from) : from;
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
  w = edit(w, 'Brief w0');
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
  const edited = run(withImage, 'type', 'unpaste', 'fetch', 'show', 'over', 'land', 'reply');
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

test('an emptied box stays empty, and is an edit', () => {
  // Fourth re-review: a reducer that put the saved text back into an emptied box passed every test.
  let w = run('Brief', 'clear');
  assert.deepEqual([w.client.draft, isDirty(w.client, hide)], ['', true]);
  w = run(w, 'elsewhere', 'fetch', 'show', 'over', 'land', 'reply');
  assert.deepEqual([w.server.text, w.client.draft, isDirty(w.client, hide)], ['', '', false]);
  // An image label goes with the rest, and so does the image.
  w = run(withImage, 'clear', 'save', 'land', 'reply');
  assert.equal(w.server.text, '');
});

test('a save made on a text since replaced is refused, until the person writes over the newer one', () => {
  // Fourth re-review: a save held up while the drawer was closed and opened again was answered after a newer save and
  // wrote over it. The server now refuses it. The drawer that sent the newer text sees nothing of that; a drawer whose
  // own save is the late one keeps its text unsaved.
  let w = run('Brief', 'type', 'save', 'elsewhere', 'land');
  assert.deepEqual([w.patch?.result, w.server.text], [null, 'Elsewhere 2']);
  w = run(w, 'reply');
  assert.deepEqual([w.client.draft, isDirty(w.client, hide), w.client.base], ['Brief w0', true, 'Brief']);
  // Saved again before the page has shown the newer text, it is refused again.
  w = run(w, 'save', 'land', 'reply');
  assert.equal(w.server.text, 'Elsewhere 2');
  // Fifth re-review: the page showing the newer text made the draft an edit of it, and the next save wrote over it
  // with no word. The draft stays an edit of the text it was made on, however often it is saved or refused.
  w = run(w, 'fetch', 'show', 'save', 'land', 'reply', 'save', 'land', 'reply');
  assert.deepEqual([w.server.text, w.client.draft, w.client.base, w.client.from?.text], ['Elsewhere 2', 'Brief w0', 'Elsewhere 2', 'Brief']);
  w = run(w, 'over', 'land', 'reply');
  assert.deepEqual([w.server.text, isDirty(w.client, hide), w.client.from], ['Brief w0', false, undefined]);
});

test('an edit begun before a change from elsewhere cannot be saved over it unseen', () => {
  // Fifth re-review: two tabs. This one types, the other saves, this one is told and saves.
  for (const plain of [false, true]) {
    let w = run(start('Brief', plain), 'type', 'elsewhere', 'fetch', 'show');
    assert.deepEqual([w.client.draft, w.client.base, madeAt(w.client)], ['Brief w0', 'Elsewhere 1', stamp(0)]);
    w = run(w, 'save', 'land', 'reply');
    assert.deepEqual([w.patch, w.server.text, w.client.draft], [undefined, 'Elsewhere 1', 'Brief w0']);
    // Typing on, a third text from elsewhere and another refusal leave it an edit of the first.
    w = run(w, 'type', 'elsewhere', 'fetch', 'show', 'save', 'land', 'reply');
    const [third, mine] = [w.server.text, w.client.draft];
    assert.notEqual(third, 'Elsewhere 1');
    assert.deepEqual([madeAt(w.client), w.client.base, isDirty(w.client)], [stamp(0), third, true]);
    // Dropping the edit takes the newest text, and the next edit is made on that.
    const dropped = run(w, 'cancel');
    assert.deepEqual([dropped.client.draft, dropped.client.from, isDirty(dropped.client)], [third, undefined, false]);
    assert.ok(run(dropped, 'type', 'save', 'land', 'reply').server.text.startsWith(third + ' w'));
    // Writing over it is refused in turn if yet another text was saved meanwhile, and that one is then to choose on.
    w = run(w, 'elsewhere', 'over', 'land', 'reply', 'fetch', 'show');
    assert.notEqual(w.server.text, third);
    assert.deepEqual([w.client.from?.text, w.client.draft, w.client.base], [third, mine, w.server.text]);
    w = run(w, 'over', 'land', 'reply');
    assert.deepEqual([w.server.text, w.client.from], [mine, undefined]);
  }
});

test('a change to another part of the Point, or back to the text edited, leaves nothing to choose', () => {
  let w = run('Brief', 'type', 'touch', 'fetch', 'show');
  assert.deepEqual([w.client.from, madeAt(w.client)], [undefined, stamp(1)]);
  assert.equal(run(w, 'save', 'land', 'reply').server.text, 'Brief w0');
  // Typing the newer text itself is taking it.
  w = run('Brief', 'type', 'elsewhere', 'fetch', 'show');
  w = step(edit(w, w.known.text), 'touch')!;
  check(w, ['typed the newer text']);
  assert.deepEqual([w.client.from, isDirty(w.client, hide)], [undefined, false]);
});

test('a title saves once at a time, and an edit dropped while it saves is not saved later', () => {
  // Fourth review: a second save was sent while the first waited, and the older answer won on the server.
  let w = run(start('Brief', true), 'type', 'save', 'again');
  assert.equal(w.client.saving?.id, w.patch?.id);
  w = run(w, 'land', 'reply');
  assert.deepEqual([w.client.draft, isDirty(w.client)], ['Brief w0', false]);
  // Esc while it saved left the old title in the box as an edit, and a blur wrote it over a newer title.
  w = run(start('Brief', true), 'type', 'save', 'type', 'cancel', 'land', 'reply', 'elsewhere', 'fetch', 'show');
  assert.deepEqual([w.client.draft, isDirty(w.client)], [w.server.text, false]);
  w = run(start('Brief', true), 'type', 'save', 'cancel', 'elsewhere', 'fetch', 'show', 'reject', 'reply');
  assert.deepEqual([w.client.draft, isDirty(w.client)], [w.server.text, false]);
});

test('an image replaced elsewhere under the same name does not change under an edited draft', () => {
  // Fourth review: the draft was shown with the new image and saved the old one.
  let w = run(withImage, 'type', 'swap', 'fetch', 'show');
  assert.ok(draftText(w.client).includes(url(0)) && isDirty(w.client, hide));
  w = run(w, 'over', 'land', 'reply');
  assert.equal(w.server.text, `${withImage} w0`);
  // The same words with the new image: Save went away and the draft took the new image without a word.
  w = run(withImage, 'type', 'echo', 'fetch', 'show');
  assert.equal(w.client.draft, hide(w.server.text).shown);
  assert.ok(draftText(w.client).includes(url(0)) && isDirty(w.client, hide));
  // Undo takes the saved text, and its image with it. So does a draft that was not edited.
  assert.equal(draftText(run(w, 'cancel').client), w.server.text);
  w = run(withImage, 'swap', 'fetch', 'show');
  assert.deepEqual([draftText(w.client), isDirty(w.client, hide)], [w.server.text, false]);
});

test('an image the box already shows is not added again when its save is answered', () => {
  // Fourth review: the page showed the saved text before the answer came, and typing in between doubled the image.
  let w = run('Brief', 'paste', 'save', 'land', 'fetch', 'show', 'type', 'reply');
  assert.equal(w.client.draft, 'Brief\n\n[图片 1] w2');
  // Its label deleted in between stays deleted.
  w = run('Brief', 'paste', 'save', 'land', 'fetch', 'show', 'back', 'reply');
  assert.equal(w.client.draft, 'Brief');
  // An undo while saving shows the saved text, image and all, just the same.
  w = run('Brief', 'type', 'paste', 'save', 'land', 'fetch', 'show', 'cancel', 'type', 'reply');
  assert.equal(w.client.draft, 'Brief w0\n\n[图片 1] w3');
});
