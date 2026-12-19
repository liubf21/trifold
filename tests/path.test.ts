import assert from 'node:assert/strict';
import test from 'node:test';
import { shortPath, tildePath } from '../web/src/lib/path.ts';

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

test('tildePath only swaps the home folder for ~ and keeps every other folder', () => {
  for (const [path, shown] of [
    ['/Users' + '/sample/.local/bin/dsh', '~/.local/bin/dsh'],
    ['/home/sample/a/b/c/bin/tool', '~/a/b/c/bin/tool'],
    ['C:\\Users\\sample\\AppData\\Local\\bin\\tool.exe', '~\\AppData\\Local\\bin\\tool.exe'],
    ['/opt/homebrew/bin/agy', '/opt/homebrew/bin/agy'],
    ['/Users' + 'x/sample/bin/tool', '/Users' + 'x/sample/bin/tool'],
    ['D:\\tools\\bin\\tool.exe', 'D:\\tools\\bin\\tool.exe'],
  ]) assert.equal(tildePath(path), shown);
});
