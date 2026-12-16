import { execFile } from 'node:child_process';
import { accessSync, constants, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { HarnessDetectionOptions } from '../../../shared/interfaces.ts';
import { HARNESSES, REASONING_EFFORTS, supportsSeparateEffort } from '../../../shared/types.ts';
import type { HarnessKind, HarnessStatus, ReasoningEffort, TrifoldSettings } from '../../../shared/types.ts';

function executable(candidates: (string | undefined)[]): string | null {
  for (const path of candidates) {
    if (!path) continue;
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return resolve(path);
    } catch { /* Missing or inaccessible candidate. */ }
  }
  return null;
}

function binCandidates(name: string) {
  const home = homedir();
  return [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    join(home, '.local/bin'), join(home, '.npm-global/bin'), join(home, '.volta/bin'),
    join(home, '.bun/bin'), join(home, '.cargo/bin'), join(home, 'Library/pnpm'),
    join(home, '.local/share/pnpm'), '/opt/homebrew/bin', '/usr/local/bin',
  ].map(dir => join(dir, name));
}

export function harnessPath(bin: string): string {
  const dirs = [
    dirname(process.execPath),
    dirname(bin),
    join(homedir(), '.local/bin'),
    ...(process.env.PATH ?? '').split(delimiter),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);
  return [...new Set(dirs)].join(delimiter);
}

export function resolveCodexBin(): string | null {
  const bin = executable([process.env.TRIFOLD_CODEX_BIN, ...binCandidates('codex'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex']);
  if (bin) return bin;
  const root = join(homedir(), '.nvm/versions/node');
  try {
    return executable(readdirSync(root).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(version => join(root, version, 'bin/codex')));
  } catch { return null; }
}

export function resolveAgyBin(): string | null {
  return executable([process.env.TRIFOLD_AGY_BIN, ...binCandidates('agy')]);
}

export function resolveClaudeBin(): string | null {
  return executable([process.env.TRIFOLD_CLAUDE_BIN, ...binCandidates(process.platform === 'win32' ? 'claude.exe' : 'claude')]);
}

export function resolveDshBin(): string | null {
  return executable([process.env.TRIFOLD_DSH_BIN, ...binCandidates('dsh')]);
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

const resolvers: Record<HarnessKind, () => string | null> = {
  codex: resolveCodexBin, agy: resolveAgyBin, claude: resolveClaudeBin, dsh: resolveDshBin,
  cursor: () => executable([process.env.TRIFOLD_CURSOR_BIN, ...binCandidates('cursor-agent')]),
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

function runCli(
  bin: string, args: string[], timeout: number, { input, stdoutOnly }: { input?: string; stdoutOnly?: boolean } = {},
): Promise<string> {
  return new Promise((res, rej) => {
    const env = { ...process.env, PATH: harnessPath(bin) };
    const child = execFile(bin, args, { env, timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) rej(err);
      else res(stdoutOnly ? stdout.trim() : stdout.trim() || stderr.trim());
    });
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
