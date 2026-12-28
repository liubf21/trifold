import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { McpCatalog, McpHarness, McpSelection, McpService } from '../../../shared/types.ts';
import { ACP_CLIENT_INFO, codexHome, dshVersionError, resolveHarnessBin, runCli } from './detect.ts';

const listClaude = ['mcp', 'list'];
const listCodex = ['mcp', 'list', '--json'];
const dshProfile = ['--profile', 'headless'];
const dumpDsh = [...dshProfile, '--dump-config'];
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
  await runCli(bin, ['app-server', '--stdio'], 180_000, { cwd: homedir(), input: (child, abort) => {
    let id = 1;
    const send = (method: string, params?: object) => child.stdin!.write(JSON.stringify({
      jsonrpc: '2.0', id: method === 'initialized' ? undefined : id, method, params,
    }) + '\n');
    let bytes = 0;
    child.stdout!.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 64 * 1024 * 1024) abort(new McpConfigurationError('output too large (64 MB limit)'));
    });
    const lines = createInterface({ input: child.stdout! });
    lines.on('error', abort);
    lines.on('line', line => {
      try {
        const msg = JSON.parse(line);
        if (msg.method || complete) return;
        if (msg.id !== id || !msg.result || msg.error) throw new Error();
        if (id === 1) send('initialized');
        else {
          if (!Array.isArray(msg.result.data)) throw new Error();
          for (const app of msg.result.data) {
            if (typeof app.isAccessible !== 'boolean') throw new Error();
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
        abort(new McpConfigurationError('invalid app list response'));
      }
    });
    send('initialize', { clientInfo: ACP_CLIENT_INFO, capabilities: { optOutNotificationMethods: ['app/list/updated'] } });
  } });
  if (!complete) throw new McpConfigurationError('incomplete app list');
  return apps;
}

export async function readMcpServices(harness: McpHarness) {
  const bin = resolveHarnessBin(harness);
  if (!bin) throw new Error(harness + ' executable not found');
  let phase = 'MCP list';
  try {
    const list = (flags: string[]) => runCli(bin, flags, timeout, { cwd: homedir(), stdoutOnly: true });
    let servers: McpService[], rules: ClaudeRules | undefined;
    switch (harness) {
      case 'claude':
        ({ servers, rules } = claudeServers(await list(listClaude)));
        break;
      case 'codex':
        servers = codexServers(await list(listCodex), codexConfig());
        phase = 'app list';
        servers.push(...await codexApps(bin));
        break;
      case 'dsh':
        servers = [...dshServers(await list(dumpDsh)).values()];
        break;
      default: throw new Error('Unsupported MCP harness');
    }
    if (new Set(servers.map(s => s.id)).size !== servers.length) throw new Error();
    return { servers, rules };
  } catch (error) {
    // CLI diagnostics and JSON parse errors may contain credentials.
    const code = (error as NodeJS.ErrnoException).code;
    const reason = error instanceof McpConfigurationError ? error.message
      : code !== undefined ? 'exit ' + code
      : (error as Error).message === 'CLI probe timed out' ? 'timeout' : 'invalid response';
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

// Read only the row layout emitted by --dump-config. Never evaluate !!js or echo profile data.
function dshServers(output: string) {
  const servers = new Map<string, McpService>();
  const names = new Set<string>();
  const ids = new Set<string>();
  const lines: { indent: number; item: boolean; key: string; value: string }[] = [];
  const unchecked = new Set<number>();
  let block = -1;
  for (const raw of output.split(/\r?\n/)) {
    const text = raw.trim();
    const indent = raw.length - raw.trimStart().length;
    if (!text || text.startsWith('#') || (block >= 0 && indent > block)) continue;
    const item = text.startsWith('- ');
    const [, key, value = ''] = /^([\w-]+):(?:\s+(.*))?$/.exec(item ? text.slice(2) : text) ?? [];
    block = /^[|>][+-]?\d?$/.test(value || (item ? text.slice(2) : '')) ? indent + (item && key ? 2 : 0) : -1;
    if (key === 'name' && /dsh-(?:mcp-|cua-mcp)|cordis:include|cordis-plugin-include/.test(value)) unchecked.add(lines.length);
    lines.push({ indent, item, key, value });
  }
  if (!lines.length) throw new McpConfigurationError('empty MCP profile');
  if (output.replace(/^#.*$/gm, '').trim() === '[]') return servers;

  function scalar(value: string) {
    if (value.startsWith('!!')) throw new McpConfigurationError('MCP expression cannot be verified');
    if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
    if (value.startsWith('"')) return JSON.parse(value) as string;
    if (/^[|>&*!{\[]/.test(value)) throw new McpConfigurationError('unsupported MCP value');
    return value;
  }
  function rows(start: number, end: number, indent: number, parent: 'on' | 'off' | 'unknown') {
    for (let i = start; i < end;) {
      if (!lines[i].item || lines[i].indent !== indent || !lines[i].key) throw new McpConfigurationError('invalid MCP profile row');
      let next = i + 1;
      while (next < end && lines[next].indent > indent) next++;
      const fields = new Map<string, number>();
      for (let j = i; j < next; j++) {
        const line = lines[j];
        if (j !== i && (line.indent !== indent + 2 || line.item)) continue;
        if (fields.has(line.key)) throw new McpConfigurationError('duplicate MCP row field');
        fields.set(line.key, j);
      }
      const field = (key: string) => lines[fields.get(key) ?? -1]?.value ?? '';
      const id = scalar(field('id'));
      if (id && ids.has(id)) throw new McpConfigurationError('duplicate MCP row ID');
      if (id) ids.add(id);
      const name = scalar(field('name'));
      const disabled = field('disabled') || 'false';
      const state = parent === 'unknown' || !['true', 'false'].includes(disabled) ? 'unknown'
        : parent === 'off' || disabled === 'true' ? 'off' : 'on';
      const config = fields.get('config');
      const first = config === undefined ? next : config + 1;
      let limit = first;
      while (limit < next && lines[limit].indent > indent + 2) limit++;
      if (name === 'cordis:include' || name === '@deepseek-ai/cordis-plugin-include') {
        if (state !== 'off') throw new McpConfigurationError('enabled MCP include cannot be checked');
        unchecked.delete(fields.get('name')!);
      } else if (name === '@deepseek-ai/dsh-mcp-client' || name === 'dsh-mcp-client') {
        unchecked.delete(fields.get('name')!);
        if (!id) throw new McpConfigurationError('missing MCP row ID');
        if (state === 'unknown' || field('config').startsWith('!!')) throw new McpConfigurationError('MCP expression cannot be verified');
        let serverName = '';
        for (let j = first; j < limit; j++) {
          const line = lines[j];
          if (line.indent === indent + 4 && !line.item && line.key === 'serverName') {
            if (serverName) throw new McpConfigurationError('duplicate MCP server name');
            serverName = scalar(line.value);
          }
        }
        if (!serverName) throw new McpConfigurationError('missing MCP server name');
        if (names.has(serverName)) throw new McpConfigurationError('duplicate MCP server name');
        names.add(serverName);
        servers.set(id, service('server', serverName, state === 'on'));
      } else if (field('group') === 'true' && config !== undefined && !field('config')) {
        rows(first, limit, indent + 4, state);
      }
      i = next;
    }
  }
  rows(0, lines.length, 0, 'on');
  for (const index of unchecked) {
    const name = scalar(lines[index].value);
    if (/^(?:@deepseek-ai\/)?dsh-mcp-resources$/.test(name)) continue;
    throw new McpConfigurationError('unsupported or nested MCP plugin or include');
  }
  return servers;
}

async function dshLaunch(choice: Exclude<McpSelection, 'all'>, probe: Probe, writePatch: (disabled: string[]) => string) {
  const expected = dshServers(await probe(dumpDsh));
  const disabled: string[] = [], names: string[] = [];
  for (const [id, server] of expected) {
    if (!server.connected) continue;
    if (choice !== 'none' && choice.includes(server.id)) names.push(server.name);
    else {
      disabled.push(id);
      server.connected = false;
    }
  }
  const flags = [...dshProfile, '--patch', writePatch(disabled)];
  const actual = dshServers(await probe([...flags, '--dump-config']));
  if (actual.size !== expected.size || [...expected].some(([id, server]) =>
    actual.get(id)?.name !== server.name || actual.get(id)?.connected !== server.connected)) {
    throw new McpConfigurationError('DSH MCP profile disagrees with the selection');
  }
  return { flags, names };
}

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

async function codexLaunch(
  choice: Exclude<McpSelection, 'all'>, cwd: string, probe: Probe, catalog?: () => McpCatalog,
): Promise<McpLaunch> {
  const selected = new Set(choice === 'none' ? [] : choice);
  const apps = Array.isArray(choice) && choice.some(id => id.startsWith('connector:'))
    ? catalog?.().servers.filter(s => s.type === 'connector' && s.connected && selected.has(s.id)) ?? []
    : [];
  const config = codexConfig(cwd);
  const servers = codexServers(await probe(listCodex), config);
  const flags = ['-c', 'apps._default.enabled=false'];
  // An explicit app setting overrides the CLI's default.
  for (const app of config.apps) {
    if (app === '_default' || apps.some(s => s.id === 'connector:' + app)) continue;
    if (!/^[\w-]+$/.test(app)) throw new Error('Invalid app key');
    flags.push('-c', 'apps.' + app + '.enabled=false');
  }
  for (const { id } of apps) {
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
  return { flags, names: [...names, ...apps.map(s => s.name)] };
}

export async function prepareMcp(
  harness: McpHarness, choice: Exclude<McpSelection, 'all'>, cwd: string, probe: Probe, env: NodeJS.ProcessEnv,
  { claudeRules, codexCatalog, writePatch }: {
    claudeRules?: () => ClaudeRules; codexCatalog?: () => McpCatalog; writePatch?: (disabled: string[]) => string;
  },
): Promise<McpLaunch> {
  const output = await probe(['--version']);
  function stable(minimum: string, format: RegExp) {
    const version = format.exec(output)?.[1];
    if (!version || version.localeCompare(minimum, 'en', { numeric: true }) < 0) {
      throw new McpConfigurationError('MCP selection requires ' + harness + ' version ' + minimum + ' or later (stable releases only).');
    }
  }
  try {
    switch (harness) {
      case 'claude':
        stable('2.1.358', /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/);
        return claudeLaunch(choice, cwd, env, claudeRules);
      case 'codex':
        stable('0.180.0', /^codex-cli (\d+\.\d+\.\d+)$/);
        return await codexLaunch(choice, cwd, probe, codexCatalog);
      case 'dsh': {
        const error = dshVersionError(output, '0.3.0', 2);
        if (error) throw new McpConfigurationError('MCP selection: ' + error);
        if (!writePatch) throw new Error('Missing DSH patch writer');
        return await dshLaunch(choice, probe, writePatch);
      }
      default: throw new Error('Unsupported MCP harness');
    }
  } catch (error) {
    if (error instanceof McpConfigurationError) throw error;
    throw new Error('Could not verify the ' + harness + ' MCP selection. Check the CLI configuration and refresh the service list.');
  }
}
