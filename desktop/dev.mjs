import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import electron from 'electron';
import { HARNESSES } from '../shared/types.ts';
import { renderTray } from './icons.mjs';

renderTray(join(import.meta.dirname, 'dist'));
const profile = mkdtempSync(join(tmpdir(), 'trifold-desktop-'));
try {
  const stub = join(profile, 'agent');
  writeFileSync(stub, '#!/bin/sh\necho 1.0.0\n', { mode: 0o700 });
  accessSync(stub, constants.R_OK | constants.X_OK);
  const env = { HOME: profile, PATH: process.env.PATH, TMPDIR: tmpdir() };
  for (const kind of HARNESSES) env[`TRIFOLD_${kind.toUpperCase()}_BIN`] = stub;
  const checking = process.argv.includes('--check');
  const args = [import.meta.dirname, '--user-data-dir=' + profile];
  if (checking) args.push('--check');
  const app = spawn(electron, args, { env, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.kill(signal));
  const [code, signal] = await once(app, 'exit');
  assert.equal(code, 0, `Electron exited with ${signal ?? code}`);
  if (checking) {
    const pid = Number(readFileSync(join(profile, 'backend.pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.match(readFileSync(join(profile, 'backend/backend.log'), 'utf8'), /SIGTERM received/);
    console.log(`Quit passed. Backend ${pid} exited after SIGTERM.`);
  }
} finally {
  rmSync(profile, { recursive: true, force: true });
}
