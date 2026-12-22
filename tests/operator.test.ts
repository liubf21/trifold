import './clean-env.ts';
import assert from 'node:assert/strict';
import type { HarnessKind, HarnessStatus } from '../shared/types.ts';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createRequestHandler } from '../server/src/api/router.ts';
import { assessGoal, isCursor } from '../server/src/core/attention.ts';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { HarnessRunner } from '../server/src/harnesses/runner.ts';

const cliPath = join(import.meta.dirname, '../bin/trifold.mjs');

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-attention-'));
  const store = new TrifoldStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const goalId = store.createGoal({ title: 'Goal', cwd: dir }).id;
  const taskId = store.createTask({ goalId, title: 'Task' }).id;
  const create = (title: string, ...dependsOn: string[]) =>
    store.createPoint({ goalId, taskId, title, prompt: title, dependsOn }).point.id;
  const ask = (id: string, askedAt: string) => store.updatePoint(id, {
    status: 'needs_human', pendingQuestion: { question: 'Which one?', options: ['A', 'B'], askedAt },
  });
  const createRun = (pointId: string) => store.createRun({
    pointId, goalId, harness: 'codex', model: 'default', mode: 'fresh', compiledPrompt: '', eventsPath: join(dir, pointId),
  });
  const graph = (extra: object = {}) => ({ ...store.getGoalGraphSnapshot(goalId, [])!, ...extra });
  return { dir, store, goalId, create, createRun, ask, graph };
}

/** The runner reads these in the test process, which hosts the server. */
function setEnv(t: TestContext, name: string, value: string) {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => before === undefined ? delete process.env[name] : process.env[name] = before);
}

async function serve(t: TestContext) {
  const setup = fixture(t);
  const { store, dir } = setup;
  const eventBus = new TrifoldEventBus();
  const streams = new Set<ServerResponse>();
  let graphReads = 0;
  let dropGraph = false;
  let runner: HarnessRunner;
  let beforeRequest: ((req: IncomingMessage) => void) | undefined;
  const start = async (port = 0): Promise<Server> => {
    const server = createServer();
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    runner = new HarnessRunner({ store, eventBus, apiUrl, cliPath });
    const handle = createRequestHandler({ store, eventBus, runner, apiUrl, staticDir: dir });
    server.on('request', (req, res) => {
      beforeRequest?.(req);
      if (req.url?.startsWith('/api/events')) streams.add(res.once('close', () => streams.delete(res)));
      if (req.url?.endsWith('/graph')) {
        graphReads += 1;
        if (dropGraph) {
          dropGraph = false;
          req.socket.destroy();
          return;
        }
      }
      void handle(req, res);
    });
    return server;
  };
  let server = await start();
  const { port } = server.address() as { port: number };
  const stop = async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  };
  t.after(() => stop().catch(() => {}));
  const winEnv: NodeJS.ProcessEnv = process.platform === 'win32'
    ? {
        USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, TEMP: dir, TMP: dir,
        SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
      }
    : {};
  const cli = (args: string[], env: NodeJS.ProcessEnv = {}, input = '') =>
    new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
      const child = execFile(process.execPath, [cliPath, ...args], {
        env: { ...winEnv, PATH: process.env.PATH, HOME: dir, TRIFOLD_API_URL: `http://127.0.0.1:${port}`, ...env }, timeout: 30000,
      }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }));
      child.stdin!.end(input);
    });
  // The CLI is waiting once it has a stream and has read the graph.
  const waiting = async (reads = 1) => {
    while (!streams.size || graphReads < reads) await new Promise(r => setTimeout(r, 10));
  };
  const reads = () => graphReads;
  const changed = () => eventBus.publish({ type: 'graph.changed', goalId: setup.goalId });
  const restart = async () => {
    await stop();
    server = await start(port);
  };
  return { ...setup, eventBus, cli, waiting, reads, changed, restart, dropNextGraph: () => { dropGraph = true; },
    runner: () => runner, onRequest: (handler: typeof beforeRequest) => { beforeRequest = handler; } };
}

test('assessGoal reports each question and failure once per cursor', t => {
  const { store, create, createRun, ask, graph } = fixture(t);
  assert.equal(assessGoal(graph()).reason, 'idle', 'an empty Goal is not done');
  const a = create('A');
  const gate = create('Gate', a);
  ask(gate, '2026-01-01T00:00:00.000Z');
  const before = assessGoal(graph());
  assert.deepEqual([before.reason, before.needsHuman.length, before.ready.map(p => p.id)], ['idle', 0, [a]],
    'a gate with unfinished inputs does not need anyone yet');
  assert.equal(assessGoal(graph(), before.cursor).reason, null);

  store.updatePoint(a, { status: 'done' });
  const asked = assessGoal(graph(), before.cursor);
  assert.equal(asked.reason, 'needs_human');
  assert.deepEqual(asked.needsHuman, [{
    id: gate, title: 'Gate', questionId: graph().points.find(p => p.id === gate)!.questionId,
    question: 'Which one?', options: ['A', 'B'], previousAnswer: null, askedAgain: null, rerunsAfterAnswer: false,
  }]);
  assert.equal(assessGoal(graph(), asked.cursor).reason, null);

  ask(gate, '2026-01-02T00:00:00.000Z');
  assert.equal(assessGoal(graph(), asked.cursor).reason, 'needs_human', 'a new question counts as new');

  store.updatePoint(gate, { staleReason: 'Input changed', pendingQuestion: {
    ...store.getPoint(gate)!.pendingQuestion!, answer: 'A', answeredAt: '2026-01-02T01:00:00.000Z',
  } });
  const [{ previousAnswer, askedAgain }] = assessGoal(graph()).needsHuman;
  assert.deepEqual([previousAnswer, askedAgain], ['A', 'Input changed'], 'a decision asked again says why');

  const b = create('B');
  const run = createRun(b);
  store.updateRun(run.id, { status: 'failed', error: 'x'.repeat(500) });
  store.updatePointRuntime(b, { status: 'failed', lastRunId: run.id });
  const failed = assessGoal(graph(), assessGoal(graph({ resumingPointIds: [b] })).cursor);
  assert.equal(failed.reason, 'failed');
  assert.equal(failed.failed[0].error?.length, 401);
  const resuming = assessGoal(graph({ resumingPointIds: [b] }));
  assert.deepEqual([resuming.phase, resuming.failed.length, resuming.resuming.length], ['active', 0, 1]);

  // Orphan recovery after a crash leaves lastRunId on the run before the interrupted one.
  store.updateRun(createRun(b).id, { status: 'interrupted', error: 'Server restarted' });
  const crashed = assessGoal(graph(), failed.cursor);
  assert.deepEqual([crashed.reason, crashed.failed[0].error, crashed.resolved], ['failed', 'Server restarted', []]);

  const manual = create('Approve the release?');
  store.updatePoint(manual, { status: 'needs_human' });
  const open = assessGoal(graph(), crashed.cursor);
  assert.equal(open.needsHuman.at(-1)?.question, 'Approve the release?');
  store.updatePoint(manual, { prompt: 'Approve the rollback?', bumpVersion: true });
  assert.equal(assessGoal(graph(), open.cursor).reason, 'needs_human', 'a reworded gate counts as new');
  for (const view of [before, asked, failed, resuming, open]) assert.ok(isCursor(view.cursor), view.cursor);
  for (const bad of ['', 'nope', 'idle,p_1', 'idle,p_1@1,']) assert.ok(!isCursor(bad), bad);
});

test('assessGoal waits for live processes and reports a decision made elsewhere', t => {
  const { store, create, createRun, ask, graph } = fixture(t);
  const a = create('A');
  const run = createRun(a);
  store.updatePointRuntime(a, { status: 'done', lastRunId: run.id });
  const exiting = assessGoal(graph({ liveRunIds: [run.id] }));
  assert.deepEqual([exiting.reason, exiting.phase, exiting.running.map(p => p.id)], [null, 'active', [a]]);
  assert.equal(assessGoal(graph(), exiting.cursor).reason, 'done');

  const gate = create('Gate');
  ask(gate, '2026-01-01T00:00:00.000Z');
  create('Next', gate);
  const { cursor } = assessGoal(graph());
  const decision = 'Long question? '.repeat(40) + '→ A';
  store.updatePoint(gate, {
    status: 'done', pendingQuestion: null,
    conclusion: { summary: 'long', artifacts: [], highlights: ['old', decision], updatedAt: '', source: 'human_edit' },
  });
  const answered = assessGoal(graph(), cursor);
  assert.equal(answered.reason, 'changed');
  assert.deepEqual(answered.resolved, [{ id: gate, title: 'Gate', status: 'done', outcome: decision }]);
  store.deletePoint(gate);
  assert.equal(assessGoal(graph(), cursor).resolved[0].status, 'deleted');
});

test('wait blocks until a gate opens, then until it is answered in the web UI', async t => {
  const { goalId, store, create, ask, cli, waiting, reads, changed, eventBus } = await serve(t);
  const a = create('A');
  const gate = create('Gate', a);
  ask(gate, '2026-01-01T00:00:00.000Z');
  store.updatePointRuntime(a, { status: 'running' });

  const first = cli(['wait', '--goal', goalId, '--json']);
  await waiting();
  for (let i = 0; i < 50; i++) eventBus.publish({ type: 'run.delta', goalId, payload: { text: 'graph.changed' } });
  await new Promise(r => setTimeout(r, 200));
  assert.equal(reads(), 1, 'output from a run does not trigger graph reads');
  store.updatePointRuntime(a, { status: 'done' });
  changed();
  const opened = JSON.parse((await first).stdout);
  assert.equal(opened.reason, 'needs_human');

  const second = cli(['wait', '--goal', goalId, '--after', opened.cursor]);
  await waiting(3);
  store.updatePoint(gate, { status: 'stale', pendingQuestion: null });
  changed();
  const { code, stdout } = await second;
  assert.equal(code, 0);
  assert.match(stdout, /changed, 1\/2 done[\s\S]*Settled since the cursor:\n  \S+ Gate \[stale\]/);
});

test('wait survives a server restart and sees what changed meanwhile', async t => {
  const { goalId, store, create, cli, waiting, restart, dropNextGraph } = await serve(t);
  const a = create('A');
  store.updatePointRuntime(a, { status: 'running' });
  // Drop the first graph read too: a stream that opened once is enough to keep trying.
  dropNextGraph();
  const result = cli(['wait', '--goal', goalId, '--json']);
  await waiting(2);
  store.updatePointRuntime(a, { status: 'done' });
  await restart();
  assert.equal(JSON.parse((await result).stdout).reason, 'done');
});

test('status and wait use distinct exit codes and say what to do next', { timeout: 60000 }, async t => {
  const { goalId, store, create, cli, reads, changed } = await serve(t);
  store.updatePointRuntime(create('A'), { status: 'running' });
  const wait = ['wait', '--goal', goalId];
  const cases: [string[], NodeJS.ProcessEnv, number, RegExp][] = [
    [['wait'], {}, 2, /requires --goal/],
    [['status', '--nope'], {}, 2, /--nope/],
    [[...wait, '--after', 'nope'], {}, 2, /Copy the cursor/],
    [[...wait, '--timeout', '0'], {}, 2, /seconds above 0/],
    [wait, { TRIFOLD_POINT_ID: 'p_1' }, 2, /for operators/],
    [[...wait, '--timeout', '1'], {}, 124, /keep waiting/],
    [['wait', '--goal', 'missing'], {}, 1, /not found/i],
    [wait, { TRIFOLD_API_URL: 'http://127.0.0.1:1' }, 5, /Cannot reach Trifold at http:\/\/127\.0\.0\.1:1 .*\n.*trifold serve/],
    [['graph'], { TRIFOLD_API_URL: 'http://127.0.0.1:1' }, 1, /Cannot reach Trifold/],
  ];
  for (const [args, env, code, message] of cases) {
    const result = await cli(args, env);
    assert.equal(result.code, code, args.join(' ') + result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '');
  }
  store.updateGoal(goalId, { autoAdvance: true, remote: { sshTarget: 'host', remoteCwd: '/work' } });
  store.updatePointRuntime(store.listPoints(goalId)[0].id, { status: 'pending' });
  const unconfirmed = await cli([...wait, '--timeout', '1']);
  assert.deepEqual([unconfirmed.code, unconfirmed.stdout], [124, ''], 'idle is not reported before the second look');
  const readsBefore = reads();
  const started = cli([...wait, '--timeout', '3', '--json']);
  while (reads() === readsBefore) await new Promise(r => setTimeout(r, 20));
  store.updatePointRuntime(store.listPoints(goalId)[0].id, { status: 'running' });
  changed();
  const { code, stdout } = await started;
  assert.deepEqual([code, stdout], [124, ''], 'a Point that started during the delay is not reported as idle');
  const overview = JSON.parse((await cli(['status', '--json'])).stdout);
  assert.deepEqual(overview.goals.map((g: { id: string; phase: string; running: number }) => [g.id, g.phase, g.running]),
    [[goalId, 'active', 1]]);
  assert.match((await cli(['status', '--goal', goalId], { TRIFOLD_POINT_ID: 'p_1' })).stdout, /active, 0\/1 done/);
});

test('answer passes on one decision for the question that was read', async t => {
  const { goalId, store, create, ask, cli } = await serve(t);
  const gate = create('Gate');
  ask(gate, '2026-01-01T00:00:00.000Z');
  const read = async () => JSON.parse((await cli(['status', '--goal', goalId, '--json'])).stdout).needsHuman[0].questionId;
  const old = await read();
  ask(gate, '2026-01-02T00:00:00.000Z');
  const asked = store.getPoint(gate)!.pendingQuestion!;
  const unedited = await read();
  store.updatePoint(gate, { pendingQuestion: { ...asked, options: ['X'] } });
  assert.notEqual(await read(), unedited, 'editing the options makes a new question');
  store.updatePoint(gate, { pendingQuestion: asked });
  const answer = (questionId: string, text = 'A') => ['answer', gate, '--question-id', questionId, '--text', text];
  const outdated = await cli(answer(old));
  assert.deepEqual([outdated.code, /question has changed/.test(outdated.stderr)], [4, true]);
  assert.equal((await cli(answer(await read()), { TRIFOLD_POINT_ID: gate })).code, 2, 'a worker cannot answer');
  assert.equal((await cli(['answer', gate, '--text', 'A'])).code, 2, 'the question ID is required');
  assert.equal((await cli(answer(await read(), '-'))).code, 2, 'standard input was empty');
  assert.equal(store.getPoint(gate)?.status, 'needs_human');

  const { stdout, code } = await cli([...answer(await read(), '-'), '--json'], {}, 'A, but "quoted"\n');
  assert.equal(code, 0);
  const result = JSON.parse(stdout);
  assert.deepEqual([result.point.status, result.runId], ['done', null], 'a gate without runs only records the decision');
  assert.equal(store.getPoint(gate)!.decisions.at(-1)?.answer, 'A, but "quoted"');
  const again = await cli(answer(old));
  assert.deepEqual([again.code, /already have been answered/.test(again.stderr)], [4, true]);
});

test('an interrupted reply to an answer says that it may have been recorded', async t => {
  const { graph, goalId, create, createRun, ask } = fixture(t);
  const gate = create('Gate');
  createRun(gate); // The first run ended in a crash, so the Point never got a lastRunId.
  ask(gate, '2026-01-01T00:00:00.000Z');
  const [{ questionId, rerunsAfterAnswer }] = assessGoal(graph()).needsHuman;
  assert.equal(rerunsAfterAnswer, true);
  const server = createServer((req, res) => {
    if (req.url === '/api/goals') return void res.end(JSON.stringify({ goals: [{ id: goalId }] }));
    if (req.method === 'GET') return void res.end(JSON.stringify(graph()));
    res.writeHead(200, { 'Content-Length': 100 }).write('{"point":');
    setTimeout(() => res.destroy(), 50);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { code, stderr } = await new Promise<{ code: unknown; stderr: string }>(resolve => {
    execFile(process.execPath, [cliPath, 'answer', gate, '--question-id', questionId, '--text', 'A'], {
      env: { ...process.env, TRIFOLD_POINT_ID: '', TRIFOLD_RUN_ID: '', TRIFOLD_API_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` },
    }, (error, _stdout, stderr) => resolve({ code: error?.code ?? 0, stderr }));
  });
  assert.equal(code, 5);
  assert.match(stderr, /may have been applied/);
});

test('status and wait surface a worker question even after Task archive', async t => {
  const { cli, goalId, store, create, createRun } = await serve(t);
  const worker = create('Worker');
  store.updatePoint(create('Later'), { status: 'needs_human' });
  const run = createRun(worker);
  store.updateRun(run.id, { status: 'done' });
  store.updateTask(store.getPoint(worker)!.taskId, { archived: true });
  store.updatePointRuntime(worker, { status: 'needs_human', lastRunId: run.id,
    pendingQuestion: { question: 'Continue?', runId: run.id, options: [], askedAt: run.startedAt } });
  for (const command of ['status', 'wait']) {
    const result = await cli([command, '--goal', goalId, '--json']);
    assert.equal(result.code, 0);
    const view = JSON.parse(result.stdout);
    assert.deepEqual([view.reason, view.needsHuman.map((p: { id: string }) => p.id)], ['needs_human', [worker]]);
  }
});

test('status and wait surface a reopened decision in an archived Task once its input is done', async t => {
  const { cli, goalId, store, create, graph } = await serve(t);
  const input = create('Review');
  const taskId = store.createTask({ goalId, title: 'Archived' }).id;
  const gate = store.createPoint({ goalId, taskId, title: 'Decision', prompt: 'Ship?', dependsOn: [input] }).point.id;
  create('Publish', gate);
  const askedAt = '2026-01-01T00:00:00.000Z';
  store.updatePointRuntime(gate, { status: 'needs_human', staleReason: 'Review changed',
    pendingQuestion: { question: 'Ship?', options: [], askedAt, answeredAt: askedAt, answer: 'Yes' } });
  store.updateTask(taskId, { archived: true });
  assert.deepEqual(assessGoal(graph()).needsHuman, []);
  store.updatePoint(input, { status: 'done' });
  for (const command of ['status', 'wait']) {
    const result = await cli([command, '--goal', goalId, '--json']);
    assert.equal(result.code, 0);
    const view = JSON.parse(result.stdout);
    assert.equal(view.reason, 'needs_human');
    assert.equal(view.needsHuman[0].id, gate);
    assert.equal(view.needsHuman[0].previousAnswer, 'Yes');
    assert.deepEqual(view.ready, []);
  }
});

test('automatic preview excludes manual stops but not work independent of a decision', async t => {
  const { cli, goalId, store, create, createRun, ask } = await serve(t);
  const gate = create('Decision'), stopped = create('Stopped'), free = create('Free');
  ask(gate, '2026-01-01T00:00:00.000Z');
  const intermediate = create('Previous result', gate);
  store.updatePoint(intermediate, { status: 'done' });
  create('After decision', intermediate);
  store.updateRun(createRun(stopped).id, { status: 'stopped' });
  const preview = await cli(['auto', goalId, 'on', '--json']);
  assert.equal(preview.code, 3);
  assert.deepEqual(JSON.parse(preview.stdout).points.map((p: { id: string }) => p.id), [free]);
  assert.match((await cli(['auto', goalId, 'on'])).stdout, /restart can start paid work.*two automatic resumes/);
  assert.equal(store.getGoal(goalId)?.autoAdvance, false);
});

test('run commands preview without --yes and start what they showed', async t => {
  const { dir, goalId, store, create, ask, cli } = await serve(t);
  const bin = join(dir, 'codex');
  writeFileSync(bin, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('codex-cli 1.0.0'); process.exit(); }
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'Finished' } }));
`, { mode: 0o755 });
  setEnv(t, 'TRIFOLD_CODEX_BIN', bin);

  const a = create('A'), b = create('B', a), c = create('C', b), gate = create('Gate', c);
  ask(gate, '2026-01-01T00:00:00.000Z');
  const runs = () => store.listRunsForGoal(goalId).length;
  const json = async (...args: string[]) => {
    const { code, stdout, stderr } = await cli([...args, '--json']);
    return { code, stderr, ...(stdout && JSON.parse(stdout)) };
  };

  const early = await json('run', b, '--effort', 'low', '--model', 'm1');
  assert.deepEqual([early.code, early.points[0].effort, early.points[0].model, early.unfinishedInputs.map((p: { id: string }) => p.id)],
    [3, 'low', 'm1', [a]]);
  const wave = await json('run-ready', '--goal', goalId);
  assert.deepEqual([wave.code, wave.points.map((p: { id: string }) => p.id)], [3, [a]]);
  const auto = await json('auto', goalId, 'on');
  assert.deepEqual([auto.code, auto.blocked, auto.points.length], [3, false, 1]);
  assert.match((await cli(['auto', goalId, 'on'])).stdout, /Would start now:[\s\S]*uses model quota[\s\S]*Add --yes/);
  for (const args of [['run', a, '--effort', 'huge'], ['run', a, '--mode', 'x'], ['run'], ['run-ready'],
    ['run', a, '--mode', 'resume'],
    ['run-ready', '--goal', goalId, '--max', '0'], ['run-ready', '--goal', goalId, '--max', '17'], ['auto', goalId], ['stop']]) {
    assert.equal((await cli(args)).code, 2, args.join(' '));
  }
  assert.equal((await json('run', a, '--mode', 'resume', '--yes')).code, 2, 'the same checks apply with --yes');
  // Automatic selection starts fresh at a split, so forking there has to be asked for.
  const root = create('Root'), branch = create('Branch', root);
  create('Other branch', root);
  assert.equal((await json('run', branch, '--mode', 'fork', '--yes')).code, 2, 'nothing to fork yet');
  store.updatePointRuntime(root, { status: 'done', nativeSessionId: 'root-thread', sessionVersion: 1 });
  assert.equal((await json('run', branch)).sessionStrategy, 'fresh');
  assert.equal((await json('run', branch, '--mode', 'fork')).sessionStrategy, 'fork_upstream');
  for (const id of [branch, root, store.listPoints(goalId).at(-1)!.id]) store.deletePoint(id);
  assert.equal((await json('run', gate, '--yes')).code, 4, 'running a gate would drop its question');
  assert.deepEqual([runs(), store.getGoal(goalId)?.autoAdvance], [0, false], 'nothing has started yet');

  const full = await json('run-ready', '--goal', store.createGoal({ title: 'Empty', cwd: dir }).id);
  assert.deepEqual([full.code, full.points], [3, []], 'an empty preview is still a preview');
  // Five ready Points against a limit of 2: the limit holds only while the Goal auto-advances, or when --max sets one.
  const wide = store.createGoal({ title: 'Wide', cwd: dir, maxConcurrency: 2 });
  const lane = store.createTask({ goalId: wide.id, title: 'Task' }).id;
  for (let i = 0; i < 5; i++) store.createPoint({ goalId: wide.id, taskId: lane, title: 'P' + i, prompt: 'P' });
  const previewed = async (...args: string[]) => (await json('run-ready', '--goal', wide.id, ...args)).points.length;
  assert.deepEqual([await previewed(), await previewed('--max', '4')], [5, 4]);
  store.updateGoal(wide.id, { autoAdvance: true });
  assert.deepEqual([await previewed(), await previewed('--max', '4'), (await json('auto', wide.id, 'on')).points.length], [2, 4, 2]);
  assert.match((await cli(['auto', wide.id, 'on'])).stdout, /fill up to 2 slots/);
  store.updateGoal(wide.id, { autoAdvance: false });
  store.updateGoal(goalId, { archived: true });
  assert.equal((await json('auto', goalId, 'on')).code, 1);
  store.updateGoal(goalId, { archived: false });

  const started = await json('run-ready', '--goal', goalId, '--yes');
  assert.deepEqual([started.code, started.started.map((r: { pointId: string }) => r.pointId)], [0, [a]]);
  assert.equal((await json('wait', '--goal', goalId)).reason, 'idle');
  assert.equal((await json('run', b, '--yes')).started[0].pointId, b);
  assert.equal((await json('wait', '--goal', goalId)).reason, 'idle');
  assert.equal((await json('auto', goalId, 'on', '--yes')).goal.autoAdvance, true);
  assert.equal((await json('wait', '--goal', goalId)).reason, 'needs_human');
  assert.equal(runs(), 3);
  assert.equal((await json('auto', goalId, 'off')).goal.autoAdvance, false);
  assert.equal((await json('stop', c)).point.status, 'done');
});

test('graph commands build and change a Goal without starting anything', async t => {
  const { dir, store, cli } = await serve(t);
  const json = async (args: string[], input = '') => {
    const { code, stdout, stderr } = await cli([...args, '--json'], {}, input);
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout);
  };
  const { goal } = await json(['create-goal', '--title', 'Import', '--cwd', dir, '--description', '-', '--max-concurrency', '5'], 'Brief');
  assert.deepEqual([store.getGoal(goal.id)?.cwd, store.getGoal(goal.id)?.description, store.getGoal(goal.id)?.maxConcurrency], [dir, 'Brief', 5]);
  const ops = [
    { op: 'create_task', tempId: 't', title: 'Work' },
    { op: 'create_point', tempId: 'plan', taskId: 't', title: 'Plan', prompt: 'Plan it', harness: 'claude', model: 'm1' },
    { op: 'create_point', tempId: 'gate', taskId: 't', title: 'Gate', prompt: 'Choose', dependsOn: ['plan'] },
    { op: 'create_point', taskId: 't', title: 'Build', prompt: 'Build it', dependsOn: ['plan', 'gate'] },
  ];
  const input = JSON.stringify(ops), file = ['apply', '--goal', goal.id, '--file', '-'];
  const shown = await cli([...file, '--preview'], {}, input);
  assert.equal(shown.code, 3);
  assert.match(shown.stdout, /\+ Point Build in \S+, after Plan, Gate/);
  assert.equal(store.listPoints(goal.id).length, 0);
  const preview = JSON.parse((await cli([...file, '--preview', '--json'], {}, input)).stdout);
  assert.deepEqual([preview.preview, preview.operations, preview.stale], [true, ops.length, []]);
  assert.equal((await cli([...file, '--preview', '--preview-id', 'x'], {}, input)).code, 2);
  assert.equal((await cli([...file, '--preview-id', 'v_other'], {}, input)).code, 4);
  assert.equal(store.listPoints(goal.id).length, 0);
  const applied = await json([...file, '--preview-id', preview.previewId], input);
  const [plan, gate, build] = applied.points.map((p: { id: string }) => p.id);

  await json(['edit', gate, '--gate', '--question', 'Which one?', '--options', 'A| B']);
  assert.deepEqual([store.getPoint(gate)?.status, store.getPoint(gate)?.pendingQuestion?.options], ['needs_human', ['A', 'B']]);
  await json(['unlink', plan, build]);
  assert.deepEqual(store.listEdges(goal.id).map(e => [e.fromPointId, e.toPointId]), [[plan, gate], [gate, build]]);
  await json(['edit', plan, '--prompt', '-', '--model', 'default'], 'New plan');
  assert.deepEqual([store.getPoint(plan)?.prompt, store.getPoint(plan)?.model, store.getPoint(plan)?.lockedByHuman], ['New plan', null, true]);
  assert.equal((await json(['edit', plan, '--effort', 'low'])).point.effort, 'low');
  assert.equal((await json(['edit', plan, '--effort', 'default'])).point.effort, null);
  store.updatePoint(plan, { model: 'm1' });
  const copy = (await json(['fork', plan, '--harness', 'codex'])).point;
  assert.deepEqual([copy.harness, copy.model], ['codex', null], 'a model does not follow to another harness');

  store.updatePoint(plan, { status: 'done' });
  assert.deepEqual((await json(['edit', applied.tasks[0].id, '--description', 'Changed'])).staledPointIds, [plan]);
  const moved = await json(['move', build, '--goal', store.createGoal({ title: 'Other', cwd: dir }).id]);
  assert.equal(moved.removedEdgeCount, 1);

  // Move an entire Task (preserving internal edges) to another Goal via CLI.
  const laneGoal = store.createGoal({ title: 'Lane Target', cwd: dir });
  const laneTask = store.createTask({ goalId: goal.id, title: 'Portable Lane' });
  const step1 = store.createPoint({ goalId: goal.id, taskId: laneTask.id, title: 'Step 1', prompt: 'one' }).point;
  const step2 = store.createPoint({ goalId: goal.id, taskId: laneTask.id, title: 'Step 2', prompt: 'two', dependsOn: [step1.id] }).point;
  const movedTaskRes = await json(['move', laneTask.id, '--goal', laneGoal.id]);
  assert.equal(movedTaskRes.task.id, laneTask.id);
  assert.equal(movedTaskRes.task.goalId, laneGoal.id);
  assert.deepEqual(movedTaskRes.movedPointIds, [step1.id, step2.id]);
  assert.equal(movedTaskRes.preservedEdgeCount, 1);
  assert.equal(movedTaskRes.removedEdgeCount, 0);
  assert.equal(store.getTask(laneTask.id)?.goalId, laneGoal.id);
  assert.equal(store.listEdges(laneGoal.id).length, 1);
  // Also verify non-JSON output for moving a Task back.
  const moveBack = await cli(['move', laneTask.id, '--goal', goal.id]);
  assert.equal(moveBack.code, 0, moveBack.stderr);
  assert.match(moveBack.stdout, /Moved Task Portable Lane/);
  assert.match(moveBack.stdout, /Preserved 1 internal dependencies/);
  await json(['edit', goal.id, '--archive']);
  assert.equal(store.getGoal(goal.id)?.archived, true);
  await json(['edit', goal.id, '--no-archive', '--max-auto-spawns', '0', '--max-concurrency', '16']);
  assert.deepEqual([store.getGoal(goal.id)?.archived, store.getGoal(goal.id)?.maxAutoSpawns, store.getGoal(goal.id)?.maxConcurrency], [false, 0, 16]);
  assert.equal(store.listRunsForGoal(goal.id).length, 0);

  const before = store.getGoalGraphSnapshot(goal.id, []);
  store.updatePoint(plan, { status: 'done' });
  for (const [args, code, message] of [
    [['create-goal', '--title', 'X'], 2, /--cwd/],
    [['create-goal', '--title', 'X', '--cwd', join(dir, 'missing')], 2, /not a directory/],
    [['apply', '--goal', goal.id, '--file', '-'], 2, /Cannot read/],
    [['edit', plan], 2, /Nothing to change/],
    [['edit', goal.id, '--prompt', 'x'], 2, /goal has no --prompt/],
    [['edit', plan, '--question', 'x'], 2, /needs --gate/],
    [['edit', plan, '--gate', '--question', ' '], 2, /needs --gate/],
    [['edit', goal.id, '--max-auto-spawns', '201'], 2, /from 0 to 200/],
    [['edit', goal.id, '--max-concurrency', '0'], 2, /from 1 to 16/],
    [['create-goal', '--title', 'X', '--cwd', dir, '--max-concurrency', '17'], 2, /from 1 to 16/],
    [['edit', plan, '--gate', '--question', 'x'], 4, /while it is done/],
    [['edit', 'x_1', '--title', 'x'], 2, /g_\.\.\./],
    [['move', plan], 2, /Usage/],
    [['move', applied.tasks[0].id], 2, /Usage/],
    [['move', applied.tasks[0].id, '--goal', goal.id, '--task', applied.tasks[0].id], 2, /Usage/],
    [['move', goal.id, '--goal', goal.id], 2, /Usage/],
    [['unlink', plan, build], 1, /does not depend/],
  ] as [string[], number, RegExp][]) {
    const result = await cli(args);
    assert.deepEqual([result.code, message.test(result.stderr)], [code, true], args.join(' ') + ': ' + result.stderr);
  }
  assert.deepEqual(store.getGoalGraphSnapshot(goal.id, [])?.edges, before?.edges);
});

test('delete shows what would be lost and settings changes the defaults', async t => {
  const { goalId, store, create, cli, runner } = await serve(t);
  const a = create('A'), b = create('B', a), c = create('C', b);
  const json = async (...args: string[]) => {
    const { code, stdout, stderr } = await cli([...args, '--json']);
    return { code, stderr, ...(stdout && JSON.parse(stdout)) };
  };
  const preview = await json('delete', b);
  assert.deepEqual([preview.code, preview.points.length, preview.edges, preview.downstream.map((p: { id: string }) => p.id)], [3, 1, 2, [c]]);
  assert.match((await cli(['delete', goalId])).stdout, /3 Points[\s\S]*cannot be undone[\s\S]*--archive[\s\S]*Add --yes/);
  assert.equal(store.listPoints(goalId).length, 3, 'a preview deletes nothing');
  assert.equal((await json('delete', b, '--yes')).code, 0);
  assert.deepEqual([store.getPoint(b), store.listEdges(goalId)], [null, []]);
  assert.equal((await json('delete', b, '--yes')).code, 1);
  const taskId = store.getPoint(a)!.taskId;
  assert.deepEqual((await json('delete', taskId)).points.length, 2);
  assert.equal((await json('delete', goalId, '--yes')).code, 0);
  assert.equal(store.getGoal(goalId), null);

  const { permissionMode } = store.getSettings();
  // The CLIs of this machine must not decide what is set.
  t.mock.method(runner(), 'detectHarnesses', async () => []);
  assert.deepEqual((await json('settings', '--effort', 'low', '--model', 'codex=m1', '--model', 'claude=m=2')).settings,
    { defaultHarness: 'codex', maxAutoSpawns: 20, maxConcurrency: 3, defaultEffort: 'low', defaultModels: { codex: 'm1', claude: 'm=2' },
      defaultEfforts: { agy: 'low', claude: 'low', codex: 'low', cursor: 'low', dsh: 'low' }, permissionMode });
  await json('settings', '--model', 'codex=default');
  assert.deepEqual((await json('settings')).settings.defaultModels, { claude: 'm=2' });
  for (const args of [['--effort', 'x'], ['--model', 'm1'], ['--model', 'x=m1']]) {
    assert.equal((await json('settings', ...args)).code, 2, args.join(' '));
  }
});

test('the CLI names the model and effort each harness will use, and sets them for one or all', async t => {
  const { store, goalId, create, cli, runner } = await serve(t);
  const status = (kind: HarnessKind, more: Partial<HarnessStatus>): HarnessStatus => ({
    kind, available: true, binaryPath: null, version: null, defaultModel: '', defaultEffort: 'none', efforts: [], models: [], ...more });
  t.mock.method(runner(), 'detectHarnesses', async () => [
    status('codex', { currentModel: 'big', currentEffort: 'medium', modelEfforts: { big: ['low', 'medium', 'high'] } }),
    status('cursor', { currentModel: 'auto', modelEfforts: { auto: [], one: ['none', 'low', 'high'] } }),
    status('dsh', { currentModel: 'deep', modelEfforts: { deep: ['off', 'low', 'high', 'max'] } }),
  ]);
  const json = async (...args: string[]) => {
    const { code, stdout } = await cli([...args, '--json']);
    return { code, ...(stdout && JSON.parse(stdout)) };
  };
  const shown = (await cli(['settings'])).stdout;
  assert.match(shown, /  codex: model big, effort medium \(low, medium, high\)\n  cursor: model auto, no effort setting\n  dsh: model deep, effort high/);
  assert.match(shown, /  claude: model not known, effort high\n/);
  assert.doesNotMatch(shown, /: default|model default/);

  await json('settings', '--effort', 'max', '--effort', 'dsh=off', '--model', 'cursor=one');
  assert.deepEqual(store.getSettings().defaultEfforts, { agy: 'max', claude: 'max', codex: 'max', cursor: 'max', dsh: 'off' });
  const one = await json('settings', '--effort', 'cursor=none', '--effort', 'codex=default');
  assert.deepEqual(one.harnesses.filter((h: { harness: string }) => ['codex', 'cursor'].includes(h.harness))
    .map((h: { model: string; effort: string }) => [h.model, h.effort]), [['big', 'medium'], ['one', 'none']]);
  assert.equal(store.getSettings().defaultEfforts.claude, 'max');
  for (const value of ['off', 'codex=huge', 'x=low', 'codex=']) assert.equal((await json('settings', '--effort', value)).code, 2, value);

  const point = create('A');
  const preview = async (...args: string[]) => { const { code, points: [p] } = await json('run', point, ...args); return [code, p.model, p.effort]; };
  assert.deepEqual(await preview('--effort', 'max'), [3, 'big', 'high'], 'the level it really runs at');
  assert.deepEqual(await preview('--harness', 'dsh', '--effort', 'max'), [3, 'deep', 'max']);
  assert.deepEqual(await preview('--harness', 'cursor', '--effort', 'low'), [3, 'one', 'low']);
  assert.match((await cli(['run', point, '--harness', 'claude'])).stdout, /\[claude, model not known, effort max\]/);
  assert.equal((await json('edit', point, '--harness', 'dsh', '--effort', 'off')).point.effort, 'off');
  assert.equal((await json('fork', point, '--effort', 'low')).point.effort, 'low');
  assert.equal(store.listRunsForGoal(goalId).length, 0);
});

test('delete refuses when a run starts after the CLI read the graph', async t => {
  const { dir, goalId, store, create, cli, onRequest, runner } = await serve(t);
  const bin = join(dir, 'codex');
  writeFileSync(bin, '#!/usr/bin/env node\nsetInterval(() => {}, 5000);', { mode: 0o755 });
  setEnv(t, 'TRIFOLD_CODEX_BIN', bin);
  const a = create('A');
  const { taskId } = store.getPoint(a)!;
  for (const target of [goalId, taskId, a]) {
    let start: ReturnType<HarnessRunner['startPointRun']> | undefined;
    // A local launch claims the Point before its first await, so the worker is live when DELETE is handled.
    onRequest(req => { if (req.method === 'DELETE') start = runner().startPointRun({ pointId: a }); });
    const { code, stderr } = await cli(['delete', target, '--yes']);
    assert.deepEqual([code, /still live/.test(stderr)], [4, true], target + stderr);
    const { run } = await start!;
    assert.deepEqual(runner().getLiveRunIds(), [run.id], 'the worker is not stopped');
    assert.equal(store.getPoint(a)?.status, 'running');
    assert.equal(store.getRun(run.id)?.status, 'running');
    await runner().stopPointRun(a);
  }
  assert.equal(store.listRunsForPoint(a).length, 3, 'the history is kept');
});

test('run refuses to drop a question that opens after the CLI read the Point', async t => {
  const { dir, goalId, store, create, ask, cli, onRequest } = await serve(t);
  const a = create('A');
  onRequest(req => { if (req.url === `/api/points/${a}/run`) ask(a, '2026-01-01T00:00:00.000Z'); });
  const raced = await cli(['run', a, '--yes']);
  assert.deepEqual([raced.code, /waiting for a decision/.test(raced.stderr)], [4, true]);
  const { status, pendingQuestion } = store.getPoint(a)!;
  assert.deepEqual([status, pendingQuestion?.question], ['needs_human', 'Which one?']);
  onRequest(undefined);

  // The same over SSH, with the question opening during the connection check.
  const ssh = join(dir, 'ssh');
  writeFileSync(ssh, `#!/bin/sh\ntouch '${dir}/checking'\nwhile [ ! -f '${dir}/go' ]; do sleep 0.02; done\necho /work\n`, { mode: 0o755 });
  setEnv(t, 'TRIFOLD_SSH_BIN', ssh);
  store.updateGoal(goalId, { remote: { sshTarget: 'host', remoteCwd: '/work' } });
  const b = create('B');
  const remote = cli(['run', b, '--yes']);
  while (!existsSync(join(dir, 'checking'))) await new Promise(r => setTimeout(r, 10));
  ask(b, '2026-01-01T00:00:00.000Z');
  writeFileSync(join(dir, 'go'), '');
  assert.equal((await remote).code, 4);
  assert.equal(store.getPoint(b)?.pendingQuestion?.question, 'Which one?');
  assert.equal(store.listRunsForGoal(goalId).length, 0);
});

test('previews of a remote Goal show where the work runs, without connecting', async t => {
  const { dir, goalId, store, create, cli } = await serve(t);
  setEnv(t, 'TRIFOLD_SSH_BIN', join(dir, 'ssh'));
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh\ntouch '${dir}/connected'\necho /work\n`, { mode: 0o755 });
  const a = create('A');
  const remote = { sshTarget: 'host', remoteCwd: '/work' };
  const commands = [['run', a], ['run-ready', '--goal', goalId], ['auto', goalId, 'on']];
  for (const command of commands) {
    assert.equal('remote' in JSON.parse((await cli([...command, '--json'])).stdout), false);
    assert.ok((await cli(command)).stdout.includes(`Permission workspace-write, workspace ${dir}\n`));
  }
  store.updateGoal(goalId, { remote });
  for (const command of commands) {
    const json = await cli([...command, '--json']);
    assert.deepEqual([json.code, JSON.parse(json.stdout).remote], [3, remote], command[0]);
    const { stdout } = await cli(command);
    assert.ok(stdout.includes(`Permission workspace-write, remote workspace /work on host over SSH (local folder ${store.getGoal(goalId)!.cwd})\n`), stdout);
  }
  assert.deepEqual([store.listRunsForGoal(goalId), existsSync(join(dir, 'connected'))], [[], false]);
});

test('run previews Claude with the CLI default on cold start and with either model override', { skip: process.platform === 'win32' && 'needs a shebang stub' }, async t => {
  const { dir, store, create, cli } = await serve(t);
  const bin = join(dir, 'stub');
  writeFileSync(bin, `#!/usr/bin/env node
if (process.argv.includes('--input-format')) console.log(JSON.stringify({
  type:'control_response',response:{response:{effective:{model:'sonnet'},applied:{model:'sonnet'}}}
}));
`, { mode: 0o755 });
  for (const kind of ['CLAUDE', 'AGY', 'DSH', 'CURSOR', 'CODEX']) setEnv(t, 'TRIFOLD_' + kind + '_BIN', bin);
  store.updateSettings({ defaultHarness: 'claude' });
  const a = create('Source'), b = create('Next', a);
  create('Sibling', a);
  const path = join(dir, 'parent.jsonl');
  writeFileSync(path, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-5' } }));
  store.updatePointRuntime(a, { status: 'done', nativeSessionId: 'thread', nativeSessionPath: path });
  const preview = async (own: string | null, ...args: string[]) => {
    store.updatePoint(b, { model: own });
    const result = await cli(['run', b, '--json', ...args]);
    assert.equal(result.code, 3, result.stderr);
    return JSON.parse(result.stdout).sessionStrategy;
  };
  assert.deepEqual([await preview(null), await preview('opus', '--model', 'sonnet'), await preview('sonnet', '--model', 'opus')],
    ['fresh', 'fresh', 'fork_upstream']);
});

test('explicit fork rejects a changed source instead of opening a fresh or different session', async t => {
  const { store, create, cli, runner, onRequest } = await serve(t);
  for (const kind of ['CLAUDE', 'AGY', 'DSH', 'CURSOR', 'CODEX']) setEnv(t, 'TRIFOLD_' + kind + '_BIN', process.execPath);
  const a = create('A'), b = create('B'), child = create('Next', a, b);
  const fork = () => cli(['run', child, '--mode', 'fork', '--yes']);
  for (const change of ['lost', 'replaced', 'other']) {
    store.updatePointRuntime(a, { status: 'done', nativeSessionId: 'thread' });
    onRequest(req => {
      if (!req.url?.endsWith('/run')) return;
      store.updatePointRuntime(a, { nativeSessionId: change === 'replaced' ? 'new' : null });
      if (change === 'other') store.updatePointRuntime(b, { status: 'done', nativeSessionId: 'other' });
    });
    const result = await fork();
    if (store.listRunsForPoint(child).length) await runner().shutdown();
    assert.equal(result.code, 4, change + result.stderr);
    assert.equal(store.listRunsForPoint(child).length, 0);
  }
  store.updatePointRuntime(a, { nativeSessionId: 'other' });
  const conflict = await fork();
  assert.equal(conflict.code, 4);
  assert.match(conflict.stderr, /session conflict/i);
});
