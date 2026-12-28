import './clean-env.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { HarnessRunner } from '../server/src/harnesses/runner.ts';

const skip = process.platform === 'win32';
const body = JSON.stringify({ summary: 'Answer', ops: [] });

async function plan(t: TestContext, harness: 'claude' | 'agy', rows: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-planner-pipes-'));
  const bin = join(dir, 'stub');
  const file = join(dir, 'holder');
  writeFileSync(bin, `#!/usr/bin/env node
if (!process.argv.includes('stream-json') || process.argv.includes('--input-format')) process.exit();
const holder = require('node:child_process').spawn('sleep', ['30'], { stdio: 'inherit' });
require('node:fs').writeFileSync(${JSON.stringify(file)}, String(holder.pid));
for (const row of ${JSON.stringify(rows)}) console.log(JSON.stringify(row));
holder.unref();
`, { mode: 0o755 });
  const previous = process.env;
  process.env = { ...previous, HOME: dir, CLAUDE_CONFIG_DIR: join(dir, '.claude'), TRIFOLD_CLAUDE_BIN: bin, TRIFOLD_AGY_BIN: bin };
  const store = new TrifoldStore(dir);
  store.updateSettings({ defaultHarness: harness, permissionMode: 'full-access' });
  const runner = new HarnessRunner({ store, eventBus: new TrifoldEventBus(), apiUrl: 'http://127.0.0.1:1', cliPath: bin });
  t.after(async () => {
    if (existsSync(file)) try { process.kill(Number(readFileSync(file)), 'SIGKILL'); } catch { /* gone */ }
    await runner.shutdown();
    store.close();
    process.env = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const goalId = store.createGoal({ title: 'Goal', cwd: dir }).id;
  const result = await runner.planGraph({ goalId, instruction: 'Plan', harness });
  assert.equal(result.summary, 'Answer');
  return Number(readFileSync(file));
}

test('Claude success with an empty result confirms earlier text when pipes are cut', { skip }, async t => {
  await plan(t, 'claude', [
    { type: 'assistant', message: { content: [{ type: 'text', text: body }] } },
    { type: 'result', subtype: 'success', is_error: false, result: '' },
  ]);
});

test('AGY success with an empty response confirms earlier text when pipes are cut', { skip }, async t => {
  await plan(t, 'agy', [
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: body } },
    { event: 'result', result: { status: 'SUCCESS', response: '' } },
  ]);
});

test('the planner cleans up its process group when inherited pipes hit the deadline', { skip }, async t => {
  const pid = await plan(t, 'claude', [{ type: 'result', subtype: 'success', result: body }]);
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
      return;
    }
    await sleep(20);
  }
  assert.fail('planner pipe holder still alive');
});
