import './clean-env.ts';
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
import { parseDshModels } from '../server/src/harnesses/detect.ts';
import { HarnessRunner, nativeSessionKey, nativeSessionPoints } from '../server/src/harnesses/runner.ts';
import { parseNativeTranscript } from '../server/src/harnesses/parsers.ts';
import { getHarnessShortName } from '../web/src/lib/layout.ts';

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

const config = `# == base
- id: jobs
  name: jobs
- id: agent-default-model
  name: default-model
  config:
    provider: deepseek-x
    model: model-a
- id: agent-loop
  name: loop
`;
const schema = JSON.stringify({ $defs: { other: { anyOf: [{ properties: { models: { default: [] } } }] }, llm: { anyOf: [{ properties: {
  reasoningEffort: {}, models: { default: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b' }] } } }] } } });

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
if (args.includes('--dump-config')) { console.log(env.STUB_CONFIG || ''); process.exit(0); }
if (args.includes('--dump-config-schema')) { console.log(${JSON.stringify(schema)}); process.exit(1); }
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
  const { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, contextTokens, costUsd } = first.usage!;
  assert.deepEqual([inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, contextTokens, costUsd], [720, 400, 20, 100, 300, undefined]);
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

test('DSH runs the model and effort shown, through its temporary patch', async t => {
  const { run, launch, create, runner, store, log } = fixture(t);
  // Nothing known: leave the choice to DSH and say so.
  const unknown = await run(create().id);
  assert.deepEqual([unknown.error, unknown.model, unknown.effort], [null, 'default', null]);
  assert.doesNotMatch(launch().patch, /agent-default-model/);
  rmSync(log);
  assert.match((await run(create().id, { model: 'other' })).error!, /did not report its model provider/);
  assert.ok(!existsSync(log));

  process.env.STUB_CONFIG = config;
  const status = (await runner.detectHarnesses(undefined, { forceRefresh: true })).find(h => h.kind === 'dsh')!;
  assert.deepEqual([status.models, status.currentModel, status.defaultEffort, status.efforts],
    [['model-a', 'model-b'], 'model-a', 'high', ['off', 'low', 'high', 'max']]);
  const own = await run(create().id);
  assert.deepEqual([own.model, own.effort], ['model-a', 'high']);
  assert.match(launch().patch, /- id: agent-default-model\n  config:\n    provider: "deepseek-x"\n    model: "model-a"\n    reasoningEffort: "high"\n$/);
  const odd = 'b": [x] # \\';
  const chosen = await run(create().id, { model: odd, effort: 'off' });
  assert.deepEqual([chosen.model, chosen.effort], [odd, 'off']);
  assert.ok(launch().patch.endsWith(`    model: ${JSON.stringify(odd)}\n    reasoningEffort: "off"\n`), 'a value cannot add entries');
  assert.match((await run(create().id, { model: 'b"\n- id: permission #', effort: 'off' })).error!, /Invalid model identifier/);
  store.updateSettings({ defaultModels: { dsh: 'model-b' }, defaultEfforts: { dsh: 'low' } });
  await runner.planGraph({ goalId: store.listGoals()[0].id, instruction: 'x', harness: 'dsh' });
  assert.match(launch().patch, /model: "model-b"\n    reasoningEffort: "low"/);
});

test('a changed DSH profile that cannot be read drops the old model and provider', async t => {
  const { run, create, log, root } = fixture(t);
  process.env.STUB_CONFIG = config;
  assert.equal((await run(create().id)).model, 'model-a');
  process.env.STUB_CONFIG = '';
  mkdirSync(join(root, 'profiles/headless'), { recursive: true });
  writeFileSync(join(root, 'profiles/headless/cordis.patch.yml'), '[]');
  rmSync(log);
  assert.deepEqual([(await run(create().id)).model, readFileSync(log, 'utf8').includes('deepseek-x')], ['default', false]);
  assert.match((await run(create().id, { model: 'model-b' })).error!, /did not report its model provider/);
});

test('DSH models come from the composed profile, else from the built-in list', () => {
  const known = parseDshModels(config, schema);
  assert.deepEqual([known.models, known.labels, known.currentEffort], [['model-a', 'model-b'], { 'model-a': 'Model A' }, undefined]);
  const own = config.replace('model: model-a', "model: 'model-c'\n    reasoningEffort: max") +
    '- id: llm-deepseek\n  name: x\n  config:\n    models:\n      - id: model-d\n        name: D\n';
  assert.deepEqual([parseDshModels(own, schema).models, parseDshModels(own, schema).currentEffort], [['model-c', 'model-d'], 'max']);
  const other = parseDshModels(config.replace('deepseek-x', 'relay'), schema);
  assert.deepEqual([other.models, other.efforts], [['model-a'], {}], 'another provider has its own levels');
  assert.deepEqual(parseDshModels(config.replace('model-a', "!!js process.env.MODEL || 'x'"), schema).models, []);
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
    if (name === 'missing') {
      assert.equal(result.usage?.inputTokens, undefined);
      assert.equal(result.usage?.contextTokens, undefined);
    }
    if (name === 'driver') assert.match(result.error!, /bad driver/);
  }
});

test('DSH deduplicates multi-block final text, keeps repeated non-final replies, and preserves lossless final over truncated text', async t => {
  const { bin, store, bus, run, create } = fixture(t);
  const runStub = async (body: string) => {
    writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.3.0-rc.2'); process.exit(0); }
const emit = row => console.log(JSON.stringify(row));
const sessionId = 'session-' + process.env.TRIFOLD_RUN_ID;
emit({type:'session', sessionId, cwd: process.cwd()});
${body}
`, { mode: 0o755 });
    const point = create();
    const saved = await run(point.id);
    return {
      point: store.getPoint(point.id)!,
      run: saved,
      messages: bus.readSessionEvents(saved.eventsPath).filter(e => e.kind === 'message').map(e => e.text),
    };
  };

  // Multi-block assistant/message joined directly in final (including with a trailing tool).
  const multiBlock = await runStub(`
emit({type:'text', text:'Progress'});
emit({type:'tool_call', callId:'1', tool:'bash', input:{command:'pwd'}});
emit({type:'tool_result', callId:'1', status:'completed', result:'ok'});
emit({type:'text', text:'Part 1\\n'});
emit({type:'text', text:'Part 2'});
emit({type:'tool_call', callId:'2', tool:'bash', input:{command:'true'}});
emit({type:'tool_result', callId:'2', status:'completed', result:'ok'});
emit({type:'final', sessionId, reason:{kind:'completed'}, text:'Part 1\\nPart 2'});
`);
  assert.equal(multiBlock.run.status, 'done', multiBlock.run.error ?? '');
  assert.deepEqual(multiBlock.messages, ['Progress', 'Part 1\n', 'Part 2']);
  assert.equal(multiBlock.point.status, 'needs_human');
  assert.equal(multiBlock.point.pendingQuestion?.unconfirmedReply, 'Part 1\nPart 2');

  const truncatedBeforeTool = await runStub(`
emit({type:'text', text:'Checking', truncated:true});
emit({type:'tool_call', callId:'1', tool:'bash', input:{}});
emit({type:'tool_result', callId:'1', status:'completed', result:'ok'});
emit({type:'final', sessionId, reason:{kind:'completed'}, text:'Checking the full report.'});
`);
  assert.equal(truncatedBeforeTool.point.status, 'needs_human');
  assert.equal(truncatedBeforeTool.point.pendingQuestion?.unconfirmedReply, 'Checking the full report.');

  // One shortened block makes the whole turn incomplete, whatever follows it.
  const truncatedFirstBlock = await runStub(`
emit({type:'text', text:'Checking', truncated:true});
emit({type:'text', text:'Please wait.'});
emit({type:'tool_call', callId:'1', tool:'bash', input:{}});
emit({type:'tool_result', callId:'1', status:'completed', result:'ok'});
emit({type:'final', sessionId, reason:{kind:'completed'}, text:'Checking the report.\\nPlease wait.'});
`);
  assert.equal(truncatedFirstBlock.point.status, 'needs_human');
  assert.equal(truncatedFirstBlock.point.pendingQuestion?.unconfirmedReply, 'Checking the report.\nPlease wait.');

  // The next turn starts clean.
  const truncatedEarlierTurn = await runStub(`
emit({type:'text', text:'Checking', truncated:true});
emit({type:'tool_call', callId:'1', tool:'bash', input:{}});
emit({type:'tool_result', callId:'1', status:'completed', result:'ok'});
emit({type:'text', text:'Reading.'});
emit({type:'tool_call', callId:'2', tool:'bash', input:{}});
emit({type:'tool_result', callId:'2', status:'completed', result:'ok'});
emit({type:'final', sessionId, reason:{kind:'completed'}, text:'Approved.'});
`);
  assert.deepEqual([truncatedEarlierTurn.point.status, truncatedEarlierTurn.point.conclusion?.summary], ['done', 'Approved.']);

  // Repeated identical non-final text across a tool call is preserved while final is still deduplicated.
  const repeat = await runStub(`
emit({type:'text', text:'Checking.'});
emit({type:'tool_call', callId:'1', tool:'bash', input:{command:'pwd'}});
emit({type:'tool_result', callId:'1', status:'completed', result:'ok'});
emit({type:'text', text:'Checking.'});
emit({type:'final', sessionId, reason:{kind:'completed'}, text:'Checking.'});
`);
  assert.equal(repeat.run.status, 'done', repeat.run.error ?? '');
  assert.deepEqual(repeat.messages, ['Checking.', 'Checking.']);
  assert.equal(repeat.point.conclusion?.summary, 'Checking.');

  // Over-8-KiB DSH text event is truncated on the wire while final carries the lossless answer.
  const truncatedThenLossless = await runStub(`
emit({type:'text', text:'Full report prefix...', truncated:true});
emit({type:'final', sessionId, reason:{kind:'completed'}, text:'Full report prefix... and complete lossless tail.'});
`);
  assert.equal(truncatedThenLossless.run.status, 'done', truncatedThenLossless.run.error ?? '');
  assert.deepEqual(truncatedThenLossless.messages, [
    'Full report prefix...',
    'Full report prefix... and complete lossless tail.',
  ]);
  assert.equal(
    truncatedThenLossless.point.conclusion?.summary,
    'Full report prefix... and complete lossless tail.',
  );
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

test('DSH imports top-level v0-v4 transcripts and binds nativeSessionId only for matching V4 headless sessions', async t => {
  const { root, home, runner, task, goal, create, store, bus } = fixture(t);
  const write = (
    id: string,
    header: Record<string, unknown> = {},
    { compressed = true, version = 4, extraRows = [], prompt = 'Review', answer = 'Done' }: {
      compressed?: boolean; version?: number; extraRows?: unknown[]; prompt?: string; answer?: string;
    } = {},
  ) => {
    const filename = (version === 0 ? 'session.jsonl' : `session.v${version}.jsonl`) + (compressed ? '.zstd' : '');
    const path = join(root, 'sessions', 'project', id, filename);
    mkdirSync(dirname(path), { recursive: true });
    const baseHeader: Record<string, unknown> = {
      type: 'session', version, id, cwd: home, createdAt: Date.now(), delegationDepth: 0,
      ...(version >= 2 ? { isSeeded: false } : {}),
      ...header,
    };
    const rows = [
      baseHeader,
      { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] } },
      { type: 'assistant/message', data: { stream: 'PRIVATE', message: { content: [{ type: 'text', text: answer }] } } },
      ...extraRows,
      { type: 'user/message', surfaceOp: { op: 'replace' }, data: { content: [{ type: 'text', text: 'PRIVATE' }] } },
    ];
    const lines = rows.map(row => JSON.stringify(row) + '\n');
    writeFileSync(path, compressed ? Buffer.concat(lines.map(line => zstdCompressSync(line))) : lines.join(''));
    return path;
  };
  const path = write('session-1', {}, { extraRows: compact });
  // Coexisting legacy file must be superseded by v4, never listed twice or fallen back to.
  writeFileSync(join(dirname(path), 'session.jsonl.zstd'), 'legacy');
  const plainV4 = write('session-2', {}, {
    compressed: false,
    // Literal text mentioning agent-preset/selected is not a preset-selection event.
    prompt: 'Check "type":"agent-preset/selected" in docs',
  });
  // Interactive TUI/Web V4 preset session with >64 KiB of trailing tool results after the last assistant message.
  const presetPath = write('session-preset', { agentPreset: 'standard' }, {
    prompt: 'Inspect interactive preset session',
    answer: 'Interactive summary',
    extraRows: [
      { type: 'agent-preset/selected', data: { preset: 'standard' } },
      { type: 'tool/result', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'x'.repeat(80 * 1024) }] } } },
    ],
  });
  // Legacy unmigrated V0 interactive session (`session.jsonl.zstd`, no `isSeeded`).
  const legacyPath = write('session-legacy', { agentPreset: 'standard' }, {
    version: 0, prompt: 'Inspect legacy v0 session', answer: 'Legacy summary',
  });
  // Rejected cases: spoofed ID, subagent, broken, newer unsupported v5 generation, ambiguous generation, symlink escape.
  write('wrong', { id: 'spoof' });
  write('sub', { origin: 'subagent' });
  write('nested', { delegationDepth: 1 });
  write('planner', {}, { prompt: 'Propose a minimal graph patch only. Do not run tools, modify files or execute tasks.' });
  writeFileSync(write('broken'), 'broken');
  writeFileSync(join(dirname(write('newer')), 'session.v5.jsonl.zstd'), 'unsupported');
  write('ambiguous', {}, { compressed: true });
  write('ambiguous', {}, { compressed: false });
  const outside = join(home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'session.v4.jsonl.zstd'), readFileSync(path));
  symlinkSync(outside, join(root, 'sessions', 'project', 'escape'));

  const sessions = await runner.listNativeSessions({ harness: 'dsh' });
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['session-1', 'session-2', 'session-legacy', 'session-preset']);
  const item = sessions.find(s => s.path === path)!;
  assert.deepEqual([item.cwd, item.firstPrompt, item.lastSummary], [home, 'Review', 'Done']);
  const presetItem = sessions.find(s => s.path === presetPath)!;
  assert.deepEqual([presetItem.cwd, presetItem.firstPrompt, presetItem.lastSummary],
    [home, 'Inspect interactive preset session', 'Interactive summary']);
  const legacyItem = sessions.find(s => s.path === legacyPath)!;
  assert.deepEqual([legacyItem.cwd, legacyItem.firstPrompt, legacyItem.lastSummary],
    [home, 'Inspect legacy v0 session', 'Legacy summary']);

  const input = { ...item, goalId: goal.id, taskId: task.id };
  // Cross-workspace import preserves history cleanly with nativeSessionId: null instead of failing.
  const other = store.createGoal({ title: 'Other', cwd: outside });
  const otherTask = store.createTask({ goalId: other.id, title: 'Review' });
  const crossWs = await runner.importNativeSession({ ...input, goalId: other.id, taskId: otherTask.id });
  assert.equal(crossWs.point.nativeSessionId, null);
  assert.equal(crossWs.point.sessionVersion, null);
  assert.equal(crossWs.point.nativeSessionPath, path);
  assert.equal(crossWs.point.conclusion?.summary, 'Done');
  // Security rejections remain enforced.
  await assert.rejects(runner.importNativeSession({ ...input, sessionId: 'escape',
    path: join(root, 'sessions', 'project', 'escape', 'session.v4.jsonl.zstd') }));
  await assert.rejects(runner.importNativeSession({ ...input, sessionId: 'wrong' }));
  await assert.rejects(runner.importNativeSession({ ...input, path: join(home, 'outside') }));

  // Plain V4 headless session in matching workspace binds nativeSessionId and detects compaction.
  const { point, run } = await runner.importNativeSession(input);
  assert.equal(point.nativeSessionId, 'session-1');
  assert.equal(point.sessionVersion, 0);
  assert.equal(point.conclusion?.summary, 'Done');
  assert.doesNotMatch(JSON.stringify(bus.readSessionEvents(run.eventsPath)), /PRIVATE/);
  const target = create(point.id);
  const plan = planPointContext({ goal, task, point: target, allPoints: store.listPoints(goal.id),
    edges: store.listEdges(goal.id), previousRuns: [], apiUrl: '', cliPath: '' });
  assert.equal(plan.sessionStrategy, 'fresh');
  assert.match(plan.fallbackReason!, /压缩/);

  // Plain V4 headless session quoting "agent-preset/selected" in message text remains resumable.
  const plainImported = await runner.importNativeSession({
    goalId: goal.id, taskId: task.id, harness: 'dsh', sessionId: 'session-2', path: plainV4,
  });
  assert.equal(plainImported.point.nativeSessionId, 'session-2');
  assert.equal(plainImported.point.sessionVersion, 0);
  const plainChild = create(plainImported.point.id);
  const plainPlan = planPointContext({ goal, task, point: plainChild, allPoints: store.listPoints(goal.id),
    edges: store.listEdges(goal.id), previousRuns: [], apiUrl: '', cliPath: '' });
  assert.equal(plainPlan.sessionStrategy, 'append_upstream');
  assert.equal(plainPlan.inheritNativeSessionId, 'session-2');

  // Interactive preset V4 and legacy V0 sessions import full history with nativeSessionId: null (fresh + card_and_read).
  const presetImported = await runner.importNativeSession({
    goalId: goal.id, taskId: task.id, harness: 'dsh', sessionId: 'session-preset', path: presetPath,
  });
  assert.equal(presetImported.point.nativeSessionId, null);
  assert.equal(presetImported.point.sessionVersion, null);
  assert.equal(presetImported.point.nativeSessionPath, presetPath);
  assert.equal(presetImported.point.conclusion?.summary, 'Interactive summary');
  assert.doesNotMatch(JSON.stringify(bus.readSessionEvents(presetImported.run.eventsPath)), /PRIVATE/);
  const presetChild = create(presetImported.point.id);
  const presetPlan = planPointContext({ goal, task, point: presetChild, allPoints: store.listPoints(goal.id),
    edges: store.listEdges(goal.id), previousRuns: [], apiUrl: '', cliPath: '' });
  assert.equal(presetPlan.sessionStrategy, 'fresh');
  assert.equal(presetPlan.upstreams[0].delivery, 'card_and_read');

  const legacyImported = await runner.importNativeSession({
    goalId: goal.id, taskId: task.id, harness: 'dsh', sessionId: 'session-legacy', path: legacyPath,
  });
  assert.equal(legacyImported.point.nativeSessionId, null);
  assert.equal(legacyImported.point.sessionVersion, null);
  assert.equal(legacyImported.point.nativeSessionPath, legacyPath);
  assert.equal(legacyImported.point.conclusion?.summary, 'Legacy summary');

  // Non-resumable DSH imports still register as already imported and deduplicate in batch commits.
  const tracked = nativeSessionPoints(store, goal.id);
  assert.deepEqual(tracked.get(nativeSessionKey({ harness: 'dsh', sessionId: 'session-preset' })), { headPointId: presetImported.point.id, tailPointId: presetImported.point.id });
  assert.deepEqual(tracked.get(nativeSessionKey({ harness: 'dsh', sessionId: 'session-legacy' })), { headPointId: legacyImported.point.id, tailPointId: legacyImported.point.id });
  const dedup = await runner.commitOrganizedGoals({
    sessions: [
      { harness: 'dsh', sessionId: 'session-preset', path: presetPath },
      { harness: 'dsh', sessionId: 'session-legacy', path: legacyPath },
    ],
    plan: {
      mode: 'deterministic',
      warnings: [],
      goals: [{
        targetGoalId: goal.id,
        title: goal.title,
        cwd: home,
        tasks: [{ title: 'Dedup', sessionIds: ['session-preset', 'session-legacy'], edges: [] }],
      }],
    },
  });
  assert.equal(dedup.totalImportedPoints, 0);
  assert.deepEqual(dedup.goals[0].skippedSessionIds.sort(), ['session-legacy', 'session-preset']);

  // Re-check the native compressed generation when there is no persisted Run marker.
  const source = create(), child = create(source.id);
  store.updatePointRuntime(source.id, { nativeSessionId: 'external', nativeSessionPath: write('external', {}, { extraRows: compact }) });
  const preview = (inheritStrategy: 'auto' | 'append') => planPointContext({
    goal, task, point: child, allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
    previousRuns: [], apiUrl: '', cliPath: '', inheritStrategy,
  });
  assert.match(preview('auto').fallbackReason!, /压缩/);
  assert.equal(preview('append').sessionStrategy, 'append_upstream');

  // If a bound headless session later records a preset-selection event, automatic inheritance falls back to fresh.
  const mutated = create(), mutatedChild = create(mutated.id);
  store.updatePointRuntime(mutated.id, {
    nativeSessionId: 'mutated',
    nativeSessionPath: write('mutated', {}, { extraRows: [{ type: 'agent-preset/selected', data: { preset: 'standard' } }] }),
  });
  const mutatedPlan = planPointContext({
    goal, task, point: mutatedChild, allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
    previousRuns: [], apiUrl: '', cliPath: '',
  });
  assert.equal(mutatedPlan.sessionStrategy, 'fresh');
  assert.match(mutatedPlan.fallbackReason!, /无法验证/);
});
