import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  accessSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const desktop = import.meta.dirname;
const dist = join(desktop, 'dist');
const backendOnly = process.argv[2] === '--backend-only';
const home = mkdtempSync(join(realpathSync(tmpdir()), 'Trifold smoke #'));
const profile = join(home, 'profile');
const data = join(profile, 'backend');
const log = join(data, 'backend.log');
const app = join(home, 'Trifold.app');
const contents = join(app, 'Contents');
const resources = join(contents, 'Resources');
const payload = join(resources, 'trifold');
const stub = join(desktop, 'fixtures/agent.mjs');
const run = (file, ...args) => execFileSync(file, args, { encoding: 'utf8' }).trim();
const load = file => import(pathToFileURL(file));
const read = file => readFileSync(file, 'utf8');

function install() {
  if (backendOnly) {
    run('ditto', resolve(process.argv[3] ?? join(dist, 'Trifold.app')), app);
  } else {
    const mount = join(home, 'volume');
    mkdirSync(mount);
    run('hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', mount, join(dist, 'Trifold-arm64.dmg'));
    try {
      run('ditto', join(mount, 'Trifold.app'), app);
    } finally {
      run('hdiutil', 'detach', mount);
    }
    console.log('DMG mounted, copied and ejected');
  }
  run('codesign', '--verify', '--deep', '--strict', app);
  assert.equal(run('lipo', '-archs', join(contents, 'MacOS/Trifold')), 'arm64');
  accessSync(join(contents, 'MacOS/node'), constants.X_OK);
  console.log('Verified arm64 bundle and ad hoc signature');
}

async function waitFor(check, timeout, message) {
  const deadline = Date.now() + timeout;
  do {
    const value = check();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(message);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

// A helper can start a new session. Check the unique installation and
// workspace for executable mappings and working directories too.
function remainingProcesses() {
  const result = spawnSync('lsof', ['-a', '-d', 'cwd,txt', '-t', '+D', home], { encoding: 'utf8' });
  if (result.error) throw result.error;
  assert([0, 1].includes(result.status) && !result.stderr, result.stderr || 'lsof failed');
  return result.stdout.trim();
}

async function smoke() {
  const { HARNESSES } = await load(join(payload, 'shared/types.js'));
  const { TrifoldStore } = await load(join(payload, 'server/src/core/store.js'));
  const { version } = JSON.parse(read(join(payload, 'package.json')));
  const env = { HOME: home, ZDOTDIR: home, TMPDIR: tmpdir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  const rc = { zsh: '.zshrc', bash: '.bash_profile' }[userInfo().shell?.split('/').pop()];
  if (rc) {
    mkdirSync(join(home, 'login tools'));
    writeFileSync(join(home, rc), 'export PATH="$HOME/login tools:/usr/bin:/bin:/usr/sbin:/sbin"\n');
  }
  accessSync(stub, constants.R_OK | constants.X_OK);
  for (const kind of HARNESSES) env[`TRIFOLD_${kind.toUpperCase()}_BIN`] = stub;
  const store = new TrifoldStore(data);
  const goalId = store.createGoal({ title: 'Smoke', cwd: home }).id;
  const taskId = store.createTask({ goalId, title: 'Smoke' }).id;
  const { point } = store.createPoint({ goalId, taskId, title: 'Smoke', prompt: 'Smoke', harness: 'codex' });
  store.close();

  const exe = join(contents, 'MacOS/Trifold');
  let child;
  if (backendOnly) {
    console.log('Backend-only check using packaged Electron in Node mode (no GUI)');
    const { resolveEnvironment } = await load(join(resources, 'app/environment.mjs'));
    const resolved = await resolveEnvironment({ env });
    const fd = openSync(log, 'a');
    try {
      child = spawn(exe, [join(resources, 'app/child.mjs'), join(payload, 'server/src/index.js'), data], {
        cwd: home, detached: true, stdio: ['ignore', fd, fd, 'ipc'],
        env: { ...resolved.env, ELECTRON_RUN_AS_NODE: '1' },
      });
    } finally { closeSync(fd); }
  } else {
    child = spawn(exe, ['--user-data-dir=' + profile], { cwd: home, env, detached: true, stdio: 'inherit' });
  }

  await once(child, 'spawn');
  const exited = once(child, 'exit');
  const groups = new Set([child.pid]);
  let url;
  try {
    url = await waitFor(() => {
      assert(child.exitCode === null && !child.signalCode, 'Early exit: ' + (child.signalCode ?? child.exitCode));
      return existsSync(log) && read(log).match(/^\[trifold\] listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)$/m)?.[1];
    }, 20000, 'No backend address');
    const owner = Number(run('lsof', '-t', join(data, 'owner.sqlite')));
    assert(Number.isInteger(owner) && owner > 1 && alive(owner));
    groups.add(owner);
    const request = (path, init) => fetch(url + path, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
    const response = await request('/api/health');
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.ok, true);
    assert.equal(health.dataDir, data);
    assert.deepEqual(health.harnesses.map(h => h.binaryPath), HARNESSES.map(() => stub));
    const html = await (await request('/')).text();
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map(m => m[1]);
    assert(assets.some(a => a.endsWith('.js')) && assets.some(a => a.endsWith('.css')));
    for (const asset of assets) {
      const result = await request(asset);
      assert(result.ok && Buffer.from(await result.arrayBuffer()).equals(readFileSync(join(payload, 'dist/web', asset))));
    }
    console.log(`GET ${url}/api/health OK · ${HARNESSES.length} stubs · UI assets served`);
    const launch = await request('/api/points/' + point.id + '/run', { method: 'POST', body: '{}' });
    assert.equal(launch.status, 200, await launch.text());
    const marker = join(home, 'worker.json');
    await waitFor(() => existsSync(marker), 12000, 'Stub did not complete the CLI checks');
    const worker = JSON.parse(read(marker));
    assert(Number.isInteger(worker.pid) && worker.pid > 1 && alive(worker.pid));
    groups.add(worker.pid);
    if (rc) assert(worker.loginPath, 'Worker did not inherit the login PATH');
    assert.equal(worker.version, version);
    assert.equal(worker.cli, join(payload, 'bin/trifold.mjs'));
    console.log(`Worker ran bundled CLI ${version} and read its own graph`);
  } finally {
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 16000);
    const [code, signal] = await exited;
    clearTimeout(timeout);
    const survivors = () => [...groups].filter(pid => alive(pid) || alive(-pid));
    try {
      await waitFor(() => survivors().length === 0, 5000, 'Test processes survived quit');
    } catch (error) {
      for (const pid of survivors()) if (alive(-pid)) process.kill(-pid, 'SIGKILL');
      throw error;
    }
    await waitFor(() => !remainingProcesses(), 5000, 'Detached test processes survived quit');
    assert.equal(code, 0, 'Unclean exit: ' + (signal ?? code));
  }
  assert.match(read(log), /SIGTERM received/);
  const socket = createServer().listen(Number(new URL(url).port), '127.0.0.1');
  await once(socket, 'listening');
  socket.close();
  const reopened = new TrifoldStore(data);
  const [lastRun] = reopened.listRunsForPoint(point.id);
  reopened.close();
  assert.equal(lastRun.status, 'stopped');
  console.log('PASS · SIGTERM · run stopped · port released · no surviving processes');
}

try {
  install();
  await smoke();
} catch (error) {
  if (existsSync(log)) console.error(read(log).slice(-2000));
  throw error;
} finally {
  if (!existsSync(join(home, 'volume/Trifold.app'))) rmSync(home, { recursive: true, force: true });
}
