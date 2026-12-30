// Which MCP servers and connectors a worker carries, chosen per harness.
//
// The contract these tests fix:
//   settings.mcpSelection     { claude?, codex?, dsh? }, each 'all', 'none' or a list of service ids. Missing means 'all'.
//   run.mcpSelection          what the run was started with. A run that has none recorded counts as 'all'.
//   GET /api/mcp-servers?harness=<claude|codex|dsh>[&refresh=true]
//                             { servers: [{ id, name, type, connected }], checkedAt, error? }
//                             type: 'server' | 'plugin' | 'connector'. Without refresh it never runs the CLI.
//                             connected: false means "not connected" for Claude Code, which can still be chosen. For Codex
//                             and DSH it means turned off in the CLI, which no choice turns on.
//                             checkedAt without servers or an error means that nothing is configured.
//   MCP_HARNESSES, isMcpHarness()   in shared/types.ts: who can choose. AGY and Cursor cannot, so they are read-only: they
//                             start what their own configuration says, and every way to choose for them is refused.
//   GET /api/points/:id/context
//                             also mcpSelection (what the run would use) and mcpSelectionChanged (true when a kept
//                             session makes that differ from the settings)
//   trifold settings --mcp <harness>=<all|none|id>, repeated for several ids
//   Refreshing also stores how to match each Claude Code service: an address without its user name, password, query
//   and fragment, or a command. Only a launch reads these rules. No API, event, log or CLI output returns them.
//   A Claude Code launch reads the stored rules and never lists the servers, because listing connects to all of them.
//   The CLI versions in connections() are the lowest that may launch with a choice. Later ones may too.
//
//   A DSH launch adds `- id: "<row id>"` with `disabled: true` to its one patch file for each service left out. It prints
//   the profile without and with that same file, and starts only if nothing else changed. It refuses what it cannot tell.
//
// mcp-stub.cjs stands in for the CLIs and really starts a harmless process per MCP server, so most tests check what
// ran, not which arguments were passed.
import './clean-env.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { Run } from '../shared/types.ts';
import * as shared from '../shared/types.ts';
import { createRequestHandler } from '../server/src/api/router.ts';
import { TrifoldEventBus } from '../server/src/core/events.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { killProbesNow } from '../server/src/harnesses/detect.ts';
import { isTransientFailure } from '../server/src/harnesses/parsers.ts';
import { HarnessRunner } from '../server/src/harnesses/runner.ts';

const cliPath = join(import.meta.dirname, '../bin/trifold.mjs');
const SECRET = 'SECRET-ADDRESS';
/** Part of a command. Matching a plugin's server needs the whole command, so it may be stored, but never shown. */
const ARGUMENT = 'PRIVATE-ARGUMENT';
const RATE_LIMIT = 'exceeded retry limit, last status: 429 Too Many Requests';

type Harness = 'claude' | 'codex' | 'dsh';
type AnyHarness = Harness | 'agy' | 'cursor';
type Service = { id: string; name: string; type: 'server' | 'plugin' | 'connector'; connected: boolean };
type Catalog = { servers: Service[]; checkedAt: string | null; error?: string };
type Selection = 'all' | 'none' | string[];
type Stub = {
  version: string; ignoreFlags?: boolean; listError?: string;
  servers: { name: string; source?: string; url?: string; command?: string[]; plugin?: string; enabled?: boolean; needsAuth?: boolean;
    status?: 'pending' | 'failed' | 'disabled' }[];
  apps: { id: string; name: string; description?: string; isAccessible: boolean; isEnabled?: boolean }[];
  /** Codex answers with its whole app store. See appStore() in the stub. */
  list?: { apps?: number; bytes?: number; pages?: number; updates?: number; ignoresOptOut?: boolean; problem?: 'endless' | 'broken' | 'exits' };
};
/** One entry of a DSH profile. `{ js }` is an expression that only DSH evaluates. */
type Row = { id?: string; name: string; disabled?: boolean | { js: string }; group?: boolean; config?: unknown };
type DshStub = {
  version: string; rows: Row[]; ignoreFlags?: boolean; listError?: string;
  /** Rows that appear between the two times the profile is printed. */
  added?: Row[];
  silentDump?: 'plain' | 'patched';
};
type State = Record<'claude' | 'codex', Stub> & { dsh: DshStub } & Record<'agy' | 'cursor', { version: string; servers: { name: string }[] }>;
const HARNESSES = ['claude', 'codex'] as const;
const MODES = ['workspace-write', 'full-access'] as const;

const local = (name: string) => ['node', name + '.js', '--profile', ARGUMENT];
const remote = (name: string) => `https://${name}.example.com/mcp?key=${SECRET}`;

const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client', INCLUDE = '@deepseek-ai/cordis-plugin-include';
const dshServer = (name: string, more: Partial<Row> = {}): Row => ({
  id: 'row-' + name, name: MCP_CLIENT, ...more,
  config: { serverName: 'example-' + name, transport: 'stdio', command: 'node', args: [name + '.js', '--key', SECRET], env: { TOKEN: SECRET } },
});
const group = (id: string, config: Row[], more: Partial<Row> = {}): Row => ({ id, name: '@deepseek-ai/cordis-plugin-group', ...more, group: true, config });

/** What the user has connected. The names overlap on purpose. */
const connections = (): State => ({
  dsh: {
    version: '0.3.0-rc.2',
    rows: [
      { id: 'mcp-resources', name: '@deepseek-ai/dsh-mcp-resources' },
      // Expressions and text of rows that have nothing to do with MCP must not get in the way.
      { id: 'plugin-manager', name: '@deepseek-ai/dsh-plugin-manager', disabled: { js: '"!ctx.get(\'profileContext\')"' } },
      { id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode', config: { section:
        `Text, not rows:\n\n- id: row-fake\n  name: '${MCP_CLIENT}'\n  config:\n    serverName: example-fake\n- id: row-text\n  name: '${INCLUDE}'` } },
      { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'deepseek-x', model: 'model-a' } },
      dshServer('docs'),
      dshServer('mail'),
      // The user turned these off. Trifold never turns them on.
      dshServer('off', { disabled: true }),
      group('resting', [dshServer('resting')], { disabled: true }),
      group('tools', [dshServer('web'), group('inner', [dshServer('notes')])]),
      { id: 'old-include', name: INCLUDE, disabled: true, config: { path: './old.yml' } },
      { id: 'headless-runner', name: '@deepseek-ai/dsh-headless', config: { task: { js: 'ctx.headlessStartup.task' } } },
    ],
  },
  agy: { version: '1.6.4', servers: [{ name: 'example-docs' }, { name: 'example-plugin' }] },
  cursor: { version: '2026.12.14-abcdef0', servers: [{ name: 'example-docs' }, { name: 'example-mail' }] },
  claude: {
    version: '2.1.358 (Claude Code)', apps: [],
    servers: [
      { name: 'example-docs', source: 'user', command: local('docs') },
      { name: 'example-mail', source: 'user', command: local('mail') },
      { name: 'example-web', source: 'user', url: remote('web') },
      { name: 'plugin:example:example-docs', source: 'plugin', command: local('plugin-docs') },
      { name: 'claude.ai example-docs', source: 'claudeai', url: remote('docs') },
      { name: 'claude.ai Example Mail', source: 'claudeai', url: remote('mail') },
    ],
  },
  codex: {
    version: 'codex-cli 0.180.0',
    servers: [
      { name: 'example-docs' },
      { name: 'example-mail' },
      // The user turned this one off. Trifold never turns it on.
      { name: 'example-off', enabled: false },
      { name: 'example-plugin', plugin: 'example@sample' },
      { name: 'example-mail', plugin: 'example@sample' },
      { name: 'example-other', plugin: 'other@sample' },
    ],
    apps: [
      { id: 'app_docs', name: 'example-docs', isAccessible: true },
      { id: 'app_mail', name: 'Example Mail', isAccessible: true },
      { id: 'app_store', name: 'Example Store', isAccessible: false },
    ],
  },
});

/** Each service the user can choose: its type, and the name its process logs. */
const services: Record<Harness, [Service['type'], string][]> = {
  claude: [
    ['server', 'example-docs'], ['server', 'example-mail'], ['server', 'example-web'], ['plugin', 'plugin:example:example-docs'],
    ['connector', 'claude.ai example-docs'], ['connector', 'claude.ai Example Mail'],
  ],
  codex: [
    ['server', 'example-docs'], ['server', 'example-mail'], ['plugin', 'example-plugin'], ['plugin', 'example-other'],
    ['connector', 'app:app_docs'], ['connector', 'app:app_mail'],
  ],
  dsh: [['server', 'example-docs'], ['server', 'example-mail'], ['server', 'example-web'], ['server', 'example-notes']],
};
const everything = (harness: Harness) => services[harness].map(([, name]) => name).sort();
const PROJECT = 'example-project';

function setEnv(t: TestContext, values: Record<string, string>) {
  const before = Object.keys(values).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of before) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
}

async function fixture(t: TestContext, change: (state: State) => void = () => {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trifold-mcp-')));
  const home = join(dir, 'home'), work = join(dir, 'work'), data = join(dir, 'data');
  for (const path of [join(home, '.codex'), join(home, '.claude'), work]) mkdirSync(path, { recursive: true });
  for (const cli of shared.HARNESSES) {
    writeFileSync(join(dir, cli), `#!/usr/bin/env node
require(${JSON.stringify(join(import.meta.dirname, 'mcp-stub.cjs'))})(${JSON.stringify(cli)}, ${JSON.stringify(dir)})
  .catch(error => { console.error(error); process.exit(9); });
`, { mode: 0o755 });
  }
  writeFileSync(join(dir, 'absent'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  // No test may read the real home, real sessions or a real CLI.
  setEnv(t, {
    HOME: home, CODEX_HOME: '', CLAUDE_CONFIG_DIR: join(home, '.claude'), DSH_HOME: join(home, '.dsh'),
    CURSOR_CONFIG_DIR: join(home, '.cursor'), CURSOR_DATA_DIR: '',
    TRIFOLD_CLAUDE_BIN: join(dir, 'claude'), TRIFOLD_CODEX_BIN: join(dir, 'codex'),
    TRIFOLD_AGY_BIN: join(dir, 'absent'), TRIFOLD_DSH_BIN: join(dir, 'absent'), TRIFOLD_CURSOR_BIN: join(dir, 'absent'),
  });
  // Limited Claude Code workers run only on macOS. The stub needs no sandbox.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));

  const state = connections();
  /** What the user connects or removes, in the stub and in the configuration that Codex keeps. */
  const connect = (edit: typeof change) => {
    edit(state);
    writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
    const { servers } = state.codex;
    writeFileSync(join(home, '.codex/config.toml'), [
      ...servers.filter(s => !s.plugin).map(s => `[mcp_servers.${s.name}]\ncommand = "node"\nargs = ["--key", "${SECRET}"]\n` +
        (s.enabled === false ? 'enabled = false\n' : '')),
      ...[...new Set(servers.flatMap(s => s.plugin ?? []))].map(plugin => `[plugins."${plugin}"]\nenabled = true\n`),
    ].join('\n'));
  };
  connect(change);

  const bus = new TrifoldEventBus();
  const published: string[] = [];
  const publish = bus.publish.bind(bus);
  bus.publish = event => { published.push(JSON.stringify(event)); publish(event); };
  const logged: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  }

  let store: TrifoldStore, runner: HarnessRunner, handler: ReturnType<typeof createRequestHandler>;
  const server = createServer((req, res) => void handler(req, res)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const open = () => {
    store = new TrifoldStore(data);
    runner = new HarnessRunner({ store, eventBus: bus, apiUrl, cliPath, autoResumeDelaysMs: [40, 80] });
    handler = createRequestHandler({ store, runner, eventBus: bus, apiUrl, staticDir: dir });
  };
  open();
  t.after(async () => {
    rmSync(join(dir, 'hold-list'), { force: true });
    await runner.shutdown();
    server.closeAllConnections();
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const restart = async () => {
    await runner.shutdown();
    store.close();
    open();
  };

  const goalId = store!.createGoal({ title: 'Goal', cwd: work }).id;
  const taskId = store!.createTask({ goalId, title: 'Task' }).id;
  const create = (harness: AnyHarness, ...dependsOn: string[]) =>
    store.createPoint({ goalId, taskId, title: 'Point', prompt: 'Work', harness, dependsOn }).point.id;

  const http = async (path: string, body?: unknown) => {
    const response = await fetch(apiUrl + path, body === undefined ? undefined
      : { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  const catalog = async (harness: Harness, refresh = false): Promise<Catalog> => {
    const { status, text, json } = await http(`/api/mcp-servers?harness=${harness}${refresh ? '&refresh=true' : ''}`);
    assert.equal(status, 200, `GET /api/mcp-servers: ${status} ${text.slice(0, 200)}`);
    return json;
  };
  const set = async (mcpSelection: Partial<Record<Harness, Selection>>) => {
    const { status, text } = await http('/api/settings', { mcpSelection });
    assert.equal(status, 200, text);
  };
  /** Finds the ids the way the settings panel does: from the inventory, by type and name. */
  const choose = async (harness: Harness, ...names: string[]) => {
    const { servers } = await catalog(harness, true);
    const ids = names.map(name => {
      const [type] = services[harness].find(([, known]) => known === name)!;
      const shown = name.startsWith('app:') ? state.codex.apps.find(app => 'app:' + app.id === name)!.name : name;
      const found = servers.filter(s => s.type === type && shown.endsWith(s.name));
      assert.equal(found.length, 1, `${type} ${shown} in ${JSON.stringify(servers)}`);
      return found[0].id;
    });
    await set({ [harness]: ids });
    return ids;
  };

  const rows = (file: string) => existsSync(join(dir, file))
    ? readFileSync(join(dir, file), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
  /** The MCP servers that really started since forget(), also by a list command. A model check is not part of a worker. */
  const started = (...phases: string[]): string[] => [...new Set((rows('started.jsonl') as { name: string; phase: string }[])
    .filter(row => phases.length ? phases.includes(row.phase) : row.phase !== 'detect').map(row => row.name))].sort();
  type Call = { cli: AnyHarness; phase: string; args: string[]; patchFile?: string; patch?: string; cwd?: string; env?: Record<string, string> };
  const calls = (...phases: string[]) => (rows('calls.jsonl') as Call[])
    .filter(row => phases.includes(row.phase));
  const forget = () => { for (const file of ['started.jsonl', 'calls.jsonl', 'worked']) rmSync(join(dir, file), { force: true }); };
  const finished = async (pointId: string, runId: string) => {
    // A run that is still being checked has no process yet, so waitForRunExit alone can return too early.
    await until(() => store.getRun(runId)!.status !== 'running', 'the run to end');
    await runner.waitForRunExit(pointId, runId);
    return store.getRun(runId)! as Run & { mcpSelection?: Selection | null };
  };
  /** Runs the Point to its end, and reports only what this run started. */
  const run = async (pointId: string, options: Partial<Parameters<HarnessRunner['startPointRun']>[0]> = {}) => {
    forget();
    const { run } = await runner.startPointRun({ pointId, ...options });
    const saved = await finished(pointId, run.id);
    return { ...saved, started: started() };
  };
  const done = async (...args: Parameters<typeof run>) => {
    const result = await run(...args);
    assert.equal(result.status, 'done', result.error ?? '');
    return result;
  };
  /** The project's own servers, in the files each CLI reads from the workspace. */
  const addProjectServer = () => {
    writeFileSync(join(work, '.mcp.json'), JSON.stringify({ mcpServers: { [PROJECT]: { command: 'node', args: [PROJECT] } } }));
    mkdirSync(join(work, '.codex'), { recursive: true });
    writeFileSync(join(work, '.codex/config.toml'), `[mcp_servers.${PROJECT}]\ncommand = "node"\n`);
  };
  return {
    dir, home, work, data, apiUrl, goalId, taskId, published, logged, http, catalog, set, choose, create, run, done, finished, started,
    calls, forget, connect, addProjectServer, restart, next: (outcome: string) => writeFileSync(join(dir, 'next'), outcome),
    store: () => store, runner: () => runner,
  };
}

// Kept, so that waiting goes on while a test controls the time that Trifold sees.
const realTimeout = setTimeout;
const until = async (check: () => boolean, what: string) => {
  for (const deadline = Date.now() + 10_000; !check();) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
    await new Promise(resolve => realTimeout(resolve, 20));
  }
};

// ---- 1. The setting

test('MCP setting: each harness keeps its own choice, across a restart, and starts as all', async t => {
  const { http, set, restart } = await fixture(t);
  const read = async () => (await http('/api/settings')).json.settings.mcpSelection;
  const initial = await read();
  assert.deepEqual([initial?.claude ?? 'all', initial?.codex ?? 'all'], ['all', 'all']);
  await set({ claude: 'none' });
  await set({ codex: ['some-id'] });
  assert.deepEqual(await read(), { claude: 'none', codex: ['some-id'] });
  await http('/api/settings', { maxConcurrency: 2 });
  await restart();
  assert.deepEqual(await read(), { claude: 'none', codex: ['some-id'] });
  await set({ claude: 'all' });
  const { claude = 'all', codex } = await read();
  assert.deepEqual([claude, codex], ['all', ['some-id']]);
});

test('MCP setting: a malformed choice is refused with a reason and changes nothing', async t => {
  const { http, set } = await fixture(t);
  await set({ claude: 'none', codex: ['some-id'] });
  const before = (await http('/api/settings')).json;
  for (const mcpSelection of [
    null, 'none', [], 1, { claude: 'some' }, { claude: null }, { claude: true }, { claude: {} }, { codex: [1] }, { codex: [''] },
    { codex: ['ok', null] }, { gemini: 'none' },
    // These have no way to choose. Accepting the setting would promise something no launch does.
    { agy: 'none' }, { cursor: 'none' },
    // One bad harness refuses the whole change.
    { claude: 'all', codex: 'x' },
  ]) {
    const label = JSON.stringify(mcpSelection);
    const refused = await http('/api/settings', { maxConcurrency: 1, mcpSelection });
    assert.equal(refused.status, 400, label);
    assert.match(refused.json.error, /mcpSelection/, label);
    assert.deepEqual((await http('/api/settings')).json, before, label);
  }
});

test('MCP setting: a damaged stored choice never turns into all', async t => {
  const { set, create, store, runner, finished, started, calls } = await fixture(t);
  await set({ codex: 'none', claude: 'none' });
  const db = (store() as unknown as { db: { prepare(sql: string): { run(...values: string[]): { changes: number | bigint } } } }).db;
  const { changes } = db.prepare("UPDATE settings SET value = ? WHERE key = 'mcpSelection'").run('{"codex":"no');
  assert.equal(Number(changes), 1, 'stored under its own settings key');
  for (const harness of HARNESSES) {
    try {
      const { run } = await runner().startPointRun({ pointId: create(harness) });
      assert.equal((await finished(run.pointId, run.id)).status, 'failed');
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
    }
  }
  assert.deepEqual([started(), calls('run')], [[], []]);
});

test('MCP setting: the CLI shows and changes it', async t => {
  const { apiUrl, home, http, catalog } = await fixture(t);
  const cli = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, [cliPath, 'settings', ...args], {
      env: { PATH: process.env.PATH, HOME: home, TRIFOLD_API_URL: apiUrl }, timeout: 30_000,
    }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }));
  });
  const stored = async () => (await http('/api/settings')).json.settings.mcpSelection;
  const none = await cli('--mcp', 'claude=none', '--json');
  assert.equal(none.code, 0, none.stderr);
  assert.equal(JSON.parse(none.stdout).settings.mcpSelection.claude, 'none');
  const [one, two] = (await catalog('codex', true)).servers;
  assert.equal((await cli('--mcp', 'codex=' + one.id, '--mcp', 'codex=' + two.id)).code, 0);
  assert.deepEqual(await stored(), { claude: 'none', codex: [one.id, two.id] });
  const shown = (await cli()).stdout;
  assert.match(shown, /MCP/);
  assert.match(shown, /claude\b.*\bnone\b/i);
  assert.ok(shown.includes(one.name) && shown.includes(two.name), shown);
  assert.equal((await cli('--mcp', 'claude=all')).code, 0);
  assert.equal((await stored()).claude ?? 'all', 'all');
  for (const value of ['none', 'x=none', 'agy=none', 'claude=', 'claude=none --mcp claude=some-id']) {
    assert.equal((await cli(...['--mcp', ...value.split(' ')])).code, 2, value);
  }
});

// ---- 2. The inventory

test('MCP inventory: names, types and connection state from the CLI itself, never an address', async t => {
  const { http, catalog, data, logged, published } = await fixture(t, state => {
    state.claude.servers.find(s => s.name === 'claude.ai Example Mail')!.needsAuth = true;
  });
  const empty = await catalog('claude');
  assert.deepEqual([empty.servers, empty.checkedAt], [[], null]);
  for (const harness of HARNESSES) {
    const { servers, checkedAt, error } = await catalog(harness, true);
    assert.equal(error, undefined);
    assert.ok(Date.parse(checkedAt!) > 0);
    for (const service of servers) assert.deepEqual(Object.keys(service).sort(), ['connected', 'id', 'name', 'type']);
    assert.equal(new Set(servers.map(s => s.id)).size, servers.length, 'services with the same name have their own id');
    const counts = (type: string) => servers.filter(s => s.type === type).length;
    // Codex pages its apps, and also lists those the account never installed.
    assert.deepEqual([counts('server') - Number(servers.some(s => s.name === 'example-off')), counts('plugin'), counts('connector')],
      harness === 'claude' ? [3, 1, 2] : [2, 2, 2], JSON.stringify(servers));
    assert.deepEqual((await catalog(harness)).servers, servers, 'kept for the next time the panel opens');
  }
  assert.equal((await catalog('claude')).servers.find(s => s.type === 'connector' && s.name.endsWith('Example Mail'))!.connected, false);
  for (const query of ['', '?harness=agy', '?harness=x']) assert.equal((await http('/api/mcp-servers' + query)).status, 400, query);

  const text = [...HARNESSES.map(harness => http('/api/mcp-servers?harness=' + harness)), http('/api/health'), http('/api/settings')];
  for (const { text: body } of await Promise.all(text)) assert.ok(!body.includes(SECRET));
  assert.ok(![...logged, ...published].join('\n').includes(SECRET));
  for (const file of ['trifold.sqlite', 'trifold.sqlite-wal'].map(name => join(data, name)).filter(existsSync)) {
    assert.ok(!readFileSync(file).includes(SECRET), file);
  }
});

test('MCP inventory: a failed read says why, keeps the last list and hides the address', async t => {
  const { catalog, connect, logged } = await fixture(t);
  for (const harness of HARNESSES) {
    const before = await catalog(harness, true);
    connect(state => { state[harness].listError = `cannot reach the list: ${remote('docs')}`; });
    const failed = await catalog(harness, true);
    assert.match(failed.error!, /cannot reach the list|exit/i);
    assert.ok(!JSON.stringify(failed).includes(SECRET) && !logged.join('\n').includes(SECRET));
    assert.deepEqual([failed.servers, failed.checkedAt], [before.servers, before.checkedAt]);
    connect(state => { delete state[harness].listError; });
    assert.equal((await catalog(harness, true)).error, undefined);
  }
});

test('MCP inventory: a slow read holds up nothing else, and harness detection never does one', async t => {
  const { dir, http, catalog, calls } = await fixture(t);
  assert.equal((await http('/api/health?refresh=true')).status, 200);
  assert.deepEqual(calls('list'), []);
  writeFileSync(join(dir, 'hold-list'), '');
  let answered = false;
  const slow = catalog('claude', true).finally(() => { answered = true; });
  slow.catch(() => { /* Reported below. */ });
  await until(() => existsSync(join(dir, 'listing')) || answered, 'the CLI to be asked');
  const others = await Promise.all([http('/api/health?refresh=true'), http('/api/settings'), http('/api/mcp-servers?harness=claude')]);
  assert.deepEqual([others.map(r => r.status), answered], [[200, 200, 200], false]);
  rmSync(join(dir, 'hold-list'));
  assert.ok((await slow).servers.length);
});

test('MCP inventory: a chosen service that is gone stays chosen, shows as not connected and stops no launch', async t => {
  for (const [harness, kept, gone] of [
    ['claude', 'example-docs', 'claude.ai Example Mail'], ['codex', 'example-docs', 'example-plugin'], ['codex', 'example-docs', 'app:app_mail'],
  ] as const) await t.test(harness + ' ' + gone, async t => {
    const { choose, connect, catalog, http, create, done } = await fixture(t);
    const ids = await choose(harness, kept, gone);
    const before = (await catalog(harness)).servers.find(s => s.id === ids[1])!;
    connect(state => {
      state[harness].servers = state[harness].servers.filter(s => s.name !== gone);
      state[harness].apps = state[harness].apps.filter(a => 'app:' + a.id !== gone);
    });
    assert.deepEqual((await catalog(harness, true)).servers.find(s => s.id === ids[1]), { ...before, connected: false });
    assert.deepEqual((await http('/api/settings')).json.settings.mcpSelection[harness], ids);
    assert.deepEqual((await done(create(harness))).started, [kept]);
  });
});

// ---- 3 and 4. What a worker starts

// These arguments are the ones of today. This test passes before the feature exists, and must go on passing.
test('MCP launch: all passes exactly the arguments of today, and checks nothing more', async t => {
  const { set, create, done, calls, work, http, runner, goalId } = await fixture(t);
  const sandbox = { sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
    network: { allowLocalBinding: true }, filesystem: { disabled: false }, allowAppleEvents: false },
  permissions: { blockWritesOutsideWorkingDirectories: true } };
  const effort = ['-c', 'model_reasoning_effort="high"'];
  const limits = (mode: string) => ['-c', 'approval_policy="never"', '-c', `sandbox_mode="${mode}"`,
    '-c', 'sandbox_workspace_write.network_access=true', '-c', 'sandbox_workspace_write.writable_roots=[]', ...effort];
  for (const explicit of [false, true]) {
    if (explicit) await set({ claude: 'all', codex: 'all' });
    for (const permissionMode of MODES) {
      await http('/api/settings', { permissionMode });
      const full = permissionMode === 'full-access';
      const claude = ['-p', '--output-format', 'stream-json', '--verbose', '--effort', 'high', '--include-partial-messages',
        '--permission-mode', 'bypassPermissions', ...(full ? [] : ['--settings', JSON.stringify(sandbox)])];
      const approval = full ? ['--dangerously-bypass-approvals-and-sandbox', ...effort] : limits('workspace-write');
      const tail = ['--skip-git-repo-check', '--json'];
      for (const harness of HARNESSES) {
        const args = async (pointId: string, options?: Parameters<typeof done>[1]) => {
          const { nativeSessionId, started } = await done(pointId, options);
          assert.deepEqual(started, everything(harness));
          assert.deepEqual([calls('list'), calls('check').length], [[], harness === 'claude' && !full ? 1 : 0]);
          const [call, ...more] = calls('run');
          assert.deepEqual(more, []);
          return { session: nativeSessionId!, args: call.args };
        };
        const root = create(harness);
        const fresh = await args(root);
        assert.deepEqual(fresh.args, harness === 'claude' ? claude
          : ['exec', ...approval, ...(full ? [] : ['--sandbox', 'workspace-write']), ...tail, '-C', work, '-']);
        assert.deepEqual((await args(root, { mode: 'resume' })).args, harness === 'claude' ? [...claude, '--resume', fresh.session]
          : ['exec', 'resume', ...approval, ...tail, fresh.session, '-']);
        assert.deepEqual((await args(create(harness, root), { inheritStrategy: 'fork' })).args,
          harness === 'claude' ? [...claude, '--resume', fresh.session, '--fork-session']
            : ['exec', 'fork', ...approval, ...tail, fresh.session, '-']);
      }
    }
    await runner().planGraph({ goalId, instruction: 'x', harness: 'codex' });
    assert.deepEqual(calls('plan').at(-1)!.args, ['exec', ...limits('read-only'), '--sandbox', 'read-only', '--ephemeral',
      '--skip-git-repo-check', '--json', '-C', work, '-']);
  }
});

for (const harness of HARNESSES) for (const permissionMode of MODES) {
  test(`MCP launch: none starts nothing in ${harness} with ${permissionMode}, fresh, resumed or forked`, async t => {
    const { set, http, create, done, calls, addProjectServer } = await fixture(t);
    addProjectServer();
    await http('/api/settings', { permissionMode });
    await set({ [harness]: 'none' });
    const root = create(harness);
    for (const start of [
      () => done(root), () => done(root, { mode: 'resume' }), () => done(create(harness, root), { inheritStrategy: 'fork' }),
    ]) {
      const { started, sessionStrategy } = await start();
      assert.deepEqual(started, [], sessionStrategy!);
      if (harness === 'claude') assertClaudeLimits(calls('run')[0].args, permissionMode);
    }
  });

  test(`MCP launch: only the chosen service starts in ${harness} with ${permissionMode}, whatever its type or name`, async t => {
    const { choose, http, create, done, calls } = await fixture(t);
    await http('/api/settings', { permissionMode });
    for (const [, name] of services[harness]) {
      await choose(harness, name);
      assert.deepEqual((await done(create(harness))).started, [name]);
      if (harness === 'claude') assertClaudeLimits(calls('run')[0].args, permissionMode);
    }
    // One of every type at once: a local server, a plugin's and an account connector.
    const mixed = harness === 'claude' ? ['example-mail', 'plugin:example:example-docs', 'claude.ai example-docs']
      : ['example-mail', 'example-plugin', 'app:app_docs'];
    await choose(harness, ...mixed);
    assert.deepEqual((await done(create(harness))).started, mixed.sort());
  });
}

/** One --settings, so that neither the sandbox nor the choice replaces the other. */
function assertClaudeLimits(args: string[], permissionMode: string) {
  assert.ok(args.filter(arg => arg === '--settings').length <= 1, args.join(' '));
  if (permissionMode === 'full-access') return;
  const { sandbox, permissions } = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.deepEqual([sandbox.enabled, sandbox.failIfUnavailable, sandbox.allowUnsandboxedCommands, permissions.blockWritesOutsideWorkingDirectories],
    [true, true, false, true]);
}

test('MCP launch: a custom choice with nothing in it starts nothing', async t => {
  const { set, create, done, addProjectServer } = await fixture(t);
  addProjectServer();
  await set({ claude: [], codex: [] });
  for (const harness of HARNESSES) assert.deepEqual((await done(create(harness))).started, [], harness);
});

test('MCP launch: services connected after the choice do not start', async t => {
  const { choose, connect, create, done } = await fixture(t);
  await choose('claude', 'example-docs');
  await choose('codex', 'example-docs');
  connect(({ claude, codex }) => {
    claude.servers.push(
      { name: 'example-new', source: 'user', command: local('new') }, { name: 'claude.ai Example New', source: 'claudeai', url: remote('new') },
      { name: 'plugin:example:example-new', source: 'plugin', command: local('plugin-new') });
    codex.servers.push({ name: 'example-new' }, { name: 'example-new-plugin', plugin: 'new@sample' });
    codex.apps.push({ id: 'app_new', name: 'Example New', isAccessible: true });
  });
  for (const harness of HARNESSES) assert.deepEqual((await done(create(harness))).started, ['example-docs'], harness);
});

test('MCP launch: two connectors at one address never both reach the worker', async t => {
  const { choose, create, run } = await fixture(t, ({ claude }) => {
    // The same service, connected with two accounts.
    claude.servers.find(s => s.name === 'claude.ai example-docs')!.url = remote('mail');
  });
  await choose('claude', 'claude.ai Example Mail');
  const { status, started } = await run(create('claude'));
  // Starting only the chosen one is best. Refusing to run is the other correct answer.
  if (status === 'failed') assert.deepEqual(started.filter(name => name !== 'claude.ai Example Mail'), []);
  else assert.deepEqual(started, ['claude.ai Example Mail']);
});

/** Services of every type that appear after the last refresh. */
const connectNew = ({ claude, codex }: State) => {
  claude.servers.push(
    { name: 'example-new', source: 'user', command: local('new') }, { name: 'example-new-web', source: 'user', url: remote('new-web') },
    { name: 'plugin:example:example-new', source: 'plugin', command: local('plugin-new') },
    { name: 'claude.ai Example New', source: 'claudeai', url: remote('new') });
  codex.servers.push({ name: 'example-new' }, { name: 'example-new-plugin', plugin: 'new@sample' });
  codex.apps.push({ id: 'app_new', name: 'Example New', isAccessible: true });
};

for (const harness of HARNESSES) for (const permissionMode of MODES) {
  test(`MCP launch: nothing starts an unchosen or a new service in ${harness} with ${permissionMode}, not even a list command`, async t => {
    const { choose, connect, http, create, done, calls, restart } = await fixture(t);
    await http('/api/settings', { permissionMode });
    const chosen = harness === 'claude' ? ['example-web', 'plugin:example:example-docs', 'claude.ai example-docs']
      : ['example-docs', 'example-plugin', 'app:app_docs'];
    await choose(harness, ...chosen);
    connect(connectNew);
    // The rules have to survive a restart: nobody refreshes before the next launch.
    await restart();
    const root = create(harness);
    for (const start of [
      () => done(root), () => done(root, { mode: 'resume' }), () => done(create(harness, root), { inheritStrategy: 'fork' }),
    ]) {
      assert.deepEqual((await start()).started, [...chosen].sort());
      // Codex lists its servers without starting them. Claude Code connects to each one.
      if (harness === 'claude') assert.deepEqual(calls('list'), [], 'claude mcp list ran before the worker');
    }
  });
}

test('MCP launch: a failed refresh keeps the rules of the last good one', async t => {
  const { choose, connect, catalog, create, done, calls } = await fixture(t);
  await choose('claude', 'claude.ai example-docs');
  connect(state => { connectNew(state); state.claude.listError = 'broken list'; });
  assert.ok((await catalog('claude', true)).error);
  assert.deepEqual((await done(create('claude'))).started, ['claude.ai example-docs']);
  assert.deepEqual(calls('list'), []);
});

test('MCP launch: two addresses that differ only in the part that is not stored never both reach the worker', async t => {
  const { choose, create, run, calls } = await fixture(t, ({ claude }) => {
    claude.servers.find(s => s.name === 'claude.ai example-docs')!.url = remote('mail') + '&account=2';
  });
  await choose('claude', 'claude.ai Example Mail');
  const { status, started } = await run(create('claude'));
  // As above, refusing to run is also correct.
  assert.deepEqual(started, status === 'failed' ? [] : ['claude.ai Example Mail']);
  assert.deepEqual(calls('list'), []);
});

test('MCP launch: Claude Code does not start when a chosen service has no rule, and says to refresh', async t => {
  const { set, choose, http, create, run, calls } = await fixture(t);
  const [known] = await choose('claude', 'claude.ai example-docs');
  for (const permissionMode of MODES) {
    await http('/api/settings', { permissionMode });
    // Leaving out the unknown one silently would start a worker without a service that the user chose.
    for (const ids of [['some-id'], [known, 'some-id']]) {
      await set({ claude: ids });
      const refused = await run(create('claude'));
      assert.deepEqual([refused.status, refused.started, calls('run', 'list')], ['failed', [], []], ids.join());
      assert.match(refused.error!, /MCP/);
      assert.match(refused.error!, /refresh/i);
    }
  }
});

// ---- 5. Checks before the launch

for (const harness of HARNESSES) {
  const [minimum, below, above] = harness === 'claude'
    ? ['2.1.358', ['2.1.357', '2.1.99', '1.999.999'], ['2.1.359', '2.1.1000', '2.10.0', '3.0.0']]
    : ['0.180.0', ['0.179.9', '0.99.0'], ['0.180.1', '0.1000.0', '1.0.0']];
  const printed = (version: string) => harness === 'claude' ? version + ' (Claude Code)' : 'codex-cli ' + version;

  test(`MCP check: ${harness} launches with a choice from version ${minimum} on, and not before`, async t => {
    const { connect, choose, http, create, run, done, calls } = await fixture(t);
    await choose(harness, 'example-docs');
    const use = (version: string) => connect(state => { state[harness].version = printed(version); });
    for (const permissionMode of MODES) {
      await http('/api/settings', { permissionMode });
      for (const version of below) {
        use(version);
        const refused = await run(create(harness));
        assert.deepEqual([refused.status, refused.started, calls('run')], ['failed', [], []], version);
        assert.match(refused.error!, /MCP/, version);
        assert.ok(refused.error!.includes(minimum), 'names the version to update to');
      }
      for (const version of [minimum, ...above]) {
        use(version);
        assert.deepEqual((await done(create(harness))).started, ['example-docs'], version);
      }
    }
  });

  test(`MCP check: a later ${harness} that ignores the choice is still caught`, async t => {
    const { dir, connect, choose, set, http, create, run, calls } = await fixture(t);
    for (const permissionMode of MODES) for (const custom of [false, true]) {
      connect(state => { state[harness].ignoreFlags = false; });
      await (custom ? choose(harness, 'example-docs') : set({ [harness]: 'none' }));
      connect(state => { Object.assign(state[harness], { version: printed(above.at(-1)!), ignoreFlags: true }); });
      await http('/api/settings', { permissionMode });
      const caught = await run(create(harness));
      assert.equal(caught.status, 'failed');
      assert.match(caught.error!, /MCP/);
      assert.doesNotMatch(caught.error!, /version/i, 'caught by what it does, not by its version');
      // Codex is caught by its list before it starts, Claude Code by its first message.
      assert.equal(calls('run').length, harness === 'claude' ? 1 : 0);
      assert.equal(existsSync(join(dir, 'worked')), false);
    }
  });
}

for (const harness of HARNESSES) for (const permissionMode of MODES) {
  test(`MCP check: ${harness} with ${permissionMode} refuses a CLI version that is not known to support the choice`, async t => {
    for (const version of [harness === 'claude' ? '2.1.222 (Claude Code)' : 'codex-cli 0.100.0', 'unknown']) await t.test(version, async t => {
      const { set, http, create, run, done, calls } = await fixture(t, state => Object.assign(state[harness], { version, ignoreFlags: true }));
      await http('/api/settings', { permissionMode });
      await set({ [harness]: 'none' });
      const refused = await run(create(harness));
      assert.deepEqual([refused.status, refused.started, calls('run')], ['failed', [], []]);
      assert.match(refused.error!, /MCP/);
      assert.match(refused.error!, /version|update/i);
      if (harness === 'claude' && permissionMode === 'workspace-write') return; // The sandbox needs a newer version by itself.
      await set({ [harness]: 'all' });
      await done(create(harness));
    });
  });
}

test('MCP check: Codex does not start when its own list disagrees with the choice, or cannot be read', async t => {
  const { set, connect, create, run, calls, http } = await fixture(t);
  await set({ codex: 'none' });
  for (const [label, edit] of [
    ['ignored', { ignoreFlags: true }], ['unreadable', { ignoreFlags: false, listError: 'broken list ' + remote('docs') }],
  ] as const) {
    connect(state => { Object.assign(state.codex, edit); });
    for (const permissionMode of MODES) {
      await http('/api/settings', { permissionMode });
      const refused = await run(create('codex'));
      assert.deepEqual([refused.status, refused.started, calls('run')], ['failed', [], []], label);
      assert.match(refused.error!, /MCP/, label);
      // Other Points can read this error.
      assert.doesNotMatch(refused.error!, new RegExp(['example-', 'Example ', SECRET].join('|')), label);
    }
  }
});

test('MCP check: Claude Code is stopped as soon as it reports a service nobody chose', async t => {
  const { dir, set, choose, create, run, http } = await fixture(t, state => { state.claude.ignoreFlags = true; });
  for (const permissionMode of MODES) for (const custom of [false, true]) {
    await http('/api/settings', { permissionMode });
    await (custom ? choose('claude', 'example-docs') : set({ claude: 'none' }));
    const stopped = await run(create('claude'));
    assert.deepEqual([stopped.status, existsSync(join(dir, 'worked'))], ['failed', false], permissionMode);
    assert.match(stopped.error!, /MCP/);
    assert.doesNotMatch(stopped.error!, new RegExp(['example-mail', 'Example Mail', 'plugin:', SECRET].join('|')));
  }
});

test('MCP check: stopping a run during the check starts no worker', async t => {
  const { dir, set, create, runner, store, finished, calls } = await fixture(t);
  await set({ codex: 'none' });
  writeFileSync(join(dir, 'hold-list'), '');
  const pointId = create('codex');
  const { run } = await runner().startPointRun({ pointId });
  await until(() => existsSync(join(dir, 'listing')) || calls('run').length > 0, 'the check');
  await runner().stopPointRun(pointId);
  rmSync(join(dir, 'hold-list'), { force: true });
  assert.equal((await finished(pointId, run.id)).status, 'stopped');
  assert.deepEqual([calls('run'), store().getPoint(pointId)!.status], [[], 'pending']);
});

// ---- 6. A session keeps its choice

for (const harness of HARNESSES) {
  test(`MCP session: ${harness} resumes, continues and forks with the choice of the source session`, async t => {
    const { choose, set, create, done, restart } = await fixture(t);
    const ids = await choose(harness, 'example-docs');
    const root = create(harness);
    const first = await done(root);
    assert.deepEqual([first.mcpSelection, first.started], [ids, ['example-docs']]);
    for (const later of ['none', 'all'] as const) {
      await set({ [harness]: later });
      const resumed = await done(root, { mode: 'resume' });
      assert.deepEqual([resumed.mcpSelection, resumed.started], [ids, ['example-docs']], later);
    }
    // Two steps from the choice: the record of the middle run has to carry it on.
    const next = create(harness, root);
    const appended = await done(next, { inheritStrategy: 'append' });
    assert.deepEqual([appended.sessionStrategy, appended.mcpSelection, appended.started], ['append_upstream', ids, ['example-docs']]);
    const forked = await done(create(harness, next), { inheritStrategy: 'fork' });
    assert.deepEqual([forked.sessionStrategy, forked.mcpSelection, forked.started], ['fork_upstream', ids, ['example-docs']]);
    await restart();
    const again = await done(next, { mode: 'resume' });
    assert.deepEqual([again.mcpSelection, again.started], [ids, ['example-docs']]);
    await set({ [harness]: 'none' });
    const fresh = await done(next, { mode: 'fresh' });
    assert.deepEqual([fresh.mcpSelection, fresh.started], ['none', []], 'a new session takes the setting of now');
  });

  test(`MCP session: an automatic resume of ${harness} keeps the choice`, async t => {
    const { choose, set, create, store, runner, goalId, started, next, forget } = await fixture(t);
    const ids = await choose(harness, 'example-docs');
    const pointId = create(harness);
    store().updateGoal(goalId, { autoAdvance: true });
    next(RATE_LIMIT);
    forget();
    await runner().startPointRun({ pointId });
    await set({ [harness]: 'all' });
    await until(() => store().getPoint(pointId)!.status === 'done', 'the automatic resume');
    const runs = store().listRunsForPoint(pointId) as (Run & { mcpSelection?: Selection })[];
    assert.deepEqual(runs.map(run => [run.mode, run.mcpSelection]), [['resume', ids], ['fresh', ids]]);
    assert.deepEqual(started(), ['example-docs']);
  });

  test(`MCP session: a ${harness} session from before the setting keeps everything`, async t => {
    const { set, create, store, done, goalId, data } = await fixture(t);
    const pointId = create(harness);
    const legacy = store().createRun({
      goalId, pointId, mode: 'fresh', sessionStrategy: 'fresh', harness, model: 'default', compiledPrompt: '', eventsPath: join(data, 'legacy.jsonl'),
    });
    store().updateRun(legacy.id, { nativeSessionId: 'legacy', status: 'done', endedAt: new Date().toISOString() });
    store().updatePointRuntime(pointId, { status: 'done', nativeSessionId: 'legacy', lastRunId: legacy.id });
    await set({ [harness]: 'none' });
    assert.deepEqual((await done(pointId, { mode: 'resume' })).started, everything(harness));
    assert.deepEqual((await done(pointId, { mode: 'fresh' })).started, []);
  });
}

test('MCP session: a Codex fork at an anchor starts only the chosen services, in the app-server too', async t => {
  const { choose, set, create, done, started } = await fixture(t);
  const ids = await choose('codex', 'example-docs', 'example-plugin', 'app:app_docs');
  const chosen = ['app:app_docs', 'example-docs', 'example-plugin'];
  const root = create('codex');
  assert.ok((await done(root)).nativeAnchorId);
  await done(create('codex', root));
  await set({ codex: 'all' });
  const branch = await done(create('codex', root));
  assert.deepEqual([branch.sessionStrategy, branch.mcpSelection], ['fork_upstream', ids]);
  assert.deepEqual([started('fork'), started('run')], [chosen, chosen]);
});

test('MCP session: the preview says what the run will use and whether the setting has changed since', async t => {
  const { choose, set, create, done, http } = await fixture(t);
  for (const harness of HARNESSES) {
    const ids = await choose(harness, 'example-docs');
    const root = create(harness), child = create(harness, root);
    await done(root);
    const preview = async (pointId: string, query = '') => {
      const { mcpSelection, mcpSelectionChanged } = (await http(`/api/points/${pointId}/context${query}`)).json;
      return [mcpSelection, mcpSelectionChanged];
    };
    assert.deepEqual(await preview(root, '?mode=resume'), [ids, false]);
    await set({ [harness]: 'none' });
    assert.deepEqual(await preview(root, '?mode=resume'), [ids, true]);
    assert.deepEqual(await preview(child), [ids, true]);
    assert.deepEqual(await preview(child, '?mode=fresh'), ['none', false]);
  }
});

// ---- 7. The project's own servers

for (const harness of HARNESSES) {
  test(`MCP project: ${harness} starts the project's own server with a custom choice, and not with none`, async t => {
    const { choose, set, create, done, addProjectServer } = await fixture(t);
    addProjectServer();
    // Each kind of choice makes Claude Code match by name, by command or by address.
    for (const name of harness === 'claude' ? ['example-docs', 'plugin:example:example-docs', 'claude.ai example-docs'] : ['example-docs', 'app:app_docs']) {
      await choose(harness, name);
      assert.deepEqual((await done(create(harness))).started, [name, PROJECT].sort());
    }
    await set({ [harness]: 'none' });
    assert.deepEqual((await done(create(harness))).started, []);
  });
}

// ---- 8. Planning

test('MCP planning: Codex follows the setting, and Claude Code plans as before', async t => {
  const { choose, set, runner, goalId, started, calls, forget, connect } = await fixture(t);
  const plan = async (harness: Harness) => {
    forget();
    await runner().planGraph({ goalId, instruction: 'x', harness });
    return { started: started(), args: calls('plan')[0].args };
  };
  const before = await plan('claude');
  assert.deepEqual(before.started, []);
  await choose('codex', 'example-docs', 'app:app_docs');
  await choose('claude', 'example-docs');
  assert.deepEqual((await plan('codex')).started, ['app:app_docs', 'example-docs']);
  assert.deepEqual(await plan('claude'), before);
  await set({ codex: 'none', claude: 'none' });
  assert.deepEqual((await plan('codex')).started, []);
  assert.deepEqual(await plan('claude'), before);
  connect(state => { state.codex.ignoreFlags = true; });
  await assert.rejects(plan('codex'), /MCP/);
  assert.deepEqual([started(), calls('plan')], [[], []]);
});

// ---- 9. Records

test('MCP records: a run names its choice and what it carries, never what was left out or an address', async t => {
  const { choose, create, run, http, store, published, logged, goalId, next } = await fixture(t);
  for (const harness of HARNESSES) for (const outcome of ['ok', 'silent']) {
    const ids = await choose(harness, 'example-docs');
    published.length = logged.length = 0;
    next(outcome);
    const pointId = create(harness);
    const { id, eventsPath, mcpSelection, status } = await run(pointId);
    // Claude Code names every blocked server on stderr, and a run without a reply reports its stderr.
    assert.equal(status, outcome === 'ok' ? 'done' : 'failed');
    assert.deepEqual(mcpSelection, ids);
    const events = readFileSync(eventsPath, 'utf8');
    assert.match(events, /example-docs/, 'the events say what the run carries');
    const seen = {
      events, published: published.join('\n'), logged: logged.join('\n'), run: JSON.stringify(store().getRun(id)),
      graph: (await http(`/api/goals/${goalId}/graph`)).text, session: (await http(`/api/points/${pointId}/session?level=slice`)).text,
    };
    for (const [where, text] of Object.entries(seen)) {
      assert.doesNotMatch(text, new RegExp(['example-mail', 'Example Mail', 'example-web', 'example-plugin', 'example-other', 'example-off',
        'plugin:example', 'app_mail', SECRET].join('|')), `${harness} ${outcome}: ${where}`);
    }
  }
});

test('MCP records: the matching rules stay in the local database, without credentials', async t => {
  const { data, home, apiUrl, choose, connect, catalog, create, run, http, store, published, logged, goalId, next } = await fixture(t, ({ claude }) => {
    claude.servers.find(s => s.name === 'example-web')!.url = `https://SECRET-USER:SECRET-PASSWORD@web.example.com/mcp?key=${SECRET}#SECRET-FRAGMENT`;
  });
  // A plugin's server needs a command rule, and a connector an address rule.
  const ids = await choose('claude', 'plugin:example:example-docs', 'claude.ai example-docs');
  const pointId = create('claude');
  const seen: Record<string, string> = {};
  for (const outcome of ['ok', 'silent']) {
    next(outcome);
    const { id, status, mcpSelection } = await run(pointId, { mode: 'fresh' });
    assert.deepEqual([status, mcpSelection], [outcome === 'ok' ? 'done' : 'failed', ids]);
    seen['run ' + outcome] = JSON.stringify(store().getRun(id));
  }
  connect(state => { state.claude.listError = `cannot reach ${remote('docs')} or ${local('docs').join(' ')}`; });
  seen['failed refresh'] = JSON.stringify(await catalog('claude', true));

  const db = (store() as unknown as { db: { prepare(sql: string): { all(): Record<string, unknown>[] } } }).db;
  const stored = JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .map(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all()));
  for (const host of ['docs', 'mail', 'web']) assert.ok(stored.includes(host + '.example.com'), `a rule for ${host} is stored`);
  assert.doesNotMatch(stored, /SECRET-/);

  const goal = '/api/goals/' + goalId, point = '/api/points/' + pointId;
  for (const path of [
    '/api/mcp-servers?harness=claude', '/api/settings', '/api/health', '/api/goals', goal + '/graph', goal + '/status', goal + '/usage',
    point + '/context', point + '/context?mode=resume', ...['card', 'index', 'slice'].map(level => `${point}/session?level=${level}`),
  ]) {
    const { status, text } = await http(path);
    assert.equal(status, 200, path);
    seen[path] = text;
  }
  for (const args of [['settings'], ['settings', '--json']]) {
    seen['trifold ' + args.join(' ')] = await new Promise((resolve, reject) => execFile(process.execPath, [cliPath, ...args], {
      env: { PATH: process.env.PATH, HOME: home, TRIFOLD_API_URL: apiUrl }, timeout: 30_000,
    }, (error, stdout, stderr) => error ? reject(error) : resolve(stdout + stderr)));
  }
  Object.assign(seen, { events: published.join('\n'), logs: logged.join('\n') });
  for (const entry of readdirSync(data, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('trifold.sqlite')) assert.ok(!readFileSync(file).includes('SECRET-'), entry.name);
    else seen[entry.name] = readFileSync(file, 'utf8');
  }
  for (const [where, text] of Object.entries(seen)) assert.doesNotMatch(text, /SECRET-|PRIVATE-ARGUMENT|\.example\.com/, where);
});

test('MCP rework: removed Claude account does not block an older session after a settings change', async t => {
  const { choose, create, done, connect, catalog, restart } = await fixture(t);
  const gone = 'claude.ai Example Mail';
  const ids = await choose('claude', gone, 'example-docs');
  const root = create('claude');
  await done(root);
  await choose('claude', 'example-mail');
  connect(({ claude }) => { claude.servers = claude.servers.filter(s => s.name !== gone); });
  await catalog('claude', true);
  await restart();
  const resumed = await done(root, { mode: 'resume' });
  assert.deepEqual([resumed.mcpSelection, resumed.started], [ids, ['example-docs']]);
  assert.deepEqual((await done(create('claude', root), { inheritStrategy: 'append' })).started, ['example-docs']);
});

test('MCP rework: a new same-address account stops the run and suggests refresh', async t => {
  const { choose, connect, create, run, catalog, done } = await fixture(t);
  await choose('claude', 'claude.ai Example Mail');
  connect(({ claude }) => claude.servers.push({ name: 'claude.ai example-other', source: 'claudeai', url: remote('mail') }));
  const result = await run(create('claude'));
  assert.equal(result.status, 'failed');
  assert.match(result.error!, /refresh/i);
  assert.doesNotMatch(result.error!, /example-other|https:/);
  await catalog('claude', true);
  assert.deepEqual((await done(create('claude'))).started, ['claude.ai Example Mail']);
});

test('MCP rework: incompatible local command and plugin explain how to change the selection', async t => {
  const { choose, create, run, done } = await fixture(t, ({ claude }) => {
    claude.servers[0].command = ['node', '--api-key', SECRET];
  });
  await choose('claude', 'example-docs', 'plugin:example:example-docs');
  const result = await run(create('claude'));
  assert.deepEqual([result.status, result.started], ['failed', []]);
  assert.match(result.error!, /command.*(separately|deselect|remove)/i);
  assert.doesNotMatch(result.error!, /refresh|SECRET/);
  await choose('claude', 'example-docs');
  assert.deepEqual((await done(create('claude'))).started, ['example-docs']);
});

for (const url of ['${EXAMPLE_BASE}/mcp', 'https://project.example.com/${EXAMPLE_PATH}']) {
  test('MCP rework: project URL expands ' + url, async t => {
    const { work, choose, create, done } = await fixture(t);
    setEnv(t, { EXAMPLE_BASE: 'https://project.example.com', EXAMPLE_PATH: 'mcp' });
    writeFileSync(join(work, '.mcp.json'), JSON.stringify({ mcpServers: { [PROJECT]: { type: 'http', url } } }));
    await choose('claude', 'claude.ai example-docs');
    assert.deepEqual((await done(create('claude'))).started, ['claude.ai example-docs', PROJECT]);
  });
}

test('MCP rework: missing project URL variable fails before launching', async t => {
  const { work, choose, create, run } = await fixture(t);
  const url = 'https://project.example.com/${EXAMPLE_MISSING_MCP_PATH}';
  writeFileSync(join(work, '.mcp.json'), JSON.stringify({ mcpServers: { [PROJECT]: { url } } }));
  await choose('claude', 'claude.ai example-docs');
  const result = await run(create('claude'));
  assert.deepEqual([result.status, result.started], ['failed', []]);
  assert.match(result.error!, /environment variable/i);
});

test('MCP rework: a plugin argument containing spaces cannot silently drop the plugin', async t => {
  const { choose, create, run } = await fixture(t, ({ claude }) => {
    claude.servers[3].command = ['node', 'My Tools/docs.js'];
  });
  const plugin = 'plugin:example:example-docs';
  await choose('claude', plugin);
  const result = await run(create('claude'));
  if (result.status === 'done') assert.deepEqual(result.started, [plugin]);
  else {
    assert.equal(result.status, 'failed');
    assert.match(result.error!, /MCP.*command.*spaces/i);
    assert.doesNotMatch(result.error!, /My Tools/);
  }
});

function mcpRecord(run: Run) {
  const events = readFileSync(run.eventsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return JSON.parse(events.find(e => e.title === 'MCP & connectors').text);
}

test('MCP rework: a missing command plugin is recorded separately from a disabled one', async t => {
  const { choose, connect, create, done, run } = await fixture(t);
  const plugin = 'plugin:example:example-docs';
  const selection = await choose('claude', plugin, 'example-docs');
  connect(({ claude }) => { claude.servers[3].status = 'disabled'; });
  const disabled = await done(create('claude'));
  assert.deepEqual(disabled.started, ['example-docs']);
  assert.deepEqual(mcpRecord(disabled), { selection, enabled: ['example-docs'], notEnabledAtInit: [plugin] });

  connect(({ claude }) => {
    delete claude.servers[3].status;
    claude.servers[3].command = ['node', 'My Tools/docs.js'];
  });
  await choose('claude', plugin, 'example-docs');
  const missing = await run(create('claude'));
  assert.deepEqual(missing.started, ['example-docs']);
  assert.deepEqual(mcpRecord(missing), { selection, enabled: ['example-docs'], notEnabledAtInit: [plugin] });
  assert.equal(missing.status, 'failed');
  assert.match(readFileSync(missing.eventsPath, 'utf8'), /"Done"/, 'the worker could finish its reply');
});

for (const [part, command] of [['argument', ['node', 'My Tools/docs.js']], ['command', ['My Tools/docs']]] as const) {
  test(`MCP rework: a local service with a space in its ${part} cannot silently disappear next to a command plugin`, async t => {
    const { choose, create, done, run } = await fixture(t, ({ claude }) => { claude.servers[0].command = [...command]; });
    const plugin = 'plugin:example:example-docs';
    await choose('claude', 'example-docs');
    assert.deepEqual((await done(create('claude'))).started, ['example-docs'], 'alone, it matches by name');

    // The plugin makes Claude Code match every local service by its command, and the inventory lost where each part ends.
    const selection = await choose('claude', 'example-docs', plugin);
    const result = await run(create('claude'));
    assert.deepEqual(result.started, [plugin]);
    assert.deepEqual(mcpRecord(result), { selection, enabled: [plugin], notEnabledAtInit: ['example-docs'] });
    assert.equal(result.status, 'failed', 'a selected service is missing');
    assert.match(result.error!, /command.*spaces/i);
    assert.doesNotMatch(result.error!, /My Tools/);
    assert.match(readFileSync(result.eventsPath, 'utf8'), /"Done"/, 'the worker could finish its reply');
  });
}

test('MCP rework: a selected service that fails authentication is not reported as enabled', async t => {
  const { choose, connect, create, done } = await fixture(t);
  const selection = await choose('claude', 'example-docs');
  connect(({ claude }) => { claude.servers[0].needsAuth = true; });
  const result = await done(create('claude'));
  assert.deepEqual(result.started, []);
  assert.deepEqual(mcpRecord(result), { selection, enabled: [], notEnabledAtInit: ['example-docs'] });
});

for (const status of ['pending', 'failed', 'disabled'] as const) {
  test('MCP rework: Claude continues with a selected service marked ' + status, async t => {
    const { choose, connect, create, done } = await fixture(t);
    const selection = await choose('claude', 'example-docs', 'example-mail');
    connect(({ claude }) => { claude.servers[1].status = status; });
    const result = await done(create('claude'));
    assert.deepEqual(result.started, ['example-docs']);
    assert.deepEqual(mcpRecord(result), { selection, enabled: ['example-docs'], notEnabledAtInit: ['example-mail'] });
  });
}

test('MCP rework: Claude resumes with expired authentication after switching to all', async t => {
  const { choose, connect, create, done, set } = await fixture(t);
  const selection = await choose('claude', 'example-docs', 'example-mail');
  const root = create('claude');
  await done(root);
  await set({ claude: 'all' });
  connect(({ claude }) => { claude.servers[1].needsAuth = true; });
  const result = await done(root, { mode: 'resume' });
  assert.equal(result.sessionStrategy, 'resume_self');
  assert.deepEqual(result.started, ['example-docs']);
  assert.deepEqual(mcpRecord(result), { selection, enabled: ['example-docs'], notEnabledAtInit: ['example-mail'] });
});

test('MCP rework: Claude can omit a rejected project server', async t => {
  const { home, addProjectServer, choose, create, done } = await fixture(t);
  addProjectServer();
  writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ disabledMcpjsonServers: [PROJECT] }));
  const selection = await choose('claude', 'example-docs');
  const result = await done(create('claude'));
  assert.deepEqual(result.started, ['example-docs']);
  assert.deepEqual(mcpRecord(result), { selection, enabled: ['example-docs'] });
});

test('MCP rework: Claude resolves a project URL from its own settings when matching by name', async t => {
  const { home, work, choose, create, done } = await fixture(t);
  writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ env: { EXAMPLE_CLAUDE_BASE: remote('project') } }));
  writeFileSync(join(work, '.mcp.json'), JSON.stringify({ mcpServers: { [PROJECT]: { url: '${EXAMPLE_CLAUDE_BASE}' } } }));
  const selection = await choose('claude', 'example-docs');
  const result = await done(create('claude'));
  assert.deepEqual(result.started, ['example-docs', PROJECT]);
  assert.deepEqual(mcpRecord(result), { selection, enabled: [PROJECT, 'example-docs'] });
});

test('MCP rework: Codex records the enabled application display name', async t => {
  const { choose, create, done } = await fixture(t);
  await choose('codex', 'example-docs', 'app:app_mail');
  const result = await done(create('codex'));
  assert.deepEqual(result.started, ['app:app_mail', 'example-docs']);
  const events = readFileSync(result.eventsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const record = events.find(e => e.title === 'MCP & connectors');
  assert.deepEqual(JSON.parse(record.text).enabled.sort(), ['Example Mail', 'example-docs']);
});

test('MCP rework: Codex prerelease refusal calls for a stable release', async t => {
  const { set, create, run } = await fixture(t, ({ codex }) => { codex.version = 'codex-cli 0.181.0-alpha.2'; });
  await set({ codex: 'none' });
  const result = await run(create('codex'));
  assert.equal(result.status, 'failed');
  assert.match(result.error!, /stable/i);
});

test('MCP rework: missing Claude init inventory cannot confirm a restricted launch', async t => {
  const { choose, create, run } = await fixture(t, ({ claude }) => Object.assign(claude, { omitMcp: true }));
  await choose('claude', 'example-docs');
  const result = await run(create('claude'));
  assert.equal(result.status, 'failed');
  assert.match(result.error!, /MCP.*initialization/i);
});

// ---- 10. Who can choose, and what the settings panel is told

/** The other CLIs are absent until a test asks for them. */
function install(t: TestContext, dir: string, ...harnesses: AnyHarness[]) {
  setEnv(t, Object.fromEntries(harnesses.map(harness => [`TRIFOLD_${harness.toUpperCase()}_BIN`, join(dir, harness)])));
}
async function dshFixture(t: TestContext, change?: (state: State) => void) {
  const f = await fixture(t, change);
  install(t, f.dir, 'dsh');
  return f;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const findRow = (state: State, id: string) => state.dsh.rows.find(row => row.id === id)!;

test('MCP harnesses: Claude Code, Codex and DSH can choose. AGY and Cursor cannot', async t => {
  const { MCP_HARNESSES, isMcpHarness } = shared as unknown as { MCP_HARNESSES?: readonly string[]; isMcpHarness?: (value: unknown) => boolean };
  assert.deepEqual([...MCP_HARNESSES ?? []].sort(), ['claude', 'codex', 'dsh']);
  assert.deepEqual([...shared.HARNESSES, 'x', null].filter(isMcpHarness!).sort(), ['claude', 'codex', 'dsh']);
  const { http } = await fixture(t);
  for (const harness of ['agy', 'cursor']) assert.equal((await http('/api/mcp-servers?harness=' + harness)).status, 400, harness);
  // With isMcpHarness, this is all the panel needs to say that limited AGY workers cannot use MCP.
  for (const permissionMode of MODES) {
    await http('/api/settings', { permissionMode });
    assert.equal((await http('/api/settings')).json.settings.permissionMode, permissionMode);
  }
});

test('MCP setting: DSH keeps its own choice, also through the CLI', async t => {
  const { dir, apiUrl, home, http, set, catalog, restart } = await dshFixture(t);
  const stored = async () => (await http('/api/settings')).json.settings.mcpSelection;
  await set({ claude: 'none', dsh: 'none' });
  await set({ codex: ['some-id'] });
  await restart();
  assert.deepEqual(await stored(), { claude: 'none', dsh: 'none', codex: ['some-id'] });
  await set({ dsh: [] });
  assert.equal((await stored()).dsh, 'none', 'nothing chosen is none');
  for (const bad of ['some', null, {}, [1]]) assert.equal((await http('/api/settings', { mcpSelection: { dsh: bad } })).status, 400);

  const cli = (...args: string[]) => new Promise<{ code: number; stdout: string }>(resolve => execFile(process.execPath, [cliPath, ...args], {
    env: { PATH: process.env.PATH, HOME: home, TRIFOLD_API_URL: apiUrl }, cwd: dir, timeout: 30_000,
  }, (error, stdout) => resolve({ code: error ? Number(error.code) : 0, stdout })));
  const [one, two] = (await catalog('dsh', true)).servers;
  assert.equal((await cli('settings', '--mcp', 'dsh=' + one.id, '--mcp', 'dsh=' + two.id)).code, 0);
  assert.deepEqual((await stored()).dsh, [one.id, two.id]);
  const shown = (await cli('settings')).stdout.split('\n').find(line => /^\s*dsh:.*example-/.test(line));
  assert.ok(shown?.includes(one.name) && shown.includes(two.name), 'the CLI names what DSH carries');
  for (const harness of ['agy', 'cursor']) assert.equal((await cli('settings', '--mcp', harness + '=none')).code, 2, harness);
  assert.match((await cli('--help')).stdout, /--mcp <[^>]*\bdsh\b[^>]*>/);
});

test('MCP inventory: DSH lists the services of its profile, in groups too, and which are off', async t => {
  const { catalog, http, logged, published, calls, forget } = await dshFixture(t);
  assert.deepEqual(await catalog('dsh'), { servers: [], checkedAt: null });
  forget();
  const { servers, checkedAt, error } = await catalog('dsh', true);
  assert.equal(error, undefined);
  assert.ok(Date.parse(checkedAt!) > 0);
  const expected = [['docs', true], ['mail', true], ['notes', true], ['off', false], ['resting', false], ['web', true]] as const;
  assert.deepEqual(servers.sort((a, b) => a.name.localeCompare(b.name)), expected.map(([name, connected]) =>
    ({ id: 'server:example-' + name, name: 'example-' + name, type: 'server', connected })));
  assert.deepEqual([calls('run'), calls('dump').length], [[], 1]);
  assert.deepEqual((await catalog('dsh')).servers.length, 6, 'kept for the next time the panel opens');
  const { text } = await http('/api/mcp-servers?harness=dsh');
  assert.ok(![text, ...logged, ...published].join('\n').includes(SECRET));
});

test('MCP inventory: DSH without services is not a failed read', async t => {
  const { catalog, connect } = await dshFixture(t, state => { state.dsh.rows = state.dsh.rows.filter(row => !row.group && row.name !== MCP_CLIENT); });
  const none = await catalog('dsh', true);
  assert.deepEqual([none.servers, none.error], [[], undefined]);
  assert.ok(none.checkedAt);
  for (const edit of [{ silentDump: 'plain' }, { silentDump: undefined, listError: 'broken ' + SECRET }] as const) {
    connect(state => { Object.assign(state.dsh, edit); });
    const failed = await catalog('dsh', true);
    assert.ok(failed.error, JSON.stringify(edit));
    assert.ok(!failed.error.includes(SECRET));
    assert.equal(failed.checkedAt, none.checkedAt, 'the last good read stays');
  }
});

test('MCP inventory: what is off in Codex, and what is not connected in Claude Code', async t => {
  const { catalog } = await fixture(t, state => {
    state.codex.apps[1].isEnabled = false;
    state.claude.servers.find(s => s.name === 'claude.ai Example Mail')!.needsAuth = true;
  });
  const off = async (harness: Harness) => (await catalog(harness, true)).servers.filter(s => !s.connected).map(s => s.name).sort();
  assert.deepEqual(await off('codex'), ['Example Mail', 'example-off']);
  assert.deepEqual((await off('claude')).map(name => name.replace('claude.ai ', '')), ['Example Mail']);
});

// ---- 11. The whole app store of Codex

/** About 10 MB, as a real account got it: 5000 apps, of which it can use two. */
const STORE = { apps: 5000, bytes: 1900 };

const codexNames = ['Example Mail', 'example-docs'];
const connectors = (list: Catalog) => list.servers.filter(s => s.type === 'connector').map(s => s.name).sort();

for (const [label, list] of [
  ['a list of 10 MB', STORE],
  ['a list of 10 MB that also comes as an update nobody asked for', { ...STORE, ignoresOptOut: true }],
  ['one line of more than 16 MB', { ...STORE, bytes: 3500 }],
  ['a list of 10 MB in three pages', { ...STORE, pages: 3, ignoresOptOut: true }],
] as const) test(`MCP app store: Codex reads ${label}`, async t => {
  const { catalog, connect, dir } = await fixture(t);
  connect(state => { state.codex.list = list; });
  const read = await catalog('codex', true);
  assert.equal(read.error, undefined);
  assert.deepEqual(connectors(read), codexNames);
  assert.equal(read.servers.length, 7, 'only what the account can use');
  await until(() => !alive(Number(readFileSync(join(dir, 'app-server.pid'), 'utf8'))), 'the CLI to end');
});

// JSON allows both inside a string, and node:readline ends a line at them.
for (const [label, separator] of [['U+2028', '\u2028'], ['U+2029', '\u2029']]) test(`MCP app store: Codex reads a description that contains ${label}`, async t => {
  const { catalog, connect } = await fixture(t);
  connect(state => { for (const app of state.codex.apps) app.description = `One${separator}two`; });
  const read = await catalog('codex', true);
  assert.deepEqual([read.error, connectors(read)], [undefined, codexNames]);
});

test('MCP app store: a slow answer has 180 seconds, the server list 45', async t => {
  const { catalog, connect, dir } = await fixture(t);
  await catalog('codex', true);
  connect(state => { state.codex.list = STORE; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const begin = async (gate: string, reached: string) => {
    rmSync(join(dir, reached), { force: true });
    writeFileSync(join(dir, gate), '');
    let settled = false;
    const reading = catalog('codex', true).finally(() => { settled = true; });
    await until(() => existsSync(join(dir, reached)) || settled, reached);
    return { reading, settled: () => settled };
  };
  const slow = await begin('hold-apps', 'half-sent');
  t.mock.timers.tick(170_000);
  await new Promise(resolve => realTimeout(resolve, 200));
  assert.equal(slow.settled(), false, 'still waiting after 170 seconds');
  rmSync(join(dir, 'hold-apps'));
  const read = await slow.reading;
  assert.deepEqual([read.error, connectors(read)], [undefined, codexNames]);

  const stuck = await begin('hold-apps', 'half-sent');
  t.mock.timers.tick(181_000);
  const late = await stuck.reading;
  assert.match(late.error!, /time(d )?-?out/i);
  assert.deepEqual([late.servers, late.checkedAt], [read.servers, read.checkedAt]);
  await until(() => !alive(Number(readFileSync(join(dir, 'app-server.pid'), 'utf8'))), 'the CLI to be stopped');
  rmSync(join(dir, 'hold-apps'));

  const servers = await begin('hold-list', 'listing');
  t.mock.timers.tick(46_000);
  assert.match((await servers.reading).error!, /MCP list.*time(d )?-?out/i);
  rmSync(join(dir, 'hold-list'));
});

test('MCP app store: each failure says what went wrong, stops the CLI and keeps the last list', async t => {
  const { catalog, connect, dir, logged } = await fixture(t);
  const before = await catalog('codex', true);
  const reasons: string[] = [];
  for (const [label, list, reason] of [
    ['no end of line', { problem: 'endless' }, /too (large|big|long)|size|limit/i],
    // Lines that are skipped count too.
    ['more than 64 MB in lines', { ...STORE, updates: 8, ignoresOptOut: true }, /too (large|big|long)|size|limit/i],
    ['ends early', { ...STORE, problem: 'exits', ignoresOptOut: true }, /incomplete/i],
    ['not JSON', { problem: 'broken' }, /./],
  ] as const) {
    connect(state => { state.codex.list = list; });
    const begun = Date.now();
    const failed = await catalog('codex', true);
    assert.match(failed.error!, reason, label);
    assert.doesNotMatch(failed.error!, /ERR_|SECRET/, label);
    if (label !== 'not JSON') assert.doesNotMatch(failed.error!, /invalid response/i, label);
    // The stub stays for 30 seconds after a broken line unless it is stopped.
    assert.ok(Date.now() - begun < 15_000, label + ': stopped at once');
    assert.deepEqual([failed.servers, failed.checkedAt], [before.servers, before.checkedAt], label);
    await until(() => !alive(Number(readFileSync(join(dir, 'app-server.pid'), 'utf8'))), label + ': the CLI to be stopped');
    reasons.push(failed.error!);
  }
  assert.equal(new Set(reasons.slice(1, 3)).size, 2, 'too large and incomplete are told apart');
  assert.ok(!logged.join('\n').includes(SECRET));
});

test('MCP app store: Trifold leaves no CLI behind when it exits during a read', async t => {
  const { catalog, connect, dir } = await fixture(t);
  connect(state => { state.codex.list = { ...STORE, bytes: 100 }; });
  writeFileSync(join(dir, 'hold-apps'), '');
  const reading = catalog('codex', true);
  await until(() => existsSync(join(dir, 'half-sent')), 'half of the answer');
  const pid = Number(readFileSync(join(dir, 'app-server.pid'), 'utf8'));
  killProbesNow();
  assert.ok((await reading).error);
  await until(() => !alive(pid), 'the CLI to be stopped');
});

// ---- 12. All, for the CLIs added since

const policy = (mode: string) => `- id: session-log-deepseek
  config:
    enabled: false
- id: permission
  config:
    defaultPreset: ${mode}
    presets:
      ${mode}:
        sandbox: ${mode}
        approval: never
- id: sandbox-policy
  config:
    mode: ${mode}
    workspaceRoot: !!js process.cwd()
    additionalWritableRoots: []
- id: agent-default-model
  config:
    provider: "deepseek-x"
    model: "model-a"
    reasoningEffort: "high"
`;
const dshMode = (permissionMode: string) => permissionMode === 'full-access' ? 'danger-full-access' : 'workspace-write';
const AGY_LIMITS = '{"enableTerminalSandbox":true,"toolPermission":"proceed-in-sandbox","permissions":{"allow":["read_file(*)","read_url(*)",' +
  ['graph', 'read-session', 'create-task', 'spawn-point', 'link', 'archive-task', 'restore-task', 'ask-human', 'commit']
    .map(name => `"command(node \\"$TRIFOLD_CLI\\" ${name})"`).join(',') + ']}}';

// Like the test of `all` above, these pass before the feature exists, and must go on passing.
for (const permissionMode of MODES) test(`MCP launch: all leaves DSH as it is today with ${permissionMode}`, async t => {
  const { home, http, create, done, calls, forget, runner, goalId } = await dshFixture(t, state => {
    // The oldest version that runs at all, and services that a choice would refuse.
    state.dsh.version = '0.2.2-rc.1';
    state.dsh.rows.push(dshServer('docs', { id: undefined }), { id: 'more', name: INCLUDE, config: { path: './more.yml' } });
  });
  await http('/api/settings', { permissionMode });
  const mode = dshMode(permissionMode);
  const root = create('dsh');
  await done(root); // Also reads the models, once.
  const launched = async (pointId: string, options?: Parameters<typeof done>[1]) => {
    const { started, nativeSessionId } = await done(pointId, options);
    assert.deepEqual(started, [...everything('dsh'), 'example-included'].sort());
    assert.deepEqual([calls('version').length, calls('dump')], [1, []]);
    const [{ args, patchFile, patch, env }, ...more] = calls('run');
    assert.deepEqual([more, patch], [[], policy(mode)]);
    assert.deepEqual(env, { DSH_HOME: join(home, '.dsh'), DSH_PERMISSION_MODE: mode, DSH_TELEMETRY_MODE: 'DISABLED' });
    assert.equal(existsSync(dirname(patchFile!)), false);
    return { session: nativeSessionId!, args: args.map(arg => arg === patchFile ? 'PATCH' : arg) };
  };
  const args = (value: string, ...session: string[]) => ['--profile', 'headless', '--patch', 'PATCH', '--json', '--permission-mode', value,
    '--approval-policy', 'never', ...session, '-'];
  const fresh = await launched(root, { mode: 'fresh' });
  assert.deepEqual(fresh.args, args(mode));
  assert.deepEqual((await launched(root, { mode: 'resume' })).args, args(mode, '--session-id', fresh.session));
  assert.deepEqual((await launched(create('dsh', root), { inheritStrategy: 'fork' })).args, args(mode));
  forget();
  await runner().planGraph({ goalId, instruction: 'x', harness: 'dsh' });
  assert.deepEqual([calls('plan')[0].patch, calls('dump')], [policy('read-only'), []]);
});

for (const permissionMode of MODES) {
  test(`MCP launch: AGY and Cursor start what they have, as today, with ${permissionMode}, whatever the others chose`, async t => {
    const { dir, data, http, set, create, done, calls, started } = await fixture(t);
    install(t, dir, 'agy', 'cursor');
    await http('/api/settings', { permissionMode });
    const full = permissionMode === 'full-access';
    for (const choice of ['all', 'none'] as const) {
      await set({ claude: choice, codex: choice });
      const launched = async (pointId: string, options?: Parameters<typeof done>[1]) => {
        const run = await done(pointId, options);
        assert.deepEqual(calls('list'), []);
        const [{ args }, ...more] = calls('run');
        assert.deepEqual(more, []);
        assert.equal(run.mcpSelection ?? null, null, 'nothing was chosen, so nothing is recorded');
        const context = (await http(`/api/points/${pointId}/context`)).json;
        assert.deepEqual([context.mcpSelection, context.mcpSelectionChanged], [undefined, undefined]);
        return { run, args: args.map(arg => arg.startsWith('-p=') ? '-p=' : arg) };
      };
      const agy = ['--output-format', 'stream-json', '--effort', 'high', '--mode',
        ...(full ? ['auto', '--dangerously-skip-permissions'] : ['accept-edits', '--sandbox', '--settings', AGY_LIMITS])];
      const cursor = ['--print', '--output-format', 'stream-json', '--sandbox', full ? 'disabled' : 'enabled', ...(full ? ['--force'] : [])];
      for (const harness of ['agy', 'cursor'] as const) {
        const servers = connections()[harness].servers.map(s => s.name);
        const expected = (session?: string) => harness === 'agy' ? [...agy, ...(session ? ['--conversation', session] : []), '-p=']
          : [...cursor, ...(session ? ['--resume', session] : [])];
        const root = create(harness);
        const fresh = await launched(root);
        assert.deepEqual([fresh.args, fresh.run.started], [expected(), servers]);
        if (harness === 'cursor') continue;
        const session = fresh.run.nativeSessionId!;
        const resumed = await launched(root, { mode: 'resume' });
        assert.deepEqual([resumed.args, resumed.run.started], [expected(session), servers]);
        const forked = await launched(create(harness, root), { inheritStrategy: 'fork' });
        assert.deepEqual([forked.run.sessionStrategy, forked.args], ['fork_upstream', expected(forked.run.nativeSessionId!)]);
        assert.deepEqual([calls('fork').map(call => call.args), started('fork'), started('run')], [[['acp']], servers, servers]);
      }
    }
    assert.deepEqual(readdirSync(data).filter(name => /agy/i.test(name)), [], 'no configuration of its own for AGY');
  });
}

// ---- 13. DSH starts only what was chosen

/** What the patch adds to the one of today. Everything before it must be the same to the byte. */
function turnedOff(patch: string, permissionMode: string) {
  const base = policy(dshMode(permissionMode));
  assert.equal(patch.slice(0, base.length), base);
  const added = patch.slice(base.length);
  const ids = [...added.matchAll(/- id: ("[^"\n]+")\n  disabled: true\n/g)].map(match => JSON.parse(match[1]) as string);
  assert.equal(ids.map(id => `- id: ${JSON.stringify(id)}\n  disabled: true\n`).join(''), added);
  return ids.sort();
}

for (const permissionMode of MODES) {
  test(`MCP launch: DSH starts only the chosen service with ${permissionMode}, fresh, resumed or continued`, async t => {
    const { dir, work, home, choose, set, http, create, done, calls, connect } = await dshFixture(t);
    await http('/api/settings', { permissionMode });
    const rows: Record<string, string> = { 'example-docs': 'row-docs', 'example-mail': 'row-mail', 'example-web': 'row-web', 'example-notes': 'row-notes' };
    const all = Object.keys(rows);
    for (const chosen of [...all.map(name => [name]), ['example-docs', 'example-notes'], all, []]) {
      // A choice of everything is still a choice: a service added later stays out.
      await (chosen.length ? choose('dsh', ...chosen) : set({ dsh: 'none' }));
      const root = create('dsh');
      for (const start of [
        () => done(root), () => done(root, { mode: 'resume' }), () => done(create('dsh', root), { inheritStrategy: 'append' }),
      ]) {
        const { started, sessionStrategy } = await start();
        assert.deepEqual(started, [...chosen].sort(), sessionStrategy!);
        const [launch] = calls('run');
        assert.deepEqual(turnedOff(launch.patch!, permissionMode), all.filter(name => !chosen.includes(name)).map(name => rows[name]).sort());
        // The check has to look at what will run: the same file, folder and environment.
        const checked = calls('dump').at(-1)!;
        assert.deepEqual([checked.patchFile, checked.patch, checked.cwd, checked.env], [launch.patchFile, launch.patch, work, launch.env]);
        assert.deepEqual(launch.env, { DSH_HOME: join(home, '.dsh'), DSH_PERMISSION_MODE: dshMode(permissionMode), DSH_TELEMETRY_MODE: 'DISABLED' });
        assert.equal(calls('version').length, 1);
        assert.equal(existsSync(dirname(launch.patchFile!)), false, 'the patch is removed after the run');
      }
    }
    await choose('dsh', ...all);
    connect(state => { state.dsh.rows.push(dshServer('new')); });
    assert.deepEqual((await done(create('dsh'))).started, [...all].sort());
    assert.equal(existsSync(join(dir, 'worked')), false);
  });
}

test('MCP launch: DSH prints its profile twice, without and with the patch', async t => {
  const { choose, create, done, calls } = await dshFixture(t);
  await choose('dsh', 'example-docs');
  await done(create('dsh')); // Also reads the models, once.
  await done(create('dsh'));
  assert.deepEqual(calls('dump').map(call => call.patch !== undefined), [false, true]);
});

test('MCP launch: a DSH service that is off or gone stays off and stops no launch', async t => {
  const { choose, set, connect, catalog, create, done } = await dshFixture(t);
  const [docs, mail] = await choose('dsh', 'example-docs', 'example-mail');
  const web = (await catalog('dsh')).servers.find(s => s.name === 'example-web')!.id;
  const off = ['example-off', 'example-resting'].map(name => 'server:' + name);
  const selection = [docs, mail, web, ...off];
  await set({ dsh: selection });
  connect(state => {
    state.dsh.rows = state.dsh.rows.filter(row => row.id !== 'row-mail');
    findRow(state, 'tools').disabled = true;
  });
  const { servers } = await catalog('dsh', true);
  assert.deepEqual(servers.filter(s => !s.connected).map(s => s.id).sort(), [mail, web, 'server:example-notes', ...off].sort());
  const run = await done(create('dsh'));
  assert.deepEqual([run.started, run.mcpSelection], [['example-docs'], selection]);
  assert.deepEqual(mcpRecord(run).enabled, ['example-docs']);
});

// ---- 14. DSH does not start when Trifold cannot tell what it would carry

const expression = { js: 'process.env.EXAMPLE' };
const mcpRow = (id: string, config: object, more: Partial<Row> = {}): Row => ({ id, name: MCP_CLIENT, ...more, config });

for (const [label, reason, row] of [
  ['a file with more rows', /include/i, { id: 'more', name: INCLUDE, config: { path: './more.yml' } }],
  ['a file with more rows, by the other name', /include/i, { id: 'more', name: 'cordis:include', config: { path: './more.yml' } }],
  ['a file with more rows, in a group', /include/i, group('extra', [{ id: 'more', name: INCLUDE, config: { path: './more.yml' } }])],
  ['a service in a preset', /./, { id: 'agent-preset', name: '@deepseek-ai/dsh-agent-preset', config: { presets: { standard: { plugins: [dshServer('preset')] } } } }],
  ['a service of another plugin', /./, { id: 'screen', name: '@deepseek-ai/dsh-cua-mcp', config: { serverName: 'example-screen' } }],
  ['a plugin that manages services', /./, { id: 'manager', name: '@deepseek-ai/dsh-mcp-manager' }],
  ['a service without an id', /\bid\b/i, dshServer('new', { id: undefined })],
  ['two services with one name', /duplicate|same|twice|more than one|not unique/i, dshServer('docs', { id: 'row-again' })],
  ['two rows with one id', /duplicate|same|twice|more than one|not unique/i, dshServer('new', { id: 'row-docs' })],
  ['a service without a name', /name/i, mcpRow('row-new', { transport: 'stdio', command: 'node' })],
  ['a computed name', /expression|computed|!!js/i, mcpRow('row-new', { serverName: expression, transport: 'stdio' })],
  ['a computed configuration', /expression|computed|!!js/i, mcpRow('row-new', expression)],
  ['a computed state', /expression|computed|!!js/i, dshServer('new', { disabled: expression })],
  ['a group with a computed state', /expression|computed|!!js/i, group('extra', [dshServer('new')], { disabled: expression })],
] as [string, RegExp, Row][]) test(`MCP check: DSH does not start with ${label}, and the inventory says why`, async t => {
  const { choose, set, connect, catalog, create, run, done, calls, logged } = await dshFixture(t);
  await choose('dsh', 'example-docs');
  const before = await catalog('dsh');
  const warm = await done(create('dsh'));
  assert.deepEqual(warm.started, ['example-docs']);
  connect(state => { state.dsh.rows.push(row); });
  for (const none of [false, true]) {
    if (none) await set({ dsh: 'none' });
    const refused = await run(create('dsh'));
    assert.deepEqual([refused.status, refused.started, calls('run')], ['failed', [], []]);
    assert.match(refused.error!, /MCP/);
    // Other Points can read this error.
    assert.doesNotMatch(refused.error!, /example-|SECRET/);
    for (const { patchFile } of calls('dump')) assert.ok(!patchFile || !existsSync(dirname(patchFile)));
  }
  const failed = await catalog('dsh', true);
  assert.match(failed.error!, reason);
  assert.doesNotMatch(failed.error!, /invalid response|SECRET/);
  assert.deepEqual([failed.servers, failed.checkedAt], [before.servers, before.checkedAt]);
  assert.ok(!logged.join('\n').includes(SECRET));
  await set({ dsh: 'all' });
  assert.ok((await done(create('dsh'))).started.length >= 4, 'all asks nothing');
});

test('MCP check: DSH does not start when the second profile is not the first one minus the choice', async t => {
  const { choose, set, connect, create, run, done, calls, logged } = await dshFixture(t);
  await choose('dsh', 'example-docs');
  await done(create('dsh'));
  const clean = { ignoreFlags: undefined, added: undefined, silentDump: undefined, listError: undefined };
  for (const [label, edit] of [
    ['ignores the patch', { ignoreFlags: true }],
    ['gains a service', { added: [dshServer('new')] }],
    ['gains a service that is off', { added: [dshServer('new', { disabled: true })] }],
    ['gains a second row with an id', { added: [dshServer('new', { id: 'row-docs' })] }],
    ['gains a file with more rows', { added: [{ id: 'more', name: INCLUDE, config: { path: './more.yml' } }] }],
    ['prints nothing', { silentDump: 'plain' }],
    ['prints nothing with the patch', { silentDump: 'patched' }],
    ['fails', { listError: 'cannot read ' + remote('docs') }],
  ] as [string, Partial<DshStub>][]) {
    connect(state => { Object.assign(state.dsh, clean, edit); });
    for (const none of [false, true]) {
      await (none ? set({ dsh: 'none' }) : set({ dsh: ['server:example-docs'] }));
      const refused = await run(create('dsh'));
      assert.deepEqual([refused.status, refused.started, calls('run')], ['failed', [], []], label);
      assert.match(refused.error!, /MCP/, label);
      assert.doesNotMatch(refused.error!, /example-|SECRET/, label);
      for (const { patchFile } of calls('dump')) assert.ok(!patchFile || !existsSync(dirname(patchFile)), label);
    }
  }
  connect(state => { Object.assign(state.dsh, clean); });
  assert.deepEqual((await done(create('dsh'))).started, [], 'nothing of the failures stays');
  assert.ok(!logged.join('\n').includes(SECRET));
});

test('MCP check: DSH needs 0.3.0-rc.2 for a choice, and still runs from 0.2.2-rc.1 without one', async t => {
  const { choose, set, connect, create, run, done, calls } = await dshFixture(t);
  await choose('dsh', 'example-docs');
  for (const version of ['0.2.2-rc.1', '0.2.9', '0.3.0-rc.1', '0.3.0-alpha.3', 'unknown']) {
    connect(state => { state.dsh.version = version; });
    const refused = await run(create('dsh'));
    assert.deepEqual([refused.status, refused.started, calls('run')], ['failed', [], []], version);
    if (/^0\.[23]\.\d(-rc\.\d)?$/.test(version)) {
      assert.match(refused.error!, /MCP/, version);
      assert.ok(refused.error!.includes('0.3.0-rc.2'), 'names the version to update to');
    }
  }
  for (const version of ['0.3.0-rc.2', '0.3.0-rc.10', '0.3.0', '0.3.1-rc.1', '0.10.0', 'dsh 0.3.0']) {
    connect(state => { state.dsh.version = version; });
    assert.deepEqual((await done(create('dsh'))).started, ['example-docs'], version);
  }
  await set({ dsh: 'all' });
  connect(state => { state.dsh.version = '0.2.2-rc.1'; });
  assert.deepEqual((await done(create('dsh'))).started, everything('dsh'));
});

test('MCP check: stopping a DSH run during the check starts no worker and removes the patch', async t => {
  const { dir, set, create, done, runner, store, finished, calls, forget } = await dshFixture(t);
  await set({ dsh: 'none' });
  await done(create('dsh'));
  for (const during of ['plain', 'patched']) {
    forget();
    rmSync(join(dir, 'listing'), { force: true });
    writeFileSync(join(dir, 'hold-list'), '');
    const pointId = create('dsh');
    const { run } = await runner().startPointRun({ pointId });
    await until(() => calls('dump').length === 1 || calls('run').length > 0, 'the first check');
    if (during === 'patched') {
      // Lets the first one through, and holds the second.
      rmSync(join(dir, 'hold-list'));
      await until(() => calls('dump').length === 2 || calls('run').length > 0, 'the second check');
    }
    await runner().stopPointRun(pointId);
    rmSync(join(dir, 'hold-list'), { force: true });
    assert.equal((await finished(pointId, run.id)).status, 'stopped', during);
    assert.deepEqual([calls('run'), store().getPoint(pointId)!.status], [[], 'pending'], during);
    for (const { patchFile } of calls('dump')) assert.ok(!patchFile || !existsSync(dirname(patchFile)), during);
  }
});

// ---- 15. DSH sessions, preview, planning and records

test('MCP session: DSH resumes and continues with the choice of the source. A fork is a new session with the setting of now', async t => {
  const { choose, set, create, done, restart, store, goalId, data } = await dshFixture(t);
  const ids = await choose('dsh', 'example-docs');
  const root = create('dsh');
  const first = await done(root);
  assert.deepEqual([first.mcpSelection, first.started], [ids, ['example-docs']]);
  await set({ dsh: 'all' });
  await restart();
  const resumed = await done(root, { mode: 'resume' });
  assert.deepEqual([resumed.sessionStrategy, resumed.mcpSelection, resumed.started], ['resume_self', ids, ['example-docs']]);
  const next = create('dsh', root);
  const appended = await done(next, { inheritStrategy: 'append' });
  assert.deepEqual([appended.sessionStrategy, appended.mcpSelection, appended.started], ['append_upstream', ids, ['example-docs']]);
  await set({ dsh: 'none' });
  const forked = await done(create('dsh', next), { inheritStrategy: 'fork' });
  assert.deepEqual([forked.sessionStrategy, forked.mcpSelection, forked.started], ['fresh', 'none', []]);

  // A session from before the setting keeps everything.
  const pointId = create('dsh');
  const legacy = store().createRun({
    goalId, pointId, mode: 'fresh', sessionStrategy: 'fresh', harness: 'dsh', model: 'default', compiledPrompt: '', eventsPath: join(data, 'legacy.jsonl'),
  });
  store().updateRun(legacy.id, { nativeSessionId: 'legacy', status: 'done', endedAt: new Date().toISOString() });
  store().updatePointRuntime(pointId, { status: 'done', nativeSessionId: 'legacy', lastRunId: legacy.id });
  assert.deepEqual((await done(pointId, { mode: 'resume' })).started, everything('dsh'));
});

test('MCP session: an automatic resume of dsh keeps the choice', async t => {
  const { choose, set, create, store, runner, goalId, started, next, forget } = await dshFixture(t);
  const ids = await choose('dsh', 'example-docs');
  const pointId = create('dsh');
  store().updateGoal(goalId, { autoAdvance: true });
  next(RATE_LIMIT);
  forget();
  await runner().startPointRun({ pointId });
  await set({ dsh: 'all' });
  await until(() => store().getPoint(pointId)!.status === 'done', 'the automatic resume');
  const runs = store().listRunsForPoint(pointId) as (Run & { mcpSelection?: Selection })[];
  assert.deepEqual(runs.map(run => [run.mode, run.mcpSelection]), [['resume', ids], ['fresh', ids]]);
  assert.deepEqual(started(), ['example-docs']);
});

for (const harness of ['claude', 'codex', 'dsh'] as const) {
  test(`MCP session: the next-run preview of ${harness} has what "MCP follows the source session" needs`, async t => {
    const { choose, set, create, done, http, catalog, goalId, home, apiUrl } = await dshFixture(t);
    const [, first] = services[harness][0], [, last] = services[harness].at(-1)!;
    const ids = await choose(harness, first, last);
    const root = create(harness), child = create(harness, root);
    await done(root);
    // As the page asks for it.
    const preview = async (pointId: string, query = '') => (await http(`/api/points/${pointId}/context${query}`)).json;
    const kept = await preview(root, '?mode=resume');
    assert.deepEqual([kept.mcpSelection, kept.mcpSelectionChanged], [ids, false], 'nothing to say while they agree');
    for (const setting of ['all', 'none'] as const) {
      await set({ [harness]: setting });
      for (const plan of [await preview(root, '?mode=resume'), await preview(child)]) {
        if (plan.sessionStrategy === 'fresh') assert.fail(plan.freshReason);
        assert.deepEqual([plan.mcpSelection, plan.mcpSelectionChanged], [ids, true], plan.sessionStrategy);
      }
      const fresh = await preview(child, '?mode=fresh');
      assert.deepEqual([fresh.mcpSelection, fresh.mcpSelectionChanged], [setting, false]);
    }
    const wave = await new Promise<string>(resolve => execFile(process.execPath, [cliPath, 'run-ready', '--goal', goalId], {
      env: { PATH: process.env.PATH, HOME: home, TRIFOLD_API_URL: apiUrl }, timeout: 30_000,
    }, (_, stdout) => resolve(stdout)));
    assert.ok(wave.includes('MCP follows the source session: ' + JSON.stringify(ids)), 'the CLI says so too');
    const names = (await catalog(harness)).servers.filter(s => ids.includes(s.id)).map(s => s.name);
    assert.equal(names.length, 2, 'the cached inventory names what the session kept');
    // The other way round, the text says all or none.
    const plain = create(harness);
    await done(plain);
    await choose(harness, first);
    const none = await preview(plain, '?mode=resume');
    assert.deepEqual([none.mcpSelection, none.mcpSelectionChanged], ['none', true]);
  });
}

test('MCP planning: DSH follows the setting', async t => {
  const { choose, set, runner, goalId, started, calls, forget, connect } = await dshFixture(t);
  const plan = async () => {
    forget();
    await runner().planGraph({ goalId, instruction: 'x', harness: 'dsh' });
    return started();
  };
  await choose('dsh', 'example-docs', 'example-notes');
  assert.deepEqual(await plan(), ['example-docs', 'example-notes']);
  await set({ dsh: 'none' });
  assert.deepEqual(await plan(), []);
  connect(state => { state.dsh.ignoreFlags = true; });
  await assert.rejects(plan(), /MCP/);
  assert.deepEqual([started(), calls('plan')], [[], []]);
});

test('MCP records: a DSH run names its choice and what it carries, never what was left out', async t => {
  const { choose, create, run, http, store, published, logged, goalId, next } = await dshFixture(t);
  const ids = await choose('dsh', 'example-docs', 'example-web');
  for (const outcome of ['ok', 'broken']) {
    published.length = logged.length = 0;
    next(outcome);
    const pointId = create('dsh');
    const result = await run(pointId);
    assert.equal(result.status, outcome === 'ok' ? 'done' : 'failed');
    const { selection, enabled } = mcpRecord(result);
    assert.deepEqual([selection, enabled.sort()], [ids, ['example-docs', 'example-web']]);
    const seen = {
      events: readFileSync(result.eventsPath, 'utf8'), published: published.join('\n'), logged: logged.join('\n'), run: JSON.stringify(store().getRun(result.id)),
      graph: (await http(`/api/goals/${goalId}/graph`)).text, session: (await http(`/api/points/${pointId}/session?level=slice`)).text,
    };
    for (const [where, text] of Object.entries(seen)) {
      assert.doesNotMatch(text, /example-(mail|notes|off|resting)|row-|SECRET/, `${outcome}: ${where}`);
    }
  }
});

// ---- 16. A worker with a choice fails

/** Of a service that was left out. It has no "mcp" in it, so only the address itself can give it away. */
const leftOut = 'https://mail.example.com/?key=' + SECRET;
for (const harness of ['claude', 'codex', 'dsh'] as const) for (const [label, failure, resumes] of [
  ['a dropped connection', `stream disconnected before completion: error sending request for url (${leftOut})`, true],
  ['a 503', `unexpected status 503 Service Unavailable: example-mail, url: ${leftOut}`, true],
  ['a 401', `unexpected status 401 Unauthorized: example-mail, url: ${leftOut}`, false],
] as const) test(`MCP failure: ${harness} ${resumes ? 'resumes' : 'does not resume'} by itself after ${label}, and no record names what was left out`, async t => {
  const { choose, set, create, run, next, http, store, runner, goalId, published, logged } = await dshFixture(t);
  assert.equal(isTransientFailure(failure), resumes, 'what happens without a choice');
  store().updateGoal(goalId, { autoAdvance: true });
  for (const choice of ['none', 'custom']) {
    await (choice === 'none' ? set({ [harness]: 'none' }) : choose(harness, 'example-docs'));
    published.length = logged.length = 0;
    next(failure);
    const pointId = create(harness);
    assert.equal((await run(pointId)).status, 'failed');
    // The resume may have started already.
    const resumed = runner().getResumingPointIds(goalId).includes(pointId) || store().listRunsForPoint(pointId).length > 1;
    if (resumed) await until(() => store().getPoint(pointId)!.status === 'done', 'the automatic resume');
    const runs = store().listRunsForPoint(pointId);
    const seen = {
      events: runs.map(({ eventsPath }) => readFileSync(eventsPath, 'utf8')).join('\n'), published: published.join('\n'), logged: logged.join('\n'),
      runs: JSON.stringify(runs), graph: (await http(`/api/goals/${goalId}/graph`)).text, session: (await http(`/api/points/${pointId}/session?level=slice`)).text,
    };
    for (const [where, text] of Object.entries(seen)) assert.doesNotMatch(text, /example-mail|mail\.example\.com|SECRET/, `${choice}: ${where}`);
    assert.deepEqual(runs.map(({ mode }) => mode), resumes ? ['resume', 'fresh'] : ['fresh'], `${choice}: ${runs.at(-1)!.error}`);
  }
});
