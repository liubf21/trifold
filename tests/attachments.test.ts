import assert from 'node:assert/strict';
import test from 'node:test';
import { hideImageLinks, nextImageNumber, showImageLinks } from '../web/src/lib/attachments.ts';

const url = (char: string) => `/api/attachments/${char.repeat(64)}.png`;

test('image links read as short labels and are restored on save', () => {
  const text = `Compare\n\n![图片 1](${url('a')})\n\nwith ![Image 2](${url('b')}) and [docs](https://example.com).`;
  const { shown, images } = hideImageLinks(text);
  assert.equal(shown, 'Compare\n\n[图片 1]\n\nwith [Image 2] and [docs](https://example.com).');
  assert.equal(showImageLinks(shown, images), text);
  // Moving a label moves its image; deleting it removes the image.
  assert.equal(showImageLinks('[Image 2] first, ![other] kept', images), `![Image 2](${url('b')}) first, ![other] kept`);
});

test('a label keeps its image whatever is typed next to it', () => {
  const one = `![图片 1](${url('a')})`;
  const two = `![图片 2](${url('b')})`;
  const { images } = hideImageLinks(`${one} ${two}`);
  for (const [before, after] of [['', '(before)'], ['', '。'], ['（', '）'], ['(', ')'], ['见', '的左上角'], ['[', ']'], ['!', ''], ['', '[1]'], ['', ': x']]) {
    assert.equal(showImageLinks(`${before}[图片 2]${after}，[图片 1]`, images), `${before}${two}${after}，${one}`);
  }
});

test('images that share a name, or a name typed as text, get labels of their own', () => {
  const twice = `![图片 1](${url('a')}) ![图片 1](${url('b')}) ![图片 2](${url('c')}) ![图片 1](${url('a')})`;
  const dup = hideImageLinks(twice);
  assert.equal(dup.shown, '[图片 1] [图片 3] [图片 2] [图片 1]');
  assert.equal(showImageLinks(dup.shown, dup.images), twice);
  assert.equal(showImageLinks('[图片 3]', dup.images), `![图片 1](${url('b')})`);
  const typed = `see [图片 1] and [图片 2]\n\n![图片 1](${url('a')})`;
  const kept = hideImageLinks(typed);
  assert.equal(kept.shown, 'see [图片 1] and [图片 2]\n\n[图片 3]');
  assert.equal(showImageLinks(kept.shown, kept.images), typed);
  const other = '![chart](https://example.com/a.png)';
  assert.equal(hideImageLinks(other).shown, other);
});

test('new images are numbered after the ones already in the text', () => {
  assert.equal(nextImageNumber('no images'), 1);
  assert.equal(nextImageNumber(`![图片 1](${url('a')}) ![Image 4](${url('b')}) ![x](${url('c')})`), 5);
});
