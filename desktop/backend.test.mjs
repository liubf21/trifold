import assert from 'node:assert/strict';
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { TrifoldStore } from '../server/src/core/store.ts';
import { HARNESSES } from '../shared/types.ts';
import { startBackend } from './backend.mjs';

test('desktop backend owns the store until SIGTERM or IPC disconnect', async t => {
  const home = mkdtempSync(join(tmpdir(), 'trifold shell #'));
  const dataDir = join(home, 'backend');
  const stub = join(home, 'agent');
  writeFileSync(stub, `#!/bin/sh
if [ -n "$TRIFOLD_POINT_ID" ] && [ "$1" = exec ]; then
  echo $$ > worker.pid
  exec /bin/sleep 30
fi
echo 1.0.0
`, { mode: 0o700 });
  accessSync(stub, constants.R_OK | constants.X_OK);
  const env = { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  for (const kind of HARNESSES) env[`TRIFOLD_${kind.toUpperCase()}_BIN`] = stub;
  const children = [];
  function start() {
    const backend = startBackend(join(import.meta.dirname, '../server/src/index.ts'), dataDir, env);
    children.push(backend);
    return backend;
  }
  t.after(async () => {
    for (const backend of children) {
      backend.child.kill();
      await backend.exited;
    }
    rmSync(home, { recursive: true, force: true });
  });

  const store = new TrifoldStore(dataDir);
  const goalId = store.createGoal({ title: 'Test', cwd: home }).id;
  const taskId = store.createTask({ goalId, title: 'Test' }).id;
  const { point } = store.createPoint({ goalId, taskId, title: 'Test', prompt: 'Test', harness: 'codex' });
  store.close();
  const first = start();
  const url = await first.ready;
  const second = start();
  await assert.rejects(second.ready, /Cannot lock/);
  assert.notEqual((await second.exited).code, 0);
  const health = await (await fetch(url + '/api/health')).json();
  assert.deepEqual(health.harnesses.map(h => h.binaryPath), HARNESSES.map(() => stub));
  const response = await fetch(url + '/api/points/' + point.id + '/run', { method: 'POST', body: '{}' });
  assert.equal(response.status, 200, await response.text());
  const marker = join(home, 'worker.pid');
  for (let i = 0; i < 100 && !existsSync(marker); i++) await delay(20);
  const worker = Number(readFileSync(marker, 'utf8'));
  process.kill(worker, 0);
  first.stop();
  assert.equal((await first.exited).code, 0);
  assert.throws(() => process.kill(first.child.pid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(worker, 0), { code: 'ESRCH' });
  await assert.rejects(fetch(url));
  assert.match(readFileSync(join(dataDir, 'backend.log'), 'utf8'), /SIGTERM received/);

  const replacement = start();
  await replacement.ready;
  replacement.child.disconnect();
  assert.equal((await replacement.exited).code, 0);
});
