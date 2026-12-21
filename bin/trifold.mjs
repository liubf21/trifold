#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const entry = fileURLToPath(import.meta.url);
const isMain = import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === entry);
const [major, minor] = process.versions.node.split('.').map(Number);
const node = { version: process.versions.node, ok: (major === 22 && minor >= 18) || major >= 24 };
// Diagnose old runtimes before Node tries to load any TypeScript.
if (isMain && !node.ok) {
  const detail = 'Trifold requires Node 22.18+ (22.x) or 24+. To run the npm release without switching Node globally: npx -p node@24 npx trifold';
  if (process.argv[2] === 'doctor' && process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, node, detail }));
  } else {
    console.error(`Node ${node.version}: ${detail}`);
  }
  process.exit(1);
}
// Node refuses to strip TypeScript inside node_modules. A checkout uses source even after packing.
const ext = existsSync(new URL('../shared/types.ts', import.meta.url)) ? 'ts' : 'js';
const { HARNESSES, isRemoteExecutionMode, REASONING_EFFORTS, REMOTE_EXECUTION_MODES } = await import(`../shared/types.${ext}`);
const { id, request } = await import(`../server/src/cli/client.${ext}`);
const { version } = createRequire(import.meta.url)('../package.json');

const usage = `Usage: trifold [--host <host>] [--port <port>] [--data-dir <dir>] [--no-open] [--supervised]
  Start the local app and open a browser (default: http://127.0.0.1:4319).
  serve [same options] [--supervised] [--watch]  Start without opening a browser
  --supervised  Run under a reload supervisor for explicit graceful reload (\`trifold reload --yes\` or SIGHUP)
  --watch       Also watch backend files and reload after workers and planners finish
  --help | --version
  doctor [--json] [--ssh <target> [--remote-cwd <dir>] [--remote-mode local-ssh|remote-harness]]  Check local setup; SSH is opt-in
  reload [--yes] [--wait [--timeout <seconds>]] [--json]  Drain active work and reload a supervised server
  status [--goal <id>] [--json]  Show what is running and what needs you
  wait --goal <id> [--after <cursor>] [--timeout <seconds>] [--json]
       Block until a decision, a failure, or a finished or idle Goal needs you
  answer <pointId> --question-id <id> --text '...' [--rerun | --no-rerun] [--json]
       Pass on a decision the user made
  run <pointId> [--mode auto|fresh|resume] [--harness <kind>] [--model <id>] [--effort <level>]
                [--extra '...'] [--yes]  Start or rerun one Point
  run-ready --goal <id> [--include-stale] [--max N] [--yes]  Start the Points whose inputs are done
  auto <goalId> on|off [--yes]  Start every later Point automatically, or stop doing so
  stop <pointId>  Stop a live run
       run, run-ready and auto on use quota. Without --yes they only show what would start.
  create-goal --title '...' [--cwd <dir>] [--ssh <target> --remote-cwd <dir> [--remote-mode local-ssh|remote-harness]]
              [--description '...'] [--max-auto-spawns N] [--max-concurrency N]
  apply --goal <id> --file <ops.json | -> [--preview | --preview-id <id>]  Change the graph in one step
       --preview only shows the effect. --preview-id applies it, unless the graph has changed since.
  edit <goalId> [--title] [--description] [--max-auto-spawns N] [--max-concurrency N] [--archive | --no-archive]
                [--pin | --no-pin] [--cwd <dir>] [--ssh <target>] [--remote-cwd <dir>]
                [--remote-mode local-ssh|remote-harness] [--clear-remote]
  archive-task <taskId> | restore-task <taskId>
  edit <taskId> [--title] [--description]
  edit <pointId> [--title] [--prompt] [--harness] [--model] [--effort <level|default>] [--lock | --no-lock]
                 [--gate --question '...' [--options 'A|B']]
  unlink <fromPointId> <toPointId>
  move <pointId> [--task <id>] [--goal <id>]
  move <taskId> --goal <id>  Move a Task (with its Points and internal dependencies) to another Goal
  fork <pointId> [--title] [--prompt] [--harness] [--model] [--effort <level|default>]  Copy a Point with its dependencies
  delete <goalId | taskId | pointId> [--yes]  Show what would be lost, or delete it with --yes
  settings [--model <harness>=<model>]... [--effort <level>] [--default-harness <kind>] [--max-auto-spawns N]
           [--max-concurrency N]
  graph [--goal <id>]
  read-session <pointId> [--level card|index|slice] [--from 0] [--limit 30] [--query '...']
                         [--max-chars N] [--event-index N] [--include-raw]
  create-task [--goal <id>] --title '...' [--description '...']
  spawn-point --task <id> --title '...' --prompt '...' [--harness ${HARNESSES.join('|')}] [--depends-on id1,id2]
              [--effort <level>] [--insert-before id1,id2]
  link <fromPointId> <toPointId>
  ask-human --question '...' [--options 'A|B|C']
  commit --summary '...' [--artifacts 'a,b'] [--highlights 'h1|h2']
  install-skill [--dir <path>]  Write SKILL.md in this directory (default: ~/.agents/skills/trifold)
  mcp`;

const string = { type: 'string' };
const strings = { type: 'array', items: string };
const tool = (name, description, properties, required = []) => ({
  name: 'trifold_' + name, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

// CLI and MCP share the same input contract and HTTP client.
export const tools = [
  tool('graph', 'Read the current or specified goal graph.', { goalId: string }),
  tool('read_session', 'Read a point card with event count, an index, or a slice. Records the calling point.', {
    pointId: string, level: { ...string, enum: ['card', 'index', 'slice'] },
    from: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 }, query: string,
    maxChars: { type: 'integer', minimum: 1, description: 'Event text budget (index: 4000, slice: 8000).' },
    eventIndex: { type: 'integer', minimum: 0, description: 'Read one full event by its index, ignoring filters and paging. Set maxChars to cap it.' },
    includeRaw: { type: 'boolean', description: 'Include original raw payloads (off by default).' },
  }, ['pointId']),
  tool('spawn_point', 'Create a point after dependsOn and before insertBefore, preserving existing edges.', {
    goalId: string, taskId: string, title: string, prompt: string, harness: { ...string, enum: HARNESSES },
    effort: { ...string, enum: REASONING_EFFORTS }, dependsOn: strings, insertBefore: strings,
  }, ['taskId', 'title', 'prompt']),
  tool('link_points', 'Link points: toPoint builds on fromPoint.', {
    goalId: string, fromPointId: string, toPointId: string,
  }, ['fromPointId', 'toPointId']),
  tool('create_task', 'Create an empty task swimlane in the current or specified goal.', {
    goalId: string, title: string, description: string,
  }, ['title']),
  tool('archive_task', 'Hide a task in the current goal without deleting history or stopping live runs.', {
    taskId: string,
  }, ['taskId']),
  tool('restore_task', 'Restore an archived task in the current goal.', {
    taskId: string,
  }, ['taskId']),
  tool('ask_human', 'Pause the calling point for a human decision.', { question: string, options: strings }, ['question']),
  tool('commit', 'Commit a conclusion for the calling point.', {
    summary: string, artifacts: strings, highlights: strings,
  }, ['summary']),
];

async function resolveGoal(args, caller) {
  const explicit = args.goalId || process.env.TRIFOLD_GOAL_ID;
  if (explicit) return explicit;
  const { goals } = await request('goals');
  if (!goals.length) throw new Error('No goals found');
  const pointId = args.fromPointId || caller;
  if (goals.length === 1 || (!args.taskId && !pointId)) return goals[0].id;
  for (const goal of goals) {
    const graph = await request(`goals/${id(goal.id)}/graph`);
    if (args.taskId ? graph.tasks.some(t => t.id === args.taskId) : graph.points.some(p => p.id === pointId)) return goal.id;
  }
  throw new Error('No matching goal for this task or point');
}

export async function callTool(name, args = {}) {
  const schema = tools.find(t => t.name === name)?.inputSchema;
  if (!schema) throw new Error('Unknown tool: ' + name);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected object arguments');
  for (const key of schema.required) {
    if (typeof args[key] !== 'string' || !args[key].trim()) throw new Error(key + ' is required');
  }
  for (const [key, value] of Object.entries(args)) {
    const rule = schema.properties[key];
    const valid = rule?.type === 'array' ? Array.isArray(value) && value.every(v => typeof v === 'string')
      : rule?.type === 'integer' ? Number.isSafeInteger(value) && value >= rule.minimum && value <= (rule.maximum ?? Infinity)
      : rule?.type === 'boolean' ? typeof value === 'boolean'
      : rule?.type === 'string' && typeof value === 'string' && (!rule.enum || rule.enum.includes(value));
    if (!valid) throw new Error('Invalid argument: ' + key);
  }

  const caller = process.env.TRIFOLD_POINT_ID;
  switch (name) {
    case 'trifold_read_session': {
      const { pointId, ...filters } = args;
      const params = new URLSearchParams({ level: 'index', from: 0, limit: 30, ...filters });
      if (filters.eventIndex !== undefined) params.set('level', 'slice');
      if (caller) params.set('callerPointId', caller);
      return request(`points/${id(pointId)}/session?${params}`);
    }
    case 'trifold_archive_task':
    case 'trifold_restore_task': {
      const body = { archived: name === 'trifold_archive_task' };
      if (caller) body.callerPointId = caller;
      if (process.env.TRIFOLD_RUN_ID) body.runId = process.env.TRIFOLD_RUN_ID;
      return request(`tasks/${id(args.taskId)}`, body, undefined, { method: 'PATCH' });
    }
    case 'trifold_commit':
    case 'trifold_ask_human': {
      if (!caller) throw new Error('TRIFOLD_POINT_ID is required');
      const runId = process.env.TRIFOLD_RUN_ID;
      if (!runId) throw new Error('TRIFOLD_RUN_ID is required');
      return request(`points/${id(caller)}/agent/${name === 'trifold_commit' ? 'commit' : 'ask-human'}`, { ...args, runId });
    }
    default: {
      if (name === 'trifold_create_task' && !(args.goalId?.trim() || process.env.TRIFOLD_GOAL_ID?.trim())) {
        throw new Error('goalId is required');
      }
      const goal = id(await resolveGoal(args, caller));
      if (name === 'trifold_graph') return request(`goals/${goal}/graph`);
      const { goalId, ...body } = args;
      if (caller) body.callerPointId = caller;
      if (process.env.TRIFOLD_RUN_ID) body.runId = process.env.TRIFOLD_RUN_ID;
      const endpoint = name === 'trifold_spawn_point' ? 'points' : name === 'trifold_create_task' ? 'tasks' : 'edges';
      return request(`goals/${goal}/${endpoint}`, body);
    }
  }
}

// Avoid model discovery (including 'agy models') and never print raw CLI diagnostics.
async function checkHarness(kind, remote) {
  const {
    resolveHarnessBin, runCli, cliVersion, claudeSandboxError, cursorCliError, cursorSandboxError, dshVersionError,
  } = await import(`../server/src/harnesses/detect.${ext}`);
  const { isTrifoldSkillInstalled } = await import(`../server/src/core/context-compiler.${ext}`);
  const bin = resolveHarnessBin(kind);
  const skillInstalled = isTrifoldSkillInstalled(process.cwd(), undefined, kind);
  const probe = async (...args) => {
    try {
      // The runner accepts version evidence only on stdout for Claude Code and DSH.
      const stdoutOnly = kind === 'claude' || kind === 'dsh' || (kind === 'cursor' && args[0] === '--help');
      return await runCli(bin, args, 3000, { stdoutOnly, maxBuffer: 256 * 1024 });
    } catch {
      return '';
    }
  };
  const output = bin ? await probe('--version') : '';
  const version = cliVersion(output);
  const result = { kind, version, skillInstalled };
  let detail;
  if (!version) {
    detail = (bin ? 'Cannot verify --version.' : 'Not found.') + ` Check PATH or TRIFOLD_${kind.toUpperCase()}_BIN.`;
  } else if (kind === 'dsh') {
    detail = dshVersionError(output);
  } else if (remote && (kind === 'agy' || kind === 'claude' || kind === 'cursor')) {
    detail = 'The workspace sandbox blocks SSH. Choose another harness.';
  } else if (kind === 'cursor') {
    detail = cursorCliError(await probe('--help')) ?? cursorSandboxError(process.cwd());
  } else if (kind === 'claude') {
    // The runner also verifies merged write grants at launch, not during this local check.
    detail = claudeSandboxError(output);
  } else {
    const help = kind === 'codex' ? await probe('exec', '--help') : await probe('--help');
    if (!/(?:^|\s)--sandbox(?:\s|=|$)/.test(help) || (kind === 'codex' && !help.includes('workspace-write'))) {
      return { ...result, sandbox: 'unknown', detail: 'Cannot confirm --sandbox in CLI help. Check the CLI version.' };
    }
  }
  return { ...result, sandbox: detail ? 'blocked' : 'eligible', detail };
}

function checkMcp() {
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ].map(message => JSON.stringify(message)).join('\n') + '\n';
  try {
    const output = execFileSync(process.execPath, [entry, 'mcp'], {
      input, stdio: 'pipe', encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL',
    });
    const [init, list] = output.trim().split('\n').map(line => JSON.parse(line).result);
    if (init.serverInfo.name === 'trifold' && tools.every(tool => list.tools.some(t => t.name === tool.name))) {
      return { ok: true, toolCount: list.tools.length };
    }
  } catch { /* Missing or broken stdio server. The HTTP CLI works independently. */ }
  return { ok: false };
}

function formatDoctor({ ok, node, harnesses, mcp, ssh }) {
  const sshLine = !ssh
    ? 'SSH reuse: not checked. Use --ssh <target> to test a trusted host.'
    : ssh.executionMode === 'remote-harness'
      ? ssh.ok
        ? `SSH (remote-harness): ${ssh.latencyMs} ms; remote ${ssh.remoteHarness?.harness ?? 'codex'} ${ssh.remoteHarness?.version ?? '-'} (${ssh.remoteHarness?.binaryPath ?? '-'})`
        : `SSH (remote-harness) failed: ${ssh.error || 'Check BatchMode authentication, remote directory, and remote codex CLI.'}`
      : ssh.ok
        ? `SSH: ${ssh.latencyMs} ms; reuse: ${ssh.reuse}`
        : 'SSH failed. Check BatchMode authentication and the remote directory.';
  const lines = [
    `Node ${node.version} | workspace-write prerequisites: ${ok ? 'passed' : 'not met'} (not a test run)`,
    ...harnesses.map(h => `${h.kind} ${h.version ?? '-'}: sandbox ${h.sandbox}; Skill ${h.skillInstalled ? 'found' : 'missing'}` +
      (h.detail ? '. ' + h.detail : '')),
    mcp.ok ? `MCP stdio: ${mcp.toolCount} tools (client registration not checked)` : 'MCP stdio failed. Check trifold mcp.',
    sshLine,
  ];
  if (harnesses.some(h => !h.skillInstalled)) {
    lines.push('Optional: trifold install-skill (Claude Code: add --dir .claude/skills/trifold).');
  }
  return lines.join('\n');
}

async function doctor(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { json: { type: 'boolean' }, ssh: string, 'remote-cwd': string, 'remote-mode': string },
  });
  const { ssh: sshTarget, 'remote-cwd': remoteCwd = '~', 'remote-mode': remoteMode } = values;
  if (remoteMode !== undefined) {
    if (sshTarget === undefined) throw new Error('--remote-mode requires --ssh');
    if (!isRemoteExecutionMode(remoteMode)) {
      throw new Error(`--remote-mode must be one of: ${REMOTE_EXECUTION_MODES.join(', ')}`);
    }
  }
  let ssh = null;
  const isRemoteHarness = remoteMode === 'remote-harness';
  if (sshTarget !== undefined) {
    const { testSshWorkspace } = await import(`../server/src/harnesses/ssh.${ext}`);
    const check = await testSshWorkspace(
      { sshTarget, remoteCwd, ...(isRemoteHarness ? { executionMode: 'remote-harness' } : {}) },
      { diagnoseReuse: !isRemoteHarness },
    );
    ssh = isRemoteHarness
      ? {
          ok: check.ok,
          executionMode: check.executionMode ?? 'remote-harness',
          latencyMs: check.latencyMs,
          ...(check.resolvedRemoteCwd && { resolvedRemoteCwd: check.resolvedRemoteCwd }),
          ...(check.remoteHarness && { remoteHarness: check.remoteHarness }),
          ...(check.error && { error: check.error }),
        }
      : { ok: check.ok, latencyMs: check.latencyMs, reuse: check.reuse };
  } else if (values['remote-cwd'] !== undefined) {
    throw new Error('--remote-cwd requires --ssh');
  }
  const harnesses = await Promise.all(HARNESSES.map(kind => checkHarness(kind, ssh !== null && !isRemoteHarness)));
  const ok = isRemoteHarness
    ? Boolean(ssh?.ok)
    : (!ssh || ssh.ok) && harnesses.some(h => h.sandbox === 'eligible');
  const report = { ok, node, harnesses, mcp: checkMcp(), ssh };
  console.log(values.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
  if (!ok) process.exitCode = 1;
}

function openBrowser(url) {
  const [program, ...args] = process.platform === 'darwin' ? ['open', url]
    : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : ['xdg-open', url];
  execFile(program, args, error => {
    if (error) console.warn(`[trifold] Could not open the browser. Visit ${url} manually.`);
  });
}

async function main([command, ...argv]) {
  if (['--help', '-h', 'help'].includes(command)) return console.log(usage);
  if (command === '--version' || command === '-v') return console.log(version);
  if (command === undefined || command === 'serve' || command.startsWith('-')) {
    const { values } = parseArgs({
      args: command?.startsWith('-') ? [command, ...argv] : argv,
      options: {
        host: string, port: string, 'data-dir': string, 'no-open': { type: 'boolean' },
        watch: { type: 'boolean' }, supervised: { type: 'boolean' },
      },
    });
    const supervised = Boolean(values.watch || values.supervised);
    const { listen } = await import(`../server/src/${supervised ? 'watch' : 'index'}.${ext}`);
    const url = await listen({
      host: values.host, port: values.port, dataDir: values['data-dir'],
      ...(supervised && { watch: Boolean(values.watch) }),
    });
    if (command !== 'serve' && !values['no-open']) openBrowser(url);
    return;
  }
  if (command === 'doctor') return doctor(argv);
  const { runOperatorCommand } = await import(`../server/src/cli/operator.${ext}`);
  if (await runOperatorCommand(command, argv)) return;
  if (command === 'install-skill') {
    const { values: { dir } } = parseArgs({ args: argv, options: { dir: string } });
    if (dir !== undefined && !dir.trim()) throw new Error('--dir requires a directory');
    const target = dir === undefined ? join(homedir(), '.agents', 'skills', 'trifold') : resolve(dir);
    mkdirSync(target, { recursive: true });
    const path = join(target, 'SKILL.md');
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Refusing to replace symbolic link: ' + path);
    }
    const temp = join(target, `.SKILL.md.${crypto.randomUUID()}.tmp`);
    copyFileSync(new URL('../skills/trifold/SKILL.md', import.meta.url), temp, constants.COPYFILE_EXCL);
    try {
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    return console.log(JSON.stringify({ path }));
  }
  if (command === 'mcp') {
    const { serveMcp } = await import(`../server/src/mcp/stdio-server.${ext}`);
    return serveMcp({ tools, callTool });
  }
  const name = 'trifold_' + (command === 'link' ? 'link_points' : command.replaceAll('-', '_'));
  const schema = tools.find(t => t.name === name)?.inputSchema;
  if (!schema) throw new Error(usage);
  const positional = command === 'link' ? ['fromPointId', 'toPointId'] : command === 'read-session' ? ['pointId'] : [];
  const flags = { goalId: 'goal', taskId: 'task', dependsOn: 'depends-on', insertBefore: 'insert-before',
    maxChars: 'max-chars', eventIndex: 'event-index', includeRaw: 'include-raw' };
  const options = {};
  const fields = {};
  for (const key of Object.keys(schema.properties)) {
    if (positional.includes(key)) continue;
    const flag = flags[key] || key;
    fields[flag] = key;
    options[flag] = { type: schema.properties[key].type === 'boolean' ? 'boolean' : 'string' };
  }
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
  if (positionals.length !== positional.length) throw new Error(usage);
  const args = Object.fromEntries(positional.map((key, i) => [key, positionals[i]]));
  for (const [flag, value] of Object.entries(values)) {
    const key = fields[flag];
    const type = schema.properties[key].type;
    if (type === 'integer') args[key] = Number(value);
    else if (type === 'array') {
      args[key] = value.split(['options', 'highlights'].includes(key) ? '|' : ',').map(v => v.trim()).filter(Boolean);
    } else args[key] = value;
  }
  console.log(JSON.stringify(await callTool(name, args), null, 2));
}

if (isMain) {
  try { await main(process.argv.slice(2)); }
  catch (err) {
    console.error('trifold:', err.message);
    process.exitCode = 1;
  }
}
