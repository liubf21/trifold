import assert from 'node:assert/strict';
import test from 'node:test';
import { hideImageLinks, nextImageNumber, showImageLinks } from '../web/src/lib/attachments.ts';

const url = (char: string) => `/api/attachments/${char.repeat(64)}.png`;

test('image links read as short labels and are restored on save', () => {
  const text = `Compare\n\n![图片 1](${url('a')})\n\nwith ![Image 2](${url('b')}) and [docs](https://example.com).`;
  const { shown, urls } = hideImageLinks(text);
  assert.equal(shown, 'Compare\n\n[图片 1]\n\nwith [Image 2] and [docs](https://example.com).');
  assert.equal(showImageLinks(shown, urls), text);
  // Moving a label moves its image; deleting it removes the image.
  assert.equal(showImageLinks('[Image 2] first, ![other] kept', urls), `![Image 2](${url('b')}) first, ![other] kept`);
});

test('text that cannot be restored exactly is left as written', () => {
  const twice = `![图片 1](${url('a')}) ![图片 1](${url('b')})`;
  const { shown, urls } = hideImageLinks(twice);
  assert.equal(shown, `[图片 1] ![图片 1](${url('b')})`);
  assert.equal(showImageLinks(shown, urls), twice);
  const typed = `see [图片 1]\n\n![图片 1](${url('a')})`;
  assert.equal(hideImageLinks(typed).shown, typed);
  const other = '![chart](https://example.com/a.png)';
  assert.equal(hideImageLinks(other).shown, other);
});

test('new images are numbered after the ones already in the text', () => {
  assert.equal(nextImageNumber('no images'), 1);
  assert.equal(nextImageNumber(`![图片 1](${url('a')}) ![Image 4](${url('b')}) ![x](${url('c')})`), 5);
});
