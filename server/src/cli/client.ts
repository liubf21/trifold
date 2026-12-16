/** Exit codes of the operator commands. Older commands only use 0 and 1. */
export const EXIT = { error: 1, usage: 2, unreachable: 5, timeout: 124 } as const;

export class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

export const apiBase = () => (process.env.TRIFOLD_API_URL || 'http://127.0.0.1:4319').replace(/\/+$/, '');

export async function connect(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(apiBase() + '/api/' + path, init);
  } catch (error) {
    const { cause, message } = error as Error & { cause?: { code?: string } };
    throw new CliError(`Cannot reach Trifold at ${apiBase()} (${cause?.code || message}).\n` +
      'Start it with `trifold serve`, or set TRIFOLD_API_URL.', EXIT.unreachable);
  }
}

export async function request<T = any>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await connect(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export function id(value: string | undefined): string {
  if (!value || value === '.' || value === '..') throw new CliError('Invalid identifier', EXIT.usage);
  return encodeURIComponent(value);
}
