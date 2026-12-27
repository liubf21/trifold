// Stub Claude Code and Codex for mcp-selection.test.ts, plus the harmless MCP server that both start.
//
// A stub decides what to start the way the real CLI does, then really starts one process per server. Each process logs
// its own name, so a test can tell what ran without reading any launch argument.
//   <dir>/state.json     what the user connected, and how the stub behaves
//   <dir>/started.jsonl  one row per MCP server process: { name, phase }
//   <dir>/calls.jsonl    one row per CLI process: { cli, phase, args }
// Phases: list (inventory), detect (models), check (before launch), fork (app-server), plan and run.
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

module.exports = async (cli, dir) => {
  const args = process.argv.slice(2);
  const state = readJson(path.join(dir, 'state.json'))[cli];
  const log = phase => fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ cli, phase, args }) + '\n');
  const fail = message => { console.error(message); process.exit(1); };
  /** Inventory failures, and a gate that a test opens. */
  const inventory = async () => {
    log('list');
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
  if (args.includes('--version')) return console.log(state.version);
  return (cli === 'claude' ? claude : codex)();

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
    const project = fs.existsSync(projectFile)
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
      for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { userAgent: 'stub' } });
        if (method === 'app/list') {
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
