#!/usr/bin/env node
import { setTimeout as delay } from 'node:timers/promises';
import { execFile, execFileSync } from 'node:child_process';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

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
const { AUTO_SPAWNS, HARNESSES, parseAutoSpawnLimit, REASONING_EFFORTS, supportsSeparateEffort } = await import(`../shared/types.${ext}`);
const { version } = createRequire(import.meta.url)('../package.json');

const usage = `Usage: trifold [--host <host>] [--port <port>] [--data-dir <dir>] [--no-open]
  Start the local app and open a browser (default: http://127.0.0.1:4319).
  serve [same options] [--watch]  Start without opening a browser
  --watch  Reload backend changes after workers and planners finish
  --help | --version
  doctor [--json] [--ssh <target> [--remote-cwd <dir>]]  Check local setup; SSH is opt-in
  graph [--goal <id>]
  settings [--default-harness <kind>] [--default-effort <level>] [--harness <kind> --model <id|default>]
           [--permission-mode <mode>] [--max-auto-spawns <n>]  Show settings or set the default spawn limit for new Goals (${AUTO_SPAWNS.min}–${AUTO_SPAWNS.max}, initially ${AUTO_SPAWNS.default})
  status [--goal <id>]  Show active questions, failures, live runs, next wave and usage (unknown metrics are null)
  wait [--goal <id>] [--timeout <seconds>]  Wait for a question, failure, completion or idle (default 300s, exit 124)
  answer <pointId> [--goal <id>] --question <questionId> --answer <text> [--rerun] [--yes] [--force]
  run <pointId> [--goal <id>] [--mode auto|fresh|resume] [--effort <level>] [--force] [--yes]
  run-ready --goal <id> [--include-stale] [--yes]
  auto on|off --goal <id> [--yes]
  stop <pointId>
  create-goal --title <text> [--description <text>] [--cwd <path>] [--ssh <target> --remote-cwd <path>]
  apply --goal <id> --ops <JSON array or - for stdin>
  edit <id> [--title <text>] [--description <text>] [--archived true|false] [--cwd <path>] [--pinned true|false]
            [--max-auto-spawns <n>] [--prompt <text>] [--harness <kind>] [--model <id|default>] [--effort <level|default>]
  unlink <edgeId>
  move <pointId> [--target-goal <id>] [--target-task <id>]
  fork <pointId> [--title <text>] [--prompt <text>] [--harness <kind>] [--model <id|default>] [--effort <level|default>]
  delete <id> [--goal <id>] [--yes]  Refuses active runs
  Operator commands return JSON. run, run-ready, auto on and delete preview unless --yes.
  archive-task <taskId>  Hide a task from planning and ready waves without stopping live runs
  restore-task <taskId>  Return a task to the active graph
  read-session <pointId> [--level card|index|slice] [--from 0] [--limit 30] [--query '...']
                         [--max-chars N] [--event-index N] [--include-raw]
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
    reasoningEffort: { ...string, enum: REASONING_EFFORTS }, dependsOn: strings, insertBefore: strings,
  }, ['taskId', 'title', 'prompt']),
  tool('link_points', 'Link points: toPoint builds on fromPoint.', {
    goalId: string, fromPointId: string, toPointId: string,
  }, ['fromPointId', 'toPointId']),
  tool('ask_human', 'Pause the calling point for a human decision.', { question: string, options: strings }, ['question']),
  tool('commit', 'Commit a conclusion for the calling point.', {
    summary: string, artifacts: strings, highlights: strings,
  }, ['summary']),
];

async function request(path, body, method = body ? 'POST' : 'GET', signal = AbortSignal.timeout(30000)) {
  const base = (process.env.TRIFOLD_API_URL || 'http://127.0.0.1:4319').replace(/\/+$/, '');
  const response = await fetch(base + '/api/' + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function id(value) {
  if (!value || value === '.' || value === '..') throw new Error('Invalid identifier');
  return encodeURIComponent(value);
}

async function resolveGoal(args, caller, signal) {
  const explicit = args.goalId || process.env.TRIFOLD_GOAL_ID;
  if (explicit) return explicit;
  const { goals } = await request('goals', undefined, 'GET', signal);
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
    case 'trifold_commit':
    case 'trifold_ask_human': {
      if (!caller) throw new Error('TRIFOLD_POINT_ID is required');
      const runId = process.env.TRIFOLD_RUN_ID;
      if (!runId) throw new Error('TRIFOLD_RUN_ID is required');
      return request(`points/${id(caller)}/agent/${name === 'trifold_commit' ? 'commit' : 'ask-human'}`, { ...args, runId });
    }
    default: {
      const goal = id(await resolveGoal(args, caller));
      if (name === 'trifold_graph') return request(`goals/${goal}/graph`);
      const { goalId, ...body } = args;
      if (caller) body.callerPointId = caller;
      if (process.env.TRIFOLD_RUN_ID) body.runId = process.env.TRIFOLD_RUN_ID;
      return request(`goals/${goal}/${name === 'trifold_spawn_point' ? 'points' : 'edges'}`, body);
    }
  }
}

// Avoid model discovery (including 'agy models') and never print raw CLI diagnostics.
const exec = promisify(execFile);
async function checkHarness(kind, remote) {
  const {
    resolveHarnessBin, harnessPath, cliVersion, claudeSandboxError, cursorCliError, cursorSandboxError, dshVersionError,
  } = await import(`../server/src/harnesses/detect.${ext}`);
  const { isTrifoldSkillInstalled } = await import(`../server/src/core/context-compiler.${ext}`);
  const bin = resolveHarnessBin(kind);
  const skillInstalled = isTrifoldSkillInstalled(process.cwd(), undefined, kind);
  const probe = async (...args) => {
    try {
      const { stdout, stderr } = await exec(bin, args, {
        env: { ...process.env, PATH: harnessPath(bin) }, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
      });
      // The runner accepts version evidence only on stdout for Claude Code and DSH.
      return kind === 'claude' || kind === 'dsh' || (kind === 'cursor' && args[0] === '--help')
        ? stdout.trim() : stdout.trim() || stderr.trim();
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
  const lines = [
    `Node ${node.version} | workspace-write prerequisites: ${ok ? 'passed' : 'not met'} (not a test run)`,
    ...harnesses.map(h => `${h.kind} ${h.version ?? '-'}: sandbox ${h.sandbox}; Skill ${h.skillInstalled ? 'found' : 'missing'}` +
      (h.detail ? '. ' + h.detail : '')),
    mcp.ok ? `MCP stdio: ${mcp.toolCount} tools (client registration not checked)` : 'MCP stdio failed. Check trifold mcp.',
    !ssh ? 'SSH reuse: not checked. Use --ssh <target> to test a trusted host.'
      : ssh.ok ? `SSH: ${ssh.latencyMs} ms; reuse: ${ssh.reuse}`
      : 'SSH failed. Check BatchMode authentication and the remote directory.',
  ];
  if (harnesses.some(h => !h.skillInstalled)) {
    lines.push('Optional: trifold install-skill (Claude Code: add --dir .claude/skills/trifold).');
  }
  return lines.join('\n');
}

async function doctor(argv) {
  const { values } = parseArgs({ args: argv, options: { json: { type: 'boolean' }, ssh: string, 'remote-cwd': string } });
  const { ssh: sshTarget, 'remote-cwd': remoteCwd = '~' } = values;
  let ssh = null;
  if (sshTarget !== undefined) {
    const { testSshWorkspace } = await import(`../server/src/harnesses/ssh.${ext}`);
    const { ok, latencyMs, reuse } = await testSshWorkspace({ sshTarget, remoteCwd }, { diagnoseReuse: true });
    ssh = { ok, latencyMs, reuse };
  } else if (values['remote-cwd'] !== undefined) {
    throw new Error('--remote-cwd requires --ssh');
  }
  const harnesses = await Promise.all(HARNESSES.map(kind => checkHarness(kind, ssh !== null)));
  const ok = (!ssh || ssh.ok) && harnesses.some(h => h.sandbox === 'eligible');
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

const bool = { type: 'boolean' };
const pointFields = { title: string, prompt: string, harness: string, model: string, effort: string };
const operators = {
  status: [0, { goal: string }],
  wait: [0, { goal: string, timeout: string }],
  answer: [1, { goal: string, question: string, answer: string, rerun: bool, yes: bool, force: bool }],
  run: [1, { goal: string, mode: string, effort: string, force: bool, yes: bool }],
  'run-ready': [0, { goal: string, 'include-stale': bool, yes: bool }],
  auto: [1, { goal: string, yes: bool }],
  stop: [1, {}],
  'create-goal': [0, { title: string, description: string, cwd: string, ssh: string, 'remote-cwd': string }],
  apply: [0, { goal: string, ops: string }],
  edit: [1, { ...pointFields, description: string, cwd: string, archived: string, pinned: string, 'max-auto-spawns': string }],
  unlink: [1, {}],
  move: [1, { 'target-task': string, 'target-goal': string }],
  fork: [1, pointFields],
  delete: [1, { goal: string, yes: bool }],
  settings: [0, { 'max-auto-spawns': string, 'default-harness': string, 'default-effort': string,
    'permission-mode': string, model: string, harness: string }],
  'archive-task': [1, {}],
  'restore-task': [1, {}],
};

function spawnLimit(value) {
  const n = parseAutoSpawnLimit(value);
  if (value !== undefined && n === undefined) throw new Error(`--max-auto-spawns must be an integer from ${AUTO_SPAWNS.min} to ${AUTO_SPAWNS.max}`);
  return n;
}

function settingPatch(v) {
  const patch = { defaultHarness: v['default-harness'], defaultEffort: v['default-effort'],
    permissionMode: v['permission-mode'], maxAutoSpawns: spawnLimit(v['max-auto-spawns']) };
  if (v.model !== undefined || v.harness !== undefined) {
    if (!HARNESSES.includes(v.harness) || !v.model?.trim()) throw new Error('Specify --harness and --model together');
    patch.defaultModels = { [v.harness]: v.model === 'default' ? null : v.model };
  }
  return patch;
}

function editPatch(kind, v) {
  const patch = {};
  for (const [key, value] of Object.entries(v)) {
    if (key === 'title' || (kind !== 'points' && ['description', 'archived'].includes(key)) ||
        (kind === 'goals' && ['cwd', 'pinned', 'max-auto-spawns'].includes(key)) ||
        (kind === 'points' && Object.hasOwn(pointFields, key))) {
      if (key !== 'description' && !value.trim()) throw new Error('Empty --' + key);
      if (key === 'archived' || key === 'pinned') {
        if (!['true', 'false'].includes(value)) throw new Error('--' + key + ' expects true or false');
        patch[key] = value === 'true';
      } else if (key === 'max-auto-spawns') patch.maxAutoSpawns = spawnLimit(value);
      else if (key === 'effort') patch.reasoningEffort = value === 'default' ? null : value;
      else if (key === 'model') patch.model = value === 'default' ? null : value;
      else if (key === 'cwd') patch.cwd = resolve(value);
      else patch[key] = value;
    } else throw new Error('Invalid option for ' + kind + ': --' + key);
  }
  return patch;
}

async function waitForAttention(goalId, seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2147483) {
    throw new Error('--timeout expects positive whole seconds (max 2147483)');
  }
  const deadline = AbortSignal.timeout(seconds * 1000);
  let idle = false;
  try {
    const goal = 'goals/' + id(await resolveGoal({ goalId }, undefined, deadline));
    for (;;) {
      const result = await request(goal + '/status', undefined, 'GET', deadline);
      deadline.throwIfAborted();
      // A completion and the next dispatch can straddle two status reads.
      if (result.state !== 'running' && (result.state !== 'idle' || idle)) return result;
      idle = result.state === 'idle';
      await delay(500, undefined, { signal: deadline });
    }
  } catch (err) {
    if (!deadline.aborted) throw err;
    process.exitCode = 124;
    return { state: 'timeout' };
  }
}

// Keep compiled prompts and Run history out of previews, even when locating a Point across Goals.
async function inspectTarget(kind, target, selected) {
  const explicit = selected || process.env.TRIFOLD_GOAL_ID;
  if (kind === 'goals' && selected && selected !== target) throw new Error('Target and --goal do not match');
  const owner = kind === 'goals' ? target : explicit;
  const goals = owner ? [{ id: owner }] : (await request('goals')).goals;
  for (const goal of goals) {
    const status = await request('goals/' + id(goal.id) + '/status?inventory=true');
    if (kind === 'goals' || status[kind].some(item => item.id === target)) return status;
  }
  throw new Error('Target not found in Goal');
}

function runSummary({ id, pointId, harness, model, status }) {
  return { runId: id, pointId, harness, model, status };
}

async function operate(command, argv) {
  const [count, options] = operators[command];
  const { values: v, positionals } = parseArgs({ args: argv, options: { ...options, json: bool }, allowPositionals: true });
  delete v.json; // Operator output is always JSON.
  const [target] = positionals;
  if (positionals.length !== count || (count && !target.trim()) || (v.goal !== undefined && !v.goal.trim())) {
    throw new Error(usage);
  }
  if (command === 'wait') return waitForAttention(v.goal, Number(v.timeout ?? 300));
  if (command === 'status') return request('goals/' + id(await resolveGoal({ goalId: v.goal })) + '/status?usage=true');
  if (command === 'settings' && !Object.keys(v).length) return request('settings');
  if (process.env.TRIFOLD_POINT_ID || process.env.TRIFOLD_RUN_ID) throw new Error('Operator command unavailable inside a Point');
  if (command === 'settings') return request('settings', settingPatch(v), 'PATCH');
  if (command === 'archive-task' || command === 'restore-task') {
    return request('tasks/' + id(target), { archived: command === 'archive-task' }, 'PATCH');
  }
  if (command === 'create-goal') {
    if (!v.title?.trim() || Boolean(v.ssh) !== Boolean(v['remote-cwd'])) throw new Error(usage);
    return request('goals', { title: v.title, description: v.description, cwd: v.cwd ? resolve(v.cwd) : undefined,
      remote: v.ssh ? { sshTarget: v.ssh, remoteCwd: v['remote-cwd'] } : undefined });
  }
  if (['apply', 'auto', 'run-ready'].includes(command)) {
    const goal = 'goals/' + id(v.goal || process.env.TRIFOLD_GOAL_ID);
    if (command === 'apply') {
      if (!v.ops) throw new Error('Pass --ops with a JSON array or - for stdin');
      const ops = JSON.parse(v.ops === '-' ? readFileSync(0, 'utf8') : v.ops);
      const { snapshot, ...changes } = await request(goal + '/apply-patch', { ops });
      return changes;
    }
    if (command === 'auto' && target === 'off') return request(goal, { autoAdvance: false }, 'PATCH');
    if (command === 'auto' && target !== 'on') throw new Error('Expected auto on or off');
    const includeStale = v['include-stale'];
    const status = await request(goal + '/status' + (includeStale ? '?includeStale=true' : ''));
    if (command === 'auto' && status.archived) throw new Error('Restore the Goal before enabling auto-advance');
    const paused = command === 'auto' && status.failed.length > 0;
    if (!v.yes) return { preview: true, command, goalId: status.goalId, cwd: status.cwd, remote: status.remote,
      points: paused ? [] : status.candidates, paused, autoAdvance: command === 'auto' || status.autoAdvance };
    if (command === 'auto') return request(goal, { autoAdvance: true }, 'PATCH');
    const { startedRuns, skippedPointIds } = await request(goal + '/run-ready', { includeStale });
    return { startedRuns: startedRuns.map(runSummary), skippedPointIds };
  }
  if (command === 'unlink') return request('edges/' + id(target), undefined, 'DELETE');
  const kind = { g: 'goals', t: 'tasks', p: 'points' }[target[0]];
  if (!kind || target[1] !== '_' || (kind !== 'points' && !['edit', 'delete'].includes(command))) throw new Error(usage);
  const path = kind + '/' + id(target);
  if (command === 'stop') return request(path + '/stop', {});
  if (command === 'move') return request(path + '/move', { targetTaskId: v['target-task'], targetGoalId: v['target-goal'] });
  if (v.harness && !HARNESSES.includes(v.harness)) throw new Error('Invalid harness');
  if (command === 'fork') return request(path + '/fork', editPatch(kind, v));
  if (command === 'edit') {
    if (!Object.keys(v).length) throw new Error('Specify a field to edit');
    return request(path, editPatch(kind, v), 'PATCH');
  }
  const status = await inspectTarget(kind, target, v.goal);
  const { goalId, cwd, remote, autoAdvance } = status;
  const points = status.points.filter(p => kind === 'goals' || (kind === 'tasks' ? p.taskId : p.id) === target);
  const preview = { preview: true, command, goalId, target, cwd, remote, autoAdvance, points };
  if (command === 'answer') {
    if (!v.answer?.trim() || !v.question?.trim()) throw new Error('Pass --question from status and --answer');
    if (!status.questions.some(q => q.id === target && q.questionId === v.question)) {
      throw new Error('Question not active or changed; refresh status');
    }
    if ((v.rerun || autoAdvance) && !v.yes) return { ...preview, rerunPoint: !!v.rerun };
    const { point, run, staledPointIds } = await request(path + '/answer', {
      questionId: v.question, answer: v.answer, rerunPoint: !!v.rerun, force: v.force, allowAutoAdvance: !!v.yes,
    });
    return { pointId: point.id, status: point.status, staledPointIds, runId: run?.id };
  }
  if (command === 'delete') {
    if (!v.yes) return { ...preview, tasks: status.tasks.filter(t => kind === 'goals' || t.id === target) };
    return request(path + '?ifIdle=true', undefined, 'DELETE');
  }
  if (command !== 'run') throw new Error(usage);
  if (points[0].status === 'needs_human') throw new Error('Answer the human gate before running');
  const run = { mode: v.mode ?? 'auto', effort: v.effort, force: v.force };
  if (!['auto', 'fresh', 'resume'].includes(run.mode)) throw new Error('Invalid run mode');
  if (v.effort !== undefined && (!REASONING_EFFORTS.includes(v.effort) || !supportsSeparateEffort(points[0].harness))) {
    throw new Error('Invalid effort override for ' + points[0].harness);
  }
  if (!v.yes) return { ...preview, ...run };
  const { run: started } = await request(path + '/run', run);
  return runSummary(started);
}

async function main([command, ...argv]) {
  if (['--help', '-h', 'help'].includes(command)) return console.log(usage);
  if (command === '--version' || command === '-v') return console.log(version);
  if (command === undefined || command === 'serve' || command.startsWith('-')) {
    const { values } = parseArgs({
      args: command?.startsWith('-') ? [command, ...argv] : argv,
      options: { host: string, port: string, 'data-dir': string, 'no-open': { type: 'boolean' }, watch: { type: 'boolean' } },
    });
    const { listen } = await import(`../server/src/${values.watch ? 'watch' : 'index'}.${ext}`);
    const url = await listen({ host: values.host, port: values.port, dataDir: values['data-dir'] });
    if (command !== 'serve' && !values['no-open']) openBrowser(url);
    return;
  }
  if (command === 'doctor') return doctor(argv);
  if (Object.hasOwn(operators, command)) return console.log(JSON.stringify(await operate(command, argv), null, 2));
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
  const flags = { reasoningEffort: 'effort', goalId: 'goal', taskId: 'task', dependsOn: 'depends-on', insertBefore: 'insert-before',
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
