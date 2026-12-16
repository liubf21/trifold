import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { HARNESSES } from '../shared/types.ts';
import { planPointContext } from '../server/src/core/context-compiler.ts';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { HarnessRunner } from '../server/src/harnesses/runner.ts';
import { parseNativeTranscript } from '../server/src/harnesses/parsers.ts';
import { defaultModelLabel, getHarnessShortName } from '../web/src/lib/layout.ts';

test('CLI help and MCP spawn-point advertise every native harness', () => {
  const cli = join(import.meta.dirname, '../bin/trifold.mjs');
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.ok(help.includes('--harness ' + HARNESSES.join('|')));
  const reply = execFileSync(process.execPath, [cli, 'mcp'], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n', encoding: 'utf8',
  });
  const spawn = JSON.parse(reply).result.tools.find((tool: { name: string }) => tool.name === 'trifold_spawn_point');
  assert.deepEqual(spawn.inputSchema.properties.harness.enum, HARNESSES);
});

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'trifold-dsh-'));
  const store = new TrifoldStore(home);
  const bin = join(home, 'dsh');
  const env = { ...process.env };
  delete process.env.STUB_CASE;
  delete process.env.STUB_VERSION;
  const root = join(home, 'profile');
  Object.assign(process.env, { HOME: home, DSH_HOME: root, CODEX_HOME: '', TRIFOLD_DATA_DIR: home });
  for (const kind of HARNESSES) process.env['TRIFOLD_' + kind.toUpperCase() + '_BIN'] = bin;
  const goal = store.createGoal({ title: 'Study', cwd: home });
  const goalId = goal.id;
  const task = store.createTask({ goalId, title: 'Review' });
  const create = (...dependsOn: string[]) => store.createPoint({
    goalId, taskId: task.id, title: 'DSH', prompt: 'Inspect 中文', harness: 'dsh', dependsOn,
  }).point;
  const bus = new TrifoldEventBus();
  const runner = new HarnessRunner({ store, eventBus: bus, apiUrl: 'http://127.0.0.1:1', cliPath: join(home, 'cli') });
  t.after(async () => {
    await runner.shutdown();
    store.close();
    process.env = env;
    rmSync(home, { recursive: true, force: true });
  });
  const run = async (pointId: string, options: Partial<Parameters<HarnessRunner['startPointRun']>[0]> = {}) => {
    const publish = bus.publish.bind(bus);
    const done = new Promise<void>(resolve => {
      bus.publish = event => {
        publish(event);
        if (event.type === 'run.completed' && event.pointId === pointId) resolve();
      };
    });
    try {
      const { run } = await runner.startPointRun({ pointId, ...options });
      await done;
      return store.getRun(run.id)!;
    } finally { bus.publish = publish; }
  };
  const log = join(home, 'launch');
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2), env = process.env;
if (args[0] === '--version') { console.log(env.STUB_VERSION || '0.2.2-rc.1'); process.exit(0); }
if (!args.includes('headless')) process.exit(2);
const flag = name => args[args.indexOf(name) + 1];
const prompt = fs.readFileSync(0, 'utf8');
const patch = fs.readFileSync(flag('--patch'), 'utf8');
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({args, prompt, patch, mode: env.DSH_TELEMETRY_MODE,
  trifold: Object.keys(env).filter(k => k.startsWith('TRIFOLD_'))}));
const emit = row => console.log(JSON.stringify(row));
const sessionId = args.includes('--session-id') ? flag('--session-id') : 'session-' + env.TRIFOLD_RUN_ID;
const test = env.STUB_CASE;
if (test === 'driver') { emit({type:'error', message:'bad driver'}); process.exit(1); }
if (test === 'compact') {
  const dir = require('node:path').join(env.DSH_HOME, 'sessions', 'project', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const rows = [{type:'session', version:4, id:sessionId, cwd:process.cwd(), createdAt:Date.now(),
    isSeeded:false, delegationDepth:0}, ...${JSON.stringify(compact)}];
  fs.writeFileSync(dir + '/session.v4.jsonl.zstd',
    require('node:zlib').zstdCompressSync(rows.map(r => JSON.stringify(r)).join('\\n')));
}
emit({type:'session', sessionId, cwd: process.cwd()});
emit({type:'thinking', text:'Plan'});
emit({type:'tool_call', callId:'1', tool:'bash', input:{command:'pwd'}});
emit({type:'tool_result', callId:'1', status:'error', result:'denied'});
emit({type:'text', text:'intermediate'});
emit({type:'status', phase:'step_end', usage:{inputTokens:100, cacheReadTokens:300, cacheWriteTokens:20, outputTokens:40, totalTokens:460}});
emit({type:'status', phase:'step_end', usage:test === 'missing' ? undefined :
  {inputTokens:200, cacheReadTokens:100, cacheWriteTokens:0, outputTokens:60}});
if (test === 'truncated') process.exit(0);
const text = prompt.startsWith('Propose') ? JSON.stringify({summary:'ok', ops:[]}) : '结论';
emit({type:'text', text});
emit({type:'final', sessionId:test === 'mismatch' ? 'wrong' : sessionId,
  reason:test === 'null' ? null : {kind:test === 'abort' ? 'aborted' : 'completed'}, text:test === 'empty' ? '' : text});
if (test === 'exit') process.exitCode = 1;
`, { mode: 0o755 });
  const launch = () => JSON.parse(readFileSync(log, 'utf8'));
  return { home, root, bin, store, bus, runner, run, create, goal, task, launch, log };
}

test('DSH detects only supported headless versions, on PATH or by explicit override', async t => {
  const { runner, home, bin, log, create, run, store } = fixture(t);
  const probe = async () => (await runner.detectHarnesses(undefined, { forceRefresh: true })).find(h => h.kind === 'dsh')!;
  const status = await probe();
  assert.equal(status.binaryPath, bin);
  assert.equal(status.available, true);
  assert.deepEqual([status.version, status.models, status.efforts, status.defaultEffort], ['0.2.2-rc.1', [], [], 'none']);
  assert.equal(getHarnessShortName(status.kind), 'DSH');
  assert.equal(defaultModelLabel(status.kind, status, 'high'), '由 dsh 配置');
  store.updateSettings({ defaultModels: { dsh: 'unsupported' } });
  const blocked = (await runner.detectHarnesses()).find(h => h.kind === 'dsh')!;
  assert.equal(blocked.available, false);
  assert.match(blocked.detail!, /headless profile/);
  store.updateSettings({ defaultModels: { dsh: null } });
  delete process.env.TRIFOLD_DSH_BIN;
  process.env.PATH = home + ':' + process.env.PATH;
  assert.equal((await probe()).binaryPath, bin);
  for (const version of ['0.2.2', '0.3.0-rc.1', '0.3.0-rc.2']) {
    process.env.STUB_VERSION = version;
    assert.equal((await probe()).available, true, version);
  }
  for (const version of ['0.2.2-rc.0', '0.2.2-alpha.2', '0.2.1-rc.2']) {
    process.env.STUB_VERSION = version;
    assert.equal((await probe()).available, false, version);
  }
  assert.match((await run(create().id)).error!, /0\.2\.2-rc\.1/);
  assert.ok(!existsSync(log));
});

test('DSH uses stdin, correct policy, exact resume/append, fresh on fork, and read-only planning', async t => {
  const { runner, store, create, launch, goal, run, bus } = fixture(t);
  const a = create();
  const first = await run(a.id);
  assert.equal(first.error, null);
  const { args, prompt, patch, mode, trifold } = launch();
  assert.match(prompt, /Inspect 中文/);
  assert.ok(trifold.includes('TRIFOLD_RUN_ID'));
  assert.equal(mode, 'DISABLED');
  assert.match(patch, /session-log-deepseek/);
  assert.match(patch, /enabled.*false/);
  assert.ok(!existsSync(args[args.indexOf('--patch') + 1]));
  assert.equal(args.at(-1), '-');
  assert.match(args.join(' '), /--profile headless .*--json .*--permission-mode workspace-write --approval-policy never/);
  assert.doesNotMatch(args.join(' '), /--effort|--model|--session-id|--add-dir|Inspect/);
  assert.equal(first.nativeSessionId, 'session-' + first.id);
  assert.equal(store.getPoint(a.id)?.conclusion?.summary, '结论');
  const events = bus.readSessionEvents(first.eventsPath);
  assert.deepEqual(events.filter(e => e.kind === 'message').map(e => e.text), ['intermediate', '结论']);
  assert.ok(events.some(e => e.kind === 'thinking'));
  assert.ok(events.some(e => e.toolName === 'bash' && e.title.includes('pwd')));
  assert.ok(events.some(e => e.kind === 'tool_result' && e.status === 'error'));
  const { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, costUsd } = first.usage!;
  assert.deepEqual([inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, costUsd], [720, 400, 20, 100, undefined]);
  store.updateSettings({ permissionMode: 'full-access' });
  const resumed = await run(a.id, { mode: 'resume' });
  assert.equal(resumed.sessionStrategy, 'resume_self');
  assert.equal(resumed.nativeSessionId, first.nativeSessionId);
  assert.ok(launch().args.includes('danger-full-access'));
  assert.equal(resumed.usage?.inputTokens, 720);
  const b = create(a.id);
  const fork = await run(b.id, { inheritStrategy: 'fork' });
  assert.equal(fork.sessionStrategy, 'fresh');
  assert.ok(!launch().args.includes('--session-id'));
  const append = await run(b.id);
  assert.equal(append.sessionStrategy, 'append_upstream');
  assert.equal(append.nativeSessionId, first.nativeSessionId);
  assert.ok(launch().args.includes(first.nativeSessionId));
  await runner.planGraph({ goalId: goal.id, instruction: 'x', harness: 'dsh' });
  assert.ok(launch().args.includes('read-only'));
  assert.deepEqual(launch().trifold, []);
});

test('DSH refuses unsupported per-run overrides before model work', async t => {
  const { run, log, create } = fixture(t);
  for (const options of [{ model: 'override' }, { effort: 'low' }] as const) {
    assert.match((await run(create().id, options)).error!, /headless profile/);
    assert.ok(!existsSync(log));
  }
});

test('DSH checks the durable log on exit before selecting a downstream session', async t => {
  const { bus, run, create, launch } = fixture(t);
  const source = create();
  process.env.STUB_CASE = 'compact';
  const first = await run(source.id);
  assert.ok(first.nativeSessionPath?.endsWith('.jsonl.zstd'));
  assert.ok(bus.readSessionEvents(first.eventsPath).some(event => event.contextCompacted));
  delete process.env.STUB_CASE;
  const next = await run(create(source.id).id);
  assert.equal(next.sessionStrategy, 'fresh');
  assert.ok(!launch().args.includes('--session-id'));
  assert.match(launch().prompt, /Study/);
});

test('DSH never extracts intermediate text after a protocol failure or fabricates incomplete usage', async t => {
  const { store, run, create } = fixture(t);
  for (const name of ['truncated', 'mismatch', 'abort', 'null', 'empty', 'driver', 'exit', 'missing']) {
    process.env.STUB_CASE = name;
    const point = create();
    const result = await run(point.id);
    const expected = name === 'missing' ? 'done' : 'failed';
    assert.equal(result.status, expected, name);
    assert.equal(store.getPoint(point.id)?.status, expected);
    if (name === 'missing') assert.equal(result.usage?.inputTokens, undefined);
    if (name === 'driver') assert.match(result.error!, /bad driver/);
  }
});

const compact = [
  { type: 'compaction/summary', data: { compactionId: 'x', summary: 'PRIVATE' } },
  { type: 'compaction/end', data: { compactionId: 'x' } },
];

test('DSH only marks matching, successful native compactions', () => {
  const has = (rows: unknown[]) => parseNativeTranscript('dsh', rows.map(row => JSON.stringify(row)).join('\n'))
    .some(e => e.contextCompacted);
  assert.equal(has(compact), true);
  assert.equal(has([compact[0], { type: 'compaction/end', data: { compactionId: 'x', error: 'failed' } }]), false);
  assert.equal(has([compact[0], { type: 'compaction/end', data: { compactionId: 'y' } }]), false);
  assert.equal(has([{ type: 'compaction/prune' }]), false);
});

test('DSH V4 imports only matching top-level transcripts, with bounded zstd and compaction fallback', async t => {
  const { root, home, runner, task, goal, create, store, bus } = fixture(t);
  const write = (id: string, header = {}, compressed = true) => {
    const path = join(root, 'sessions', 'project', id, 'session.v4.jsonl' + (compressed ? '.zstd' : ''));
    mkdirSync(dirname(path), { recursive: true });
    const rows = [
      { type: 'session', version: 4, id, cwd: home, createdAt: Date.now(), delegationDepth: 0, isSeeded: false, ...header },
      { type: 'user/message', surfaceOp: 'append', data: { source: {kind: 'user'}, content: [{type: 'text', text: 'Review'}] } },
      { type: 'assistant/message', data: { stream: 'PRIVATE', message: { content: [{type: 'text', text: 'Done'}] } } },
      ...compact,
      { type: 'user/message', surfaceOp: { op: 'replace' }, data: { content: [{type: 'text', text: 'PRIVATE'}] } },
    ];
    const lines = rows.map(row => JSON.stringify(row) + '\n');
    writeFileSync(path, compressed ? Buffer.concat(lines.map(line => zstdCompressSync(line))) : lines.join(''));
    return path;
  };
  const path = write('session-1');
  writeFileSync(join(dirname(path), 'session.jsonl.zstd'), 'legacy');
  write('session-2', {}, false);
  write('wrong', { id: 'spoof' });
  write('sub', { origin: 'subagent' });
  write('preset', { agentPreset: 'other' });
  writeFileSync(write('broken'), 'broken');
  writeFileSync(join(dirname(write('newer')), 'session.v5.jsonl.zstd'), 'unsupported');
  const outside = join(home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'session.v4.jsonl.zstd'), readFileSync(path));
  symlinkSync(outside, join(root, 'sessions', 'project', 'escape'));
  const sessions = await runner.listNativeSessions({ harness: 'dsh' });
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['session-1', 'session-2']);
  const item = sessions.find(s => s.path === path)!;
  assert.deepEqual([item.cwd, item.firstPrompt, item.lastSummary], [home, 'Review', 'Done']);
  const input = { ...item, goalId: goal.id, taskId: task.id };
  const other = store.createGoal({ title: 'Other', cwd: outside });
  const otherTask = store.createTask({ goalId: other.id, title: 'Review' });
  await assert.rejects(runner.importNativeSession({ ...input, goalId: other.id, taskId: otherTask.id }), /original workspace/);
  assert.equal(store.listPoints(other.id).length, 0);
  await assert.rejects(runner.importNativeSession({ ...input, sessionId: 'escape',
    path: join(root, 'sessions', 'project', 'escape', 'session.v4.jsonl.zstd') }));
  await assert.rejects(runner.importNativeSession({ ...input, sessionId: 'wrong' }));
  await assert.rejects(runner.importNativeSession({ ...input, path: join(home, 'outside') }));
  const { point, run } = await runner.importNativeSession(input);
  assert.equal(point.sessionVersion, 0);
  assert.equal(point.conclusion?.summary, 'Done');
  assert.doesNotMatch(JSON.stringify(bus.readSessionEvents(run.eventsPath)), /PRIVATE/);
  const target = create(point.id);
  const plan = planPointContext({ goal, task, point: target, allPoints: store.listPoints(goal.id),
    edges: store.listEdges(goal.id), previousRuns: [], apiUrl: '', cliPath: '' });
  assert.equal(plan.sessionStrategy, 'fresh');
  assert.match(plan.fallbackReason!, /压缩/);
  // Re-check the native compressed generation when there is no persisted Run marker.
  const source = create(), child = create(source.id);
  store.updatePointRuntime(source.id, { nativeSessionId: 'external', nativeSessionPath: write('external') });
  const preview = (inheritStrategy: 'auto' | 'append') => planPointContext({
    goal, task, point: child, allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
    previousRuns: [], apiUrl: '', cliPath: '', inheritStrategy,
  });
  assert.match(preview('auto').fallbackReason!, /压缩/);
  assert.equal(preview('append').sessionStrategy, 'append_upstream');
});
