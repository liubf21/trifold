import { ATTACHMENT_URL } from '../../../shared/types.ts';

const IMAGE = new RegExp(String.raw`!\[([^\]\n]*)\]\((${ATTACHMENT_URL.source})\)`, 'g');

/** The stored text keeps `![图片 1](/api/attachments/…)`. People read and edit `[图片 1]`. */
export function hideImageLinks(text: string) {
  const urls = new Map<string, string>();
  const shown = text.replace(IMAGE, (raw: string, alt: string, url: string) => {
    const label = `[${alt}]`;
    // Two images under one label cannot both be restored, so the later one stays as written.
    if (!alt || (urls.get(label) ?? url) !== url) return raw;
    urls.set(label, url);
    return label;
  });
  // Text that already says `[图片 1]` would come back as an image; leave such text as it is.
  return showImageLinks(shown, urls) === text ? { shown, urls } : { shown: text, urls: new Map<string, string>() };
}

export function showImageLinks(shown: string, urls: Map<string, string>) {
  return shown.replace(/(!?)(\[[^\]\n]*\])(?!\()/g, (raw: string, bang: string, label: string) =>
    !bang && urls.has(label) ? `!${label}(${urls.get(label)})` : raw);
}

/** New images continue after the highest number the text already uses. */
export function nextImageNumber(text: string) {
  return Math.max(0, ...Array.from(text.matchAll(IMAGE), match => Number(/\d+$/.exec(match[1])?.[0]) || 0)) + 1;
}
