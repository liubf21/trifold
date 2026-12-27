import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import type {
  CreateGoalInput, CreatePointInput, EventBusLike, HarnessRunnerLike, ImportGranularity, InheritStrategy, MovePointInput,
  MoveTaskInput, UpdateGoalInput, UpdatePointInput, UpdateTaskInput,
} from '../../../shared/interfaces.ts';
import {
  ATTACHMENT_NAME, COMMIT_GRAPH_OP_TITLE, IMAGE_FORMATS, MAX_IMAGE_BYTES, AUTO_SPAWNS, CONCURRENCY, EFFORT_LEVELS, HARNESSES, isAutoSpawnLimit, isBulkEffort, isConcurrencyLimit, isHarness, isReasoningEffort, isStaleCode, isValidModelId, PERMISSION_MODES, POINT_STATUSES, REASONING_EFFORTS, SESSION_EVENT_KINDS,
  type Edge, type GraphPatchOp, type Point, type PointConclusion, type PreviousPlan, type PointQuestion, type GoalRemoteConfig, type HarnessKind, type OrganizedGoalDraft, type PointStatus, type ReasoningEffort,
  type Run, type SessionEvent, type SessionEventKind, type SshHostEntry, type SshTestResult, type StaleCode,
} from '../../../shared/types.ts';
import { isActiveHumanGate } from '../../../shared/human-gate.ts';
import { decisionHighlight, planPointContext } from '../core/context-compiler.ts';
import {
  applyGraphPatch,
  forkPoint,
  GOAL_CWD_CHANGED,
  GOAL_DESCRIPTION_CHANGED,
  GOAL_REMOTE_CHANGED,
  propagateGoalStale,
  propagateStale,
  propagateTaskStale,
  gateNotDueReason, questionId, runConclusionPatch, runDriftReason,
  TASK_DESCRIPTION_CHANGED,
  EdgeConflictError, outdatedPatch,
  graphPatchProblem, InvalidPatchError, PreviewChangedError, previewGraphPatch, REVIEWED_OPS,
  type TransactionalStore,
} from '../core/graph.ts';
import {
  ensureActiveTask, InvalidPointEffortError, InvalidEdgeEndpointError, InvalidRemoteConfigError, InvalidTargetTaskError, PointRunConflictError, TargetGoalNotFoundError,
  type TrifoldStore,
} from '../core/store.ts';
import { cachedAgyAcpForkSupport, checkAgyAcpFork } from '../harnesses/detect.ts';
import {
  anchorForkSupport, type HarnessRunner, InvalidNativeSessionError, nativeSessionKey, nativeSessionPoints, preparePointAnchorFork,
  SessionPlannerError, SshPrecheckError, WorkerConflictError, type WorkerTokenIdentity,
} from '../harnesses/runner.ts';
import {
  listRemoteSessions, readRemoteSession, RemoteSessionChangedError, RemoteSessionTooLargeError,
} from '../harnesses/remote-sessions.ts';
import {
  listSshDirectories, listSshHosts, normalizeGoalRemote, sameGoalRemote, SshDirectoryError, SshReadError, testSshWorkspace,
} from '../harnesses/ssh.ts';

export interface PickDirectoryResult {
  path: string | null;
  cancelled: boolean;
}

export class PickerUnavailableError extends Error {}
export class FileManagerUnavailableError extends Error {}
class InvalidRequestError extends Error {}
class ForbiddenError extends Error {}

type CallerAuth = { role: 'operator' } | { role: 'worker'; worker: WorkerTokenIdentity };
const OPERATOR_COOKIE = 'trifold_operator';

function constantTimeEqual(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a).digest();
  const digestB = createHash('sha256').update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

function extractBearerToken(req: http.IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match ? match[1] : null;
}

function extractCookieToken(req: http.IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (typeof raw !== 'string' || !raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      const val = part.slice(idx + 1).trim();
      return val || null;
    }
  }
  return null;
}

function isWorkerAllowedRoute(method: string, pathname: string): boolean {
  if (method === 'GET' && /^\/api\/goals\/[^/]+\/graph$/.test(pathname)) return true;
  if (method === 'GET' && /^\/api\/points\/[^/]+\/session$/.test(pathname)) return true;
  if (method === 'POST' && /^\/api\/goals\/[^/]+\/(?:tasks|points|edges)$/.test(pathname)) return true;
  if (method === 'PATCH' && /^\/api\/tasks\/[^/]+$/.test(pathname)) return true;
  if (method === 'POST' && /^\/api\/points\/[^/]+\/agent\/(?:commit|ask-human)$/.test(pathname)) return true;
  return false;
}

function authenticateRequest(
  req: http.IncomingMessage,
  operatorToken: string,
  verifyWorkerToken?: (token: string) => WorkerTokenIdentity | null,
): CallerAuth | null {
  const bearer = extractBearerToken(req);
  if (bearer !== null) {
    if (constantTimeEqual(bearer, operatorToken)) return { role: 'operator' };
    const worker = verifyWorkerToken?.(bearer) ?? null;
    if (worker) return { role: 'worker', worker };
    return null;
  }
  const cookie = extractCookieToken(req, OPERATOR_COOKIE);
  if (cookie && constantTimeEqual(cookie, operatorToken)) return { role: 'operator' };
  return null;
}

type GraphCaller = { runId?: unknown; callerPointId?: unknown };

const execFileAsync = promisify(execFile);

function trimTrailingSlash(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.length > 1 ? trimmed.replace(/[/\\]+$/, '') : trimmed;
}

async function defaultPickDirectory(initialPath?: string): Promise<PickDirectoryResult> {
  const validInitial =
    initialPath && fs.statSync(initialPath, { throwIfNoEntry: false })?.isDirectory()
      ? path.resolve(initialPath)
      : undefined;

  if (process.platform === 'darwin') {
    const script = [
      'on run argv',
      '  activate',
      '  set p to "Select working directory"',
      '  if (count of argv) > 0 then',
      '    set chosen to choose folder with prompt p default location (POSIX file (item 1 of argv))',
      '  else',
      '    set chosen to choose folder with prompt p',
      '  end if',
      '  return POSIX path of chosen',
      'end run',
    ].join('\n');
    try {
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', script, ...(validInitial ? ['--', validInitial] : [])],
        { timeout: 120_000 },
      );
      const chosen = trimTrailingSlash(stdout);
      return chosen ? { path: chosen, cancelled: false } : { path: null, cancelled: true };
    } catch (err) {
      const e = err as { code?: unknown; stderr?: string };
      if (typeof e.stderr === 'string' && e.stderr.includes('-128')) {
        return { path: null, cancelled: true };
      }
      if (e.code === 'ENOENT') {
        throw new PickerUnavailableError('Directory picker is unavailable in this environment; enter a path manually.');
      }
      throw err;
    }
  }

  if (process.platform === 'linux') {
    const candidates: Array<[string, string[]]> = [
      ['zenity', ['--file-selection', '--directory', '--title=Select working directory', ...(validInitial ? [`--filename=${validInitial}/`] : [])]],
      ['kdialog', ['--getexistingdirectory', ...(validInitial ? [validInitial] : [])]],
    ];
    for (const [cmd, args] of candidates) {
      try {
        const { stdout } = await execFileAsync(cmd, args, { timeout: 120_000 });
        const chosen = trimTrailingSlash(stdout);
        return chosen ? { path: chosen, cancelled: false } : { path: null, cancelled: true };
      } catch (err) {
        const e = err as { code?: unknown };
        if (e.code === 'ENOENT') continue;
        if (e.code === 1) return { path: null, cancelled: true };
        throw err;
      }
    }
    throw new PickerUnavailableError('Directory picker is unavailable in this environment; enter a path manually.');
  }

  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$d.Description = "Select working directory"',
      'if ($env:TRIFOLD_INITIAL_DIR) { $d.SelectedPath = $env:TRIFOLD_INITIAL_DIR }',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    ].join('; ');
    try {
      const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-STA', '-Command', ps], {
        env: { ...process.env, TRIFOLD_INITIAL_DIR: validInitial ?? '' },
        timeout: 120_000,
      });
      const chosen = trimTrailingSlash(stdout);
      return chosen ? { path: chosen, cancelled: false } : { path: null, cancelled: true };
    } catch (err) {
      const e = err as { code?: unknown };
      if (e.code === 'ENOENT') {
        throw new PickerUnavailableError('Directory picker is unavailable in this environment; enter a path manually.');
      }
      throw err;
    }
  }

  throw new PickerUnavailableError('Directory picker is unavailable in this environment; enter a path manually.');
}

async function defaultRevealFile(resolvedPath: string, info: { isDirectory: boolean }): Promise<void> {
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('open', ['-R', resolvedPath], { timeout: 15_000 });
      return;
    } catch (err) {
      const e = err as { code?: unknown };
      if (e.code === 'ENOENT') {
        throw new FileManagerUnavailableError('File manager is unavailable in this environment.');
      }
      throw err;
    }
  }

  if (process.platform === 'win32') {
    if (resolvedPath.includes('"')) {
      throw new InvalidRequestError('Invalid file path');
    }
    try {
      await execFileAsync('explorer.exe', [`/select,"${resolvedPath}"`], {
        windowsVerbatimArguments: true,
        timeout: 15_000,
      });
      return;
    } catch (err) {
      const e = err as { code?: unknown };
      // explorer.exe delegates to the active shell and frequently exits 1 on success.
      if (e.code === 1) return;
      if (e.code === 'ENOENT') {
        throw new FileManagerUnavailableError('File manager is unavailable in this environment.');
      }
      throw err;
    }
  }

  if (process.platform === 'linux') {
    const uri = pathToFileURL(resolvedPath).href;
    if (process.env.DBUS_SESSION_BUS_ADDRESS || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      try {
        await execFileAsync(
          'dbus-send',
          [
            '--session',
            '--print-reply',
            '--dest=org.freedesktop.FileManager1',
            '/org/freedesktop/FileManager1',
            'org.freedesktop.FileManager1.ShowItems',
            `array:string:${uri}`,
            'string:',
          ],
          { timeout: 10_000 },
        );
        return;
      } catch {
        // Fall back to opening the containing directory via xdg-open.
      }
    }
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      throw new FileManagerUnavailableError('File manager is unavailable in this environment.');
    }
    // Never pass a non-directory file to xdg-open: that would launch or execute it.
    const directory = info.isDirectory ? resolvedPath : path.dirname(resolvedPath);
    try {
      await execFileAsync('xdg-open', [directory], { timeout: 15_000 });
      return;
    } catch (err) {
      const e = err as { code?: unknown };
      if (e.code === 'ENOENT') {
        throw new FileManagerUnavailableError('File manager is unavailable in this environment.');
      }
      throw err;
    }
  }

  throw new FileManagerUnavailableError('File manager is unavailable in this environment.');
}

interface RouterDeps {
  store: TransactionalStore & Pick<TrifoldStore, 'getGoalUsage'>;
  eventBus: EventBusLike & {
    subscribe(goalId: string | null, res: http.ServerResponse): () => void;
  };
  runner: Pick<
    HarnessRunner,
    keyof HarnessRunnerLike | 'selectWave' | 'isLaunching' | 'getActivePlannerCount' | 'getLaunchingCount' | 'isReloading' | 'beginDrain' | 'waitForRunExit' | 'scheduleAskHumanStop'
  > & {
    verifyWorkerToken?: (token: string) => WorkerTokenIdentity | null;
  };
  staticDir: string;
  operatorToken?: string;
  apiUrl?: string;
  cliPath?: string;
  reload?: { readonly generation: number; request: () => void; lastError?: () => string | null };
  pickDirectory?: (initialPath?: string) => Promise<PickDirectoryResult>;
  revealFile?: (resolvedPath: string, info: { isDirectory: boolean }) => Promise<void>;
  listSshHosts?: () => SshHostEntry[];
  testSsh?: (remote: GoalRemoteConfig) => Promise<SshTestResult>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
};

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res: http.ServerResponse, status: number, error: string): void {
  sendJson(res, status, { error });
}

const CONCLUSION_SOURCES = ['agent_commit', 'stream_extract', 'human_edit', 'native_import'] as const;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function sameStringArray(a: unknown, b: unknown): boolean {
  // Either side may come from a record saved before PATCH validated these arrays.
  return Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length && a.every((item, i) => item === b[i]);
}

function samePointConclusion(a: PointConclusion | null, b: PointConclusion | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.summary === b.summary &&
    a.source === b.source &&
    a.updatedAt === b.updatedAt &&
    sameStringArray(a.artifacts, b.artifacts) &&
    sameStringArray(a.highlights, b.highlights);
}

interface ParsedPointConclusion {
  summary: string;
  artifacts: string[];
  highlights: string[];
  updatedAt?: string;
  source: PointConclusion['source'];
}

interface ParsedPointQuestion {
  question: string;
  options: string[];
  askedAt?: string;
}

function parsePointConclusion(value: unknown): ParsedPointConclusion | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidRequestError('conclusion must be an object or null');
  }
  const c = value as Record<string, unknown>;
  if (typeof c.summary !== 'string') {
    throw new InvalidRequestError('conclusion.summary must be a string');
  }
  if (!isStringArray(c.artifacts)) {
    throw new InvalidRequestError('conclusion.artifacts must be a string array');
  }
  if (!isStringArray(c.highlights)) {
    throw new InvalidRequestError('conclusion.highlights must be a string array');
  }
  if (c.updatedAt !== undefined && typeof c.updatedAt !== 'string') {
    throw new InvalidRequestError('conclusion.updatedAt must be a string');
  }
  if (c.source !== undefined && (typeof c.source !== 'string' || !(CONCLUSION_SOURCES as readonly string[]).includes(c.source))) {
    throw new InvalidRequestError(`conclusion.source must be one of: ${CONCLUSION_SOURCES.join(', ')}`);
  }
  return {
    summary: c.summary,
    artifacts: [...c.artifacts],
    highlights: [...c.highlights],
    ...(typeof c.updatedAt === 'string' && { updatedAt: c.updatedAt }),
    source: (c.source as PointConclusion['source'] | undefined) ?? 'human_edit',
  };
}

function parsePointQuestion(value: unknown): ParsedPointQuestion | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidRequestError('pendingQuestion must be an object or null');
  }
  const q = value as Record<string, unknown>;
  if (typeof q.question !== 'string') {
    throw new InvalidRequestError('pendingQuestion.question must be a string');
  }
  if (q.options !== undefined && !isStringArray(q.options)) {
    throw new InvalidRequestError('pendingQuestion.options must be a string array');
  }
  if (q.askedAt !== undefined && typeof q.askedAt !== 'string') {
    throw new InvalidRequestError('pendingQuestion.askedAt must be a string');
  }
  return {
    question: q.question,
    options: q.options ? [...q.options] : [],
    ...(typeof q.askedAt === 'string' && { askedAt: q.askedAt }),
  };
}

function validInheritStrategy(value: unknown): value is InheritStrategy | undefined {
  return value === undefined || value === 'auto' || value === 'append' || value === 'fork';
}

function validateAutoSpawnLimit(value: number | undefined): void {
  const { min, max } = AUTO_SPAWNS;
  if (value !== undefined && !isAutoSpawnLimit(value)) {
    throw new InvalidRequestError(`maxAutoSpawns must be an integer from ${min} to ${max}`);
  }
}

function validateConcurrencyLimit(value: number | undefined): void {
  const { min, max } = CONCURRENCY;
  if (value !== undefined && !isConcurrencyLimit(value)) {
    throw new InvalidRequestError(`maxConcurrency must be an integer from ${min} to ${max}`);
  }
}

function readRunId(req: http.IncomingMessage, value: unknown): string | null {
  const raw = value !== undefined ? value : req.headers['x-trifold-run-id'];
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !raw.trim()) throw new InvalidRequestError('runId must be a non-empty string');
  return raw.trim();
}

function requireRunId(req: http.IncomingMessage, value: unknown): string {
  const runId = readRunId(req, value);
  if (!runId) throw new InvalidRequestError('runId is required');
  return runId;
}

function graphWorkerRun(
  store: TransactionalStore,
  goalId: string,
  req: http.IncomingMessage,
  body: GraphCaller,
  auth: CallerAuth,
): Run | null {
  if (auth.role === 'worker') {
    if (goalId !== auth.worker.goalId) {
      throw new ForbiddenError('Worker token is scoped to a different goal');
    }
    const bodyRunId = readRunId(req, body.runId);
    if (bodyRunId && bodyRunId !== auth.worker.runId) {
      throw new ForbiddenError('Worker token does not match runId');
    }
    if (body.callerPointId !== undefined && body.callerPointId !== auth.worker.pointId) {
      throw new ForbiddenError('Worker token does not match callerPointId');
    }
    const run = store.getRun(auth.worker.runId);
    if (!run || run.goalId !== goalId || run.pointId !== auth.worker.pointId || run.status !== 'running' ||
        store.getPoint(run.pointId)?.activeRunId !== run.id) {
      throw new WorkerConflictError('Active run is missing or no longer matches this goal and caller');
    }
    return run;
  }
  const runId = readRunId(req, body.runId);
  if (!runId) {
    if (body.callerPointId !== undefined) {
      throw new InvalidRequestError('runId is required when callerPointId is provided');
    }
    return null;
  }
  const run = store.getRun(runId);
  if (!run || run.goalId !== goalId || run.status !== 'running' ||
      (body.callerPointId !== undefined && body.callerPointId !== run.pointId) ||
      store.getPoint(run.pointId)?.activeRunId !== runId) {
    throw new WorkerConflictError('Active run is missing or no longer matches this goal and caller');
  }
  return run;
}

function activeMoveConflict(
  point: { id: string; status: string; activeRunId: string | null },
  runner: Pick<HarnessRunnerLike, 'getLiveRunIds'> & { isLaunching?: (pointId: string) => boolean },
): string | null {
  // An early commit can change status before the active process exits.
  if (point.activeRunId && runner.getLiveRunIds().includes(point.activeRunId)) {
    return 'Stop the live run before moving this point';
  }
  if (runner.isLaunching?.(point.id)) {
    return 'Stop the launching run before moving this point';
  }
  if (point.status === 'running' || point.activeRunId) return 'Cannot move a point with an active run';
  return null;
}

async function readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 4 * 1024 * 1024) {
      throw new Error('Request body exceeds 4MB limit');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function isWithinDir(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Workspace content is untrusted. Never serve it as executable app assets.
const FILE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.avif': 'image/avif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.html': 'text/html', '.htm': 'text/html',
};

async function servePointFile(res: http.ServerResponse, cwd: string, name: string) {
  // URLSearchParams already returned a literal path. Only an explicit file URL needs conversion.
  if (/^file:/i.test(name)) {
    try { name = fileURLToPath(name); }
    catch { return sendError(res, 400, 'Invalid file URL'); }
  }
  if (!name || name.includes('\0')) return sendError(res, 400, 'Invalid file path');

  // An unresolved path must not disclose whether a file outside the workspace exists.
  const root = cwd && await fs.promises.realpath(cwd).catch(() => null);
  const realFile = root && await fs.promises.realpath(path.resolve(cwd, name)).catch(() => null);
  if (!root || !realFile || !isWithinDir(root, realFile)) return sendError(res, 403, 'Outside workspace');

  let file: fs.promises.FileHandle | undefined;
  try {
    const { O_RDONLY, O_NONBLOCK } = fs.constants;
    file = await fs.promises.open(realFile, O_RDONLY | (O_NONBLOCK ?? 0));
    const stat = await file.stat();
    if (!stat.isFile()) return sendError(res, 403, 'Not a regular file');
    if (stat.size > 25 * 1024 * 1024) return sendError(res, 413, 'File exceeds 25 MiB');

    const ext = path.extname(realFile).toLowerCase();
    const type = FILE_TYPES[ext] ?? (/\.(txt|md|log|json|csv|ya?ml|toml|xml|css|[cm]?[jt]sx?|py|rs|go|java|c|cpp|h|sh|sql)$/.test(ext)
      ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    if (type !== 'application/pdf') {
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    }
    if (type === 'application/octet-stream' || type === 'text/html') {
      res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(path.basename(realFile)).replace(/'/g, '%27'));
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size });
    if (!stat.size) return res.end();
    await pipeline(file.createReadStream({ end: stat.size - 1 }), res);
  } catch {
    if (res.headersSent) res.destroy();
    else sendError(res, 404, 'File unavailable');
  } finally {
    await file?.close();
  }
}

function parseLocalFileInput(raw: string): { path?: string; error?: string } {
  let name = raw;
  if (/^file:/i.test(name)) {
    let parsed: URL;
    try {
      parsed = new URL(name);
    } catch {
      return { error: 'Invalid file URL' };
    }
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      return { error: 'Invalid file URL' };
    }
    try {
      name = fileURLToPath(parsed);
    } catch {
      return { error: 'Invalid file URL' };
    }
  }
  if (!name || name.includes('\0') || /^[\\/]{2}/.test(name)) {
    return { error: 'Invalid file path' };
  }
  if (name === '~') {
    name = os.homedir();
  } else if (name.startsWith('~/') || name.startsWith('~\\')) {
    name = path.join(os.homedir(), name.slice(2));
  }
  return { path: name };
}

async function revealPointFile(
  res: http.ServerResponse,
  cwd: string,
  rawPath: string,
  revealer: (resolvedPath: string, info: { isDirectory: boolean }) => Promise<void>,
) {
  const parsed = parseLocalFileInput(rawPath);
  if (!parsed.path) return sendError(res, 400, parsed.error ?? 'Invalid file path');
  if (!path.isAbsolute(parsed.path) && !cwd) return sendError(res, 400, 'Invalid file path');

  const resolved = path.resolve(cwd, parsed.path);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return sendError(res, 404, 'File or folder not found');
    return sendError(res, 403, 'File unavailable');
  }

  try {
    await revealer(resolved, { isDirectory: stat.isDirectory() });
    return sendJson(res, 200, { ok: true, path: resolved });
  } catch (err) {
    if (err instanceof FileManagerUnavailableError) return sendError(res, 501, err.message);
    if (err instanceof InvalidRequestError) return sendError(res, 400, err.message);
    throw err;
  }
}

function injectOperatorBootstrapHtml(html: string, operatorToken: string): string {
  const meta = `<meta name="trifold-operator-token" content="${operatorToken}">`;
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${meta}</head>`) : `${meta}${html}`;
}

function serveStatic(
  res: http.ServerResponse,
  staticDir: string,
  pathname: string,
  operatorToken: string,
  trusted: boolean,
): void {
  const operatorCookieHeader = `${OPERATOR_COOKIE}=${operatorToken}; HttpOnly; SameSite=Strict; Path=/`;
  if (!fs.existsSync(staticDir)) {
    const headers: http.OutgoingHttpHeaders = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
    if (trusted) headers['Set-Cookie'] = operatorCookieHeader;
    res.writeHead(200, headers);
    res.end(
      '<!doctype html><html><body style="font-family:system-ui;padding:32px;color:#171717">' +
        '<h2>Trifold API running</h2><p>Web UI build not found yet. Run <code>npm run build:web</code> or open Vite dev server.</p></body></html>',
    );
    return;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendError(res, 400, 'Invalid path encoding');
    return;
  }
  if (decoded.includes('\0')) {
    sendError(res, 400, 'Invalid path');
    return;
  }

  const root = path.resolve(staticDir);
  const candidate = path.resolve(root, decoded.startsWith('/') ? '.' + decoded : decoded);
  if (candidate !== root && !isWithinDir(root, candidate)) {
    sendError(res, 403, 'Forbidden');
    return;
  }

  let filePath = candidate;
  try {
    if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      filePath = path.join(root, 'index.html');
      if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
        sendError(res, 404, 'Not found');
        return;
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENAMETOOLONG' || code === 'EINVAL') {
      sendError(res, 400, 'Invalid path');
    } else if (code === 'ENOENT' || code === 'ENOTDIR') {
      sendError(res, 404, 'Not found');
    } else {
      sendError(res, 500, 'Failed to read static file');
    }
    return;
  }

  let realRoot: string;
  let realFile: string;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(filePath);
  } catch {
    sendError(res, 404, 'Not found');
    return;
  }
  if (!isWithinDir(realRoot, realFile)) {
    sendError(res, 403, 'Forbidden');
    return;
  }

  const ext = path.extname(realFile).toLowerCase();
  if (ext === '.html') {
    let html: string;
    try {
      html = fs.readFileSync(realFile, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      sendError(res, code === 'ENOENT' ? 404 : 500, code === 'ENOENT' ? 'Not found' : 'Failed to read static file');
      return;
    }
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': MIME_TYPES[ext],
      'Cache-Control': 'no-store',
    };
    if (trusted) {
      headers['Set-Cookie'] = operatorCookieHeader;
      html = injectOperatorBootstrapHtml(html, operatorToken);
    }
    res.writeHead(200, headers);
    res.end(html);
    return;
  }
  const stream = fs.createReadStream(realFile);
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (!res.headersSent) {
      sendError(res, error.code === 'ENOENT' ? 404 : 500, error.code === 'ENOENT' ? 'Not found' : 'Failed to read static file');
    } else {
      res.destroy();
    }
  });
  res.on('close', () => {
    if (!res.writableEnded) stream.destroy();
  });
  stream.once('open', () => {
    if (res.writableEnded || res.destroyed) {
      stream.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    stream.pipe(res);
  });
}

function parseUrl(value: string): URL | null {
  return URL.canParse(value) ? new URL(value) : null;
}

function isLoopbackName(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]' ||
    (isIP(hostname) === 4 && hostname.startsWith('127.'));
}

function validImage(type: string, head: Buffer) {
  switch (type) {
    case 'image/png': return head.toString('hex', 0, 8) === '89504e470d0a1a0a';
    case 'image/jpeg': return head.toString('hex', 0, 3) === 'ffd8ff';
    case 'image/gif': return /^GIF8[79]a$/.test(head.toString('latin1', 0, 6));
    case 'image/webp': return head.length === 12 && head.toString('latin1', 0, 4) === 'RIFF' &&
      head.toString('latin1', 8) === 'WEBP';
    default: return false;
  }
}

// Only rename completed uploads. A Windows destination may already hold identical bytes.
function publishAttachment(temp: string, target: string) {
  try {
    fs.renameSync(temp, target);
  } catch (err) {
    if (!['EEXIST', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '') ||
        !fs.lstatSync(target).isFile()) throw err;
    fs.unlinkSync(temp);
  }
}

// After a crash or restart no batch remembers its staged uploads. Published files are left alone.
export function removeStagedAttachments(dataDir: string) {
  const directory = path.join(dataDir, 'attachments');
  if (!fs.existsSync(directory)) return;
  for (const name of fs.readdirSync(directory)) {
    if (name.endsWith('.tmp')) fs.rmSync(path.join(directory, name), { force: true });
  }
}

// Returns the stored name, or the status and message of a rejection. The caller answers, so every
// temp file is gone before the client hears about a rejection.
async function uploadAttachment(req: http.IncomingMessage, directory: string,
  stage?: (temp: string, name: string) => void): Promise<string | [number, string]> {
  const type = req.headers['content-type'] ?? '';
  if (!Object.hasOwn(IMAGE_FORMATS, type)) return [415, 'Unsupported image type'];
  if (Number(req.headers['content-length']) > MAX_IMAGE_BYTES) return [413, 'Image exceeds 10 MiB'];
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = path.join(directory, randomUUID() + '.tmp');
  const file = await fs.promises.open(temp, 'wx', 0o600);
  let staged = false;
  const hash = createHash('sha256');
  let size = 0;
  let head = Buffer.alloc(0);
  const required = type === 'image/jpeg' ? 3 : type === 'image/gif' ? 6 : type === 'image/png' ? 8 : 12;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) return [413, 'Image exceeds 10 MiB'];
      if (head.length < required) {
        head = Buffer.concat([head, chunk.subarray(0, required - head.length)]);
        if (head.length === required && !validImage(type, head)) return [415, 'Invalid image header'];
      }
      hash.update(chunk);
      await file.writeFile(chunk);
    }
    if (head.length < required) return [415, 'Incomplete image header'];
    await file.close();
    const name = hash.digest('hex') + '.' + IMAGE_FORMATS[type as keyof typeof IMAGE_FORMATS];
    if (stage) {
      stage(temp, name);
      staged = true;
    } else {
      publishAttachment(temp, path.join(directory, name));
    }
    return name;
  } finally {
    await file.close();
    if (!staged) fs.rmSync(temp, { force: true });
  }
}

async function downloadAttachment(res: http.ServerResponse, directory: string, name: string) {
  if (!ATTACHMENT_NAME.test(name)) return sendError(res, 400, 'Invalid attachment name');
  const target = path.join(directory, name);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let file;
  try {
    if (!(await fs.promises.lstat(target)).isFile()) return sendError(res, 404, 'Attachment unavailable');
    file = await fs.promises.open(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile()) return sendError(res, 404, 'Attachment unavailable');
    const type = Object.entries(IMAGE_FORMATS).find(([, ext]) => name.endsWith('.' + ext))![0];
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size });
    await pipeline(file.createReadStream(), res);
  } catch {
    if (res.headersSent) res.destroy();
    else sendError(res, 404, 'Attachment unavailable');
  } finally {
    await file?.close();
  }
}

// The API can launch agents, so other websites must not reach it through the user's browser.
// CLI/MCP clients send no Origin; the Vite proxy drops it for its own pages (web/vite.config.ts).
function isTrustedRequest(headers: http.IncomingHttpHeaders, configuredHostname?: string): boolean {
  const host = headers.host === undefined ? undefined : parseUrl(`http://${headers.host}`);
  if (host === null) return false;
  // DNS rebinding needs a domain name, so IP literals are safe (and cover TRIFOLD_HOST=0.0.0.0).
  if (host && !isLoopbackName(host.hostname) && host.hostname !== configuredHostname &&
    !isIP(host.hostname.replace(/^\[|\]$/g, ''))) return false;

  // Full origin match: other ports on this machine may serve unrelated apps.
  return headers.origin === undefined || headers.origin === host?.origin;
}

function pointSummary({ id, taskId, title, status, harness, model, effort }: Point) {
  return { id, taskId, title, status, harness, model, effort };
}

export function createRequestHandler(deps: RouterDeps): http.RequestListener {
  const { store, eventBus, runner, staticDir } = deps;
  const attachments = path.join(store.dataDir, 'attachments');
  // The UI submits a batch with its Point write. Abandoned requests expire without deleting shared files.
  const batches = new Map<string, { files: Map<string, string>; timer: NodeJS.Timeout }>();
  function discard(id: string) {
    const batch = batches.get(id);
    if (!batch) return;
    clearTimeout(batch.timer);
    batches.delete(id);
    // Synchronous: the handler that rejects a batch must not finish while its temp files remain.
    for (const temp of batch.files.keys()) {
      try {
        fs.rmSync(temp, { force: true });
      } catch (err) {
        console.warn('Attachment cleanup failed', err);
      }
    }
  }
  const configuredHostname = parseUrl(deps.apiUrl ?? '')?.hostname;
  const operatorToken = deps.operatorToken?.trim() || randomBytes(32).toString('hex');

  const withoutAutoAdvance = <T>(goalId: string, work: () => Promise<T>) =>
    runner.withoutAutoAdvance ? runner.withoutAutoAdvance(goalId, work) : work();

  async function stopForCascade(goalId: string, taskId?: string) {
    const affected = () => store.listPoints(goalId).filter(p => !taskId || p.taskId === taskId);
    await Promise.all(affected().map(p => runner.stopPointRun(p.id)));
    // A new writer can start while the original workers are exiting.
    const live = new Set(runner.getLiveRunIds());
    if (live.size && affected().some(p => p.activeRunId && live.has(p.activeRunId))) {
      throw new WorkerConflictError('A new run started during deletion; stop it and retry');
    }
  }

  function deleteIdle<T>(affected: () => Point[], remove: () => T) {
    return store.transaction(() => {
      const live = new Set(runner.getLiveRunIds());
      if (affected().some(p => p.activeRunId || p.status === 'running' || runner.isLaunching(p.id) ||
          (live.size && store.listRunsForPoint(p.id).some(run => live.has(run.id))))) {
        throw new WorkerConflictError('A run is still live or launching. Stop it before deleting');
      }
      return remove();
    });
  }

  function publishGraphOp(run: Run, event: Pick<SessionEvent, 'title' | 'text' | 'targetPointId'>, timestamp = new Date().toISOString()) {
    const payload = eventBus.appendSessionEvent(run.eventsPath, { timestamp, kind: 'graph_op', status: 'ok', ...event });
    eventBus.publish({ type: 'run.event', goalId: run.goalId, pointId: run.pointId, runId: run.id, payload });
  }

  return async (req, res) => {
    let batchId: string | undefined;
    let uploading = false;
    try {
      const method = req.method || 'GET';
      let url: URL;
      try {
        url = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        sendError(res, 400, 'Invalid request URL');
        return;
      }
      const pathname = url.pathname;
      const idleOnly = url.searchParams.get('refuseLive') === 'true';

      if (!pathname.startsWith('/api')) {
        serveStatic(res, staticDir, pathname, operatorToken, isTrustedRequest(req.headers, configuredHostname));
        return;
      }

      const pointMatch = pathname.match(/^\/api\/points\/([^/]+)(?:\/(.*))?$/);
      if (pointMatch?.[2] === 'file' || pointMatch?.[2] === 'reveal-file' || pathname === '/api/attachments' || pathname.startsWith('/api/attachments/')) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Cache-Control', 'no-store');
        const site = req.headers['sec-fetch-site'];
        if (site !== undefined && site !== 'same-origin' && site !== 'none') {
          return sendError(res, 403, 'Cross-origin file request rejected');
        }
      }

      if (!isTrustedRequest(req.headers, configuredHostname)) {
        sendError(res, 403, 'Cross-origin request or untrusted Host rejected');
        return;
      }

      // GET /api/health — public liveness endpoint (never includes tokens)
      if (method === 'GET' && pathname === '/api/health') {
        const settings = store.getSettings();
        const harnesses = await runner.detectHarnesses(settings, { forceRefresh: url.searchParams.get('refresh') === 'true' });
        const liveRunIds = runner.getLiveRunIds();
        const activeRunGoalIds = new Set<string>();
        for (const id of liveRunIds) {
          const goalId = store.getRun(id)?.goalId;
          if (goalId) activeRunGoalIds.add(goalId);
        }
        const lastReloadError = deps.reload?.lastError?.() ?? null;
        sendJson(res, 200, {
          ok: true, harnesses, settings, dataDir: store.dataDir,
          activeRunCount: liveRunIds.length,
          activeRunGoalIds: [...activeRunGoalIds].sort(),
          activePlannerCount: runner.getActivePlannerCount(),
          launchingCount: runner.getLaunchingCount(),
          reloadable: Boolean(deps.reload),
          reloading: runner.isReloading(),
          ...(deps.reload && { generation: deps.reload.generation }),
          ...(lastReloadError && { lastReloadError }),
        });
        return;
      }

      const auth = authenticateRequest(
        req,
        operatorToken,
        runner.verifyWorkerToken ? token => runner.verifyWorkerToken!(token) : undefined,
      );
      if (!auth) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        sendError(res, 401, 'Authentication required');
        return;
      }
      if (auth.role === 'worker' && !isWorkerAllowedRoute(method, pathname)) {
        sendError(res, 403, 'Worker token is not authorized for this endpoint');
        return;
      }

      const rawBatchId = req.headers['x-trifold-upload'];
      if (rawBatchId !== undefined && (typeof rawBatchId !== 'string' || !/^[a-f0-9]{32}$/.test(rawBatchId))) {
        return sendError(res, 400, 'Invalid attachment batch');
      }
      batchId = rawBatchId;
      uploading = method === 'POST' && pathname === '/api/attachments';
      function publishImages(text: string) {
        if (!batchId) return;
        const batch = batches.get(String(batchId));
        if (!batch || !Array.from(batch.files.values()).every(name => text.includes('/api/attachments/' + name))) {
          throw new InvalidRequestError('Missing or expired attachment batch');
        }
        for (const [temp, name] of batch.files) publishAttachment(temp, path.join(attachments, name));
      }
      if (uploading) {
        const activeBatchId = batchId;
        const result = await uploadAttachment(req, attachments, activeBatchId ? (temp, name) => {
          let batch = batches.get(activeBatchId);
          if (!batch) {
            batch = { files: new Map(), timer: setTimeout(() => discard(activeBatchId), 600_000).unref() };
            batches.set(activeBatchId, batch);
          }
          batch.files.set(temp, name);
        } : undefined);
        if (typeof result === 'string') return sendJson(res, 200, { url: '/api/attachments/' + result });
        // One bad image drops its whole batch, before the client is told.
        if (batchId) discard(batchId);
        return sendError(res, ...result);
      }
      if (method === 'GET' && pathname.startsWith('/api/attachments/')) {
        return await downloadAttachment(res, attachments, pathname.slice('/api/attachments/'.length));
      }
      // GET /api/events — Server-Sent Events
      if (method === 'GET' && pathname === '/api/events') {
        const goalId = url.searchParams.get('goalId');
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'heartbeat', timestamp: new Date().toISOString() })}\n\n`);
        const unsubscribe = eventBus.subscribe(goalId, res);
        req.on('close', () => unsubscribe());
        return;
      }

      // POST /api/server/reload — drain active work and reload under the supervisor
      if (method === 'POST' && pathname === '/api/server/reload') {
        if (!deps.reload) {
          return sendError(
            res, 501,
            'Graceful reload requires supervised mode. Start Trifold with `trifold serve --supervised` (or `--watch`).',
          );
        }
        const alreadyDraining = runner.beginDrain();
        deps.reload.request();
        const liveRunIds = runner.getLiveRunIds();
        sendJson(res, 202, {
          ok: true,
          status: 'draining',
          alreadyDraining,
          generation: deps.reload.generation,
          activeRunCount: liveRunIds.length,
          activePlannerCount: runner.getActivePlannerCount(),
          launchingCount: runner.getLaunchingCount(),
        });
        return;
      }

      // GET /api/settings
      if (method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, { settings: store.getSettings() });
        return;
      }

      // PATCH /api/settings
      if (method === 'PATCH' && pathname === '/api/settings') {
        const body = await readJsonBody<Parameters<TrifoldStore['updateSettings']>[0]>(req);
        validateAutoSpawnLimit(body.maxAutoSpawns);
        validateConcurrencyLimit(body.maxConcurrency);
        if (body.defaultHarness !== undefined && !isHarness(body.defaultHarness)) {
          return sendError(res, 400, 'Invalid defaultHarness');
        }
        if (
          body.defaultEffort !== undefined &&
          !isBulkEffort(body.defaultEffort)
        ) {
          return sendError(res, 400, `defaultEffort must be one of: ${REASONING_EFFORTS.join(', ')}`);
        }
        if (
          body.permissionMode !== undefined &&
          !(PERMISSION_MODES as readonly string[]).includes(body.permissionMode)
        ) {
          return sendError(res, 400, `permissionMode must be one of: ${PERMISSION_MODES.join(', ')}`);
        }
        if (body.defaultModels !== undefined) {
          if (!body.defaultModels || typeof body.defaultModels !== 'object' || Array.isArray(body.defaultModels)) {
            return sendError(res, 400, 'defaultModels must be an object');
          }
          for (const [k, v] of Object.entries(body.defaultModels)) {
            if (!isHarness(k)) {
              return sendError(res, 400, `Invalid harness in defaultModels: ${k}`);
            }
            if (v !== null && v !== undefined && !isValidModelId(v)) {
              return sendError(res, 400, `defaultModels.${k} must be a valid model ID or null`);
            }
          }
        }
        if (body.defaultEfforts !== undefined) {
          if (!body.defaultEfforts || typeof body.defaultEfforts !== 'object' || Array.isArray(body.defaultEfforts)) {
            return sendError(res, 400, 'defaultEfforts must be an object');
          }
          for (const [k, v] of Object.entries(body.defaultEfforts)) {
            if (!isHarness(k)) return sendError(res, 400, `Invalid harness in defaultEfforts: ${k}`);
            if (v !== null && !isReasoningEffort(v)) {
              return sendError(res, 400, `defaultEfforts.${k} must be one of: ${EFFORT_LEVELS.join(', ')} or null`);
            }
          }
        }
        if (body.defaultEffort !== undefined) {
          // Kept as asked, also for a model without this level: it is fitted when used, so a later change of model still gets it.
          body.defaultEfforts = { ...Object.fromEntries(HARNESSES.map(kind => [kind, body.defaultEffort])), ...body.defaultEfforts };
        }
        const settings = store.updateSettings(body);
        const harnesses = await runner.detectHarnesses(settings);
        sendJson(res, 200, { settings, harnesses });
        return;
      }

      // GET /api/native-sessions
      if (method === 'GET' && pathname === '/api/native-sessions') {
        const harness = url.searchParams.get('harness') || 'all';
        if (harness !== 'all' && !isHarness(harness)) return sendError(res, 400, 'Invalid harness');
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') || '50')));
        if (!Number.isFinite(limit)) return sendError(res, 400, 'Invalid limit');
        const sessions = await runner.listNativeSessions({ harness, limit });
        const imported = new Map(sessions.map(s => [nativeSessionKey(s), new Map<string, string>()]));
        for (const goal of store.listGoals()) {
          for (const id of nativeSessionPoints(store, goal.id).keys()) {
            imported.get(id)?.set(goal.id, goal.title);
          }
        }
        for (const session of sessions) {
          const goals = imported.get(nativeSessionKey(session))!;
          session.importable = !session.path.endsWith('.db');
          session.alreadyImported = goals.size > 0;
          session.importedGoalIds = [...goals.keys()];
          session.importedGoalTitles = [...goals.values()];
        }
        sendJson(res, 200, { sessions });
        return;
      }

      if (method === 'POST' && (pathname === '/api/native-sessions/organize' ||
          pathname === '/api/native-sessions/commit-goals')) {
        type Request = Parameters<HarnessRunner['organizeNativeSessions']>[0] & { goals?: OrganizedGoalDraft[]; granularity?: ImportGranularity };
        let body: Request;
        try {
          body = await readJsonBody<Request>(req);
        } catch {
          return sendError(res, 400, 'Expected a JSON request up to 4 MB');
        }
        if (!body || !Array.isArray(body.sessions)) return sendError(res, 400, 'sessions must be an array');
        if (pathname === '/api/native-sessions/organize') {
          const { digests, ...plan } = await runner.organizeNativeSessions(body);
          return sendJson(res, 200, { plan, digests });
        }
        if (!Array.isArray(body.goals)) return sendError(res, 400, 'goals must be an array');
        const result = await runner.commitOrganizedGoals({
          sessions: body.sessions, granularity: body.granularity, plan: { goals: body.goals, mode: 'deterministic', warnings: [] },
        });
        return sendJson(res, 201, result);
      }

      // POST /api/system/pick-directory
      if (method === 'POST' && pathname === '/api/system/pick-directory') {
        const body = await readJsonBody<{ initialPath?: unknown }>(req);
        if (body.initialPath !== undefined && typeof body.initialPath !== 'string') {
          return sendError(res, 400, 'initialPath must be a string');
        }
        try {
          const picker = deps.pickDirectory ?? defaultPickDirectory;
          const result = await picker(body.initialPath?.trim() || undefined);
          sendJson(res, 200, result);
        } catch (err) {
          if (err instanceof PickerUnavailableError) {
            return sendError(res, 501, err.message);
          }
          throw err;
        }
        return;
      }

      // GET /api/system/ssh-hosts
      if (method === 'GET' && pathname === '/api/system/ssh-hosts') {
        const lister = deps.listSshHosts ?? (() => listSshHosts());
        sendJson(res, 200, { hosts: lister() });
        return;
      }

      if (method === 'POST' && pathname === '/api/system/ssh-directories') {
        sendJson(res, 200, await listSshDirectories(await readJsonBody(req)));
        return;
      }

      // POST /api/system/test-ssh
      if (method === 'POST' && pathname === '/api/system/test-ssh') {
        const body = await readJsonBody<{ sshTarget?: unknown; remoteCwd?: unknown }>(req);
        const remote = normalizeGoalRemote(body);
        if (!remote) {
          return sendError(res, 400, 'sshTarget and remoteCwd are required');
        }
        const result = await (deps.testSsh?.(remote) ?? testSshWorkspace(remote, { diagnoseReuse: true }));
        sendJson(res, 200, result);
        return;
      }

      // GET /api/goals
      if (method === 'GET' && pathname === '/api/goals') {
        sendJson(res, 200, { goals: store.listGoals() });
        return;
      }

      // POST /api/goals
      if (method === 'POST' && pathname === '/api/goals') {
        const body = await readJsonBody<CreateGoalInput>(req);
        validateAutoSpawnLimit(body.maxAutoSpawns);
        validateConcurrencyLimit(body.maxConcurrency);
        if (!body.title?.trim()) {
          sendError(res, 400, 'title is required');
          return;
        }
        const remote = normalizeGoalRemote(body.remote);
        const goal = store.createGoal({
          title: body.title.trim(),
          description: body.description?.trim() || '',
          cwd: body.cwd?.trim() || undefined,
          remote,
          maxAutoSpawns: body.maxAutoSpawns,
          maxConcurrency: body.maxConcurrency,
        });
        // Create one default task so users can add points immediately without ceremony.
        store.createTask({ goalId: goal.id, title: '主线任务', description: '' });
        eventBus.publish({ type: 'graph.changed', goalId: goal.id });
        eventBus.publish({ type: 'goals.changed' });
        sendJson(res, 201, { goal });
        return;
      }

      // /api/goals/:goalId ...
      const goalMatch = pathname.match(/^\/api\/goals\/([^/]+)(?:\/(.*))?$/);
      if (goalMatch) {
        const goalId = decodeURIComponent(goalMatch[1]);
        const sub = goalMatch[2] || '';

        const remoteSessions = /^remote-sessions(?:\/([^/]+)(\/import)?)?$/.exec(sub);
        if (remoteSessions && method === (remoteSessions[2] ? 'POST' : 'GET')) {
          const goal = store.getGoal(goalId);
          if (!goal) return sendError(res, 404, 'Goal not found');
          const remote = goal.remote;
          if (!remote) return sendError(res, 400, 'SSH workspace required');
          const key = remoteSessions[1];
          if (!key) return sendJson(res, 200, { sessions: await listRemoteSessions(remote) });
          if (!/^[a-f0-9]{64}$/.test(key)) return sendError(res, 400, 'Invalid remote session key');
          if (method === 'GET') {
            const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined;
            if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
              return sendError(res, 400, 'Invalid preview cursor');
            }
            return sendJson(res, 200, await readRemoteSession(remote, { key, before }));
          }
          const body = await readJsonBody<{ taskId?: string; newTaskTitle?: string; granularity?: ImportGranularity }>(req);
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).some(k => k !== 'taskId' && k !== 'newTaskTitle' && k !== 'granularity') ||
              (body.taskId !== undefined && (typeof body.taskId !== 'string' || store.getTask(body.taskId)?.goalId !== goalId)) ||
              (body.newTaskTitle !== undefined && typeof body.newTaskTitle !== 'string') || goal.archived) {
            return sendError(res, 400, 'Invalid SSH snapshot destination');
          }
          return sendJson(res, 201, await runner.importRemoteSession({
            goalId, remote, key, taskId: body.taskId, newTaskTitle: body.newTaskTitle, granularity: body.granularity,
          }));
        }

        if (!sub && method === 'PATCH') {
          const body = await readJsonBody<UpdateGoalInput>(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendError(res, 400, 'Expected a goal patch object');
          }
          validateAutoSpawnLimit(body.maxAutoSpawns);
          validateConcurrencyLimit(body.maxConcurrency);
          for (const key of ['autoAdvance', 'pinned', 'archived'] as const) {
            if (body[key] !== undefined && typeof body[key] !== 'boolean') {
              return sendError(res, 400, `${key} must be a boolean`);
            }
          }
          if (body.archived && body.pinned) {
            return sendError(res, 400, 'A goal cannot be both pinned and archived');
          }
          const result = store.transaction(() => {
            const existing = store.getGoal(goalId);
            if (!existing) return null;
            if (body.autoAdvance && (existing.archived || body.archived)) return 'archived';
            if (body.archived) {
              body.pinned = false;
              body.autoAdvance = false;
            } else if (body.pinned) {
              body.archived = false;
            }
            const goal = store.updateGoal(goalId, body)!;
            const goalChanges: StaleCode[] = [];
            if (goal.description !== existing.description) goalChanges.push(GOAL_DESCRIPTION_CHANGED);
            if (goal.cwd !== existing.cwd) goalChanges.push(GOAL_CWD_CHANGED);
            if (!sameGoalRemote(goal.remote, existing.remote)) goalChanges.push(GOAL_REMOTE_CHANGED);
            const staledPointIds = goalChanges.length
              ? propagateGoalStale(store, goalId, goalChanges)
              : [];
            return { goal, staledPointIds };
          });
          if (!result) return sendError(res, 404, 'Goal not found');
          if (result === 'archived') return sendError(res, 400, 'Cannot enable autoAdvance on an archived goal');
          eventBus.publish({ type: 'graph.changed', goalId });
          eventBus.publish({ type: 'goals.changed' });
          if (body.autoAdvance === true) void runner.maybeAutoAdvance(goalId);
          sendJson(res, 200, result);
          return;
        }

        if (!sub && method === 'DELETE') {
          const ok = idleOnly
            ? deleteIdle(() => store.listPoints(goalId), () => store.deleteGoal(goalId))
            : await withoutAutoAdvance(goalId, async () => {
                await stopForCascade(goalId);
                return store.deleteGoal(goalId);
              });
          if (!ok) return sendError(res, 404, 'Goal not found');
          eventBus.publish({ type: 'goals.changed' });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (sub === 'status' && method === 'GET') {
          const goal = store.getGoal(goalId);
          if (!goal) return sendError(res, 404, 'Goal not found');
          const { candidates, points, edges, archived, failed, tasks } = runner.selectWave({
            goalId, includeStale: url.searchParams.get('includeStale') === 'true',
          });
          const byId = new Map(points.map(p => [p.id, p]));
          const active = points.filter(p => !archived.has(p.taskId));
          const live = new Set(runner.getLiveRunIds());
          const running = points.filter(p => p.activeRunId && live.has(p.activeRunId));
          const launching = points.filter(p => runner.isLaunching(p.id));
          const descriptions = new Map(tasks.map(t => [t.id, t.description]));
          const questions = points.filter(p => isActiveHumanGate(p, byId, edges, archived)).map(p => ({
            ...pointSummary(p), questionId: questionId(p, goal, descriptions.get(p.taskId)!, edges, byId), question: p.pendingQuestion?.question || p.prompt,
            options: p.pendingQuestion?.options ?? [], previousAnswer: p.pendingQuestion?.answer ?? null,
          }));
          const state = questions.length ? 'needs_human' : failed.length ? 'failed'
            : running.length || launching.length ? 'running'
            : active.length && active.every(p => p.status === 'done') ? 'done' : 'idle';
          return sendJson(res, 200, {
            goalId, title: goal.title, cwd: goal.cwd, remote: goal.remote, autoAdvance: goal.autoAdvance,
            archived: goal.archived, state, questions, failed: failed.map(pointSummary),
            running: running.map(p => ({ ...pointSummary(p), runId: p.activeRunId })),
            launching: launching.map(pointSummary), candidates: candidates.map(pointSummary),
            ...(url.searchParams.get('inventory') === 'true' && {
              tasks: tasks.map(({ id, title, archived }) => ({ id, title, archived })),
              points: points.map(pointSummary),
            }),
            ...(url.searchParams.get('usage') === 'true' && { usage: store.getGoalUsage(goalId, true)?.usage }),
          });
        }

        if (sub === 'usage' && method === 'GET') {
          const ledger = store.getGoalUsage(goalId, url.searchParams.get('summary') === 'true');
          if (!ledger) return sendError(res, 404, 'Goal not found');
          return sendJson(res, 200, ledger);
        }

        if (sub === 'graph' && method === 'GET') {
          if (auth.role === 'worker' && auth.worker.goalId !== goalId) {
            return sendError(res, 403, 'Worker token is scoped to a different goal');
          }
          const snapshot = store.getGoalGraphSnapshot(goalId, runner.getLiveRunIds());
          if (!snapshot) return sendError(res, 404, 'Goal not found');
          sendJson(res, 200, { ...snapshot, resumingPointIds: runner.getResumingPointIds(goalId) });
          return;
        }

        if (sub === 'tasks' && method === 'POST') {
          const body = await readJsonBody<{ title?: unknown; description?: unknown } & GraphCaller>(req);
          const title = typeof body.title === 'string' ? body.title.trim() : '';
          if (!title) return sendError(res, 400, 'title is required');
          if (body.description !== undefined && typeof body.description !== 'string') {
            return sendError(res, 400, 'description must be a string');
          }
          const description = typeof body.description === 'string' ? body.description.trim() : '';
          const { task, run } = store.transaction(() => {
            if (!store.getGoal(goalId)) throw new TargetGoalNotFoundError('Goal not found');
            const run = graphWorkerRun(store, goalId, req, body, auth);
            const task = store.createTask({ goalId, title, description });
            return { task, run };
          });
          if (run) {
            publishGraphOp(run, {
              title: 'Agent 新建任务泳道 (create-task)',
              text: `${task.title} (${task.id})`,
            });
          }
          eventBus.publish({ type: 'graph.changed', goalId });
          sendJson(res, 201, { task });
          return;
        }

        if (sub === 'points' && method === 'POST') {
          const body = await readJsonBody<Partial<CreatePointInput> & GraphCaller>(req);
          if (body.harness !== undefined && !isHarness(body.harness)) return sendError(res, 400, 'Invalid harness');
          if (body.model !== undefined && body.model !== null && !isValidModelId(body.model)) {
            return sendError(res, 400, 'Invalid model');
          }
          if (body.lockedByHuman !== undefined && typeof body.lockedByHuman !== 'boolean') {
            return sendError(res, 400, 'lockedByHuman must be a boolean');
          }
          const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
          const firstPromptLine = rawPrompt
            .split('\n')
            .map((line) => line.replace(/\s+/g, ' ').trim())
            .find(Boolean) ?? '';
          const derivedTitle = firstPromptLine.length <= 80
            ? firstPromptLine
            : firstPromptLine.slice(0, 79).replace(/[\uD800-\uDBFF]$/, '') + '…';
          const title = (typeof body.title === 'string' ? body.title.trim() : '') || derivedTitle;
          if (!title) return sendError(res, 400, 'title or prompt is required');
          const prompt = rawPrompt || title;
          for (const key of ['dependsOn', 'insertBefore'] as const) {
            const ids = body[key];
            if (ids !== undefined && (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.trim()))) {
              return sendError(res, 400, `${key} must be an array of non-empty strings`);
            }
          }
          const { created, run } = store.transaction(() => {
            const goal = store.getGoal(goalId);
            if (!goal) throw new TargetGoalNotFoundError('Goal not found');
            const run = graphWorkerRun(store, goalId, req, body, auth);
            if (run) {
              const count = store.countAutoSpawnedPoints(goalId);
              if (count >= goal.maxAutoSpawns) {
                throw new WorkerConflictError(`Auto-spawn limit reached (${count}/${goal.maxAutoSpawns}); call ask-human for human decision`);
              }
            }
            const taskId = body.taskId || ensureActiveTask(store, goalId).id;
            const created = store.createPoint({
              goalId, taskId, title, prompt,
              harness: body.harness,
              model: typeof body.model === 'string' ? body.model.trim() : (body.model ?? null), effort: body.effort, lockedByHuman: body.lockedByHuman,
              dependsOn: body.dependsOn, insertBefore: body.insertBefore, spawnedByRunId: run?.id,
            });
            publishImages(created.point.prompt);
            return { created, run };
          });
          if (run) publishGraphOp(run, {
            title: 'Agent 派生新节点 (spawn-point)', text: title, targetPointId: created.point.id,
          });
          eventBus.publish({ type: 'graph.changed', goalId, pointId: created.point.id });
          sendJson(res, 201, created);
          return;
        }

        if (sub === 'edges' && method === 'POST') {
          const body = await readJsonBody<Pick<Edge, 'fromPointId' | 'toPointId'> & GraphCaller>(req);
          const { fromPointId, toPointId } = body;
          if (typeof fromPointId !== 'string' || !fromPointId.trim() || typeof toPointId !== 'string' || !toPointId.trim()) {
            return sendError(res, 400, 'fromPointId and toPointId are required');
          }
          const { edge, run, staledPointIds } = store.transaction(() => {
            if (!store.getGoal(goalId)) throw new TargetGoalNotFoundError('Goal not found');
            const run = graphWorkerRun(store, goalId, req, body, auth);
            const prevStatus = new Map(store.listPoints(goalId).map(p => [p.id, p.status]));
            const edge = store.createEdge({ goalId, fromPointId, toPointId });
            const staledPointIds = store.listPoints(goalId)
              .filter(p => p.status !== 'done' && prevStatus.get(p.id) === 'done')
              .map(p => p.id);
            return { edge, run, staledPointIds };
          });
          if (run) publishGraphOp(run, {
            title: 'Agent 添加依赖边 (link)', text: `${fromPointId} → ${toPointId}`, targetPointId: toPointId,
          });
          eventBus.publish({ type: 'graph.changed', goalId });
          sendJson(res, 201, { edge, staledPointIds });
          return;
        }

        if (sub === 'run-ready' && method === 'POST') {
          if (!store.getGoal(goalId)) return sendError(res, 404, 'Goal not found');
          const body = await readJsonBody<{ includeStale?: boolean; maxConcurrency?: number }>(req);
          validateConcurrencyLimit(body.maxConcurrency);
          const result = await runner.runReadyPoints({
            goalId,
            includeStale: Boolean(body.includeStale),
            maxConcurrency: body.maxConcurrency,
          });
          eventBus.publish({ type: 'graph.changed', goalId });
          sendJson(res, 200, result);
          return;
        }

        // A path of its own, not a flag: a server without it answers 404 instead of writing.
        if ((sub === 'apply-patch' || sub === 'preview-patch') && method === 'POST') {
          if (!store.getGoal(goalId)) return sendError(res, 404, 'Goal not found');
          const body = await readJsonBody<{ ops?: unknown; reason?: string; previewId?: unknown }>(req);
          const problem = graphPatchProblem(body.ops);
          if (problem) return sendError(res, 400, `Invalid graph patch: ${problem}`);
          if (body.previewId !== undefined && typeof body.previewId !== 'string') {
            return sendError(res, 400, 'previewId must be a string');
          }
          const ops = body.ops as GraphPatchOp[];
          // A launch that has not reached the store yet also blocks a delete.
          const doomed = () => {
            const tasks = new Set(ops.flatMap(op => op.op === 'delete_task' ? [op.taskId] : []));
            return [
              ...ops.flatMap(op => op.op === 'delete_point' ? store.getPoint(op.pointId) ?? [] : []),
              ...tasks.size ? store.listPoints(goalId).filter(p => tasks.has(p.taskId)) : [],
              // A Point moved into a Task that the same patch deletes goes with it.
              ...ops.flatMap(op => op.op === 'move_point' && tasks.has(op.taskId) ? store.getPoint(op.pointId) ?? [] : []),
            ];
          };
          if (sub === 'preview-patch') {
            // Checked on its own: inside another transaction the preview could not roll back.
            deleteIdle(doomed, () => null);
            return sendJson(res, 200, previewGraphPatch(store, goalId, ops));
          }
          const resPatch = deleteIdle(doomed, () => applyGraphPatch(store, goalId, ops, body.reason || '应用图谱改动预览', body.previewId as string | undefined));
          eventBus.publish({ type: 'graph.changed', goalId });
          const snapshot = store.getGoalGraphSnapshot(goalId, runner.getLiveRunIds()) || undefined;
          sendJson(res, 200, { ...resPatch, snapshot });
          return;
        }

        if (sub === 'plan' && method === 'POST') {
          if (!store.getGoal(goalId)) return sendError(res, 404, 'Goal not found');
          const body = await readJsonBody<{
            instruction?: string;
            harness?: HarnessKind;
            apply?: boolean;
            previous?: unknown;
          }>(req);
          if (!body.instruction?.trim()) return sendError(res, 400, 'instruction is required');
          const { previous } = body;
          if (previous !== undefined) {
            const p = previous as Partial<Record<keyof PreviousPlan, unknown>> | null;
            if (!p || typeof p !== 'object' || typeof p.summary !== 'string' || !Array.isArray(p.instructions) ||
                !p.instructions.every(i => typeof i === 'string')) {
              return sendError(res, 400, 'previous needs instructions (strings), summary and ops');
            }
            const problem = graphPatchProblem(p.ops);
            if (problem) return sendError(res, 400, `Invalid previous plan: ${problem}`);
          }
          // The caller cancels by dropping the request: stop the planner and leave no preview.
          const cancel = new AbortController();
          res.once('close', () => { if (!res.writableEnded) cancel.abort(); });
          let plan;
          try {
            plan = await runner.planGraph({
              goalId,
              instruction: body.instruction.trim(),
              harness: body.harness,
              previous: previous as PreviousPlan | undefined,
              signal: cancel.signal,
            });
          } catch (error) {
            if (cancel.signal.aborted) return;
            throw error;
          }
          if (cancel.signal.aborted) return;
          let staledPointIds: string[] = [];
          let createdPointIds: string[] = [];
          // A plan that deletes is never applied unseen: the caller reviews it and sends it to apply-patch.
          const applied = Boolean(body.apply) && !plan.ops.some(op => REVIEWED_OPS.includes(op.op));
          if (applied && plan.ops.length > 0) {
            const resPatch = applyGraphPatch(store, goalId, plan.ops, `自然语言改图: ${body.instruction.trim().slice(0, 60)}`);
            staledPointIds = resPatch.staledPointIds;
            createdPointIds = resPatch.createdPointIds;
            eventBus.publish({ type: 'graph.changed', goalId });
          }
          let previewId: string | undefined, problem: string | undefined;
          let removal = {};
          if (!applied) {
            // The plan is paid for: return it with the reason instead of failing the request.
            try {
              let preview;
              ({ staledPointIds, previewId, ...preview } = previewGraphPatch(store, goalId, plan.ops));
              removal = preview;
            } catch (error) {
              problem = error instanceof Error ? error.message : String(error);
            }
          }
          const snapshot = applied
            ? store.getGoalGraphSnapshot(goalId, runner.getLiveRunIds()) || undefined
            : undefined;
          sendJson(res, 200, {
            ...plan,
            applied,
            staledPointIds,
            createdPointIds,
            snapshot,
            previewId,
            problem,
            ...removal,
          });
          return;
        }

        if (sub === 'import-native-session' && method === 'POST') {
          if (!store.getGoal(goalId)) return sendError(res, 404, 'Goal not found');
          const body = await readJsonBody<{
            taskId?: string;
            newTaskTitle?: string;
            harness?: HarnessKind;
            sessionId?: string;
            granularity?: ImportGranularity;
            path?: string;
            title?: string;
          }>(req);
          if (!body.harness || !body.sessionId || !body.path) {
            return sendError(res, 400, 'harness, sessionId, and path are required');
          }
          const imported = await runner.importNativeSession({
            goalId,
            taskId: body.taskId,
            newTaskTitle: body.newTaskTitle,
            granularity: body.granularity,
            harness: body.harness,
            sessionId: body.sessionId,
            path: body.path,
            title: body.title,
          });
          sendJson(res, 201, imported);
          return;
        }
      }

      // /api/tasks/:taskId[/move]
      const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(move))?$/);
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const sub = taskMatch[2] || '';
        if (sub === 'move' && method === 'POST') {
          const body = await readJsonBody<MoveTaskInput>(req);
          if (body?.targetGoalId === undefined) {
            return sendError(res, 400, 'targetGoalId is required');
          }
          if (typeof body.targetGoalId !== 'string' || !body.targetGoalId.trim()) {
            return sendError(res, 400, 'targetGoalId must be a non-empty string');
          }
          const targetGoalId = body.targetGoalId.trim();
          const result = store.transaction(() => {
            const current = store.getTask(taskId);
            if (!current) return null;
            const live = new Set(runner.getLiveRunIds());
            const taskPoints = store.listPoints(current.goalId).filter(p => p.taskId === taskId);
            for (const point of taskPoints) {
              if (point.activeRunId && live.has(point.activeRunId)) {
                return 'Stop live runs in this task before moving it';
              }
              if (runner.isLaunching(point.id)) {
                return 'Stop launching runs in this task before moving it';
              }
              if (point.status === 'running' || point.activeRunId ||
                  (live.size && store.listRunsForPoint(point.id).some(run => live.has(run.id)))) {
                return 'Cannot move a task with an active run';
              }
            }
            return store.moveTask(taskId, { targetGoalId });
          });
          if (!result) return sendError(res, 404, 'Task not found');
          if (typeof result === 'string') return sendError(res, 409, result);
          eventBus.publish({ type: 'graph.changed', goalId: result.sourceGoalId });
          if (result.targetGoalId !== result.sourceGoalId) {
            eventBus.publish({ type: 'graph.changed', goalId: result.targetGoalId });
          }
          sendJson(res, 200, result);
          return;
        }
        if (!sub) {
          const existing = store.getTask(taskId);
          if (!existing) return sendError(res, 404, 'Task not found');
          if (method === 'PATCH') {
            const body = await readJsonBody<{ title?: unknown; description?: unknown; archived?: unknown } & GraphCaller>(req);
            const patch: UpdateTaskInput = {};
            if (body.archived !== undefined) {
              if (typeof body.archived !== 'boolean') return sendError(res, 400, 'archived must be a boolean');
              patch.archived = body.archived;
            }
            if (body.title !== undefined) {
              if (typeof body.title !== 'string' || !body.title.trim()) {
                return sendError(res, 400, 'title must be a non-empty string');
              }
              patch.title = body.title.trim();
            }
            if (body.description !== undefined) {
              if (typeof body.description !== 'string') {
                return sendError(res, 400, 'description must be a string');
              }
              patch.description = body.description.trim();
            }
            const result = store.transaction(() => {
              const current = store.getTask(taskId);
              if (!current) return null;
              const run = graphWorkerRun(store, current.goalId, req, body, auth);
              if (run && (body.title !== undefined || body.description !== undefined)) {
                throw auth.role === 'worker'
                  ? new ForbiddenError('Workers may only archive or restore a task')
                  : new InvalidRequestError('Workers may only archive or restore a task');
              }
              if (run && patch.archived && !current.archived && store.getGoal(current.goalId)?.autoAdvance &&
                  store.listPoints(current.goalId).some(p => p.taskId === taskId && p.status === 'failed')) {
                throw new WorkerConflictError('This Task has a failed Point that pauses the Goal. A person must archive it');
              }
              const task = store.updateTask(taskId, patch)!;
              const staledPointIds = task.description !== current.description
                ? propagateTaskStale(store, current.goalId, taskId, TASK_DESCRIPTION_CHANGED)
                : [];
              return { task, staledPointIds, run, archivedChanged: patch.archived !== undefined && task.archived !== current.archived };
            });
            if (!result) return sendError(res, 404, 'Task not found');
            if (result.run && result.archivedChanged) {
              publishGraphOp(result.run, {
                title: result.task.archived ? 'Agent 归档任务泳道 (archive-task)' : 'Agent 恢复任务泳道 (restore-task)',
                text: `${result.task.title} (${result.task.id})`,
              });
            }
            eventBus.publish({ type: 'graph.changed', goalId: result.task.goalId });
            sendJson(res, 200, { task: result.task, staledPointIds: result.staledPointIds });
            return;
          }
          if (method === 'DELETE') {
            if (idleOnly) {
              deleteIdle(() => store.listPoints(existing.goalId).filter(p => p.taskId === taskId), () => store.deleteTask(taskId));
            } else await withoutAutoAdvance(existing.goalId, async () => {
              await stopForCascade(existing.goalId, taskId);
              store.transaction(() => {
                const current = store.getTask(taskId);
                if (!current) return;
                if (current.goalId !== existing.goalId) {
                  throw new WorkerConflictError('Task moved to another goal during deletion; retry if you still want to delete it');
                }
                store.deleteTask(taskId);
              });
            });
            eventBus.publish({ type: 'graph.changed', goalId: existing.goalId });
            sendJson(res, 200, { ok: true });
            return;
          }
        }
      }

      // /api/edges/:edgeId
      const edgeMatch = pathname.match(/^\/api\/edges\/([^/]+)$/);
      if (edgeMatch && method === 'DELETE') {
        const edgeId = decodeURIComponent(edgeMatch[1]);
        const edge = store.transaction(() => {
          const existing = store.getEdge(edgeId);
          if (!existing || !store.deleteEdge(edgeId)) return null;
          return existing;
        });
        if (!edge) return sendError(res, 404, 'Edge not found');
        eventBus.publish({ type: 'graph.changed', goalId: edge.goalId });
        sendJson(res, 200, { ok: true });
        return;
      }

      // /api/points/:pointId ...
      if (pointMatch) {
        const pointId = decodeURIComponent(pointMatch[1]);
        const sub = pointMatch[2] || '';

        if (sub === 'file' && method === 'GET') {
          const point = store.getPoint(pointId);
          const goal = point && store.getGoal(point.goalId);
          if (!goal) return sendError(res, 404, 'Point not found');
          if (goal.remote) return sendError(res, 409, 'Remote files are unavailable');
          return servePointFile(res, goal.cwd, url.searchParams.get('path') ?? '');
        }

        if (sub === 'reveal-file' && method === 'POST') {
          const point = store.getPoint(pointId);
          const goal = point && store.getGoal(point.goalId);
          if (!goal) return sendError(res, 404, 'Point not found');
          if (goal.remote) return sendError(res, 409, 'Remote files are unavailable');
          const body = await readJsonBody<{ path?: unknown }>(req);
          if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.path !== 'string') {
            return sendError(res, 400, 'path must be a string');
          }
          const revealer = deps.revealFile ?? defaultRevealFile;
          return revealPointFile(res, goal.cwd, body.path, revealer);
        }

        if (!sub && method === 'PATCH') {
          const body = await readJsonBody<Record<string, unknown>>(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendError(res, 400, 'Expected a point patch object');
          }
          const patch: UpdatePointInput = {};
          if (body.title !== undefined) {
            if (typeof body.title !== 'string' || !body.title.trim()) {
              return sendError(res, 400, 'title must be a non-empty string');
            }
            patch.title = body.title.trim();
          }
          if (body.prompt !== undefined) {
            if (typeof body.prompt !== 'string') return sendError(res, 400, 'prompt must be a string');
            patch.prompt = body.prompt;
          }
          if (body.lockedByHuman !== undefined) {
            if (typeof body.lockedByHuman !== 'boolean') return sendError(res, 400, 'lockedByHuman must be a boolean');
            patch.lockedByHuman = body.lockedByHuman;
          }
          if (body.harness !== undefined) {
            if (!isHarness(body.harness)) return sendError(res, 400, 'Invalid harness');
            patch.harness = body.harness;
          }
          if (body.model !== undefined) {
            if (body.model !== null && !isValidModelId(body.model)) {
              return sendError(res, 400, 'Invalid model');
            }
            patch.model = body.model === null ? null : body.model.trim();
          }
          if (body.effort !== undefined) {
            if (body.effort !== null && !isReasoningEffort(body.effort)) {
              return sendError(res, 400, `effort must be one of: ${EFFORT_LEVELS.join(', ')} or null`);
            }
            patch.effort = body.effort;
          }
          if (body.status !== undefined) {
            if (typeof body.status !== 'string' || !(POINT_STATUSES as readonly string[]).includes(body.status)) {
              return sendError(res, 400, `status must be one of: ${POINT_STATUSES.join(', ')}`);
            }
            patch.status = body.status as PointStatus;
          }
          if (body.staleReason !== undefined) {
            if (body.staleReason !== null && typeof body.staleReason !== 'string') {
              return sendError(res, 400, 'staleReason must be a string or null');
            }
            patch.staleReason = body.staleReason;
          }
          if (body.staleCodes !== undefined) {
            if (!Array.isArray(body.staleCodes) || !body.staleCodes.every(isStaleCode)) {
              return sendError(res, 400, 'staleCodes must be an array of valid stale codes');
            }
            patch.staleCodes = [...body.staleCodes];
          }
          if (body.taskId !== undefined) {
            if (typeof body.taskId !== 'string' || !body.taskId.trim()) {
              return sendError(res, 400, 'taskId must be a non-empty string');
            }
            patch.taskId = body.taskId.trim();
          }
          if (body.baseUpdatedAt !== undefined && typeof body.baseUpdatedAt !== 'string') {
            return sendError(res, 400, 'baseUpdatedAt must be a string');
          }
          const conclusionInput = body.conclusion !== undefined ? parsePointConclusion(body.conclusion) : undefined;
          const questionInput = body.pendingQuestion !== undefined ? parsePointQuestion(body.pendingQuestion) : undefined;

          const result = store.transaction(() => {
            const existing = store.getPoint(pointId);
            if (!existing) return null;
            // An edit made on an older Point than the stored one would undo whatever was written since.
            if (body.baseUpdatedAt !== undefined && body.baseUpdatedAt !== existing.updatedAt) return { changed: existing };
            if (patch.taskId !== undefined && patch.taskId !== existing.taskId) {
              const conflict = activeMoveConflict(existing, runner);
              if (conflict) throw new PointRunConflictError(conflict);
              if (store.getTask(patch.taskId)?.goalId !== existing.goalId) {
                throw new InvalidTargetTaskError(`Task not found in target goal: ${patch.taskId}`);
              }
            }
            let nextConclusion: PointConclusion | null | undefined;
            if (conclusionInput === null) {
              nextConclusion = null;
            } else if (conclusionInput) {
              const prev = existing.conclusion;
              const sameContent = prev !== null &&
                prev.summary === conclusionInput.summary &&
                prev.source === conclusionInput.source &&
                sameStringArray(prev.artifacts, conclusionInput.artifacts) &&
                sameStringArray(prev.highlights, conclusionInput.highlights);
              nextConclusion = {
                summary: conclusionInput.summary,
                artifacts: conclusionInput.artifacts,
                highlights: conclusionInput.highlights,
                updatedAt: conclusionInput.updatedAt ??
                  (sameContent && typeof prev.updatedAt === 'string' ? prev.updatedAt : new Date().toISOString()),
                source: conclusionInput.source,
              };
            }
            const promptChanged = typeof patch.prompt === 'string' && patch.prompt !== existing.prompt;
            const conclusionChanged =
              nextConclusion !== undefined &&
              !samePointConclusion(nextConclusion, existing.conclusion);
            const semanticChanged = promptChanged || conclusionChanged;
            const invalidate = promptChanged && !conclusionChanged && !patch.status && existing.status === 'done';
            // Editing a question cannot manufacture a worker request or an answer.
            const asked = existing.pendingQuestion;
            let pendingQuestion: PointQuestion | null | undefined;
            if (questionInput === null) {
              pendingQuestion = null;
            } else if (questionInput) {
              const { question, options } = questionInput;
              const sameQuestion = asked !== null &&
                asked.question === question &&
                sameStringArray(asked.options, options);
              if (asked?.unconfirmedReply && !sameQuestion) {
                throw new InvalidRequestError('Answer the pending reply confirmation before changing the question');
              }
              pendingQuestion = {
                ...(asked?.unconfirmedReply && { unconfirmedReply: asked.unconfirmedReply }),
                question, options,
                askedAt: questionInput.askedAt ??
                  (sameQuestion && typeof asked.askedAt === 'string' ? asked.askedAt : new Date().toISOString()),
                runId: asked?.runId ?? null, answeredAt: asked?.answeredAt,
                answer: question === asked?.question ? asked?.answer : undefined,
              };
            } else if (asked?.answeredAt && conclusionChanged) {
              // The recorded answer no longer says what was decided.
              pendingQuestion = { ...asked, answer: undefined };
            }
            // Self-invalidation replaces the display reason, but must honor explicit code edits.
            const staleCodes = patch.staleCodes ?? (patch.staleReason === null ? [] : existing.staleCodes);
            const updated = store.updatePoint(pointId, {
              ...patch,
              ...(nextConclusion !== undefined && { conclusion: nextConclusion }),
              ...(pendingQuestion !== undefined && { pendingQuestion }),
              lockedByHuman: patch.lockedByHuman ?? (promptChanged ? true : undefined),
              ...(invalidate && outdatedPatch({ ...existing, staleCodes }, '节点指令已更新')),
              bumpVersion: semanticChanged,
            })!;

            const reason = conclusionChanged
              ? `上游节点「${updated.title}」结论已手动修订 (v${updated.version})`
              : `上游节点「${updated.title}」指令变更 (v${updated.version})`;
            const staledPointIds = semanticChanged ? propagateStale(store, pointId, reason) : [];
            publishImages(updated.prompt);
            return { goalId: existing.goalId, point: updated, staledPointIds };
          });
          if (!result) return sendError(res, 404, 'Point not found');
          if ('changed' in result) {
            return sendJson(res, 409, { error: 'Point changed since baseUpdatedAt', point: result.changed });
          }

          eventBus.publish({ type: 'graph.changed', goalId: result.goalId, pointId });
          sendJson(res, 200, { point: result.point, staledPointIds: result.staledPointIds });
          return;
        }

        if (sub === 'move' && method === 'POST') {
          const body = await readJsonBody<MovePointInput>(req);
          if (body?.targetGoalId === undefined && body?.targetTaskId === undefined) {
            return sendError(res, 400, 'targetGoalId or targetTaskId is required');
          }
          for (const key of ['targetGoalId', 'targetTaskId'] as const) {
            const value = body[key];
            if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
              return sendError(res, 400, `${key} must be a non-empty string`);
            }
          }
          const result = store.transaction(() => {
            const existing = store.getPoint(pointId);
            if (!existing) return null;
            const conflict = activeMoveConflict(existing, runner);
            if (conflict) return conflict;
            return store.movePoint(pointId, body);
          });
          if (!result) return sendError(res, 404, 'Point not found');
          if (typeof result === 'string') return sendError(res, 409, result);
          eventBus.publish({ type: 'graph.changed', goalId: result.sourceGoalId, pointId });
          if (result.targetGoalId !== result.sourceGoalId) {
            eventBus.publish({ type: 'graph.changed', goalId: result.targetGoalId, pointId });
          }
          sendJson(res, 200, result);
          return;
        }

        if (sub === 'answer' && method === 'POST') {
          const body = await readJsonBody<{
            answer?: string;
            questionId?: string;
            allowAutoAdvance?: boolean;
            rerunPoint?: boolean;
          }>(req);
          if (typeof body.answer !== 'string' || !body.answer.trim()) return sendError(res, 400, 'answer is required');
          if (body.rerunPoint !== undefined && typeof body.rerunPoint !== 'boolean') {
            return sendError(res, 400, 'rerunPoint must be a boolean');
          }
          if (body.questionId !== undefined && typeof body.questionId !== 'string') {
            return sendError(res, 400, 'questionId must be a string');
          }
          const openGate = () => {
            const point = store.getPoint(pointId);
            if (!point) throw new TargetGoalNotFoundError('Point not found');
            if (point.status !== 'needs_human') {
              throw new WorkerConflictError('This Point is not waiting for a decision. It may already have been answered');
            }
            const notDue = gateNotDueReason(store, point);
            if (notDue) throw new WorkerConflictError(notDue);
            if (body.questionId !== undefined) {
              const goal = store.getGoal(point.goalId)!;
              const byId = new Map(store.listPoints(goal.id).map(p => [p.id, p]));
              if (body.questionId !== questionId(point, goal, store.getTask(point.taskId)!.description, store.listEdges(goal.id), byId)) {
                throw new WorkerConflictError('The question has changed. Read it again before answering');
              }
            }
            return point;
          };
          const selected = openGate();
          const answer = body.answer.trim();
          const confirmation = selected.pendingQuestion?.unconfirmedReply;
          if (confirmation) {
            const option = selected.pendingQuestion!.options.indexOf(answer);
            if (option < 0 || (option === 1) !== Boolean(body.rerunPoint)) {
              return sendError(res, 400, 'Choose the first option to accept, or the second with rerunPoint: true to continue');
            }
          }
          let staledPointIds: string[] = [];
          let replyOutdated = false;
          const applyAnswer = () => store.transaction(() => {
            // A decision can change during SSH preflight.
            const existing = openGate();
            if (!body.rerunPoint && body.allowAutoAdvance === false && store.getGoal(existing.goalId)?.autoAdvance) {
              throw new WorkerConflictError('Answer may start automatic work; check the Goal settings');
            }
            const now = new Date().toISOString();
            const asked = existing.pendingQuestion;
            const question = asked?.question;
            const askedBy = asked?.runId;
            if (confirmation !== asked?.unconfirmedReply || (confirmation && askedBy !== selected.pendingQuestion?.runId)) {
              throw new WorkerConflictError('The question has changed. Read it again before answering');
            }
            const askingRun = askedBy ? store.getRun(askedBy) : null;
            if (confirmation) {
              // Continuing is a launch, not a revision. The launch clears the question after preflight.
              const record = { text: answer, runId: askedBy };
              if (body.rerunPoint) return { point: existing, answer: record };
              if (!askingRun) throw new WorkerConflictError('The run awaiting confirmation no longer exists');
              const patch = runConclusionPatch(store, existing, askingRun, {
                summary: confirmation, artifacts: [], highlights: [], updatedAt: now, source: 'stream_extract',
              });
              // Never overwrite a newer edit with an answer to an older version. Nothing is saved then, so nothing is revised.
              replyOutdated = existing.version !== askingRun.pointVersion;
              if (replyOutdated) {
                delete patch.conclusion;
                patch.bumpVersion = false;
              }
              const point = store.updatePointRuntime(pointId, patch)!;
              if (!replyOutdated) staledPointIds = propagateStale(store, pointId, `Updated: ${point.title} (v${point.version})`);
              return { point, answer: record };
            }
            // A decision about old inputs is kept but must not release later work.
            const drift = body.rerunPoint ? null : runDriftReason(store, existing, askingRun);
            // Answering a kept question again replaces its record, so later steps never read both. Highlights keep the history.
            // The brief and the result are a person's text and stay whole, even where an old version added a decision to them.
            const corrects = asked?.answeredAt && existing.decisions.at(-1)?.question === (question ?? '');
            // Only a person decides a Point that no worker ran, so keep its question to ask again if its inputs change.
            const kept = !body.rerunPoint && !askedBy && !existing.activeRunId && !existing.lastRunId;
            const updated = store.updatePoint(pointId, {
              decisions: [...(corrects ? existing.decisions.slice(0, -1) : existing.decisions), {
                question: question ?? '', options: asked?.options ?? [], answer,
                runId: askedBy ?? null, askedAt: asked?.askedAt ?? now, answeredAt: now,
              }],
              lockedByHuman: true,
              pendingQuestion: kept ? {
                question: question ?? '', options: asked?.options ?? [],
                askedAt: asked?.askedAt ?? now, answeredAt: now, answer,
              } : null,
              status: body.rerunPoint ? 'pending' : drift ? 'stale' : 'done',
              // A rerun still has to tell the resumed session what changed while it waited.
              staleReason: body.rerunPoint ? existing.staleReason : drift,
              staleCodes: body.rerunPoint || drift ? existing.staleCodes : [],
              conclusion: {
                summary: existing.conclusion?.summary ?? '',
                artifacts: existing.conclusion?.artifacts ?? [],
                highlights: [...(existing.conclusion?.highlights ?? []), decisionHighlight(question, answer)],
                updatedAt: now,
                source: 'human_edit',
              },
              bumpVersion: true,
            })!;
            staledPointIds = propagateStale(store, pointId, `上游节点「${updated.title}」已拍板 (v${updated.version})`);
            publishImages(answer);
            return { point: updated, answer: { text: answer, runId: askedBy } };
          });

          let run;
          if (body.rerunPoint) {
            let target = selected;
            if (selected.activeRunId && selected.pendingQuestion?.runId === selected.activeRunId) {
              await runner.waitForRunExit(pointId, selected.activeRunId);
              target = openGate();
            }
            const started = await runner.startPointRun({
              pointId,
              mode: target.nativeSessionId ? 'resume' : 'fresh',
              ...(confirmation && { extraInstruction: 'Check the previous work and finish with a final reply. Respect any denied permissions.' }),
            }, applyAnswer);
            run = started.run;
          } else {
            applyAnswer();
            void runner.maybeAutoAdvance(selected.goalId);
          }

          eventBus.publish({ type: 'graph.changed', goalId: selected.goalId, pointId });
          sendJson(res, 200, { point: store.getPoint(pointId), staledPointIds, run, replyOutdated: replyOutdated || undefined });
          return;
        }

        const existing = store.getPoint(pointId);
        if (!existing) return sendError(res, 404, 'Point not found');

        if (!sub && method === 'DELETE') {
          if (idleOnly) {
            deleteIdle(() => [store.getPoint(pointId)!], () => store.deletePoint(pointId));
          } else await withoutAutoAdvance(existing.goalId, async () => {
            await runner.stopPointRun(pointId);
            store.deletePoint(pointId);
          });
          eventBus.publish({ type: 'graph.changed', goalId: existing.goalId, pointId });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (sub === 'fork' && method === 'POST') {
          const body = await readJsonBody<Parameters<typeof forkPoint>[2]>(req);
          if (body?.model !== undefined && body.model !== null && !isValidModelId(body.model)) {
            return sendError(res, 400, 'Invalid model');
          }
          const forked = forkPoint(store, pointId, body);
          eventBus.publish({ type: 'graph.changed', goalId: existing.goalId, pointId: forked.point.id });
          sendJson(res, 201, forked);
          return;
        }

        if (sub === 'context' && method === 'GET') {
          const goal = store.getGoal(existing.goalId);
          const task = store.getTask(existing.taskId);
          if (!goal || !task) return sendError(res, 404, 'Goal or task not found');
          const modeParam = url.searchParams.get('mode');
          const mode: 'auto' | 'fresh' | 'resume' =
            modeParam === 'fresh' || modeParam === 'resume' ? modeParam : 'auto';
          const harnessParam = url.searchParams.get('harness');
          const harness: HarnessKind =
            isHarness(harnessParam) ? harnessParam : existing.harness;
          const inheritFromPointId = url.searchParams.get('inheritFromPointId');
          const inheritStrategy = url.searchParams.get('inheritStrategy') ?? undefined;
          if (!validInheritStrategy(inheritStrategy)) {
            return sendError(res, 400, 'inheritStrategy must be one of: auto, append, fork');
          }
          if (mode === 'auto') {
            const probe = preparePointAnchorFork(store, existing, harness);
            if (probe) await probe;
          }
          const planArgs = {
            ...anchorForkSupport(harness),
            goal,
            task,
            point: existing,
            allPoints: store.listPoints(existing.goalId),
            edges: store.listEdges(existing.goalId),
            previousRuns: store.listRunsForPoint(pointId),
            apiUrl: deps.apiUrl ?? 'http://127.0.0.1:4319',
            cliPath: deps.cliPath ?? path.resolve(import.meta.dirname, '../../../bin/trifold.mjs'),
            harness,
            mode,
            inheritFromPointId,
            inheritStrategy,
          };
          let agyForkSupported = harness === 'agy' ? cachedAgyAcpForkSupport() : null;
          let plan = planPointContext({ ...planArgs, agyForkSupported });
          if (plan.sessionStrategy === 'fork_upstream' && harness === 'agy' &&
              (inheritStrategy ?? 'auto') === 'auto' && agyForkSupported === null) {
            agyForkSupported = await checkAgyAcpFork();
            if (agyForkSupported === false) {
              plan = planPointContext({ ...planArgs, agyForkSupported: false });
            }
          }
          sendJson(res, 200, plan);
          return;
        }

        if (sub === 'run' && method === 'POST') {
          const body = await readJsonBody<{
            mode?: 'auto' | 'fresh' | 'resume';
            harness?: HarnessKind;
            model?: string;
            effort?: ReasoningEffort;
            inheritFromPointId?: string | null;
            inheritStrategy?: unknown;
            extraInstruction?: string;
          }>(req);
          if (!validInheritStrategy(body.inheritStrategy)) {
            return sendError(res, 400, 'inheritStrategy must be one of: auto, append, fork');
          }
          if (body.model !== undefined && !isValidModelId(body.model)) {
            return sendError(res, 400, 'Invalid model');
          }
          if (
            body.effort !== undefined &&
            !isReasoningEffort(body.effort)
          ) {
            return sendError(res, 400, `effort must be one of: ${EFFORT_LEVELS.join(', ')}`);
          }
          const started = await runner.startPointRun({
            pointId,
            mode: body.mode || 'auto',
            harness: body.harness,
            model: body.model?.trim(),
            effort: body.effort,
            inheritFromPointId: body.inheritFromPointId,
            inheritStrategy: body.inheritStrategy,
            extraInstruction: body.extraInstruction,
          });
          sendJson(res, 200, started);
          return;
        }

        if (sub === 'stop' && method === 'POST') {
          const point = await runner.stopPointRun(pointId);
          eventBus.publish({ type: 'graph.changed', goalId: existing.goalId, pointId });
          sendJson(res, 200, { ok: true, point });
          return;
        }

        if (sub === 'session' && method === 'GET') {
          if (auth.role === 'worker' && existing.goalId !== auth.worker.goalId) {
            return sendError(res, 403, 'Worker token is scoped to a different goal');
          }
          const maxChars = url.searchParams.has('maxChars') ? Number(url.searchParams.get('maxChars')) : undefined;
          const previewChars = url.searchParams.has('previewChars') ? Number(url.searchParams.get('previewChars')) : undefined;
          const index = url.searchParams.get('eventIndex');
          const eventIndex = index === null ? undefined : Number(index);
          if (maxChars !== undefined && (!Number.isSafeInteger(maxChars) || maxChars < 1)) {
            return sendError(res, 400, 'maxChars must be a positive integer');
          }
          if (previewChars !== undefined && (!Number.isSafeInteger(previewChars) || previewChars < 1)) {
            return sendError(res, 400, 'previewChars must be a positive integer');
          }
          if (eventIndex !== undefined && (!index?.trim() || !Number.isSafeInteger(eventIndex) || eventIndex < 0)) {
            return sendError(res, 400, 'eventIndex must be a non-negative integer');
          }
          const level = (eventIndex !== undefined ? 'slice' : url.searchParams.get('level') || 'index') as 'card' | 'index' | 'slice';
          const from = Math.max(0, Number(url.searchParams.get('from') || '0'));
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || '60')));
          const query = url.searchParams.get('query') || undefined;
          const rawKinds = url.searchParams.get('kinds');
          let kinds: SessionEventKind[] | undefined;
          if (rawKinds !== null && rawKinds.trim() !== '') {
            const parsed = rawKinds.split(',').map((k) => k.trim());
            if (parsed.some((k) => !k || !(SESSION_EVENT_KINDS as readonly string[]).includes(k))) {
              return sendError(res, 400, 'kinds must be a comma-separated list of valid session event kinds');
            }
            kinds = [...new Set(parsed)] as SessionEventKind[];
          }
          const runId = url.searchParams.get('runId');
          const callerPointId = auth.role === 'worker' ? auth.worker.pointId : url.searchParams.get('callerPointId');

          const runs = store.listRunsForPoint(pointId);
          const run = (runId ? runs.find((r) => r.id === runId) : runs[0]) || null;

          // Record real cross-session read when invoked by another Point!
          if (callerPointId && callerPointId !== pointId) {
            const caller = store.getPoint(callerPointId);
            if (caller) {
              const crossRead = store.recordCrossRead({
                callerPointId,
                targetPointId: pointId,
                level,
                query: query || null,
              });
              const callerRuns = store.listRunsForPoint(callerPointId);
              const activeCallerRun = callerRuns.find((r) => r.id === caller.activeRunId) || callerRuns[0];
              if (activeCallerRun) {
                const ev = eventBus.appendSessionEvent(activeCallerRun.eventsPath, {
                  timestamp: crossRead.createdAt,
                  kind: 'cross_read',
                  title: `读取节点 Session: ${existing.title}`,
                  text: `level=${level}${query ? ` query="${query}"` : ''} (target=${pointId}, harness=${existing.harness})`,
                  targetPointId: pointId,
                  status: 'ok',
                });
                eventBus.publish({
                  type: 'run.event',
                  goalId: caller.goalId,
                  pointId: callerPointId,
                  runId: activeCallerRun.id,
                  payload: ev,
                });
              }
              eventBus.publish({
                type: 'session.cross_read',
                goalId: existing.goalId,
                pointId: callerPointId,
                payload: { ...crossRead, targetTitle: existing.title },
              });
            }
          }

          const crossReads = store.listCrossReadsForPoint(pointId);
          const viewOptions = {
            point: existing,
            run,
            crossReads,
            level,
            from,
            limit,
            query,
            kinds,
            maxChars,
            previewChars,
            eventIndex,
            includeRaw: url.searchParams.get('includeRaw') === 'true',
          };
          sendJson(res, 200, eventBus.buildSessionView(viewOptions));
          return;
        }

        if (sub === 'agent/commit' && method === 'POST') {
          const body = await readJsonBody<{
            summary?: string;
            artifacts?: string[];
            highlights?: string[];
            runId?: unknown;
          }>(req);
          const summary = body.summary?.trim();
          if (!summary) return sendError(res, 400, 'summary is required');
          let requestedRunId: string;
          if (auth.role === 'worker') {
            if (pointId !== auth.worker.pointId) {
              return sendError(res, 403, 'Worker token does not match target point');
            }
            const bodyRunId = readRunId(req, body.runId);
            if (bodyRunId && bodyRunId !== auth.worker.runId) {
              return sendError(res, 403, 'Worker token does not match runId');
            }
            requestedRunId = auth.worker.runId;
          } else {
            requestedRunId = requireRunId(req, body.runId);
          }
          const now = new Date().toISOString();
          const committed = store.transaction(() => {
            const point = store.getPoint(pointId);
            // Only the currently executing run matching requestedRunId may commit; legacy or delayed commits are rejected.
            if (!point || point.status !== 'running' || point.activeRunId !== requestedRunId) return null;
            const run = store.getRun(requestedRunId);
            if (!run || run.pointId !== pointId || run.status !== 'running') return null;
            const updated = store.updatePointRuntime(pointId, runConclusionPatch(store, point, run, {
              summary,
              artifacts: Array.isArray(body.artifacts) ? body.artifacts.filter(Boolean) : [],
              highlights: Array.isArray(body.highlights) ? body.highlights.filter(Boolean) : [],
              updatedAt: now,
              source: 'agent_commit',
            }))!;
            const staledPointIds = propagateStale(
              store, pointId, `上游节点「${updated.title}」提交了新结论 (v${updated.version})`,
            );
            return { point: updated, staledPointIds, run };
          });
          if (!committed) return sendError(res, 409, 'Active run is missing or no longer matches commit');
          const { point: updated, staledPointIds, run } = committed;
          publishGraphOp(run, { title: COMMIT_GRAPH_OP_TITLE, text: summary }, now);
          eventBus.publish({ type: 'graph.changed', goalId: existing.goalId, pointId });
          if (updated.status === 'done') void runner.maybeAutoAdvance(updated.goalId);
          sendJson(res, 200, { point: updated, staledPointIds });
          return;
        }

        if (sub === 'agent/ask-human' && method === 'POST') {
          const body = await readJsonBody<{ question?: string; options?: string[]; runId?: unknown }>(req);
          if (!body.question?.trim()) return sendError(res, 400, 'question is required');
          let requestedRunId: string;
          if (auth.role === 'worker') {
            if (pointId !== auth.worker.pointId) {
              return sendError(res, 403, 'Worker token does not match target point');
            }
            const bodyRunId = readRunId(req, body.runId);
            if (bodyRunId && bodyRunId !== auth.worker.runId) {
              return sendError(res, 403, 'Worker token does not match runId');
            }
            requestedRunId = auth.worker.runId;
          } else {
            requestedRunId = requireRunId(req, body.runId);
          }
          const now = new Date().toISOString();
          const asked = store.transaction(() => {
            const point = store.getPoint(pointId);
            if (!point || point.status !== 'running' || point.activeRunId !== requestedRunId) return null;
            const run = store.getRun(requestedRunId);
            if (!run || run.pointId !== pointId || run.status !== 'running') return null;
            const updated = store.updatePoint(pointId, {
              status: 'needs_human',
              pendingQuestion: {
                runId: run.id,
                question: body.question!.trim(),
                options: Array.isArray(body.options) ? body.options.filter(Boolean) : [],
                askedAt: now,
              },
            })!;
            return { point: updated, activeRun: run };
          });
          if (!asked) return sendError(res, 409, 'Active run no longer matches ask-human');
          const { point: updated, activeRun } = asked;
          runner.scheduleAskHumanStop(pointId, activeRun.id);
          publishGraphOp(activeRun, { title: '发起人类拍板请求 (ask-human)', text: body.question.trim() }, now);
          eventBus.publish({ type: 'graph.changed', goalId: existing.goalId, pointId });
          sendJson(res, 200, { point: updated });
          return;
        }
      }

      sendError(res, 404, `Route not found: ${method} ${pathname}`);
    } catch (err) {
      if (res.headersSent || res.writableEnded) {
        if (!res.writableEnded) res.destroy();
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof ForbiddenError) return sendError(res, 403, message);
      if (err instanceof TargetGoalNotFoundError) return sendError(res, 404, message);
      if (err instanceof InvalidRequestError || err instanceof InvalidPatchError || err instanceof InvalidPointEffortError || err instanceof InvalidEdgeEndpointError ||
          err instanceof InvalidTargetTaskError || err instanceof InvalidNativeSessionError ||
          err instanceof InvalidRemoteConfigError) return sendError(res, 400, message);
      if (err instanceof RemoteSessionChangedError) return sendError(res, 409, message);
      if (err instanceof RemoteSessionTooLargeError) return sendError(res, 413, message);
      if (err instanceof SessionPlannerError || err instanceof SshPrecheckError ||
          err instanceof SshDirectoryError || err instanceof SshReadError) return sendError(res, 502, message);
      const conflict = err instanceof EdgeConflictError || err instanceof PreviewChangedError || err instanceof WorkerConflictError || err instanceof PointRunConflictError;
      sendError(res, conflict ? 409 : 500, message);
    } finally {
      if (batchId && (!uploading || res.statusCode >= 400)) discard(batchId);
    }
  };
}
