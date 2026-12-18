import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const root = join(import.meta.dirname, '..');

test('preview-ui clears TRIFOLD_HOST and binds strictly to 127.0.0.1', { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-preview-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  // Inspect the real listening socket because server apiUrl() maps 0.0.0.0 to 127.0.0.1 for display.
  const probe = join(dir, 'probe.mjs');
  writeFileSync(probe, `
    import { Server } from 'node:http';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once('listening', () => {
        process.send?.({
          address: this.address(),
          hasTrifoldHost: Object.hasOwn(process.env, 'TRIFOLD_HOST'),
        });
      });
      return listen.apply(this, args);
    };
  `);

  const child = fork(join(root, 'scripts/preview-ui.mjs'), ['0'], {
    cwd: root,
    silent: true,
    execArgv: ['--experimental-strip-types', '--import', pathToFileURL(probe).href],
    env: {
      ...process.env,
      HOME: dir,
      TMPDIR: dir,
      TRIFOLD_DATA_DIR: join(dir, 'data'),
      TRIFOLD_HOST: '0.0.0.0',
    },
  });

  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', chunk => { output += String(chunk); });
  }
  const exited = once(child, 'exit');

  try {
    const [bound] = await Promise.race([
      once(child, 'message') as Promise<[{ address: { address: string; port: number } | string | null; hasTrifoldHost: boolean }]>,
      exited.then(([code, signal]) => assert.fail(`Exited before listening (${code ?? signal}):\n${output}`)),
    ]);

    assert.equal(bound.hasTrifoldHost, false, 'TRIFOLD_HOST should be deleted before starting the preview server');
    assert.ok(bound.address && typeof bound.address === 'object', `Expected AddressInfo, got ${String(bound.address)}`);
    assert.equal(bound.address.address, '127.0.0.1', `Expected loopback bind address, got ${bound.address.address}`);
    assert.ok(bound.address.port > 0, `Expected an ephemeral port, got ${bound.address.port}`);

    const response = await fetch(`http://127.0.0.1:${bound.address.port}/api/health`, {
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);

    child.kill('SIGTERM');
    const [code, signal] = await exited;
    assert.equal(code, 0, `Expected clean exit on SIGTERM, got code=${code} signal=${signal}:\n${output}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }
});
