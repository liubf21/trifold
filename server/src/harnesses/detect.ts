import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  accessSync, constants, copyFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  rmSync, statSync, symlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import pkg from '../../../package.json' with { type: 'json' };
import type { HarnessDetectionOptions } from '../../../shared/interfaces.ts';
import { agyModelEffort, CURSOR_AUTO, EFFORT_LEVELS, HARNESSES, isReasoningEffort, resolveModelChoice } from '../../../shared/types.ts';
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
export function dshVersionError(version: string, minimumRelease = '0.2.2', minimumRc = 1): string | undefined {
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

const cursorRunConfigs = (dataDir: string) => join(dataDir, 'cursor-config');
/** Written into a run's config directory once its worker has started. */
export const CURSOR_RUN_PID = 'trifold.pid';

/** Removes the config directories of Cursor runs that a crash or a kill left behind. */
export function sweepCursorConfigs(dataDir: string): void {
  let names: string[];
  try { names = readdirSync(cursorRunConfigs(dataDir)); } catch { return; }
  for (const name of names) {
    const dir = join(cursorRunConfigs(dataDir), name);
    try {
      let pid = 0;
      try { pid = Number(readFileSync(join(dir, CURSOR_RUN_PID), 'utf8')); } catch { /* Not started yet, or never. */ }
      if (pid > 1) {
        // A worker can outlive a crashed server. EPERM: something with this ID still runs.
        try { process.kill(HOST_PLATFORM === 'win32' ? pid : -pid, 0); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
      } else if (Date.now() - statSync(dir).mtimeMs < 60_000) continue;
      rmSync(dir, { recursive: true, force: true });
    } catch (error) { console.warn('Cannot remove a Cursor run configuration', error); }
  }
}

/**
 * Cursor saves the model of every run as the user's own choice in cli-config.json. Give each run a directory with a copy
 * of that file, and links to everything else there: resuming needs the real `chats`. Login, workspace trust and
 * sandbox.json do not depend on this directory. It lies in the data directory because commands in Cursor's sandbox can
 * write to the system's temporary one, and the copy holds the approval settings.
 */
export function createCursorConfig(cwd: string, dataDir: string): string {
  sweepCursorConfigs(dataDir);
  const source = cursorConfigDir(cwd);
  mkdirSync(join(source, 'chats'), { recursive: true });
  mkdirSync(cursorRunConfigs(dataDir), { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(cursorRunConfigs(dataDir), 'run-'));
  try {
    for (const name of readdirSync(source)) {
      const from = join(source, name), to = join(dir, name);
      if (name === 'cli-config.json') {
        copyFileSync(from, to);
        chmodSync(to, 0o600);
      } else if (!name.startsWith('cli-config.json') && name !== CURSOR_RUN_PID) { // Not its lock or temporary files, nor a file written here later.
        try { symlinkSync(from, to, 'junction'); }
        catch (error) {
          // Windows allows links to files only with a privilege.
          if (HOST_PLATFORM !== 'win32' || !statSync(from).isFile()) throw error;
          copyFileSync(from, to);
        }
      }
    }
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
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
export function cursorSandboxError(cwd: string, dir = cursorConfigDir(cwd)): string | undefined {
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
  labels: Record<string, string>;
  /** Of each model. Empty: it has no effort setting. Missing: not known. */
  efforts: Record<string, ReasoningEffort[]>;
  defaultEfforts?: Record<string, ReasoningEffort>;
  /** What the CLI itself is set to. */
  currentModel?: string;
  currentEffort?: ReasoningEffort;
  /** Cursor's full name for each model and effort; the key is empty for a model without one. */
  cursorNames?: Record<string, Partial<Record<ReasoningEffort | '', string>>>;
  /** DSH names a model together with its provider. */
  dshProvider?: string;
}

const noModels = (): KnownModels => ({ models: [], labels: {}, efforts: {} });
const effortOf = (value: unknown) => isReasoningEffort(value) ? value : undefined;

export const codexHome = () => process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');

export function discoverCodexModels(
  home = codexHome(),
): KnownModels {
  const found: string[] = [];
  const efforts: KnownModels['efforts'] = {};
  const defaultEfforts: Record<string, ReasoningEffort> = {};
  const labels: KnownModels['labels'] = {};
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const modelId = value.trim();
    if (modelId && !found.includes(modelId)) found.push(modelId);
  };
  // What the top level and each profile set. Only the top level and the profile it names are in effect.
  const sections = new Map<string, Record<string, string>>();
  try {
    const content = readFileSync(join(home, 'config.toml'), 'utf8');
    let section = '';
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        section = line.replace(/\s*#.*$/, '').replace(/["'\s]/g, '');
        continue;
      }
      const [, key, , value] = /^(model|model_reasoning_effort|profile)\s*=\s*(["'])(.*?)\2/.exec(line) ?? [];
      if (!key) continue;
      if (!sections.has(section)) sections.set(section, {});
      sections.get(section)![key] ??= value.trim();
      if (key === 'model') add(value);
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
        const known = EFFORT_LEVELS.filter(effort => listed.includes(effort));
        if (known.length) efforts[item.slug] = known;
        const own = effortOf(item.default_reasoning_level);
        if (own) defaultEfforts[item.slug] = own;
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
  const top = sections.get('');
  const active = { ...top, ...(top?.profile ? sections.get(`[profiles.${top.profile}]`) : undefined) };
  // Without a model there, Codex picks one itself. The first of the list would only be a guess.
  return { models: found, labels, efforts, defaultEfforts, currentModel: active.model || undefined, currentEffort: effortOf(active.model_reasoning_effort) };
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
  { cwd = process.cwd(), input, stdoutOnly, anyExit, probeHome, maxBuffer = 16 * 1024 * 1024 }: {
    cwd?: string; input?: string | ((child: ChildProcess, abort: (error: Error) => void) => void); stdoutOnly?: boolean; anyExit?: boolean; probeHome?: string; maxBuffer?: number;
  } = {},
): Promise<string> {
  return new Promise((res, rej) => {
    let launch;
    try {
      launch = harnessCommand(bin, args, cwd);
    } catch (error) {
      rej(error);
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      fn();
    };
    // A server started inside a worker has that worker's API address and IDs. A probe must not act with them.
    const env = withHarnessPath(process.env, bin);
    for (const key of Object.keys(env)) if (key.startsWith('TRIFOLD_')) delete env[key];
    if (probeHome) Object.assign(env, {
      HOME: probeHome, USERPROFILE: probeHome, CODEX_HOME: probeHome, CLAUDE_CONFIG_DIR: probeHome,
    });
    const options = { cwd, env, windowsVerbatimArguments: launch.windowsVerbatimArguments };
    let child: ChildProcess;
    let failure: Error | undefined;
    if (typeof input === 'function') {
      child = spawn(launch.file, launch.args, { ...options, stdio: ['pipe', 'pipe', 'ignore'] });
      child.once('error', error => settle(() => rej(error)));
      child.once('close', code => settle(() => {
        if (failure) rej(failure);
        else if (code !== 0) rej(new Error('CLI probe failed'));
        else res('');
      }));
    } else {
      child = execFile(launch.file, launch.args, { ...options, maxBuffer }, (err, stdout, stderr) => {
        settle(() => {
          if (err && !(anyExit && !failure && (stdout || (!stdoutOnly && stderr)))) rej(failure ?? err);
          else res(stdoutOnly ? stdout.trim() : stdout.trim() || stderr.trim());
        });
      });
    }
    probes.add(child);
    child.once('close', () => probes.delete(child));
    const abort = (error: Error) => {
      if (failure || settled) return;
      failure = error;
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      terminateProcess(child, 'SIGKILL');
      // Bound rejection even if process-tree termination fails or a process lingers.
      forceTimer = setTimeout(() => {
        child.kill('SIGKILL');
        child.unref();
        settle(() => rej(error));
      }, 1000);
      forceTimer.unref();
    };
    if (timeout > 0) timer = setTimeout(() => abort(new Error('CLI probe timed out')), timeout);
    child.stdin?.on('error', () => { /* The CLI exited before it read its input. */ });
    if (typeof input === 'function') input(child, abort);
    else child.stdin?.end(input);
  });
}

/** Cold-start CLIs under concurrent startup probes can briefly exceed a few seconds. */
export const HARNESS_PROBE_TIMEOUT_MS = 8_000;
const HARNESS_CACHE_TTL_MS = 10 * 60 * 1000;
/** A model list that could not be read is asked for again sooner. */
const HARNESS_RETRY_MS = 60 * 1000;
/** A first transient probe failure expires quickly instead of sticking for 10 minutes. */
const HARNESS_FAILURE_TTL_MS = 15 * 1000;

interface RawHarnessProbe {
  kind: HarnessKind;
  /** Read with this probe, so cached results need no new reads. */
  known: KnownModels;
  binaryPath: string | null;
  version: string | null;
  detail?: string;
  sandboxError?: string;
  /** True when spawning or running the CLI probe failed (timeout or non-zero/exec error). */
  probeFailed?: boolean;
}

interface CachedHarnessProbe {
  key: string;
  raw: RawHarnessProbe;
  expiresAt: number;
  /** True when an expired entry should re-probe synchronously once before backing off. */
  retrySync?: boolean;
}

const detectCache = new Map<HarnessKind, CachedHarnessProbe>();
/** Models of the last probe or launch, which are all a launch needs. */
const modelCache = new Map<HarnessKind, { key: string; bin: string | null; known: KnownModels; retryAt?: number }>();
const inflightModels = new Map<HarnessKind, { key: string; promise: Promise<void> }>();
const inflightProbes = new Map<HarnessKind, { key: string; promise: Promise<RawHarnessProbe> }>();
const latestProbeSeq = new Map<HarnessKind, number>();
let nextProbeSeq = 0;
export interface AgyAcpCapabilities {
  acpNative: boolean;
  fork: boolean;
  /** null when anchor-fork support was not yet probed on a legacy (non-antigravity-meta) ACP binary. */
  anchorFork: boolean | null;
  imagePrompt: boolean;
  systemPromptAppend: boolean;
}

const agyAcpCache = new Map<string, AgyAcpCapabilities>();
const agyAcpInflight = new Map<string, Promise<AgyAcpCapabilities | null>>();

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

export function parseAgyAcpCapabilities(output: string): AgyAcpCapabilities | null {
  let initMsg: Record<string, unknown> | undefined;
  let forkMsg: Record<string, unknown> | undefined;
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
    if (typeof msg.method === 'string') continue;
    if (msg.id === 1) initMsg = msg;
    else if (msg.id === 2) forkMsg = msg;
  }
  if (!initMsg || initMsg.error || !initMsg.result || typeof initMsg.result !== 'object') return null;
  const result = initMsg.result as {
    agentCapabilities?: {
      promptCapabilities?: { image?: unknown };
      sessionCapabilities?: { fork?: Record<string, unknown> | null; resume?: unknown; close?: unknown };
      session_capabilities?: { fork?: Record<string, unknown> | null; resume?: unknown; close?: unknown };
      _meta?: { antigravity?: { turnUsage?: unknown; anchorFork?: unknown; systemPrompt?: { append?: unknown } } };
    };
  };
  const caps = result.agentCapabilities;
  const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
  const agyMeta = caps?._meta?.antigravity;
  const fork = hasAgyAcpForkCapability(initMsg);
  const declarativeAnchor = fork && (
    Boolean((sessionCaps?.fork as Record<string, unknown> | undefined)?.messageId) ||
    agyMeta?.anchorFork === true
  );
  let anchorFork: boolean | null = !fork ? false : declarativeAnchor ? true : null;
  if (fork && !declarativeAnchor && forkMsg) {
    const err = forkMsg.error as { code?: unknown; message?: unknown } | undefined;
    anchorFork = Boolean(err && typeof err === 'object' && err.code === -32602
      && /fork point message|messageId/i.test(String(err.message ?? '')));
  }
  const hasResume = typeof sessionCaps?.resume === 'object' && sessionCaps.resume !== null;
  const acpNative = hasResume && agyMeta?.turnUsage === true;
  return {
    acpNative,
    fork,
    anchorFork,
    imagePrompt: caps?.promptCapabilities?.image === true,
    systemPromptAppend: agyMeta?.systemPrompt?.append === true,
  };
}

export function parseAgyAcpAnchorForkSupport(output: string): boolean | null {
  return parseAgyAcpCapabilities(output)?.anchorFork ?? null;
}

export function cachedAgyAcpCapabilities(): AgyAcpCapabilities | null {
  const bin = resolveHarnessBin('agy');
  if (!bin) return null;
  return agyAcpCache.get(cacheKey('agy', bin)) ?? null;
}

function runAgyAcpProbe(bin: string, probeAnchor: boolean): Promise<AgyAcpCapabilities | null> {
  return new Promise(resolve => {
    const probeHome = mkdtempSync(join(tmpdir(), 'trifold-agy-acp-'));
    let launch;
    try {
      launch = harnessCommand(bin, ['acp'], process.cwd());
    } catch {
      rmSync(probeHome, { recursive: true, force: true });
      resolve(null);
      return;
    }
    const env = withHarnessPath(process.env, bin);
    for (const key of Object.keys(env)) if (key.startsWith('TRIFOLD_')) delete env[key];
    Object.assign(env, { HOME: probeHome, USERPROFILE: probeHome });
    const child = spawn(launch.file, launch.args, {
      env, windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
    probes.add(child);
    let settled = false;
    let output = '';
    let sentForkProbe = false;
    let initCaps: AgyAcpCapabilities | null = null;
    const finish = (result: AgyAcpCapabilities | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin?.end();
      terminateProcess(child, 'SIGKILL');
      rmSync(probeHome, { recursive: true, force: true });
      resolve(result);
    };
    const timer = setTimeout(() => finish(initCaps), 5000);
    child.stderr?.resume();
    child.stdin?.on('error', () => { /* ACP exited before reading. */ });
    let pending = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      const lines = (pending + chunk).split('\n');
      pending = lines.pop() ?? '';
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
        if (typeof msg.method === 'string') continue;
        if (msg.id === 1) {
          initCaps = parseAgyAcpCapabilities(trimmed);
          if (!initCaps) return finish(null);
          const hasAgyMeta = Boolean((msg.result as { agentCapabilities?: { _meta?: { antigravity?: unknown } } } | undefined)
            ?.agentCapabilities?._meta?.antigravity);
          if (initCaps.fork && initCaps.anchorFork === null && (probeAnchor || hasAgyMeta)) {
            sentForkProbe = true;
            child.stdin?.write(JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/fork',
              params: {
                sessionId: 'trifold-anchor-probe',
                cwd: probeHome,
                mcpServers: [],
                _meta: { jetbrains: { air: { fork: { messageId: 'invalid-anchor' } } } },
              },
            }) + '\n');
          } else {
            return finish(initCaps);
          }
        } else if (msg.id === 2 && sentForkProbe) {
          return finish(parseAgyAcpCapabilities(output));
        }
      }
    });
    child.once('error', () => finish(null));
    child.once('close', () => {
      probes.delete(child);
      if (pending.trim()) output += '\n' + pending;
      const parsed = parseAgyAcpCapabilities(output);
      finish(sentForkProbe && parsed?.anchorFork === null ? null : parsed);
    });
    child.stdin?.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: ACP_CLIENT_INFO },
    }) + '\n');
  });
}

export async function checkAgyAcpCapabilities(opts?: { probeAnchor?: boolean }): Promise<AgyAcpCapabilities | null> {
  const bin = resolveHarnessBin('agy');
  if (!bin) return null;
  const wantAnchor = Boolean(opts?.probeAnchor);
  const key = cacheKey('agy', bin);
  const cached = agyAcpCache.get(key);
  if (cached && (!wantAnchor || cached.anchorFork !== null)) return cached;
  const inflightKey = key + '\0' + (wantAnchor ? '1' : '0');
  const inflight = agyAcpInflight.get(inflightKey);
  if (inflight) return inflight;
  const promise = runAgyAcpProbe(bin, wantAnchor)
    .then(parsed => {
      if (parsed) {
        if (agyAcpCache.size >= 16) agyAcpCache.clear();
        agyAcpCache.set(key, parsed);
      }
      return parsed;
    })
    .finally(() => {
      if (agyAcpInflight.get(inflightKey) === promise) agyAcpInflight.delete(inflightKey);
    });
  agyAcpInflight.set(inflightKey, promise);
  return promise;
}

export function cachedAgyAcpForkSupport(): boolean | null {
  return cachedAgyAcpCapabilities()?.fork ?? null;
}

export async function checkAgyAcpFork(): Promise<boolean | null> {
  const bin = resolveHarnessBin('agy');
  if (!bin) return null;
  const caps = await checkAgyAcpCapabilities();
  return caps ? caps.fork : false;
}

export function cachedAgyAcpAnchorForkSupport(): boolean | null {
  return cachedAgyAcpCapabilities()?.anchorFork ?? null;
}

export async function checkAgyAcpAnchorForkSupport(): Promise<boolean> {
  const caps = await checkAgyAcpCapabilities({ probeAnchor: true });
  return caps?.anchorFork === true;
}

export function cachedAgyAcpNativeSupport(): boolean | null {
  return cachedAgyAcpCapabilities()?.acpNative ?? null;
}

export async function checkAgyAcpNativeSupport(): Promise<boolean> {
  const caps = await checkAgyAcpCapabilities();
  return caps?.acpNative === true;
}

type AnchorHarness = 'codex' | 'claude';
const anchorCache = new Map<string, boolean>();
const anchorInflight = new Map<string, Promise<boolean>>();

function cachedAnchorSupport(kind: AnchorHarness): boolean | null {
  const bin = resolveHarnessBin(kind);
  return bin ? anchorCache.get(cacheKey(kind, bin)) ?? null : null;
}

async function probeAnchorSupport(kind: AnchorHarness, bin: string) {
  // Both probes stop at argument parsing/schema generation. Isolate even CLI
  // startup logs and config migrations from the user's actual state.
  const probeHome = mkdtempSync(join(tmpdir(), 'trifold-anchor-'));
  try {
    if (kind === 'claude') {
      const output = await runCli(bin, ['--resume-session-at'], 5000, { anyExit: true, probeHome });
      return /--resume-session-at[^\n]*(?:argument missing|missing argument|requires (?:an? )?argument)/i.test(output)
        && !/(?:unknown|unrecognized) option/i.test(output);
    }
    const dir = join(probeHome, 'schema');
    await runCli(bin, ['app-server', 'generate-json-schema', '--out', dir], 5000, { probeHome });
    const client = JSON.parse(readFileSync(join(dir, 'ClientRequest.json'), 'utf8'));
    const properties = client.definitions?.ThreadForkParams?.properties;
    return !!properties && ['threadId', 'lastTurnId', 'excludeTurns'].every(k => Object.hasOwn(properties, k))
      && client.oneOf?.some((request: { properties?: { method?: { enum?: string[] } } }) =>
        request.properties?.method?.enum?.includes('thread/fork')) === true;
  } finally {
    rmSync(probeHome, { recursive: true, force: true });
  }
}

async function checkAnchorSupport(kind: AnchorHarness): Promise<boolean> {
  const bin = resolveHarnessBin(kind);
  if (!bin) return false;
  const key = cacheKey(kind, bin);
  const cached = anchorCache.get(key);
  if (cached !== undefined) return cached;
  const pending = anchorInflight.get(key);
  if (pending) return pending;
  const promise = probeAnchorSupport(kind, bin).then(supported => {
    if (anchorCache.size >= 16) anchorCache.clear();
    anchorCache.set(key, supported);
    return supported;
  }, () => false).finally(() => anchorInflight.delete(key));
  anchorInflight.set(key, promise);
  return promise;
}

export const checkCodexAppServerFork = () => checkAnchorSupport('codex');
export const cachedCodexAppServerForkSupport = () => cachedAnchorSupport('codex');
export const checkClaudeResumeAtSupport = () => checkAnchorSupport('claude');
export const cachedClaudeResumeAtSupport = () => cachedAnchorSupport('claude');

function fileStamp(path: string | null): string {
  if (!path) return '';
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

const agySettings = () => join(homedir(), '.gemini', 'antigravity-cli', 'settings.json');

/** Changes with the CLI and with the files that hold the model it is set to. */
function cacheKey(kind: HarnessKind, bin: string | null): string {
  const parts = [bin ?? '', fileStamp(bin)];
  if (kind === 'agy') parts.push(fileStamp(agySettings()));
  if (kind === 'claude') {
    const user = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    for (const dir of [user, join(process.cwd(), '.claude')]) {
      parts.push(fileStamp(join(dir, 'settings.json')), fileStamp(join(dir, 'settings.local.json')));
    }
  }
  if (kind === 'dsh') {
    const profile = join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'profiles', 'headless');
    parts.push(fileStamp(join(profile, 'cordis.yml')), fileStamp(join(profile, 'cordis.patch.yml')));
  }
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

/** AGY lists one name per model and effort. Group them, and read which one its settings file names. */
export function parseAgyModels(out: string, settings: unknown): KnownModels {
  const known: KnownModels = { ...noModels(), defaultEfforts: {} };
  const listed: { model: string; effort: ReasoningEffort | null; label: string }[] = [];
  for (const rawLine of out.split('\n')) {
    const cleaned = (rawLine.split('\r').pop() ?? '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
    if (!cleaned || /^fetching\b/i.test(cleaned)) continue;
    const [token, ...name] = cleaned.split(/\s+/);
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(token)) continue;
    const effort = agyModelEffort(token);
    const model = effort ? token.slice(0, token.lastIndexOf('-')) : token;
    const label = name.join(' ');
    listed.push({ model, effort, label });
    if (!known.efforts[model]) {
      known.models.push(model);
      known.efforts[model] = [];
      const short = effort ? label.replace(/\s*\([^()]*\)$/, '') : label;
      if (short) known.labels[model] = short;
    }
    if (effort) {
      // AGY lists each model family's server-default effort first.
      known.defaultEfforts![model] ??= effort;
      known.efforts[model] = EFFORT_LEVELS.filter(level => level === effort || known.efforts[model].includes(level));
    }
  }
  if (!Object.keys(known.defaultEfforts!).length) delete known.defaultEfforts;
  // The settings hold the listed label. Without one, or with one no longer listed, AGY starts on the first of its list.
  const chosen = (settings as { model?: unknown } | null)?.model;
  const current = listed.find(item => item.label && item.label === chosen) ?? listed[0];
  if (current) known.currentModel = current.model;
  if (current?.effort) known.currentEffort = current.effort;
  return known;
}

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/**
 * Cursor runs only full names such as `model-high`, and describes models and efforts in a second list. Match the two by
 * the name shown, and offer only what has a full name.
 */
export function parseCursorModels(names: string, acp: string, config: unknown): KnownModels {
  const known: KnownModels = {
    models: [CURSOR_AUTO], labels: { [CURSOR_AUTO]: 'Auto' }, efforts: { [CURSOR_AUTO]: [] }, defaultEfforts: {},
    cursorNames: { [CURSOR_AUTO]: { '': CURSOR_AUTO } },
  };
  const level = (value: unknown) => effortOf(value === 'extra-high' ? 'xhigh' : value);
  type Option = { id?: unknown; currentValue?: unknown; options?: { value?: unknown }[] };
  const effortOption = (options: Option[]) => options.find(o => ['effort', 'reasoning', 'reasoning_effort'].includes(String(o?.id)));
  let listed: { value: string; name: string; configOptions?: Option[] }[] = [];
  for (const line of acp.split('\n')) {
    if (!line.includes('"models"')) continue;
    try {
      const reply = JSON.parse(line);
      if (reply.id === 2 && Array.isArray(reply.result?.models)) listed = reply.result.models;
    } catch { /* Not a reply. */ }
  }
  listed = listed.filter(item => typeof item?.value === 'string' && typeof item.name === 'string' && item.name && item.value !== 'default');

  // Fast variants are left out: they cost more, and nothing here says so.
  const full = names.split('\n').flatMap(line => {
    const [, id, label] = /^([a-z0-9][a-z0-9._-]*) - (.+)$/i.exec(line.trim()) ?? [];
    return id && !/-fast(?:-|$)/.test(id) ? [{ id, label }] : [];
  });
  const extra = /^(?:\s|\(NO ZDR\)|\((?:current|default|, )+\)|\d+[KM]\b|No Thinking\b|Thinking\b|Extra High\b|None\b|Minimal\b|Low\b|Medium\b|High\b|Max\b)*$/i;
  for (const item of listed) {
    const options = Array.isArray(item.configOptions) ? item.configOptions : [];
    const effort = effortOption(options);
    const offered = (Array.isArray(effort?.options) ? effort.options : []).flatMap(option => level(option?.value) ?? []);
    const thinking = options.find(option => option?.id === 'thinking')?.currentValue === 'true';
    const own = full.filter(({ id, label }) => label.startsWith(item.name) && extra.test(label.slice(item.name.length)) &&
      // A model's own name can end like an effort does.
      !listed.some(other => other.name.length > item.name.length && label.startsWith(other.name)) &&
      (thinking === /-thinking(?:-|$)/.test(id) || !options.some(option => option?.id === 'thinking')));
    const byEffort: Partial<Record<ReasoningEffort | '', string>> = {};
    if (!offered.length) {
      if (own.length !== 1) continue;
      byEffort[''] = own[0].id;
    } else {
      const plain: string[] = [];
      for (const { id } of own) {
        const suffix = level(/-(none|minimal|low|medium|extra-high|high|xhigh|max)$/.exec(id.replace(/-thinking(?=-|$)/, ''))?.[1]);
        if (!suffix) plain.push(id);
        else if (offered.includes(suffix)) byEffort[suffix] = id;
      }
      // One level may go without a suffix. Which one is certain only when it is the only one left.
      const unnamed = offered.filter(effort => !byEffort[effort]);
      if (plain.length === 1 && unnamed.length === 1) byEffort[unnamed[0]] = plain[0];
      if (!Object.keys(byEffort).length) continue;
    }
    known.models.push(item.value);
    known.labels[item.value] = item.name;
    known.efforts[item.value] = EFFORT_LEVELS.filter(effort => byEffort[effort]);
    known.cursorNames![item.value] = byEffort;
    const usual = level(effort?.currentValue);
    if (usual) known.defaultEfforts![item.value] = usual;
  }

  const selected = (config as { selectedModel?: { modelId?: unknown; parameters?: { id?: unknown; value?: unknown }[] } } | null)?.selectedModel;
  if (!selected) {
    // The list marks the full name in use. A fast variant counts as its model.
    const name = /^(\S+) - .*\([^()]*\bcurrent\b[^()]*\)\s*$/m.exec(names)?.[1].replace(/-fast(?=-|$)/, '');
    for (const [model, byEffort] of Object.entries(known.cursorNames!)) {
      const found = Object.entries(byEffort).find(([, full]) => full === name);
      if (found) return { ...known, currentModel: model, currentEffort: effortOf(found[0]) };
    }
  }
  const current = selected?.modelId === 'default' ? CURSOR_AUTO : selected?.modelId;
  if (typeof current === 'string' && known.efforts[current]) {
    known.currentModel = current;
    const parameters = Array.isArray(selected?.parameters) ? selected.parameters : [];
    known.currentEffort = level(parameters.find(p => ['effort', 'reasoning', 'reasoning_effort'].includes(String(p?.id)))?.value);
  }
  return known;
}

async function discoverCursorModels(bin: string): Promise<KnownModels> {
  const request = (id: number, method: string, params: object) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  const [names, acp] = await Promise.all([
    runCli(bin, ['models'], 8000, { stdoutOnly: true }).catch(() => ''),
    runCli(bin, ['acp'], 8000, {
      stdoutOnly: true,
      input: request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: ACP_CLIENT_INFO }) +
        request(2, 'cursor/list_available_models', {}),
    }).catch(() => ''),
  ]);
  return parseCursorModels(names, acp, readJson(join(cursorConfigDir(process.cwd()), 'cli-config.json')));
}

const DSH_EFFORTS: ReasoningEffort[] = ['off', 'low', 'high', 'max'];

/** Reads the composed profile that `dsh headless --dump-config` prints, and the built-in model list from its schema. */
export function parseDshModels(config: string, schema: string): KnownModels {
  const known = noModels();
  // ponytail: reads plain `key: value` lines, all this entry has. A computed value (`!!js`) counts as not known.
  const entry = (id: string) => config.split(/^(?=- id: )/m).find(part => part.startsWith(`- id: ${id}\n`)) ?? '';
  const scalar = (text: string) => {
    const value = text.trim();
    const [, quoted] = /^(?:"([^"\\]*)"|'([^']*)')$/.exec(value)?.filter(part => part !== undefined) ?? [];
    return quoted ?? (/^[\w@][\w@./:+-]*$/.test(value) ? value : undefined);
  };
  const field = (name: string) => scalar(new RegExp(`^    ${name}: (.+)$`, 'm').exec(entry('agent-default-model'))?.[1] ?? '');
  const [provider, model] = [field('provider'), field('model')];
  if (!provider || !model) return known;
  known.dshProvider = provider;
  known.currentModel = model;
  known.currentEffort = effortOf(field('reasoningEffort'));
  if (provider.startsWith('deepseek')) {
    const own = /^    models:\n((?:      .*\n?|    - .*\n?)+)/m.exec(entry('llm-deepseek'))?.[1];
    if (own) {
      for (const [, id] of own.matchAll(/^ +(?:- )?id: (.+)$/gm)) known.models.push(scalar(id) ?? '');
    } else {
      try {
        const defs = Object.values(JSON.parse(schema).$defs ?? {}) as { anyOf?: { properties?: Record<string, { default?: unknown }> }[] }[];
        const listed = defs.flatMap(def => def?.anyOf ?? []).map(shape => shape?.properties)
          .find(fields => fields?.reasoningEffort && Array.isArray(fields.models?.default) && fields.models.default.length)?.models.default;
        for (const item of (listed ?? []) as { id?: unknown; name?: unknown }[]) {
          if (typeof item?.id !== 'string') continue;
          known.models.push(item.id);
          if (typeof item.name === 'string' && item.name) known.labels[item.id] = item.name;
        }
      } catch { /* An older CLI has no schema. The current model is enough. */ }
    }
    known.models = [...new Set([model, ...known.models])].filter(Boolean);
    for (const id of known.models) known.efforts[id] = DSH_EFFORTS;
  } else known.models = [model];
  return known;
}

/**
 * Claude Code lists its models and answers with its settings over its stream-json protocol. No model runs. The settings
 * hold secrets too, so only the model fields leave this function.
 */
async function discoverClaudeModels(bin: string): Promise<KnownModels> {
  const known: KnownModels = { ...noModels(), defaultEfforts: {} };
  const request = (subtype: string) => JSON.stringify({ type: 'control_request', request_id: subtype, request: { subtype } }) + '\n';
  try {
    const out = await runCli(bin, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--settings', '{"disableAllHooks":true}'], 8000,
    { input: request('initialize') + request('get_settings') });
    const replies = out.split('\n').filter(line => line.includes('"control_response"')).map(line => {
      try { return JSON.parse(line).response?.response; } catch { return null; }
    });
    const listed: unknown = replies.find(reply => Array.isArray(reply?.models))?.models;
    const settings = replies.find(reply => reply?.effective || reply?.applied);
    const { model: chosen, effortLevel, modelSettings } = settings?.effective ?? {};
    const applied = settings?.applied?.model;
    const usual = (model: unknown) => effortOf(modelSettings?.[String(model)]?.effortLevel) ?? effortOf(effortLevel);
    const own = typeof chosen === 'string' && chosen ? chosen : undefined;
    for (const item of Array.isArray(listed) ? listed : []) {
      // `default` ignores the model in the user's settings.
      if (typeof item?.value !== 'string' || !item.value || item.value === 'default') continue;
      known.models.push(item.value);
      if (typeof item.displayName === 'string' && item.displayName) known.labels[item.value] = item.displayName;
      const levels: unknown = item.supportedEffortLevels;
      known.efforts[item.value] = EFFORT_LEVELS.filter(effort => Array.isArray(levels) && levels.includes(effort));
      const effort = usual(item.resolvedModel ?? item.value);
      if (effort) known.defaultEfforts![item.value] = effort;
      if (applied && item.resolvedModel === applied) {
        known.currentModel ??= own ?? item.value;
        // A name that is not listed, such as a full one, has the efforts of the model it stands for.
        if (own) known.efforts[own] ??= known.efforts[item.value];
      }
    }
    known.currentModel ??= own ?? (typeof applied === 'string' && applied ? applied : undefined);
    known.currentEffort = effortOf(settings?.applied?.effort) ?? usual(applied);
  } catch { /* An older CLI does not answer. The model stays unknown. */ }
  return known;
}

function discoverModels(kind: Exclude<HarnessKind, 'codex'>, bin: string): Promise<KnownModels> | KnownModels {
  switch (kind) {
    case 'claude': return discoverClaudeModels(bin);
    case 'cursor': return discoverCursorModels(bin);
    case 'agy': return runCli(bin, ['models'], 8000).then(out => parseAgyModels(out, readJson(agySettings())), noModels);
    case 'dsh': return Promise.all([
      runCli(bin, ['--profile', 'headless', '--dump-config'], 5000, { stdoutOnly: true }),
      // It exits with 1 when the profile only has warnings, after printing all of it.
      runCli(bin, ['--profile', 'headless', '--dump-config-schema'], 5000, { stdoutOnly: true, anyExit: true }).catch(() => ''),
    ]).then(([config, schema]) => parseDshModels(config + '\n', schema), noModels);
  }
}

async function probeHarness(kind: HarnessKind, bin: string | null): Promise<RawHarnessProbe> {
  const raw: RawHarnessProbe = {
    kind, known: kind === 'codex' ? discoverCodexModels() : noModels(),
    binaryPath: bin, version: null,
  };
  const hint = `Check PATH or set TRIFOLD_${kind.toUpperCase()}_BIN to the ${kind === 'cursor' ? 'cursor-agent' : kind} executable.`;
  try {
    if (!bin) return { ...raw, detail: 'Executable not found. ' + hint };
    const versionOut = await runCli(bin, ['--version'], HARNESS_PROBE_TIMEOUT_MS, { stdoutOnly: kind === 'claude' || kind === 'dsh' });
    if (!cliVersion(versionOut)) return { ...raw, detail: 'Cannot verify --version. ' + hint };
    raw.version = versionOut.split('\n')[0];
    if (kind === 'cursor') {
      raw.detail = cursorCliError(await runCli(bin, ['--help'], HARNESS_PROBE_TIMEOUT_MS, { stdoutOnly: true }));
      if (!raw.detail) raw.sandboxError = cursorSandboxError(process.cwd());
    } else if (kind === 'dsh') {
      raw.detail = dshVersionError(versionOut);
    } else if (kind === 'claude') raw.sandboxError = claudeSandboxError(versionOut);
    if (!raw.detail && kind !== 'codex') raw.known = await discoverModels(kind, bin);
  } catch (err) {
    const timedOut = err instanceof Error && err.message === 'CLI probe timed out';
    raw.detail = (timedOut ? 'CLI probe timed out. ' : 'CLI probe failed. ') + hint;
    raw.probeFailed = true;
  }
  return raw;
}

function keepModels(kind: HarnessKind, bin: string | null, key: string, known: KnownModels): KnownModels {
  // One failed read must not take away the names a working CLI needs for the models already chosen.
  const last = modelCache.get(kind);
  // Cursor's Auto needs no list, so it is there even when the list is not.
  const unread = kind === 'cursor' ? known.models.length < 2 : !known.currentModel && !known.models.length;
  // An older read that ends after the configuration changed must not replace a newer one.
  if (last && last.key !== key && cacheKey(kind, resolveHarnessBin(kind)) !== key) return known;
  const { currentModel, currentEffort } = known;
  // The list outlives a change of configuration. What the CLI was set to does not.
  const kept = unread && last?.bin === bin ? {
    ...last.known, ...(last.key !== key && { currentModel: undefined, currentEffort: undefined, dshProvider: undefined }),
    ...(currentModel && { currentModel, currentEffort }),
  } : known;
  modelCache.set(kind, { key, bin, known: kept, ...(unread && { retryAt: Date.now() + HARNESS_RETRY_MS }) });
  return kept;
}

function runAndCacheProbe(
  kind: HarnessKind,
  bin: string | null,
  key: string,
  { resetBackoff = false }: { resetBackoff?: boolean } = {},
): Promise<RawHarnessProbe> {
  const seq = ++nextProbeSeq;
  latestProbeSeq.set(kind, seq);
  const promise = probeHarness(kind, bin).then((raw) => {
    const isLatest = latestProbeSeq.get(kind) === seq;
    if (isLatest) raw.known = keepModels(kind, bin, key, raw.known);
    if (isLatest && (!detectCache.has(kind) || cacheKey(kind, resolveHarnessBin(kind)) === key)) {
      const prev = detectCache.get(kind);
      const probeFailed = Boolean(raw.probeFailed);
      const repeatedFailure = probeFailed && !resetBackoff && prev?.key === key && Boolean(prev.raw.probeFailed);
      const unread = !probeFailed && Boolean(raw.version) && (!raw.known.currentModel || modelCache.get(kind)?.retryAt !== undefined);
      const ttl = probeFailed
        ? (repeatedFailure ? HARNESS_CACHE_TTL_MS : HARNESS_FAILURE_TTL_MS)
        : (unread ? HARNESS_RETRY_MS : HARNESS_CACHE_TTL_MS);
      detectCache.set(kind, {
        key,
        raw,
        expiresAt: Date.now() + ttl,
        ...(probeFailed && !repeatedFailure ? { retrySync: true } : {}),
      });
    }
    return raw;
  }).finally(() => {
    if (inflightProbes.get(kind)?.promise === promise) inflightProbes.delete(kind);
  });
  inflightProbes.set(kind, { key, promise });
  return promise;
}

function applySettings(raw: RawHarnessProbe, settings?: TrifoldSettings): HarnessStatus {
  const { known } = raw;
  const detail = raw.detail ?? (settings?.permissionMode === 'full-access' ? undefined : raw.sandboxError);
  // Claude Code's sandboxError applies to workspace-write workers only; planners run read-only without tools.
  // Cursor planners always pass --sandbox enabled, so sandbox errors still block planning.
  const plannerDetail = raw.detail ?? (raw.kind === 'cursor' ? raw.sandboxError : undefined);
  const status: HarnessStatus = {
    kind: raw.kind,
    available: !detail,
    plannerAvailable: !plannerDetail,
    binaryPath: raw.binaryPath,
    version: raw.version,
    models: known.models,
    modelLabels: known.labels,
    modelEfforts: known.efforts,
    ...(known.defaultEfforts ? { modelDefaultEfforts: known.defaultEfforts } : {}),
    ...(known.currentModel ? { currentModel: known.currentModel } : {}),
    ...(known.currentEffort ? { currentEffort: known.currentEffort } : {}),
    defaultModel: '', defaultEffort: 'none', efforts: [],
    ...(detail ? { detail } : {}),
  };
  const choice = resolveModelChoice(raw.kind, status, settings);
  return {
    ...status, defaultModel: status.available ? choice.model ?? '' : '',
    defaultEffort: choice.effort ?? 'none', efforts: choice.efforts ?? [],
  };
}

/** The models last read for one harness, however old: launching reads them without waiting. */
export function lastHarnessModels(kind: HarnessKind): HarnessStatus | undefined {
  const known = modelCache.get(kind)?.known;
  return known && applySettings({ kind, known, binaryPath: null, version: null });
}

/** Reads the models of a harness that has no current ones, for a launch that is about to need them. Undefined when it has. */
export function prepareHarness(kind: HarnessKind): Promise<void> | undefined {
  const bin = resolveHarnessBin(kind);
  const key = cacheKey(kind, bin);
  const cached = modelCache.get(kind);
  if (!bin || (cached?.key === key && !(cached.retryAt && cached.retryAt <= Date.now()))) return undefined;
  if (kind === 'codex') {
    keepModels(kind, bin, key, discoverCodexModels());
    return undefined;
  }
  const inflight = inflightModels.get(kind);
  if (inflight?.key === key) return inflight.promise;
  const probe = inflightProbes.get(kind);
  const promise = (probe?.key === key ? probe.promise.then(() => {})
    : Promise.resolve(discoverModels(kind, bin)).then(known => { keepModels(kind, bin, key, known); }))
    .catch(() => {}).finally(() => { if (inflightModels.get(kind)?.promise === promise) inflightModels.delete(kind); });
  inflightModels.set(kind, { key, promise });
  return promise;
}

/** What to give the CLI for a model and effort: Cursor takes both in one name, and DSH needs the provider too. */
export function launchModel(kind: HarnessKind, model: string, effort: ReasoningEffort | null): { model: string; provider?: string } {
  const known = modelCache.get(kind)?.known;
  if (kind === 'cursor') return { model: known?.cursorNames?.[model]?.[effort ?? ''] ?? model };
  return { model, ...(kind === 'dsh' ? { provider: known?.dshProvider } : {}) };
}

async function detect(kind: HarnessKind, settings?: TrifoldSettings, opts?: HarnessDetectionOptions): Promise<HarnessStatus> {
  const bin = resolveHarnessBin(kind);
  const key = cacheKey(kind, bin);
  const cached = detectCache.get(kind);
  const keyMatches = cached?.key === key;

  if (!opts?.forceRefresh && keyMatches && cached) {
    if (Date.now() < cached.expiresAt) {
      return applySettings(cached.raw, settings);
    }
    if (!cached.retrySync) {
      if (!inflightProbes.has(kind)) {
        void runAndCacheProbe(kind, bin, key).catch(() => {});
      }
      return applySettings(cached.raw, settings);
    }
  }

  if (!opts?.forceRefresh) {
    const inflight = inflightProbes.get(kind);
    if (inflight && inflight.key === key) {
      return applySettings(await inflight.promise, settings);
    }
  }

  return applySettings(await runAndCacheProbe(kind, bin, key, { resetBackoff: Boolean(opts?.forceRefresh) }), settings);
}

export function detectHarnesses(settings?: TrifoldSettings, opts?: HarnessDetectionOptions): Promise<HarnessStatus[]> {
  return Promise.all(HARNESSES.map(kind => detect(kind, settings, opts)));
}
