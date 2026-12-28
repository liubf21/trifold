import './clean-env.ts';
import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { TrifoldStore } from '../server/src/core/store.ts';
import { HARNESSES } from '../shared/types.ts';

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'trifold #entry-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  for (const path of ['package.json', 'bin', 'server/src', 'shared']) {
    cpSync(join(import.meta.dirname, '..', path), join(cwd, path), { recursive: true });
  }
  const env = {
    ...process.env,
    TRIFOLD_HOST: '127.0.0.1',
    TRIFOLD_PORT: '0',
    TRIFOLD_DATA_DIR: join(cwd, 'data'),
    CODEX_HOME: join(cwd, 'codex'),
  };
  return { cwd, env };
}

for (const source of ['implicit', 'environment', 'option']) {
  test(`worker isolation: reject the ${source} default data directory before opening SQLite`, t => {
    const { cwd, env } = fixture(t);
    const start = (dir?: string) => spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      import { startServer } from './server/src/index.ts';
      const app = startServer({ seed: false, dataDir: process.argv[1] });
      app.store.close();
    `, ...(source === 'option' && dir ? [dir] : [])], {
      cwd, encoding: 'utf8',
      env: { ...env, HOME: cwd, USERPROFILE: cwd, TRIFOLD_RUN_ID: 'worker',
        TRIFOLD_DATA_DIR: source === 'environment' ? dir : undefined },
    });
    if (source !== 'implicit') {
      const isolated = start(env.TRIFOLD_DATA_DIR);
      assert.equal(isolated.status, 0, isolated.stderr);
      assert.ok(existsSync(join(env.TRIFOLD_DATA_DIR, 'trifold.sqlite')));
    }
    const result = start(source === 'implicit' ? undefined : './data/../.trifold');
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(existsSync(join(cwd, '.trifold', 'trifold.sqlite')), false, 'opened the default database');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /data.dir|TRIFOLD_DATA_DIR|\.trifold|worker|TRIFOLD_RUN_ID/i);
  });
}

test('worker isolation: reject another letter case of a default data directory that does not exist yet', t => {
  const { cwd, env } = fixture(t);
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { startServer } from './server/src/index.ts';
    startServer({ seed: false, dataDir: '.TRIFOLD' }).store.close();
  `], { cwd, encoding: 'utf8', env: { ...env, HOME: cwd, USERPROFILE: cwd, TRIFOLD_RUN_ID: 'worker' } });
  assert.ifError(result.error);
  for (const dir of ['.trifold', '.TRIFOLD']) assert.equal(existsSync(join(cwd, dir)), false, `created ${dir}`);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to open the default data directory/);
});

// Each layout lists links as [path, target], in a home where the target of the last hop does not exist yet.
const danglingDefaults: { name: string; links: [string, string][]; dir: string; allowed?: boolean; skip?: boolean }[] = [
  { name: 'a dangling link', links: [['.trifold', 'store/trifold']], dir: 'store/trifold' },
  { name: 'a chain of links', links: [['.trifold', 'one'], ['one', 'two/'], ['two', 'store/trifold']], dir: 'store/trifold' },
  { name: 'a link below a dangling link', links: [['.trifold', 'one/trifold'], ['one', 'store']], dir: 'store/trifold' },
  { name: 'the first link of the chosen directory', links: [['alias', '.trifold']], dir: 'alias' },
  // The system applies ".." after following "shelf". Windows junctions resolve it when they are created.
  { name: 'a target with ".." after a link', links: [['shelf', 'real/deep'], ['.trifold', 'shelf/../trifold']], dir: 'real/trifold',
    skip: process.platform === 'win32' },
  { name: 'a loop, which names no directory', links: [['.trifold', 'one'], ['one', '.trifold']], dir: 'store/trifold' },
  { name: 'a dangling link to another directory', links: [['.trifold', 'store/trifold']], dir: 'store/other', allowed: true },
];
for (const { name, links, dir, allowed = false, skip = false } of danglingDefaults) {
  test(`worker isolation: ${allowed ? 'allow' : 'reject'} a data directory when links involve ${name}`, { skip }, t => {
    const { cwd, env } = fixture(t);
    mkdirSync(join(cwd, 'real/deep'), { recursive: true });
    for (const [link, target] of links) symlinkSync(target, join(cwd, link), 'junction');
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      import { startServer } from './server/src/index.ts';
      startServer({ seed: false }).store.close();
    `], { cwd, encoding: 'utf8', env: { ...env, HOME: cwd, USERPROFILE: cwd, TRIFOLD_RUN_ID: 'worker', TRIFOLD_DATA_DIR: join(cwd, dir) } });
    assert.ifError(result.error);
    assert.equal(existsSync(join(cwd, dir, 'trifold.sqlite')), allowed, result.stderr);
    if (allowed) return assert.equal(result.status, 0, result.stderr);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Refusing to open/);
  });
}

test('direct execution serves /api/health from a path containing spaces and #', async t => {
  const options = fixture(t);
  // Observe the port assigned by the OS without closing and rebinding a test socket.
  writeFileSync(join(options.cwd, 'port.mjs'), `
    import { Server } from 'node:http';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once('listening', () => process.send(this.address().port));
      return listen.apply(this, args);
    };
  `);
  const child = fork('server/src/index.ts', [], {
    ...options,
    execArgv: ['--experimental-strip-types', '--import', './port.mjs'],
    timeout: 15000,
  });
  const exited = once(child, 'exit');
  try {
    const port = await Promise.race([
      once(child, 'message').then(([port]) => port),
      exited.then(([code, signal]) => assert.fail(`Exited before listening: ${code ?? signal}`)),
    ]);
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test('importing the server entry point does not start a listener', t => {
  const options = fixture(t);
  writeFileSync(join(options.cwd, 'import.mjs'), `
    import assert from 'node:assert/strict';
    import { Server } from 'node:net';
    import { mock } from 'node:test';
    const listen = mock.method(Server.prototype, 'listen', () => {});
    const { startServer } = await import('./server/src/index.ts');
    assert.equal(typeof startServer, 'function');
    assert.equal(listen.mock.callCount(), 0);
  `);
  const result = spawnSync(process.execPath, ['--experimental-strip-types', 'import.mjs'], {
    ...options, encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('every subcommand answers --help with its usage instead of an error', { timeout: 60000 }, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'trifold-help-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  // Help must work without a server, so the API address is unusable. HOME keeps install-skill out of the real one.
  const env = {
    ...process.env, HOME: cwd, USERPROFILE: cwd, TRIFOLD_API_URL: 'invalid', TRIFOLD_PORT: '0', TRIFOLD_DATA_DIR: join(cwd, 'data'),
  };
  const failures = [
    'serve', 'doctor', 'reload', 'status', 'wait', 'answer', 'run', 'run-ready', 'auto', 'stop', 'create-goal', 'apply', 'edit',
    'archive-task', 'restore-task', 'unlink', 'move', 'fork', 'delete', 'settings', 'graph', 'read-session', 'create-task',
    'spawn-point', 'link', 'ask-human', 'commit', 'install-skill',
  ].flatMap(command => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/trifold.mjs'), command, '--help'], {
      cwd, env, encoding: 'utf8', timeout: 10000,
    });
    return status === 0 && !stderr && /usage/i.test(stdout) && stdout.includes(command) ? []
      : [`${command} --help: exit ${status}, ${(stderr || stdout).split('\n')[0]}`];
  });
  assert.deepEqual(failures, []);
});

test('subcommand help shows only its own entries, also as -h and for a worker', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '../bin/trifold.mjs'), ...args], {
    env: { ...process.env, TRIFOLD_POINT_ID: 'p_worker', TRIFOLD_API_URL: 'invalid' }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(run('commit', '-h').stdout,
    "Usage: trifold <command>\n  commit --summary '...' [--artifacts 'a,b'] [--highlights 'h1|h2']\n");
  const edit = run('edit', '--help').stdout;
  for (const target of ['goalId', 'taskId', 'pointId']) assert.match(edit, new RegExp(`^  edit <${target}>`, 'm'));
  assert.doesNotMatch(edit, /^  (?!edit )\S/m);
  assert.match(run('restore-task', '--help').stdout, /restore-task <taskId>/);
  assert.match(run('mcp', '--help').stdout, /^  mcp$/m);
  const unknown = run('bogus', '--help');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Usage: trifold/);
});

test('--help on a word that is only a parameter or description in the usage is an unknown command', () => {
  for (const word of ['taskId', 'pointId>', 'Start', '']) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/trifold.mjs'), word, '--help'], {
      env: { ...process.env, TRIFOLD_API_URL: 'invalid' }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 1, word);
    assert.equal(result.stdout, '', word);
    assert.match(result.stderr, /Usage: trifold \[--host/, word);
  }
});

test('--help after -- is an ordinary argument', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '../bin/trifold.mjs'), ...args], {
    env: { ...process.env, TRIFOLD_API_URL: 'invalid' }, encoding: 'utf8', timeout: 10000,
  });
  for (const flag of ['--help', '-h']) {
    const result = run('commit', '--', flag);
    assert.equal(result.status, 1, flag);
    assert.equal(result.stdout, '', flag);
  }
  assert.equal(run('commit', '--help', '--').status, 0);
});

test('serve --watch drains workers and planners, resumes only deferred Goals and survives bad edits',
  { timeout: 30000 }, async t => {
    const { cwd, env } = fixture(t);
    const db = new TrifoldStore(env.TRIFOLD_DATA_DIR);
    const seed = (title: string) => {
      const goalId = db.createGoal({ title, cwd }).id;
      const taskId = db.createTask({ goalId, title }).id;
      return { goalId, taskId, title, prompt: title };
    };
    const goal = seed('active');
    const a = db.createPoint(goal).point.id;
    const b = db.createPoint({ ...goal, title: 'next', dependsOn: [a] }).point.id;
    const c = db.createPoint({ ...goal, title: 'fallback', dependsOn: [b] }).point.id;
    const idle = db.createPoint(seed('unrelated')).point.id;
    const stub = join(cwd, 'agent.cjs');
    writeFileSync(stub, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] !== 'exec' || process.argv.includes('--help')) process.exit();
const tag = process.env.TRIFOLD_POINT_ID || 'planner';
fs.writeFileSync(tag, String(process.ppid));
const timer = setInterval(() => {
  if (!fs.existsSync(tag + '.finish')) return;
  clearInterval(timer);
  const text = tag === 'planner' ? JSON.stringify({ summary: 'ok', ops: [] }) : 'ok';
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
}, 20);
`, { mode: 0o755 });
    const child = spawn(process.execPath, ['bin/trifold.mjs', 'serve', '--watch'], {
      cwd, env: { HOME: cwd, PATH: process.env.PATH, TRIFOLD_DATA_DIR: env.TRIFOLD_DATA_DIR,
        TRIFOLD_HOST: '127.0.0.1', TRIFOLD_PORT: '0',
        ...Object.fromEntries(HARNESSES.map(kind => ['TRIFOLD_' + kind.toUpperCase() + '_BIN', stub])) },
    });
    const exited = once(child, 'exit');
    let log = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 300 && child.exitCode === null; i++) {
        if (check()) return;
        await delay(25);
      }
      assert.fail(log);
    };
    try {
      await until(() => /listening on http:.*\n/.test(log));
      const url = log.match(/listening on (http:\/\/\S+)/)![1];
      // Only now: a first start checks every unattended Goal, and this test is about what a reload checks.
      for (const { id } of db.listGoals()) db.updateGoal(id, { autoAdvance: true });
      const post = (path: string, body = {}) => fetch(url + '/api/' + path, { method: 'POST', body: JSON.stringify(body) });
      assert.equal((await post('points/' + a + '/run')).status, 200);
      const plan = post('goals/' + goal.goalId + '/plan', { instruction: 'plan' });
      await until(() => existsSync(join(cwd, a)) && existsSync(join(cwd, 'planner')));
      const events = await fetch(url + '/api/events');
      const source = join(cwd, 'shared/types.ts');
      appendFileSync(source, '\n// change\n');
      await until(() => log.includes('draining'));
      assert.equal((await post('points/' + idle + '/run')).status, 409);
      assert.equal((await post('goals/' + goal.goalId + '/run-ready')).status, 409);
      assert.equal((await post('goals/' + goal.goalId + '/plan', { instruction: 'plan' })).status, 409);
      writeFileSync(join(cwd, a + '.finish'), '');
      await until(() => db.getPoint(a)?.status === 'done');
      assert.equal(db.listRunsForPoint(b).length, 0);
      writeFileSync(join(cwd, 'planner.finish'), '');
      assert.equal((await plan).status, 200);
      await until(() => existsSync(join(cwd, b)));
      assert.match(await events.text(), /run.completed/);
      const parent = (id: string) => readFileSync(join(cwd, id), 'utf8');
      assert.notEqual(parent(a), parent(b));
      assert.equal(db.listRunsForPoint(idle).length, 0);
      const entry = join(cwd, 'server/src/index.ts');
      const original = readFileSync(entry, 'utf8');
      appendFileSync(entry, '\nthis is not valid syntax\n');
      await until(() => log.match(/draining/g)?.length === 2);
      writeFileSync(join(cwd, b + '.finish'), '');
      await until(() => log.includes('reload failed'));
      assert.equal(db.getPoint(b)?.status, 'done');
      assert.equal(db.listRunsForPoint(b).length, 1);
      await until(() => existsSync(join(cwd, c)));
      assert.equal(parent(c), parent(b));
      assert.equal((await (await fetch(url + '/api/health')).json()).activeRunCount, 1);
      // A candidate can also fail after import, when opening the store. The previous generation rebinds.
      writeFileSync(entry, original + '\nTrifoldStore.prototype.listGoals = () => { throw new Error("startup failed"); };\n');
      await until(() => log.match(/draining/g)?.length === 3);
      writeFileSync(join(cwd, c + '.finish'), '');
      await until(() => log.match(/reload failed/g)?.length === 2 && log.split('listening on ' + url).length === 4);
      assert.equal((await fetch(url + '/api/health')).status, 200);
      writeFileSync(entry, original);
      await until(() => log.split('listening on ' + url).length === 5);
      assert.equal(db.listRunsForPoint(idle).length, 0);
      assert.equal((await post('points/' + idle + '/run')).status, 200);
      await until(() => existsSync(join(cwd, idle)));
      child.kill();
      assert.equal((await exited)[0], 0, log);
      assert.equal(db.listRunsForPoint(idle)[0].status, 'interrupted');
    } finally {
      child.kill();
      await exited;
      db.close();
    }
  });

test('serve --watch handles missing import.meta.main and recovers when a replacement hangs in bind',
  { timeout: 30000 }, async t => {
    const { cwd, env } = fixture(t);
    const watchFile = join(cwd, 'server/src/watch.ts');
    const indexFile = join(cwd, 'server/src/index.ts');
    // Simulate Node 24.0 / 24.1 where import.meta.main is undefined.
    writeFileSync(watchFile, readFileSync(watchFile, 'utf8').replace('import.meta.main', 'undefined'));
    // A server announces its URL a little before the supervisor hears that it is up, as under load.
    const announced = "console.log(`[trifold] data directory: ${app.store.dataDir}`);";
    writeFileSync(indexFile, readFileSync(indexFile, 'utf8').replace(announced, announced + '\n  await new Promise(resolve => setTimeout(resolve, 500));'));
    const originalIndex = readFileSync(indexFile, 'utf8');
    assert.match(originalIndex, /setTimeout\(resolve, 500\)/);
    const stub = join(cwd, 'agent.cjs');
    writeFileSync(stub, '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });
    // The same deadline also covers cold fork and module loading under parallel CI load.
    const runnerScript = join(cwd, 'run-watch.mjs');
    writeFileSync(runnerScript, `
      import { listen } from './server/src/watch.ts';
      await listen({ host: '127.0.0.1', port: 0, dataDir: process.env.TRIFOLD_DATA_DIR, reloadTimeoutMs: 4000 });
    `);
    const child = spawn(process.execPath, ['--experimental-strip-types', runnerScript], {
      cwd,
      env: {
        HOME: cwd, PATH: process.env.PATH, TRIFOLD_DATA_DIR: env.TRIFOLD_DATA_DIR,
        ...Object.fromEntries(HARNESSES.map(kind => ['TRIFOLD_' + kind.toUpperCase() + '_BIN', stub])),
      },
    });
    const exited = once(child, 'exit');
    let log = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 400 && child.exitCode === null; i++) {
        if (check()) return;
        await delay(25);
      }
      assert.fail(log);
    };
    try {
      await until(() => /listening on http:.*\n/.test(log));
      const url = log.match(/listening on (http:\/\/\S+)/)![1];
      // A change made once the URL is out reloads, even before the supervisor has heard that the server is up.
      writeFileSync(indexFile, originalIndex + '\n');
      await until(() => log.split('listening on ' + url).length === 3);
      assert.equal((await fetch(url + '/api/health')).status, 200);

      // Make bind() hang forever in the candidate; the supervisor must time out, kill it, and rebind the previous server.
      writeFileSync(indexFile, originalIndex.replace(
        'export async function bind(app: ReturnType<typeof startServer>, port = app.port) {',
        'export async function bind(app: ReturnType<typeof startServer>, port = app.port) {\n  await new Promise(() => {});',
      ));
      await until(() => log.includes('reload failed; retaining previous server') && log.split('listening on ' + url).length === 4);
      assert.match(log, /bind timed out/);
      assert.equal((await fetch(url + '/api/health')).status, 200);

      // Reverting the hang must trigger a fresh reload (proving busy was cleared).
      writeFileSync(indexFile, originalIndex);
      await until(() => log.split('listening on ' + url).length === 5);
      assert.equal((await fetch(url + '/api/health')).status, 200);

      child.kill();
      assert.equal((await exited)[0], 0, log);
    } finally {
      child.kill();
      await exited;
    }
  });

test('serve --supervised reloads explicitly from a hosted Point without breaking auto-advance, rolls back bad code and handles SIGHUP',
  { timeout: 35000 }, async t => {
    const { cwd, env } = fixture(t);
    const db = new TrifoldStore(env.TRIFOLD_DATA_DIR);
    const seed = (title: string) => {
      const goalId = db.createGoal({ title, cwd }).id;
      const taskId = db.createTask({ goalId, title }).id;
      return { goalId, taskId, title, prompt: title };
    };
    const goal = seed('hosted-reload');
    const a = db.createPoint(goal).point.id;
    const b = db.createPoint({ ...goal, title: 'downstream', dependsOn: [a] }).point.id;
    const idle = db.createPoint(seed('unrelated')).point.id;
    const stub = join(cwd, 'agent.cjs');
    writeFileSync(stub, `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
if (process.argv[2] !== 'exec' || process.argv.includes('--help')) process.exit();
const tag = process.env.TRIFOLD_POINT_ID || 'worker';
fs.writeFileSync(tag, String(process.ppid));
if (fs.existsSync(tag + '.request-reload')) {
  const blocked = spawnSync(process.execPath, [process.env.TRIFOLD_CLI, 'reload', '--yes', '--wait'], { encoding: 'utf8' });
  const scheduled = spawnSync(process.execPath, [process.env.TRIFOLD_CLI, 'reload', '--yes', '--json'], { encoding: 'utf8' });
  fs.writeFileSync(tag + '.reload-result', JSON.stringify({
    blockedStatus: blocked.status,
    blockedErr: blocked.stderr,
    status: scheduled.status,
    stdout: scheduled.stdout,
    stderr: scheduled.stderr,
  }));
}
const timer = setInterval(() => {
  if (!fs.existsSync(tag + '.finish')) return;
  clearInterval(timer);
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
}, 20);
`, { mode: 0o755 });
    const baseEnv = {
      HOME: cwd, PATH: process.env.PATH, TRIFOLD_DATA_DIR: env.TRIFOLD_DATA_DIR,
      TRIFOLD_HOST: '127.0.0.1', TRIFOLD_PORT: '0',
      ...Object.fromEntries(HARNESSES.map(kind => ['TRIFOLD_' + kind.toUpperCase() + '_BIN', stub])),
    };
    const child = spawn(process.execPath, ['bin/trifold.mjs', 'serve', '--supervised'], { cwd, env: baseEnv });
    const exited = once(child, 'exit');
    let log = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 400 && child.exitCode === null; i++) {
        if (check()) return;
        await delay(25);
      }
      assert.fail(log);
    };
    try {
      await until(() => /listening on http:.*\n/.test(log));
      const url = log.match(/listening on (http:\/\/\S+)/)![1];
      const cli = (...args: string[]) => spawnSync(process.execPath, ['bin/trifold.mjs', ...args], {
        cwd, env: { ...baseEnv, TRIFOLD_API_URL: url }, encoding: 'utf8', timeout: 15000,
      });

      const initial = await (await fetch(url + '/api/health')).json();
      assert.equal(initial.reloadable, true);
      assert.equal(initial.reloading, false);
      assert.equal(initial.generation, 1);

      // Editing a backend file must NOT trigger a reload in --supervised mode (unlike --watch).
      appendFileSync(join(cwd, 'shared/types.ts'), '\n// supervised edit\n');
      await delay(350);
      assert.equal((await (await fetch(url + '/api/health')).json()).generation, 1);
      assert.ok(!log.includes('draining'));

      // Preview exits 3 and does not start draining.
      const preview = cli('reload', '--json');
      assert.equal(preview.status, 3, preview.stderr);
      const previewJson = JSON.parse(preview.stdout);
      assert.equal(previewJson.preview, true);
      assert.equal(previewJson.generation, 1);
      assert.equal((await (await fetch(url + '/api/health')).json()).reloading, false);

      // Enable auto-advance on both Goals, then run Point A which calls `trifold reload --yes` before exiting.
      for (const { id } of db.listGoals()) db.updateGoal(id, { autoAdvance: true });
      writeFileSync(join(cwd, a + '.request-reload'), '');
      const post = (path: string, body = {}) => fetch(url + '/api/' + path, { method: 'POST', body: JSON.stringify(body) });
      assert.equal((await post('points/' + a + '/run')).status, 200);
      await until(() => existsSync(join(cwd, a + '.reload-result')));
      const workerResult = JSON.parse(readFileSync(join(cwd, a + '.reload-result'), 'utf8'));
      assert.equal(workerResult.blockedStatus, 2);
      assert.match(workerResult.blockedErr, /Cannot use --wait from inside a running Point/);
      assert.equal(workerResult.status, 0, workerResult.stderr);
      assert.equal(JSON.parse(workerResult.stdout).status, 'draining');

      // Drain started synchronously before the 202 response: health reports reloading and new starts get 409.
      const draining = await (await fetch(url + '/api/health')).json();
      assert.equal(draining.reloading, true);
      assert.equal((await post('points/' + idle + '/run')).status, 409);

      // Exiting A finishes drain, swaps to generation 2, and hands off deferred auto-advance to run B on the new generation.
      writeFileSync(join(cwd, a + '.finish'), '');
      await until(() => existsSync(join(cwd, b)));
      assert.equal(db.getPoint(a)?.status, 'done');
      assert.notEqual(readFileSync(join(cwd, a), 'utf8'), readFileSync(join(cwd, b), 'utf8'));
      assert.equal(db.listRunsForPoint(idle).length, 0);
      const gen2 = await (await fetch(url + '/api/health')).json();
      assert.equal(gen2.generation, 2);
      assert.equal(gen2.reloading, false);

      writeFileSync(join(cwd, b + '.finish'), '');
      await until(() => db.getPoint(b)?.status === 'done');

      // Bad backend code fails prepare, retains generation 2, records lastReloadError, and exits 1 for --wait.
      const entry = join(cwd, 'server/src/index.ts');
      const original = readFileSync(entry, 'utf8');
      appendFileSync(entry, '\nthis is not valid syntax\n');
      const failedReload = cli('reload', '--yes', '--wait', '--timeout', '15', '--json');
      assert.equal(failedReload.status, 1, failedReload.stdout);
      assert.match(failedReload.stderr, /Reload failed; previous server retained/);
      const retained = await (await fetch(url + '/api/health')).json();
      assert.equal(retained.generation, 2);
      assert.equal(retained.reloading, false);
      assert.ok(retained.lastReloadError);

      // Restoring valid code and running `trifold reload --yes --wait` advances to generation 3 and clears lastReloadError.
      writeFileSync(entry, original);
      const waited = cli('reload', '--yes', '--wait', '--timeout', '15', '--json');
      assert.equal(waited.status, 0, waited.stderr);
      assert.equal(JSON.parse(waited.stdout).generation, 3);
      const gen3 = await (await fetch(url + '/api/health')).json();
      assert.equal(gen3.generation, 3);
      assert.equal(gen3.reloading, false);
      assert.equal(gen3.lastReloadError, undefined);

      // SIGHUP triggers an explicit reload on POSIX without needing HTTP.
      if (process.platform !== 'win32') {
        child.kill('SIGHUP');
        await until(() => log.split('listening on ' + url).length === 5);
        const gen4 = await (await fetch(url + '/api/health')).json();
        assert.equal(gen4.generation, 4);
        assert.equal(gen4.reloading, false);
      }

      child.kill();
      assert.equal((await exited)[0], 0, log);
    } finally {
      child.kill();
      await exited;
      db.close();
    }
  });
