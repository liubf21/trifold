import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { McpCatalog, McpHarness, McpSelection, McpService } from '../../../shared/types.ts';
import { ACP_CLIENT_INFO, codexHome, resolveHarnessBin, runCli } from './detect.ts';

const listClaude = ['mcp', 'list'];
const listCodex = ['mcp', 'list', '--json'];
const timeout = 45_000;

function service(type: McpService['type'], name: string, connected: boolean, key = name): McpService {
  if (typeof name !== 'string' || !name.trim() || /[\x00-\x1f]|:\/\//.test(name)) throw new Error('Invalid MCP name');
  const id = type + ':' + encodeURIComponent(key).replace(/[!'()*~]/g, c => '%' + c.charCodeAt(0).toString(16));
  return { id, name, type, connected };
}

function claudeServers(output: string) {
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim() || /^(Checking MCP server health|No MCP servers configured)/.test(line)) continue;
    const match = /^(.+?): (.+) - (.+)$/.exec(line);
    if (!match) throw new Error('Invalid Claude MCP list');
    const [, name, transport, status] = match;
    const type = name.startsWith('claude.ai ') ? 'connector' : name.startsWith('plugin:') ? 'plugin' : 'server';
    rows.push({ ...service(type, name, /\bConnected\b/.test(status)), transport: transport.replace(/ \((HTTP|SSE)\)$/i, '') });
  }
  if (!output) throw new Error('Empty Claude MCP list');
  return rows;
}

// Read only table keys. The effective list, including plugins, comes from the CLI.
function codexConfig(cwd?: string) {
  const direct = new Set<string>(), project = new Set<string>(), plugins = new Set<string>(), apps = new Set<string>();
  const user = resolve(codexHome(), 'config.toml');
  function read(path: string, names: Set<string>) {
    if (!existsSync(path)) return;
    const tables = /^\s*\[\s*(mcp_servers|plugins|apps)\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*[.\]]/gm;
    for (const [, kind, quoted, literal, bare] of readFileSync(path, 'utf8').matchAll(tables)) {
      (kind === 'plugins' ? plugins : kind === 'apps' ? apps : names).add(quoted ?? literal ?? bare);
    }
  }
  read(user, direct);
  if (cwd) {
    for (let dir = resolve(cwd); ; dir = dirname(dir)) {
      const path = join(dir, '.codex', 'config.toml');
      if (path !== user) read(path, project);
      if (existsSync(join(dir, '.git')) || dir === dirname(dir) || dir === homedir()) break;
    }
  }
  return { direct, project, plugins, apps };
}

function codexServers(output: string, config: ReturnType<typeof codexConfig>) {
  const list = JSON.parse(output);
  if (!Array.isArray(list)) throw new Error('Invalid Codex MCP list');
  if (new Set(list.map(s => s.name)).size !== list.length) throw new Error('Ambiguous MCP list');
  return list.map(({ name, enabled }) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid MCP state');
    return service(config.direct.has(name) || config.project.has(name) ? 'server' : 'plugin', name, enabled);
  });
}

async function codexApps(bin: string) {
  const apps: McpService[] = [];
  let complete = false;
  await runCli(bin, ['app-server', '--stdio'], timeout, { cwd: homedir(), input: child => {
    let id = 1;
    const send = (method: string, params?: object) => child.stdin!.write(JSON.stringify({
      jsonrpc: '2.0', id: method === 'initialized' ? undefined : id, method, params,
    }) + '\n');
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', line => {
      try {
        const msg = JSON.parse(line);
        if (msg.method || msg.id !== id || complete) return;
        if (!msg.result || msg.error) throw new Error();
        if (id === 1) send('initialized');
        else {
          for (const app of msg.result.data) {
            if (!app.isAccessible) continue;
            if (typeof app.id !== 'string' || !/^[\w-]+$/.test(app.id) || app.id === '_default') throw new Error();
            apps.push(service('connector', app.name, app.isEnabled !== false, app.id));
          }
          if (!msg.result.nextCursor) {
            complete = true;
            child.stdin!.end();
            return;
          }
        }
        id++;
        send('app/list', { cursor: msg.result.nextCursor ?? null });
      } catch {
        lines.close();
        child.stdin!.end();
      }
    });
    send('initialize', { clientInfo: ACP_CLIENT_INFO, capabilities: {} });
  } });
  if (!complete) throw new Error('Incomplete app list');
  return apps;
}

export async function readMcpServices(harness: McpHarness): Promise<McpService[]> {
  const bin = resolveHarnessBin(harness);
  if (!bin) throw new Error(harness + ' executable not found');
  let phase = 'MCP list';
  try {
    const output = await runCli(bin, harness === 'claude' ? listClaude : listCodex, timeout, { cwd: homedir(), stdoutOnly: true });
    const servers = harness === 'claude'
      ? claudeServers(output).map(({ transport, ...item }) => item)
      : codexServers(output, codexConfig());
    if (harness === 'codex') {
      phase = 'app list';
      servers.push(...await codexApps(bin));
    }
    if (new Set(servers.map(s => s.id)).size !== servers.length) throw new Error();
    return servers;
  } catch (error) {
    // CLI diagnostics and JSON parse errors may contain credentials.
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code !== undefined ? 'exit ' + code : (error as Error).message === 'CLI probe timed out' ? 'timeout' : 'invalid response';
    throw new Error(harness + ' ' + phase + ': ' + reason);
  }
}

type Probe = (flags: string[]) => Promise<string>;
export interface McpLaunch {
  flags: string[];
  names: string[];
  claudeSettings?: object;
}

function projectClaudeNames(cwd: string) {
  const names = new Set<string>();
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const path = join(dir, '.mcp.json');
    if (existsSync(path)) {
      for (const name of Object.keys(JSON.parse(readFileSync(path, 'utf8')).mcpServers ?? {})) names.add(name);
    }
    if (existsSync(join(dir, '.git')) || dir === dirname(dir) || dir === homedir()) break;
  }
  return names;
}

async function claudeLaunch(
  choice: Exclude<McpSelection, 'all'>, cwd: string, probe: Probe, catalog?: () => McpCatalog,
): Promise<McpLaunch> {
  const none = { flags: ['--strict-mcp-config'], names: [] };
  if (choice === 'none' || !choice.length) return none;
  const project = projectClaudeNames(cwd);
  const simple = /^server:[\w-]+$/;
  if (choice.every(id => simple.test(id)) && [...project].every(name => /^[\w-]+$/.test(name))) {
    const names = [...new Set([...project, ...choice.map(id => id.slice('server:'.length))])];
    return { flags: [], names, claudeSettings: { allowedMcpServers: names.map(serverName => ({ serverName })) } };
  }

  // A connector or plugin name cannot be a serverName. Once matching by URL or command,
  // Claude requires that form for every server of the same transport, even project servers.
  // 'mcp list' checks health too. Exclude known unselected services even during discovery.
  const blocked = catalog?.().servers.filter(s => !choice.includes(s.id) && !project.has(s.name)) ?? [];
  const deniedMcpServers = blocked.map(s => ({ serverName: s.name }));
  const rows = claudeServers(await probe(['--settings', JSON.stringify({ deniedMcpServers }), ...listClaude]));
  const keep = rows.filter(s => choice.includes(s.id) || project.has(s.name));
  if (!keep.length) return none;
  const remote = (s: typeof keep[number]) => /^https?:\/\//i.test(s.transport);
  const byTransport = new Set(keep.filter(s => !/^[\w-]+$/.test(s.name)).map(remote));
  const allowedMcpServers = keep.map(s => {
    if (!byTransport.has(remote(s))) return { serverName: s.name };
    const { transport } = s;
    if (remote(s)) {
      if (transport.includes('*')) throw new Error('Wildcard URL');
      return { serverUrl: transport };
    }
    // shortcut: the CLI displays a joined command. Use structured argv if it starts publishing it.
    return { serverCommand: transport.split(/\s+/) };
  });
  // An endpoint may serve two different accounts. Deny takes precedence over allow.
  for (const s of rows) {
    if (!keep.includes(s) && keep.some(k => k.transport === s.transport)) deniedMcpServers.push({ serverName: s.name });
  }
  return { flags: [], names: keep.map(s => s.name), claudeSettings: { allowedMcpServers, deniedMcpServers } };
}

async function codexLaunch(choice: Exclude<McpSelection, 'all'>, cwd: string, probe: Probe): Promise<McpLaunch> {
  const selected = new Set(choice === 'none' ? [] : choice);
  const config = codexConfig(cwd);
  const servers = codexServers(await probe(listCodex), config);
  const flags = ['-c', 'apps._default.enabled=false'];
  // An explicit app setting overrides the CLI's default.
  for (const app of config.apps) {
    if (app === '_default' || selected.has('connector:' + app)) continue;
    if (!/^[\w-]+$/.test(app)) throw new Error('Invalid app key');
    flags.push('-c', 'apps.' + app + '.enabled=false');
  }
  for (const id of selected) {
    const app = /^connector:([\w-]+)$/.exec(id)?.[1];
    if (app && app !== '_default') flags.push('-c', 'apps.' + app + '.enabled=true');
  }
  const names: string[] = [], pluginRules: string[] = [];
  for (const s of servers) {
    if (!s.connected) continue;
    if (selected.has(s.id) || (selected.size && config.project.has(s.name))) names.push(s.name);
    else if (s.type === 'plugin') pluginRules.push(JSON.stringify(s.name) + '={enabled=false}');
    else {
      if (!/^[\w-]+$/.test(s.name)) throw new Error('Invalid server key');
      flags.push('-c', 'mcp_servers.' + s.name + '.enabled=false');
    }
  }
  if (pluginRules.length && config.plugins.size) {
    const rules = [...config.plugins].map(key => JSON.stringify(key) + '={mcp_servers={' + pluginRules.join(',') + '}}');
    flags.push('-c', 'plugins={' + rules.join(',') + '}');
  }
  const actual = codexServers(await probe([...flags, ...listCodex]), config).filter(s => s.connected);
  if (actual.length !== names.length || actual.some(s => !names.includes(s.name))) {
    throw new Error('MCP list disagrees with the selection');
  }
  return { flags, names };
}

export async function prepareMcp(
  harness: McpHarness, choice: Exclude<McpSelection, 'all'>, cwd: string, probe: Probe, catalog?: () => McpCatalog,
) {
  const version = await probe(['--version']);
  const expected = harness === 'claude' ? '2.1.358' : '0.180.0';
  const verified = harness === 'claude'
    ? version === expected || version === expected + ' (Claude Code)'
    : version === 'codex-cli ' + expected;
  if (!verified) throw new Error('MCP selection requires a verified ' + harness + ' version (' + expected + ').');
  try {
    return harness === 'claude' ? await claudeLaunch(choice, cwd, probe, catalog) : await codexLaunch(choice, cwd, probe);
  } catch {
    throw new Error('Could not verify the ' + harness + ' MCP selection. Check the CLI configuration and refresh the service list.');
  }
}
