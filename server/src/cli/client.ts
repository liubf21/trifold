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

function unreachable(error: unknown, init?: RequestInit): CliError {
  const { cause, message } = error as Error & { cause?: { code?: string } };
  const refused = cause?.code === 'ECONNREFUSED';
  return new CliError(`Cannot reach Trifold at ${apiBase()} (${cause?.code || message}).\n` +
    (init?.method && init.method !== 'GET' && !refused
      ? 'The change may have been applied. Check `trifold status` before trying again.'
      : 'Start it with `trifold serve`, or set TRIFOLD_API_URL.'), EXIT.unreachable);
}

export async function connect(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(apiBase() + '/api/' + path, init);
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
