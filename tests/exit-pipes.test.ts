import './clean-env.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { HarnessKind } from '../shared/types.ts';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { HarnessRunner } from '../server/src/harnesses/runner.ts';

// A worker that exited is over, even when a process it left behind still holds its output pipes. The holder here leads
// its own session, so killing the worker's process group does not reach it.
const GRACE = 5000;

type Plan = {
  rows: unknown[];
  /** Which of the worker's descriptors the holder keeps. */
  hold: Array<1 | 2>;
  /** How long the holder lives. Default: far longer than any test. */
  holdMs?: number;
  /** Exit when release.<point> appears, or on SIGTERM, instead of right away. */
  wait?: boolean;
};

// The holder writes a blank line now and then, so it notices when Trifold closes the other end.
const holderSource = `
const fs = require('node:fs');
const [fds, file, ms] = process.argv.slice(1);
const open = new Set(JSON.parse(fds));
setInterval(() => {
  for (const fd of open) try { fs.writeSync(fd, '\\n'); } catch (error) {
    if (error.code === 'EAGAIN') continue;
    open.delete(fd);
    fs.appendFileSync(file, fd + ':' + error.code + ' ');
  }
}, 100);
setTimeout(() => process.exit(), Number(ms));
`;
const stubSource = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const point = process.env.TRIFOLD_POINT_ID, dir = process.env.STUB_DIR;
if (!point || !fs.existsSync(dir + '/plan.' + point)) process.exit(0);
const { rows, hold, holdMs = 60000, wait } = JSON.parse(fs.readFileSync(dir + '/plan.' + point, 'utf8'));
const holder = spawn(process.execPath, ['-e', ${JSON.stringify(holderSource)}, JSON.stringify(hold), dir + '/closed.' + point, holdMs],
  { detached: true, stdio: ['ignore', ...[1, 2].map(fd => hold.includes(fd) ? 'inherit' : 'ignore')] });
for (const row of rows) console.log(JSON.stringify(row));
const leave = () => {
  fs.writeFileSync(dir + '/exited.' + point, String(Date.now()));
  process.exit(0);
};
process.on('SIGTERM', leave);
fs.writeFileSync(dir + '/holder.' + point, String(holder.pid));
if (!wait) leave();
setInterval(() => { if (fs.existsSync(dir + '/release.' + point)) leave(); }, 10);
`;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check: () => boolean, what: () => string, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what());
    await sleep(20);
  }
};

function fixture(t: TestContext, runTimeoutMs = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-exit-pipes-'));
  const stub = join(dir, 'stub');
  writeFileSync(stub, stubSource, { mode: 0o755 });
  const env: Record<string, string> = {
    TRIFOLD_CODEX_BIN: stub, TRIFOLD_CLAUDE_BIN: stub, TRIFOLD_AGY_BIN: stub, STUB_DIR: dir, HOME: dir, CODEX_HOME: '',
    CLAUDE_CONFIG_DIR: join(dir, '.claude'), TRIFOLD_RUN_TIMEOUT_MS: runTimeoutMs ? String(runTimeoutMs) : '',
  };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const store = new TrifoldStore(dir);
  // Claude Code's sandbox check depends on the platform and is not what these tests are about.
  store.updateSettings({ permissionMode: 'full-access' });
  const bus = new TrifoldEventBus();
  const completed: string[] = [];
  const publish = bus.publish.bind(bus);
  bus.publish = event => {
    if (event.type === 'run.completed' && event.pointId) completed.push(event.pointId);
    publish(event);
  };
  const runner = new HarnessRunner({ store, eventBus: bus, apiUrl: 'http://127.0.0.1:1', cliPath: join(dir, 'no-cli') });
  const points: string[] = [];
  const read = (name: string, id: string) => {
    const file = join(dir, name + '.' + id);
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  };
  const killHolder = (id: string) => {
    const pid = Number(read('holder', id));
    if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  };
  t.after(async () => {
    // First: without a deadline on the pipes, a shutdown waits for the holders.
    points.forEach(killHolder);
    await runner.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const goalId = store.createGoal({ title: 'Goal', cwd: dir }).id;
  // Only an unattended Goal has a run time limit.
  if (runTimeoutMs) store.updateGoal(goalId, { autoAdvance: true });
  const taskId = store.createTask({ goalId, title: 'Task' }).id;
  const start = async (title: string, plan: Plan, harness: HarnessKind = 'codex') => {
    const id = store.createPoint({ goalId, taskId, title, prompt: title, harness }).point.id;
    points.push(id);
    writeFileSync(join(dir, 'plan.' + id), JSON.stringify(plan));
    await runner.startPointRun({ pointId: id });
    return id;
  };
  const first = (id: string) => store.listRunsForPoint(id).at(-1)!;
  const describe = (id: string) => {
    const { status, error } = first(id);
    return `run ${status}${error ? ` (${error})` : ''}, point ${store.getPoint(id)!.status}`;
  };
  const exited = (id: string) => until(() => !!read('exited', id), () => 'the worker to exit', 15000);
  const ended = (id: string, timeoutMs = GRACE + 4000) => until(() => !!first(id).endedAt,
    () => `the run to end, ${Date.now() - Number(read('exited', id))} ms after its worker exited: ${describe(id)}`, timeoutMs);
  const release = (id: string) => writeFileSync(join(dir, 'release.' + id), '');
  /** Milliseconds from the worker's exit to the end of its run. */
  const waited = (id: string) => Date.parse(first(id).endedAt!) - Number(read('exited', id));
  return { store, runner, completed, start, first, describe, exited, ended, release, waited, read, killHolder };
}

const codexStart = { type: 'thread.started', thread_id: 'codex-session' };
const codexSay = (text: string, phase?: string) => ({ type: 'item.completed', item: { type: 'agent_message', text, phase } });
const answered = [codexStart, codexSay('The answer'), { type: 'turn.completed', usage: {} }];

const skip = process.platform === 'win32' && 'the stubs are POSIX scripts';

for (const [name, fd] of [['stdout', 1], ['stderr', 2]] as const) {
  test(`a process in its own session that holds ${name} delays a finished run by five seconds, not forever`, { skip, timeout: 40000 }, async t => {
    const s = fixture(t);
    const id = await s.start('Held ' + name, { rows: answered, hold: [fd] });
    await s.exited(id);
    await s.ended(id);
    // The turn was reported as complete, so nothing that matters was cut off.
    assert.equal(s.describe(id), 'run done, point done');
    assert.equal(s.store.getPoint(id)!.conclusion?.summary, 'The answer');
    assert.ok(s.waited(id) >= GRACE - 500, `output can still arrive for five seconds; ended after ${s.waited(id)} ms`);
    assert.deepEqual(s.runner.getLiveRunIds(), []);
    // Trifold let go of the pipe: the holder's next write fails.
    await until(() => s.read('closed', id) !== '', () => `Trifold to close ${name}`, 3000);
    assert.equal(s.read('closed', id), fd + ':EPIPE ');
    // The holder's own exit must not finish the run a second time.
    const run = s.first(id);
    s.killHolder(id);
    await sleep(500);
    assert.deepEqual(s.completed, [id]);
    assert.deepEqual(s.first(id), run);
  });
}

test('a worker that exits one second before the time limit has not timed out', { skip, timeout: 40000 }, async t => {
  const limit = 5000;
  const s = fixture(t, limit);
  // The pipe closes by itself two seconds after the limit, still within the five seconds.
  const id = await s.start('Just in time', { rows: answered, hold: [1], holdMs: limit + 2000, wait: true });
  // Timed from here, not in the stub: how long a busy machine takes to start it must not matter.
  await sleep(limit - 1000 - (Date.now() - Date.parse(s.first(id).startedAt)));
  s.release(id);
  await s.exited(id);
  await s.ended(id);
  assert.equal(s.describe(id), 'run done, point done');
  assert.equal(s.store.getPoint(id)!.conclusion?.summary, 'The answer');
  assert.deepEqual(s.completed, [id]);
});

const claudeInit = { type: 'system', subtype: 'init', session_id: 'claude-session', model: 'stub' };
const agyInit = { event: 'init', conversation_id: 'agy-session', init: {} };
for (const [name, harness, rows] of [
  ['Codex text marked as commentary', 'codex', [codexStart, codexSay('Checking.', 'commentary')]],
  // Codex versions that send no phase: only the end of the turn tells a reply from progress.
  ['Codex text without a phase', 'codex', [codexStart, codexSay('Checking.')]],
  ['Claude Code text', 'claude', [claudeInit, { type: 'assistant', message: { content: [{ type: 'text', text: 'Checking.' }] } }]],
  ['AGY text', 'agy', [agyInit, { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Checking.' } }]],
] as Array<[string, HarnessKind, unknown[]]>) {
  test(`output cut off after only progress is not a result: ${name}`, { skip, timeout: 40000 }, async t => {
    const s = fixture(t);
    const id = await s.start('Progress only', { rows, hold: [1] }, harness);
    await s.exited(id);
    await s.ended(id);
    // Whether it fails or asks a person is left open. It must not pass for finished work.
    assert.notEqual(s.store.getPoint(id)!.status, 'done', s.describe(id));
    assert.equal(s.store.getPoint(id)!.conclusion, null);
    assert.deepEqual(s.completed, [id]);
  });
}

test('stopping a run waits less than five seconds for held pipes, before or after its worker exits', { skip, timeout: 40000 }, async t => {
  const s = fixture(t);
  const stop = async (id: string) => {
    const started = Date.now();
    const stopped = s.runner.stopPointRun(id).then(() => true);
    assert.ok(await Promise.race([stopped, sleep(GRACE - 500).then(() => false)]),
      `the stop still waits after ${Date.now() - started} ms: ${s.describe(id)}`);
    assert.equal(s.describe(id), 'run stopped, point pending');
  };
  const live = await s.start('Live', { rows: [codexStart], hold: [1], wait: true });
  await until(() => !!s.read('holder', live), () => 'the stub worker', 15000);
  const left = await s.start('Exited', { rows: [codexStart], hold: [1] });
  await s.exited(left);
  const results = await Promise.allSettled([stop(live), stop(left)]);
  assert.deepEqual(results.map(result => result.status === 'rejected' ? String(result.reason) : 'stopped in time'),
    ['stopped in time', 'stopped in time']);
  assert.deepEqual([...s.completed].sort(), [live, left].sort());
});
