// Stub CLIs for mcp-selection.test.ts, plus the harmless MCP server that they all start.
//
// A stub decides what to start the way the real CLI does, then really starts one process per server. Each process logs
// its own name, so a test can tell what ran without reading any launch argument.
//   <dir>/state.json     what the user connected, and how the stub behaves
//   <dir>/started.jsonl  one row per MCP server process: { name, phase }
//   <dir>/calls.jsonl    one row per CLI process: { cli, phase, args }. DSH adds its patch file, that file's text, cwd and env.
// Phases: list (inventory), detect (models), check (before launch), fork (app-server or ACP), plan and run.
// DSH has version and dump instead: it prints the same profile for its models, the inventory and the check.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

if (require.main === module) {
  const [name, phase, log] = process.argv.slice(2);
  fs.appendFileSync(log, JSON.stringify({ name, phase }) + '\n');
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, params } = JSON.parse(line);
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: '1' },
    } }));
  });
}

const send = row => console.log(JSON.stringify(row));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };

/** Starts the server, waits until it answers `initialize`, then lets it go. */
const start = (dir, phase, name) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [__filename, name, phase, path.join(dir, 'started.jsonl')], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.once('error', reject);
  child.once('close', resolve);
  child.stdout.once('data', () => child.stdin.end());
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
});

const read = async () => { let text = ''; for await (const chunk of process.stdin) text += chunk; return text; };

/** `{"a@b"={x={enabled=false}}}` */
const inlineTable = text => JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|([\w-]+)(?=\s*=)|=/g,
  (_, quoted, bare) => quoted ?? (bare ? JSON.stringify(bare) : ':')));

/** Writes DSH's rows the way `--dump-config` does: keys in the order they were set, long text as a block. `{ js }` is an expression. */
const scalar = (value, pad) => {
  if (value?.js) return '!!js ' + value.js;
  if (typeof value !== 'string') return String(value);
  if (value.includes('\n') || value.length > 80) return (value.includes('\n') ? '|-' : '>-') + '\n' + value.split('\n').map(line => line && pad + line).join('\n');
  return /^[A-Za-z_][\w./-]*$/.test(value) && !/^(true|false|null|yes|no|on|off)$/i.test(value) ? value : "'" + value.replaceAll("'", "''") + "'";
};
const nested = value => value !== null && typeof value === 'object' && !value.js;
const yamlMap = (map, pad) => Object.entries(map).map(([key, value]) => pad + key + ':' + (
  Array.isArray(value) ? value.length ? '\n' + yamlList(value, pad + '  ') : ' []'
    : nested(value) ? '\n' + yamlMap(value, pad + '  ') : ' ' + scalar(value, pad + '  '))).join('\n');
const yamlList = (list, pad) => list.map(item => pad + '- ' + (nested(item) ? yamlMap(item, pad + '  ').slice(pad.length + 2) : scalar(item, pad + '  '))).join('\n');

module.exports = async (cli, dir) => {
  const args = process.argv.slice(2);
  const state = readJson(path.join(dir, 'state.json'))[cli];
  const log = (phase, more) => fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ cli, phase, args, ...more }) + '\n');
  const fail = message => { console.error(message); process.exit(1); };
  /** Inventory failures, and a gate that a test opens. */
  const inventory = async (phase = 'list', more) => {
    log(phase, more);
    fs.writeFileSync(path.join(dir, 'listing'), '');
    while (fs.existsSync(path.join(dir, 'hold-list'))) await sleep(20);
    if (state.listError) fail(state.listError);
  };
  const outcome = () => {
    const file = path.join(dir, 'next');
    const next = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'ok';
    fs.rmSync(file, { force: true });
    return next;
  };
  if (args.includes('--version')) {
    if (cli === 'dsh') log('version');
    return console.log(state.version);
  }
  return ({ claude, codex, dsh, agy, cursor })[cli]();

  async function dsh() {
    if (args.includes('--dump-config-schema')) { console.log('{}'); return process.exit(1); }
    const patchFile = args.includes('--patch') ? args[args.indexOf('--patch') + 1] : undefined;
    const patch = patchFile && fs.readFileSync(patchFile, 'utf8');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^DSH_/.test(key)));
    const seen = { patchFile, patch, cwd: process.cwd(), env };
    const rows = [...state.rows, ...(patch && state.added || [])];
    // As the real CLI does: a patch finds a row by its own id at any depth of groups, and the last one with that id wins.
    const byId = new Map();
    const mount = list => { for (const row of list) { if (row.id) byId.set(row.id, row); if (row.group === true) mount(row.config); } };
    mount(rows);
    for (const part of patch?.split(/^(?=- )/m) ?? []) {
      const [, id] = /^- id: (.+)$/m.exec(part) ?? [], [, disabled] = /^  disabled: (true|false)$/m.exec(part) ?? [];
      const row = id && byId.get(id.startsWith('"') ? JSON.parse(id) : id);
      if (row && disabled && !state.ignoreFlags) row.disabled = disabled === 'true';
    }
    if (args.includes('--dump-config')) {
      await inventory('dump', seen);
      if (state.silentDump === (patch ? 'patched' : 'plain')) return;
      return console.log('# == @deepseek-ai/dsh-base\n' + yamlList(rows, ''));
    }
    if (!args.includes('--json')) return process.exit(2);
    const input = await read();
    const phase = args[args.indexOf('--permission-mode') + 1] === 'read-only' ? 'plan' : 'run';
    log(phase, seen);
    // Services can also sit where no patch reaches, such as in a preset.
    const names = [];
    const walk = value => {
      if (!nested(value) || value.disabled === true) return;
      if (/dsh-(mcp-client|cua-mcp)$/.test(value.name)) names.push(value.config?.serverName?.js ? 'computed' : value.config?.serverName ?? value.id ?? 'unnamed');
      else if (/include$/.test(value.name)) names.push('example-included');
      else Object.values(value).forEach(walk);
    };
    walk(rows);
    await Promise.all(names.map(name => start(dir, phase, name)));
    const next = outcome();
    const sessionId = args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : 'dsh-' + process.pid;
    const text = phase === 'plan' || input.startsWith('Propose') ? JSON.stringify({ summary: 'plan', ops: [] }) : 'Done';
    send({ type: 'session', sessionId, cwd: process.cwd() });
    if (next !== 'ok') { send({ type: 'error', message: next }); return process.exit(1); }
    send({ type: 'text', text });
    send({ type: 'final', sessionId, reason: { kind: 'completed' }, text });
  }

  /** AGY and Cursor always start all they have. Neither can choose. */
  async function agy() {
    const startAll = phase => Promise.all(state.servers.map(({ name }) => start(dir, phase, name)));
    if (args[0] === 'models') return;
    if (args.includes('mcp') || args.includes('plugin')) return inventory();
    if (args.includes('acp')) {
      for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (method === 'initialize') send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } } });
        if (method === 'session/fork') {
          log('fork');
          await startAll('fork');
          send({ jsonrpc: '2.0', id, result: { sessionId: 'agy-fork-' + process.pid } });
        }
      }
      return;
    }
    log('run');
    await startAll('run');
    const id = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : 'agy-' + process.pid;
    send({ event: 'init', conversation_id: id, init: {} });
    send({ event: 'result', result: { status: 'SUCCESS', response: 'Done' } });
  }

  async function cursor() {
    if (args[0] === '--help') return console.log('Cursor Agent --print --output-format stream-json --sandbox --mode --resume');
    if (args[0] === 'models' || args[0] === 'acp') return;
    if (!args.includes('--print')) return inventory();
    await read();
    log('run');
    await Promise.all(state.servers.map(({ name }) => start(dir, 'run', name)));
    const session_id = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'cursor-' + process.pid;
    send({ type: 'system', subtype: 'init', session_id, model: 'stub' });
    send({ type: 'assistant', session_id, message: { content: [{ type: 'text', text: 'Done' }] } });
    send({ type: 'result', subtype: 'success', session_id, is_error: false, result: 'Done' });
  }

  async function claude() {
    if (args[0] === '--resume-session-at') fail("unknown option '--resume-session-at'");
    // The last --settings wins. Two of them would drop the sandbox or the selection.
    const settings = args.includes('--settings') ? JSON.parse(args[args.lastIndexOf('--settings') + 1]) : {};
    const user = readJson(path.join(process.env.HOME, '.claude/settings.json'));
    const project = Object.entries(readJson('.mcp.json')?.mcpServers ?? {})
      .filter(([name]) => !user?.disabledMcpjsonServers?.includes(name))
      .map(([name, { command, args = [], url }]) => ({ name, source: 'project',
        url: url?.replace(/\$\{(\w+)\}/g, (_, key) => user?.env?.[key] ?? process.env[key]), command: command && [command, ...args] }));
    const servers = [...project, ...state.servers];
    // https://code.claude.com/docs/en/managed-mcp: an allowlist serverName takes only letters, digits, - and _, so it
    // cannot name a connector or a plugin's server. A serverUrl entry makes every remote server match by address, and a
    // serverCommand entry makes every local one match by command. The denylist takes any name and wins.
    const matches = (entry, server) => entry.serverUrl !== undefined
      ? !!server.url && new RegExp('^' + entry.serverUrl.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(server.url)
      : entry.serverCommand !== undefined ? JSON.stringify(entry.serverCommand) === JSON.stringify(server.command)
        : entry.serverName === server.name;
    const allowed = server => {
      if (state.ignoreFlags) return true;
      if (args.includes('--strict-mcp-config')) return false;
      if (settings.disableClaudeAiConnectors && server.source === 'claudeai') return false;
      if (settings.deniedMcpServers?.some(entry => matches(entry, server))) return false;
      const list = settings.allowedMcpServers?.filter(entry => entry.serverName === undefined || /^[\w-]+$/.test(entry.serverName));
      if (!list) return true;
      const key = server.url ? 'serverUrl' : 'serverCommand';
      const strict = list.filter(entry => entry[key] !== undefined);
      return (strict.length ? strict : list.filter(entry => entry.serverName !== undefined)).some(entry => matches(entry, server));
    };
    const status = s => s.needsAuth ? 'needs-auth' : s.status ?? 'connected';
    const live = servers.filter(server => allowed(server) && status(server) === 'connected');
    const startAll = phase => Promise.all(live.map(server => start(dir, phase, server.name)));

    if (args.includes('mcp')) {
      await inventory();
      // The real command connects to every server to report its health.
      await startAll('list');
      console.log('Checking MCP server health…\n');
      for (const s of servers.filter(allowed)) {
        console.log(`${s.name}: ${s.url ? s.url + (s.source === 'claudeai' ? '' : ' (HTTP)') : s.command.join(' ')} - ${s.needsAuth ? '! Needs authentication' : '✔ Connected'}`);
      }
      return;
    }
    if (!args.includes('-p')) return process.exit(1);
    const input = await read();
    if (args.includes('--input-format')) {
      const detecting = input.includes('"initialize"');
      log(detecting ? 'detect' : 'check');
      if (!detecting) await startAll('check');
      return send({ type: 'control_response', response: { response: { effective: settings } } });
    }
    const planning = args.includes('--tools');
    log(planning ? 'plan' : 'run');
    await startAll(planning ? 'plan' : 'run');
    const blocked = servers.filter(server => !allowed(server));
    if (blocked.length) console.error('Warning: MCP server blocked by enterprise policy: ' + blocked.map(s => s.name).join(', '));
    const source = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
    const id = source && !args.includes('--fork-session') ? source : 'claude-' + process.pid;
    const transcripts = path.join(process.env.HOME, '.claude/projects/workspace');
    fs.mkdirSync(transcripts, { recursive: true });
    fs.writeFileSync(path.join(transcripts, id + '.jsonl'), '{}');
    send({ type: 'system', subtype: 'init', session_id: id, model: 'stub',
      mcp_servers: state.omitMcp ? undefined : servers.filter(allowed).map(s => ({ name: s.name, status: status(s), source: s.source })) });
    if (state.ignoreFlags) {
      // Long enough to be stopped as soon as the row above shows a server nobody chose.
      await sleep(3000);
      fs.writeFileSync(path.join(dir, 'worked'), '');
    }
    const next = outcome();
    if (next === 'silent') return;
    if (next !== 'ok') { send({ type: 'result', is_error: true, result: next }); return process.exit(1); }
    send({ type: 'result', is_error: false, result: planning ? JSON.stringify({ summary: 'plan', ops: [] }) : 'Done' });
  }

  /** The whole store, of which the account can use a few. Those come last. */
  async function appStore({ id, cursor, optedOut, apps = 0, bytes = 0, pages = 1, updates = 1, problem }) {
    const write = text => new Promise(resolve => process.stdout.write(text, resolve));
    // Stays although its input ends, so only being stopped ends it early. The limit is for a test that fails.
    const linger = () => sleep(30_000).then(() => process.exit());
    const text = 'SECRET-ADDRESS '.repeat(Math.ceil(bytes / 15)).slice(0, bytes);
    const all = [...Array.from({ length: apps }, (_, i) => ({ id: 'store_' + i, name: 'Example Store ' + i, description: text, isAccessible: false, isEnabled: true })),
      ...state.apps.map(app => ({ description: null, isEnabled: true, ...app }))];
    if (problem === 'endless') for (;;) await write('SECRET-ADDRESS '.repeat(70_000));
    if (problem === 'broken') { await write('{"id":' + id + ',"result":SECRET-ADDRESS\n'); return linger(); }
    if (!optedOut) for (let i = 0; i < updates; i++) await write(JSON.stringify({ method: 'app/list/updated', params: { data: all } }) + '\n');
    if (problem === 'exits') { console.error('SECRET-ADDRESS'); return process.exit(0); }
    const size = Math.ceil(all.length / pages), end = cursor + size;
    const answer = JSON.stringify({ id, result: { data: all.slice(cursor, end), nextCursor: end < all.length ? String(end) : null } });
    // Slow: half of the answer, then a gate that the test opens.
    await write(answer.slice(0, answer.length >> 1));
    fs.writeFileSync(path.join(dir, 'half-sent'), '');
    while (fs.existsSync(path.join(dir, 'hold-apps'))) await sleep(20);
    await write(answer.slice(answer.length >> 1) + '\n');
  }

  async function codex() {
    const rest = [], overrides = [];
    for (let i = 0; i < args.length; i++) args[i] === '-c' ? overrides.push(args[++i]) : rest.push(args[i]);
    if (rest[0] === 'app-server' && rest[1] === 'generate-json-schema') {
      const out = rest[rest.indexOf('--out') + 1];
      fs.mkdirSync(out, { recursive: true });
      return fs.writeFileSync(path.join(out, 'ClientRequest.json'), JSON.stringify({
        oneOf: [{ properties: { method: { enum: ['thread/fork'] } } }],
        definitions: { ThreadForkParams: { properties: { threadId: {}, lastTurnId: {}, excludeTurns: {} } } },
      }));
    }
    const projectFile = '.codex/config.toml';
    // In the home folder this is the user's own file, which state.json already covers.
    const project = process.cwd() !== process.env.HOME && fs.existsSync(projectFile)
      ? [...fs.readFileSync(projectFile, 'utf8').matchAll(/^\[mcp_servers\.([\w-]+)\]/gm)].map(match => ({ name: match[1] })) : [];
    const direct = [...state.servers.filter(s => !s.plugin), ...project];
    // One entry per name: the user's or the project's own configuration covers a plugin's server of the same name.
    const servers = new Map([...state.servers.filter(s => s.plugin), ...direct].map(s => [s.name, { enabled: true, ...s }]));
    const apps = {};
    for (const override of overrides) {
      const [, key, value] = /^([^=]+)=([^]*)$/.exec(override);
      const server = /^mcp_servers\.(?:"([^"]+)"|([\w-]+))\.enabled$/.exec(key);
      const app = /^apps\.(?:"([^"]+)"|([\w-]+))\.enabled$/.exec(key);
      if (server) {
        const name = server[1] ?? server[2];
        // The real CLI reads this as a new server without a command, and refuses to start.
        if (!direct.some(s => s.name === name)) fail(`Error: invalid transport in \`mcp_servers.${name}\``);
        if (!state.ignoreFlags) servers.get(name).enabled = value === 'true';
      } else if (key === 'plugins') {
        for (const [plugin, { mcp_servers = {} }] of Object.entries(inlineTable(value))) {
          for (const [name, { enabled }] of Object.entries(mcp_servers)) {
            const target = servers.get(name);
            if (target?.plugin === plugin && !state.ignoreFlags) target.enabled = enabled;
          }
        }
      } else if (app) {
        if (!state.ignoreFlags) apps[app[1] ?? app[2]] = value === 'true';
      } else if (/^(mcp_servers|plugins|apps)/.test(key)) fail('Error: unsupported override ' + key);
    }
    const startAll = phase => Promise.all([
      ...[...servers.values()].filter(s => s.enabled).map(s => start(dir, phase, s.name)),
      ...state.apps.filter(a => a.isAccessible && (apps[a.id] ?? apps._default ?? true)).map(a => start(dir, phase, 'app:' + a.id)),
    ]);
    const sessions = path.join(process.env.CODEX_HOME || path.join(process.env.HOME, '.codex'), 'sessions/2026/12/14');
    const rollout = id => path.join(sessions, `rollout-2026-12-14T00-00-00-${id}.jsonl`);
    const row = payload => JSON.stringify({ type: 'event_msg', payload }) + '\n';
    const meta = id => JSON.stringify({ type: 'session_meta', payload: { id, cwd: process.cwd() } }) + '\n';

    if (rest[0] === 'mcp') {
      await inventory();
      return console.log(JSON.stringify([...servers.values()].map(s => ({
        name: s.name, enabled: s.enabled, disabled_reason: null, auth_status: 'unsupported', startup_timeout_sec: null, tool_timeout_sec: null,
        transport: { type: 'stdio', command: 'node', args: ['--key', 'SECRET-ADDRESS'], env: null, env_vars: [], cwd: null },
      })), null, 2));
    }
    if (rest[0] === 'app-server') {
      if (!args.includes('--stdio')) fail('expected --stdio');
      fs.writeFileSync(path.join(dir, 'app-server.pid'), String(process.pid));
      process.stdout.on('error', () => process.exit());
      let optedOut = false;
      for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') {
          optedOut = params?.capabilities?.optOutNotificationMethods?.includes('app/list/updated') && !state.list?.ignoresOptOut;
          send({ id, result: { userAgent: 'stub' } });
        }
        if (method === 'app/list' && state.list) {
          log('list');
          await appStore({ id, cursor: Number(params?.cursor ?? 0), optedOut, ...state.list });
        } else if (method === 'app/list') {
          log('list');
          const from = Number(params?.cursor ?? 0);
          send({ id, result: {
            data: state.apps.slice(from, from + 1).map(app => ({ description: null, installUrl: 'https://apps.example.com/?key=SECRET-ADDRESS', isEnabled: true, ...app })),
            nextCursor: from + 1 < state.apps.length ? String(from + 1) : null,
          } });
        }
        if (method === 'thread/fork') {
          log('fork');
          await startAll('fork');
          const fork = 'fork-' + process.pid;
          const [kept] = fs.readFileSync(rollout(params.threadId), 'utf8').split(row({ type: 'task_complete', turn_id: params.lastTurnId }));
          fs.writeFileSync(rollout(fork), meta(fork) + kept + row({ type: 'task_complete', turn_id: params.lastTurnId }));
          send({ id, result: { thread: { id: fork } } });
        }
      }
      return;
    }
    if (rest[0] !== 'exec') return process.exit(1);
    await read();
    const planning = args.includes('--ephemeral');
    log(planning ? 'plan' : 'run');
    await startAll(planning ? 'plan' : 'run');
    if (planning) return send({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ summary: 'plan', ops: [] }) } });
    const id = rest[1] === 'resume' ? rest.at(-2) : 'codex-' + process.pid;
    send({ type: 'thread.started', thread_id: id });
    const next = outcome();
    if (next === 'silent') return console.error('nothing to say');
    if (next !== 'ok') { send({ type: 'turn.failed', error: { message: next } }); return process.exit(1); }
    fs.mkdirSync(sessions, { recursive: true });
    const turn_id = 'turn-' + process.pid;
    fs.appendFileSync(rollout(id), (fs.existsSync(rollout(id)) ? '' : meta(id)) + row({ type: 'task_started', turn_id })
      + row({ type: 'user_message', message: 'Ask' }) + row({ type: 'agent_message', message: 'Done' })
      + row({ type: 'token_count', info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } } })
      + row({ type: 'task_complete', turn_id }));
    send({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } });
    send({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 1 } });
  }
};
