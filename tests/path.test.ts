import assert from 'node:assert/strict';
import test from 'node:test';
import { shortPath } from '../web/src/lib/path.ts';

test('shortPath shortens long paths and leaves the rest exactly as they are', () => {
  for (const [path, short] of [
    ['/Users' + '/sample/code/team/app', '~/code/team/app'],
    ['/home/sample/a/b/c/app', '~/…/c/app'],
    ['/home/sample', '~'],
    ['/srv/repo', '/srv/repo'],
    ['/var/tmp/x/workspace/app', '…/workspace/app'],
    ['projects/demo', 'projects/demo'],
    ['C:\\', 'C:\\'],
    ['C:\\Users\\sample\\a\\b\\c\\app', '~\\…\\c\\app'],
    ['\\\\server\\share', '\\\\server\\share'],
  ]) assert.equal(shortPath(path), short);
});
