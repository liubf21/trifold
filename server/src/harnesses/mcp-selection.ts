import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { McpHarness, McpSelection, McpService } from '../../../shared/types.ts';
import { ACP_CLIENT_INFO, codexHome, resolveHarnessBin, runCli } from './detect.ts';

const listClaude = ['mcp', 'list'];
const listCodex = ['mcp', 'list', '--json'];
const timeout = 45_000;

function service(type: McpService['type'], name: string, connected: boolean, key = name): McpService {
  if (typeof name !== 'string' || !name.trim() || /[\x00-\x1f]|:\/\//.test(name)) throw new Error('Invalid MCP name');
  const id = type + ':' + encodeURIComponent(key).replace(/[!'()*~]/g, c => '%' + c.charCodeAt(0).toString(16));
  return { id, name, type, connected };
}

type ClaudeMatch = { serverUrl: string } | { serverCommand: string[] } | { serverName: string };
export type ClaudeRules = Record<string, { name: string; match: ClaudeMatch | null }>;

function claudeUrl(address: string) {
  const url = new URL(address);
  // Match the separator literally so a query cannot broaden the allowlist to sibling paths.
  const suffix = url.search ? '?*' : url.hash ? '#*' : '';
  url.username = url.password = url.search = url.hash = '';
  if (!/^https?:$/.test(url.protocol) || url.href.includes('*')) throw new Error('Invalid MCP URL');
  const bareHost = !address.split(/[?#]/, 1)[0].endsWith('/') && url.pathname === '/';
  return { serverUrl: (bareHost ? url.origin : url.href) + suffix };
}

function claudeMatch(name: string, transport: string): ClaudeMatch {
  if (/^https?:\/\//i.test(transport)) return claudeUrl(transport);
  // Withhold commands carrying URLs, inline assignments or credential flags. Simple names still work.
  if (/:\/\/|=|(?:auth(?:orization)?|bearer|cookie|credential|header|key|password|passwd|secret|token)s?(?:[\s:]|$)|\s-H\s/i.test(transport)) {
    return { serverName: name };
  }
  // shortcut: the CLI displays a joined command. Use structured argv if it starts publishing it.
  return { serverCommand: transport.split(/\s+/) };
}

function claudeServers(output: string) {
  const servers: McpService[] = [];
  const rules: ClaudeRules = {};
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim() || /^(Checking MCP server health|No MCP servers configured)/.test(line)) continue;
    const match = /^(.+?): (.+) - (.+)$/.exec(line);
    if (!match) throw new Error('Invalid Claude MCP list');
    const [, name, transport, status] = match;
    const type = name.startsWith('claude.ai ') ? 'connector' : name.startsWith('plugin:') ? 'plugin' : 'server';
    const item = service(type, name, /\bConnected\b/.test(status));
    servers.push(item);
    rules[item.id] = { name, match: claudeMatch(name, transport.replace(/ \((HTTP|SSE)\)$/i, '')) };
  }
  if (!output) throw new Error('Empty Claude MCP list');
  return { servers, rules };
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

export async function readMcpServices(harness: McpHarness) {
  const bin = resolveHarnessBin(harness);
  if (!bin) throw new Error(harness + ' executable not found');
  let phase = 'MCP list';
  try {
    const output = await runCli(bin, harness === 'claude' ? listClaude : listCodex, timeout, { cwd: homedir(), stdoutOnly: true });
    const { servers, rules } = harness === 'claude'
      ? claudeServers(output)
      : { servers: codexServers(output, codexConfig()), rules: undefined };
    if (harness === 'codex') {
      phase = 'app list';
      servers.push(...await codexApps(bin));
    }
    if (new Set(servers.map(s => s.id)).size !== servers.length) throw new Error();
    return { servers, rules };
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
  claudeSelected?: { name: string; ambiguousCommand: boolean }[];
  claudeSettings?: object;
}

class McpConfigurationError extends Error {}

function projectClaudeUrl(url: string, env: NodeJS.ProcessEnv) {
  const expanded = url.replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (_: string, key: string, fallback?: string) => {
    const value = env[key] ?? fallback;
    if (value === undefined) throw new McpConfigurationError('Missing environment variable in a project MCP URL. Check .mcp.json and the worker environment.');
    return value;
  });
  if (expanded.includes('${')) throw new McpConfigurationError('Invalid environment variable in a project MCP URL. Check .mcp.json.');
  return claudeUrl(expanded);
}

type LaunchRule = ClaudeMatch | { projectUrl: string };

function projectClaudeRules(cwd: string) {
  const project = new Map<string, LaunchRule>();
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const path = join(dir, '.mcp.json');
    if (existsSync(path)) {
      const servers = JSON.parse(readFileSync(path, 'utf8')).mcpServers ?? {};
      for (const name of Object.keys(servers)) {
        if (project.has(name)) continue;
        const { url, command, args = [] } = servers[name];
        if (typeof url === 'string' && url) {
          project.set(name, { projectUrl: url });
        } else if (typeof command === 'string' && Array.isArray(args) && args.every(arg => typeof arg === 'string')) {
          project.set(name, { serverCommand: [command, ...args] });
        } else throw new Error('Invalid project MCP server');
      }
    }
    if (existsSync(join(dir, '.git')) || dir === dirname(dir) || dir === homedir()) break;
  }
  return project;
}

function claudeLaunch(choice: Exclude<McpSelection, 'all'>, cwd: string, env: NodeJS.ProcessEnv, readRules?: () => ClaudeRules): McpLaunch {
  if (choice === 'none' || !choice.length) return { flags: ['--strict-mcp-config'], names: [] };
  const rules = readRules?.() ?? {};
  const keep = projectClaudeRules(cwd);
  for (const id of choice) {
    if (!Object.hasOwn(rules, id)) throw new Error('Missing Claude MCP rule');
    const { name, match } = rules[id];
    if (match !== null) keep.set(name, match);
  }

  // A connector or plugin name cannot be a serverName. Once matching by URL or command,
  // Claude requires that form for every server of the same transport, even project servers.
  const simple = /^[\w-]+$/;
  const transport = (match: LaunchRule) => 'serverUrl' in match || 'projectUrl' in match ? 'url' : 'command';
  const strict = new Set([...keep].filter(([name]) => !simple.test(name)).map(([, match]) => transport(match)));
  const claudeSelected = choice.map(id => {
    const { name, match } = rules[id];
    const ambiguousCommand = strict.has('command') && match !== null && 'serverCommand' in match && match.serverCommand.length > 1;
    return { name, ambiguousCommand };
  });
  if (!keep.size) return { flags: ['--strict-mcp-config'], names: [], claudeSelected };

  const allowedMcpServers = [...keep].map(([name, match]) => {
    if (!strict.has(transport(match))) return { serverName: name };
    if ('projectUrl' in match) return projectClaudeUrl(match.projectUrl, env);
    if ('serverName' in match) {
      throw new McpConfigurationError('Claude MCP requires exact commands for this combination. A command contains a URL or sensitive arguments. Select the local service and plugin separately.');
    }
    return match;
  });
  // Deny known aliases too: two accounts can share the same sanitized address or command.
  const deniedMcpServers = Object.values(rules).filter(s => !keep.has(s.name)).map(s => ({ serverName: s.name }));
  return { flags: [], names: [...keep.keys()], claudeSelected, claudeSettings: { allowedMcpServers, deniedMcpServers } };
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
  harness: McpHarness, choice: Exclude<McpSelection, 'all'>, cwd: string, probe: Probe, env: NodeJS.ProcessEnv, readRules?: () => ClaudeRules,
) {
  const output = await probe(['--version']);
  const minimum = harness === 'claude' ? '2.1.358' : '0.180.0';
  const format = harness === 'claude' ? /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/ : /^codex-cli (\d+\.\d+\.\d+)$/;
  const version = format.exec(output)?.[1];
  if (!version || version.localeCompare(minimum, 'en', { numeric: true }) < 0) {
    throw new Error('MCP selection requires ' + harness + ' version ' + minimum + ' or later (stable releases only).');
  }
  try {
    return harness === 'claude' ? claudeLaunch(choice, cwd, env, readRules) : await codexLaunch(choice, cwd, probe);
  } catch (error) {
    if (error instanceof McpConfigurationError) throw error;
    throw new Error('Could not verify the ' + harness + ' MCP selection. Check the CLI configuration and refresh the service list.');
  }
}
