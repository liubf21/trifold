import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import pkg from '../../../package.json' with { type: 'json' };
import type { HarnessDetectionOptions } from '../../../shared/interfaces.ts';
import { HARNESSES, REASONING_EFFORTS, supportsSeparateEffort } from '../../../shared/types.ts';
import type { HarnessKind, HarnessStatus, ReasoningEffort, TrifoldSettings } from '../../../shared/types.ts';

export interface ResolveBinOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  systemDirs?: boolean;
}

interface ResolveBinContext {
  platform: NodeJS.Platform;
  arch: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  systemDirs: boolean;
}

const HOST_PLATFORM = process.platform;
const WINDOWS_SYSTEM32 = join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32');
const WIN_EXECUTABLE_EXTENSIONS = ['.exe', '.cmd', '.bat', '.com'] as const;
const WIN_EXPLICIT_EXT_RE = /\.(exe|cmd|bat|com)$/i;
const VSCODE_CODEX_EXT_PREFIX = 'openai.chatgpt-';
const VSCODE_TARGET_RE = /-(win32|windows|darwin|macos|osx|linux|alpine)-(x64|x86_64|amd64|arm64|aarch64|ia32|x86|armhf)$|-(universal|web)$/i;
const MAX_VSCODE_BIN_DEPTH = 3;

const OS_FAMILY: Record<string, string> = {
  win32: 'win32', windows: 'win32', win: 'win32', win64: 'win32', msvc: 'win32',
  darwin: 'darwin', macos: 'darwin', osx: 'darwin', apple: 'darwin',
  linux: 'linux', alpine: 'linux',
  freebsd: 'freebsd', openbsd: 'openbsd',
};
const ARCH_FAMILY: Record<string, string> = {
  x64: 'x64', x86_64: 'x64', amd64: 'x64', win64: 'x64',
  arm64: 'arm64', aarch64: 'arm64',
  ia32: 'ia32', x86: 'ia32', i386: 'ia32', i686: 'ia32',
};

function readEnv(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform !== 'win32') return undefined;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function resolveHomeDir(options: ResolveBinOptions | undefined, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  const explicit = options?.homeDir?.trim();
  if (explicit) return explicit;
  if (platform === 'win32') {
    const userProfile = readEnv(env, 'USERPROFILE', platform)?.trim();
    if (userProfile) return userProfile;
    const drive = readEnv(env, 'HOMEDRIVE', platform)?.trim();
    const homePath = readEnv(env, 'HOMEPATH', platform)?.trim();
    if (drive && homePath) return `${drive}${homePath}`;
  }
  if (options?.env) {
    const home = readEnv(env, 'HOME', platform)?.trim();
    if (home) return home;
  }
  return homedir();
}

function resolveContext(options?: ResolveBinOptions): ResolveBinContext {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const env = options?.env ?? process.env;
  return { platform, arch, homeDir: resolveHomeDir(options, platform, env), env, systemDirs: options?.systemDirs ?? true };
}

function executableNames(name: string, platform: NodeJS.Platform): string[] {
  return platform === 'win32'
    ? WIN_EXECUTABLE_EXTENSIONS.map(ext => `${name}${ext}`)
    : [name];
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    accessSync(filePath, platform === 'win32' ? constants.R_OK : constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function executable(
  candidates: (string | undefined)[],
  platform: NodeJS.Platform,
  accept?: (filePath: string) => boolean,
): string | null {
  for (const candidate of candidates) {
    const path = candidate?.trim();
    if (!path) continue;
    if (isExecutableFile(path, platform) && (!accept || accept(path))) return resolve(path);
  }
  return null;
}

function resolveOverride(kind: HarnessKind, ctx: ResolveBinContext): string | null | undefined {
  const raw = readEnv(ctx.env, 'TRIFOLD_' + kind.toUpperCase() + '_BIN', ctx.platform)?.trim();
  if (!raw) return undefined;
  if (ctx.platform !== 'win32') return executable([raw], ctx.platform) ?? undefined;
  const path = raw.replace(/^"(.*)"$/, '$1').trim();
  if (!path) return undefined;
  const candidates = WIN_EXPLICIT_EXT_RE.test(path) ? [path] : WIN_EXECUTABLE_EXTENSIONS.map(ext => path + ext);
  // An existing unsupported override must not silently launch a different CLI from PATH.
  return executable(candidates, ctx.platform) ?? (isExecutableFile(path, ctx.platform) ? null : undefined);
}

function pathDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = readEnv(env, 'PATH', platform) ?? '';
  const sep = platform === 'win32' ? ';' : ':';
  return raw
    .split(sep)
    .map(entry => {
      const trimmed = entry.trim();
      return platform === 'win32' ? trimmed.replace(/^"(.*)"$/, '$1').trim() : trimmed;
    })
    .filter(Boolean);
}

function localAppData({ homeDir, platform, env }: ResolveBinContext): string {
  return readEnv(env, 'LOCALAPPDATA', platform)?.trim() || join(homeDir, 'AppData/Local');
}

function commonBinDirs(ctx: ResolveBinContext): string[] {
  const { homeDir, platform, env } = ctx;
  const dirs = ['.local/bin', '.npm-global/bin', '.volta/bin', '.bun/bin', '.cargo/bin']
    .map(dir => join(homeDir, dir));
  if (platform !== 'win32') {
    return [...dirs, join(homeDir, 'Library/pnpm'), join(homeDir, '.local/share/pnpm'),
      ...(ctx.systemDirs ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])];
  }
  const roaming = readEnv(env, 'APPDATA', platform)?.trim() || join(homeDir, 'AppData/Roaming');
  const local = localAppData(ctx);
  return [...dirs, join(homeDir, '.local/share/pnpm'), join(roaming, 'npm'), join(local, 'pnpm'),
    join(local, 'Volta/bin'), join(homeDir, 'scoop/shims')];
}

function binCandidates(name: string, ctx: ResolveBinContext, extraDirs: string[] = []): string[] {
  const files = executableNames(name, ctx.platform);
  return [
    ...pathDirs(ctx.env, ctx.platform),
    ...commonBinDirs(ctx),
    ...extraDirs,
  ].flatMap(dir => files.map(file => join(dir, file)));
}

function normalizeArch(arch: string): string {
  const lowered = arch.trim().toLowerCase();
  return ARCH_FAMILY[lowered] ?? lowered;
}

function tokenizeSegments(segments: string[]): string[] {
  return segments.flatMap(seg =>
    seg.toLowerCase().replace(/x86[-_]64/g, 'x64').split(/[^a-z0-9]+/).filter(Boolean),
  );
}

function hasForeignOs(tokens: string[], targetOs: string): boolean {
  const found = tokens.map(t => OS_FAMILY[t]).filter(Boolean);
  return found.length > 0 && !found.includes(targetOs);
}

function rankArch(arches: Set<string>, platform: NodeJS.Platform, targetArch: string): 0 | 1 | 2 | null {
  if (arches.size === 0) return 1;
  if (arches.has(targetArch)) return 0;
  if (platform === 'win32' && targetArch === 'x64' && arches.has('ia32')) return 2;
  if (platform === 'win32' && targetArch === 'arm64' && (arches.has('x64') || arches.has('ia32'))) return 2;
  if (platform === 'darwin' && targetArch === 'arm64' && arches.has('x64')) return 2;
  return null;
}

interface VsCodeExtension {
  fullPath: string;
  version: string;
  targetOs: string | null;
  targetArch: string | null;
  rootOrder: number;
}

function parseVsCodeExtension(name: string, fullPath: string, rootOrder: number): VsCodeExtension | null {
  const rest = name.slice(VSCODE_CODEX_EXT_PREFIX.length);
  const target = rest.match(VSCODE_TARGET_RE);
  const version = rest.slice(0, target?.index);
  if (!/^\d+(?:\.\d+)*(?:-[\w.-]+)?$/.test(version) || target?.[3]?.toLowerCase() === 'web') return null;
  return {
    fullPath, version, rootOrder,
    targetOs: target?.[1] ? (OS_FAMILY[target[1].toLowerCase()] ?? target[1].toLowerCase()) : null,
    targetArch: target?.[2] ? normalizeArch(target[2]) : null,
  };
}

function resolveVsCodeCodexBin({ homeDir, arch, platform }: ResolveBinContext): string | null {
  const targetOs = OS_FAMILY[platform] ?? platform;
  const targetArch = normalizeArch(arch);
  const names = executableNames('codex', platform);
  const roots = [join(homeDir, '.vscode', 'extensions'), join(homeDir, '.vscode-server', 'extensions')];

  const extensions: VsCodeExtension[] = [];
  for (const [rootOrder, extensionsRoot] of roots.entries()) {
    try {
      for (const entry of readdirSync(extensionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.toLowerCase().startsWith(VSCODE_CODEX_EXT_PREFIX)) continue;
        const ext = parseVsCodeExtension(entry.name, join(extensionsRoot, entry.name), rootOrder);
        if (ext && (!ext.targetOs || ext.targetOs === targetOs)) extensions.push(ext);
      }
    } catch { /* Missing or unreadable extensions directory. */ }
  }
  extensions.sort((a, b) =>
    b.version.localeCompare(a.version, 'en', { numeric: true }) || a.rootOrder - b.rootOrder);

  type Candidate = { fullPath: string; relPath: string; archRank: 0 | 1 | 2; extRank: number; depth: number; osMatch: boolean };
  let fallback: string | null = null;
  for (const ext of extensions) {
    const binRoot = join(ext.fullPath, 'bin');
    try {
      if (!statSync(binRoot).isDirectory()) continue;
    } catch { continue; }

    const candidates: Candidate[] = [];
    const walk = (dir: string, rel: string[], depth: number) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < MAX_VSCODE_BIN_DEPTH && !hasForeignOs(tokenizeSegments([entry.name]), targetOs)) {
            walk(fullPath, [...rel, entry.name], depth + 1);
          }
          continue;
        }
        const extRank = names.indexOf(platform === 'win32' ? entry.name.toLowerCase() : entry.name);
        if (extRank === -1) continue;
        const tokens = tokenizeSegments(rel);
        if (hasForeignOs(tokens, targetOs)) continue;
        const arches = new Set(tokens.map(t => ARCH_FAMILY[t] ?? (t === targetArch ? targetArch : '')).filter(Boolean));
        if (!arches.size && ext.targetArch) arches.add(ext.targetArch);
        const archRank = rankArch(arches, platform, targetArch);
        if (archRank === null || !isExecutableFile(fullPath, platform)) continue;
        const osMatch = ext.targetOs === targetOs || tokens.some(t => OS_FAMILY[t] === targetOs);
        candidates.push({ fullPath: resolve(fullPath), relPath: [...rel, entry.name].join('/'), archRank, extRank, depth, osMatch });
      }
    };
    walk(binRoot, [], 0);
    candidates.sort((a, b) =>
      a.archRank - b.archRank || a.extRank - b.extRank || a.depth - b.depth
      || Number(b.osMatch) - Number(a.osMatch)
      || (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    const primary = candidates.find(c => c.archRank <= 1);
    if (primary) return primary.fullPath;
    fallback ??= candidates.find(c => c.archRank === 2)?.fullPath ?? null;
  }
  return fallback;
}

export function harnessPath(bin: string, basePath: string | undefined = process.env.PATH): string {
  const home = homedir();
  const dirs = [
    dirname(process.execPath),
    dirname(bin),
    join(home, '.local/bin'),
    ...(basePath ?? '').split(delimiter),
    ...(HOST_PLATFORM === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin']),
  ].filter(Boolean);
  return [...new Set(dirs)].join(delimiter);
}

export function withHarnessPath(baseEnv: NodeJS.ProcessEnv, bin: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  let basePath: string | undefined;
  if (HOST_PLATFORM === 'win32') {
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === 'path') {
        basePath = value;
        if (key !== 'PATH') delete env[key];
      }
    }
  } else {
    basePath = env.PATH;
  }
  env.PATH = harnessPath(bin, basePath ?? '');
  return env;
}

export function resolveCodexBin(options?: ResolveBinOptions): string | null {
  const ctx = resolveContext(options);
  const override = resolveOverride('codex', ctx);
  if (override !== undefined) return override;
  const bin = executable([
    ...binCandidates('codex', ctx),
    ...(ctx.systemDirs && ctx.platform === 'darwin' ? ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'] : []),
  ], ctx.platform);
  if (bin) return bin;
  if (ctx.platform !== 'win32') {
    const root = join(ctx.homeDir, '.nvm/versions/node');
    try {
      const nvmBin = executable(readdirSync(root).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
        .map(version => join(root, version, 'bin/codex')), ctx.platform);
      if (nvmBin) return nvmBin;
    } catch { /* No nvm installation. */ }
  }
  return resolveVsCodeCodexBin(ctx);
}

// AGY passes multi-line prompts and JSON settings on argv, which non-npm Windows batch files cannot forward safely.
function isUsableAgyBin(filePath: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(filePath)) return true;
  return Boolean(npmEntry(filePath));
}

export function resolveAgyBin(options?: ResolveBinOptions): string | null {
  const ctx = resolveContext(options);
  const override = resolveOverride('agy', ctx);
  if (override !== undefined) return override;
  const extraDirs = [
    join(ctx.homeDir, '.gemini/bin'),
    ...(ctx.platform === 'win32' ? [join(localAppData(ctx), 'agy/bin')] : []),
  ];
  return executable(binCandidates('agy', ctx, extraDirs), ctx.platform, path => isUsableAgyBin(path, ctx.platform));
}

export function resolveClaudeBin(options?: ResolveBinOptions): string | null {
  const ctx = resolveContext(options);
  const override = resolveOverride('claude', ctx);
  if (override !== undefined) return override;
  return executable(binCandidates('claude', ctx), ctx.platform);
}

export function resolveDshBin(options?: ResolveBinOptions): string | null {
  const ctx = resolveContext(options);
  const override = resolveOverride('dsh', ctx);
  if (override !== undefined) return override;
  return executable(binCandidates('dsh', ctx), ctx.platform);
}

export function resolveCursorBin(options?: ResolveBinOptions): string | null {
  const ctx = resolveContext(options);
  const override = resolveOverride('cursor', ctx);
  if (override !== undefined) return override;
  return executable(binCandidates('cursor-agent', ctx), ctx.platform);
}

export function cliVersion(output: string): string | null {
  return /\bv?(\d+\.\d+(?:\.\d+)?(?:-rc\.\d+)?)\b/.exec(output)?.[1] ?? null;
}

// Outside macOS the sandbox has its own loopback. Check this before launching a worker.
export function claudeSandboxError(output?: string): string | undefined {
  if (process.platform !== 'darwin') {
    const os = process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux' : process.platform;
    const detail = 'Claude Code supports Trifold workspace-write only on macOS. ' +
      `On ${os}, use another harness for workers or keep Claude Code for read-only planning.`;
    // The runner appends its own full-access instructions to the pre-launch check.
    return output === undefined ? detail : detail +
      ' Choose full-access in Settings only if you trust all Goals: workers run without write limits.';
  }
  if (output === undefined) return;
  // Older versions echo blockWritesOutsideWorkingDirectories without enforcing it.
  const minimum = '2.1.314';
  const version = /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/.exec(output)?.[1];
  if (!version || version.localeCompare(minimum, 'en', { numeric: true }) < 0) {
    return `Claude Code ${minimum} or later is required for workspace-write (detected: ${version ?? 'unknown'}).`;
  }
}

// Earlier headless builds lack explicit sandbox and approval switches.
export function dshVersionError(version: string): string | undefined {
  const minimumRelease = '0.2.2', minimumRc = 1;
  const [, release, rc] = /^(?:dsh )?(\d+\.\d+\.\d+)(?:-rc\.(\d+))?$/.exec(version) ?? [];
  const order = release?.localeCompare(minimumRelease, 'en', { numeric: true });
  if (order === undefined || order < 0 || (order === 0 && rc !== undefined && Number(rc) < minimumRc)) {
    return `DeepSeek Harness requires @deepseek-ai/dsh version ${minimumRelease}-rc.${minimumRc} or later.`;
  }
}

// "agent" can also be Grok or an unrelated binary. Never send a prompt based on the name alone.
export function cursorCliError(help: string): string | undefined {
  const words = help.split(/\s+/);
  if (!help.includes('Cursor Agent') || !help.includes('stream-json') ||
      !['--print', '--output-format', '--sandbox', '--mode', '--resume'].every(flag => words.includes(flag))) {
    return 'Expected Cursor Agent with stream-json and sandbox support. Check TRIFOLD_CURSOR_BIN.';
  }
}

function cursorConfigDir(cwd: string): string {
  const dir = process.env.CURSOR_CONFIG_DIR?.trim() ||
    (process.env.XDG_CONFIG_HOME?.trim() ? join(process.env.XDG_CONFIG_HOME, 'cursor') : join(homedir(), '.cursor'));
  return resolve(cwd, dir);
}

function cursorSandboxPaths(cwd: string, configDir: string): string[] {
  return [...new Set([
    join(homedir(), '.cursor', 'sandbox.json'),
    join(configDir, 'sandbox.json'),
    resolve(cwd, '.cursor', 'sandbox.json'),
  ])];
}

function resolveRealPath(target: string, depth = 0): string {
  if (depth > 16) return resolve(target);
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return abs;
    try {
      if (lstatSync(abs).isSymbolicLink()) {
        return resolveRealPath(resolve(dirname(abs), readlinkSync(abs)), depth + 1);
      }
    } catch { /* Missing segment; resolve existing ancestor below. */ }
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(resolveRealPath(parent, depth), basename(abs));
  }
}

function expandHome(entry: string): string {
  if (entry === '~') return homedir();
  return /^~[/\\]/.test(entry) ? join(homedir(), entry.slice(2)) : entry;
}

function isWithinWorkspace(realWorkspace: string, candidate: string): boolean {
  const rel = relative(realWorkspace, resolveRealPath(candidate));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

// Cursor treats Run Everything as unsandboxed even with --sandbox enabled, and merges per-user and per-repo sandbox.json.
export function cursorSandboxError(cwd: string): string | undefined {
  const dir = cursorConfigDir(cwd);
  try {
    const config: unknown = JSON.parse(readFileSync(join(dir, 'cli-config.json'), 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return 'Cannot verify Cursor approvalMode in cli-config.json.';
    }
    if ((config as Record<string, unknown>).approvalMode === 'unrestricted') {
      return 'Cursor approvalMode is unrestricted. Turn off Run Everything in Cursor CLI before using the sandbox.';
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'Cannot verify Cursor approvalMode in cli-config.json.';
  }
  const realWorkspace = resolveRealPath(cwd);
  for (const file of cursorSandboxPaths(cwd, dir)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return 'Cannot verify Cursor sandbox settings in sandbox.json.';
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 'Cannot verify Cursor sandbox settings in sandbox.json.';
    }
    const sandbox = parsed as Record<string, unknown>;
    if (sandbox.type !== undefined) {
      if (typeof sandbox.type !== 'string') return 'Cannot verify Cursor sandbox settings in sandbox.json.';
      if (sandbox.type === 'insecure_none') {
        return 'Cursor sandbox.json disables the sandbox (type: insecure_none). Remove it before using the sandbox.';
      }
    }
    if (sandbox.additionalReadwritePaths !== undefined) {
      if (!Array.isArray(sandbox.additionalReadwritePaths)) {
        return 'Cannot verify Cursor sandbox settings in sandbox.json.';
      }
      for (const entry of sandbox.additionalReadwritePaths) {
        if (typeof entry !== 'string' || !entry.trim()) {
          return 'Cannot verify Cursor sandbox settings in sandbox.json.';
        }
        const candidate = resolve(cwd, expandHome(entry.trim()));
        if (!isWithinWorkspace(realWorkspace, candidate)) {
          return 'Cursor sandbox.json allows writes outside the workspace (additionalReadwritePaths). Remove those paths before using the sandbox.';
        }
      }
    }
  }
}

const resolvers: Record<HarnessKind, (options?: ResolveBinOptions) => string | null> = {
  codex: resolveCodexBin, agy: resolveAgyBin, claude: resolveClaudeBin, dsh: resolveDshBin,
  cursor: resolveCursorBin,
};

export function resolveHarnessBin(kind: HarnessKind): string | null {
  return resolvers[kind]();
}

interface KnownModels {
  models: string[];
  defaultModel: string;
  efforts: Record<string, ReasoningEffort[]>;
  labels: Record<string, string>;
}

export const codexHome = () => process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');

export function discoverCodexModels(
  home = codexHome(),
): KnownModels {
  const found: string[] = [];
  const efforts: KnownModels['efforts'] = {};
  const labels: KnownModels['labels'] = {};
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const modelId = value.trim();
    if (modelId && !found.includes(modelId)) found.push(modelId);
  };
  let defaultModel = '';
  try {
    const content = readFileSync(join(home, 'config.toml'), 'utf8');
    let inTopLevel = true;
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        inTopLevel = false;
        continue;
      }
      const match = line.match(/^model\s*=\s*(["'])(.*?)\1/);
      if (match) {
        const modelId = match[2].trim();
        add(modelId);
        if (inTopLevel && !defaultModel) defaultModel = modelId;
      }
    }
  } catch { /* Missing or unreadable local config.toml; fall back cleanly to harness default. */ }
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8')) as { models?: unknown };
    if (Array.isArray(parsed?.models)) {
      // Hidden models can still be configured, so read their efforts too.
      for (const item of parsed.models) {
        if (typeof item?.slug !== 'string' || !Array.isArray(item.supported_reasoning_levels)) continue;
        const listed = item.supported_reasoning_levels.map((level: { effort?: unknown } | null) => level?.effort);
        // Codex also lists modes such as task delegation here. Those are not reasoning depths.
        const known = REASONING_EFFORTS.filter(effort => listed.includes(effort));
        if (known.length) efforts[item.slug] = known;
      }
      const listed = parsed.models
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .filter((item) => item.visibility !== 'hide' && item.supported_in_api !== false)
        .sort((a, b) => {
          const pa = typeof a.priority === 'number' && Number.isFinite(a.priority) ? a.priority : Number.MAX_SAFE_INTEGER;
          const pb = typeof b.priority === 'number' && Number.isFinite(b.priority) ? b.priority : Number.MAX_SAFE_INTEGER;
          return pa - pb;
        });
      for (const item of listed) {
        add(item.slug);
        if (typeof item.slug === 'string' && typeof item.display_name === 'string' && item.display_name) labels[item.slug] = item.display_name;
      }
    }
  } catch { /* Missing or unreadable local models_cache.json; keep config.toml models. */ }
  return { models: found, defaultModel: defaultModel || found[0] || '', efforts, labels };
}

/** AGY puts the effort in most model names, for example `model-low`. */
export function agyModelEffort(model: string): ReasoningEffort | 'none' | null {
  return (/-(none|low|medium|high|xhigh|max)$/i.exec(model)?.[1].toLowerCase() as ReasoningEffort | 'none') ?? null;
}

export function supportedEfforts(harness: HarnessKind, model: string, known?: KnownModels): ReasoningEffort[] {
  if (!supportsSeparateEffort(harness)) return [];
  if (harness === 'agy') {
    const fixed = agyModelEffort(model);
    // AGY does not list efforts for other models, and it refuses a run with an unsupported one.
    return REASONING_EFFORTS.filter(effort => fixed ? effort === fixed : effort !== 'max');
  }
  if (harness === 'claude') {
    // Claude Code lowers an unsupported level itself, so an unknown model can take any.
    return (known ?? detectCache.get('claude')?.raw.known)?.efforts[model] ?? [...REASONING_EFFORTS];
  }
  const { efforts, defaultModel } = known ?? discoverCodexModels();
  return efforts[!model || model === 'default' ? defaultModel : model]
    ?? REASONING_EFFORTS.filter(effort => effort !== 'max');
}

/** The default effort is one setting for all models: use it, or the nearest level the model supports. */
export function resolveEffort(
  harness: HarnessKind, model: string, wanted: ReasoningEffort, known?: KnownModels,
): ReasoningEffort {
  const supported = supportedEfforts(harness, model, known);
  const rank = REASONING_EFFORTS.indexOf(wanted);
  return supported.findLast(effort => REASONING_EFFORTS.indexOf(effort) <= rank) ?? supported[0] ?? wanted;
}

// Standard npm cmd-shim wrappers forward %* directly to a Node JS entry or a bundled .exe
// without custom wrapper logic. Bypass cmd so prompts and JSON stay individual arguments.
const NPM_SHIM_HEAD = String.raw`@ECHO[ \t]+off\r?\nGOTO[ \t]+start\r?\n:find_dp0\r?\nSET[ \t]+dp0=%~dp0\r?\nEXIT[ \t]+\/b\r?\n:start\r?\nSETLOCAL\r?\nCALL[ \t]+:find_dp0`;
const NPM_ENDLOCAL = String.raw`endLocal[ \t]*&[ \t]*goto[ \t]+#_undefined_#[ \t]+2>NUL[ \t]*\|\|[ \t]*title[ \t]+%COMSPEC%[ \t]*&[ \t]*`;
const NPM_JS_SHIM_RE = new RegExp(
  String.raw`^${NPM_SHIM_HEAD}\s+`
  + String.raw`IF[ \t]+EXIST[ \t]+"%dp0%[\\/]node\.exe"[ \t]*\(\s*SET[ \t]+"_prog=%dp0%[\\/]node\.exe"\s*\)[ \t]*`
  + String.raw`ELSE[ \t]*\(\s*SET[ \t]+"_prog=node"\s+SET[ \t]+PATHEXT=%PATHEXT:;\.JS;=;%\s*\)\s+`
  + String.raw`(?:${NPM_ENDLOCAL}|@?)"%_prog%"[ \t]+"%(?:dp0%|~dp0)[\\/]*(node_modules[\\/][^"\r\n]+\.[cm]?js)"[ \t]+%\*(?:\s+ENDLOCAL)?$`,
  'i',
);
const NPM_LEGACY_JS_SHIM_RE = new RegExp(
  String.raw`^(?:@?SETLOCAL\r?\n)?@?IF[ \t]+EXIST[ \t]+"%~dp0[\\/]node\.exe"[ \t]*\(\s*`
  + String.raw`"%~dp0[\\/]node\.exe"[ \t]+"%~dp0[\\/]*(node_modules[\\/][^"\r\n]+\.[cm]?js)"[ \t]+%\*\s*\)[ \t]*`
  + String.raw`ELSE[ \t]*\(\s*@?SETLOCAL\s+@?SET[ \t]+PATHEXT=%PATHEXT:;\.JS;=;%\s+`
  + String.raw`node[ \t]+"%~dp0[\\/]*\1"[ \t]+%\*\s*\)$`,
  'i',
);
const NPM_EXE_SHIM_RE = new RegExp(
  String.raw`^(?:${NPM_SHIM_HEAD}\s+(?:${NPM_ENDLOCAL})?|(?:@?ECHO[ \t]+off\r?\n)?(?:@?SETLOCAL\r?\n)?@?)`
  + String.raw`"%(?:dp0%|~dp0)[\\/]*(node_modules[\\/][^"\r\n]+\.exe)"[ \t]+%\*(?:\s+ENDLOCAL)?$`,
  'i',
);

function npmEntry(bin: string): { file: string; prefixArgs: string[] } | null {
  try {
    if (statSync(bin).size > 16384) return null;
    const text = readFileSync(bin, 'utf8').replace(/^\uFEFF/, '').trim();
    const jsMatch = text.match(NPM_JS_SHIM_RE) ?? text.match(NPM_LEGACY_JS_SHIM_RE);
    const exeMatch = jsMatch ? null : text.match(NPM_EXE_SHIM_RE);
    const rel = jsMatch?.[1] ?? exeMatch?.[1];
    if (!rel || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rel)) return null;
    const entry = join(dirname(bin), ...rel.split(/[\\/]+/));
    if (!isExecutableFile(entry, 'win32')) return null;
    return jsMatch ? { file: process.execPath, prefixArgs: [entry] } : { file: entry, prefixArgs: [] };
  } catch {
    return null;
  }
}

export function harnessCommand(bin: string, args: string[], cwd?: string) {
  if (HOST_PLATFORM !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) {
    return { file: bin, args, windowsVerbatimArguments: false };
  }
  const shim = npmEntry(bin);
  if (shim) return { file: shim.file, args: [...shim.prefixArgs, ...args], windowsVerbatimArguments: false };
  if (cwd && /^(?:\\\\|\/\/)/.test(cwd)) {
    throw new Error('Cannot launch a Windows batch file in a UNC working directory. Select a native executable or npm shim, or use a local drive path.');
  }

  // cmd treats quotes differently from the Windows argv parser. Refuse values
  // that can expand or break quoting when a batch file forwards its arguments.
  const quoted = [bin, ...args].map(value => {
    if (/[%!\r\n]/.test(value) || (value.includes('"') && (/[&|<>^()]/.test(value) || value.split('"').length % 2 === 0))) {
      throw new Error('Cannot safely pass this argument through a Windows batch file. Select a native executable or npm shim.');
    }
    return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
  });
  return {
    file: process.env.ComSpec || join(WINDOWS_SYSTEM32, 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', '"' + quoted.join(' ') + '"'],
    windowsVerbatimArguments: true,
  };
}

export function terminateProcess(
  child: ChildProcess,
  signal: NodeJS.Signals,
  { detached = false, sync = false }: { detached?: boolean; sync?: boolean } = {},
): void {
  if (HOST_PLATFORM !== 'win32') {
    if (detached && child.pid) {
      try { process.kill(-child.pid, signal); }
      catch (error) {
        // ESRCH: group already gone. EPERM: macOS reports this for a group that only holds a zombie leader.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ESRCH' && code !== 'EPERM') throw error;
      }
      return;
    }
    child.kill(signal);
    return;
  }
  if (child.pid) {
    // Only kill the Windows process tree while the child handle is still live so recycled PIDs are never targeted.
    if (child.exitCode !== null || child.signalCode !== null) return;
    const taskkill = join(WINDOWS_SYSTEM32, 'taskkill.exe');
    const args = ['/PID', String(child.pid), '/T', '/F'];
    if (sync) {
      const result = spawnSync(taskkill, args, { stdio: 'ignore', windowsHide: true, timeout: 3000 });
      if (result.error) child.kill(signal);
      return;
    }
    const killer = spawn(taskkill, args, { stdio: 'ignore', windowsHide: true });
    killer.unref();
    killer.once('error', () => child.kill(signal));
    killer.once('close', code => {
      if (code !== 0 && child.exitCode === null && child.signalCode === null) child.kill(signal);
    });
    return;
  }
  child.kill(signal);
}

// CLI probes still running. Their timeout lives in this process, so the server must end them when it exits.
const probes = new Set<ChildProcess>();

/** Synchronous, for process exit: SIGKILL every probe, as its timeout would. */
export function killProbesNow(): void {
  for (const child of probes) terminateProcess(child, 'SIGKILL', { sync: true });
}

export function runCli(
  bin: string,
  args: string[],
  timeout: number,
  { input, stdoutOnly, maxBuffer = 16 * 1024 * 1024 }: { input?: string; stdoutOnly?: boolean; maxBuffer?: number } = {},
): Promise<string> {
  return new Promise((res, rej) => {
    let launch;
    try {
      launch = harnessCommand(bin, args, process.cwd());
    } catch (error) {
      rej(error);
      return;
    }
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      fn();
    };
    const child = execFile(launch.file, launch.args, {
      env: withHarnessPath(process.env, bin),
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      maxBuffer,
    }, (err, stdout, stderr) => {
      settle(() => {
        if (err) rej(timedOut ? new Error('CLI probe timed out') : err);
        else res(stdoutOnly ? stdout.trim() : stdout.trim() || stderr.trim());
      });
    });
    probes.add(child);
    child.once('close', () => probes.delete(child));
    if (timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        terminateProcess(child, 'SIGKILL');
        // Bound rejection even if process-tree termination fails or a process lingers.
        forceTimer = setTimeout(() => {
          child.kill('SIGKILL');
          child.unref();
          settle(() => rej(new Error('CLI probe timed out')));
        }, 1000);
        forceTimer.unref();
      }, timeout);
    }
    if (input === undefined) return;
    child.stdin?.on('error', () => { /* The CLI exited before it read its input. */ });
    child.stdin?.end(input);
  });
}

export function pickDefaultModelForEffort(models: string[], effort: ReasoningEffort = 'high'): string {
  const suffix = `-${effort.toLowerCase()}`;
  const preferred = models.find(model => model.toLowerCase().endsWith(suffix));
  return preferred || models[0] || '';
}

const HARNESS_CACHE_TTL_MS = 10 * 60 * 1000;

interface RawHarnessProbe {
  kind: HarnessKind;
  models: string[];
  labels?: Record<string, string>;
  /** Codex and Claude Code models and efforts read with this probe, so cached results need no new reads. */
  known?: KnownModels;
  binaryPath: string | null;
  version: string | null;
  detail?: string;
  sandboxError?: string;
}

interface CachedHarnessProbe {
  key: string;
  raw: RawHarnessProbe;
  fetchedAt: number;
}

const detectCache = new Map<HarnessKind, CachedHarnessProbe>();
const inflightProbes = new Map<HarnessKind, { key: string; promise: Promise<RawHarnessProbe> }>();
const agyForkCache = new Map<string, boolean>();
const agyForkInflight = new Map<string, Promise<boolean>>();

export const ACP_CLIENT_INFO = { name: 'trifold', version: pkg.version } as const;

export function hasAgyAcpForkCapability(msg: Record<string, unknown>): boolean {
  if (typeof msg.method === 'string' || msg.error) return false;
  const result = msg.result as {
    agentCapabilities?: { sessionCapabilities?: { fork?: unknown }; session_capabilities?: { fork?: unknown } };
  } | undefined;
  const caps = result?.agentCapabilities;
  const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
  return typeof sessionCaps?.fork === 'object' && sessionCaps.fork !== null;
}

export function parseAgyAcpForkSupport(output: string): boolean | null {
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
    if (typeof msg.method === 'string' || msg.id !== 1) continue;
    if (msg.error) return null;
    return hasAgyAcpForkCapability(msg);
  }
  return null;
}

export function cachedAgyAcpForkSupport(): boolean | null {
  const bin = resolveHarnessBin('agy');
  if (!bin) return null;
  return agyForkCache.get(cacheKey('agy', bin)) ?? null;
}

export async function checkAgyAcpFork(): Promise<boolean | null> {
  const bin = resolveHarnessBin('agy');
  if (!bin) return null;
  const key = cacheKey('agy', bin);
  const cached = agyForkCache.get(key);
  if (cached !== undefined) return cached;
  const inflight = agyForkInflight.get(key);
  if (inflight) return inflight;
  const promise = runCli(bin, ['acp'], 5000, {
    stdoutOnly: true,
    input: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: ACP_CLIENT_INFO },
    }) + '\n',
  })
    .then(
      (out) => {
        const parsed = parseAgyAcpForkSupport(out);
        if (parsed !== null) {
          if (agyForkCache.size >= 16) agyForkCache.clear();
          agyForkCache.set(key, parsed);
          return parsed;
        }
        return false;
      },
      // Do not cache probe errors/timeouts so a transient failure cannot stick across later launches.
      () => false,
    )
    .finally(() => {
      if (agyForkInflight.get(key) === promise) agyForkInflight.delete(key);
    });
  agyForkInflight.set(key, promise);
  return promise;
}

function fileStamp(path: string | null): string {
  if (!path) return '';
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

function cacheKey(kind: HarnessKind, bin: string | null): string {
  const parts = [bin ?? '', fileStamp(bin)];
  if (kind === 'codex') {
    const home = codexHome();
    parts.push(home, fileStamp(join(home, 'config.toml')), fileStamp(join(home, 'models_cache.json')));
  } else if (kind === 'cursor') {
    const cwd = process.cwd();
    const dir = cursorConfigDir(cwd);
    parts.push(dir, fileStamp(join(dir, 'cli-config.json')), ...cursorSandboxPaths(cwd, dir).map(fileStamp));
  }
  return parts.join('\0');
}

export function parseAgyModelsOutput(out: string): Pick<KnownModels, 'models' | 'labels'> {
  const models: string[] = [];
  const labels: KnownModels['labels'] = {};
  for (const rawLine of out.split('\n')) {
    const cleaned = (rawLine.split('\r').pop() ?? '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
    if (!cleaned || /^fetching\b/i.test(cleaned)) continue;
    const [token, ...name] = cleaned.split(/\s+/);
    if (token && /^[a-z0-9][a-z0-9._-]*$/i.test(token) && !models.includes(token)) {
      models.push(token);
      if (name.length) labels[token] = name.join(' ');
    }
  }
  return { models, labels };
}

async function discoverAgyModels(bin: string): Promise<Pick<KnownModels, 'models' | 'labels'>> {
  try {
    return parseAgyModelsOutput(await runCli(bin, ['models'], 8000));
  } catch {
    return { models: [], labels: {} };
  }
}

/** Claude Code lists its models in reply to the `initialize` request of its stream-json protocol. No model runs. */
async function discoverClaudeModels(bin: string): Promise<KnownModels> {
  const known: KnownModels = { models: [], defaultModel: '', efforts: {}, labels: {} };
  try {
    const out = await runCli(bin, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--settings', '{"disableAllHooks":true}'], 8000,
    { input: '{"type":"control_request","request_id":"models","request":{"subtype":"initialize"}}\n' });
    const reply = out.split('\n').find(line => line.includes('"control_response"'));
    const listed: unknown = reply && JSON.parse(reply).response?.response?.models;
    if (!Array.isArray(listed)) return known;
    for (const item of listed) {
      // `default` ignores the model in the user's settings, and the UI has its own automatic choice.
      if (typeof item?.value !== 'string' || !item.value || item.value === 'default') continue;
      known.models.push(item.value);
      if (typeof item.displayName === 'string' && item.displayName) known.labels[item.value] = item.displayName;
      const levels: unknown = item.supportedEffortLevels;
      known.efforts[item.value] = REASONING_EFFORTS.filter(effort => Array.isArray(levels) && levels.includes(effort));
    }
  } catch { /* An older CLI does not answer. The automatic choice still works. */ }
  return known;
}

async function probeHarness(kind: HarnessKind, bin: string | null): Promise<RawHarnessProbe> {
  const raw: RawHarnessProbe = {
    kind, models: [], ...(kind === 'codex' ? { known: discoverCodexModels() } : {}),
    binaryPath: bin, version: null,
  };
  const hint = `Check PATH or set TRIFOLD_${kind.toUpperCase()}_BIN to the ${kind === 'cursor' ? 'cursor-agent' : kind} executable.`;
  try {
    if (!bin) return { ...raw, detail: 'Executable not found. ' + hint };
    const versionOut = await runCli(bin, ['--version'], 3000, { stdoutOnly: kind === 'claude' || kind === 'dsh' });
    if (!cliVersion(versionOut)) return { ...raw, detail: 'Cannot verify --version. ' + hint };
    raw.version = versionOut.split('\n')[0];
    if (kind === 'cursor') {
      raw.detail = cursorCliError(await runCli(bin, ['--help'], 5000, { stdoutOnly: true }));
      if (!raw.detail) raw.sandboxError = cursorSandboxError(process.cwd());
    } else if (kind === 'dsh') {
      raw.detail = dshVersionError(versionOut);
    } else {
      if (kind === 'claude') {
        raw.sandboxError = claudeSandboxError(versionOut);
        raw.known = await discoverClaudeModels(bin);
      }
      ({ models: raw.models, labels: raw.labels } = raw.known ?? await discoverAgyModels(bin));
    }
  } catch {
    raw.detail = 'CLI probe failed. ' + hint;
  }
  return raw;
}

function runAndCacheProbe(kind: HarnessKind, bin: string | null, key: string): Promise<RawHarnessProbe> {
  const promise = probeHarness(kind, bin).then((raw) => {
    detectCache.set(kind, { key, raw, fetchedAt: Date.now() });
    return raw;
  }).finally(() => {
    if (inflightProbes.get(kind)?.promise === promise) inflightProbes.delete(kind);
  });
  inflightProbes.set(kind, { key, promise });
  return promise;
}

function applySettings(raw: RawHarnessProbe, settings?: TrifoldSettings): HarnessStatus {
  const configured = settings?.defaultModels?.[raw.kind] || 'default';
  const dshModelError = raw.kind === 'dsh' && configured !== 'default'
    ? 'Clear the DSH model override in Settings. The headless profile controls the model.'
    : undefined;
  const detail = raw.detail ?? (settings?.permissionMode === 'full-access' ? undefined : raw.sandboxError) ?? dshModelError;
  // Claude Code's sandboxError applies to workspace-write workers only; planners run read-only without tools.
  // Cursor planners always pass --sandbox enabled, so sandbox errors still block planning.
  const plannerDetail = raw.detail ?? (raw.kind === 'cursor' ? raw.sandboxError : undefined) ?? dshModelError;
  const available = !detail;
  const plannerAvailable = !plannerDetail;
  const effort = resolveEffort(raw.kind, configured, settings?.defaultEffort ?? 'high', raw.known);
  const efforts = supportedEfforts(raw.kind, configured, raw.known);
  const discoveredDefault = raw.known
    ? raw.known.defaultModel
    : pickDefaultModelForEffort(raw.models, effort);
  // Without a configured model AGY gets only the effort, so do not name a model of another effort.
  const misleading = raw.kind === 'agy' && (agyModelEffort(discoveredDefault) ?? effort) !== effort;
  return {
    kind: raw.kind,
    available,
    plannerAvailable,
    binaryPath: raw.binaryPath,
    version: raw.version,
    models: raw.models,
    ...(raw.labels ? { modelLabels: raw.labels } : {}),
    defaultEffort: (raw.kind === 'agy' && agyModelEffort(configured)) || (efforts.length ? effort : 'none'),
    efforts,
    defaultModel: available ? (settings?.defaultModels?.[raw.kind] || (misleading ? '' : discoveredDefault)) : '',
    ...(detail ? { detail } : {}),
  };
}

async function detect(kind: HarnessKind, settings?: TrifoldSettings, opts?: HarnessDetectionOptions): Promise<HarnessStatus> {
  const bin = resolveHarnessBin(kind);
  const key = cacheKey(kind, bin);
  const cached = detectCache.get(kind);
  const keyMatches = cached?.key === key;

  if (!opts?.forceRefresh && keyMatches && cached) {
    if (Date.now() - cached.fetchedAt >= HARNESS_CACHE_TTL_MS && !inflightProbes.has(kind)) {
      void runAndCacheProbe(kind, bin, key).catch(() => {});
    }
    return applySettings(cached.raw, settings);
  }

  if (!opts?.forceRefresh) {
    const inflight = inflightProbes.get(kind);
    if (inflight && inflight.key === key) {
      return applySettings(await inflight.promise, settings);
    }
  }

  return applySettings(await runAndCacheProbe(kind, bin, key), settings);
}

export function detectHarnesses(settings?: TrifoldSettings, opts?: HarnessDetectionOptions): Promise<HarnessStatus[]> {
  return Promise.all(HARNESSES.map(kind => detect(kind, settings, opts)));
}
