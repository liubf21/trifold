import './clean-env.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HARNESSES } from '../shared/types.ts';

const cli = join(import.meta.dirname, '../bin/trifold.mjs');

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'trifold doctor-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    HOME: join(cwd, 'home'), PATH: cwd, TRIFOLD_DATA_DIR: join(cwd, 'data'), TRIFOLD_API_URL: 'invalid',
    DSH_AGENTS_HOME: join(cwd, 'custom'), TRIFOLD_SSH_BIN: join(cwd, 'ssh'),
  };
  function stub(name: string, body: string) {
    writeFileSync(join(cwd, name), `#!/bin/sh
echo "${name} $*" >> probes
${body}
`, { mode: 0o755 });
  }
  for (const kind of HARNESSES) {
    env['TRIFOLD_' + kind.toUpperCase() + '_BIN'] = join(cwd, kind);
    stub(kind, 'echo private-error >&2; exit 1');
  }
  stub('ssh', `case "$1" in
    -G) echo "controlmaster auto"; echo "controlpersist 300"; echo "controlpath private-socket";;
    -O) [ "$2" = check ];;
    *) echo private-directory;;
  esac`);
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /private-/);
    assert.ok(!existsSync(env.TRIFOLD_DATA_DIR!));
    return result;
  }
  return { run, stub, probes: () => readFileSync(join(cwd, 'probes'), 'utf8') };
}

test('doctor works before serve, checks local MCP and reports per-harness sandbox and Skill evidence', t => {
  const { run, stub, probes } = fixture(t);
  assert.match(run('--help').stdout, /doctor.*--json/);
  assert.equal(run('install-skill').status, 0);
  stub('codex', `case "$*" in
    --version) echo "codex-cli 1.2.3";;
    "exec --help") echo "--sandbox <mode> [read-only, workspace-write]";;
    *) exit 1;;
  esac`);
  stub('agy', 'echo 1.0.0');
  stub('claude', 'echo "2.1.313 (Claude Code)"');
  stub('dsh', 'echo "dsh 0.2.1-rc.5"');
  stub('cursor', 'if [ "$1" = --version ]; then echo 2026.12.14-abcdef0; else echo "Cursor Agent --print --output-format stream-json --sandbox --mode --resume"; fi');
  const result = run('doctor', '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.node, { version: process.versions.node, ok: true });
  assert.deepEqual(report.mcp, { ok: true, toolCount: 9 });
  assert.equal(report.ssh, null);
  assert.deepEqual(HARNESSES, ['agy', 'claude', 'codex', 'cursor', 'dsh']);
  assert.deepEqual(report.harnesses.map((h: { kind: string }) => h.kind), HARNESSES);
  const [agy, claude, codex, cursor, dsh] = report.harnesses;
  assert.equal(cursor.sandbox, 'eligible');
  assert.equal(cursor.skillInstalled, false);
  assert.equal(codex.version, '1.2.3');
  assert.equal(codex.sandbox, 'eligible');
  assert.equal(codex.skillInstalled, true);
  assert.equal(agy.sandbox, 'unknown');
  assert.equal(claude.skillInstalled, false);
  assert.equal(claude.sandbox, 'blocked');
  assert.equal(dsh.skillInstalled, false);
  assert.equal(dsh.sandbox, 'blocked');
  assert.match(dsh.detail, /0\.2\.2-rc\.1/);
  assert.deepEqual(probes().trim().split('\n').sort(), [
    'agy --help', 'agy --version', 'claude --version', 'codex --version', 'codex exec --help', 'cursor --help', 'cursor --version', 'dsh --version',
  ]);
});

test('doctor fails with actionable text and parseable JSON when no candidate passes', t => {
  const { run } = fixture(t);
  const human = run('doctor');
  assert.equal(human.status, 1);
  for (const label of ['Node', 'TRIFOLD_CODEX_BIN', 'workspace-write', 'install-skill', 'MCP', '--ssh']) {
    assert.ok(human.stdout.includes(label), human.stdout);
  }
  const result = run('doctor', '--json');
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  for (const h of report.harnesses) assert.equal(h.version, null);
});

test('doctor only checks SSH on request, using the workspace preflight and reuse probes', t => {
  const { run, stub, probes } = fixture(t);
  stub('agy', 'if [ "$1" = --version ]; then echo 1.0.0; else echo --sandbox; fi');
  stub('claude', 'echo "2.1.314 (Claude Code)"');
  stub('dsh', 'echo 0.2.2-rc.1');
  assert.equal(run('install-skill', '--dir', 'custom/skills/trifold').status, 0);
  assert.equal(run('doctor', '--ssh', 'invalid;target').status, 1);
  assert.equal(run('doctor', '--remote-cwd', 'project').status, 1);
  const check = () => run('doctor', '--json', '--ssh', 'example', '--remote-cwd', 'my project');
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ssh.ok, true);
  assert.equal(report.ssh.reuse, 'available');
  const [agy, claude, , , dsh] = report.harnesses;
  assert.equal(dsh.skillInstalled, true);
  assert.equal(dsh.sandbox, 'eligible');
  for (const h of [agy, claude]) {
    assert.equal(h.sandbox, 'blocked');
    assert.match(h.detail, /SSH/);
  }
  const ssh = probes().split('\n').filter(line => line.startsWith('ssh '));
  assert.equal(ssh.length, 3);
  assert.match(ssh[0], /BatchMode=yes .*-- example cd -- 'my project' && pwd/);
  assert.match(ssh[1], /^ssh -G /);
  assert.match(ssh[2], /^ssh -O check /);
  stub('ssh', 'echo private-error >&2; exit 1');
  const failed = check();
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).ssh.ok, false);
});
