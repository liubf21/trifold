import { imageLinks, showImageLinks } from './attachments.ts';

/** How a saved text reads in its box. A brief shows `[图片 1]` for an image link; a title or a result shows as saved. */
type Hide = (text: string) => { shown: string; images: Map<string, string> };
const plain: Hide = text => ({ shown: text, images: new Map() });

/** A text being edited over the saved one. It is a plain value, so every order of events can be tested. */
export interface Draft<Image = unknown> {
  /** The newest saved text known, and the time the server gave it. */
  base: string;
  at: string;
  /** What the box shows, and the image each label in it stands for. */
  draft: string;
  images: Map<string, string>;
  /** Pasted images not saved yet. */
  staged: Image[];
  /** The save still waiting for its result: the images it sent, whether its text was an edit, and whether the text
   * was typed in since. */
  saving?: { id: number; staged: Image[]; edited: boolean; typed: boolean };
}

export type DraftEvent<Image = unknown> =
  | { type: 'edit'; text: string }
  | { type: 'stage'; images: Image[] }
  /** Drop the edit and show the saved text. */
  | { type: 'reset' }
  | { type: 'save'; id: number }
  | { type: 'saved'; id: number; text: string; at: string }
  | { type: 'failed'; id: number }
  /** The page shows a saved text, which may be older or newer than the one known. */
  | { type: 'server'; text: string; at: string };

const show = (text: string, hide: Hide) => { const { shown, images } = hide(text); return { draft: shown, images }; };

export const openDraft = <Image>(text: string, at: string, hide = plain): Draft<Image> =>
  ({ base: text, at, ...show(text, hide), staged: [] });

/** An edit is a draft that differs from how the saved text shows, or a pasted image. */
export const isDirty = (s: Draft, hide = plain) => s.staged.length > 0 || s.draft !== hide(s.base).shown;

/** The draft as it is saved: each label is its image link again. */
export const draftText = (s: Draft) => showImageLinks(s.draft, s.images);

/**
 * The draft follows a new saved text only while it holds no edit of the text. A save that succeeds makes its text the
 * saved one: a draft not typed in since shows it, a draft typed in since keeps that and gains the images the save
 * uploaded. A save that fails changes nothing but the wait. No result takes away text or an image that is not saved.
 */
export function reduceDraft<Image>(s: Draft<Image>, e: DraftEvent<Image>, hide = plain): Draft<Image> {
  switch (e.type) {
    // Typing is recorded, not told from the text: the same words typed again are an edit all the same.
    case 'edit': return { ...s, draft: e.text, saving: s.saving && { ...s.saving, typed: true } };
    case 'stage': return { ...s, staged: e.images };
    case 'reset': return { ...s, ...show(s.base, hide), staged: [] };
    case 'save':
      return s.saving ? s : { ...s, saving: { id: e.id, staged: s.staged, edited: s.draft !== hide(s.base).shown, typed: false } };
    case 'failed': return s.saving?.id === e.id ? { ...s, saving: undefined } : s;
    case 'server': {
      // ponytail: server times order the texts; two saves in one millisecond tie, and the next refresh settles it.
      if (e.at < s.at) return s;
      const next = { ...s, base: e.text, at: e.at };
      // A text sent to be saved stays an edit until the answer, even if the saved text comes to read the same meanwhile.
      const edited = s.saving ? s.saving.edited || s.saving.typed : s.draft !== hide(s.base).shown;
      // An edited draft keeps its labels' images, so an image removed elsewhere is saved back with the draft.
      return edited && s.draft !== hide(e.text).shown ? next : { ...next, ...show(e.text, hide) };
    }
    case 'saved': {
      const sent = s.saving;
      if (sent?.id !== e.id) return s;
      // A newer text from elsewhere already replaced what this save wrote.
      const newest = e.at < s.at ? s : { base: e.text, at: e.at };
      const staged = s.staged.filter(image => !sent.staged.includes(image));
      const next = { ...s, base: newest.base, at: newest.at, saving: undefined, staged };
      if (!sent.typed) return { ...next, ...show(next.base, hide) };
      // The save added its images as links after the text. The draft typed in since has no label for them yet.
      const added = sent.staged.length ? imageLinks(e.text).slice(-sent.staged.length) : [];
      return added.length ? { ...next, ...show([draftText(s), ...added].filter(Boolean).join('\n\n'), hide) } : next;
    }
  }
}
