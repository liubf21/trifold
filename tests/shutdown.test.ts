import './clean-env.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { HarnessRunner } from '../server/src/harnesses/runner.ts';
import { HARNESSES } from '../shared/types.ts';

const root = join(import.meta.dirname, '..');

// Stub agent: the leader spawns a tool child in the same process group and records both PIDs.
//   graceful     leader and child exit on SIGTERM
//   stubborn     leader and child ignore SIGTERM and keep the stdout pipe open
//   orphan-child leader exits on SIGTERM; the child ignores it and holds no pipe
//   own-group    like the real CLIs: the child has its own process group and the leader stops it on SIGTERM
//   escaped      like stubborn, but the child has its own session, so killing the leader's group leaves it with the pipe
//   finishes     leader completes normally right away; the child ignores SIGTERM and holds no pipe
//   probe-hangs  the startup `--version` probe never answers and leaves an empty file named probe.<pid>
// Each worker writes its own <pointId>.leader.pid / .child.pid.
const stubSource = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const dir = process.env.STUB_DIR, mode = process.env.STUB_MODE;
if (mode === 'probe-hangs' && process.argv[2] === '--version') {
  fs.writeFileSync(dir + '/probe.' + process.pid, '');
  return setInterval(() => {}, 1000);
}
if (process.argv[2] !== 'exec') process.exit(0);
const childIgnores = mode !== 'graceful';
const child = spawn(process.execPath, ['-e',
  'process.on("SIGTERM", () => { if (!' + childIgnores + ') process.exit(0); }); setInterval(() => {}, 1000);'],
  { detached: mode === 'own-group' || mode === 'escaped', stdio: mode === 'stubborn' || mode === 'escaped' ? ['ignore', 'inherit', 'ignore'] : 'ignore' });
if (mode === 'stubborn' || mode === 'escaped') process.on('SIGTERM', () => {});
if (mode === 'own-group') process.on('SIGTERM', () => setTimeout(() => { process.kill(child.pid, 'SIGKILL'); process.exit(0); }, 300));
const tag = dir + '/' + process.env.TRIFOLD_POINT_ID;
fs.writeFileSync(tag + '.child.pid', String(child.pid));
fs.writeFileSync(tag + '.leader.pid', String(process.pid));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'stub-thread' }));
if (mode === 'finishes') {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'finished' } }));
  process.exit(0);
}
setInterval(() => {}, 1000);
`;

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};
const until = async (check: () => boolean, what: string, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};
// The OS may list a killed process for a moment, so allow a short delay.
const gone = (pid: number) => until(() => !alive(pid), 'process ' + pid + ' to exit', 2000);
const freePort = () => new Promise<number>(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

async function realServer(t: TestContext, mode: string, entry: string[], points = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-shutdown-'));
  const stub = join(dir, 'stub');
  writeFileSync(stub, stubSource, { mode: 0o755 });
  const seed = new TrifoldStore(dir);
  const goalId = seed.createGoal({ title: 'Shutdown', cwd: dir }).id;
  const taskId = seed.createTask({ goalId, title: 'Task' }).id;
  const pointIds = Array.from({ length: points }, (_, i) =>
    seed.createPoint({ goalId, taskId, title: 'P' + i, prompt: 'P' + i, dependsOn: [] }).point.id);
  seed.close();
  const port = await freePort();
  // Server startup probes every harness, not just the one running the worker.
  const harnessBins = Object.fromEntries(HARNESSES.map(kind => [`TRIFOLD_${kind.toUpperCase()}_BIN`, stub]));
  const launch = () => {
    const child: ChildProcess = spawn(process.execPath, ['--experimental-strip-types', ...entry], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: dir, CODEX_HOME: '', TRIFOLD_DATA_DIR: dir, TRIFOLD_HOST: '127.0.0.1',
        TRIFOLD_PORT: String(port), ...harnessBins, STUB_DIR: dir, STUB_MODE: mode },
    });
    let text = '';
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', chunk => { text += chunk; });
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
      child.once('exit', (code, signal) => resolve({ code, signal })));
    return { child, done, text: () => text };
  };
  const first = launch();
  const server = first.child, exited = first.done, log = first.text;
  const pidFile = (pointId: string, name: string) => join(dir, `${pointId}.${name}.pid`);
  const pids = (pointId: string) => ['leader', 'child'].map(name => Number(readFileSync(pidFile(pointId, name), 'utf8')));
  // Not just that the files exist: one read between its creation and its write is empty, and PID 0 never exits.
  const started = (pointId: string) => ['leader', 'child'].every(name => existsSync(pidFile(pointId, name)) && readFileSync(pidFile(pointId, name), 'utf8'));
  const spare: ChildProcess[] = [];
  t.after(() => {
    server.kill('SIGKILL');
    for (const child of spare) child.kill('SIGKILL');
    for (const pointId of pointIds) for (const name of ['leader', 'child']) {
      const file = pidFile(pointId, name);
      if (existsSync(file)) try { process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL'); } catch { /* gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  await until(() => log().includes('listening on'), 'server to listen\n' + log());
  const apiUrl = `http://127.0.0.1:${port}`;
  const run = async (pointId: string) => {
    const response = await fetch(`${apiUrl}/api/points/${pointId}/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(response.status, 200, await response.text());
  };
  const inspect = (pointId: string) => {
    const store = new TrifoldStore(dir);
    try { return { point: store.getPoint(pointId)!, runs: store.listRunsForPoint(pointId) }; }
    finally { store.close(); }
  };
  const replacement = () => { const second = launch(); spare.push(second.child); return second; };
  return { dir, goalId, pointIds, server, exited, pids, started, run, inspect, apiUrl, log, replacement };
}

const entries: Array<[string, string[]]> = [
  ['npm start entry', ['server/src/index.ts']],
  ['trifold serve entry', ['bin/trifold.mjs', 'serve']],
];

for (const [name, entry] of entries) {
  test(`SIGTERM stops a worker and its tool child, finalizes the Run as stopped, then exits (${name})`, { timeout: 30000 }, async t => {
    const s = await realServer(t, 'graceful', entry);
    await s.run(s.pointIds[0]);
    await until(() => s.started(s.pointIds[0]), 'stub worker');
    const [leader, child] = s.pids(s.pointIds[0]);
    assert.ok(alive(leader) && alive(child));
    s.server.kill('SIGTERM');
    const { code, signal } = await s.exited;
    assert.deepEqual({ code, signal }, { code: 0, signal: null }, s.log());
    await gone(leader);
    await gone(child);
    const { point, runs } = s.inspect(s.pointIds[0]);
    assert.equal(runs[0].status, 'stopped');
    assert.equal(point.status, 'pending');
    assert.equal(point.activeRunId, null);
  });
}

test('SIGINT kills workers that ignore SIGTERM after the grace period, including their tool child', { timeout: 30000 }, async t => {
  const s = await realServer(t, 'stubborn', ['server/src/index.ts']);
  await s.run(s.pointIds[0]);
  await until(() => s.started(s.pointIds[0]), 'stub worker');
  const [leader, child] = s.pids(s.pointIds[0]);
  const started = Date.now();
  s.server.kill('SIGINT');
  const { code, signal } = await s.exited;
  assert.deepEqual({ code, signal }, { code: 0, signal: null }, s.log());
  assert.ok(Date.now() - started >= 2500, 'must wait for the SIGTERM grace period before SIGKILL');
  await gone(leader);
  await gone(child);
  assert.equal(s.inspect(s.pointIds[0]).runs[0].status, 'stopped');
});

test('a process in its own session that holds stdout does not push the shutdown to its forced exit', { timeout: 30000 }, async t => {
  const s = await realServer(t, 'escaped', ['server/src/index.ts']);
  await s.run(s.pointIds[0]);
  await until(() => s.started(s.pointIds[0]), 'stub worker');
  const [leader] = s.pids(s.pointIds[0]);
  // The slowest case: the leader ignores SIGTERM, so the wait for the pipes starts only after its SIGKILL.
  s.server.kill('SIGTERM');
  // Code 1 is the forced exit after ten seconds, which leaves the run unfinished.
  assert.deepEqual(await s.exited, { code: 0, signal: null }, s.log());
  await gone(leader);
  const { point, runs } = s.inspect(s.pointIds[0]);
  assert.equal(runs[0].status, 'stopped');
  assert.equal(point.status, 'pending');
  assert.equal(point.activeRunId, null);
});

test('a tool child that ignores SIGTERM and holds no pipe does not survive its leader', { timeout: 30000 }, async t => {
  const s = await realServer(t, 'orphan-child', ['server/src/index.ts']);
  await s.run(s.pointIds[0]);
  await until(() => s.started(s.pointIds[0]), 'stub worker');
  const [leader, child] = s.pids(s.pointIds[0]);
  s.server.kill('SIGTERM');
  assert.equal((await s.exited).code, 0, s.log());
  await gone(leader);
  await gone(child);
});

test('a tool child left behind by a worker that finished normally is cleaned when the run is finalized', { timeout: 30000 }, async t => {
  const s = await realServer(t, 'finishes', ['server/src/index.ts']);
  await s.run(s.pointIds[0]);
  await until(() => s.started(s.pointIds[0]), 'stub worker');
  const [, child] = s.pids(s.pointIds[0]);
  await until(() => s.inspect(s.pointIds[0]).runs[0]?.status === 'done', 'run to finish', 5000);
  // Before the fix the child outlived the finished run (no live worker was left for the shutdown to find).
  await until(() => !alive(child), 'tool child to be cleaned', 3000);
  s.server.kill('SIGTERM');
  assert.equal((await s.exited).code, 0, s.log());
});

test('a replacement server that fails to bind leaves the live server\'s runs untouched', { timeout: 30000 }, async t => {
  const s = await realServer(t, 'graceful', ['server/src/index.ts']);
  await s.run(s.pointIds[0]);
  await until(() => s.started(s.pointIds[0]), 'stub worker');
  const [leader, child] = s.pids(s.pointIds[0]);
  const second = s.replacement();
  const { code } = await second.done;
  assert.notEqual(code, 0, second.text());
  assert.match(second.text(), /EADDRINUSE/);
  assert.doesNotMatch(second.text(), /reconciled/);
  const { point, runs } = s.inspect(s.pointIds[0]);
  assert.equal(runs[0].status, 'running');
  assert.equal(point.status, 'running');
  assert.ok(alive(leader) && alive(child));
  s.server.kill('SIGTERM');
  assert.equal((await s.exited).code, 0, s.log());
  assert.equal(s.inspect(s.pointIds[0]).runs[0].status, 'stopped');
});

test('repeated signals do not cut the graceful stop short (one Ctrl-C under npm start delivers two)', { timeout: 30000 }, async t => {
  const s = await realServer(t, 'own-group', ['server/src/index.ts'], 2);
  await s.run(s.pointIds[0]);
  await s.run(s.pointIds[1]);
  await until(() => s.pointIds.every(id => s.started(id)), 'stub workers');
  const workers = s.pointIds.map(id => s.pids(id));
  s.server.kill('SIGINT');
  await until(() => s.log().includes('SIGINT received'), 'shutdown to begin');
  s.server.kill('SIGINT');
  const { code } = await s.exited;
  assert.equal(code, 0, s.log());
  for (const pid of workers.flat()) await gone(pid);
  for (const id of s.pointIds) {
    const { point, runs } = s.inspect(id);
    assert.equal(runs[0].status, 'stopped');
    assert.equal(point.status, 'pending');
  }
});

test('no new run starts once shutdown begins, including auto-advance and planners', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-shutdown-unit-'));
  const stub = join(dir, 'stub');
  writeFileSync(stub, stubSource, { mode: 0o755 });
  const keys = ['TRIFOLD_CODEX_BIN', 'TRIFOLD_AGY_BIN', 'STUB_DIR', 'STUB_MODE'];
  const previous = keys.map(key => process.env[key]);
  Object.assign(process.env, { TRIFOLD_CODEX_BIN: stub, TRIFOLD_AGY_BIN: stub, STUB_DIR: dir, STUB_MODE: 'graceful' });
  const store = new TrifoldStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
  });
  const goalId = store.createGoal({ title: 'G', cwd: dir }).id;
  const taskId = store.createTask({ goalId, title: 'T' }).id;
  const [a, b] = ['A', 'B'].map(title => store.createPoint({ goalId, taskId, title, prompt: title, dependsOn: [] }).point.id);
  store.updateGoal(goalId, { autoAdvance: true });
  const runner = new HarnessRunner({ store, eventBus: new TrifoldEventBus(), apiUrl: 'http://127.0.0.1:1', cliPath: join(root, 'bin/trifold.mjs') });
  await runner.startPointRun({ pointId: a });
  await until(() => existsSync(join(dir, `${a}.child.pid`)) && existsSync(join(dir, `${a}.leader.pid`)), 'stub worker');
  const [leader, child] = ['leader', 'child'].map(name => Number(readFileSync(join(dir, `${a}.${name}.pid`), 'utf8')));

  const shutdown = runner.shutdown();
  assert.deepEqual(await runner.maybeAutoAdvance(goalId), { startedRuns: [] });
  await assert.rejects(runner.startPointRun({ pointId: b }), /shutting down/);
  await assert.rejects(runner.planGraph({ goalId, instruction: 'x' }), /shutting down/);
  await shutdown;
  assert.equal(runner.getLiveRunIds().length, 0);
  await gone(leader);
  await gone(child);
  assert.equal(store.getPoint(b)!.status, 'pending');
  assert.equal(store.listRunsForPoint(b).length, 0);
  // This Goal is unattended, so the run is kept for the restart to resume rather than recorded as stopped.
  assert.equal(store.listRunsForPoint(a)[0].status, 'interrupted');
  assert.equal(store.getPoint(a)!.status, 'failed');
  assert.equal(runner.shutdown(), shutdown, 'shutdown is idempotent');
});

test('a remote run whose SSH check ends during shutdown does not start', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-shutdown-ssh-'));
  const stub = join(dir, 'stub'), ssh = join(dir, 'ssh');
  writeFileSync(stub, stubSource, { mode: 0o755 });
  // Holds the check open until the test releases it, then reports success.
  writeFileSync(ssh, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(join(dir, 'checking'))}, '');
setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(join(dir, 'release'))})) return;
  console.log('/srv/repo');
  process.exit();
}, 10);
`, { mode: 0o755 });
  const stubs: Record<string, string> = { TRIFOLD_CODEX_BIN: stub, TRIFOLD_SSH_BIN: ssh, STUB_DIR: dir, STUB_MODE: 'stubborn' };
  const previous = Object.keys(stubs).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, stubs);
  const store = new TrifoldStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const create = (remote: { sshTarget: string; remoteCwd: string } | null) => {
    const goalId = store.createGoal({ title: 'G', cwd: dir, remote }).id;
    const taskId = store.createTask({ goalId, title: 'T' }).id;
    return store.createPoint({ goalId, taskId, title: 'P', prompt: 'P' }).point.id;
  };
  const local = create(null), remote = create({ sshTarget: 'devbox', remoteCwd: '/srv/repo' });
  const runner = new HarnessRunner({ store, eventBus: new TrifoldEventBus(), apiUrl: 'http://127.0.0.1:1', cliPath: join(root, 'bin/trifold.mjs') });
  // A worker that ignores SIGTERM keeps the shutdown open while the check finishes.
  await runner.startPointRun({ pointId: local });
  await until(() => existsSync(join(dir, `${local}.leader.pid`)), 'stub worker');
  const refused = assert.rejects(runner.startPointRun({ pointId: remote }), /shutting down/);
  await until(() => existsSync(join(dir, 'checking')), 'SSH check');
  const shutdown = runner.shutdown();
  writeFileSync(join(dir, 'release'), '');
  await refused;
  await shutdown;
  assert.deepEqual(runner.getLiveRunIds(), []);
  assert.equal(store.listRunsForPoint(remote).length, 0);
  assert.equal(store.getPoint(remote)!.status, 'pending');
  assert.equal(existsSync(join(dir, `${remote}.leader.pid`)), false, 'no worker may start');
  assert.equal(store.listRunsForPoint(local)[0].status, 'stopped');
});

test('a harness probe that never answers does not outlive the server', { timeout: 30000 }, async t => {
  const s = await realServer(t, 'probe-hangs', ['server/src/index.ts']);
  let pids: number[] = [];
  t.after(() => { for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });
  const probes = () => readdirSync(s.dir).filter(name => name.startsWith('probe.')).map(name => Number(name.slice(6)));
  await until(() => (pids = probes()).length > 0, 'a startup probe\n' + s.log());
  assert.ok(pids.every(alive));
  s.server.kill('SIGTERM');
  assert.equal((await s.exited).code, 0, s.log());
  for (const pid of pids) await gone(pid);
});
