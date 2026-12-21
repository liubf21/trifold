import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { globSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  effectiveRemoteExecutionMode, isRemoteExecutionMode, supportsRemoteHarness,
  type GoalRemoteConfig, type HarnessKind, type RemoteHarnessProbe, type SshDirectoryListing, type SshHostEntry, type SshTestResult,
} from '../../../shared/types.ts';

export class InvalidRemoteConfigError extends Error {}

export interface RemoteProcessHandle {
  mode: 'pgid';
  id: number;
}

export interface RemoteCodexBaseline {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

const SSH_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._@:[\]/-]*$/;
const MAX_SSH_TARGET_LEN = 255;
const MAX_REMOTE_CWD_LEN = 1024;
const DEFAULT_SSH_TIMEOUT_MS = 8_000;
const REMOTE_SESSION_ID_RE = /^\w[\w-]*$/;

export function sshBinPath(override?: string): string {
  return override?.trim() || process.env.TRIFOLD_SSH_BIN?.trim() || 'ssh';
}

function sshPath(): string {
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter),
    '/usr/bin',
    '/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);
  return [...new Set(dirs)].join(delimiter);
}

/** Clean env for remote-harness SSH child processes: keeps SSH auth/PATH, strips TRIFOLD_* vars. */
export function remoteSshEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: sshPath() };
  for (const key of Object.keys(env)) {
    if (key.startsWith('TRIFOLD_')) delete env[key];
  }
  return env;
}

function validRemotePath(path: string) {
  return path.length <= MAX_REMOTE_CWD_LEN && !/[\0\r\n]/.test(path) && path.trimEnd() === path;
}

export function normalizeGoalRemote(input: unknown): GoalRemoteConfig | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidRemoteConfigError('remote must be an object with sshTarget and remoteCwd, or null');
  }
  const obj = input as Record<string, unknown>;
  const sshTarget = typeof obj.sshTarget === 'string' ? obj.sshTarget.trim() : '';
  const remoteCwd = typeof obj.remoteCwd === 'string' ? obj.remoteCwd.trim() : '';

  if (!sshTarget) {
    throw new InvalidRemoteConfigError('remote.sshTarget is required');
  }
  if (sshTarget.length > MAX_SSH_TARGET_LEN || !SSH_TARGET_RE.test(sshTarget)) {
    throw new InvalidRemoteConfigError(
      'remote.sshTarget must be an SSH host alias or user@host without spaces, shell metacharacters, or leading "-"',
    );
  }
  if (!remoteCwd) {
    throw new InvalidRemoteConfigError('remote.remoteCwd is required');
  }
  if (!validRemotePath(remoteCwd)) {
    throw new InvalidRemoteConfigError('remote.remoteCwd must be a single-line path up to 1024 characters');
  }
  const rawMode = obj.executionMode;
  if (rawMode !== undefined && rawMode !== null && rawMode !== '') {
    if (!isRemoteExecutionMode(rawMode)) {
      throw new InvalidRemoteConfigError('remote.executionMode must be one of: local-ssh, remote-harness');
    }
    if (rawMode === 'remote-harness') {
      return { sshTarget, remoteCwd, executionMode: 'remote-harness' };
    }
  }
  return { sshTarget, remoteCwd };
}

export function sameGoalRemote(
  a: GoalRemoteConfig | null | undefined,
  b: GoalRemoteConfig | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.sshTarget === b.sshTarget &&
    a.remoteCwd === b.remoteCwd &&
    effectiveRemoteExecutionMode(a) === effectiveRemoteExecutionMode(b);
}

/** True when local vs remote, the remote host, or the remote execution mode changed (sessions cannot cross domains). */
export function remoteExecutionDomainChanged(
  a: GoalRemoteConfig | null | undefined,
  b: GoalRemoteConfig | null | undefined,
): boolean {
  if (!a && !b) return false;
  if (!a || !b) return true;
  return a.sshTarget !== b.sshTarget || effectiveRemoteExecutionMode(a) !== effectiveRemoteExecutionMode(b);
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Build a POSIX-safe `cd` command while preserving leading `~` expansion on the remote host. */
export function formatRemoteCd(remoteCwd: string): string {
  if (remoteCwd === '~') return 'cd -- ~';
  if (remoteCwd.startsWith('~/')) return `cd -- ~/${shellSingleQuote(remoteCwd.slice(2))}`;
  return `cd -- ${shellSingleQuote(remoteCwd)}`;
}

/** The local shell must pass the entire command literally to the remote shell. */
export function formatSshExample(remote: GoalRemoteConfig): string {
  const command = formatRemoteCd(remote.remoteCwd) + ' && <cmd>';
  return `ssh -o BatchMode=yes -- ${remote.sshTarget} ${shellSingleQuote(command)}`;
}

function formatSshFailure(remote: GoalRemoteConfig, err: unknown, stderr: string): string {
  const detail = stderr.trim().split('\n').map((l) => l.trim()).filter(Boolean).slice(-2).join(' | ');
  const e = err as { code?: unknown; killed?: boolean; signal?: string; message?: string };
  if (e?.code === 'ENOENT') {
    return 'SSH executable not found on this machine (check PATH or TRIFOLD_SSH_BIN).';
  }
  if (e?.killed || e?.signal === 'SIGKILL' || e?.signal === 'SIGTERM') {
    return `SSH check timed out connecting to ${remote.sshTarget} (verify network, VPN, or ~/.ssh/config).`;
  }
  if (/no such file or directory|not a directory|can't cd to/i.test(detail)) {
    return `Remote directory does not exist on ${remote.sshTarget}: ${remote.remoteCwd}${detail ? ` (${detail})` : ''}`;
  }
  if (/permission denied|publickey|host key verification failed|passphrase/i.test(detail)) {
    return `Non-interactive SSH authentication failed for ${remote.sshTarget} (${detail}). Configure key auth or ControlMaster in ~/.ssh/config.`;
  }
  return `SSH check failed for ${remote.sshTarget}:${remote.remoteCwd}${detail ? ` (${detail})` : e?.message ? ` (${e.message})` : ''}`;
}

export function listSshHosts(opts?: { configPath?: string; homeDir?: string }): SshHostEntry[] {
  const home = opts?.homeDir ?? homedir();
  const rootConfig = opts?.configPath ?? join(home, '.ssh', 'config');
  const sshDir = dirname(rootConfig);
  const visited = new Set<string>();
  const entries = new Map<string, SshHostEntry>();

  const parseFile = (filePath: string, depth: number) => {
    if (depth > 3) return;
    const resolved = resolve(filePath);
    if (visited.has(resolved)) return;
    visited.add(resolved);
    let raw: string;
    try {
      if (!statSync(resolved, { throwIfNoEntry: false })?.isFile()) return;
      raw = readFileSync(resolved, 'utf8');
    } catch {
      return;
    }

    let currentAliases: string[] = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.replace(/(^|\s)#.*$/, '').trim();
      if (!line) continue;
      const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(line);
      if (!match) continue;
      const key = match[1].toLowerCase();
      const value = match[2].trim();

      if (key === 'include') {
        const patterns = value.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
        for (const rawPattern of patterns) {
          const cleaned = rawPattern.replace(/^['"]|['"]$/g, '');
          if (!cleaned) continue;
          const expanded = cleaned.startsWith('~/')
            ? join(home, cleaned.slice(2))
            : isAbsolute(cleaned)
              ? cleaned
              : join(sshDir, cleaned);
          if (/[*?[\]]/.test(expanded)) {
            try {
              for (const matched of globSync(expanded).sort()) parseFile(matched, depth + 1);
            } catch { /* Ignore unreadable include patterns. */ }
          } else {
            parseFile(expanded, depth + 1);
          }
        }
        continue;
      }

      if (key === 'match') {
        currentAliases = [];
        continue;
      }

      if (key === 'host') {
        const tokens = value.split(/\s+/).filter(Boolean);
        currentAliases = [];
        for (const token of tokens) {
          if (/[*?!]/.test(token) || !SSH_TARGET_RE.test(token) || token.length > MAX_SSH_TARGET_LEN) continue;
          currentAliases.push(token);
          if (!entries.has(token)) entries.set(token, { alias: token });
        }
        continue;
      }

      if (currentAliases.length === 0) continue;
      const cleanedVal = value.replace(/^['"]|['"]$/g, '');
      if (key === 'hostname' && cleanedVal) {
        for (const alias of currentAliases) {
          const entry = entries.get(alias);
          if (entry && !entry.hostName) entry.hostName = cleanedVal;
        }
      } else if (key === 'user' && cleanedVal) {
        for (const alias of currentAliases) {
          const entry = entries.get(alias);
          if (entry && !entry.user) entry.user = cleanedVal;
        }
      }
    }
  };

  parseFile(rootConfig, 0);
  return [...entries.values()];
}

const exec = promisify(execFile);

function sshArgs(remote: GoalRemoteConfig) {
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', remote.sshTarget];
}

function sshOptions(timeout: number) {
  return { env: { ...process.env, PATH: sshPath() }, timeout, killSignal: 'SIGKILL' as const, maxBuffer: 64 * 1024 };
}

export class SshReadError extends Error {}

export async function readSshWorkspace(config: GoalRemoteConfig, script: string, maxBuffer: number) {
  const remote = normalizeGoalRemote(config);
  if (!remote) throw new InvalidRemoteConfigError('SSH workspace required');
  const command = `${formatRemoteCd(remote.remoteCwd)} && node --input-type=commonjs -e ${shellSingleQuote(script)}`;
  try {
    const bin = process.env.TRIFOLD_SSH_BIN?.trim() || 'ssh';
    const { stdout } = await exec(bin, [...sshArgs(remote), command], {
      ...sshOptions(30_000), maxBuffer, encoding: 'buffer',
    });
    return stdout;
  } catch (err) {
    // execFile errors include the entire command. Do not echo it or remote logs into the API.
    const e = err as { code?: unknown; killed?: boolean };
    if (e.code === 127) throw new SshReadError('远端非交互 SSH 环境需要可用的 Node.js（node）。');
    if (e.killed) throw new SshReadError('SSH 会话读取超时，请检查连接后重试。');
    throw new SshReadError('无法读取远端会话，请检查 SSH 连接、工作目录和远端 Node.js。');
  }
}

export class SshDirectoryError extends Error {}

const DIRECTORY_LIMIT = 100;
// NUL framing keeps login banners and names containing newlines out of the path list.
const listDirectories = String.raw`
  [ -r . ] && [ -x . ] || exit 1
  printf '\000%s\000' "$PWD"
  n=0
  for dir in */; do
    [ -d "$dir" ] || continue
    printf '%s\000' "$dir"
    n=$((n+1))
    [ "$n" -gt ${DIRECTORY_LIMIT} ] && break
  done
  exit 0
`;

export async function listSshDirectories(input: unknown): Promise<SshDirectoryListing> {
  const remote = normalizeGoalRemote(input);
  if (!remote) throw new InvalidRemoteConfigError('SSH workspace required');
  const bin = process.env.TRIFOLD_SSH_BIN?.trim() || 'ssh';
  const command = `${formatRemoteCd(remote.remoteCwd)} && sh -c ${shellSingleQuote(listDirectories)}`;
  let stdout: string;
  try {
    ({ stdout } = await exec(bin, [...sshArgs(remote), command], sshOptions(DEFAULT_SSH_TIMEOUT_MS)));
  } catch (err) {
    if ((err as { killed?: boolean }).killed) throw new SshDirectoryError('SSH 目录读取超时，请重试。');
    throw new SshDirectoryError('无法浏览远端目录，请检查 SSH 连接、路径和读取权限。');
  }
  const [, path, ...entries] = stdout.split('\0');
  if (!path?.startsWith('/') || !validRemotePath(path) || entries.pop() !== '' ||
      entries.some(entry => !/^[^./][^/]*\/$/.test(entry))) {
    throw new SshDirectoryError('无法识别远端目录，请手动输入路径。');
  }
  const prefix = path === '/' ? path : path + '/';
  const directories = entries.slice(0, DIRECTORY_LIMIT)
    .map(entry => entry.slice(0, -1))
    .filter(name => validRemotePath(prefix + name));
  return { path, directories, truncated: entries.length > DIRECTORY_LIMIT };
}

async function diagnoseReuse(bin: string, args: string[]): Promise<NonNullable<SshTestResult['reuse']>> {
  const probeOptions = sshOptions(1_500);
  // A successful directory check must not depend on support for OpenSSH diagnostics.
  const config = await exec(bin, ['-G', ...args], probeOptions).then(r => r.stdout, () => null);
  if (!config) return 'unknown';
  const master = /^controlmaster[ \t]+(\S+)/im.exec(config)?.[1].toLowerCase();
  const persist = /^controlpersist[ \t]+(\S+)/im.exec(config)?.[1].toLowerCase();
  const path = /^controlpath[ \t]+(.+)$/im.exec(config)?.[1].trim();
  if (!master || !persist) return 'unknown';
  if (!path || path.toLowerCase() === 'none') return 'disabled';

  // Check after cd + pwd: this may be the first connection, not a cache hit.
  const available = await exec(bin, ['-O', 'check', ...args], probeOptions).then(() => true, () => false);
  if (available) return 'available';
  return master === 'auto' && persist !== 'no' && persist !== 'false' ? 'configured' : 'disabled';
}

const REMOTE_PATH_SETUP = [
  'for _tf_d in "$HOME/.local/bin" "$HOME/.npm-global/bin" "$HOME/.volta/bin" "$HOME/.bun/bin" "$HOME/.cargo/bin" "$HOME/Library/pnpm" "$HOME/.local/share/pnpm" "/opt/homebrew/bin" "/usr/local/bin"; do',
  '  [ -d "$_tf_d" ] && case ":${PATH:-}:" in *":$_tf_d:"*) ;; *) PATH="${PATH:+$PATH:}$_tf_d" ;; esac',
  'done',
  '_tf_nvm=""',
  'for _tf_d in "$HOME/.nvm/versions/node"/*/bin; do',
  '  [ -d "$_tf_d" ] && _tf_nvm="$_tf_d"',
  'done',
  '[ -n "$_tf_nvm" ] && case ":${PATH:-}:" in *":$_tf_nvm:"*) ;; *) PATH="${PATH:+$PATH:}$_tf_nvm" ;; esac',
  'export PATH',
].join('\n');

const REMOTE_BASELINE_NODE_SCRIPT = String.raw`
const fs = require('fs');
const fd = fs.openSync(process.argv[1], 'r');
try {
  const size = fs.fstatSync(fd).size;
  const num = (...vals) => vals.find(v => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  for (let len = 16384; ; len *= 2) {
    const start = Math.max(0, size - len);
    const buf = Buffer.alloc(size - start);
    const bytes = fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8', 0, bytes).split('\n');
    for (let i = lines.length - 1; i >= (start ? 1 : 0); i--) {
      if (!lines[i].includes('total_token_usage')) continue;
      let row;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      const p = row && row.payload;
      if (!p || row.type !== 'event_msg' || p.type !== 'token_count') continue;
      const u = p.info && p.info.total_token_usage;
      if (!u || typeof u !== 'object') continue;
      const d = u.input_tokens_details || u.prompt_tokens_details || {};
      const input = num(u.input_tokens, u.inputTokens, u.prompt_tokens, u.promptTokens);
      if (input === undefined) continue;
      const cached = num(u.cached_input_tokens, u.cachedInputTokens, u.cache_read_input_tokens, u.cached_tokens, d.cached_tokens) || 0;
      const write = num(u.cache_creation_input_tokens, u.cache_write_input_tokens, u.cache_creation_tokens, d.cache_creation_tokens) || 0;
      const out = num(u.output_tokens, u.outputTokens, u.completion_tokens) || 0;
      process.stdout.write([input, cached, write, out].join(','));
      process.exit(0);
    }
    if (!start) break;
  }
} finally { fs.closeSync(fd); }
`.trim();

const REMOTE_BASELINE_PY_SCRIPT = String.raw`
import json, os, sys
p = sys.argv[1]
size = os.path.getsize(p)
def num(*vals):
    for v in vals:
        if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0:
            return int(v)
    return None
with open(p, 'rb') as f:
    length = 16384
    while True:
        start = max(0, size - length)
        f.seek(start)
        lines = f.read(size - start).decode('utf-8', 'replace').split('\n')
        for i in range(len(lines) - 1, 0 if start else -1, -1):
            if 'total_token_usage' not in lines[i]:
                continue
            try:
                row = json.loads(lines[i])
            except Exception:
                continue
            pl = row.get('payload') if isinstance(row, dict) else None
            if not isinstance(pl, dict) or row.get('type') != 'event_msg' or pl.get('type') != 'token_count':
                continue
            u = (pl.get('info') or {}).get('total_token_usage') if isinstance(pl.get('info'), dict) else None
            if not isinstance(u, dict):
                continue
            d = u.get('input_tokens_details') or u.get('prompt_tokens_details') or {}
            if not isinstance(d, dict):
                d = {}
            inp = num(u.get('input_tokens'), u.get('inputTokens'), u.get('prompt_tokens'), u.get('promptTokens'))
            if inp is None:
                continue
            cached = num(u.get('cached_input_tokens'), u.get('cachedInputTokens'), u.get('cache_read_input_tokens'), u.get('cached_tokens'), d.get('cached_tokens')) or 0
            write = num(u.get('cache_creation_input_tokens'), u.get('cache_write_input_tokens'), u.get('cache_creation_tokens'), d.get('cache_creation_tokens')) or 0
            out = num(u.get('output_tokens'), u.get('outputTokens'), u.get('completion_tokens')) or 0
            sys.stdout.write(f"{inp},{cached},{write},{out}")
            sys.exit(0)
        if start == 0:
            break
        length *= 2
`.trim();

/** Non-multiplexed, non-PTY SSH flags for remote-harness execution and isolated probes. */
export function remoteHarnessSshArgs(remote: GoalRemoteConfig, connectTimeoutSeconds = 10): string[] {
  return [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${connectTimeoutSeconds}`,
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ControlPersist=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '--',
    remote.sshTarget,
  ];
}

const REMOTE_ISOLATOR_DETECT = [
  '_tf_iso=""',
  'if command -v setsid >/dev/null 2>&1 && setsid sh -c "exit 0" >/dev/null 2>&1; then',
  '  _tf_iso="setsid"',
  'elif command -v python3 >/dev/null 2>&1 && python3 -c "import os" >/dev/null 2>&1; then',
  '  _tf_iso="python3"',
  'elif command -v perl >/dev/null 2>&1 && perl -MPOSIX -e 0 >/dev/null 2>&1; then',
  '  _tf_iso="perl"',
  'fi',
].join('\n');

export function buildRemoteCodexInvocation(opts: {
  remote: GoalRemoteConfig;
  codexArgsBeforeStdin: string[];
  includePwdCwd: boolean;
  baselineSessionId?: string | null;
  token?: string;
}): { bin: string; args: string[]; env: NodeJS.ProcessEnv; token: string } {
  const remote = normalizeGoalRemote(opts.remote);
  if (!remote) throw new InvalidRemoteConfigError('SSH workspace required');
  const token = opts.token ?? randomBytes(8).toString('hex');
  if (opts.baselineSessionId && !REMOTE_SESSION_ID_RE.test(opts.baselineSessionId)) {
    throw new InvalidRemoteConfigError('Invalid remote session ID');
  }
  const quotedArgs = [
    ...opts.codexArgsBeforeStdin.map(shellSingleQuote),
    ...(opts.includePwdCwd ? ['-C', '"$PWD"'] : []),
    "'-'",
  ].join(' ');

  const baselineBlock = opts.baselineSessionId ? [
    '_tf_ch="${CODEX_HOME:-$HOME/.codex}"',
    '_tf_rollout=""',
    `for _tf_f in "$_tf_ch"/sessions/[0-9]*/[0-9]*/[0-9]*/rollout-*-${shellSingleQuote(opts.baselineSessionId)}.jsonl; do`,
    '  [ -f "$_tf_f" ] && _tf_rollout="$_tf_f"',
    'done',
    'if [ -n "$_tf_rollout" ]; then',
    '  _tf_base=""',
    '  if command -v node >/dev/null 2>&1; then',
    `    _tf_base=$(node -e ${shellSingleQuote(REMOTE_BASELINE_NODE_SCRIPT)} "$_tf_rollout" 2>/dev/null || true)`,
    '  elif command -v python3 >/dev/null 2>&1; then',
    `    _tf_base=$(python3 -c ${shellSingleQuote(REMOTE_BASELINE_PY_SCRIPT)} "$_tf_rollout" 2>/dev/null || true)`,
    '  fi',
    `  [ -n "$_tf_base" ] && printf '\\n__TRIFOLD_REMOTE_BASELINE__:%s:%s\\n' ${shellSingleQuote(token)} "$_tf_base" >&2`,
    'fi',
  ].join('\n') : '';

  const script = [
    'set -u',
    `${formatRemoteCd(remote.remoteCwd)} || exit 66`,
    REMOTE_PATH_SETUP,
    '_tf_bin=$(command -v codex 2>/dev/null || true)',
    'if [ -z "$_tf_bin" ]; then',
    `  printf '%s\\n' 'Remote codex executable not found in non-interactive PATH.' >&2`,
    '  exit 127',
    'fi',
    REMOTE_ISOLATOR_DETECT,
    'if [ -z "$_tf_iso" ]; then',
    `  printf '%s\\n' 'Remote host lacks process-group isolation support (requires setsid, python3, or perl).' >&2`,
    '  exit 69',
    'fi',
    baselineBlock,
    `_tf_token=${shellSingleQuote(token)}`,
    '_tf_wrapper_pid=$$',
    '_tf_sshd_pid=$PPID',
    'exec 3<&0',
    `_tf_runner='printf "\\n__TRIFOLD_REMOTE_PROC__:%s:pgid:%s\\n" "$1" "$$" >&2; printf "\\n__TRIFOLD_REMOTE_START__:%s\\n" "$1"; shift; exec "$@"'`,
    'if [ "$_tf_iso" = "setsid" ]; then',
    `  setsid sh -c "$_tf_runner" _ "$_tf_token" "$_tf_bin" ${quotedArgs} <&3 &`,
    'elif [ "$_tf_iso" = "python3" ]; then',
    `  python3 -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' sh -c "$_tf_runner" _ "$_tf_token" "$_tf_bin" ${quotedArgs} <&3 &`,
    'else',
    `  perl -MPOSIX -e 'POSIX::setsid() != -1 or exit 126; exec @ARGV or exit 127' sh -c "$_tf_runner" _ "$_tf_token" "$_tf_bin" ${quotedArgs} <&3 &`,
    'fi',
    '_tf_child=$!',
    'exec 3<&-',
    '(',
    "  trap '' HUP",
    '  while [ -n "$_tf_child" ] && [ "$_tf_child" -gt 1 ] && (kill -0 "$_tf_child" 2>/dev/null || kill -0 "-$_tf_child" 2>/dev/null); do',
    '    _tf_cur=$(ps -o ppid= -p "$_tf_wrapper_pid" 2>/dev/null | tr -d " ")',
    '    if [ -z "$_tf_cur" ] || [ "$_tf_cur" != "$_tf_sshd_pid" ] || ! kill -0 "$_tf_sshd_pid" 2>/dev/null; then',
    '      kill -TERM "-$_tf_child" 2>/dev/null || kill -TERM "$_tf_child" 2>/dev/null || true',
    '      sleep 2',
    '      kill -KILL "-$_tf_child" 2>/dev/null || kill -KILL "$_tf_child" 2>/dev/null || true',
    '      exit 0',
    '    fi',
    '    sleep 1',
    '  done',
    ') </dev/null >/dev/null 2>&1 &',
    '_tf_wd=$!',
    '_tf_on_hup() {',
    '  kill "$_tf_wd" 2>/dev/null || true',
    '  if [ -n "$_tf_child" ] && [ "$_tf_child" -gt 1 ]; then',
    '    kill -TERM "-$_tf_child" 2>/dev/null || true',
    '    sleep 2',
    '    kill -KILL "-$_tf_child" 2>/dev/null || true',
    '  fi',
    '  exit 143',
    '}',
    "trap '_tf_on_hup' HUP TERM INT",
    '_tf_ec=0',
    'wait "$_tf_child" || _tf_ec=$?',
    'kill "$_tf_wd" 2>/dev/null || true',
    'if [ -n "$_tf_child" ] && [ "$_tf_child" -gt 1 ]; then',
    '  if kill -0 "-$_tf_child" 2>/dev/null; then',
    '    kill -KILL "-$_tf_child" 2>/dev/null || true',
    '    _tf_i=0',
    '    while kill -0 "-$_tf_child" 2>/dev/null && [ "$_tf_i" -lt 40 ]; do',
    '      kill -KILL "-$_tf_child" 2>/dev/null || true',
    '      sleep 0.05 2>/dev/null || sleep 1',
    '      _tf_i=$((_tf_i + 1))',
    '    done',
    '  fi',
    '  if ! kill -0 "-$_tf_child" 2>/dev/null; then',
    `    printf '\\n__TRIFOLD_REMOTE_EXIT__:%s:%s\\n' "$_tf_token" "$_tf_ec" >&2`,
    '  fi',
    'fi',
    'exit "$_tf_ec"',
  ].filter(Boolean).join('\n');

  return {
    bin: sshBinPath(),
    args: [...remoteHarnessSshArgs(remote, 10), `exec sh -c ${shellSingleQuote(script)}`],
    env: remoteSshEnv(),
    token,
  };
}

export function isRemoteStartMarker(line: string, token: string): boolean {
  return line === `__TRIFOLD_REMOTE_START__:${token}`;
}

export function parseRemoteControlLine(
  line: string,
  token: string,
): { proc?: RemoteProcessHandle; baseline?: RemoteCodexBaseline; exitCode?: number } | null {
  const procPrefix = `__TRIFOLD_REMOTE_PROC__:${token}:`;
  if (line.startsWith(procPrefix)) {
    const [mode, rawId] = line.slice(procPrefix.length).split(':');
    const id = Number(rawId);
    if (mode === 'pgid' && Number.isSafeInteger(id) && id > 1) {
      return { proc: { mode, id } };
    }
    return {};
  }
  const basePrefix = `__TRIFOLD_REMOTE_BASELINE__:${token}:`;
  if (line.startsWith(basePrefix)) {
    const parts = line.slice(basePrefix.length).split(',').map(Number);
    if (parts.length === 4 && parts.every(n => Number.isFinite(n) && n >= 0)) {
      return {
        baseline: {
          inputTokens: parts[0],
          cachedInputTokens: parts[1],
          cacheWriteTokens: parts[2],
          outputTokens: parts[3],
        },
      };
    }
    return {};
  }
  const exitPrefix = `__TRIFOLD_REMOTE_EXIT__:${token}:`;
  if (line.startsWith(exitPrefix)) {
    const exitCode = Number(line.slice(exitPrefix.length));
    if (Number.isSafeInteger(exitCode) && exitCode >= 0) {
      return { exitCode };
    }
    return {};
  }
  return null;
}

export async function signalRemoteProcess(
  remote: GoalRemoteConfig,
  proc: RemoteProcessHandle,
  signal: 'TERM' | 'KILL',
): Promise<boolean> {
  if (proc.mode !== 'pgid' || !Number.isSafeInteger(proc.id) || proc.id <= 1) return false;
  const normalized = normalizeGoalRemote(remote);
  if (!normalized) return false;
  // POSIX `kill -SIG -PGID` works across dash, ash, bash, zsh, and macOS sh without `--`.
  const script = signal === 'KILL'
    ? [
        `kill -KILL -${proc.id} 2>/dev/null || true`,
        '_tf_i=0',
        `while kill -0 -${proc.id} 2>/dev/null && [ "$_tf_i" -lt 20 ]; do`,
        `  kill -KILL -${proc.id} 2>/dev/null || true`,
        '  sleep 0.05 2>/dev/null || sleep 1',
        '  _tf_i=$((_tf_i + 1))',
        'done',
        `! kill -0 -${proc.id} 2>/dev/null`,
      ].join('\n')
    : `kill -TERM -${proc.id} 2>/dev/null || true; ! kill -0 -${proc.id} 2>/dev/null`;
  try {
    await exec(sshBinPath(), [...remoteHarnessSshArgs(normalized, 4), `exec sh -c ${shellSingleQuote(script)}`], {
      env: remoteSshEnv(),
      timeout: 5_000,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

export async function testSshWorkspace(
  rawRemote: GoalRemoteConfig,
  opts?: { timeoutMs?: number; sshBin?: string; diagnoseReuse?: boolean; harness?: HarnessKind },
): Promise<SshTestResult> {
  const remote = normalizeGoalRemote(rawRemote);
  if (!remote) throw new InvalidRemoteConfigError('remote configuration is required');
  const bin = sshBinPath(opts?.sshBin);
  const timeout = opts?.timeoutMs ?? DEFAULT_SSH_TIMEOUT_MS;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const mode = effectiveRemoteExecutionMode(remote);

  if (mode === 'remote-harness') {
    const targetHarness: HarnessKind = opts?.harness ?? 'codex';
    if (!supportsRemoteHarness(targetHarness)) {
      const error = `Remote harness mode currently supports only Codex (got "${targetHarness}").`;
      return {
        ok: false,
        ...remote,
        executionMode: mode,
        latencyMs: elapsed(),
        error,
        remoteHarness: { harness: targetHarness, supported: false, available: false, error },
      };
    }
    const probeScript = [
      `${formatRemoteCd(remote.remoteCwd)} || exit 66`,
      REMOTE_PATH_SETUP,
      '_tf_bin=$(command -v codex 2>/dev/null || true)',
      '_tf_ver=""',
      'if [ -n "$_tf_bin" ]; then',
      '  _tf_out=$("$_tf_bin" --version 2>&1) && _tf_ver=$(printf "%s\\n" "$_tf_out" | head -n 1) || _tf_ver=""',
      'fi',
      REMOTE_ISOLATOR_DETECT,
      `printf '\\000TRIFOLD_SSH_PROBE\\000%s\\000%s\\000%s\\000%s\\000' "$PWD" "$_tf_bin" "$_tf_ver" "$_tf_iso"`,
    ].join('\n');
    const args = remoteHarnessSshArgs(remote, 5);
    let stdout: string;
    try {
      ({ stdout } = await exec(bin, [...args, `exec sh -c ${shellSingleQuote(probeScript)}`], {
        env: remoteSshEnv(),
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
      }));
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? '';
      return {
        ok: false,
        ...remote,
        executionMode: mode,
        latencyMs: elapsed(),
        error: formatSshFailure(remote, err, stderr),
      };
    }
    const marker = '\0TRIFOLD_SSH_PROBE\0';
    const markerIdx = stdout.indexOf(marker);
    if (markerIdx < 0) {
      const error = `Unexpected remote probe output from ${remote.sshTarget}.`;
      return {
        ok: false,
        ...remote,
        executionMode: mode,
        latencyMs: elapsed(),
        error,
        remoteHarness: { harness: targetHarness, supported: true, available: false, binaryPath: null, version: null, error },
      };
    }
    const [resolvedRaw = '', binRaw = '', verRaw = '', isoRaw = ''] = stdout.slice(markerIdx + marker.length).split('\0');
    const resolvedRemoteCwd = resolvedRaw.trim() || remote.remoteCwd;
    const binaryPath = binRaw.trim() || null;
    const version = /\bv?(\d+\.\d+(?:\.\d+)?(?:-rc\.\d+)?)\b/.exec(verRaw.trim())?.[1] ?? null;
    const isolator = isoRaw.trim() || null;
    if (!binaryPath) {
      const error = `Remote codex CLI not found in non-interactive PATH on ${remote.sshTarget}.`;
      const remoteHarness: RemoteHarnessProbe = {
        harness: targetHarness, supported: true, available: false, binaryPath: null, version: null, error,
      };
      return { ok: false, ...remote, executionMode: mode, resolvedRemoteCwd, latencyMs: elapsed(), error, remoteHarness };
    }
    if (!version) {
      const error = `Remote codex CLI at ${binaryPath} did not return a valid --version on ${remote.sshTarget}.`;
      const remoteHarness: RemoteHarnessProbe = {
        harness: targetHarness, supported: true, available: false, binaryPath, version: null, error,
      };
      return { ok: false, ...remote, executionMode: mode, resolvedRemoteCwd, latencyMs: elapsed(), error, remoteHarness };
    }
    if (!isolator) {
      const error = `Remote host ${remote.sshTarget} lacks process-group isolation support (requires setsid, python3, or perl).`;
      const remoteHarness: RemoteHarnessProbe = {
        harness: targetHarness, supported: true, available: false, binaryPath, version, error,
      };
      return { ok: false, ...remote, executionMode: mode, resolvedRemoteCwd, latencyMs: elapsed(), error, remoteHarness };
    }
    return {
      ok: true,
      ...remote,
      executionMode: mode,
      resolvedRemoteCwd,
      latencyMs: elapsed(),
      remoteHarness: { harness: targetHarness, supported: true, available: true, binaryPath, version },
    };
  }

  const remoteCmd = `${formatRemoteCd(remote.remoteCwd)} && pwd`;
  const args = sshArgs(remote);
  let stdout: string;
  try {
    ({ stdout } = await exec(bin, [...args, remoteCmd], sshOptions(timeout)));
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? '';
    return { ok: false, ...remote, latencyMs: elapsed(), error: formatSshFailure(remote, err, stderr) };
  }
  const resolvedRemoteCwd = stdout.trim().split(/\r?\n/).at(-1)?.trim() || remote.remoteCwd;
  const result: SshTestResult = { ok: true, ...remote, resolvedRemoteCwd, latencyMs: elapsed() };
  if (opts?.diagnoseReuse) result.reuse = await diagnoseReuse(bin, args);
  return result;
}
