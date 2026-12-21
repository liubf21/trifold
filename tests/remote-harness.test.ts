import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { SHUT_DOWN } from '../shared/ready-points.ts';
import type { Goal, Point, Run, SshTestResult } from '../shared/types.ts';
import { createRequestHandler } from '../server/src/api/router.ts';
import { planPointContext } from '../server/src/core/context-compiler.ts';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { HarnessRunner, RemoteHarnessError } from '../server/src/harnesses/runner.ts';
import {
  buildRemoteCodexInvocation, InvalidRemoteConfigError, normalizeGoalRemote, remoteExecutionDomainChanged, sameGoalRemote, testSshWorkspace,
} from '../server/src/harnesses/ssh.ts';
import { terminalResumeCommand } from '../web/src/lib/diagnostics.ts';

const cliPath = join(import.meta.dirname, '../bin/trifold.mjs');
const execFileAsync = promisify(execFile);
const posixOnly = process.platform === 'win32' ? { skip: 'POSIX sh required for fake SSH harness' } : {};

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function startTestApp(t: TestContext, opts?: { autoResumeDelaysMs?: number[] }) {
  const root = mkdtempSync(join(tmpdir(), 'trifold-rh-'));
  const dataDir = join(root, 'data');
  const store = new TrifoldStore(dataDir);
  const eventBus = new TrifoldEventBus();
  let apiUrl = '';
  const runner = new HarnessRunner({
    store,
    eventBus,
    apiUrl: 'http://127.0.0.1:0',
    cliPath,
    autoResumeDelaysMs: opts?.autoResumeDelaysMs,
  });
  const server: Server = createServer(createRequestHandler({
    store,
    eventBus,
    runner,
    staticDir: join(root, 'no-static'),
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  apiUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await runner.shutdown();
    eventBus.endStreams();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function api<T = Record<string, unknown>>(path: string, init?: RequestInit): Promise<{ status: number; data: T }> {
    const res = await fetch(`${apiUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    const data = await res.json().catch(() => ({})) as T;
    return { status: res.status, data };
  }

  return { root, dataDir, store, eventBus, runner, apiUrl, api };
}

function createFakeSshEnv(t: TestContext, root: string, opts?: {
  codexScript?: string;
  includeCodex?: boolean;
  banner?: string;
  sleepBeforeExecSec?: number;
  rawStdoutOverride?: string;
  shellBin?: string;
  noIsolators?: boolean;
  failSignalSsh?: boolean;
  detachedRemote?: boolean;
  customSshHandler?: string;
}) {
  const binDir = join(root, 'remote-bin');
  const sshDir = join(root, 'local-ssh-bin');
  const remoteDir = join(root, 'remote-workspace');
  const codexHome = join(root, 'remote-codex-home');
  const logFile = join(root, 'ssh-invocations.jsonl');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(sshDir, { recursive: true });
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(join(codexHome, 'sessions', '2026', '12', '21'), { recursive: true });

  let extraBinDir = '';
  if (opts?.noIsolators) {
    extraBinDir = join(root, 'minimal-bin');
    mkdirSync(extraBinDir, { recursive: true });
    for (const cmd of ['sh', 'dash', 'ps', 'tr', 'sleep', 'head', 'cat']) {
      for (const dir of ['/bin', '/usr/bin']) {
        const src = join(dir, cmd);
        const dst = join(extraBinDir, cmd);
        if (existsSync(src) && !existsSync(dst)) {
          symlinkSync(src, dst);
          break;
        }
      }
    }
  }

  if (opts?.includeCodex !== false) {
    const fakeCodex = join(binDir, 'codex');
    writeFileSync(fakeCodex, opts?.codexScript ?? [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'const prompt = fs.readFileSync(0, "utf8");',
      'const record = { args, cwd: process.cwd(), prompt, trifoldEnv: Object.keys(process.env).filter(k => k.startsWith("TRIFOLD_")) };',
      `fs.appendFileSync(${JSON.stringify(join(root, 'codex-calls.jsonl'))}, JSON.stringify(record) + "\\n");`,
      'if (args[0] === "exec" && args[1] === "fork") {',
      '  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_forked_1" }));',
      '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "forked from " + args[args.length - 2] } }));',
      '  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 40 } }));',
      '  process.exit(0);',
      '}',
      'if (args[0] === "exec" && args[1] === "resume") {',
      '  const id = args[args.length - 2];',
      '  console.log(JSON.stringify({ type: "thread.started", thread_id: id }));',
      '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "resumed " + id + " in " + process.cwd() } }));',
      '  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 700, cached_input_tokens: 500, output_tokens: 90 } }));',
      '  process.exit(0);',
      '}',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_fresh_1" }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "fresh ok in " + process.cwd() } }));',
      'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 30 } }));',
    ].join('\n'), { mode: 0o755 });
    chmodSync(fakeCodex, 0o755);
  }

  const shellBin = opts?.shellBin ?? '/bin/sh';
  const basePath = opts?.noIsolators
    ? (opts.includeCodex === false ? extraBinDir : `${binDir}:${extraBinDir}`)
    : (opts?.includeCodex === false ? '/usr/bin:/bin' : `${binDir}:/usr/bin:/bin`);

  const fakeSsh = join(sshDir, 'ssh');
  const scriptLines = [
    `#!${process.execPath}`,
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");`,
    ...(opts?.sleepBeforeExecSec ? [`setTimeout(() => process.exit(0), ${Math.round(opts.sleepBeforeExecSec * 1000)}); return;`] : []),
    ...(opts?.rawStdoutOverride !== undefined ? [`process.stdout.write(${JSON.stringify(opts.rawStdoutOverride)}); process.exit(0);`] : []),
    'const sep = args.indexOf("--");',
    'if (sep < 0 || sep + 2 >= args.length) { process.stderr.write("missing target/cmd\\n"); process.exit(2); }',
    'let remoteCmd = args.slice(sep + 2).join(" ");',
    ...(opts?.customSshHandler ? [opts.customSshHandler] : []),
    ...(opts?.failSignalSsh ? [
      'if (!remoteCmd.includes("TRIFOLD_REMOTE_PROC") && (remoteCmd.includes("kill -TERM") || remoteCmd.includes("kill -KILL"))) { process.stderr.write("ssh: connect to host devbox: Connection refused\\n"); process.exit(255); }',
    ] : []),
    ...(opts?.banner ? [`process.stdout.write(${JSON.stringify(opts.banner)});`] : []),
    // When simulating a remote host without codex, shadow `command -v codex` cleanly even if the test machine has codex in /opt/homebrew/bin.
    ...(opts?.includeCodex === false ? ['remoteCmd = remoteCmd.replace(/command -v codex/g, "false");'] : []),
    // When simulating a remote host without setsid/python3/perl, shadow their detection even if /opt/homebrew/bin has them.
    ...(opts?.noIsolators ? [
      'remoteCmd = remoteCmd.replace(/command -v (setsid|python3|perl)/g, "false");',
    ] : []),
    // When testing with a specific POSIX shell (e.g. /bin/dash), rewrite `exec sh -c` / `sh -c` so subshells also run under that shell.
    ...(opts?.shellBin ? [
      `remoteCmd = remoteCmd.replace(/^exec sh -c /, "exec " + ${JSON.stringify(shellBin)} + " -c ");`,
      `remoteCmd = remoteCmd.replace(/\\bsh -c /g, ${JSON.stringify(shellBin)} + " -c ");`,
    ] : []),
    `const basePath = ${JSON.stringify(basePath)};`,
    `const env = { HOME: ${JSON.stringify(join(root, 'empty-home'))}, PATH: basePath, CODEX_HOME: ${JSON.stringify(codexHome)} };`,
    `const child = spawn(${JSON.stringify(shellBin)}, ["-c", remoteCmd], { env, stdio: "pipe", detached: ${Boolean(opts?.detachedRemote)} });`,
    'process.stdin.pipe(child.stdin);',
    'child.stdin.on("error", () => {});',
    'child.stdout.pipe(process.stdout);',
    'child.stderr.pipe(process.stderr);',
    'child.on("close", (code, sig) => process.exit(code ?? (sig ? 128 : 1)));',
  ];
  mkdirSync(join(root, 'empty-home'), { recursive: true });
  writeFileSync(fakeSsh, scriptLines.join('\n'), { mode: 0o755 });
  chmodSync(fakeSsh, 0o755);

  const prevSshBin = process.env.TRIFOLD_SSH_BIN;
  const prevCodexBin = process.env.TRIFOLD_CODEX_BIN;
  process.env.TRIFOLD_SSH_BIN = fakeSsh;
  // Point local Codex override to a nonexistent path to prove remote-harness never requires or falls back to local codex.
  process.env.TRIFOLD_CODEX_BIN = join(root, 'no-local-codex');
  t.after(() => {
    if (prevSshBin === undefined) delete process.env.TRIFOLD_SSH_BIN;
    else process.env.TRIFOLD_SSH_BIN = prevSshBin;
    if (prevCodexBin === undefined) delete process.env.TRIFOLD_CODEX_BIN;
    else process.env.TRIFOLD_CODEX_BIN = prevCodexBin;
  });

  return {
    fakeSsh,
    remoteDir,
    codexHome,
    codexCallsPath: join(root, 'codex-calls.jsonl'),
    sshLogPath: logFile,
    readSshLogs: () => existsSync(logFile)
      ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[])
      : [],
    readCodexCalls: () => existsSync(join(root, 'codex-calls.jsonl'))
      ? readFileSync(join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
      : [],
  };
}

test('normalizeGoalRemote, sameGoalRemote, remoteExecutionDomainChanged, and API 400 validation', async t => {
  // Backward compatibility: omitted / null / empty / explicit local-ssh normalize identically.
  assert.deepEqual(normalizeGoalRemote({ sshTarget: 'devbox', remoteCwd: '~/repo' }), { sshTarget: 'devbox', remoteCwd: '~/repo' });
  assert.deepEqual(normalizeGoalRemote({ sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'local-ssh' }), { sshTarget: 'devbox', remoteCwd: '~/repo' });
  assert.deepEqual(normalizeGoalRemote({ sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: undefined }), { sshTarget: 'devbox', remoteCwd: '~/repo' });
  assert.deepEqual(normalizeGoalRemote({ sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'remote-harness' }), {
    sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'remote-harness',
  });

  assert.throws(() => normalizeGoalRemote({ sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'invalid' }), InvalidRemoteConfigError);
  assert.throws(() => normalizeGoalRemote({ sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 42 }), InvalidRemoteConfigError);

  assert.equal(sameGoalRemote({ sshTarget: 'devbox', remoteCwd: '~/repo' }, { sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'local-ssh' }), true);
  assert.equal(sameGoalRemote({ sshTarget: 'devbox', remoteCwd: '~/repo' }, { sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'remote-harness' }), false);

  assert.equal(remoteExecutionDomainChanged(
    { sshTarget: 'devbox', remoteCwd: '~/a', executionMode: 'remote-harness' },
    { sshTarget: 'devbox', remoteCwd: '~/b', executionMode: 'remote-harness' },
  ), false);
  assert.equal(remoteExecutionDomainChanged(
    { sshTarget: 'devbox', remoteCwd: '~/a', executionMode: 'local-ssh' },
    { sshTarget: 'devbox', remoteCwd: '~/a', executionMode: 'remote-harness' },
  ), true);
  assert.equal(remoteExecutionDomainChanged(
    { sshTarget: 'host-a', remoteCwd: '~/a', executionMode: 'remote-harness' },
    { sshTarget: 'host-b', remoteCwd: '~/a', executionMode: 'remote-harness' },
  ), true);
  assert.equal(remoteExecutionDomainChanged(null, { sshTarget: 'host-a', remoteCwd: '~/a' }), true);

  const { api } = await startTestApp(t);
  const badCreate = await api('/api/goals', {
    method: 'POST',
    body: JSON.stringify({ title: 'Bad', remote: { sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'bogus' } }),
  });
  assert.equal(badCreate.status, 400);

  const created = await api<{ goal: Goal }>('/api/goals', {
    method: 'POST',
    body: JSON.stringify({ title: 'Good', remote: { sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'remote-harness' } }),
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.data.goal.remote, { sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'remote-harness' });

  const badPatch = await api(`/api/goals/${created.data.goal.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ remote: { sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'bad-mode' } }),
  });
  assert.equal(badPatch.status, 400);

  const badTest = await api('/api/system/test-ssh', {
    method: 'POST',
    body: JSON.stringify({ sshTarget: 'devbox', remoteCwd: '~/repo', executionMode: 'remote-harness', harness: 'not-a-harness' }),
  });
  assert.equal(badTest.status, 400);
});

test('testSshWorkspace and POST /api/system/test-ssh probe remote dir and remote codex (success, missing, broken, timeout, bad output, unsupported)', posixOnly, async t => {
  const { root, api } = await startTestApp(t);

  // 1. Success with MOTD login banner noise on stdout
  const envOk = createFakeSshEnv(t, join(root, 'case-ok'), { banner: 'Welcome to devbox MOTD!\n' });
  const ok = await testSshWorkspace({ sshTarget: 'devbox', remoteCwd: envOk.remoteDir, executionMode: 'remote-harness' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.executionMode, 'remote-harness');
  assert.equal(realpathSync(ok.resolvedRemoteCwd!), realpathSync(envOk.remoteDir));
  assert.deepEqual(ok.remoteHarness, {
    harness: 'codex',
    supported: true,
    available: true,
    binaryPath: join(root, 'case-ok', 'remote-bin', 'codex'),
    version: '0.181.0',
  });
  // Verify hardened SSH flags
  const sshArgs = envOk.readSshLogs()[0];
  assert.ok(sshArgs.includes('-T'));
  assert.ok(sshArgs.includes('BatchMode=yes'));
  assert.ok(sshArgs.includes('ControlMaster=no'));
  assert.ok(sshArgs.includes('ControlPath=none'));
  assert.ok(sshArgs.includes('ControlPersist=no'));
  assert.ok(sshArgs.includes('ClearAllForwardings=yes'));

  // Also test HTTP route POST /api/system/test-ssh
  const httpRes = await api<SshTestResult>('/api/system/test-ssh', {
    method: 'POST',
    body: JSON.stringify({ sshTarget: 'devbox', remoteCwd: envOk.remoteDir, executionMode: 'remote-harness' }),
  });
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.data.ok, true);
  assert.equal(httpRes.data.remoteHarness?.version, '0.181.0');

  // 2. Unsupported harness fail-closed (no SSH call)
  const beforeLogs = envOk.readSshLogs().length;
  const unsup = await testSshWorkspace({ sshTarget: 'devbox', remoteCwd: envOk.remoteDir, executionMode: 'remote-harness' }, { harness: 'claude' });
  assert.equal(unsup.ok, false);
  assert.equal(unsup.remoteHarness?.supported, false);
  assert.equal(unsup.remoteHarness?.available, false);
  assert.equal(envOk.readSshLogs().length, beforeLogs);

  // 3. Missing remote codex binary
  const envMissing = createFakeSshEnv(t, join(root, 'case-missing'), { includeCodex: false });
  const missing = await testSshWorkspace({ sshTarget: 'devbox', remoteCwd: envMissing.remoteDir, executionMode: 'remote-harness' });
  assert.equal(missing.ok, false);
  assert.equal(realpathSync(missing.resolvedRemoteCwd!), realpathSync(envMissing.remoteDir));
  assert.equal(missing.remoteHarness?.available, false);
  assert.equal(missing.remoteHarness?.binaryPath, null);
  assert.match(missing.error ?? '', /codex/i);

  // 4. Broken codex --version (exits non-zero even if output contains version-like numbers)
  const envBroken = createFakeSshEnv(t, join(root, 'case-broken'), {
    codexScript: '#!/bin/sh\necho "fatal: node 22.0.0 required" >&2\nexit 1\n',
  });
  const broken = await testSshWorkspace({ sshTarget: 'devbox', remoteCwd: envBroken.remoteDir, executionMode: 'remote-harness' });
  assert.equal(broken.ok, false);
  assert.equal(broken.remoteHarness?.available, false);
  assert.equal(broken.remoteHarness?.version, null);

  // 5. Timeout
  const envTimeout = createFakeSshEnv(t, join(root, 'case-timeout'), { sleepBeforeExecSec: 10 });
  const timedOut = await testSshWorkspace(
    { sshTarget: 'devbox', remoteCwd: envTimeout.remoteDir, executionMode: 'remote-harness' },
    { timeoutMs: 250 },
  );
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error ?? '', /timed out/i);

  // 6. Malformed / unexpected stdout without probe marker
  const envMalformed = createFakeSshEnv(t, join(root, 'case-malformed'), { rawStdoutOverride: 'garbage output\n' });
  const malformed = await testSshWorkspace({ sshTarget: 'devbox', remoteCwd: envMalformed.remoteDir, executionMode: 'remote-harness' });
  assert.equal(malformed.ok, false);
  assert.match(malformed.error ?? '', /Unexpected remote probe output/i);
});

test('fake-SSH remote Codex runs fresh, resume_self with baseline deduction, append_upstream, and fork_upstream safely via stdin', posixOnly, async t => {
  const { root, store, runner } = await startTestApp(t);
  const env = createFakeSshEnv(t, join(root, 'run-env'));
  const realRemoteDir = realpathSync(env.remoteDir);

  const goal = store.createGoal({
    title: 'Remote Codex Flow',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const task1 = store.createTask({ goalId: goal.id, title: 'Task 1' });
  const task2 = store.createTask({ goalId: goal.id, title: 'Task 2' });
  const pwnFile = join(root, 'pwned-by-shell');
  const trickyPrompt = `Inspect file\nLine 2: $(touch ${pwnFile}) \`touch ${pwnFile}\` 'single' "double" $HOME; exit 99`;
  const { point: p1 } = store.createPoint({
    goalId: goal.id, taskId: task1.id, title: 'P1', harness: 'codex', prompt: trickyPrompt,
  });

  // 1. Fresh run
  const s1 = await runner.startPointRun({ pointId: p1.id });
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'fresh remote run');
  const p1Done = store.getPoint(p1.id)!;
  const r1 = store.getRun(s1.run.id)!;
  assert.equal(p1Done.status, 'done', r1.error ?? '');
  assert.equal(p1Done.nativeSessionId, 'thread_fresh_1');
  assert.equal(p1Done.nativeSessionPath, null);
  assert.equal(r1.nativeSessionPath, null);
  assert.equal(p1Done.conclusion?.source, 'stream_extract');
  assert.equal(p1Done.conclusion?.summary, `fresh ok in ${realRemoteDir}`);
  assert.equal(existsSync(pwnFile), false, 'prompt must never be shell-evaluated');

  const callsAfterFresh = env.readCodexCalls();
  assert.equal(callsAfterFresh.length, 1);
  assert.equal(callsAfterFresh[0].cwd, realRemoteDir);
  assert.ok(callsAfterFresh[0].prompt.includes(trickyPrompt));
  assert.deepEqual(callsAfterFresh[0].trifoldEnv, [], 'TRIFOLD_* env must never be exported to remote harness');
  assert.ok(callsAfterFresh[0].args.includes('--sandbox'));
  assert.ok(callsAfterFresh[0].args.includes('workspace-write'));
  assert.ok(callsAfterFresh[0].args.includes('-C'));
  assert.equal(callsAfterFresh[0].args.at(-1), '-');

  // 2. resume_self with remote rollout baseline deduction
  writeFileSync(
    join(env.codexHome, 'sessions', '2026', '12', '21', 'rollout-2026-12-21T00-00-00-thread_fresh_1.jsonl'),
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 30 } } },
    }) + '\n',
  );
  const s2 = await runner.startPointRun({ pointId: p1.id, mode: 'resume', extraInstruction: 'continue' });
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'resume_self remote run');
  const r2 = store.getRun(s2.run.id)!;
  assert.equal(r2.status, 'done', r2.error ?? '');
  assert.equal(r2.sessionStrategy, 'resume_self');
  assert.equal(r2.usage?.inputTokens, 500);
  assert.equal(r2.usage?.cachedInputTokens, 450);
  assert.equal(r2.usage?.outputTokens, 60);
  assert.equal(r2.error, null);
  const resumeCall = env.readCodexCalls()[1];
  assert.equal(resumeCall.args[0], 'exec');
  assert.equal(resumeCall.args[1], 'resume');
  assert.ok(!resumeCall.args.includes('-C'), 'exec resume must not pass -C');

  // 3. append_upstream (same task, out-degree 1)
  const { point: p2 } = store.createPoint({
    goalId: goal.id, taskId: task1.id, title: 'P2', harness: 'codex', prompt: 'build on P1', dependsOn: [p1.id],
  });
  const s3 = await runner.startPointRun({ pointId: p2.id, mode: 'auto' });
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'append_upstream remote run');
  const r3 = store.getRun(s3.run.id)!;
  assert.equal(r3.status, 'done', r3.error ?? '');
  assert.equal(r3.sessionStrategy, 'append_upstream');
  assert.equal(store.getPoint(p2.id)?.nativeSessionId, 'thread_fresh_1');

  // 4. fork_upstream (cross-task downstream of P2, plus verify full-access flag mapping)
  store.updateSettings({ permissionMode: 'full-access' });
  const { point: p3 } = store.createPoint({
    goalId: goal.id, taskId: task2.id, title: 'P3', harness: 'codex', prompt: 'fork from P2', dependsOn: [p2.id],
  });
  const s4 = await runner.startPointRun({ pointId: p3.id, mode: 'auto' });
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'fork_upstream remote run');
  const r4 = store.getRun(s4.run.id)!;
  assert.equal(r4.status, 'done', r4.error ?? '');
  assert.equal(r4.sessionStrategy, 'fork_upstream');
  assert.equal(store.getPoint(p3.id)?.nativeSessionId, 'thread_forked_1');
  const forkCall = env.readCodexCalls()[3];
  assert.equal(forkCall.args[0], 'exec');
  assert.equal(forkCall.args[1], 'fork');
  assert.ok(forkCall.args.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('stop, timeout, and shutdown terminate remote Codex and its spawned child processes without orphans', posixOnly, async t => {
  const { root, store, runner } = await startTestApp(t);
  const pidFile = join(root, 'remote-pids.json');
  const hangingCodex = [
    `#!${process.execPath}`,
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'if (process.argv[2] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
    'fs.readFileSync(0, "utf8");',
    'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
    `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ codexPid: process.pid, childPid: child.pid }));`,
    'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_hang_1" }));',
    'setTimeout(() => {}, 60000);',
  ].join('\n');
  const env = createFakeSshEnv(t, join(root, 'lifecycle-env'), { codexScript: hangingCodex });

  const goal = store.createGoal({
    title: 'Lifecycle',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const task = store.createTask({ goalId: goal.id, title: 'T1' });
  const { point: pStop } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Stop me', harness: 'codex', prompt: 'hang',
  });

  // A. Explicit stopPointRun
  const startedStop = await runner.startPointRun({ pointId: pStop.id });
  await waitFor(() => existsSync(pidFile), 5_000, 'remote pids for stop');
  const stopPids = JSON.parse(readFileSync(pidFile, 'utf8')) as { codexPid: number; childPid: number };
  assert.equal(pidAlive(stopPids.codexPid), true);
  assert.equal(pidAlive(stopPids.childPid), true);

  await runner.stopPointRun(pStop.id);
  await waitFor(() => !pidAlive(stopPids.codexPid) && !pidAlive(stopPids.childPid), 5_000, 'stop orphan cleanup');
  assert.equal(store.getRun(startedStop.run.id)?.status, 'stopped');
  assert.equal(store.getPoint(pStop.id)?.status, 'pending');

  // B. Timeout under autoAdvance
  rmSync(pidFile, { force: true });
  const prevTimeout = process.env.TRIFOLD_RUN_TIMEOUT_MS;
  process.env.TRIFOLD_RUN_TIMEOUT_MS = '600';
  t.after(() => {
    if (prevTimeout === undefined) delete process.env.TRIFOLD_RUN_TIMEOUT_MS;
    else process.env.TRIFOLD_RUN_TIMEOUT_MS = prevTimeout;
  });
  store.updateGoal(goal.id, { autoAdvance: true });
  const { point: pTimeout } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Timeout me', harness: 'codex', prompt: 'hang',
  });
  const startedTimeout = await runner.startPointRun({ pointId: pTimeout.id });
  await waitFor(() => existsSync(pidFile), 5_000, 'remote pids for timeout');
  const timeoutPids = JSON.parse(readFileSync(pidFile, 'utf8')) as { codexPid: number; childPid: number };
  await waitFor(() => store.getRun(startedTimeout.run.id)?.status === 'failed', 8_000, 'timeout finalization');
  await waitFor(() => !pidAlive(timeoutPids.codexPid) && !pidAlive(timeoutPids.childPid), 5_000, 'timeout orphan cleanup');
  assert.match(store.getRun(startedTimeout.run.id)?.error ?? '', /Run timed out/);

  // C. Graceful shutdown
  rmSync(pidFile, { force: true });
  process.env.TRIFOLD_RUN_TIMEOUT_MS = '60000';
  const { point: pShut } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Shutdown me', harness: 'codex', prompt: 'hang',
  });
  const startedShut = await runner.startPointRun({ pointId: pShut.id });
  await waitFor(() => existsSync(pidFile), 5_000, 'remote pids for shutdown');
  const shutPids = JSON.parse(readFileSync(pidFile, 'utf8')) as { codexPid: number; childPid: number };
  await runner.shutdown();
  await waitFor(() => !pidAlive(shutPids.codexPid) && !pidAlive(shutPids.childPid), 5_000, 'shutdown orphan cleanup');
  const shutRun = store.getRun(startedShut.run.id)!;
  assert.equal(shutRun.status, 'interrupted');
  assert.equal(shutRun.error, SHUT_DOWN);
});

test('PATCH /api/goals/:goalId detaches native sessions across host/mode/local-remote switches and blocks in-flight re-attachment', posixOnly, async t => {
  const { root, store, runner, api } = await startTestApp(t);
  const env = createFakeSshEnv(t, join(root, 'detach-env'));

  const { data: { goal } } = await api<{ goal: Goal }>('/api/goals', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Domain Switch',
      remote: { sshTarget: 'host-a', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
    }),
  });
  const task = store.listTasks(goal.id)[0];
  const { point: p1 } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'P1', harness: 'codex', prompt: 'initial',
  });
  const run1 = (await runner.startPointRun({ pointId: p1.id })).run;
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'initial run');
  assert.equal(store.getPoint(p1.id)?.nativeSessionId, 'thread_fresh_1');

  // 1. Same host & mode changing remoteCwd keeps nativeSessionId while marking stale
  const sameDomain = await api<{ goal: Goal; staledPointIds: string[] }>(`/api/goals/${goal.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ remote: { sshTarget: 'host-a', remoteCwd: env.remoteDir + '/sub', executionMode: 'remote-harness' } }),
  });
  assert.equal(sameDomain.status, 200);
  assert.deepEqual(sameDomain.data.staledPointIds, [p1.id]);
  assert.equal(store.getPoint(p1.id)?.nativeSessionId, 'thread_fresh_1');

  // 2. Switching executionMode (remote-harness -> local-ssh) detaches session pointers while preserving Run history
  const modeSwitch = await api<{ goal: Goal; staledPointIds: string[] }>(`/api/goals/${goal.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ remote: { sshTarget: 'host-a', remoteCwd: env.remoteDir, executionMode: 'local-ssh' } }),
  });
  assert.equal(modeSwitch.status, 200);
  const afterMode = store.getPoint(p1.id)!;
  assert.equal(afterMode.nativeSessionId, null);
  assert.equal(afterMode.nativeSessionPath, null);
  assert.equal(afterMode.sessionVersion, null);
  assert.equal(afterMode.lastRunId, run1.id);
  assert.ok(afterMode.staleCodes.includes('goal_remote_changed'));
  assert.equal(store.listRunsForPoint(p1.id)[0]?.nativeSessionId, 'thread_fresh_1');

  // Re-run in remote-harness, then test sshTarget switch
  await api(`/api/goals/${goal.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ remote: { sshTarget: 'host-a', remoteCwd: env.remoteDir, executionMode: 'remote-harness' } }),
  });
  await runner.startPointRun({ pointId: p1.id });
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'second run');
  assert.equal(store.getPoint(p1.id)?.nativeSessionId, 'thread_fresh_1');

  await api(`/api/goals/${goal.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ remote: { sshTarget: 'host-b', remoteCwd: env.remoteDir, executionMode: 'remote-harness' } }),
  });
  assert.equal(store.getPoint(p1.id)?.nativeSessionId, null);
  assert.equal(store.getPoint(p1.id)?.status, 'stale');

  // Re-run on host-b, then switch remote -> local (remote: null)
  await runner.startPointRun({ pointId: p1.id });
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'third run');
  assert.equal(store.getPoint(p1.id)?.nativeSessionId, 'thread_fresh_1');
  await api(`/api/goals/${goal.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ remote: null, cwd: root }),
  });
  assert.equal(store.getPoint(p1.id)?.nativeSessionId, null);
  assert.equal(store.getPoint(p1.id)?.status, 'stale');

  // 3. In-flight run guard: switching sshTarget while a remote-harness run is executing prevents re-attaching old session
  const gateFile = join(root, 'release-inflight');
  const slowEnv = createFakeSshEnv(t, join(root, 'inflight-env'), {
    codexScript: [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'if (process.argv[2] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'fs.readFileSync(0, "utf8");',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_old_host" }));',
      `const wait = () => { if (!fs.existsSync(${JSON.stringify(gateFile)})) return setTimeout(wait, 25);`,
      '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "finished late" } }));',
      '  process.exit(0); };',
      'wait();',
    ].join('\n'),
  });
  const g2 = store.createGoal({
    title: 'In-flight Switch',
    remote: { sshTarget: 'host-old', remoteCwd: slowEnv.remoteDir, executionMode: 'remote-harness' },
  });
  const t2 = store.createTask({ goalId: g2.id, title: 'T' });
  const { point: pInflight } = store.createPoint({
    goalId: g2.id, taskId: t2.id, title: 'Inflight', harness: 'codex', prompt: 'slow',
  });
  const inflightRun = (await runner.startPointRun({ pointId: pInflight.id })).run;
  await waitFor(() => store.getRun(inflightRun.id)?.nativeSessionId === 'thread_old_host', 5_000, 'thread.started');

  await api(`/api/goals/${g2.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ remote: { sshTarget: 'host-new', remoteCwd: slowEnv.remoteDir, executionMode: 'remote-harness' } }),
  });
  writeFileSync(gateFile, 'go');
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'inflight finish');

  const finalPoint = store.getPoint(pInflight.id)!;
  assert.equal(finalPoint.status, 'stale');
  assert.equal(finalPoint.nativeSessionId, null, 'old-host session must never re-attach after domain switch');
  assert.equal(finalPoint.sessionVersion, null);
  assert.equal(store.getRun(inflightRun.id)?.nativeSessionId, 'thread_old_host', 'Run audit keeps original thread id');
});

test('fail-closed on unsupported harnesses, local image attachments, and crash-recovered auto-resume', async t => {
  const { store, runner, api } = await startTestApp(t, { autoResumeDelaysMs: [60_000] });
  const goal = store.createGoal({
    title: 'Fail Closed',
    remote: { sshTarget: 'devbox', remoteCwd: '/remote/repo', executionMode: 'remote-harness' },
  });
  store.updateGoal(goal.id, { autoAdvance: true });
  const task = store.createTask({ goalId: goal.id, title: 'T1' });

  // 1. Unsupported harnesses rejected with HTTP 400 (no Run created, no local fallback)
  for (const harness of ['claude', 'agy', 'cursor', 'dsh'] as const) {
    const { point } = store.createPoint({
      goalId: goal.id, taskId: task.id, title: `Point ${harness}`, harness, prompt: 'do work',
    });
    const res = await api(`/api/points/${point.id}/run`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 400);
    assert.match(String(res.data.error), /only Codex/i);
    assert.equal(store.listRunsForPoint(point.id).length, 0);
  }

  // 2. Local image attachment in prompt rejected fail-closed with HTTP 400
  const imgUrl = `/api/attachments/${'a'.repeat(64)}.png`;
  const { point: pImg } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Image Prompt', harness: 'codex',
    prompt: `Check ![shot](${imgUrl})`,
  });
  await assert.rejects(() => runner.startPointRun({ pointId: pImg.id }), RemoteHarnessError);
  assert.equal(store.listRunsForPoint(pImg.id).length, 0);

  // 3. Local image attachment in answer with rerunPoint: true rejected fail-closed before mutating Point
  const { point: pGate } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Gate', harness: 'codex', prompt: 'ask',
  });
  store.updatePoint(pGate.id, {
    status: 'needs_human',
    pendingQuestion: { question: 'Proceed?', options: [], askedAt: new Date().toISOString() },
  });
  const ansRes = await api(`/api/points/${pGate.id}/answer`, {
    method: 'POST',
    body: JSON.stringify({ answer: `Use ![ref](${imgUrl})`, rerunPoint: true }),
  });
  assert.equal(ansRes.status, 400);
  assert.match(String(ansRes.data.error), /image attachments/i);
  assert.equal(store.getPoint(pGate.id)?.status, 'needs_human');

  // 4. Crash-recovered interrupted Run stays fail-closed (no auto-resume); clean SHUT_DOWN is eligible
  const { point: pCrash } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Crashed', harness: 'codex', prompt: 'work',
  });
  const crashRun = store.createRun({
    goalId: goal.id, pointId: pCrash.id, harness: 'codex', model: 'default', mode: 'fresh',
    eventsPath: join(store.runsDir, 'crash.jsonl'), compiledPrompt: 'work', nativeSessionId: 'thread_crash',
  });
  store.updatePointRuntime(pCrash.id, {
    status: 'running', activeRunId: crashRun.id, lastRunId: crashRun.id, nativeSessionId: 'thread_crash',
  });
  store.reconcileOrphanedRuns();
  assert.deepEqual(runner.getResumingPointIds(goal.id), []);
  await runner.maybeAutoAdvance(goal.id);
  assert.deepEqual(runner.getResumingPointIds(goal.id), []);

  // Bare SHUT_DOWN without confirmed remote exit stays fail-closed (never treated as proof of remote exit)
  const { point: pClean } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'UnconfirmedShutdown', harness: 'codex', prompt: 'work',
  });
  const cleanRun = store.createRun({
    goalId: goal.id, pointId: pClean.id, harness: 'codex', model: 'default', mode: 'fresh',
    eventsPath: join(store.runsDir, 'clean.jsonl'), compiledPrompt: 'work', nativeSessionId: 'thread_clean',
  });
  store.updateRun(cleanRun.id, { status: 'interrupted', endedAt: new Date(Date.now() + 60_000).toISOString(), error: SHUT_DOWN });
  store.updatePointRuntime(pClean.id, {
    status: 'failed', activeRunId: null, lastRunId: cleanRun.id, nativeSessionId: 'thread_clean',
  });
  await runner.maybeAutoAdvance(goal.id);
  assert.deepEqual(runner.getResumingPointIds(goal.id), []);
});

test('context-compiler and terminalResumeCommand isolate remote-harness prompts and resume commands', t => {
  const root = mkdtempSync(join(tmpdir(), 'trifold-rh-ctx-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new TrifoldStore(join(root, 'data'));
  t.after(() => store.close());

  const goal = store.createGoal({
    title: 'Remote Ctx',
    description: 'Ship feature',
    remote: { sshTarget: 'devbox', remoteCwd: '~/work/repo', executionMode: 'remote-harness' },
  });
  const task = store.createTask({ goalId: goal.id, title: 'Main' });
  const { point: up } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Upstream', harness: 'claude', prompt: 'design',
  });
  const upRun = store.createRun({
    goalId: goal.id, pointId: up.id, harness: 'claude', model: 'default', mode: 'fresh',
    eventsPath: join(store.runsDir, 'up.jsonl'), compiledPrompt: 'design', nativeSessionId: 'claude_1',
  });
  store.updatePointRuntime(up.id, {
    status: 'done',
    lastRunId: upRun.id,
    nativeSessionId: 'claude_1',
    conclusion: { summary: 'A'.repeat(900), artifacts: [], highlights: [], updatedAt: new Date().toISOString(), source: 'stream_extract' },
  });
  const { point: down } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Downstream', harness: 'codex', prompt: 'implement', dependsOn: [up.id],
  });

  const plan = planPointContext({
    goal,
    task,
    point: down,
    allPoints: store.listPoints(goal.id),
    edges: store.listEdges(goal.id),
    previousRuns: [],
    apiUrl: 'http://127.0.0.1:4319',
    cliPath,
    harness: 'codex',
    mode: 'auto',
  });

  assert.equal(plan.upstreams.length, 1);
  assert.equal(plan.upstreams[0].delivery, 'inline_text');
  assert.ok(plan.compiledPrompt.includes('Workspace cwd: ~/work/repo'));
  assert.ok(plan.compiledPrompt.includes('A'.repeat(900)), 'inline_text keeps full summary within 2000-char budget');
  assert.doesNotMatch(plan.compiledPrompt, /Local scratch cwd/);
  assert.doesNotMatch(plan.compiledPrompt, /ssh -o BatchMode=yes/);
  assert.doesNotMatch(plan.compiledPrompt, /TRIFOLD_CLI/);
  assert.doesNotMatch(plan.compiledPrompt, /TRIFOLD_API_URL/);
  assert.doesNotMatch(plan.compiledPrompt, /read-session/);
  assert.doesNotMatch(plan.compiledPrompt, /Use the trifold skill/);

  // terminalResumeCommand formats remote SSH resume cleanly only when Point provenance matches
  const codexRun = { harness: 'codex', nativeSessionId: 'thread_abc_123', nativeSessionPath: null } as Run;
  const boundRemotePoint = {
    harness: 'codex', nativeSessionId: 'thread_abc_123', nativeSessionPath: null, sessionVersion: 1, conclusion: null,
  } as unknown as Point;
  assert.equal(terminalResumeCommand(codexRun, goal.remote), null);
  assert.equal(
    terminalResumeCommand(codexRun, goal.remote, boundRemotePoint),
    `ssh -t -- devbox 'cd -- ~/'\\''work/repo'\\'' && codex resume thread_abc_123'`,
  );
  assert.equal(terminalResumeCommand({ harness: 'claude', nativeSessionId: 'c1' } as Run, goal.remote, boundRemotePoint), null);
  assert.equal(
    terminalResumeCommand(codexRun, { sshTarget: 'devbox', remoteCwd: '~/work/repo' }, boundRemotePoint),
    'codex resume thread_abc_123',
  );
});

test('CLI create-goal, edit, and doctor support --remote-mode end-to-end', posixOnly, async t => {
  const { root, store, apiUrl } = await startTestApp(t);
  const envOk = createFakeSshEnv(t, join(root, 'cli-ssh'));

  const cleanParentEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('TRIFOLD_')),
  );
  const cliEnv: NodeJS.ProcessEnv = {
    ...cleanParentEnv,
    TRIFOLD_API_URL: apiUrl,
    TRIFOLD_SSH_BIN: envOk.fakeSsh,
    // Fail all local harnesses so doctor proves remote-harness does not require local codex.
    TRIFOLD_CODEX_BIN: join(root, 'missing-codex'),
    TRIFOLD_CLAUDE_BIN: join(root, 'missing-claude'),
    TRIFOLD_AGY_BIN: join(root, 'missing-agy'),
    TRIFOLD_CURSOR_BIN: join(root, 'missing-cursor'),
    TRIFOLD_DSH_BIN: join(root, 'missing-dsh'),
    PATH: `${join(root, 'empty-path')}:/usr/bin:/bin`,
  };
  const runCli = async (args: string[], envOverride?: NodeJS.ProcessEnv): Promise<{ status: number; stdout: string; stderr: string }> => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], {
        cwd: root, env: envOverride ?? cliEnv, encoding: 'utf8', timeout: 15_000,
      });
      return { status: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { status: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  };

  // 1. create-goal validation & remote-harness creation (without --cwd)
  assert.equal((await runCli(['create-goal', '--title', 'Bad', '--cwd', root, '--remote-mode', 'remote-harness'])).status, 2);
  assert.equal((await runCli(['create-goal', '--title', 'Bad', '--ssh', 'devbox', '--remote-cwd', '~/r', '--remote-mode', 'nope'])).status, 2);

  const created = await runCli(['create-goal', '--title', 'CLI Remote', '--ssh', 'devbox', '--remote-cwd', envOk.remoteDir, '--remote-mode', 'remote-harness', '--json']);
  assert.equal(created.status, 0, created.stderr);
  const createdGoal = JSON.parse(created.stdout).goal as Goal;
  assert.deepEqual(createdGoal.remote, { sshTarget: 'devbox', remoteCwd: envOk.remoteDir, executionMode: 'remote-harness' });

  // Attach a fake session on a point, then switch mode via `trifold edit` and verify detachment
  const task = store.listTasks(createdGoal.id)[0];
  const { point } = store.createPoint({ goalId: createdGoal.id, taskId: task.id, title: 'P', harness: 'codex', prompt: 'x' });
  store.updatePointRuntime(point.id, { status: 'done', nativeSessionId: 'thread_cli_1', sessionVersion: 1 });

  const editedLocalSsh = await runCli(['edit', createdGoal.id, '--remote-mode', 'local-ssh', '--json']);
  assert.equal(editedLocalSsh.status, 0, editedLocalSsh.stderr);
  assert.deepEqual(store.getGoal(createdGoal.id)?.remote, { sshTarget: 'devbox', remoteCwd: envOk.remoteDir });
  assert.equal(store.getPoint(point.id)?.nativeSessionId, null);
  assert.equal(store.getPoint(point.id)?.status, 'stale');

  // Switch back to remote-harness & update ssh target
  const editedRemote = await runCli(['edit', createdGoal.id, '--ssh', 'devbox-2', '--remote-mode', 'remote-harness', '--json']);
  assert.equal(editedRemote.status, 0, editedRemote.stderr);
  assert.deepEqual(store.getGoal(createdGoal.id)?.remote, { sshTarget: 'devbox-2', remoteCwd: envOk.remoteDir, executionMode: 'remote-harness' });

  // Clear remote
  assert.equal((await runCli(['edit', createdGoal.id, '--clear-remote', '--ssh', 'devbox'])).status, 2);
  const cleared = await runCli(['edit', createdGoal.id, '--clear-remote', '--json']);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(store.getGoal(createdGoal.id)?.remote, null);

  // 2. doctor --remote-mode remote-harness
  assert.equal((await runCli(['doctor', '--remote-mode', 'remote-harness'])).status, 1);
  assert.equal((await runCli(['doctor', '--ssh', 'devbox', '--remote-mode', 'invalid'])).status, 1);

  const docOk = await runCli(['doctor', '--json', '--ssh', 'devbox', '--remote-cwd', envOk.remoteDir, '--remote-mode', 'remote-harness']);
  assert.equal(docOk.status, 0, docOk.stderr + docOk.stdout);
  const reportOk = JSON.parse(docOk.stdout);
  assert.equal(reportOk.ok, true);
  assert.equal(reportOk.ssh.ok, true);
  assert.equal(reportOk.ssh.executionMode, 'remote-harness');
  assert.equal(reportOk.ssh.remoteHarness.available, true);
  assert.equal(reportOk.ssh.remoteHarness.version, '0.181.0');

  // doctor fails when remote codex is missing
  const envMissing = createFakeSshEnv(t, join(root, 'cli-ssh-missing'), { includeCodex: false });
  const docFail = await runCli(
    ['doctor', '--json', '--ssh', 'devbox', '--remote-cwd', envMissing.remoteDir, '--remote-mode', 'remote-harness'],
    { ...cliEnv, TRIFOLD_SSH_BIN: envMissing.fakeSsh },
  );
  assert.equal(docFail.status, 1);
  const reportFail = JSON.parse(docFail.stdout);
  assert.equal(reportFail.ok, false);
  assert.equal(reportFail.ssh.ok, false);
  assert.equal(reportFail.ssh.remoteHarness.available, false);
});

test('P1-01a: dash remote process-group cleanup handles leader exit, TERM-ignoring children, stop/timeout/shutdown, and fail-closed without isolators', posixOnly, async t => {
  const dashBin = existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh';
  const trackedPids = new Set<number>();
  const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
  if (unrelated.pid) trackedPids.add(unrelated.pid);
  t.after(() => {
    for (const pid of trackedPids) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  });

  const { root, store, runner } = await startTestApp(t);
  const pidFile = join(root, 'dash-pids.json');
  const modeFile = join(root, 'dash-mode.txt');
  const dashCodex = [
    `#!${process.execPath}`,
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'if (process.argv[2] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
    'fs.readFileSync(0, "utf8");',
    `const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim() : "hang";`,
    'const child = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setTimeout(() => {}, 60000);"], { stdio: "ignore" });',
    `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ leaderPid: process.pid, childPid: child.pid }));`,
    'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_dash_1" }));',
    'if (mode === "exit-early") {',
    '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "leader done early" } }));',
    '  process.exit(0);',
    '}',
    'if (mode === "ignore-term") { process.on("SIGTERM", () => {}); }',
    'setTimeout(() => {}, 60000);',
  ].join('\n');

  const env = createFakeSshEnv(t, join(root, 'dash-env'), { codexScript: dashCodex, shellBin: dashBin });
  const goal = store.createGoal({
    title: 'Dash PGID',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const task = store.createTask({ goalId: goal.id, title: 'T1' });

  const trackPids = () => {
    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { leaderPid: number; childPid: number };
    trackedPids.add(pids.leaderPid);
    trackedPids.add(pids.childPid);
    return pids;
  };

  // 1. Normal exit where leader exits early while TERM-ignoring stdio:ignore child stays alive
  writeFileSync(modeFile, 'exit-early');
  const { point: pNormal } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Normal', harness: 'codex', prompt: 'exit early' });
  await runner.startPointRun({ pointId: pNormal.id });
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'dash normal exit');
  const normalPids = trackPids();
  await waitFor(() => !pidAlive(normalPids.leaderPid) && !pidAlive(normalPids.childPid), 5_000, 'normal exit child cleanup');
  assert.equal(store.getPoint(pNormal.id)?.status, 'done');

  // 2. Stop under dash with TERM-ignoring stdio:ignore child
  rmSync(pidFile, { force: true });
  writeFileSync(modeFile, 'hang');
  const { point: pStop } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Stop', harness: 'codex', prompt: 'hang' });
  const rStop = (await runner.startPointRun({ pointId: pStop.id })).run;
  await waitFor(() => existsSync(pidFile), 5_000, 'stop pids');
  const stopPids = trackPids();
  await runner.stopPointRun(pStop.id);
  await waitFor(() => !pidAlive(stopPids.leaderPid) && !pidAlive(stopPids.childPid), 5_000, 'dash stop child cleanup');
  assert.equal(store.getRun(rStop.id)?.status, 'stopped');

  // 3. Stop when leader ALSO ignores SIGTERM (must escalate to SIGKILL and clean whole group)
  rmSync(pidFile, { force: true });
  writeFileSync(modeFile, 'ignore-term');
  const { point: pStopKill } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'StopKill', harness: 'codex', prompt: 'ignore term' });
  await runner.startPointRun({ pointId: pStopKill.id });
  await waitFor(() => existsSync(pidFile), 5_000, 'stop-kill pids');
  const stopKillPids = trackPids();
  await runner.stopPointRun(pStopKill.id);
  await waitFor(() => !pidAlive(stopKillPids.leaderPid) && !pidAlive(stopKillPids.childPid), 5_000, 'dash stop-kill child cleanup');

  // 4. Timeout under dash with TERM-ignoring child
  rmSync(pidFile, { force: true });
  writeFileSync(modeFile, 'hang');
  const prevTimeout = process.env.TRIFOLD_RUN_TIMEOUT_MS;
  process.env.TRIFOLD_RUN_TIMEOUT_MS = '500';
  t.after(() => {
    if (prevTimeout === undefined) delete process.env.TRIFOLD_RUN_TIMEOUT_MS;
    else process.env.TRIFOLD_RUN_TIMEOUT_MS = prevTimeout;
  });
  store.updateGoal(goal.id, { autoAdvance: true });
  const { point: pTo } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Timeout', harness: 'codex', prompt: 'hang' });
  const rTo = (await runner.startPointRun({ pointId: pTo.id })).run;
  await waitFor(() => existsSync(pidFile), 5_000, 'timeout pids');
  const toPids = trackPids();
  await waitFor(() => store.getRun(rTo.id)?.status === 'failed', 10_000, 'timeout run failed');
  await waitFor(() => !pidAlive(toPids.leaderPid) && !pidAlive(toPids.childPid), 5_000, 'dash timeout child cleanup');

  // 5. Shutdown under dash with TERM-ignoring child
  rmSync(pidFile, { force: true });
  process.env.TRIFOLD_RUN_TIMEOUT_MS = '60000';
  const { point: pShut } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Shutdown', harness: 'codex', prompt: 'hang' });
  const rShut = (await runner.startPointRun({ pointId: pShut.id })).run;
  await waitFor(() => existsSync(pidFile), 5_000, 'shutdown pids');
  const shutPids = trackPids();
  await runner.shutdown();
  await waitFor(() => !pidAlive(shutPids.leaderPid) && !pidAlive(shutPids.childPid), 5_000, 'dash shutdown child cleanup');
  assert.equal(store.getRun(rShut.id)?.status, 'interrupted');

  // Unrelated process must never be harmed
  assert.equal(pidAlive(unrelated.pid!), true, 'unrelated process must remain alive');

  // 6. Fail-closed when remote host lacks setsid, python3, and perl (both probe and direct wrapper refuse before launching codex)
  const envNoIso = createFakeSshEnv(t, join(root, 'no-iso-env'), { shellBin: dashBin, noIsolators: true });
  const probeNoIso = await testSshWorkspace({ sshTarget: 'devbox', remoteCwd: envNoIso.remoteDir, executionMode: 'remote-harness' });
  assert.equal(probeNoIso.ok, false);
  assert.match(probeNoIso.error ?? '', /process-group|setsid|python3|perl/i);
  const directInv = buildRemoteCodexInvocation({
    remote: { sshTarget: 'devbox', remoteCwd: envNoIso.remoteDir, executionMode: 'remote-harness' },
    codexArgsBeforeStdin: ['exec'],
    includePwdCwd: true,
  });
  let directCode = 0;
  let directStderr = '';
  try {
    await execFileAsync(directInv.bin, directInv.args, { env: directInv.env, encoding: 'utf8', timeout: 10_000 });
  } catch (err) {
    const e = err as { code?: number; stderr?: string };
    directCode = e.code ?? 1;
    directStderr = e.stderr ?? '';
  }
  assert.equal(directCode, 69);
  assert.match(directStderr, /process-group isolation/i);
  assert.equal(envNoIso.readCodexCalls().length, 0);

  // 7. Disconnect watchdog under dash: when fake sshd dies (SIGKILL), wrapper cleans up leader + TERM-ignoring child
  const wdPidFile = join(root, 'wd-pids.json');
  const wdCodex = [
    `#!${process.execPath}`,
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'if (process.argv[2] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
    'fs.readFileSync(0, "utf8");',
    'const child = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setTimeout(() => {}, 60000);"], { stdio: "ignore" });',
    `fs.writeFileSync(${JSON.stringify(wdPidFile)}, JSON.stringify({ leaderPid: process.pid, childPid: child.pid }));`,
    'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_wd_1" }));',
    'process.on("SIGTERM", () => {});',
    'setTimeout(() => {}, 60000);',
  ].join('\n');
  const envWd = createFakeSshEnv(t, join(root, 'wd-env'), { codexScript: wdCodex, shellBin: dashBin, detachedRemote: true });
  const wdGoal = store.createGoal({
    title: 'Watchdog',
    remote: { sshTarget: 'devbox', remoteCwd: envWd.remoteDir, executionMode: 'remote-harness' },
  });
  const wdTask = store.createTask({ goalId: wdGoal.id, title: 'T' });
  const { point: pWd } = store.createPoint({ goalId: wdGoal.id, taskId: wdTask.id, title: 'WD', harness: 'codex', prompt: 'hang' });
  const wdRunner = new HarnessRunner({ store, eventBus: new TrifoldEventBus(), apiUrl: 'http://127.0.0.1:0', cliPath });
  t.after(() => wdRunner.shutdown());
  const wdStarted = await wdRunner.startPointRun({ pointId: pWd.id });
  await waitFor(() => existsSync(wdPidFile) && Boolean(store.getRun(wdStarted.run.id)?.pid), 5_000, 'watchdog pids');
  const wdPids = JSON.parse(readFileSync(wdPidFile, 'utf8')) as { leaderPid: number; childPid: number };
  trackedPids.add(wdPids.leaderPid);
  trackedPids.add(wdPids.childPid);
  const sshPid = store.getRun(wdStarted.run.id)!.pid!;
  // Kill ONLY the fake ssh parent (not the remote PGID) to simulate sshd disconnect
  process.kill(sshPid, 'SIGKILL');
  await waitFor(() => !pidAlive(wdPids.leaderPid) && !pidAlive(wdPids.childPid), 8_000, 'watchdog cleanup after sshd disconnect');
  await waitFor(() => !wdRunner.getLiveRunIds().length, 5_000, 'watchdog run finalized');
  assert.equal(pidAlive(unrelated.pid!), true, 'unrelated process must remain alive after watchdog cleanup');
});

test('P1-01b: disconnect/unconfirmed exit never auto-resumes (live or after restart), confirmed exit recovers, and no-newline banner preserves thread.started', posixOnly, async t => {
  const { root, store, eventBus, runner } = await startTestApp(t, { autoResumeDelaysMs: [60_000] });

  // 1. No-newline banner "welcome> " must not swallow thread.started; protocol markers must not leak into events
  const envBanner = createFakeSshEnv(t, join(root, 'banner-env'), { banner: 'welcome> ' });
  const gBanner = store.createGoal({
    title: 'Banner',
    remote: { sshTarget: 'devbox', remoteCwd: envBanner.remoteDir, executionMode: 'remote-harness' },
  });
  const tBanner = store.createTask({ goalId: gBanner.id, title: 'T' });
  const { point: pBanner } = store.createPoint({ goalId: gBanner.id, taskId: tBanner.id, title: 'BannerRun', harness: 'codex', prompt: 'hi' });
  const rBanner = (await runner.startPointRun({ pointId: pBanner.id })).run;
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'banner run');
  const pBannerDone = store.getPoint(pBanner.id)!;
  assert.equal(pBannerDone.status, 'done');
  assert.equal(pBannerDone.nativeSessionId, 'thread_fresh_1', 'no-newline banner must not swallow thread.started');
  const bannerEventsRaw = readFileSync(rBanner.eventsPath, 'utf8');
  assert.doesNotMatch(bannerEventsRaw, /__TRIFOLD_REMOTE_/);

  // 2. SSH disconnect ("Connection reset by peer" + exit 255) after thread.started must NOT schedule auto-resume (live or after restart)
  const envDrop = createFakeSshEnv(t, join(root, 'drop-env'), {
    customSshHandler: [
      'if (remoteCmd.includes("TRIFOLD_SSH_PROBE")) { /* let probe pass */ } else {',
      '  const m = /_tf_token=(?:\x27|\x27\\\\\x27\x27)([0-9a-f]+)/.exec(remoteCmd);',
      '  if (m) process.stdout.write("\\n__TRIFOLD_REMOTE_START__:" + m[1] + "\\n");',
      '  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thread_drop_1" }) + "\\n");',
      '  process.stderr.write("Connection reset by peer\\n");',
      '  process.exit(255);',
      '}',
    ].join('\n'),
  });
  const gDrop = store.createGoal({
    title: 'Drop',
    remote: { sshTarget: 'devbox', remoteCwd: envDrop.remoteDir, executionMode: 'remote-harness' },
  });
  store.updateGoal(gDrop.id, { autoAdvance: true });
  const tDrop = store.createTask({ goalId: gDrop.id, title: 'T' });
  const { point: pDrop } = store.createPoint({ goalId: gDrop.id, taskId: tDrop.id, title: 'DropRun', harness: 'codex', prompt: 'work' });
  const rDrop = (await runner.startPointRun({ pointId: pDrop.id })).run;
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'drop run');
  assert.equal(store.getPoint(pDrop.id)?.status, 'failed');
  assert.equal(store.getPoint(pDrop.id)?.nativeSessionId, 'thread_drop_1');
  assert.deepEqual(runner.getResumingPointIds(gDrop.id), [], 'SSH disconnect with unknown remote exit must not auto-resume');
  assert.doesNotMatch(readFileSync(rDrop.eventsPath, 'utf8'), /__TRIFOLD_REMOTE_/);

  // Simulate server restart: fresh HarnessRunner must remain fail-closed for the disconnected run
  const restartedDrop = new HarnessRunner({ store, eventBus, apiUrl: 'http://127.0.0.1:0', cliPath, autoResumeDelaysMs: [60_000] });
  t.after(() => restartedDrop.shutdown());
  await restartedDrop.maybeAutoAdvance(gDrop.id);
  assert.deepEqual(restartedDrop.getResumingPointIds(gDrop.id), [], 'restarted runner must stay conservative on unknown remote exit');

  // 3. Bare SHUT_DOWN / RUN_TIMED_OUT without confirmed remote exit must NOT auto-resume
  const { point: pBareShut } = store.createPoint({ goalId: gDrop.id, taskId: tDrop.id, title: 'BareShut', harness: 'codex', prompt: 'work' });
  const bareShutRun = store.createRun({
    goalId: gDrop.id, pointId: pBareShut.id, harness: 'codex', model: 'default', mode: 'fresh',
    eventsPath: join(store.runsDir, 'bare-shut.jsonl'), compiledPrompt: 'work', nativeSessionId: 'thread_bare_shut',
  });
  store.updateRun(bareShutRun.id, { status: 'interrupted', endedAt: new Date(Date.now() + 60_000).toISOString(), error: SHUT_DOWN, pid: 999999 });
  store.updatePointRuntime(pBareShut.id, { status: 'failed', activeRunId: null, lastRunId: bareShutRun.id, nativeSessionId: 'thread_bare_shut' });
  await restartedDrop.maybeAutoAdvance(gDrop.id);
  assert.deepEqual(restartedDrop.getResumingPointIds(gDrop.id), [], 'bare SHUT_DOWN without remote exit proof must not auto-resume');

  // 3b. Timeout where remote signal SSH fails (unconfirmed remote exit) must NOT auto-resume even though RUN_TIMED_OUT occurred
  const unconfToPidFile = join(root, 'unconf-to.pid');
  const unconfToTracked: number[] = [];
  t.after(() => {
    for (const pid of unconfToTracked) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  });
  const envUnconfTo = createFakeSshEnv(t, join(root, 'unconf-to-env'), {
    failSignalSsh: true,
    codexScript: [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'if (process.argv[2] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'fs.readFileSync(0, "utf8");',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_unconf_to" }));',
      `fs.writeFileSync(${JSON.stringify(unconfToPidFile)}, String(process.pid));`,
      'setTimeout(() => {}, 60000);',
    ].join('\n'),
  });
  const prevTo = process.env.TRIFOLD_RUN_TIMEOUT_MS;
  // Allow enough headroom for nested fake SSH + Node child startup to persist the PID file under load.
  process.env.TRIFOLD_RUN_TIMEOUT_MS = '1500';
  t.after(() => {
    if (prevTo === undefined) delete process.env.TRIFOLD_RUN_TIMEOUT_MS;
    else process.env.TRIFOLD_RUN_TIMEOUT_MS = prevTo;
  });
  const gUnconfTo = store.createGoal({
    title: 'Unconfirmed Timeout',
    remote: { sshTarget: 'devbox', remoteCwd: envUnconfTo.remoteDir, executionMode: 'remote-harness' },
  });
  store.updateGoal(gUnconfTo.id, { autoAdvance: true });
  const tUnconfTo = store.createTask({ goalId: gUnconfTo.id, title: 'T' });
  const { point: pUnconfTo } = store.createPoint({ goalId: gUnconfTo.id, taskId: tUnconfTo.id, title: 'UnconfTo', harness: 'codex', prompt: 'hang' });
  const rUnconfTo = (await runner.startPointRun({ pointId: pUnconfTo.id })).run;
  await waitFor(() => existsSync(unconfToPidFile), 5_000, 'unconfirmed timeout pid');
  unconfToTracked.push(Number(readFileSync(unconfToPidFile, 'utf8').trim()));
  await waitFor(() => store.getRun(rUnconfTo.id)?.status === 'failed', 10_000, 'unconfirmed timeout finalization');
  assert.match(store.getRun(rUnconfTo.id)?.error ?? '', /unconfirmed/i);
  assert.deepEqual(runner.getResumingPointIds(gUnconfTo.id), [], 'timeout without remote exit confirmation must not auto-resume');
  await restartedDrop.maybeAutoAdvance(gUnconfTo.id);
  assert.deepEqual(restartedDrop.getResumingPointIds(gUnconfTo.id), [], 'unconfirmed timeout stays conservative after restart');
  if (prevTo === undefined) delete process.env.TRIFOLD_RUN_TIMEOUT_MS;
  else process.env.TRIFOLD_RUN_TIMEOUT_MS = prevTo;

  // 4. Confirmed transient remote failure (wrapper emits exit confirmation) DOES schedule auto-resume (live and after restart)
  const envTransient = createFakeSshEnv(t, join(root, 'transient-env'), {
    codexScript: [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'if (process.argv[2] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'fs.readFileSync(0, "utf8");',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_429_1" }));',
      'process.stderr.write("request failed 429 Too Many Requests\\n");',
      'process.exit(1);',
    ].join('\n'),
  });
  const gTrans = store.createGoal({
    title: 'Transient Confirmed',
    remote: { sshTarget: 'devbox', remoteCwd: envTransient.remoteDir, executionMode: 'remote-harness' },
  });
  store.updateGoal(gTrans.id, { autoAdvance: true });
  const tTrans = store.createTask({ goalId: gTrans.id, title: 'T' });
  const { point: pTrans } = store.createPoint({ goalId: gTrans.id, taskId: tTrans.id, title: 'RateLimited', harness: 'codex', prompt: 'work' });
  const rTrans = (await runner.startPointRun({ pointId: pTrans.id })).run;
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'transient run');
  assert.equal(store.getPoint(pTrans.id)?.status, 'failed');
  assert.deepEqual(runner.getResumingPointIds(gTrans.id), [pTrans.id], 'confirmed remote transient exit must remain auto-resumable');
  assert.doesNotMatch(readFileSync(rTrans.eventsPath, 'utf8'), /__TRIFOLD_REMOTE_/);

  const restartedTrans = new HarnessRunner({ store, eventBus, apiUrl: 'http://127.0.0.1:0', cliPath, autoResumeDelaysMs: [60_000] });
  t.after(() => restartedTrans.shutdown());
  await restartedTrans.maybeAutoAdvance(gTrans.id);
  assert.deepEqual(restartedTrans.getResumingPointIds(gTrans.id), [pTrans.id], 'confirmed remote exit stays resumable after restart');

  // 5. Graceful shutdown with confirmed remote exit DOES remain auto-resumable after restart
  const shutPidFile = join(root, 'confirmed-shut.pid');
  const envConfirmedShut = createFakeSshEnv(t, join(root, 'confirmed-shut-env'), {
    codexScript: [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'if (process.argv[2] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'fs.readFileSync(0, "utf8");',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_shut_confirmed" }));',
      `fs.writeFileSync(${JSON.stringify(shutPidFile)}, String(process.pid));`,
      'setTimeout(() => {}, 60000);',
    ].join('\n'),
  });
  const gShut = store.createGoal({
    title: 'Confirmed Shutdown',
    remote: { sshTarget: 'devbox', remoteCwd: envConfirmedShut.remoteDir, executionMode: 'remote-harness' },
  });
  store.updateGoal(gShut.id, { autoAdvance: true });
  const tShut = store.createTask({ goalId: gShut.id, title: 'T' });
  const { point: pShut } = store.createPoint({ goalId: gShut.id, taskId: tShut.id, title: 'ShutConfirmed', harness: 'codex', prompt: 'work' });
  const runnerToShut = new HarnessRunner({ store, eventBus, apiUrl: 'http://127.0.0.1:0', cliPath, autoResumeDelaysMs: [60_000] });
  await runnerToShut.startPointRun({ pointId: pShut.id });
  await waitFor(() => existsSync(shutPidFile), 5_000, 'confirmed shutdown pid');
  await runnerToShut.shutdown();
  const afterShutRunner = new HarnessRunner({ store, eventBus, apiUrl: 'http://127.0.0.1:0', cliPath, autoResumeDelaysMs: [60_000] });
  t.after(() => afterShutRunner.shutdown());
  await afterShutRunner.maybeAutoAdvance(gShut.id);
  assert.deepEqual(afterShutRunner.getResumingPointIds(gShut.id), [pShut.id], 'graceful shutdown with confirmed remote exit resumes after restart');
});

test('P1-02: local import isolation, terminalResumeCommand provenance, and pending+nativeSessionId remoteCwd sync', posixOnly, async t => {
  const { root, store, runner, api } = await startTestApp(t);
  const localCodexHome = join(root, 'local-codex-home');
  const rolloutDir = join(localCodexHome, 'sessions', '2026', '12', '21');
  mkdirSync(rolloutDir, { recursive: true });
  const localSid = 'local-only-01999999-aaaa-7bbb-8ccc-1234567890ab';
  const rolloutPath = join(rolloutDir, `rollout-2026-12-21T01-00-00-${localSid}.jsonl`);
  writeFileSync(rolloutPath, [
    JSON.stringify({ type: 'session_meta', payload: { id: localSid, cwd: root } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'local prompt' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'local reply' } }),
  ].join('\n') + '\n');

  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = localCodexHome;
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  const remoteGoal = store.createGoal({
    title: 'Remote Goal',
    remote: { sshTarget: 'host-a', remoteCwd: '/srv/a', executionMode: 'remote-harness' },
  });
  const remoteTask = store.createTask({ goalId: remoteGoal.id, title: 'T1' });

  // 1. Single local import into remote-harness Goal must be snapshot-only (no local session ID/path bound)
  const imported = await runner.importNativeSession({
    goalId: remoteGoal.id,
    taskId: remoteTask.id,
    harness: 'codex',
    sessionId: localSid,
    path: rolloutPath,
    title: 'Imported Local',
  });
  assert.equal(imported.point.nativeSessionId, null);
  assert.equal(imported.point.nativeSessionPath, null);
  assert.equal(imported.point.sessionVersion, null);
  assert.equal(imported.run.nativeSessionId, null);
  assert.equal(imported.run.nativeSessionPath, null);
  assert.equal(imported.point.conclusion?.source, 'native_import');

  // Cannot resume_self or append_upstream/fork_upstream using the imported Point
  const selfPlan = planPointContext({
    goal: remoteGoal, task: remoteTask, point: imported.point,
    allPoints: store.listPoints(remoteGoal.id), edges: store.listEdges(remoteGoal.id),
    previousRuns: store.listRunsForPoint(imported.point.id),
    apiUrl: 'http://127.0.0.1:4319', cliPath, mode: 'resume',
  });
  assert.equal(selfPlan.sessionStrategy, 'fresh');
  assert.equal(selfPlan.inheritNativeSessionId, null);

  const { point: downstream } = store.createPoint({
    goalId: remoteGoal.id, taskId: remoteTask.id, title: 'Downstream', harness: 'codex',
    prompt: 'continue', dependsOn: [imported.point.id],
  });
  const downPlan = planPointContext({
    goal: remoteGoal, task: remoteTask, point: downstream,
    allPoints: store.listPoints(remoteGoal.id), edges: store.listEdges(remoteGoal.id),
    previousRuns: [], apiUrl: 'http://127.0.0.1:4319', cliPath, mode: 'auto',
  });
  assert.equal(downPlan.sessionStrategy, 'fresh');
  assert.equal(downPlan.inheritNativeSessionId, null);

  // 2. Batch organize commit into existing remote-harness Goal must also be snapshot-only
  const batchRes = await runner.commitOrganizedGoals({
    sessions: [{ harness: 'codex', sessionId: localSid, path: rolloutPath, title: 'Batch Local', cwd: root }],
    plan: {
      mode: 'deterministic',
      warnings: [],
      goals: [{
        targetGoalId: remoteGoal.id,
        title: remoteGoal.title,
        cwd: root,
        tasks: [{
          title: 'Imported Batch',
          sessionIds: [localSid],
          followUps: [{ title: 'Follow', prompt: 'next', dependsOn: [localSid] }],
        }],
      }],
    },
  });
  const batchPointId = batchRes.goals[0].createdPointIds[0];
  const batchPoint = store.getPoint(batchPointId)!;
  assert.equal(batchPoint.nativeSessionId, null);
  assert.equal(batchPoint.nativeSessionPath, null);
  const followPoint = store.getPoint(batchRes.goals[0].createdPointIds[1])!;
  const followPlan = planPointContext({
    goal: remoteGoal, task: store.getTask(followPoint.taskId)!, point: followPoint,
    allPoints: store.listPoints(remoteGoal.id), edges: store.listEdges(remoteGoal.id),
    previousRuns: [], apiUrl: 'http://127.0.0.1:4319', cliPath, mode: 'auto',
  });
  assert.equal(followPlan.sessionStrategy, 'fresh');
  assert.equal(followPlan.inheritNativeSessionId, null);

  // Defense-in-depth: even if a legacy DB row in remote-harness has a local nativeSessionPath, context-compiler refuses reuse
  const { point: legacyLocal } = store.createPoint({
    goalId: remoteGoal.id, taskId: remoteTask.id, title: 'LegacyLocal', harness: 'codex', prompt: 'legacy',
  });
  store.updatePointRuntime(legacyLocal.id, {
    status: 'done', nativeSessionId: localSid, nativeSessionPath: rolloutPath, sessionVersion: 0,
    conclusion: { summary: 'legacy', artifacts: [], highlights: [], updatedAt: new Date().toISOString(), source: 'native_import' },
  });
  const legacySelf = planPointContext({
    goal: remoteGoal, task: remoteTask, point: store.getPoint(legacyLocal.id)!,
    allPoints: store.listPoints(remoteGoal.id), edges: store.listEdges(remoteGoal.id),
    previousRuns: [], apiUrl: 'http://127.0.0.1:4319', cliPath, mode: 'resume',
  });
  assert.equal(legacySelf.sessionStrategy, 'fresh');
  assert.equal(legacySelf.inheritNativeSessionId, null);

  // 3. terminalResumeCommand provenance isolation across domain switches and moves
  const hostARemote = { sshTarget: 'host-a', remoteCwd: '/srv/a', executionMode: 'remote-harness' as const };
  const hostBRemote = { sshTarget: 'host-b', remoteCwd: '/srv/b', executionMode: 'remote-harness' as const };
  const runA = { id: 'r_a', harness: 'codex', nativeSessionId: 'thread_host_a', nativeSessionPath: null } as Run;
  const runB = { id: 'r_b', harness: 'codex', nativeSessionId: 'thread_host_b', nativeSessionPath: null } as Run;
  const boundPointA = { harness: 'codex', nativeSessionId: 'thread_host_a', nativeSessionPath: null, sessionVersion: 1, conclusion: null } as unknown as Point;
  const detachedPoint = { harness: 'codex', nativeSessionId: null, nativeSessionPath: null, sessionVersion: null, conclusion: null } as unknown as Point;
  const boundPointB = { harness: 'codex', nativeSessionId: 'thread_host_b', nativeSessionPath: null, sessionVersion: 2, conclusion: null } as unknown as Point;

  // Same-domain works
  assert.equal(
    terminalResumeCommand(runA, hostARemote, boundPointA),
    `ssh -t -- host-a 'cd -- '\\''/srv/a'\\'' && codex resume thread_host_a'`,
  );
  // A -> B detached: never emits ssh host-b ... resume thread_host_a
  assert.equal(terminalResumeCommand(runA, hostBRemote, detachedPoint), null);
  // A -> B then ran B: runB works on B, historical runA returns null
  assert.equal(
    terminalResumeCommand(runB, hostBRemote, boundPointB),
    `ssh -t -- host-b 'cd -- '\\''/srv/b'\\'' && codex resume thread_host_b'`,
  );
  assert.equal(terminalResumeCommand(runA, hostBRemote, boundPointB), null);
  // Cleared remote (remote: null) or switched to local-ssh after A: never emits local `codex resume thread_host_a`
  assert.equal(terminalResumeCommand(runA, null, detachedPoint), null);
  assert.equal(terminalResumeCommand(runA, { sshTarget: 'host-a', remoteCwd: '/srv/a' }, detachedPoint), null);
  // Local Goal preserves local non-remote historical runs and verified local rollout runs
  assert.equal(
    terminalResumeCommand({ id: 'r_c', harness: 'claude', nativeSessionId: 'c_1', nativeSessionPath: null } as Run, null, detachedPoint),
    'claude --resume c_1',
  );
  assert.equal(
    terminalResumeCommand({ id: 'r_l', harness: 'codex', nativeSessionId: 'local_1', nativeSessionPath: rolloutPath } as Run, null, detachedPoint),
    'codex resume local_1',
  );
  // Cross-goal move detaches session so historical Run never produces misleading command
  const moveTargetGoal = store.createGoal({ title: 'Move Target', remote: hostBRemote });
  const { point: movable } = store.createPoint({ goalId: remoteGoal.id, taskId: remoteTask.id, title: 'Movable', harness: 'codex', prompt: 'x' });
  const moveRun = store.createRun({
    goalId: remoteGoal.id, pointId: movable.id, harness: 'codex', model: 'default', mode: 'fresh',
    eventsPath: join(store.runsDir, 'move.jsonl'), compiledPrompt: 'x', nativeSessionId: 'thread_moved_a',
  });
  store.updatePointRuntime(movable.id, { status: 'done', lastRunId: moveRun.id, nativeSessionId: 'thread_moved_a', sessionVersion: 1 });
  const moved = store.movePoint(movable.id, { targetGoalId: moveTargetGoal.id })!;
  assert.equal(moved.point.nativeSessionId, null);
  assert.equal(terminalResumeCommand(moveRun, moveTargetGoal.remote, moved.point), null);
  // Missing point (unproven origin): returns null
  assert.equal(terminalResumeCommand(runA, hostARemote), null);

  // 4. Stopped pending Point retaining nativeSessionId gets goal_remote_changed & new remoteCwd on resume
  const stopPidFile = join(root, 'cwd-sync.pid');
  const dir1 = join(root, 'cwd-v1');
  const dir2 = join(root, 'cwd-v2');
  mkdirSync(dir1, { recursive: true });
  mkdirSync(dir2, { recursive: true });
  const envSync = createFakeSshEnv(t, join(root, 'sync-env'), {
    codexScript: [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'const prompt = fs.readFileSync(0, "utf8");',
      `fs.appendFileSync(${JSON.stringify(join(root, 'sync-calls.jsonl'))}, JSON.stringify({ args, cwd: process.cwd(), prompt }) + "\\n");`,
      'if (args[1] === "resume") {',
      '  console.log(JSON.stringify({ type: "thread.started", thread_id: args[args.length - 2] }));',
      '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "resumed in " + process.cwd() } }));',
      '  process.exit(0);',
      '}',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_sync_1" }));',
      `fs.writeFileSync(${JSON.stringify(stopPidFile)}, String(process.pid));`,
      'setTimeout(() => {}, 60000);',
    ].join('\n'),
  });
  const gSync = store.createGoal({
    title: 'Cwd Sync',
    remote: { sshTarget: 'devbox', remoteCwd: dir1, executionMode: 'remote-harness' },
  });
  const tSync = store.createTask({ goalId: gSync.id, title: 'T' });
  const { point: pSync } = store.createPoint({ goalId: gSync.id, taskId: tSync.id, title: 'SyncPoint', harness: 'codex', prompt: 'work' });
  await runner.startPointRun({ pointId: pSync.id });
  await waitFor(() => existsSync(stopPidFile), 5_000, 'sync stop pid');
  await runner.stopPointRun(pSync.id);

  const stoppedPt = store.getPoint(pSync.id)!;
  assert.equal(stoppedPt.status, 'pending');
  assert.equal(stoppedPt.nativeSessionId, 'thread_sync_1');

  const patchCwd = await api(`/api/goals/${gSync.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ remote: { sshTarget: 'devbox', remoteCwd: dir2, executionMode: 'remote-harness' } }),
  });
  assert.equal(patchCwd.status, 200);

  const afterCwd = store.getPoint(pSync.id)!;
  assert.equal(afterCwd.status, 'pending');
  assert.equal(afterCwd.nativeSessionId, 'thread_sync_1');
  assert.ok(afterCwd.staleCodes.includes('goal_remote_changed'), 'pending point with retained session must record goal_remote_changed');

  const resumePlan = planPointContext({
    goal: store.getGoal(gSync.id)!, task: tSync, point: afterCwd,
    allPoints: store.listPoints(gSync.id), edges: store.listEdges(gSync.id),
    previousRuns: store.listRunsForPoint(pSync.id),
    apiUrl: 'http://127.0.0.1:4319', cliPath, mode: 'resume',
  });
  assert.equal(resumePlan.sessionStrategy, 'resume_self');
  assert.ok(resumePlan.compiledPrompt.includes(`Workspace cwd: ${dir2}`), 'resume prompt must include new remoteCwd');
  await runner.startPointRun({ pointId: pSync.id, mode: 'resume' });
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'resumed run in new remoteCwd');
  const syncCalls = readFileSync(join(root, 'sync-calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const resumedCall = syncCalls.at(-1);
  assert.equal(realpathSync(resumedCall.cwd), realpathSync(dir2));
  assert.ok(resumedCall.prompt.includes(`Workspace cwd: ${dir2}`));
  assert.equal(store.getPoint(pSync.id)?.status, 'done');
});

test('P1-03: mixed waves validate before any launch and autoAdvance skips unsupported points without starving valid work', posixOnly, async t => {
  const { root, store, runner, api } = await startTestApp(t);
  const env = createFakeSshEnv(t, join(root, 'wave-env'));
  const imgUrl = `/api/attachments/${'b'.repeat(64)}.png`;

  // 1. Manual run-ready [Codex, Claude] -> 400 and ZERO runs started
  const g1 = store.createGoal({
    title: 'Wave Codex First',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const t1 = store.createTask({ goalId: g1.id, title: 'T' });
  const { point: g1Codex } = store.createPoint({ goalId: g1.id, taskId: t1.id, title: 'Codex', harness: 'codex', prompt: 'ok' });
  const { point: g1Claude } = store.createPoint({ goalId: g1.id, taskId: t1.id, title: 'Claude', harness: 'claude', prompt: 'unsupported' });
  const res1 = await api(`/api/goals/${g1.id}/run-ready`, { method: 'POST', body: '{}' });
  assert.equal(res1.status, 400);
  assert.equal(store.listRunsForPoint(g1Codex.id).length, 0, 'Codex must not start when wave contains Claude');
  assert.equal(store.listRunsForPoint(g1Claude.id).length, 0);

  // 2. Manual run-ready [Claude, Codex] -> 400 and ZERO runs started
  const g2 = store.createGoal({
    title: 'Wave Claude First',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const t2 = store.createTask({ goalId: g2.id, title: 'T' });
  const { point: g2Claude } = store.createPoint({ goalId: g2.id, taskId: t2.id, title: 'Claude', harness: 'claude', prompt: 'unsupported' });
  const { point: g2Codex } = store.createPoint({ goalId: g2.id, taskId: t2.id, title: 'Codex', harness: 'codex', prompt: 'ok' });
  const res2 = await api(`/api/goals/${g2.id}/run-ready`, { method: 'POST', body: '{}' });
  assert.equal(res2.status, 400);
  assert.equal(store.listRunsForPoint(g2Codex.id).length, 0);
  assert.equal(store.listRunsForPoint(g2Claude.id).length, 0);

  // 3. Manual run-ready [Codex(ok), Codex(attachment)] -> 400 and ZERO runs started
  const g3 = store.createGoal({
    title: 'Wave Attachment Mixed',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const t3 = store.createTask({ goalId: g3.id, title: 'T' });
  const { point: g3Ok } = store.createPoint({ goalId: g3.id, taskId: t3.id, title: 'Ok', harness: 'codex', prompt: 'ok' });
  const { point: g3Img } = store.createPoint({ goalId: g3.id, taskId: t3.id, title: 'Img', harness: 'codex', prompt: `see ![img](${imgUrl})` });
  const res3 = await api(`/api/goals/${g3.id}/run-ready`, { method: 'POST', body: '{}' });
  assert.equal(res3.status, 400);
  assert.equal(store.listRunsForPoint(g3Ok.id).length, 0, 'valid Codex must not start when sibling has attachment');
  assert.equal(store.listRunsForPoint(g3Img.id).length, 0);

  // 4. autoAdvance maxConcurrency=1 with [Claude, Codex(attachment), Codex(ok)] must NOT starve valid Codex
  const g4 = store.createGoal({
    title: 'Auto No Starve',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
    maxConcurrency: 1,
  });
  store.updateGoal(g4.id, { autoAdvance: true });
  const t4 = store.createTask({ goalId: g4.id, title: 'T' });
  const { point: g4Claude } = store.createPoint({ goalId: g4.id, taskId: t4.id, title: 'Claude', harness: 'claude', prompt: 'unsupported' });
  const { point: g4Img } = store.createPoint({ goalId: g4.id, taskId: t4.id, title: 'Img', harness: 'codex', prompt: `see ![img](${imgUrl})` });
  const { point: g4Codex } = store.createPoint({ goalId: g4.id, taskId: t4.id, title: 'Codex', harness: 'codex', prompt: 'ok' });

  const autoWave = await runner.maybeAutoAdvance(g4.id);
  assert.equal(autoWave.startedRuns.length, 1);
  assert.equal(autoWave.startedRuns[0].pointId, g4Codex.id);
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'auto non-starved codex run');
  assert.equal(store.getPoint(g4Codex.id)?.status, 'done');
  assert.equal(store.listRunsForPoint(g4Claude.id).length, 0);
  assert.equal(store.listRunsForPoint(g4Img.id).length, 0);
  assert.equal(runner.selectWave({ goalId: g4.id }, true).eligible.length, 0, 'unsupported points must not report as queued');
});

test('P1-04: attachment fail-closed checks untruncated upstream summaries, highlights, decisions, and rerun answers without consuming gates', posixOnly, async t => {
  const { root, store, api } = await startTestApp(t);
  const env = createFakeSshEnv(t, join(root, 'att-env'));
  const imgUrl = `/api/attachments/${'c'.repeat(64)}.png`;

  const goal = store.createGoal({
    title: 'Attachment Raw Sources',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const task = store.createTask({ goalId: goal.id, title: 'T' });

  // 1. Long upstream summary (>6000 chars) with attachment in the middle truncated out of compiledPrompt
  const { point: up } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Upstream', harness: 'codex', prompt: 'design' });
  const longSummary = `${'a'.repeat(3000)}\n\n![diagram](${imgUrl})\n\n${'b'.repeat(3000)}`;
  store.updatePointRuntime(up.id, {
    status: 'done',
    conclusion: { summary: longSummary, artifacts: [], highlights: [], updatedAt: new Date().toISOString(), source: 'human_edit' },
  });
  const { point: down } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Downstream', harness: 'codex', prompt: 'implement', dependsOn: [up.id],
  });
  const downRes = await api(`/api/points/${down.id}/run`, { method: 'POST', body: '{}' });
  assert.equal(downRes.status, 400);
  assert.match(String(downRes.data.error), /image attachments/i);
  assert.equal(store.listRunsForPoint(down.id).length, 0);
  assert.equal(env.readCodexCalls().length, 0);

  // 2. Upstream decision containing attachment
  const { point: upDec } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'UpDec', harness: 'codex', prompt: 'design' });
  store.updatePoint(upDec.id, {
    status: 'done',
    decisions: [{ question: 'Pick mockup', options: [], answer: `Use ![m](${imgUrl})`, runId: null, askedAt: new Date().toISOString(), answeredAt: new Date().toISOString() }],
    conclusion: { summary: 'done', artifacts: [], highlights: [], updatedAt: new Date().toISOString(), source: 'human_edit' },
  });
  const { point: downDec } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'DownDec', harness: 'codex', prompt: 'build', dependsOn: [upDec.id],
  });
  assert.equal((await api(`/api/points/${downDec.id}/run`, { method: 'POST', body: '{}' })).status, 400);
  assert.equal(store.listRunsForPoint(downDec.id).length, 0);

  // 3. Answer + rerunPoint: true with plain answer when upstream summary has truncated attachment must NOT consume human gate
  const { point: gate } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'GateDown', harness: 'codex', prompt: 'review', dependsOn: [up.id],
  });
  store.updatePoint(gate.id, {
    status: 'needs_human',
    pendingQuestion: { question: 'Approve?', options: ['Yes'], askedAt: new Date().toISOString() },
  });
  const ansRes = await api(`/api/points/${gate.id}/answer`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'Yes, proceed', rerunPoint: true }),
  });
  assert.equal(ansRes.status, 400);
  assert.equal(store.listRunsForPoint(gate.id).length, 0);
  assert.equal(store.getPoint(gate.id)?.status, 'needs_human', 'human gate must not be consumed on 400 rejection');
  assert.equal(store.getPoint(gate.id)?.decisions.length, 0, 'decision must not be recorded on 400 rejection');
});

test('P1-01 (M4.6): unconfirmed remote exit on autoAdvance=false shutdown blocks auto fresh dispatch after reopen', posixOnly, async t => {
  const root = mkdtempSync(join(tmpdir(), 'trifold-rh-p101-m46-'));
  const dataDir = join(root, 'data');
  const pidFile1 = join(root, 'unconfirmed.pid');
  const pidFile2 = join(root, 'confirmed.pid');
  t.after(() => {
    for (const pf of [pidFile1, pidFile2]) {
      if (existsSync(pf)) {
        const p = Number(readFileSync(pf, 'utf8').trim());
        if (Number.isInteger(p) && p > 1) {
          try { process.kill(-p, 'SIGKILL'); } catch { /* ignore */ }
          try { process.kill(p, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  // Case A: autoAdvance=false + signal SSH fails -> unconfirmed exit -> must NOT auto-dispatch after reopen
  const envFail = createFakeSshEnv(t, join(root, 'env-fail'), {
    failSignalSsh: true,
    codexScript: [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'fs.readFileSync(0, "utf8");',
      `fs.writeFileSync(${JSON.stringify(pidFile1)}, String(process.pid));`,
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_shut_unconf" }));',
      'setTimeout(() => {}, 60000);',
    ].join('\n'),
  });

  const store1 = new TrifoldStore(dataDir);
  const bus1 = new TrifoldEventBus();
  const runner1 = new HarnessRunner({ store: store1, eventBus: bus1, apiUrl: 'http://127.0.0.1:0', cliPath });
  const goal = store1.createGoal({
    title: 'Shutdown Unconfirmed Fresh',
    remote: { sshTarget: 'devbox', remoteCwd: envFail.remoteDir, executionMode: 'remote-harness' },
  });
  assert.equal(goal.autoAdvance, false);
  const task = store1.createTask({ goalId: goal.id, title: 'T' });
  const { point } = store1.createPoint({ goalId: goal.id, taskId: task.id, title: 'P', harness: 'codex', prompt: 'work' });
  await runner1.startPointRun({ pointId: point.id });
  await waitFor(() => existsSync(pidFile1), 5_000, 'remote codex started');
  await waitFor(() => store1.getPoint(point.id)?.nativeSessionId === 'thread_shut_unconf', 5_000, 'session bound');
  await runner1.shutdown();
  bus1.endStreams();

  const stoppedRun = store1.listRunsForPoint(point.id)[0];
  assert.equal(stoppedRun.status, 'stopped');
  assert.match(stoppedRun.error ?? '', /remote process exit unconfirmed/i);
  assert.equal(store1.getPoint(point.id)?.status, 'pending');
  store1.close();

  // Reopen SQLite and turn autoAdvance ON -> must NOT launch fresh run
  const store2 = new TrifoldStore(dataDir);
  const bus2 = new TrifoldEventBus();
  const runner2 = new HarnessRunner({ store: store2, eventBus: bus2, apiUrl: 'http://127.0.0.1:0', cliPath });
  t.after(async () => {
    await runner2.shutdown();
    bus2.endStreams();
    store2.close();
  });
  store2.updateGoal(goal.id, { autoAdvance: true });
  const waveAfter = runner2.selectWave({ goalId: goal.id }, true);
  assert.deepEqual(waveAfter.candidates.map(p => p.id), [], 'unconfirmed shutdown run must block auto fresh dispatch');
  const adv = await runner2.maybeAutoAdvance(goal.id);
  assert.equal(adv.startedRuns.length, 0);
  assert.equal(store2.listRunsForPoint(point.id).length, 1);

  // Case B (positive control): autoAdvance=false + signal SSH succeeds (confirmed exit) -> CAN auto-dispatch after reopen
  const dataDir2 = join(root, 'data2');
  const envOk = createFakeSshEnv(t, join(root, 'env-ok'), {
    failSignalSsh: false,
    codexScript: [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'fs.readFileSync(0, "utf8");',
      `const marker = ${JSON.stringify(pidFile2)};`,
      'if (!fs.existsSync(marker)) {',
      '  fs.writeFileSync(marker, String(process.pid));',
      '  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_shut_conf" }));',
      '  setTimeout(() => {}, 60000);',
      '} else {',
      '  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_shut_conf_2" }));',
      '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "recovered fresh" } }));',
      '  process.exit(0);',
      '}',
    ].join('\n'),
  });
  const s3 = new TrifoldStore(dataDir2);
  const b3 = new TrifoldEventBus();
  const r3 = new HarnessRunner({ store: s3, eventBus: b3, apiUrl: 'http://127.0.0.1:0', cliPath });
  const gOk = s3.createGoal({
    title: 'Shutdown Confirmed Fresh',
    remote: { sshTarget: 'devbox', remoteCwd: envOk.remoteDir, executionMode: 'remote-harness' },
  });
  const tOk = s3.createTask({ goalId: gOk.id, title: 'T' });
  const { point: pOk } = s3.createPoint({ goalId: gOk.id, taskId: tOk.id, title: 'P', harness: 'codex', prompt: 'work' });
  await r3.startPointRun({ pointId: pOk.id });
  await waitFor(() => existsSync(pidFile2), 5_000, 'confirmed shutdown pid');
  await r3.shutdown();
  b3.endStreams();
  assert.equal(s3.listRunsForPoint(pOk.id)[0].error, SHUT_DOWN);
  s3.close();

  const s4 = new TrifoldStore(dataDir2);
  const b4 = new TrifoldEventBus();
  const r4 = new HarnessRunner({ store: s4, eventBus: b4, apiUrl: 'http://127.0.0.1:0', cliPath });
  t.after(async () => {
    await r4.shutdown();
    b4.endStreams();
    s4.close();
  });
  s4.updateGoal(gOk.id, { autoAdvance: true });
  const advOk = await r4.maybeAutoAdvance(gOk.id);
  assert.equal(advOk.startedRuns.length, 1);
  await waitFor(() => !r4.getLiveRunIds().length, 10_000, 'confirmed shutdown recovery');
  assert.equal(s4.getPoint(pOk.id)?.status, 'done');
});

test('P1-02 (M4.6): new remote session after native_import snapshot resumes cleanly and cross-Goal Task move (#148) stays isolated', posixOnly, async t => {
  const { root, store, runner, api } = await startTestApp(t, { autoResumeDelaysMs: [40, 40] });
  const prevCodexHome = process.env.CODEX_HOME;
  const fakeCodexHome = join(root, 'local-codex-home');
  const sessDir = join(fakeCodexHome, 'sessions', '2026', '12', '21');
  mkdirSync(sessDir, { recursive: true });
  const localId = '01999999-9999-7999-8999-999999999992';
  const rolloutPath = join(sessDir, `rollout-2026-12-21T03-00-00-${localId}.jsonl`);
  writeFileSync(rolloutPath, [
    JSON.stringify({ timestamp: '2026-12-21T03:00:00.000Z', type: 'session_meta', payload: { id: localId, cwd: root } }),
    JSON.stringify({ timestamp: '2026-12-21T03:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'imported prompt' } }),
    JSON.stringify({ timestamp: '2026-12-21T03:00:02.000Z', type: 'event_msg', payload: { type: 'agent_message', message: 'imported summary' } }),
  ].join('\n') + '\n');
  process.env.CODEX_HOME = fakeCodexHome;
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  const counterFile = join(root, 'resume-counter.txt');
  const env = createFakeSshEnv(t, join(root, 'import-resume-env'), {
    codexScript: [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'const prompt = fs.readFileSync(0, "utf8");',
      `fs.appendFileSync(${JSON.stringify(join(root, 'import-resume-calls.jsonl'))}, JSON.stringify({ args, prompt }) + "\\n");`,
      `const cfile = ${JSON.stringify(counterFile)};`,
      'const count = fs.existsSync(cfile) ? Number(fs.readFileSync(cfile, "utf8")) : 0;',
      'fs.writeFileSync(cfile, String(count + 1));',
      'if (count === 0) {',
      '  console.log(JSON.stringify({ type: "thread.started", thread_id: "new-remote-thread" }));',
      '  process.stderr.write("429 Too Many Requests: rate limit exceeded\\n");',
      '  process.exit(1);',
      '}',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "new-remote-thread" }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "resumed remote thread ok" } }));',
      'process.exit(0);',
    ].join('\n'),
  });

  const goal = store.createGoal({
    title: 'Import Then Remote Resume',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const task = store.createTask({ goalId: goal.id, title: 'T' });

  // 1. Import local snapshot -> nativeSessionId is null, conclusion.source is 'native_import'
  const imported = await runner.importNativeSession({
    goalId: goal.id, taskId: task.id, harness: 'codex', sessionId: localId, path: rolloutPath,
  });
  assert.equal(imported.point.nativeSessionId, null);
  assert.equal(imported.point.conclusion?.source, 'native_import');

  // 2. Run a fresh remote Run that receives thread.started("new-remote-thread") then fails with confirmed-exit 429
  await runner.startPointRun({ pointId: imported.point.id, mode: 'fresh' });
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'first remote run fails with 429');

  const failedPoint = store.getPoint(imported.point.id)!;
  const failedRun = store.listRunsForPoint(imported.point.id)[0];
  assert.equal(failedPoint.status, 'failed');
  assert.equal(failedPoint.nativeSessionId, 'new-remote-thread');
  assert.equal(failedPoint.conclusion?.source, 'native_import');
  assert.equal(failedPoint.sessionVersion, 1);

  // Plan & terminalResumeCommand must accept the newly established remote session despite historical native_import conclusion
  const plan = planPointContext({
    goal, task, point: failedPoint,
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
    previousRuns: store.listRunsForPoint(imported.point.id),
    apiUrl: 'http://127.0.0.1:4319', cliPath, mode: 'resume',
  });
  assert.equal(plan.sessionStrategy, 'resume_self');
  assert.equal(plan.inheritNativeSessionId, 'new-remote-thread');
  assert.match(terminalResumeCommand(failedRun, goal.remote, failedPoint) ?? '', /ssh -t -- devbox .*codex resume new-remote-thread/);

  // Enable autoAdvance -> auto-resume must succeed cleanly on new-remote-thread
  store.updateGoal(goal.id, { autoAdvance: true });
  await runner.maybeAutoAdvance(goal.id);
  await waitFor(() => store.getPoint(imported.point.id)?.status === 'done', 10_000, 'auto-resume completes after native_import');
  const calls = readFileSync(join(root, 'import-resume-calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args[0], 'exec');
  assert.equal(calls[1].args[1], 'resume');
  assert.ok(calls[1].args.includes('new-remote-thread'));

  // 3. Cross-Goal Task move (#148) detaches session & prevents misleading resume commands on both remote-B and local Goals
  const goalB = store.createGoal({
    title: 'Host B Goal',
    remote: { sshTarget: 'otherbox', remoteCwd: '/srv/other', executionMode: 'remote-harness' },
  });
  const localGoal = store.createGoal({ title: 'Local Goal', cwd: root });
  const doneRun = store.listRunsForPoint(imported.point.id)[0];
  const moveRes = await api(`/api/tasks/${task.id}/move`, {
    method: 'POST',
    body: JSON.stringify({ targetGoalId: goalB.id }),
  });
  assert.equal(moveRes.status, 200);
  const movedPoint = store.getPoint(imported.point.id)!;
  assert.equal(movedPoint.goalId, goalB.id);
  assert.equal(movedPoint.nativeSessionId, null);
  assert.equal(movedPoint.sessionVersion, null);
  assert.equal(terminalResumeCommand(doneRun, goalB.remote, movedPoint), null);

  const moveLocalRes = await api(`/api/tasks/${task.id}/move`, {
    method: 'POST',
    body: JSON.stringify({ targetGoalId: localGoal.id }),
  });
  assert.equal(moveLocalRes.status, 200);
  assert.equal(terminalResumeCommand(doneRun, null, store.getPoint(imported.point.id)!), null);
});

test('P1-03 (M4.6): CLI auto-on preview matches actual autoAdvance scheduler and manual run-ready preview fails closed', posixOnly, async t => {
  const { root, store, runner, apiUrl } = await startTestApp(t);
  const env = createFakeSshEnv(t, join(root, 'cli-preview-env'));
  const imgUrl = `/api/attachments/${'d'.repeat(64)}.png`;

  const goal = store.createGoal({
    title: 'CLI Preview Parity',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
    maxConcurrency: 1,
  });
  const task = store.createTask({ goalId: goal.id, title: 'T' });
  const { point: pClaude } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Claude', harness: 'claude', prompt: 'unsupported' });
  const { point: pImg } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Img', harness: 'codex', prompt: `check ![x](${imgUrl})` });
  const { point: pCodex } = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Codex', harness: 'codex', prompt: 'valid work' });

  const runCli = async (...args: string[]) => {
    const cliEnv: Record<string, string | undefined> = { ...process.env, TRIFOLD_API_URL: apiUrl };
    delete cliEnv.TRIFOLD_POINT_ID;
    delete cliEnv.TRIFOLD_RUN_ID;
    delete cliEnv.TRIFOLD_GOAL_ID;
    delete cliEnv.TRIFOLD_CLI;
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], { env: cliEnv });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  };

  // 1. CLI `auto <goalId> on --json` preview must show ONLY pCodex (matching server auto-dispatch)
  const autoPreview = await runCli('auto', goal.id, 'on', '--json');
  assert.equal(autoPreview.code, 3, `expected exit 3 preview, got ${autoPreview.code}: ${autoPreview.stderr}`);
  const previewJson = JSON.parse(autoPreview.stdout) as { preview: boolean; points: Array<{ id: string; harness: string }> };
  assert.equal(previewJson.preview, true);
  assert.deepEqual(previewJson.points.map(p => p.id), [pCodex.id]);
  assert.deepEqual(previewJson.points.map(p => p.harness), ['codex']);

  // 2. Manual `run-ready --goal <goalId> --json` preview must fail closed on mixed unsupported wave
  const manualPreview = await runCli('run-ready', '--goal', goal.id, '--json');
  assert.equal(manualPreview.code, 2, 'manual run-ready preview must reject unsupported wave');
  assert.match(manualPreview.stderr, /Remote harness mode currently supports only Codex/i);

  // 3. Actual autoAdvance launch must start the EXACT same point shown by CLI preview
  store.updateGoal(goal.id, { autoAdvance: true });
  const adv = await runner.maybeAutoAdvance(goal.id);
  assert.deepEqual(adv.startedRuns.map(r => r.pointId), previewJson.points.map(p => p.id));
  await waitFor(() => !runner.getLiveRunIds().length, 10_000, 'auto-dispatched codex completes');
  assert.equal(store.getPoint(pCodex.id)?.status, 'done');
  assert.equal(store.listRunsForPoint(pClaude.id).length, 0);
  assert.equal(store.listRunsForPoint(pImg.id).length, 0);
});

test('P1-04 (M4.6): pendingQuestion.question attachment rejects answer+rerun with 400 without consuming human gate', posixOnly, async t => {
  const { root, store, api } = await startTestApp(t);
  const env = createFakeSshEnv(t, join(root, 'gate-q-att-env'));
  const imgUrl = `/api/attachments/${'e'.repeat(64)}.png`;

  const goal = store.createGoal({
    title: 'Question Attachment Gate',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const task = store.createTask({ goalId: goal.id, title: 'T' });
  const { point: gate } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Gate', harness: 'codex', prompt: 'plain prompt',
  });
  const askedAt = new Date().toISOString();
  store.updatePoint(gate.id, {
    status: 'needs_human',
    pendingQuestion: {
      question: `Should we use this screenshot ![shot](${imgUrl})?`,
      options: ['Approve', 'Reject'],
      askedAt,
    },
  });

  const res = await api(`/api/points/${gate.id}/answer`, {
    method: 'POST',
    body: JSON.stringify({ answer: 'Approve with plain text only', rerunPoint: true }),
  });
  assert.equal(res.status, 400);
  assert.match(String(res.data.error), /image attachments/i);

  const after = store.getPoint(gate.id)!;
  assert.equal(after.status, 'needs_human', 'human gate must remain open');
  assert.ok(after.pendingQuestion, 'pendingQuestion must not be lost');
  assert.equal(after.pendingQuestion.question, `Should we use this screenshot ![shot](${imgUrl})?`);
  assert.equal(after.decisions.length, 0, 'no decision may be persisted on 400');
  assert.equal(store.listRunsForPoint(gate.id).length, 0, 'no run may be created on 400');
  assert.equal(env.readSshLogs().length, 0, 'must reject before SSH preflight');
});

test('P1-03 (M4.8): CLI auto-on, run-ready, and run previews match actual dispatch when inheriting upstream with patched attachment', posixOnly, async t => {
  const { root, store, runner, api, apiUrl } = await startTestApp(t);
  const seqFile = join(root, 'codex-seq.txt');
  const env = createFakeSshEnv(t, join(root, 'cli-inherit-att-env'), {
    codexScript: [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
      'fs.readFileSync(0, "utf8");',
      `const sf = ${JSON.stringify(seqFile)};`,
      'const n = (fs.existsSync(sf) ? Number(fs.readFileSync(sf, "utf8")) : 0) + 1;',
      'fs.writeFileSync(sf, String(n));',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: `thread_unique_${n}` }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `done_${n}` } }));',
    ].join('\n'),
  });
  const imgUrl = `/api/attachments/${'f'.repeat(64)}.png`;

  const runCli = async (...args: string[]) => {
    const cliEnv: Record<string, string | undefined> = { ...process.env, TRIFOLD_API_URL: apiUrl };
    delete cliEnv.TRIFOLD_POINT_ID;
    delete cliEnv.TRIFOLD_RUN_ID;
    delete cliEnv.TRIFOLD_GOAL_ID;
    delete cliEnv.TRIFOLD_CLI;
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], { env: cliEnv });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  };

  const goal = store.createGoal({
    title: 'CLI Inherited Upstream Attachment Parity',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
    maxConcurrency: 1,
  });
  const task = store.createTask({ goalId: goal.id, title: 'T' });
  const { point: upstream } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Upstream', harness: 'codex', prompt: 'initial clean prompt',
  });

  // 1. Run upstream Codex point via fake SSH so it obtains a real native session and completes
  await runner.startPointRun({ pointId: upstream.id });
  await waitFor(() => store.getPoint(upstream.id)?.status === 'done', 10_000, 'upstream completes');
  const doneUp = store.getPoint(upstream.id)!;
  assert.ok(doneUp.nativeSessionId, 'upstream must have a remote native session');
  assert.ok(doneUp.conclusion?.summary, 'upstream must have a conclusion summary');

  // 2. HTTP PATCH upstream prompt to contain a valid local image ref while preserving done status and conclusion
  const patchRes = await api(`/api/points/${upstream.id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      prompt: `Updated prompt referencing ![shot](${imgUrl})`,
      status: 'done',
      conclusion: doneUp.conclusion,
    }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal(store.getPoint(upstream.id)?.status, 'done');

  // 3. Create candidate A inheriting upstream (append_upstream) and independent valid candidate B
  const { point: candA } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Candidate A (inherits upstream)', harness: 'codex',
    prompt: 'build on upstream', dependsOn: [upstream.id],
  });
  const { point: candB } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Candidate B (independent)', harness: 'codex',
    prompt: 'independent valid work',
  });

  // Confirm candA actually inherits upstream via append_upstream
  const ctxA = await api(`/api/points/${candA.id}/context?mode=auto`);
  assert.equal(ctxA.status, 200);
  assert.equal(ctxA.data.sessionStrategy, 'append_upstream');
  assert.equal(ctxA.data.inheritFromPointId, upstream.id);

  // 4. Manual `run-ready` preview must reject (code 2), matching actual HTTP 400 with 0 launches
  const manualPreview = await runCli('run-ready', '--goal', goal.id, '--json');
  assert.equal(manualPreview.code, 2, `manual run-ready preview must reject inherited attachment: ${manualPreview.stdout}`);
  assert.match(manualPreview.stderr, /image attachments/i);
  const manualActual = await api(`/api/goals/${goal.id}/run-ready`, { method: 'POST', body: '{}' });
  assert.equal(manualActual.status, 400);
  assert.equal(store.listRunsForPoint(candA.id).length, 0);
  assert.equal(store.listRunsForPoint(candB.id).length, 0);

  // 5. Single-point `run` preview must also reject (code 2), matching actual HTTP 400
  const singlePreview = await runCli('run', candA.id, '--json');
  assert.equal(singlePreview.code, 2);
  assert.match(singlePreview.stderr, /image attachments/i);
  const singleActual = await api(`/api/points/${candA.id}/run`, { method: 'POST', body: '{}' });
  assert.equal(singleActual.status, 400);
  assert.equal(store.listRunsForPoint(candA.id).length, 0);

  // 6. `auto on` preview must show ONLY candB (NOT candA), matching actual `auto on --yes`
  const autoPreview = await runCli('auto', goal.id, 'on', '--json');
  assert.equal(autoPreview.code, 3, `expected preview exit 3, got ${autoPreview.code}: ${autoPreview.stderr}`);
  const previewIds = (JSON.parse(autoPreview.stdout) as { points: Array<{ id: string }> }).points.map(p => p.id);
  assert.deepEqual(previewIds, [candB.id], 'CLI auto on preview must skip inherited-attachment candA and select candB');

  const autoYes = await runCli('auto', goal.id, 'on', '--yes', '--json');
  assert.equal(autoYes.code, 0, autoYes.stderr);
  await waitFor(() => store.getPoint(candB.id)?.status === 'done' && !runner.getLiveRunIds().length, 10_000, 'actual autoAdvance runs candB');
  assert.equal(store.listRunsForPoint(candB.id).length, 1);
  assert.equal(store.listRunsForPoint(candA.id).length, 0, 'candA must never be launched');

  // 7. Also verify fork_upstream (two siblings inheriting upstream) skips both siblings and matches preview
  store.updateGoal(goal.id, { autoAdvance: false });
  const { point: candA2 } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Candidate A2 (fork sibling)', harness: 'codex',
    prompt: 'second sibling', dependsOn: [upstream.id],
  });
  const { point: candC } = store.createPoint({
    goalId: goal.id, taskId: task.id, title: 'Candidate C (independent)', harness: 'codex',
    prompt: 'another valid work',
  });
  const ctxA2 = await api(`/api/points/${candA2.id}/context?mode=auto`);
  assert.equal(ctxA2.status, 200);
  assert.equal(ctxA2.data.sessionStrategy, 'fork_upstream');
  assert.equal(ctxA2.data.inheritFromPointId, upstream.id);

  const forkPreview = await runCli('auto', goal.id, 'on', '--json');
  assert.equal(forkPreview.code, 3);
  const forkPreviewIds = (JSON.parse(forkPreview.stdout) as { points: Array<{ id: string }> }).points.map(p => p.id);
  assert.deepEqual(forkPreviewIds, [candC.id], 'fork_upstream inherited-attachment siblings must both be excluded from preview');

  const forkAutoYes = await runCli('auto', goal.id, 'on', '--yes', '--json');
  assert.equal(forkAutoYes.code, 0, forkAutoYes.stderr);
  await waitFor(() => store.getPoint(candC.id)?.status === 'done' && !runner.getLiveRunIds().length, 10_000, 'actual autoAdvance runs candC');
  assert.equal(store.listRunsForPoint(candA.id).length, 0);
  assert.equal(store.listRunsForPoint(candA2.id).length, 0);
  assert.equal(store.listRunsForPoint(candC.id).length, 1);
});

test('P1-01 (M4.8): legacy stopped+SHUT_DOWN record without remoteExitConfirmed event blocks auto dispatch and CLI preview after reopen', posixOnly, async t => {
  const root = mkdtempSync(join(tmpdir(), 'trifold-rh-p101-m48-'));
  const dataDir = join(root, 'data');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const env = createFakeSshEnv(t, join(root, 'legacy-env'));

  // 1. Reconstruct exact legacy M4.6 persisted state in SQLite:
  //    Run.status='stopped', Run.error=SHUT_DOWN, Point.status='pending', NO remoteExitConfirmed event in eventsPath
  const store1 = new TrifoldStore(dataDir);
  const legacyGoal = store1.createGoal({
    title: 'Legacy Unconfirmed Shutdown Goal',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const legacyTask = store1.createTask({ goalId: legacyGoal.id, title: 'T' });
  const { point: legacyPoint } = store1.createPoint({
    goalId: legacyGoal.id, taskId: legacyTask.id, title: 'Legacy P', harness: 'codex', prompt: 'legacy work',
  });
  const legacyEventsPath = join(dataDir, 'runs', 'legacy-unconfirmed.jsonl');
  mkdirSync(join(dataDir, 'runs'), { recursive: true });
  writeFileSync(legacyEventsPath, `${JSON.stringify({
    timestamp: new Date().toISOString(), kind: 'system', title: 'Started', text: 'started',
  })}\n`);
  const legacyRun = store1.createRun({
    goalId: legacyGoal.id, pointId: legacyPoint.id, harness: 'codex', model: 'default',
    mode: 'fresh', sessionStrategy: 'fresh', compiledPrompt: 'legacy work', eventsPath: legacyEventsPath,
  });
  store1.updateRun(legacyRun.id, { status: 'stopped', endedAt: new Date().toISOString(), error: SHUT_DOWN });
  store1.updatePointRuntime(legacyPoint.id, { status: 'pending', activeRunId: null, lastRunId: legacyRun.id });

  // Positive control A: confirmed remote-harness shutdown (eventsPath has remoteExitConfirmed: true)
  const confirmedGoal = store1.createGoal({
    title: 'Confirmed Shutdown Goal',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const confirmedTask = store1.createTask({ goalId: confirmedGoal.id, title: 'T' });
  const { point: confirmedPoint } = store1.createPoint({
    goalId: confirmedGoal.id, taskId: confirmedTask.id, title: 'Confirmed P', harness: 'codex', prompt: 'confirmed work',
  });
  const confirmedEventsPath = join(dataDir, 'runs', 'confirmed-shutdown.jsonl');
  writeFileSync(confirmedEventsPath, `${JSON.stringify({
    timestamp: new Date().toISOString(), kind: 'system', title: 'Remote process exited',
    text: 'exited', status: 'ok', raw: { remoteExitConfirmed: true },
  })}\n`);
  const confirmedRun = store1.createRun({
    goalId: confirmedGoal.id, pointId: confirmedPoint.id, harness: 'codex', model: 'default',
    mode: 'fresh', sessionStrategy: 'fresh', compiledPrompt: 'confirmed work', eventsPath: confirmedEventsPath,
  });
  store1.updateRun(confirmedRun.id, { status: 'stopped', endedAt: new Date().toISOString(), error: SHUT_DOWN });
  store1.updatePointRuntime(confirmedPoint.id, { status: 'pending', activeRunId: null, lastRunId: confirmedRun.id });

  // Positive control B: local-ssh Goal with identical legacy stopped+SHUT_DOWN and no remoteExitConfirmed event
  const localSshGoal = store1.createGoal({
    title: 'Local SSH Shutdown Goal',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'local-ssh' },
  });
  const localSshTask = store1.createTask({ goalId: localSshGoal.id, title: 'T' });
  const { point: localSshPoint } = store1.createPoint({
    goalId: localSshGoal.id, taskId: localSshTask.id, title: 'LocalSSH P', harness: 'codex', prompt: 'local-ssh work',
  });
  const localSshRun = store1.createRun({
    goalId: localSshGoal.id, pointId: localSshPoint.id, harness: 'codex', model: 'default',
    mode: 'fresh', sessionStrategy: 'fresh', compiledPrompt: 'local-ssh work', eventsPath: legacyEventsPath,
  });
  store1.updateRun(localSshRun.id, { status: 'stopped', endedAt: new Date().toISOString(), error: SHUT_DOWN });
  store1.updatePointRuntime(localSshPoint.id, { status: 'pending', activeRunId: null, lastRunId: localSshRun.id });

  // Positive control C: non-shutdown manual stop (error: null) on a done upstream must not block downstream
  const manualStopGoal = store1.createGoal({
    title: 'Manual Stop Control Goal',
    remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
  });
  const manualStopTask = store1.createTask({ goalId: manualStopGoal.id, title: 'T' });
  const { point: stoppedUp } = store1.createPoint({
    goalId: manualStopGoal.id, taskId: manualStopTask.id, title: 'Stopped Up', harness: 'codex', prompt: 'up',
  });
  const stoppedUpRun = store1.createRun({
    goalId: manualStopGoal.id, pointId: stoppedUp.id, harness: 'codex', model: 'default',
    mode: 'fresh', sessionStrategy: 'fresh', compiledPrompt: 'up', eventsPath: legacyEventsPath,
  });
  store1.updateRun(stoppedUpRun.id, { status: 'stopped', endedAt: new Date().toISOString(), error: null });
  store1.updatePointRuntime(stoppedUp.id, {
    status: 'done', activeRunId: null, lastRunId: stoppedUpRun.id,
    conclusion: { summary: 'done early', artifacts: [], highlights: [], updatedAt: new Date().toISOString(), source: 'agent_commit' },
  });
  const { point: manualStopDown } = store1.createPoint({
    goalId: manualStopGoal.id, taskId: manualStopTask.id, title: 'Down', harness: 'codex', prompt: 'down', dependsOn: [stoppedUp.id],
  });

  store1.close();

  // 2. Reopen DB with real HTTP server & HarnessRunner
  const store2 = new TrifoldStore(dataDir);
  const eventBus2 = new TrifoldEventBus();
  const runner2 = new HarnessRunner({ store: store2, eventBus: eventBus2, apiUrl: 'http://127.0.0.1:0', cliPath });
  const server2: Server = createServer(createRequestHandler({
    store: store2, eventBus: eventBus2, runner: runner2, staticDir: join(root, 'no-static'),
  }));
  await new Promise<void>(resolve => server2.listen(0, '127.0.0.1', () => resolve()));
  const apiUrl2 = `http://127.0.0.1:${(server2.address() as { port: number }).port}`;
  t.after(async () => {
    await runner2.shutdown();
    eventBus2.endStreams();
    await new Promise<void>(resolve => server2.close(() => resolve()));
    store2.close();
  });

  // 3. CLI `auto on` preview on legacyGoal must also report 0 candidates (matching actual scheduler)
  const cliEnv: Record<string, string | undefined> = { ...process.env, TRIFOLD_API_URL: apiUrl2 };
  delete cliEnv.TRIFOLD_POINT_ID;
  delete cliEnv.TRIFOLD_RUN_ID;
  delete cliEnv.TRIFOLD_GOAL_ID;
  delete cliEnv.TRIFOLD_CLI;
  let cliCode = 0;
  let cliStdout = '';
  try {
    const res = await execFileAsync(process.execPath, [cliPath, 'auto', legacyGoal.id, 'on', '--json'], { env: cliEnv });
    cliStdout = res.stdout;
  } catch (err) {
    const e = err as { code?: number; stdout?: string };
    cliCode = e.code ?? 1;
    cliStdout = e.stdout ?? '';
  }
  assert.equal(cliCode, 3);
  assert.deepEqual((JSON.parse(cliStdout) as { points: Array<{ id: string }> }).points, [], 'CLI preview must exclude legacy unconfirmed shutdown point');

  // 4. Enabling autoAdvance on legacyGoal must NOT launch fresh or resume, with 0 SSH calls
  store2.updateGoal(legacyGoal.id, { autoAdvance: true });
  assert.deepEqual(runner2.selectWave({ goalId: legacyGoal.id }, true).candidates, []);
  const legacyAdv = await runner2.maybeAutoAdvance(legacyGoal.id);
  assert.equal(legacyAdv.startedRuns.length, 0);
  assert.equal(runner2.getResumingPointIds(legacyGoal.id).length, 0);
  assert.equal(store2.listRunsForPoint(legacyPoint.id).length, 1);
  assert.equal(env.readSshLogs().length, 0);

  // 5. Positive controls: local-ssh still eligible, manual non-shutdown stop does not block downstream, confirmed shutdown recovers
  store2.updateGoal(localSshGoal.id, { autoAdvance: true });
  assert.deepEqual(runner2.selectWave({ goalId: localSshGoal.id }, true).candidates.map(p => p.id), [localSshPoint.id]);

  store2.updateGoal(manualStopGoal.id, { autoAdvance: true });
  assert.deepEqual(runner2.selectWave({ goalId: manualStopGoal.id }, true).candidates.map(p => p.id), [manualStopDown.id]);

  store2.updateGoal(confirmedGoal.id, { autoAdvance: true });
  const confirmedAdv = await runner2.maybeAutoAdvance(confirmedGoal.id);
  assert.deepEqual(confirmedAdv.startedRuns.map(r => r.pointId), [confirmedPoint.id]);
  await waitFor(() => store2.getPoint(confirmedPoint.id)?.status === 'done', 10_000, 'confirmed shutdown point completes');
});

test('P1-03 (M4.10): same-wave session release prevents partial manual run-ready launch and keeps CLI preview/auto-on consistent', posixOnly, async t => {
  const imgUrl = `/api/attachments/${'9'.repeat(64)}.png`;

  const setupFixture = async (
    label: string,
    opts: { maxConcurrency: number; forkSiblings?: boolean; addValidC?: boolean; createBBeforeA?: boolean },
  ) => {
    const app = await startTestApp(t);
    const seqFile = join(app.root, `${label}-seq.txt`);
    const env = createFakeSshEnv(t, join(app.root, `${label}-env`), {
      codexScript: [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
        'fs.readFileSync(0, "utf8");',
        `const sf = ${JSON.stringify(seqFile)};`,
        'const n = (fs.existsSync(sf) ? Number(fs.readFileSync(sf, "utf8")) : 0) + 1;',
        'fs.writeFileSync(sf, String(n));',
        'const isResume = args[0] === "exec" && args[1] === "resume";',
        'const threadId = isResume ? args[args.length - 2] : `thread_${n}_${process.pid}`;',
        'console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));',
        'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `done_${n}` } }));',
      ].join('\n'),
    });

    const runCli = async (...args: string[]) => {
      const cliEnv: Record<string, string | undefined> = { ...process.env, TRIFOLD_API_URL: app.apiUrl };
      delete cliEnv.TRIFOLD_POINT_ID;
      delete cliEnv.TRIFOLD_RUN_ID;
      delete cliEnv.TRIFOLD_GOAL_ID;
      delete cliEnv.TRIFOLD_CLI;
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], { env: cliEnv });
        return { code: 0, stdout, stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
      }
    };

    const goal = app.store.createGoal({
      title: `M4.10 Wave Drift (${label})`,
      remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
      maxConcurrency: opts.maxConcurrency,
    });
    const task = app.store.createTask({ goalId: goal.id, title: 'T' });
    const { point: upstream } = app.store.createPoint({
      goalId: goal.id, taskId: task.id, title: 'U', harness: 'codex', prompt: 'upstream clean',
    });

    let pointB: ReturnType<typeof app.store.createPoint>['point'] | null = null;
    if (opts.createBBeforeA) {
      pointB = app.store.createPoint({
        goalId: goal.id, taskId: task.id, title: 'B', harness: 'codex', prompt: 'build on U',
      }).point;
    }

    // 1. Run upstream U so it acquires a real native session and conclusion
    await app.runner.startPointRun({ pointId: upstream.id });
    await waitFor(() => app.store.getPoint(upstream.id)?.status === 'done', 10_000, `${label}: U completes`);
    const doneU = app.store.getPoint(upstream.id)!;
    assert.ok(doneU.nativeSessionId);

    // 2. Create and run same-Task A depending on U so A inherits U's native session via append_upstream
    const { point: pointA } = app.store.createPoint({
      goalId: goal.id, taskId: task.id, title: 'A', harness: 'codex', prompt: 'first child', dependsOn: [upstream.id],
    });
    await app.runner.startPointRun({ pointId: pointA.id });
    await waitFor(() => app.store.getPoint(pointA.id)?.status === 'done', 10_000, `${label}: A completes`);
    const doneA = app.store.getPoint(pointA.id)!;
    assert.equal(doneA.nativeSessionId, doneU.nativeSessionId, 'A must share nativeSessionId with U');

    // 3. Remove U -> A edge via real HTTP DELETE
    const edgeUA = app.store.listEdges(goal.id).find(e => e.fromPointId === upstream.id && e.toPointId === pointA.id)!;
    assert.ok(edgeUA);
    const delEdge = await app.api(`/api/edges/${edgeUA.id}`, { method: 'DELETE' });
    assert.equal(delEdge.status, 200);

    // 4. Patch U prompt with a valid local image ref (preserving done + conclusion), and reset A to pending (keeping nativeSessionId)
    const patchU = await app.api(`/api/points/${upstream.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        prompt: `Patched upstream with ![img](${imgUrl})`,
        status: 'done',
        conclusion: doneU.conclusion,
      }),
    });
    assert.equal(patchU.status, 200);
    const patchA = await app.api(`/api/points/${pointA.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'pending' }),
    });
    assert.equal(patchA.status, 200);
    assert.equal(app.store.getPoint(pointA.id)?.nativeSessionId, doneU.nativeSessionId, 'A keeps shared nativeSessionId');

    // 5. Wire B (and optional B2 / C)
    if (pointB) {
      const addEdge = await app.api(`/api/goals/${goal.id}/edges`, {
        method: 'POST',
        body: JSON.stringify({ fromPointId: upstream.id, toPointId: pointB.id }),
      });
      assert.equal(addEdge.status, 201);
    } else {
      pointB = app.store.createPoint({
        goalId: goal.id, taskId: task.id, title: 'B', harness: 'codex', prompt: 'build on U', dependsOn: [upstream.id],
      }).point;
    }

    const pointB2 = opts.forkSiblings
      ? app.store.createPoint({
          goalId: goal.id, taskId: task.id, title: 'B2', harness: 'codex', prompt: 'second build on U', dependsOn: [upstream.id],
        }).point
      : null;

    const pointC = opts.addValidC
      ? app.store.createPoint({
          goalId: goal.id, taskId: task.id, title: 'C', harness: 'codex', prompt: 'independent valid work',
        }).point
      : null;

    // Confirm static single-point context for B is still fresh while A holds the shared session
    const staticB = await app.api(`/api/points/${pointB.id}/context?mode=auto`);
    assert.equal(staticB.status, 200);
    assert.equal(staticB.data.sessionStrategy, 'fresh');

    return { ...app, env, runCli, goal, upstream, pointA, pointB, pointB2, pointC };
  };

  // Scenario 1: Manual run-ready with [A, B], maxConcurrency=2 -> CLI preview rejects (code 2) & HTTP 400 with ZERO starts
  {
    const fx = await setupFixture('manual-append', { maxConcurrency: 2 });
    const runsABefore = fx.store.listRunsForPoint(fx.pointA.id).length;
    const sshBefore = fx.env.readSshLogs().length;

    const preview = await fx.runCli('run-ready', '--goal', fx.goal.id, '--json');
    assert.equal(preview.code, 2, `manual run-ready preview must reject drifted wave: stdout=${preview.stdout} stderr=${preview.stderr}`);
    assert.match(preview.stderr, /image attachments/i);

    const actual = await fx.api(`/api/goals/${fx.goal.id}/run-ready`, { method: 'POST', body: '{}' });
    assert.equal(actual.status, 400);
    assert.match(String(actual.data.error), /image attachments/i);
    assert.equal(fx.store.listRunsForPoint(fx.pointA.id).length, runsABefore, 'A must NOT be launched when manual wave returns 400');
    assert.equal(fx.store.listRunsForPoint(fx.pointB.id).length, 0, 'B must NOT be launched');
    assert.equal(fx.store.getPoint(fx.pointA.id)?.status, 'pending', 'A must remain pending');
    assert.equal(fx.env.readSshLogs().length, sshBefore, 'rejected manual wave must make zero new SSH calls');
  }

  // Scenario 2: Auto-advance with [A, B, C], maxConcurrency=2 -> preview & actual both launch [A, C], skip B, zero RemoteHarnessError
  {
    const fx = await setupFixture('auto-append', { maxConcurrency: 2, addValidC: true });
    const autoPreview = await fx.runCli('auto', fx.goal.id, 'on', '--json');
    assert.equal(autoPreview.code, 3, `expected exit 3 preview, got ${autoPreview.code}: ${autoPreview.stderr}`);
    const previewIds = (JSON.parse(autoPreview.stdout) as { points: Array<{ id: string }> }).points.map(p => p.id);
    assert.deepEqual(previewIds, [fx.pointA.id, fx.pointC!.id], 'auto on preview must skip B and fill slot 2 with valid C');

    const loggedErrors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args.map(a => String(a)).join(' '));
    };
    try {
      const autoYes = await fx.runCli('auto', fx.goal.id, 'on', '--yes', '--json');
      assert.equal(autoYes.code, 0, autoYes.stderr);
      await waitFor(
        () => fx.store.getPoint(fx.pointA.id)?.status === 'done'
          && fx.store.getPoint(fx.pointC!.id)?.status === 'done'
          && !fx.runner.getLiveRunIds().length,
        10_000,
        'auto-append wave finishes A and C',
      );
    } finally {
      console.error = origError;
    }
    assert.equal(fx.store.listRunsForPoint(fx.pointB.id).length, 0, 'B must not be launched');
    assert.equal(fx.store.listRunsForPoint(fx.pointC!.id).length, 1, 'C must not be starved');
    assert.equal(
      loggedErrors.filter(line => /RemoteHarnessError|image attachments/i.test(line)).length,
      0,
      `unexpected RemoteHarnessError during auto-advance: ${loggedErrors.join('\n')}`,
    );
  }

  // Scenario 3: fork_upstream multi-slot variant [A, B1, B2, C], maxConcurrency=3
  {
    const fx = await setupFixture('fork-multi', { maxConcurrency: 3, forkSiblings: true, addValidC: true });
    const runsABefore = fx.store.listRunsForPoint(fx.pointA.id).length;
    const sshBefore = fx.env.readSshLogs().length;

    const manualPreview = await fx.runCli('run-ready', '--goal', fx.goal.id, '--json');
    assert.equal(manualPreview.code, 2, `manual fork variant must reject: ${manualPreview.stdout}`);
    const manualActual = await fx.api(`/api/goals/${fx.goal.id}/run-ready`, { method: 'POST', body: '{}' });
    assert.equal(manualActual.status, 400);
    assert.equal(fx.store.listRunsForPoint(fx.pointA.id).length, runsABefore);
    assert.equal(fx.store.listRunsForPoint(fx.pointB.id).length, 0);
    assert.equal(fx.store.listRunsForPoint(fx.pointB2!.id).length, 0);
    assert.equal(fx.store.listRunsForPoint(fx.pointC!.id).length, 0);
    assert.equal(fx.env.readSshLogs().length, sshBefore);

    const autoPreview = await fx.runCli('auto', fx.goal.id, 'on', '--json');
    assert.equal(autoPreview.code, 3);
    const previewIds = (JSON.parse(autoPreview.stdout) as { points: Array<{ id: string }> }).points.map(p => p.id);
    assert.deepEqual(previewIds, [fx.pointA.id, fx.pointC!.id], 'auto on must skip both fork siblings B and B2');

    const autoYes = await fx.runCli('auto', fx.goal.id, 'on', '--yes', '--json');
    assert.equal(autoYes.code, 0, autoYes.stderr);
    await waitFor(
      () => fx.store.getPoint(fx.pointA.id)?.status === 'done'
        && fx.store.getPoint(fx.pointC!.id)?.status === 'done'
        && !fx.runner.getLiveRunIds().length,
      10_000,
      'auto fork variant finishes A and C',
    );
    assert.equal(fx.store.listRunsForPoint(fx.pointB.id).length, 0);
    assert.equal(fx.store.listRunsForPoint(fx.pointB2!.id).length, 0);
  }

  // Scenario 4: Reversed wave order [B, A], maxConcurrency=2 -> B starts first while A still holds shared session,
  // so both genuinely execute `fresh`; preview and manual run-ready both succeed cleanly.
  {
    const fx = await setupFixture('reversed-order', { maxConcurrency: 2, createBBeforeA: true });
    const preview = await fx.runCli('run-ready', '--goal', fx.goal.id, '--json');
    assert.equal(preview.code, 3, `reversed wave [B, A] should be valid: stdout=${preview.stdout} stderr=${preview.stderr}`);
    const previewIds = (JSON.parse(preview.stdout) as { points: Array<{ id: string }> }).points.map(p => p.id);
    assert.deepEqual(previewIds, [fx.pointB.id, fx.pointA.id]);

    const actual = await fx.api(`/api/goals/${fx.goal.id}/run-ready`, { method: 'POST', body: '{}' });
    assert.equal(actual.status, 200);
    assert.deepEqual(
      (actual.data.startedRuns as Array<{ pointId: string; sessionStrategy: string }>).map(r => [r.pointId, r.sessionStrategy]),
      [[fx.pointB.id, 'fresh'], [fx.pointA.id, 'fresh']],
    );
    await waitFor(
      () => fx.store.getPoint(fx.pointB.id)?.status === 'done'
        && fx.store.getPoint(fx.pointA.id)?.status === 'done'
        && !fx.runner.getLiveRunIds().length,
      10_000,
      'reversed wave completes both B and A',
    );
  }
});

test('P1-03 (M4.12): wave planning preserves non-enumerable sessionCompacted getter so compacted remote sessions run fresh without starvation', posixOnly, async t => {
  const imgUrl = `/api/attachments/${'8'.repeat(64)}.png`;

  const setupCompactedFixture = async (
    label: string,
    opts: { maxConcurrency: number; sharedA?: boolean; forkSibling?: boolean },
  ) => {
    const app = await startTestApp(t);
    const seqFile = join(app.root, `${label}-seq.txt`);
    const compactOnSeq = opts.sharedA ? 2 : 1;
    const env = createFakeSshEnv(t, join(app.root, `${label}-env`), {
      codexScript: [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") { console.log("codex-cli 0.181.0"); process.exit(0); }',
        'fs.readFileSync(0, "utf8");',
        `const sf = ${JSON.stringify(seqFile)};`,
        'const n = (fs.existsSync(sf) ? Number(fs.readFileSync(sf, "utf8")) : 0) + 1;',
        'fs.writeFileSync(sf, String(n));',
        'const isResume = args[0] === "exec" && args[1] === "resume";',
        'const threadId = isResume ? args[args.length - 2] : `thread_comp_${n}_${process.pid}`;',
        'console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));',
        `if (n === ${compactOnSeq}) console.log(JSON.stringify({ type: "context_compacted" }));`,
        'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `done_${n}` } }));',
      ].join('\n'),
    });

    const runCli = async (...args: string[]) => {
      const cliEnv: Record<string, string | undefined> = { ...process.env, TRIFOLD_API_URL: app.apiUrl };
      delete cliEnv.TRIFOLD_POINT_ID;
      delete cliEnv.TRIFOLD_RUN_ID;
      delete cliEnv.TRIFOLD_GOAL_ID;
      delete cliEnv.TRIFOLD_CLI;
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], { env: cliEnv });
        return { code: 0, stdout, stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
      }
    };

    const goal = app.store.createGoal({
      title: `M4.12 Compacted Wave (${label})`,
      remote: { sshTarget: 'devbox', remoteCwd: env.remoteDir, executionMode: 'remote-harness' },
      maxConcurrency: opts.maxConcurrency,
    });
    const task = app.store.createTask({ goalId: goal.id, title: 'T' });
    const { point: upstream } = app.store.createPoint({
      goalId: goal.id, taskId: task.id, title: 'U', harness: 'codex', prompt: 'upstream clean',
    });

    await app.runner.startPointRun({ pointId: upstream.id });
    await waitFor(() => app.store.getPoint(upstream.id)?.status === 'done', 10_000, `${label}: U completes`);
    const doneU = app.store.getPoint(upstream.id)!;
    assert.ok(doneU.nativeSessionId);

    let pointA: ReturnType<typeof app.store.createPoint>['point'] | null = null;
    if (opts.sharedA) {
      const a = app.store.createPoint({
        goalId: goal.id, taskId: task.id, title: 'A', harness: 'codex', prompt: 'shared child', dependsOn: [upstream.id],
      }).point;
      pointA = a;
      await app.runner.startPointRun({ pointId: a.id });
      await waitFor(() => app.store.getPoint(a.id)?.status === 'done', 10_000, `${label}: A completes`);
      assert.equal(app.store.getPoint(a.id)?.nativeSessionId, doneU.nativeSessionId, `${label}: A shares U session`);

      const edgeUA = app.store.listEdges(goal.id).find(e => e.fromPointId === upstream.id && e.toPointId === a.id)!;
      assert.ok(edgeUA);
      const delEdge = await app.api(`/api/edges/${edgeUA.id}`, { method: 'DELETE' });
      assert.equal(delEdge.status, 200);
    }

    // Verify the real store.listPoints() non-enumerable getter sees the persisted compaction event on U
    const listedU = app.store.listPoints(goal.id).find(p => p.id === upstream.id)!;
    assert.equal(listedU.sessionCompacted, true, `${label}: U must report sessionCompacted === true`);
    assert.equal(Object.keys(listedU).includes('sessionCompacted'), false, `${label}: sessionCompacted stays non-enumerable`);

    const patchU = await app.api(`/api/points/${upstream.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        prompt: `Patched upstream with ![img](${imgUrl})`,
        status: 'done',
        conclusion: doneU.conclusion,
      }),
    });
    assert.equal(patchU.status, 200);

    if (pointA) {
      const patchA = await app.api(`/api/points/${pointA.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'pending' }),
      });
      assert.equal(patchA.status, 200);
      assert.equal(app.store.getPoint(pointA.id)?.nativeSessionId, doneU.nativeSessionId);
    }

    const { point: pointB } = app.store.createPoint({
      goalId: goal.id, taskId: task.id, title: 'B', harness: 'codex', prompt: 'build on compacted U', dependsOn: [upstream.id],
    });
    const pointF = opts.forkSibling
      ? app.store.createPoint({
          goalId: goal.id, taskId: task.id, title: 'F', harness: 'codex', prompt: 'fork sibling on compacted U', dependsOn: [upstream.id],
        }).point
      : null;

    return { ...app, env, runCli, goal, upstream, pointA, pointB, pointF };
  };

  const verifyManualAndAuto = async (
    label: string,
    opts: { maxConcurrency: number; sharedA?: boolean; forkSibling?: boolean },
  ) => {
    // Manual wave + single-point preview
    {
      const fx = await setupCompactedFixture(`${label}-manual`, opts);
      const expectedIds = [fx.pointA?.id, fx.pointB.id, fx.pointF?.id].filter((id): id is string => Boolean(id));

      const singleB = await fx.runCli('run', fx.pointB.id, '--json');
      assert.equal(singleB.code, 3, `${label}: single run B preview must succeed: ${singleB.stderr}`);
      assert.equal((JSON.parse(singleB.stdout) as { sessionStrategy: string }).sessionStrategy, 'fresh');

      const manualPreview = await fx.runCli('run-ready', '--goal', fx.goal.id, '--json');
      assert.equal(manualPreview.code, 3, `${label}: manual run-ready preview must accept compacted fresh wave: stdout=${manualPreview.stdout} stderr=${manualPreview.stderr}`);
      const previewIds = (JSON.parse(manualPreview.stdout) as { points: Array<{ id: string }> }).points.map(p => p.id);
      assert.deepEqual(previewIds, expectedIds);

      const actual = await fx.api(`/api/goals/${fx.goal.id}/run-ready`, { method: 'POST', body: '{}' });
      assert.equal(actual.status, 200, `${label}: manual run-ready must return HTTP 200: ${JSON.stringify(actual.data)}`);
      assert.deepEqual(
        (actual.data.startedRuns as Array<{ pointId: string; sessionStrategy: string }>).map(r => [r.pointId, r.sessionStrategy]),
        expectedIds.map(id => [id, 'fresh']),
      );
      await waitFor(
        () => expectedIds.every(id => fx.store.getPoint(id)?.status === 'done') && !fx.runner.getLiveRunIds().length,
        10_000,
        `${label}: manual wave completes all candidates`,
      );
      for (const id of expectedIds) {
        const latestRun = fx.store.listRunsForPoint(id)[0]!;
        assert.equal(latestRun.sessionStrategy, 'fresh');
        assert.equal(latestRun.compiledPrompt.includes(imgUrl), false, `${label}: ${id} fresh prompt must not include local attachment ref`);
      }
    }

    // Auto-advance preview + actual auto on --yes
    {
      const fx = await setupCompactedFixture(`${label}-auto`, opts);
      const expectedIds = [fx.pointA?.id, fx.pointB.id, fx.pointF?.id].filter((id): id is string => Boolean(id));

      const autoPreview = await fx.runCli('auto', fx.goal.id, 'on', '--json');
      assert.equal(autoPreview.code, 3, `${label}: auto on preview must include all legal fresh candidates: ${autoPreview.stderr}`);
      const previewIds = (JSON.parse(autoPreview.stdout) as { points: Array<{ id: string }> }).points.map(p => p.id);
      assert.deepEqual(previewIds, expectedIds, `${label}: auto on preview must not starve compacted fresh candidates`);

      const loggedErrors: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        loggedErrors.push(args.map(a => String(a)).join(' '));
      };
      try {
        const autoYes = await fx.runCli('auto', fx.goal.id, 'on', '--yes', '--json');
        assert.equal(autoYes.code, 0, `${label}: auto on --yes failed: ${autoYes.stderr}`);
        await waitFor(
          () => expectedIds.every(id => fx.store.getPoint(id)?.status === 'done') && !fx.runner.getLiveRunIds().length,
          10_000,
          `${label}: auto-advance completes all candidates`,
        );
      } finally {
        console.error = origError;
      }
      assert.equal(
        loggedErrors.filter(line => /RemoteHarnessError|image attachments/i.test(line)).length,
        0,
        `${label}: unexpected RemoteHarnessError: ${loggedErrors.join('\n')}`,
      );
      for (const id of expectedIds) {
        const latestRun = fx.store.listRunsForPoint(id)[0]!;
        assert.equal(latestRun.sessionStrategy, 'fresh');
        assert.equal(latestRun.compiledPrompt.includes(imgUrl), false);
      }
    }
  };

  // 1. Single-slot: compacted U -> B
  await verifyManualAndAuto('single-slot', { maxConcurrency: 1 });
  // 2. Dual-slot: shared compacted session A, B
  await verifyManualAndAuto('dual-slot-shared', { maxConcurrency: 2, sharedA: true });
  // 3. Three-slot: shared compacted session + fork branch A, B, F
  await verifyManualAndAuto('three-slot-fork', { maxConcurrency: 3, sharedA: true, forkSibling: true });
});
