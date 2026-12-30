import './clean-env.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { Run } from '../shared/types.ts';
import { createRequestHandler } from '../server/src/api/router.ts';
import { autoResumeCount } from '../server/src/core/context-compiler.ts';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { GOAL_DESCRIPTION_CHANGED, propagateGoalStale } from '../server/src/core/graph.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { isTransientFailure } from '../server/src/harnesses/parsers.ts';
import { HarnessRunner, workerExited } from '../server/src/harnesses/runner.ts';

const root = join(import.meta.dirname, '..');
const RATE_LIMIT = 'exceeded retry limit, last status: 429 Too Many Requests';

// Stub Codex. Each call takes the next step from steps.<pointId> (default `ok`) and logs itself to calls.jsonl.
//   ok        answers and exits
//   rate      opens the session, then fails on a rate limit
//   nosession fails on a rate limit before any session exists
//   fatal     opens the session, then fails on an error that will not pass
//   wait      opens the session and runs until SIGTERM
//   hang      like wait, with a tool child in the same process group that ignores SIGTERM
const stubSource = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] !== 'exec') process.exit(0);
const dir = process.env.STUB_DIR, point = process.env.TRIFOLD_POINT_ID;
const resume = args[1] === 'resume';
const session = resume ? args.at(-2) : 'session-' + point;
const file = dir + '/steps.' + point;
const steps = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\\n').filter(Boolean) : [];
const step = steps.shift() ?? 'ok';
fs.writeFileSync(file, steps.join('\\n'));
const out = row => console.log(JSON.stringify(row));
let prompt = '';
process.stdin.on('data', chunk => { prompt += chunk; }).on('end', () => {
  if (step !== 'nosession') out({ type: 'thread.started', thread_id: session });
  // Logged last: a test that sees this call may end the server at once, and the session must be out by then.
  fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ point, resume, session, step, pid: process.pid, prompt }) + '\\n');
  if (step === 'ok') return out({ type: 'item.completed', item: { type: 'agent_message', text: 'done ' + point } });
  if (step === 'rate' || step === 'nosession') {
    out({ type: 'turn.failed', error: { message: ${JSON.stringify(RATE_LIMIT)} } });
    process.exit(1);
  }
  if (step === 'fatal') {
    out({ type: 'turn.failed', error: { message: 'unsupported model' } });
    process.exit(1);
  }
  if (step === 'hang') {
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    fs.writeFileSync(dir + '/pids.' + point, process.pid + ' ' + child.pid);
  }
  setInterval(() => {}, 1000);
});
`;

type Call = { point: string; resume: boolean; session: string; step: string; pid: number; prompt: string };

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check: () => boolean, what: string | (() => string), timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + (typeof what === 'string' ? what : what()));
    await sleep(20);
  }
};
const mark = (parent: Run) => `[trifold:auto-resume parent=${parent.id}]\n`;

function fixture(t: TestContext, delays = [40, 80]) {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-recovery-'));
  const stub = join(dir, 'stub');
  writeFileSync(stub, stubSource, { mode: 0o755 });
  // No test may read the real home, real sessions or a real CLI.
  const env: Record<string, string> = {
    TRIFOLD_CODEX_BIN: stub, STUB_DIR: dir, HOME: dir, CODEX_HOME: '', TRIFOLD_RUN_TIMEOUT_MS: '',
  };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const store = new TrifoldStore(dir);
  const bus = new TrifoldEventBus();
  const runners: HarnessRunner[] = [];
  const spare: number[] = [];
  const newRunner = (autoResumeDelaysMs = delays) => {
    const runner = new HarnessRunner({
      store, eventBus: bus, apiUrl: 'http://127.0.0.1:1', cliPath: join(root, 'bin/trifold.mjs'), autoResumeDelaysMs,
    });
    runners.push(runner);
    return runner;
  };
  t.after(async () => {
    await Promise.all(runners.map(runner => runner.shutdown()));
    for (const pid of spare) try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
    store.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const goalId = store.createGoal({ title: 'Goal', cwd: dir }).id;
  store.updateGoal(goalId, { autoAdvance: true });
  const taskId = store.createTask({ goalId, title: 'Task' }).id;
  // The brief is unmistakable, so a resume that replays it is caught.
  const create = (title: string, ...dependsOn: string[]) =>
    store.createPoint({ goalId, taskId, title, prompt: 'ORIGINAL BRIEF ' + title, dependsOn }).point.id;
  const steps = (pointId: string, ...list: string[]) => writeFileSync(join(dir, 'steps.' + pointId), list.join('\n'));
  const calls = (pointId?: string): Call[] => (existsSync(join(dir, 'calls.jsonl'))
    ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line) as Call) : [])
    .filter(call => !pointId || call.point === pointId);
  /** Newest first. */
  const runs = (pointId: string) => store.listRunsForPoint(pointId);
  const status = (pointId: string) => store.getPoint(pointId)!.status;
  // Runs right after the runner finished the Point's run and scheduled what follows, before any timer can fire.
  // A microtask, not setImmediate: a resume whose wait is already over is a timer that can fire before the check phase.
  const afterRun = (pointId: string, act: () => unknown) => {
    const publish = bus.publish.bind(bus);
    let done = false;
    bus.publish = event => {
      publish(event);
      if (!done && event.type === 'run.completed' && event.pointId === pointId) {
        done = true;
        queueMicrotask(act);
      }
    };
  };
  /** A live process group of its own, as a worker has. */
  const sleeper = async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    await once(child, 'spawn');
    spare.push(child.pid!);
    return child;
  };
  /** What a server that died mid-run leaves behind, after the next start reconciled it. `committed`: the worker had already committed its conclusion. */
  const orphan = (pointId: string, pid: number, committed = false) => {
    const session = 'session-' + pointId;
    const run = store.createRun({
      goalId, pointId, mode: 'fresh', sessionStrategy: 'fresh', harness: 'codex', model: 'default',
      compiledPrompt: 'ORIGINAL BRIEF', eventsPath: join(dir, 'runs', pointId, 'events.jsonl'),
    });
    store.updateRun(run.id, { pid, nativeSessionId: session });
    store.updatePointRuntime(pointId, {
      status: committed ? 'done' : 'running', activeRunId: run.id, nativeSessionId: session,
      ...(committed && { conclusion: { summary: 'early', artifacts: [], highlights: [], updatedAt: new Date().toISOString(), source: 'agent_commit' as const } }),
    });
    assert.deepEqual(store.reconcileOrphanedRuns(), [run.id]);
    assert.equal(store.getRun(run.id)!.status, 'interrupted');
    assert.equal(status(pointId), committed ? 'done' : 'failed');
    return run.id;
  };
  return { dir, store, bus, goalId, taskId, create, steps, calls, runs, status, afterRun, newRunner, sleeper, orphan };
}

for (const outcome of [
  'stop', 'timeout', 'same-id', 'unsupported', 'nonzero', 'missing', 'torn', 'wrong-id', 'wrong-tail', 'no-usage', 'bad-count', 'helper',
]) {
  test('anchor fork: Codex app-server cleanup and fail-closed dispatch on ' + outcome, { timeout: 30000 }, async t => {
    const { store, goalId, dir, create, newRunner, runs } = fixture(t);
    store.updateGoal(goalId, { autoAdvance: false });
    const source = create('A'), later = create('B', source), branch = create('C', source);
    const path = join(dir, 'original.jsonl');
    writeFileSync(path, ['A', 'B'].map(turn_id => JSON.stringify({
      type: 'event_msg', payload: { type: 'task_complete', turn_id },
    })).join('\n'));
    for (const [id, anchor] of [[source, 'A'], [later, 'B']]) {
      store.updatePointRuntime(id, { status: 'done', nativeSessionId: 'original', nativeSessionPath: path, nativeAnchorId: anchor });
    }
    const started = join(dir, 'fork-started');
    writeFileSync(join(dir, 'stub'), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), mode = ${JSON.stringify(outcome)};
if (args[1] === 'generate-json-schema') {
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(out, {recursive:true});
  const properties = {threadId:{}, excludeTurns:{}};
  if (mode !== 'unsupported') properties.lastTurnId = {};
  fs.writeFileSync(path.join(out, 'ClientRequest.json'), JSON.stringify({
    oneOf: [{properties: {method:{enum:['thread/fork']}}}],
    definitions: {ThreadForkParams: {properties}},
  }));
} else if (args[0] === 'app-server') {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {id, method} = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({id, result:{}}));
    if (method !== 'thread/fork') return;
    fs.writeFileSync('fork-started', String(process.pid));
    if (mode === 'same-id') console.log(JSON.stringify({id, result:{thread:{id:'original'}}}));
    if (['stop', 'timeout', 'same-id'].includes(mode)) return;
    if (mode !== 'missing') {
      const dir = path.join(process.env.HOME, '.codex/sessions/2026/01/01');
      fs.mkdirSync(dir, {recursive:true});
      const rows = [
        { type:'session_meta', payload:{id:mode === 'wrong-id' ? 'original' : 'branch'} },
        { type:'event_msg', payload:{type:'task_started',turn_id:'A'} },
        { type:'event_msg', payload:{type:'user_message',message:'First'} },
        { type:'event_msg', payload:{type:'token_count',info:{total_token_usage:{input_tokens:12}}} },
        { type:'event_msg', payload:{type:'task_complete',turn_id:'A'} },
      ];
      if (mode === 'no-usage') rows.splice(3,1);
      if (mode === 'wrong-tail') rows.push({type:'event_msg',payload:{type:'task_started',turn_id:'B'}});
      if (mode === 'bad-count') rows.push({type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:-1}}}});
      const text = rows.map(row => JSON.stringify(row)).join('\\n');
      fs.writeFileSync(path.join(dir, 'rollout-2026-01-01T00-00-00-branch.jsonl'), text + (mode === 'torn' ? '\\n{"torn":' : ''));
    }
    if (mode === 'nonzero') process.exitCode = 1;
    if (mode === 'helper') {
      const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {stdio:'ignore'});
      fs.writeFileSync('helper', String(helper.pid));
      helper.unref();
    }
    console.log(JSON.stringify({id, result:{thread:{id:'branch'}}}));
  });
} else if (args[0] === 'exec') {
  fs.writeFileSync('worker', JSON.stringify(args));
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'fresh'}}));
}
`);
    const runner = newRunner();
    const { startedRuns } = await runner.runReadyPoints({ goalId });
    assert.equal(startedRuns.length, 1);
    const [run] = runs(branch);
    if (outcome === 'unsupported') {
      await runner.waitForRunExit(branch, run.id);
      assert.equal(run.freshReason, 'anchor_fork_unsupported');
      assert.equal(existsSync(started), false);
      assert.doesNotMatch(readFileSync(join(dir, 'worker'), 'utf8'), /original|resume|fork/);
      return;
    }
    assert.equal(run.sessionStrategy, 'fork_upstream');
    await until(() => existsSync(started), 'thread/fork request');
    if (outcome === 'stop') await runner.stopPointRun(branch);
    await runner.waitForRunExit(branch, run.id);
    const [finished] = runs(branch);
    if (outcome === 'helper') {
      assert.equal(finished.status, 'done', finished.error ?? '');
      assert.equal(finished.nativeSessionId, 'branch');
      const pid = Number(readFileSync(join(dir, 'helper'), 'utf8'));
      await until(() => !alive(pid), 'the app-server helper group to exit', 3000);
      return;
    }
    assert.equal(finished.status, outcome === 'stop' ? 'stopped' : 'failed');
    if (outcome === 'same-id') assert.match(finished.error ?? '', /distinct/);
    if (outcome === 'nonzero') assert.match(finished.error ?? '', /exit cleanly/);
    if (outcome === 'timeout') assert.match(finished.error ?? '', /thread\/fork timed out/);
    assert.equal(alive(Number(readFileSync(started, 'utf8'))), false);
    assert.equal(existsSync(join(dir, 'worker')), false);
    assert.equal(finished.nativeSessionId, null);
    assert.equal(finished.nativeAnchorId, null);
    assert.deepEqual(runner.getLiveRunIds(), []);
  });
}

test('only rate limits, overload and dropped connections count as temporary failures', () => {
  for (const error of [
    RATE_LIMIT,
    'stream disconnected before completion: error sending request',
    'stream closed before response.completed',
    'Selected model is at capacity. Please try a different model.',
    'We are currently experiencing high demand, which may cause temporary errors.',
    'unexpected status 503 Service Unavailable',
    'API Error: Connection lost mid-response',
    'API Error: The computer went to sleep mid-response',
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
    'Request rejected (429)',
    'rate_limit_exceeded',
    'RESOURCE_EXHAUSTED: model API overloaded',
    'UNAVAILABLE: stream ended prematurely',
    'read ECONNRESET',
    'getaddrinfo EAI_AGAIN api.example.com',
    'socket hang up',
    'No final assistant message\nfetch failed',
    'Run timed out',
    // DSH real error formats (structured `dsh: <CODE>:` and DeepSeek Messages wording).
    'dsh: RATE_LIMIT: Rate limit exceeded',
    'dsh: RATE_LIMIT: DeepSeek Messages request failed (429)',
    'dsh: SERVER: DeepSeek Messages request failed (503)',
    'dsh: SERVER: Overloaded',
    'dsh: SERVER: Upstream failure',
    'dsh: TRANSPORT: DeepSeek Messages transport failed',
    'dsh: TIMEOUT: DeepSeek Messages stream idle timeout',
    'dsh: STREAM_CLOSED: DeepSeek Messages stream ended before message_stop',
    'DeepSeek Messages request failed (503)',
    'DeepSeek Messages transport failed',
    'DeepSeek Messages stream idle timeout',
    'dsh: HTTP_503: https://api.example.com answered HTTP 503',
    'Missing completed DSH final\ndsh: TRANSPORT: DeepSeek Messages transport failed',
    // Cursor real stderr error formats (Connect-RPC / RetriableError / AuthNetworkError).
    'RetriableError: [resource_exhausted] Rate limit exceeded',
    'RetriableError: [unavailable] Service temporarily unavailable',
    'Error: [unavailable] HTTP 502',
    'Error: [unavailable] Overloaded',
    'RetriableError: [deadline_exceeded] Deadline exceeded',
    'RetriableError: [internal] Protocol error',
    'Error: [internal] Internal server error',
    'Error: [aborted] socket hang up',
    '✗ Failed to reach the Cursor API. If you are behind a corporate proxy, set the HTTPS_PROXY environment variable.',
  ]) assert.equal(isTransientFailure(error), true, error);
  for (const error of [
    null, '',
    // A subscription limit resets in hours, not minutes.
    "You've hit your 5-hour limit · resets 4:50pm",
    'You’ve hit your usage limit. Try again later.',
    '429 Quota exceeded for this billing period',
    'usage_limit_reached',
    'Your credit balance is too low to access the API',
    'stream ended, reason: content_filter',
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}',
    'context_window_exceeded',
    'API Error: 401 authentication_error',
    'UNAUTHENTICATED: request had invalid credentials',
    'PERMISSION_DENIED',
    'unsupported model',
    'No final assistant message',
    'codex exited (SIGKILL)',
    'Process terminated before completion (recovered on startup)',
    // DSH permanent codes and non-transient protocol/shutdown errors.
    'dsh: QUOTA: Quota exceeded for this billing period',
    'dsh: QUOTA: Rate limit 429',
    'dsh: ACCOUNT_QUOTA: balance exhausted',
    'dsh: AUTH: Invalid API key',
    'dsh: CONTEXT_WINDOW_EXCEEDED: prompt is too long for context window',
    'dsh: INVALID_REQUEST: bad payload',
    'dsh: NO_ADAPTER: no adapter registered for provider "deepseek-official"',
    'DSH incomplete final: aborted',
    'session "session-1": flush on a closed handle',
    'Missing completed DSH final',
    'Missing completed DSH final\n[mcp] docs server: fetch failed, continuing without it',
    // Bare log prefixes and unrelated http text in stderr must never trigger resumes.
    'SERVER: listening on 3000\nfatal: bad config',
    'TRANSPORT: stdio\nerror: unknown option',
    'warn\nTIMEOUT: tool foo',
    'GET http 503 from localhost test server',
    // Cursor permanent / action-required / non-retriable errors (including RetriableError wrapping invalid_argument).
    'Missing completed Cursor final',
    'ActionRequiredError: [unauthenticated] Invalid credentials',
    'ActionRequiredError: [resource_exhausted] Upgrade to Pro',
    'NonRetriableError: [internal] Conversation data missing',
    'CancelledError: Operation cancelled',
    'RetriableError: [invalid_argument] Prompt is too long for context window',
    'RetriableError: [not_found] Session not found',
    'Error: [resource_exhausted] You have reached your usage limit',
    'Your stored authentication is invalid. Please log in again.',
    'Cannot use this model: auto. Available models:',
    '⚠ Warning: The provided API key is invalid.',
    // A number alone proves nothing: stderr holds any text.
    'wrote 500 lines to out.txt, then exited 1',
  ]) assert.equal(isTransientFailure(error), false, String(error));
});

test('automatic resumes are counted from the newest unbroken chain of marked runs', () => {
  const run = (id: string, compiledPrompt: string) => ({ id, compiledPrompt }) as Run;
  const first = run('r_1', 'Point: A');
  const second = run('r_2', '[trifold:auto-resume parent=r_1]\nResume point p.');
  const third = run('r_3', '[trifold:auto-resume parent=r_2]\nResume point p.');
  assert.equal(autoResumeCount([]), 0);
  assert.equal(autoResumeCount([first]), 0);
  assert.equal(autoResumeCount([second, first]), 1);
  assert.equal(autoResumeCount([third, second, first]), 2);
  // A run a person started carries no mark, wherever the text appears.
  const manual = run('r_4', 'Resume point p.\nAdditional instruction: [trifold:auto-resume parent=r_3]\n');
  assert.equal(autoResumeCount([manual, third, second, first]), 0);
  assert.equal(autoResumeCount([run('r_5', '[trifold:auto-resume parent=r_4]\nx'), manual, third, second, first]), 1);
  // The mark must name the run right before it.
  assert.equal(autoResumeCount([run('r_6', '[trifold:auto-resume parent=r_1]\nx'), third, second, first]), 0);
});

test('a rate-limited run is resumed once on its own session, then the Goal carries on', { timeout: 20000 }, async t => {
  const { store, bus, goalId, create, steps, calls, runs, status, newRunner } = fixture(t);
  const a = create('A'), b = create('B', a);
  steps(a, 'rate');
  const order: string[] = [];
  const publish = bus.publish.bind(bus);
  bus.publish = event => {
    publish(event);
    if (event.type === 'run.started' || event.type === 'run.completed') order.push(event.type + ':' + event.pointId);
  };
  await newRunner().maybeAutoAdvance(goalId);
  await until(() => status(b) === 'done', 'B to finish');

  const [resumed, failed] = runs(a);
  assert.equal(runs(a).length, 2);
  assert.deepEqual([failed.status, failed.error], ['failed', RATE_LIMIT]);
  assert.deepEqual([resumed.status, resumed.mode, resumed.sessionStrategy], ['done', 'resume', 'resume_self']);
  assert.equal(resumed.nativeSessionId, failed.nativeSessionId);
  assert.ok(resumed.compiledPrompt.startsWith(mark(failed)), resumed.compiledPrompt);
  assert.ok(Date.parse(resumed.startedAt) - Date.parse(failed.endedAt!) >= 40, 'the first resume waits its delay');
  // The session is continued, never replayed.
  const [fresh, again] = calls(a);
  assert.deepEqual([fresh.resume, again.resume, again.session], [false, true, 'session-' + a]);
  assert.match(fresh.prompt, /ORIGINAL BRIEF A/);
  assert.doesNotMatch(again.prompt, /ORIGINAL BRIEF/);
  assert.match(again.prompt, /continue from where it stopped/);
  assert.equal(calls(a).length, 2);
  // B waited for A: the Point stayed failed, and the Goal paused, until the resume was done.
  assert.deepEqual(order, [a, a, b].flatMap(id => ['run.started:' + id, 'run.completed:' + id]));
  assert.equal(status(a), 'done');
  assert.equal(store.getPoint(a)!.conclusion?.summary, 'done ' + a);
});

test('the third failure in a row stays failed, and a run by a person starts the count again', { timeout: 20000 }, async t => {
  const { goalId, create, steps, calls, runs, status, newRunner } = fixture(t);
  const a = create('A'), b = create('B', a);
  steps(a, 'rate', 'rate', 'rate');
  const runner = newRunner();
  await runner.maybeAutoAdvance(goalId);
  await until(() => runs(a).length === 3 && runs(a)[0].status === 'failed', 'three failed runs');
  await sleep(400);
  const [third, second, first] = runs(a);
  assert.equal(runs(a).length, 3, 'no third resume');
  assert.ok(second.compiledPrompt.startsWith(mark(first)) && third.compiledPrompt.startsWith(mark(second)));
  assert.ok(Date.parse(third.startedAt) - Date.parse(second.endedAt!) >= 80, 'the second resume waits longer');
  assert.equal(status(a), 'failed');
  assert.equal(runs(b).length, 0, 'the Goal stays paused');
  assert.deepEqual(await runner.maybeAutoAdvance(goalId), { startedRuns: [], pausedReason: 'failed' });

  // A person resumes it by hand. That run fails the same way, and is resumed automatically once more.
  steps(a, 'rate');
  await runner.startPointRun({ pointId: a, mode: 'resume' });
  await until(() => status(b) === 'done', 'B to finish');
  const [auto, manual] = runs(a);
  assert.equal(runs(a).length, 5);
  assert.doesNotMatch(manual.compiledPrompt, /trifold:auto-resume/);
  assert.equal(manual.status, 'failed');
  assert.ok(auto.compiledPrompt.startsWith(mark(manual)));
  assert.equal(auto.status, 'done');
  assert.equal(calls(a).length, 5);
});

test('a failed run is not resumed while work before it is being redone', { timeout: 20000 }, async t => {
  const { store, goalId, create, steps, runs, status, afterRun, newRunner } = fixture(t);
  const code = create('Code'), review = create('Review', code), publish = create('Publish', review);
  for (const id of [code, review]) store.updatePoint(id, { status: 'done' });
  steps(publish, 'rate');
  const runner = newRunner([40, 40]);
  afterRun(publish, () => store.updatePoint(code, { status: 'running' }));
  await runner.maybeAutoAdvance(goalId);
  await until(() => status(publish) === 'failed', 'the failure');
  await sleep(300);
  assert.deepEqual([runs(publish).length, status(publish)], [1, 'failed']);
  store.updatePoint(code, { status: 'done' });
  await runner.maybeAutoAdvance(goalId);
  await until(() => status(publish) === 'done', 'the resumed run');
  assert.equal(runs(publish).length, 2);
});

test('other errors, a missing session, a closed switch and Cursor are never resumed', { timeout: 20000 }, async t => {
  const { store, goalId, taskId, dir, create, steps, calls, runs, status, newRunner } = fixture(t);
  const runner = newRunner();
  for (const step of ['fatal', 'nosession']) {
    const a = create(step), b = create('after ' + step, a);
    steps(a, step);
    await runner.maybeAutoAdvance(goalId);
    await until(() => status(a) === 'failed', step + ' to fail');
    await sleep(300);
    assert.equal(runs(a).length, 1, step);
    assert.equal(runs(a)[0].nativeSessionId, step === 'fatal' ? 'session-' + a : null);
    assert.equal(runs(b).length, 0, 'the Goal pauses');
    assert.deepEqual(await runner.maybeAutoAdvance(goalId), { startedRuns: [], pausedReason: 'failed' });
    // Out of the way of the next case.
    store.deletePoint(b);
    store.deletePoint(a);
  }

  // The same failure in a Goal that is not unattended.
  store.updateGoal(goalId, { autoAdvance: false });
  const manual = create('manual');
  steps(manual, 'rate');
  await runner.startPointRun({ pointId: manual });
  await until(() => status(manual) === 'failed', 'manual run to fail');
  await runner.maybeAutoAdvance(goalId);
  await sleep(300);
  assert.equal(runs(manual).length, 1);
  store.deletePoint(manual);

  // Cursor stays fail-closed even with a session and a temporary error on record.
  store.updateGoal(goalId, { autoAdvance: true });
  const id = store.createPoint({ goalId, taskId, title: 'cursor', prompt: 'cursor', harness: 'cursor' }).point.id;
  const run = store.createRun({
    goalId, pointId: id, mode: 'fresh', harness: 'cursor', model: 'default', compiledPrompt: 'cursor',
    eventsPath: join(dir, 'runs', id, 'events.jsonl'), nativeSessionId: 'native-session',
  });
  store.updateRun(run.id, { status: 'failed', error: RATE_LIMIT, endedAt: new Date().toISOString() });
  store.updatePointRuntime(id, { status: 'failed', lastRunId: run.id, nativeSessionId: 'native-session' });
  assert.deepEqual(await runner.maybeAutoAdvance(goalId), { startedRuns: [], pausedReason: 'failed' });
  assert.deepEqual(runner.getResumingPointIds(goalId), []);
  await sleep(300);
  assert.equal(runs(id).length, 1, 'cursor');
  store.deletePoint(id);
  assert.equal(calls().length, 3);
});

test('a run past the time limit is ended with its whole process group, then resumed within the same budget', { timeout: 45000 }, async t => {
  const { store, dir, goalId, create, steps, calls, runs, status, newRunner } = fixture(t, [40]);
  // Long enough for a stub on a busy machine to open its session first: a run without one is not resumed.
  const limit = 4000;
  process.env.TRIFOLD_RUN_TIMEOUT_MS = String(limit);
  const a = create('A');
  steps(a, 'hang', 'hang');
  const runner = newRunner();
  await runner.maybeAutoAdvance(goalId);
  await until(() => runs(a).length === 2 && runs(a)[0].status === 'failed', () => 'both runs to time out: ' +
    JSON.stringify(runs(a).map(run => [run.status, run.error, run.nativeSessionId])), 20000);
  const [second, first] = runs(a);
  assert.deepEqual([first.error, second.error], ['Run timed out', 'Run timed out']);
  assert.ok(Date.parse(first.endedAt!) - Date.parse(first.startedAt) >= limit);
  assert.ok(second.compiledPrompt.startsWith(mark(first)));
  assert.equal(calls(a)[1].resume, true);
  // The tool child ignored SIGTERM and held no pipe: it goes with the group.
  const [leader, child] = readFileSync(join(dir, 'pids.' + a), 'utf8').split(' ').map(Number);
  await until(() => !alive(leader) && !alive(child), 'the timed-out group to exit', 3000);
  // One resume was allowed here, and the timeout used it.
  await sleep(300);
  assert.equal(runs(a).length, 2);
  assert.equal(status(a), 'failed');

  // A Goal a person is watching has no limit.
  store.updateGoal(goalId, { autoAdvance: false });
  const watched = create('Watched');
  steps(watched, 'wait');
  await runner.startPointRun({ pointId: watched });
  await sleep(limit + 300);
  assert.equal(status(watched), 'running');
  await runner.stopPointRun(watched);
  assert.deepEqual([runs(watched)[0].status, status(watched)], ['stopped', 'pending']);
});

test('turning autoAdvance off mid-run suppresses the unattended run timeout and turning it back on re-enables it', { timeout: 25000 }, async t => {
  const { store, goalId, create, steps, calls, runs, status, newRunner } = fixture(t, [40]);
  const limit = 1200;
  process.env.TRIFOLD_RUN_TIMEOUT_MS = String(limit);
  const p = create('Toggled');
  steps(p, 'wait', 'ok');
  const runner = newRunner();
  await runner.startPointRun({ pointId: p });
  await until(() => calls(p).length === 1, 'run to launch under autoAdvance');

  // Person turns autoAdvance off before the unattended time limit expires.
  store.updateGoal(goalId, { autoAdvance: false });
  await sleep(limit + 400);
  assert.equal(status(p), 'running');
  assert.equal(runs(p)[0].error, null);

  // Turning autoAdvance back on restores the unattended limit on the re-armed interval and resumes cleanly.
  store.updateGoal(goalId, { autoAdvance: true });
  await until(() => status(p) === 'done' && runs(p).length === 2, () => 're-armed timeout and auto-resume: ' +
    JSON.stringify(runs(p).map(run => [run.status, run.error])), 10000);
  const [resumed, timedOut] = runs(p);
  assert.deepEqual([timedOut.status, timedOut.error], ['failed', 'Run timed out']);
  assert.equal(resumed.status, 'done');
  assert.ok(resumed.compiledPrompt.startsWith(mark(timedOut)));
});

test('a Point a person stopped is not started again by a resume, auto-advance or a restart', { timeout: 20000 }, async t => {
  const { store, goalId, create, steps, calls, runs, status, newRunner } = fixture(t);
  const a = create('A'), other = create('Other');
  steps(a, 'wait');
  const runner = newRunner();
  assert.equal((await runner.maybeAutoAdvance(goalId)).startedRuns.length, 2);
  await until(() => status(other) === 'done' && calls(a).length === 1, 'the other Point to finish');
  await runner.stopPointRun(a);
  assert.deepEqual([runs(a)[0].status, status(a)], ['stopped', 'pending']);

  assert.deepEqual(await runner.maybeAutoAdvance(goalId), { startedRuns: [] });
  // A restart: the old server is gone and a new one starts on the same data.
  await runner.shutdown();
  assert.deepEqual(store.reconcileOrphanedRuns(), []);
  const restarted = newRunner();
  assert.deepEqual(await restarted.maybeAutoAdvance(goalId), { startedRuns: [] });
  await sleep(300);
  assert.equal(runs(a).length, 1);
  assert.equal(status(a), 'pending');

  // The person can still run it.
  assert.equal((await restarted.runReadyPoints({ goalId })).startedRuns.length, 1);
  await until(() => status(a) === 'done', 'A to finish');
});

test('stopping a Point that waits for its resume cancels it for good', { timeout: 20000 }, async t => {
  const { goalId, create, steps, runs, status, afterRun, newRunner } = fixture(t, [150, 150]);
  const a = create('A');
  steps(a, 'rate');
  const runner = newRunner();
  let stopped: Promise<unknown> | undefined;
  const waiting: string[][] = [];
  afterRun(a, () => {
    waiting.push(runner.getResumingPointIds(goalId));
    stopped = runner.stopPointRun(a);
    waiting.push(runner.getResumingPointIds(goalId));
  });
  await runner.maybeAutoAdvance(goalId);
  await until(() => Boolean(stopped), 'the stop');
  await stopped;
  assert.deepEqual(waiting, [[a], []]);
  assert.deepEqual([runs(a)[0].status, runs(a)[0].error, status(a)], ['stopped', RATE_LIMIT, 'failed']);
  await sleep(500);
  assert.equal(runs(a).length, 1);
  // Not after a restart either: the stop is on the run, not in memory.
  await runner.shutdown();
  const restarted = newRunner([20, 20]);
  assert.deepEqual(await restarted.maybeAutoAdvance(goalId), { startedRuns: [], pausedReason: 'failed' });
  await sleep(300);
  assert.equal(runs(a).length, 1);
  assert.equal(status(a), 'failed');
});

test('closing auto-advance cancels a waiting resume, and opening it again resumes', { timeout: 20000 }, async t => {
  const { store, goalId, create, steps, runs, status, afterRun, newRunner } = fixture(t, [150, 150]);
  const a = create('A');
  steps(a, 'rate');
  const runner = newRunner();
  let closed = false;
  afterRun(a, () => { store.updateGoal(goalId, { autoAdvance: false }); closed = true; });
  await runner.maybeAutoAdvance(goalId);
  await until(() => closed, 'the switch to close');
  await sleep(500);
  assert.equal(runs(a).length, 1);
  assert.equal(status(a), 'failed');

  store.updateGoal(goalId, { autoAdvance: true });
  await runner.maybeAutoAdvance(goalId);
  await until(() => status(a) === 'done', 'A to resume');
  assert.ok(runs(a)[0].compiledPrompt.startsWith(mark(runs(a)[1])));
});

test('a restart skips archived work and resumes only independent active work across a gate', async t => {
  const { store, goalId, taskId, create, calls, runs, status, newRunner, orphan } = fixture(t);
  const archived = create('Interrupted'), pending = create('Pending');
  orphan(archived, process.pid);
  store.updateTask(taskId, { archived: true });
  const active = store.createTask({ goalId, title: 'Active' });
  const add = (title: string, dependsOn: string[] = []) =>
    store.createPoint({ goalId, taskId: active.id, title, prompt: title, dependsOn }).point.id;
  const gate = add('Decision'), middle = add('Previous result', [gate]);
  store.updatePoint(middle, { status: 'done' });
  const blocked = add('Dependent', [middle]), free = add('Independent');
  store.updatePoint(gate, { status: 'needs_human' });
  const runner = newRunner();
  assert.deepEqual((await runner.maybeAutoAdvance(goalId)).startedRuns.map(r => r.pointId), [free]);
  assert.deepEqual(runner.getResumingPointIds(goalId), []);
  await until(() => status(free) === 'done', 'independent work to finish');
  assert.deepEqual([status(archived), status(pending), status(blocked)], ['failed', 'pending', 'pending']);
  assert.equal(runs(archived).length, 1);
  assert.deepEqual(calls().map(c => c.point), [free]);
});

test('archiving a Task while waiting prevents the scheduled resume', async t => {
  const { store, goalId, taskId, create, steps, runs, afterRun, newRunner } = fixture(t, [150, 150]);
  const point = create('Retry');
  steps(point, 'rate');
  const runner = newRunner();
  let archived = false;
  afterRun(point, () => {
    assert.deepEqual(runner.getResumingPointIds(goalId), [point]);
    store.updateTask(taskId, { archived: true });
    archived = true;
  });
  await runner.maybeAutoAdvance(goalId);
  await until(() => archived, 'Task archive');
  assert.deepEqual(runner.getResumingPointIds(goalId), []);
  await sleep(350);
  assert.equal(runs(point).length, 1);

  await runner.stopPointRun(point);
  assert.equal(runs(point)[0].status, 'stopped');
  store.updateTask(taskId, { archived: false });
  const restarted = newRunner();
  await restarted.maybeAutoAdvance(goalId);
  assert.deepEqual(restarted.getResumingPointIds(goalId), []);
  await sleep(350);
  assert.equal(runs(point).length, 1);
});

test('archiving the Goal cancels a waiting resume', { timeout: 20000 }, async t => {
  const { store, bus, goalId, create, steps, runs, status, afterRun, newRunner } = fixture(t, [1000, 1000]);
  const a = create('A');
  steps(a, 'rate');
  const runner = newRunner();
  const server = createServer().listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const apiUrl = 'http://127.0.0.1:' + address.port;
  server.on('request', createRequestHandler({ store, runner, eventBus: bus, apiUrl, staticDir: store.dataDir }));
  let archived: Promise<Response> | undefined;
  afterRun(a, () => {
    archived = fetch(apiUrl + '/api/goals/' + goalId, { method: 'PATCH', body: JSON.stringify({ archived: true }) });
  });
  await runner.maybeAutoAdvance(goalId);
  await until(() => Boolean(archived), 'the archive request');
  assert.equal((await archived!).status, 200);
  assert.ok(Date.now() - Date.parse(runs(a)[0].endedAt!) < 1000, 'archived while the resume was still waiting');
  assert.deepEqual([store.getGoal(goalId)!.archived, store.getGoal(goalId)!.autoAdvance], [true, false]);
  await sleep(1500);
  assert.equal(runs(a).length, 1);
  assert.equal(status(a), 'failed');
});

test('shutting down cancels a waiting resume', { timeout: 20000 }, async t => {
  const { goalId, create, steps, runs, status, afterRun, newRunner } = fixture(t, [150, 150]);
  const a = create('A');
  steps(a, 'rate');
  const runner = newRunner();
  let down: Promise<void> | undefined;
  afterRun(a, () => { down = runner.shutdown(); });
  await runner.maybeAutoAdvance(goalId);
  await until(() => Boolean(down), 'the shutdown');
  await down;
  await sleep(500);
  assert.equal(runs(a).length, 1);
  assert.equal(status(a), 'failed');
  assert.deepEqual(await runner.maybeAutoAdvance(goalId), { startedRuns: [] });
});

for (const kept of [false, true]) {
  test(`a backend reload hands a waiting resume to the ${kept ? 'retained' : 'new'} server`, { timeout: 20000 }, async t => {
    const { goalId, create, steps, runs, status, afterRun, newRunner } = fixture(t, [150, 150]);
    const a = create('A');
    steps(a, 'rate');
    const runner = newRunner();
    let waiting: string[] | undefined;
    afterRun(a, () => { void runner.drainForReload(); waiting = runner.getDeferredGoalIds(); });
    await runner.maybeAutoAdvance(goalId);
    await until(() => Boolean(waiting), 'the drain');
    assert.deepEqual(waiting, [goalId], 'handed over before it is due');
    await sleep(500);
    assert.equal(runs(a).length, 1, 'nothing starts during the drain');
    assert.deepEqual(runner.getDeferredGoalIds(), [goalId], 'and after');
    if (!kept) await runner.shutdown();
    (kept ? runner : newRunner()).resumeAfterReload([goalId]);
    await until(() => status(a) === 'done', 'A to resume');
    assert.equal(runs(a).length, 2);
    assert.ok(runs(a)[0].compiledPrompt.startsWith(mark(runs(a)[1])));
  });
}

test('a run by a person replaces a waiting resume', { timeout: 20000 }, async t => {
  const { goalId, create, steps, calls, runs, status, afterRun, newRunner } = fixture(t, [150, 150]);
  const a = create('A');
  steps(a, 'rate');
  const runner = newRunner();
  let rerun: Promise<unknown> | undefined;
  afterRun(a, () => { rerun = runner.startPointRun({ pointId: a, mode: 'resume' }); });
  await runner.maybeAutoAdvance(goalId);
  await until(() => Boolean(rerun), 'the manual run');
  await rerun;
  await until(() => status(a) === 'done', 'A to finish');
  await sleep(500);
  assert.equal(runs(a).length, 2);
  assert.doesNotMatch(runs(a)[0].compiledPrompt, /trifold:auto-resume/);
  assert.equal(calls(a).length, 2);
});

test('only a process group that is certainly gone counts as exited', async t => {
  const { sleeper } = fixture(t);
  const startedAt = new Date().toISOString();
  const child = await sleeper();
  assert.equal(workerExited({ pid: child.pid!, startedAt }), false, 'a live group');
  assert.equal(workerExited({ pid: null, startedAt }), false, 'no recorded process');
  // Process 1 leads a group this user may not signal, and -1 would address every process.
  assert.equal(workerExited({ pid: 1, startedAt }), false, 'never probe process 1');
  process.kill(-child.pid!, 'SIGKILL');
  await once(child, 'exit');
  assert.equal(workerExited({ pid: child.pid!, startedAt }), true, 'the group is gone');
  // A run from before this machine booted cannot have a live worker. Some sandboxes hide the boot time.
  let booted: number | undefined;
  try { booted = Date.now() - uptime() * 1000; } catch { /* unknown */ }
  if (booted !== undefined) {
    assert.equal(workerExited({ pid: process.pid, startedAt: new Date(booted - 60_000).toISOString() }), true);
  }
});

test('after a crash, a restart resumes the interrupted Point and carries on with what is ready', { timeout: 20000 }, async t => {
  const { goalId, create, calls, runs, status, newRunner, sleeper, orphan } = fixture(t);
  const a = create('A'), b = create('B', a), free = create('Free');
  // The old worker died with its server.
  const old = await sleeper();
  process.kill(-old.pid!, 'SIGKILL');
  await once(old, 'exit');
  const interrupted = orphan(a, old.pid!);

  const restarted = newRunner();
  // What the server does once it listens.
  assert.deepEqual(await restarted.maybeAutoAdvance(goalId), { startedRuns: [], pausedReason: 'failed' });
  await until(() => status(b) === 'done' && status(free) === 'done', 'the Goal to finish');
  const [resumed, first] = runs(a);
  assert.equal(first.id, interrupted);
  assert.equal(runs(a).length, 2);
  assert.ok(resumed.compiledPrompt.startsWith(`[trifold:auto-resume parent=${interrupted}]\n`));
  assert.ok(Date.parse(resumed.startedAt) - Date.parse(first.endedAt!) >= 40);
  assert.deepEqual(calls(a).map(call => [call.resume, call.session]), [[true, 'session-' + a]]);
  assert.doesNotMatch(calls(a)[0].prompt, /ORIGINAL BRIEF/);
});

test('a Point whose old worker may still be running stays failed', { timeout: 20000 }, async t => {
  const { goalId, create, calls, runs, status, newRunner, sleeper, orphan } = fixture(t);
  const a = create('A'), b = create('B', a);
  const old = await sleeper();
  orphan(a, old.pid!);
  const restarted = newRunner();
  await restarted.maybeAutoAdvance(goalId);
  await sleep(500);
  assert.equal(runs(a).length, 1);
  assert.equal(status(a), 'failed');
  assert.equal(calls().length, 0, 'no second process');
  assert.equal(alive(old.pid!), true, 'the old worker is never signalled');
  assert.equal(runs(b).length, 0);

  // Once it is gone, the next look at the Goal resumes the Point.
  process.kill(-old.pid!, 'SIGKILL');
  await once(old, 'exit');
  await restarted.maybeAutoAdvance(goalId);
  await until(() => status(b) === 'done', 'the Goal to finish');
  assert.equal(runs(a).length, 2);
});

test('a clean shutdown interrupts unattended runs for the restart to resume; other Goals stay stopped', { timeout: 20000 }, async t => {
  const { store, dir, goalId, create, steps, calls, runs, status, newRunner } = fixture(t);
  const a = create('A'), b = create('B', a);
  const stoppedByPerson = create('Stopped');
  const watchedGoal = store.createGoal({ title: 'Watched', cwd: dir }).id;
  const watched = store.createPoint({
    goalId: watchedGoal, taskId: store.createTask({ goalId: watchedGoal, title: 'Task' }).id, title: 'W', prompt: 'W',
  }).point.id;
  for (const id of [a, stoppedByPerson, watched]) steps(id, 'wait');
  const runner = newRunner();
  await runner.maybeAutoAdvance(goalId);
  await runner.startPointRun({ pointId: watched });
  await until(() => calls().length === 3, 'three workers');
  const pids = calls().map(call => call.pid);
  // A stop by a person that the shutdown overtakes is still a stop.
  const stop = runner.stopPointRun(stoppedByPerson);
  await runner.shutdown();
  await stop;
  for (const pid of pids) assert.equal(alive(pid), false);
  assert.deepEqual([runs(a)[0].status, status(a)], ['interrupted', 'failed']);
  assert.deepEqual([runs(stoppedByPerson)[0].status, status(stoppedByPerson)], ['stopped', 'pending']);
  assert.deepEqual([runs(watched)[0].status, status(watched)], ['stopped', 'pending']);

  assert.deepEqual(store.reconcileOrphanedRuns(), []);
  const restarted = newRunner();
  await restarted.maybeAutoAdvance(goalId);
  await until(() => status(b) === 'done', 'the Goal to finish');
  assert.ok(runs(a)[0].compiledPrompt.startsWith(mark(runs(a)[1])));
  assert.deepEqual(calls(a).map(call => call.resume), [false, true]);
  await sleep(200);
  assert.equal(runs(stoppedByPerson).length, 1);
  assert.equal(runs(watched).length, 1);
});

test('a clean shutdown without a session leaves DSH for a person, and always leaves Cursor for a person', { timeout: 20000 }, async t => {
  for (const harness of ['dsh', 'cursor'] as const) await t.test(harness, async t => {
    const { store, dir, goalId, create, runs, status, newRunner } = fixture(t);
    const bin = join(dir, harness), started = join(dir, 'started');
    writeFileSync(bin, `#!/usr/bin/env node
if (process.argv.includes('--version')) console.log('0.3.0-rc.2');
else if (process.argv.includes('--help')) console.log('Cursor Agent stream-json --print --output-format --sandbox --mode --resume');
else {
  if (${JSON.stringify(harness)} === 'cursor') console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cursor-chat-1' }));
  require('node:fs').writeFileSync(${JSON.stringify(started)}, '');
  setInterval(() => {}, 1000);
}
`, { mode: 0o755 });
    const key = harness === 'dsh' ? 'TRIFOLD_DSH_BIN' : 'TRIFOLD_CURSOR_BIN';
    const previous = process.env[key];
    process.env[key] = bin;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    const a = create('A');
    store.updatePoint(a, { harness });

    const runner = newRunner();
    await runner.maybeAutoAdvance(goalId);
    await until(() => existsSync(started), 'the worker to start');
    await runner.shutdown();
    assert.deepEqual([runs(a)[0].status, status(a)], ['interrupted', 'failed']);

    const restarted = newRunner();
    assert.deepEqual(await restarted.maybeAutoAdvance(goalId), { startedRuns: [], pausedReason: 'failed' });
    assert.deepEqual(restarted.getResumingPointIds(goalId), []);
    assert.equal(runs(a).length, 1);

    // A person can still start it again.
    await restarted.startPointRun({ pointId: a });
    assert.equal(runs(a).length, 2);
  });
});

test('DSH resumes unattended after transient errors, timeouts, clean shutdowns and crashes, while rejecting permanent errors', { timeout: 40000 }, async t => {
  const { store, dir, goalId, create, steps, calls, runs, status, newRunner, sleeper } = fixture(t);
  const dshBin = join(dir, 'dsh');
  writeFileSync(dshBin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.3.0-rc.2'); process.exit(0); }
const dir = process.env.STUB_DIR, point = process.env.TRIFOLD_POINT_ID;
const idx = args.indexOf('--session-id');
const resume = idx >= 0;
const session = resume ? args[idx + 1] : 'dsh-session-' + point;
const file = dir + '/steps.' + point;
const list = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\\n').filter(Boolean) : [];
const step = list.shift() ?? 'ok';
fs.writeFileSync(file, list.join('\\n'));
const out = row => console.log(JSON.stringify(row));
let prompt = '';
process.stdin.on('data', chunk => { prompt += chunk; }).on('end', () => {
  out({ type: 'session', sessionId: session, cwd: process.cwd() });
  fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ point, resume, session, step, pid: process.pid, prompt }) + '\\n');
  if (step === 'ok') {
    out({ type: 'final', sessionId: session, reason: { kind: 'completed' }, text: 'dsh done ' + point });
    return;
  }
  if (step === 'server500') {
    out({ type: 'final', sessionId: session, reason: { kind: 'error', error: { code: 'SERVER', message: 'Upstream failure', status: 500 } }, text: '' });
    process.exit(1);
  }
  if (step === 'quota') {
    out({ type: 'final', sessionId: session, reason: { kind: 'error', error: { code: 'QUOTA', message: 'Quota exceeded', status: 429 } }, text: '' });
    process.exit(1);
  }
  if (step === 'warn_nofinal_exit0' || step === 'warn_nofinal_sigkill') {
    console.error('[mcp] docs server: fetch failed, continuing without it');
    if (step === 'warn_nofinal_sigkill') process.kill(process.pid, 'SIGKILL');
    process.exit(0);
  }
  if (step === 'wait') {
    // Mirror real DSH: SIGTERM triggers graceful exit(0) without a final frame.
    process.on('SIGTERM', () => {
      out({ type: 'error', message: 'session "' + session + '": flush on a closed handle' });
      process.exit(0);
    });
    setInterval(() => {}, 1000);
  }
});
`, { mode: 0o755 });
  const prevDsh = process.env.TRIFOLD_DSH_BIN;
  process.env.TRIFOLD_DSH_BIN = dshBin;
  t.after(() => { if (prevDsh === undefined) delete process.env.TRIFOLD_DSH_BIN; else process.env.TRIFOLD_DSH_BIN = prevDsh; });

  const makeDsh = (title: string, ...dependsOn: string[]) => {
    const id = create(title, ...dependsOn);
    store.updatePoint(id, { harness: 'dsh' });
    return id;
  };

  // 1. Transient SERVER: 500 resumes via --session-id, then downstream finishes.
  const a = makeDsh('DSH transient'), b = makeDsh('DSH next', a);
  steps(a, 'server500');
  const runner = newRunner();
  await runner.maybeAutoAdvance(goalId);
  await until(() => status(b) === 'done', 'DSH downstream B to finish');
  const [resumedA, failedA] = runs(a);
  assert.deepEqual([failedA.status, failedA.error], ['failed', 'dsh: SERVER: Upstream failure']);
  assert.deepEqual([resumedA.status, resumedA.mode, resumedA.sessionStrategy], ['done', 'resume', 'resume_self']);
  assert.equal(resumedA.nativeSessionId, 'dsh-session-' + a);
  assert.ok(resumedA.compiledPrompt.startsWith(mark(failedA)));
  assert.deepEqual(calls(a).map(c => [c.resume, c.session]), [[false, 'dsh-session-' + a], [true, 'dsh-session-' + a]]);
  assert.doesNotMatch(calls(a)[1].prompt, /ORIGINAL BRIEF/);

  // 2. Permanent QUOTA error (even with HTTP 429) stays failed and is never resumed.
  const q = makeDsh('DSH quota');
  steps(q, 'quota');
  await runner.maybeAutoAdvance(goalId);
  await until(() => status(q) === 'failed', 'DSH quota to fail');
  await sleep(300);
  assert.equal(runs(q).length, 1);
  assert.equal(runs(q)[0].error, 'dsh: QUOTA: Quota exceeded');
  store.deletePoint(q);

  // 2b. Missing final with unrelated stderr warning (exit 0 or SIGKILL) keeps Missing completed DSH final and never auto-resumes.
  for (const mode of ['warn_nofinal_exit0', 'warn_nofinal_sigkill'] as const) {
    const w = makeDsh('DSH ' + mode);
    steps(w, mode);
    await runner.maybeAutoAdvance(goalId);
    await until(() => status(w) === 'failed', mode + ' to fail');
    await sleep(300);
    assert.equal(runs(w).length, 1, mode + ' must not trigger paid resumes');
    assert.equal(runs(w)[0].error, 'Missing completed DSH final\n[mcp] docs server: fetch failed, continuing without it');
    assert.equal(isTransientFailure(runs(w)[0].error), false);
    store.deletePoint(w);
  }

  // 3. Timeout ends DSH (which exits 0 on SIGTERM) with 'Run timed out' and auto-resumes via --session-id.
  process.env.TRIFOLD_RUN_TIMEOUT_MS = '1200';
  const to = makeDsh('DSH timeout');
  steps(to, 'wait');
  await runner.maybeAutoAdvance(goalId);
  await until(() => status(to) === 'done', 'DSH timeout to auto-resume and finish', 15000);
  process.env.TRIFOLD_RUN_TIMEOUT_MS = '';
  const [toResumed, toTimedOut] = runs(to);
  assert.deepEqual([toTimedOut.status, toTimedOut.error], ['failed', 'Run timed out']);
  assert.equal(toResumed.status, 'done');
  assert.ok(toResumed.compiledPrompt.startsWith(mark(toTimedOut)));
  assert.equal(calls(to)[1].resume, true);

  // 4. Clean shutdown interrupts live DSH run with a session; restart resumes it automatically.
  const sd = makeDsh('DSH shutdown');
  steps(sd, 'wait');
  await runner.maybeAutoAdvance(goalId);
  await until(() => calls(sd).length === 1, 'DSH shutdown worker to open session');
  await runner.shutdown();
  assert.deepEqual([runs(sd)[0].status, status(sd)], ['interrupted', 'failed']);
  const restarted = newRunner();
  await restarted.maybeAutoAdvance(goalId);
  await until(() => status(sd) === 'done', 'DSH shutdown run to auto-resume');
  assert.deepEqual(calls(sd).map(c => [c.resume, c.session]), [[false, 'dsh-session-' + sd], [true, 'dsh-session-' + sd]]);

  // 5. Crash (orphaned run whose old worker exited) resumes DSH automatically.
  const cr = makeDsh('DSH crash');
  const old = await sleeper();
  process.kill(-old.pid!, 'SIGKILL');
  await once(old, 'exit');
  const orphanRun = store.createRun({
    goalId, pointId: cr, mode: 'fresh', sessionStrategy: 'fresh', harness: 'dsh', model: 'default',
    compiledPrompt: 'ORIGINAL BRIEF', eventsPath: join(dir, 'runs', cr, 'events.jsonl'),
  });
  store.updateRun(orphanRun.id, { pid: old.pid!, nativeSessionId: 'dsh-session-' + cr });
  store.updatePointRuntime(cr, { status: 'running', activeRunId: orphanRun.id, nativeSessionId: 'dsh-session-' + cr });
  assert.deepEqual(store.reconcileOrphanedRuns(), [orphanRun.id]);
  await restarted.maybeAutoAdvance(goalId);
  await until(() => status(cr) === 'done', 'DSH crashed run to auto-resume');
  assert.deepEqual(calls(cr).map(c => [c.resume, c.session]), [[true, 'dsh-session-' + cr]]);
});

test('Cursor preserves real stderr failure text instead of masking it with Missing completed final, and stays fail-closed', { timeout: 20000 }, async t => {
  const { store, dir, goalId, create, runs, status, newRunner } = fixture(t);
  const cursorBin = join(dir, 'cursor-agent');
  writeFileSync(cursorBin, `#!/usr/bin/env node
if (process.argv.includes('--help')) {
  console.log('Cursor Agent stream-json --print --output-format --sandbox --mode --resume');
  process.exit(0);
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cursor-chat-err' }));
console.error('RetriableError: [resource_exhausted] Rate limit exceeded');
process.exit(1);
`, { mode: 0o755 });
  const prevCursor = process.env.TRIFOLD_CURSOR_BIN;
  process.env.TRIFOLD_CURSOR_BIN = cursorBin;
  t.after(() => { if (prevCursor === undefined) delete process.env.TRIFOLD_CURSOR_BIN; else process.env.TRIFOLD_CURSOR_BIN = prevCursor; });

  const a = create('Cursor 429');
  store.updatePoint(a, { harness: 'cursor' });
  const runner = newRunner();
  await runner.maybeAutoAdvance(goalId);
  await until(() => status(a) === 'failed', 'Cursor run to fail');
  await sleep(300);
  assert.equal(runs(a).length, 1, 'Cursor is not resumed unattended');
  assert.equal(runs(a)[0].error, 'RetriableError: [resource_exhausted] Rate limit exceeded');
  assert.equal(isTransientFailure(runs(a)[0].error), true);
  assert.deepEqual(runner.getResumingPointIds(goalId), []);
});

test('after a crash, what builds on an early commit waits until that old worker is gone', { timeout: 20000 }, async t => {
  const { goalId, create, calls, runs, status, newRunner, sleeper, orphan } = fixture(t);
  const a = create('A'), b = create('B', a);
  // A committed early, then the server died: the Point is done and its worker lives on.
  const old = await sleeper();
  orphan(a, old.pid!, true);
  const restarted = newRunner();
  assert.deepEqual(await restarted.maybeAutoAdvance(goalId), { startedRuns: [] });
  await sleep(300);
  assert.equal(runs(b).length, 0, 'B must not continue a session its old worker may still write');
  assert.equal(alive(old.pid!), true, 'the old worker is never signalled');

  process.kill(-old.pid!, 'SIGKILL');
  await once(old, 'exit');
  await restarted.maybeAutoAdvance(goalId);
  await until(() => status(b) === 'done', 'B to finish');
  assert.deepEqual(calls(b).map(call => [call.resume, call.session]), [[true, 'session-' + a]]);
});

test('a stop while the server shuts down still cancels the waiting resume for good', { timeout: 20000 }, async t => {
  const { goalId, create, steps, calls, runs, status, afterRun, newRunner } = fixture(t, [400, 400]);
  const a = create('A'), b = create('B');
  steps(a, 'rate');
  steps(b, 'wait');
  const runner = newRunner();
  let failed = false;
  afterRun(a, () => { failed = true; });
  await runner.maybeAutoAdvance(goalId);
  await until(() => failed && calls(b).length === 1, 'A to wait for its resume while B runs');
  // The shutdown has dropped its timers and waits for B when the stop arrives.
  const shutdown = runner.shutdown();
  await runner.stopPointRun(a);
  await shutdown;
  assert.deepEqual([runs(a)[0].status, status(a)], ['stopped', 'failed']);

  const restarted = newRunner([20, 20]);
  await restarted.maybeAutoAdvance(goalId);
  await until(() => status(b) === 'done', 'B to be resumed');
  await sleep(300);
  assert.equal(runs(a).length, 1);
  assert.equal(status(a), 'failed');
});

test('a stop after a resume was held back for a live old worker still cancels it', { timeout: 20000 }, async t => {
  const { goalId, create, calls, runs, status, newRunner, sleeper, orphan } = fixture(t);
  const a = create('A');
  const old = await sleeper();
  orphan(a, old.pid!);
  const restarted = newRunner();
  await restarted.maybeAutoAdvance(goalId);
  // The resume came due and was refused, so no timer is left.
  await sleep(300);
  assert.equal(runs(a).length, 1);
  await restarted.stopPointRun(a);
  assert.deepEqual([runs(a)[0].status, status(a)], ['stopped', 'failed']);

  process.kill(-old.pid!, 'SIGKILL');
  await once(old, 'exit');
  assert.deepEqual(await restarted.maybeAutoAdvance(goalId), { startedRuns: [], pausedReason: 'failed' });
  await sleep(300);
  assert.equal(runs(a).length, 1);
  assert.equal(calls().length, 0);
});

// Isolate the timers: a faster second worker could otherwise resume before the first turned automation off.
for (const lapsed of [false, true]) {
  const when = lapsed ? 'after the resume lapsed' : 'while the resume waits';
  test(`a stop while auto-advance is off still holds when turned on again: ${when}`, { timeout: 20000 }, async t => {
    const { store, goalId, create, steps, runs, status, afterRun, newRunner } = fixture(t);
    const point = create('Stopped ' + when);
    steps(point, 'rate');
    const runner = newRunner();
    let stopped: Promise<unknown> | undefined;
    afterRun(point, () => {
      store.updateGoal(goalId, { autoAdvance: false });
      stopped = lapsed ? sleep(300).then(() => runner.stopPointRun(point)) : runner.stopPointRun(point);
    });
    await runner.maybeAutoAdvance(goalId);
    await until(() => Boolean(stopped), 'the switch to close');
    await stopped;
    assert.equal(status(point), 'failed');

    store.updateGoal(goalId, { autoAdvance: true });
    assert.deepEqual(await runner.maybeAutoAdvance(goalId), { startedRuns: [], pausedReason: 'failed' });
    await sleep(300);
    assert.deepEqual(runs(point).map(run => [run.status, run.error]), [['stopped', RATE_LIMIT]]);
    assert.equal(status(point), 'failed');
  });
}

test('a Point only the server stopped is dispatched once auto-advance is on; one a person stopped is not', { timeout: 20000 }, async t => {
  const { store, goalId, create, steps, calls, runs, status, newRunner } = fixture(t);
  store.updateGoal(goalId, { autoAdvance: false });
  const a = create('Stopped by the exit'), b = create('Stopped by a person');
  steps(a, 'wait');
  steps(b, 'wait');
  const runner = newRunner();
  await runner.startPointRun({ pointId: a });
  await runner.startPointRun({ pointId: b });
  await until(() => calls().length === 2, 'both workers');
  await runner.stopPointRun(b);
  await runner.shutdown();
  for (const id of [a, b]) assert.deepEqual([runs(id)[0].status, status(id)], ['stopped', 'pending']);

  store.updateGoal(goalId, { autoAdvance: true });
  const restarted = newRunner();
  assert.deepEqual((await restarted.maybeAutoAdvance(goalId)).startedRuns.map(run => run.pointId), [a]);
  await until(() => status(a) === 'done', 'A to finish');
  await sleep(200);
  assert.deepEqual([runs(b).length, status(b)], [1, 'pending']);
});

test('other ready Points start as soon as a resume is running, not when it ends', { timeout: 20000 }, async t => {
  const { goalId, create, steps, status, newRunner } = fixture(t, [200, 200]);
  const a = create('A');
  steps(a, 'rate', 'wait');
  const runner = newRunner();
  await runner.maybeAutoAdvance(goalId);
  await until(() => status(a) === 'failed', 'A to wait for its resume');
  const b = create('B');
  await until(() => status(b) === 'done', 'B to finish while A is still running');
  assert.equal(status(a), 'running');
});

test('a Goal description changed while a Point waits reaches the resumed session', { timeout: 20000 }, async t => {
  const { store, goalId, create, steps, calls, status, afterRun, newRunner } = fixture(t, [150, 150]);
  const a = create('A');
  steps(a, 'rate');
  let waiting: string | undefined;
  afterRun(a, () => {
    // What PATCH /api/goals/:id does.
    store.updateGoal(goalId, { description: 'NEW REQUIREMENT' });
    propagateGoalStale(store, goalId, GOAL_DESCRIPTION_CHANGED);
    waiting = status(a);
  });
  await newRunner().maybeAutoAdvance(goalId);
  await until(() => status(a) === 'done', 'A to finish');
  assert.equal(waiting, 'failed', 'the change leaves the waiting Point as it was');
  const [, resumed] = calls(a);
  assert.equal(resumed.resume, true);
  assert.match(resumed.prompt, /NEW REQUIREMENT/);
  assert.equal(store.getPoint(a)!.staleReason, null);
});

test('the real server dispatches unattended Goals when it starts, and schedules the resume of what its exit interrupted', { timeout: 40000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-recovery-server-'));
  const stub = join(dir, 'stub');
  writeFileSync(stub, stubSource, { mode: 0o755 });
  const seed = new TrifoldStore(dir);
  const goalId = seed.createGoal({ title: 'Goal', cwd: dir }).id;
  seed.updateGoal(goalId, { autoAdvance: true });
  const pointId = seed.createPoint({
    goalId, taskId: seed.createTask({ goalId, title: 'Task' }).id, title: 'A', prompt: 'A',
  }).point.id;
  seed.close();
  writeFileSync(join(dir, 'steps.' + pointId), 'wait');
  const port = await new Promise<number>(resolve => {
    const probe = createTcpServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
  const servers: ReturnType<typeof spawn>[] = [];
  // Every harness is the stub: a real CLI probed with this HOME outlives the server and writes into the directory being removed.
  const launch = () => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'server/src/index.ts'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: dir, CODEX_HOME: '', TRIFOLD_DATA_DIR: dir, TRIFOLD_HOST: '127.0.0.1', TRIFOLD_PORT: String(port),
        TRIFOLD_CODEX_BIN: stub, TRIFOLD_AGY_BIN: stub, TRIFOLD_CLAUDE_BIN: stub, TRIFOLD_DSH_BIN: stub,
        TRIFOLD_CURSOR_BIN: stub, STUB_DIR: dir,
        TRIFOLD_RUN_TIMEOUT_MS: '' },
    });
    servers.push(child);
    let text = '';
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', chunk => { text += chunk; });
    return { child, log: () => text };
  };
  const callLog = join(dir, 'calls.jsonl');
  const calls = () => existsSync(callLog) ? readFileSync(callLog, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line) as Call) : [];
  const inspect = () => {
    const store = new TrifoldStore(dir);
    try { return { point: store.getPoint(pointId)!, runs: store.listRunsForPoint(pointId) }; }
    finally { store.close(); }
  };
  t.after(() => {
    for (const child of servers) child.kill('SIGKILL');
    for (const call of calls()) try { process.kill(-call.pid, 'SIGKILL'); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  });

  // Nobody asks for the run: the Goal is unattended and the Point is ready.
  const first = launch();
  await until(() => calls().length === 1, 'the Point to be dispatched at startup\n' + first.log());
  first.child.kill('SIGTERM');
  const [code] = await once(first.child, 'exit');
  assert.equal(code, 0, first.log());
  assert.equal(alive(calls()[0].pid), false);
  let { point, runs } = inspect();
  assert.deepEqual([runs[0].status, point.status, point.activeRunId], ['interrupted', 'failed', null]);
  assert.equal(runs[0].nativeSessionId, 'session-' + pointId);

  // The restart waits out the first delay, counted from when that run ended, before it resumes. It starts nothing else.
  const second = launch();
  await until(() => second.log().includes('automatic resume 1/2 in'), 'the resume to be scheduled\n' + second.log());
  assert.match(second.log(), new RegExp(`point ${pointId}: run ${runs[0].id} ended early; automatic resume 1/2 in ([1-5]?\\d|60)s`));
  second.child.kill('SIGTERM');
  assert.equal((await once(second.child, 'exit'))[0], 0, second.log());
  ({ point, runs } = inspect());
  assert.equal(runs.length, 1);
  assert.equal(point.status, 'failed');
  assert.equal(calls().length, 1);
});
