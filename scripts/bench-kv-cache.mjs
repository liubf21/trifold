// Node 24. Runs real, potentially billable harness calls, never a simulated fallback.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { startServer } from '../server/src/index.ts';

const { values } = parseArgs({ options: {
  harness: { type: 'string', default: 'all' },
  trials: { type: 'string', default: '1' },
  effort: { type: 'string', default: 'low' },
  model: { type: 'string' },
  'full-access': { type: 'boolean' },
  json: { type: 'boolean' },
} });
const trials = Number(values.trials);
const { effort, model } = values;
const fresh = { strategy: 'fresh', options: { mode: 'fresh' } };
const fork = { strategy: 'fork_upstream', options: { mode: 'auto', inheritStrategy: 'fork' } };
const append = { strategy: 'append_upstream', options: { mode: 'auto', inheritStrategy: 'append' } };
// Append mutates the seed. Fork must always take its snapshot first.
const arms = { codex: [fresh, fork, append], agy: [fresh, fork, append], claude: [fresh, fork, append] };
if (![...Object.keys(arms), 'all'].includes(values.harness) ||
    !['low', 'medium', 'high'].includes(effort) || !Number.isSafeInteger(trials) || trials < 1) {
  console.error('Usage: node scripts/bench-kv-cache.mjs --harness codex|agy|claude|all --trials N --effort low|medium|high [--model ID] [--full-access] [--json]');
  process.exit(2);
}
const harnesses = values.harness === 'all' ? Object.keys(arms) : [values.harness];
const host = '127.0.0.1';

class BenchmarkError extends Error {}

// startServer embeds its port in the worker environment before listen(), so :0 alone would misroute commits.
async function ephemeralPort() {
  const probe = createServer().listen(0, host);
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

function workload(trial) {
  const codes = Array.from({ length: 192 }, (_, i) =>
    createHash('sha256').update(`trifold-lookup-v1:${trial}:${i}`).digest('hex').slice(0, 10));
  return {
    description: ['Synthetic lookup table. Use only this table and the Trifold commit command.',
      ...codes.map((code, i) => 'K' + String(i).padStart(3, '0') + '=' + code)].join('\n'),
    expected: codes[17] + ':' + codes[143],
  };
}

function metrics(usage) {
  const { inputTokens = null, cachedInputTokens = null, ttftMs = null, durationMs = null, costUsd = null } = usage ?? {};
  const hitRate = inputTokens > 0 && cachedInputTokens !== null && cachedInputTokens >= 0 && cachedInputTokens <= inputTokens
    ? cachedInputTokens / inputTokens : null;
  return { inputTokens, cachedInputTokens, hitRate, ttftMs, durationMs, costUsd };
}

function summarize(harness, strategy, samples) {
  const rows = samples.filter(s => s.harness === harness && s.strategy === strategy);
  const passed = rows.filter(s => s.passed);
  const means = {}, observed = {};
  for (const key of Object.keys(metrics(null))) {
    const numbers = passed.map(s => s[key]).filter(Number.isFinite);
    observed[key] = numbers.length;
    means[key] = numbers.length ? numbers.reduce((a, b) => a + b, 0) / numbers.length : null;
  }
  return { harness, strategy, attempts: rows.length, passed: passed.length,
    passRate: rows.length ? passed.length / rows.length : null, means, observed };
}

// Do not serialize provider stderr, prompts, model IDs, native session paths or credentials.
function failure(run) {
  if (/executable not found/i.test(run.error)) return 'binary-unavailable';
  if (/(conversation|session|thread).*not found/i.test(run.error)) return 'session-unavailable';
  if (/login|sign in|authenticat|unauthorized/i.test(run.error)) return 'authentication';
  if (/permission denied|not permitted|read.only file system/i.test(run.error)) return 'permission';
  return run.status === 'done' ? 'answer-or-point-status' : run.status;
}

async function benchmark(root) {
  const port = await ephemeralPort();
  const dataDir = join(root, 'data');
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('TRIFOLD_') && !['TRIFOLD_CODEX_BIN', 'TRIFOLD_AGY_BIN', 'TRIFOLD_CLAUDE_BIN'].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, { TRIFOLD_PORT: String(port), TRIFOLD_HOST: host, TRIFOLD_DATA_DIR: dataDir });
  const { server, store, runner, apiUrl, operatorToken } = startServer({ host, port, dataDir, seed: false });
  if (values['full-access']) store.updateSettings({ permissionMode: 'full-access' });
  const warmups = [], samples = [];
  let activePoint;
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  async function api(path, body) {
    const response = await fetch(apiUrl + '/api/' + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${operatorToken}` }, signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new BenchmarkError(`Trifold HTTP ${response.status} on ${path}`);
    return response.json();
  }

  async function execute(pointId, { strategy, options }, expected) {
    interrupt.signal.throwIfAborted();
    const path = 'points/' + pointId;
    const plan = await api(path + '/context?' + new URLSearchParams(options));
    if (plan.sessionStrategy !== strategy) {
      throw new BenchmarkError(`Expected ${strategy}, planned ${plan.sessionStrategy} for ${pointId}`);
    }
    activePoint = pointId;
    const { run: started } = await api(path + '/run', { ...options, effort });
    const deadline = performance.now() + 180_000;
    let run = store.getRun(started.id);
    while (run.status === 'running' && performance.now() < deadline) {
      await sleep(100, undefined, { signal: interrupt.signal });
      run = store.getRun(started.id);
    }
    if (run.status === 'running') {
      await runner.stopPointRun(pointId);
      run = store.getRun(started.id);
    }
    activePoint = undefined;
    if (run.mode !== (strategy === 'fresh' ? 'fresh' : 'resume')) {
      throw new BenchmarkError(`Unexpected run mode for ${strategy}: ${run.id}`);
    }
    if (run.status === 'done' && plan.inheritNativeSessionId && run.nativeSessionId) {
      const sameThread = run.nativeSessionId === plan.inheritNativeSessionId;
      if (sameThread !== (strategy === 'append_upstream')) {
        throw new BenchmarkError(`Unexpected session identity for ${strategy}: ${run.id}`);
      }
    }
    const point = store.getPoint(pointId);
    const answer = point.conclusion?.summary.trim();
    const passed = run.status === 'done' && point.status === 'done' && answer === expected;
    return {
      runId: run.id, startedAt: run.startedAt, strategy: plan.sessionStrategy, mode: run.mode,
      answer: /^(READY|[0-9a-f]{10}:[0-9a-f]{10})$/.test(answer) ? answer : null,
      status: run.status, source: point.conclusion?.source ?? null, passed, failure: passed ? null : failure(run),
      ...metrics(run.usage),
    };
  }

  try {
    server.listen(port, host);
    await once(server, 'listening');
    for (const harness of harnesses) {
      for (let trial = 1; trial <= trials; trial++) {
        const cwd = join(root, harness + '-' + trial);
        mkdirSync(cwd);
        const { description, expected } = workload(trial);
        const { goal } = await api('goals', { title: 'Lookup v1', description, cwd });
        const create = async (title, prompt, dependsOn = []) => {
          const { point } = await api('goals/' + goal.id + '/points', {
            harness, model, title, prompt, dependsOn, lockedByHuman: true,
          });
          return point.id;
        };
        const seed = await create('Reference', 'Seed the lookup table for the next turn. Commit exactly READY as summary and reply only READY.');
        const warmup = await execute(seed, fresh, 'READY');
        const hasSession = Boolean(store.getPoint(seed).nativeSessionId);
        warmups.push({ harness, trial, ...warmup, hasSession });
        if (!warmup.passed || !hasSession) continue;

        for (const arm of arms[harness]) {
          const id = await create('Lookup', 'Look up K017 and K143. Join their values in that order with a single colon. ' +
            'Commit exactly that string as summary and reply with only the string. No other tools or explanation.', [seed]);
          const sample = await execute(id, arm, expected);
          samples.push({ harness, trial, expected, ...sample });
        }
      }
    }
    const summary = harnesses.flatMap(h => arms[h].map(({ strategy }) => summarize(h, strategy, samples)));
    return { workload: 'lookup-v1', effort, trials, warmups, samples, summary };
  } finally {
    if (activePoint) await runner.stopPointRun(activePoint);
    await new Promise(resolve => server.close(resolve));
    store.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

const root = mkdtempSync(join(tmpdir(), 'trifold-kv-'));
try {
  const report = await benchmark(root);
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log('Warmups (excluded)');
    console.table(report.warmups);
    console.log('Samples');
    console.table(report.samples);
    console.log('Comparison: means over passed samples only; null = unavailable');
    console.table(report.summary.map(({ means: { hitRate, ...means }, observed, ...group }) => ({
      ...group, ...means, hitRate: hitRate === null ? null : (hitRate * 100).toFixed(2) + '%', hitRateSamples: observed.hitRate,
    })));
  }
  if (report.summary.some(group => group.passed !== trials)) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof BenchmarkError ? error.message : 'Benchmark interrupted or failed.');
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
