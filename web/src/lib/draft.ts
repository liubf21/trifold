import { imageLinks, showImageLinks } from './attachments.ts';

/** How a saved text reads in its box. A brief shows `[图片 1]` for an image link; a title or a result shows as saved. */
type Hide = (text: string) => { shown: string; images: Map<string, string> };
const plain: Hide = text => ({ shown: text, images: new Map() });

/** A text being edited over the saved one. It is a plain value, so every order of events can be tested. */
export interface Draft<Image = unknown> {
  /** The newest saved text known, and the time the server gave it. */
  base: string;
  at: string;
  /** Set while the draft is an edit of an older saved text than that one: the text it was made on, and its time. */
  from?: { text: string; at: string };
  /** What the box shows, and the image each label in it stands for. */
  draft: string;
  images: Map<string, string>;
  /** Pasted images not saved yet. */
  staged: Image[];
  /** The save still waiting for its result: the images it sent, whether its text was an edit, whether the text
   * was typed in since, and the saved text the draft last took up meanwhile. */
  saving?: { id: number; staged: Image[]; edited: boolean; typed: boolean; followed?: string };
}

export type DraftEvent<Image = unknown> =
  | { type: 'edit'; text: string }
  | { type: 'stage'; images: Image[] }
  /** Drop the edit and show the saved text. */
  | { type: 'reset' }
  /** `over`: the person, shown a newer saved text than the one they edited, chose to write over it. */
  | { type: 'save'; id: number; over?: boolean }
  | { type: 'saved'; id: number; text: string; at: string }
  | { type: 'failed'; id: number }
  /** The page shows a saved text, which may be older or newer than the one known. */
  | { type: 'server'; text: string; at: string };

const show = (text: string, hide: Hide) => { const { shown, images } = hide(text); return { draft: shown, images }; };

export const openDraft = <Image>(text: string, at: string, hide = plain): Draft<Image> =>
  ({ base: text, at, ...show(text, hide), staged: [] });

/** The draft as it is saved: each label is its image link again. */
export const draftText = (s: Draft) => showImageLinks(s.draft, s.images);

/** Whether the draft reads as a saved text does and each label in it stands for the same image. */
function matches(s: Draft, text: string, hide: Hide) {
  const saved = hide(text);
  return s.draft === saved.shown && draftText(s) === showImageLinks(saved.shown, saved.images);
}

/**
 * The time of the saved text the draft was made on, which a save names. The server refuses the save if another text
 * was saved since, so an edit begun before a change from elsewhere cannot write over it unseen.
 */
export const madeAt = (s: Draft) => (s.from ?? s).at;

/** An edit is a draft that reads differently from the saved text or stands for another image, or a pasted image. */
export const isDirty = (s: Draft, hide = plain) => s.staged.length > 0 || !matches(s, s.base, hide);

/**
 * The draft follows a new saved text only while it holds no edit of the text. An edit stays as typed, and stays an
 * edit of the text it was made on: no update and no failed save makes it an edit of a newer one, only the person
 * choosing to write over that one. Dropping the edit, or typing the newer text itself, leaves nothing to choose; a
 * saved text that reads as before has only moved its time. A save that succeeds makes its text the
 * saved one: a draft not typed in since shows it, a draft typed in since keeps that and gains the images the save
 * uploaded, unless it took them up with the saved text already. A save that fails changes nothing but the wait. No
 * result takes away text or an image that is not saved, and no image changes under a label in an edited draft.
 */
export function reduceDraft<Image>(s: Draft<Image>, e: DraftEvent<Image>, hide = plain): Draft<Image> {
  const next = step(s, e, hide);
  // Nothing is left to choose once the draft reads as the newest saved text, or that text as the one it was made on.
  return next.from && (next.from.text === next.base || matches(next, next.base, hide)) ? { ...next, from: undefined } : next;
}

function step<Image>(s: Draft<Image>, e: DraftEvent<Image>, hide: Hide): Draft<Image> {
  switch (e.type) {
    // Typing is recorded, not told from the text: the same words typed again are an edit all the same.
    case 'edit': return { ...s, draft: e.text, saving: s.saving && { ...s.saving, typed: true } };
    case 'stage': return { ...s, staged: e.images };
    // Dropping the edit while it saves leaves nothing of it to keep when the answer comes.
    case 'reset':
      return { ...s, ...show(s.base, hide), staged: [],
        saving: s.saving && { ...s.saving, edited: false, typed: false, followed: s.base } };
    // One save at a time: a second one, while the first waits, is not sent.
    case 'save':
      return s.saving ? s : { ...s, from: e.over ? undefined : s.from,
        saving: { id: e.id, staged: s.staged, edited: !matches(s, s.base, hide), typed: false } };
    case 'failed': return s.saving?.id === e.id ? { ...s, saving: undefined } : s;
    case 'server': {
      // ponytail: server times order the texts; two saves in one millisecond tie, and the next refresh settles it.
      if (e.at < s.at) return s;
      const next = { ...s, base: e.text, at: e.at };
      // A text sent to be saved stays an edit until the answer, even if the saved text comes to read the same meanwhile.
      const edited = s.saving ? s.saving.edited || s.saving.typed : !matches(s, s.base, hide);
      // An edited draft keeps its labels' images: one removed or replaced elsewhere is saved back with the draft.
      if (edited && !matches(s, e.text, hide)) return { ...next, from: s.from ?? { text: s.base, at: s.at } };
      return { ...next, ...show(e.text, hide), saving: s.saving && { ...s.saving, followed: e.text } };
    }
    case 'saved': {
      const sent = s.saving;
      if (sent?.id !== e.id) return s;
      // A newer text from elsewhere already replaced what this save wrote.
      const newest = e.at < s.at ? s : { base: e.text, at: e.at };
      const staged = s.staged.filter(image => !sent.staged.includes(image));
      // What was typed since is an edit of the text this save wrote, whatever was saved after it.
      const from = sent.typed && e.at < s.at ? { text: e.text, at: e.at } : undefined;
      const next = { ...s, base: newest.base, at: newest.at, from, saving: undefined, staged };
      if (!sent.typed) return { ...next, ...show(next.base, hide) };
      // The save added its images as links after the text. The draft typed in since has no label for them yet,
      // unless it took up this very text before the answer came.
      const added = sent.staged.length && sent.followed !== e.text ? imageLinks(e.text).slice(-sent.staged.length) : [];
      return added.length ? { ...next, ...show([draftText(s), ...added].filter(Boolean).join('\n\n'), hide) } : next;
    }
  }
}
