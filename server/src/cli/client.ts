import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** Exit codes of the operator commands. Older commands only use 0 and 1. */
export const EXIT = { error: 1, usage: 2, preview: 3, conflict: 4, unreachable: 5, timeout: 124 } as const;

export class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

export const apiBase = () => (process.env.TRIFOLD_API_URL || 'http://127.0.0.1:4319').replace(/\/+$/, '');

function operatorTokenDir(): string {
  const explicit = process.env.TRIFOLD_TOKEN_DIR?.trim();
  if (explicit) return resolve(explicit);
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir) return join(runtimeDir, 'trifold-auth');
  const suffix = typeof process.getuid === 'function' ? String(process.getuid()) : 'local';
  return join(tmpdir(), `trifold-auth-${suffix}`);
}

export function operatorTokenPath(url: string): string {
  const normalized = url.replace(/\/+$/, '');
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  return join(operatorTokenDir(), `${hash}.token`);
}

export function writeOperatorToken(url: string, token: string): string {
  const target = operatorTokenPath(url);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { chmodSync(dir, 0o700); } catch { /* Best-effort permission tightening. */ }
  }
  const temp = join(dir, `.${randomUUID()}.tmp`);
  writeFileSync(temp, token, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { chmodSync(temp, 0o600); } catch { /* Best-effort permission tightening. */ }
  }
  try {
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return target;
}

export function readOperatorToken(url: string): string | null {
  try {
    return readFileSync(operatorTokenPath(url), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function removeOperatorToken(url: string, expectedToken?: string): void {
  const target = operatorTokenPath(url);
  try {
    if (expectedToken !== undefined) {
      const current = readFileSync(target, 'utf8').trim();
      if (current !== expectedToken) return;
    }
    rmSync(target, { force: true });
  } catch { /* Already removed or inaccessible. */ }
}

export function resolveAuthToken(): string | null {
  const workerToken = process.env.TRIFOLD_WORKER_TOKEN?.trim();
  if (workerToken) return workerToken;
  // Worker contexts must never fall back to the operator token.
  if (process.env.TRIFOLD_POINT_ID || process.env.TRIFOLD_RUN_ID) return null;
  const operatorToken = process.env.TRIFOLD_OPERATOR_TOKEN?.trim();
  if (operatorToken) return operatorToken;
  return readOperatorToken(apiBase());
}

function unreachable(error: unknown, init?: RequestInit): CliError {
  const { cause, message } = error as Error & { cause?: { code?: string } };
  const refused = cause?.code === 'ECONNREFUSED';
  return new CliError(`Cannot reach Trifold at ${apiBase()} (${cause?.code || message}).\n` +
    (init?.method && init.method !== 'GET' && !refused
      ? 'The change may have been applied. Check `trifold status` before trying again.'
      : 'Start it with `trifold serve`, or set TRIFOLD_API_URL.'), EXIT.unreachable);
}

export async function connect(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Authorization')) {
    const token = resolveAuthToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }
  try {
    return await fetch(apiBase() + '/api/' + path, { ...init, headers });
  } catch (error) {
    throw unreachable(error, init);
  }
}

export async function request<T = any>(
  path: string, body?: object, signal?: AbortSignal, { method = body ? 'POST' : 'GET', timeoutMs = 30000 } = {},
): Promise<T> {
  const init = {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
  };
  const response = await connect(path, init);
  const data = await response.json().catch(error => {
    if (!response.ok) return {};
    throw unreachable(error, init); // The connection dropped after the headers.
  });
  if (!response.ok) {
    throw new CliError(data.error || `HTTP ${response.status}`, response.status === 409 ? EXIT.conflict : EXIT.error);
  }
  return data;
}

export function id(value: string | undefined): string {
  if (!value || value === '.' || value === '..') throw new CliError('Invalid identifier', EXIT.usage);
  return encodeURIComponent(value);
}
