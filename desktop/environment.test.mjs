import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parsePath, resolveEnvironment } from './environment.mjs';

const dock = '/usr/bin:/bin:/usr/sbin:/sbin';
const frame = path => `\x1e${path}\n\x1f`;

test('extracts one exported PATH amid startup noise, preserving spaces and order', () => {
  const path = '/a b:./bad::/usr/bin:relative:/a b:/bin';
  assert.deepEqual(parsePath('banner' + frame(path) + 'logout'), ['/a b', '/usr/bin', '/bin']);
  for (const output of [
    '/bin', frame(''), frame('.:relative'), frame('/a\n/bin'), frame('/a\0b'),
    frame('/bin') + frame('/usr/bin'), '\x1e/bin\n', '/bin\n\x1f', '\x1f/bin\n\x1e',
  ]) assert.deepEqual(parsePath(output), []);
});

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'Trifold PATH #'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: dock };
  const shell = join(home, 'login shell');
  function probe(script) {
    writeFileSync(shell, '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
    return resolveEnvironment({ shell, env });
  }
  return { home, env, probe };
}

test('probes once in HOME with closed stdin, keeps overrides and imports only PATH', async t => {
  const { home, env, probe } = fixture(t);
  env.TRIFOLD_CODEX_BIN = join(home, 'custom');
  const result = await probe(`
    [ "$1" = -ilc ] && [ "$PWD" -ef "$HOME" ] || exit 1
    if read line; then exit 1; fi
    echo hit >> calls
    echo banner
    export NO_IMPORT=secret TRIFOLD_CODEX_BIN=wrong
    export PATH="$HOME/my tools:$PATH"
    exec /bin/sh -c "$2"
  `);
  assert.equal(result.warning, undefined);
  assert.equal(result.env.PATH, [import.meta.dirname, join(home, 'my tools'), dock].join(':'));
  assert.equal(result.env.TRIFOLD_CODEX_BIN, env.TRIFOLD_CODEX_BIN);
  assert.equal(result.env.NO_IMPORT, undefined);
  assert.equal(env.PATH, dock);
  assert.equal(readFileSync(join(home, 'calls'), 'utf8'), 'hit\n');
});

test('failed, noisy and ambiguous probes use a sanitized fallback and tray warning', async t => {
  const { home, env, probe } = fixture(t);
  env.PATH = `/custom:.:${import.meta.dirname}:/usr/bin::/custom`;
  for (const result of [
    await resolveEnvironment({ shell: join(home, 'missing'), env }),
    await resolveEnvironment({ shell: 'relative', env }),
    await probe('/bin/sh -c "$2"; exit 1'),
    await probe('/bin/sh -c "$2"; /bin/sh -c "$2"'),
    await probe('/usr/bin/head -c 65536 /dev/zero >&2; /bin/sh -c "$2"'),
    await probe('PATH=relative /bin/sh -c "$2"'),
  ]) {
    assert.ok(result.warning);
    assert.equal(result.env.PATH, `${import.meta.dirname}:/custom:${dock}`);
  }
});

test('timeout kills the probe group even when the shell exits leaving pipes open', async t => {
  const { home, probe } = fixture(t);
  const start = performance.now();
  const result = await probe('/bin/sleep 20 & echo $! > pid; /bin/sh -c "$2"');
  assert.ok(result.warning);
  assert.ok(performance.now() - start < 5000);
  const pid = Number(readFileSync(join(home, 'pid'), 'utf8'));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('relocated launcher uses bundled Node for Trifold and a real Node for other commands', async t => {
  const { home, probe } = fixture(t);
  const dir = join(home, 'Moved App.app/Contents/MacOS');
  const tools = join(home, 'tools');
  mkdirSync(dir, { recursive: true });
  mkdirSync(tools);
  const launcher = join(dir, 'node');
  copyFileSync(join(import.meta.dirname, 'node'), launcher);
  const script = '#!/bin/sh\n/usr/bin/printf "%s\\n" "$ELECTRON_RUN_AS_NODE" "$@"\n';
  writeFileSync(join(dir, 'Trifold'), script, { mode: 0o700 });
  writeFileSync(join(tools, 'node'), script, { mode: 0o700 });
  symlinkSync(join(import.meta.dirname, 'node'), join(home, 'node'));
  const { env } = await probe('export PATH="$HOME:$HOME/tools:$PATH"; exec /bin/sh -c "$2"');
  assert.equal(env.TRIFOLD_SYSTEM_NODE_BIN, join(tools, 'node'));
  env.TRIFOLD_CLI = join(home, 'trifold cli.mjs');
  const run = (...args) => execFileSync(launcher, args, { env, encoding: 'utf8', timeout: 2000 });
  assert.equal(run(env.TRIFOLD_CLI, '--version', 'a b', '$HOME'), `1\n${env.TRIFOLD_CLI}\n--version\na b\n$HOME\n`);
  assert.equal(run('project.js'), '\nproject.js\n');
  env.TRIFOLD_SYSTEM_NODE_BIN = launcher;
  assert.equal(run('project.js'), '1\nproject.js\n');
  delete env.TRIFOLD_SYSTEM_NODE_BIN;
  assert.equal(run('--version'), '1\n--version\n');
});
