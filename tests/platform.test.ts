import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeSandboxError, resolveClaudeBin } from '../server/src/harnesses/detect.ts';

for (const [platform, label] of [['linux', 'Linux'], ['win32', 'Windows']] as const) {
  test(`Claude Code on ${label} explains safe alternatives without relaxing the worker sandbox`, t => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...original, value: platform });
    t.after(() => Object.defineProperty(process, 'platform', original));

    assert.match(claudeSandboxError()!, /workspace-write only on macOS/);
    const detail = claudeSandboxError('2.1.314 (Claude Code)')!;
    assert.ok(detail.includes(label), detail);
    assert.match(detail, /another harness/);
    assert.match(detail, /read-only planning/);
    assert.match(detail, /full-access.*without write limits/);
  });
}

test('Windows detects native Claude Code rather than a POSIX shim and respects the explicit binary', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-path-'));
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const env = process.env;
  t.after(() => {
    process.env = env;
    Object.defineProperty(process, 'platform', original);
    rmSync(dir, { recursive: true, force: true });
  });
  Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
  process.env = { PATH: dir };
  for (const name of ['claude', 'claude.exe']) writeFileSync(join(dir, name), '', { mode: 0o755 });
  assert.equal(resolveClaudeBin(), join(dir, 'claude.exe'));
  const explicit = join(dir, 'custom.exe');
  writeFileSync(explicit, '', { mode: 0o755 });
  process.env.TRIFOLD_CLAUDE_BIN = explicit;
  assert.equal(resolveClaudeBin(), explicit);
});
