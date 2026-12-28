import './clean-env.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HARNESSES } from '../shared/types.ts';

const root = join(import.meta.dirname, '..');
const cli = join(root, 'bin/trifold.mjs');
const windows = process.platform === 'win32';

function fixture(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'trifold package #')));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const env: NodeJS.ProcessEnv = {
    HOME: cwd, PATH: [cwd, dirname(process.execPath), process.env.PATH].join(delimiter),
    TRIFOLD_DATA_DIR: join(cwd, 'data'), TRIFOLD_PORT: '0', TRIFOLD_HOST: '127.0.0.1',
  };
  if (windows) Object.assign(env, {
    USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TEMP: cwd, TMP: cwd,
    SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
  });
  const stub = windows ? process.execPath : join(cwd, 'probe');
  if (!windows) writeFileSync(stub, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  for (const kind of HARNESSES) env['TRIFOLD_' + kind.toUpperCase() + '_BIN'] = stub;
  const opened = join(cwd, 'opened');
  if (!windows) {
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(cwd, name), '#!/bin/sh\necho "$1" > opened\n', { mode: 0o755 });
    }
  }
  return { cwd, env, opened };
}

async function launch(options: ReturnType<typeof fixture>, bin: string, args: string[], opens: boolean,
  check?: (url: string) => Promise<void>) {
  const { cwd, env, opened } = options;
  const child = spawn(bin, args, { cwd, env, timeout: 15000 });
  const exited = once(child, 'exit');
  let output = '';
  child.stderr.on('data', data => { output += data; });
  try {
    const listening = new Promise<string>(resolve => {
      child.stdout.on('data', data => {
        output += data;
        const url = output.match(/listening on (http:\/\/[^\s]+)\n/)?.[1];
        if (url) resolve(url);
      });
    });
    const url = await Promise.race([listening, exited.then(() => assert.fail(output))]);
    assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    const response = await fetch(url + '/api/health', { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.ok, true);
    if (opens) {
      for (let i = 0; i < 100 && !existsSync(opened); i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(readFileSync(opened, 'utf8').trim(), url);
    }
    await check?.(url);
    return health;
  } finally {
    child.kill();
    await exited;
    if (!opens) assert.ok(!existsSync(opened));
  }
}

test('bare CLI opens the assigned URL', { skip: windows && 'Cannot stub the system rundll32.exe opener via PATH' }, async t => {
  await launch(fixture(t), process.execPath, [cli], true);
});

test('serve remains headless', async t => {
  await launch(fixture(t), process.execPath, [cli, 'serve'], false);
});

test('bad launch options fail before creating the database', t => {
  const { cwd, env } = fixture(t);
  for (const args of [['--port', '65536'], ['--host', 'http://localhost'], ['--data-dir', ''], ['serve', '--typo']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /trifold:/);
    assert.ok(!existsSync(env.TRIFOLD_DATA_DIR!));
  }
});

test('npm tarball installs offline and serves the UI, CLI, MCP and Skill without dependencies', async t => {
  const options = fixture(t);
  const { cwd, env } = options;
  // Use the invoking npm CLI directly: execFile cannot run npm.cmd on Windows.
  const npmCli = process.env.npm_execpath ?? (windows ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : undefined);
  const npm = (dir: string, args: string[]) => execFileSync(npmCli ? process.execPath : 'npm', [
    ...(npmCli ? [npmCli] : []), ...args, '--offline', '--silent',
  ], {
    cwd: dir, env, encoding: 'utf8', timeout: 60000,
  });
  const [pack] = JSON.parse(npm(root, ['pack', '--json', '--pack-destination', cwd]));
  const required = new Set([
    'package.json', 'README.md', 'LICENSE', 'bin/trifold.mjs', 'skills/trifold/SKILL.md',
    'shared/types.js', 'shared/global-inbox.js', 'shared/human-gate.js', 'shared/ready-points.js', 'shared/starter.js', 'dist/web/index.html',
  ]);
  for (const { path } of pack.files) {
    if (required.delete(path)) continue;
    if (/^server\/src\/(?:\w+\/)?[\w-]+\.js$/.test(path)) continue;
    if (/^dist\/web\/harness\/(?:\w+\.svg|LICENSE\.txt)$/.test(path)) continue;
    assert.match(path, /^dist\/web\/assets\/[\w.-]+\.(?:js|css|woff2?|ttf)$/);
  }
  assert.deepEqual([...required], []);
  assert.equal(pack.version, JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
  npm(cwd, ['install', '--engine-strict', '--ignore-scripts', '--no-audit', '--no-fund', join(cwd, pack.filename)]);
  const shim = join(cwd, 'node_modules/.bin/trifold');
  const bin = windows ? process.execPath : shim;
  const prefix = windows ? [join(cwd, 'node_modules/trifold/bin/trifold.mjs')] : [];
  if (windows) assert.ok(existsSync(shim + '.cmd'));
  const run = (args: string[], input?: string) => execFileSync(bin, [...prefix, ...args], { cwd, env, input, encoding: 'utf8', timeout: 10000 });
  const pkg = JSON.parse(readFileSync(join(cwd, 'node_modules/trifold/package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies ?? {}, {});
  const readme = readFileSync(join(cwd, 'node_modules/trifold/README.md'), 'utf8');
  for (const [, url] of readme.matchAll(/(?:!\[[^\]]*\]\(|\bsrc(?:set)?=")([^")\s]+)/g)) {
    assert.match(url, /^https:\/\//, 'npm README images must load outside the repository');
  }
  assert.equal(run(['--version']).trim(), pack.version);
  const init = JSON.parse(run(['mcp'], '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n'));
  assert.equal(init.result.serverInfo.version, pack.version);
  const doctor = spawnSync(bin, [...prefix, 'doctor', '--json'], { cwd, env, encoding: 'utf8', timeout: 15000 });
  // The Windows probe is node.exe, not an eligible sandboxed harness.
  assert.equal(doctor.status, windows ? 1 : 0, doctor.stderr);
  const report = JSON.parse(doctor.stdout);
  assert.ok(report.mcp.ok);
  if (process.platform === 'linux' || windows) {
    const claude = report.harnesses.find((h: { kind: string }) => h.kind === 'claude');
    assert.equal(claude.sandbox, 'blocked');
    assert.match(claude.detail, /workspace-write only on macOS.*another harness.*full-access/);
  }
  run(['install-skill']);
  assert.equal(readFileSync(join(cwd, '.agents/skills/trifold/SKILL.md'), 'utf8'),
    readFileSync(join(root, 'skills/trifold/SKILL.md'), 'utf8'));
  env.TRIFOLD_HOST = 'invalid host';
  env.TRIFOLD_PORT = 'invalid';
  const health = await launch(options, bin, [...prefix, '--no-open', '--data-dir', 'local data', '--host', '127.0.0.1', '--port', '0'], false, async url => {
    const html = await (await fetch(url)).text();
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map(m => m[1]);
    assert.ok(assets.some(path => path.endsWith('.js')) && assets.some(path => path.endsWith('.css')));
    for (const path of assets) {
      const asset = await fetch(url + path);
      assert.match(asset.headers.get('content-type') ?? '', path.endsWith('.js') ? /javascript/ : /css/);
      await asset.body?.cancel();
    }
    env.TRIFOLD_API_URL = url;
    const graph = JSON.parse(run(['graph']));
    assert.ok(graph.points.length);
    const status = JSON.parse(run(['status', '--goal', graph.goal.id, '--json']));
    assert.equal(status.reason, 'needs_human');
    assert.ok(status.needsHuman[0].questionId);
    const preview = spawnSync(bin, [...prefix, 'run-ready', '--goal', graph.goal.id, '--json'], { cwd, env, encoding: 'utf8', timeout: 15000 });
    assert.equal(preview.status, 3, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).preview, true);
    assert.equal(graph.goal.cwd, join(cwd, 'local data', 'starter'));
    assert.ok(existsSync(graph.goal.cwd));
  });
  await launch(options, bin, [...prefix, 'serve', '--supervised', '--host', '127.0.0.1', '--port', '0', '--data-dir', 'local data'], false, async url => {
    const supervised = await (await fetch(url + '/api/health')).json();
    assert.equal(supervised.reloadable, true);
    assert.equal(supervised.generation, 1);
  });
  await launch(options, bin, [...prefix, 'serve', '--watch', '--host', '127.0.0.1', '--port', '0', '--data-dir', 'local data'], false);
  assert.equal(health.dataDir, join(cwd, 'local data'));
  assert.ok(!existsSync(env.TRIFOLD_DATA_DIR!));
});
