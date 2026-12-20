import { ATTACHMENT_URL } from '../../../shared/types.ts';

const IMAGE = new RegExp(String.raw`!\[([^\]\n]*)\]\((${ATTACHMENT_URL.source})\)`, 'g');

/**
 * The stored text keeps `![图片 1](/api/attachments/…)`. People read and edit `[图片 1]`.
 * Each image gets a label nothing else in the text uses, so a label always restores to its own image.
 * An image that had to be renamed is saved under the name it was shown with, so the number stays with it.
 */
export function hideImageLinks(text: string) {
  const found = Array.from(text.matchAll(IMAGE)).filter(match => match[1]);
  const plain = text.replace(IMAGE, '\n');
  const labels = new Map<string, string>();
  const images = new Map<string, string>();
  const free = (label: string) => !images.has(label) && !plain.includes(label);
  const name = (raw: string, label: string, url: string) => { labels.set(raw, label); images.set(label, `!${label}(${url})`); };
  for (const [raw, alt, url] of found) if (!labels.has(raw) && free(`[${alt}]`)) name(raw, `[${alt}]`, url);
  // A name already taken by another image or by typed text: number this one after the rest.
  let next = nextImageNumber(text);
  for (const [raw, alt, url] of found) {
    if (labels.has(raw)) continue;
    const prefix = alt.replace(/\d+$/, '');
    while (!free(`[${prefix}${next}]`)) next++;
    name(raw, `[${prefix}${next}]`, url);
  }
  const label = (raw: string) => labels.get(raw) ?? raw;
  const shown = text.replace(IMAGE, label);
  // Last resort for text no label scheme can round-trip: show it as stored.
  return showImageLinks(shown, images) === text.replace(IMAGE, raw => images.get(label(raw)) ?? raw)
    ? { shown, images } : { shown: text, images: new Map<string, string>() };
}

/** Every label still in the edited text becomes its image again, whatever now stands next to it. */
export function showImageLinks(shown: string, images: Map<string, string>) {
  if (!images.size) return shown;
  const labels = Array.from(images.keys(), label => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return shown.replace(new RegExp(labels.join('|'), 'g'), label => images.get(label)!);
}

/** Every image link in the text, in order. */
export const imageLinks = (text: string) => text.match(IMAGE) ?? [];

/**
 * New images continue after the highest number the text already uses.
 * Numbers from 1e15 up are ignored: counting on from them would leave the range where `+ 1` still changes a number.
 */
export function nextImageNumber(text: string) {
  const number = (alt: string) => { const n = Number(/\d+$/.exec(alt)?.[0]); return n < 1e15 ? n : 0; };
  return Math.max(0, ...Array.from(text.matchAll(IMAGE), match => number(match[1]))) + 1;
}
