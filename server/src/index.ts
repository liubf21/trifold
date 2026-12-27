import { once } from 'node:events';
import { mkdirSync, readlinkSync, statSync } from 'node:fs';
import http from 'node:http';
import { isIPv6 } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TrifoldEventBus } from './core/events.ts';
import { TrifoldStore } from './core/store.ts';
import { killProbesNow } from './harnesses/detect.ts';
import { HarnessRunner } from './harnesses/runner.ts';
import { createRequestHandler, removeStagedAttachments } from './api/router.ts';
import { ensureStarterGoal } from './api/seed.ts';

const PORT = process.env.TRIFOLD_PORT || process.env.PORT || '4319';
const HOST = process.env.TRIFOLD_HOST || '127.0.0.1';
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const STATIC_DIR = path.join(REPO_ROOT, 'dist/web');
const CLI_PATH = path.join(REPO_ROOT, 'bin/trifold.mjs');

export type ReloadControl = {
  readonly generation: number;
  request: () => void;
  lastError?: () => string | null;
};

type ServerOptions = {
  port?: number | string; host?: string; dataDir?: string; seed?: boolean;
  /** Check unattended Goals on start (default true). */
  recover?: boolean;
  /** Supervisor hook for graceful drain-and-reload (`--supervised` / `--watch`). */
  reload?: ReloadControl;
  /** Override OS file manager reveal (for isolated tests / browser verification). */
  revealFile?: (resolvedPath: string, info: { isDirectory: boolean }) => Promise<void>;
};

/**
 * Names the directory a path leads to, equal for every path that leads there. The part that exists is named by its
 * file ID, so links, letter case and mounts do not matter. The rest is named by text: nothing tells yet whether case
 * matters there, so it never does. Throws when the path cannot be followed, for example through a loop of links.
 */
function directoryIdentity(dir: string): string {
  const found = unlessMissing(() => statSync(dir, { bigint: true }));
  if (found) return `${found.dev}:${found.ino}`;
  const parent = path.dirname(dir), name = path.basename(dir);
  if (parent === dir || name === '..') throw new Error(`Cannot tell which directory ${dir} is`);
  if (name === '.') return directoryIdentity(parent);
  // Not path.join: it would drop "link/.." from a target, while the system follows the link first.
  const target = unlessMissing(() => readlinkSync(parent + path.sep + name));
  if (target !== undefined) return directoryIdentity(path.isAbsolute(target) ? target : parent + path.sep + target);
  return `${directoryIdentity(parent)}/${name.normalize('NFD').toUpperCase().normalize('NFC')}`;
}

function unlessMissing<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** A server started inside a worker must not open the store its parent server most likely uses. */
function refuseDefaultStoreInWorker(dataDir?: string) {
  if (!process.env.TRIFOLD_RUN_ID) return;
  const defaultDir = path.join(homedir(), '.trifold');
  const chosen = dataDir ?? (process.env.TRIFOLD_DATA_DIR || defaultDir);
  const hint = 'from inside a Trifold worker (TRIFOLD_RUN_ID is set). Pass a separate --data-dir or set TRIFOLD_DATA_DIR.';
  let same: boolean;
  try { same = directoryIdentity(path.resolve(chosen)) === directoryIdentity(path.resolve(defaultDir)); }
  catch (cause) {
    throw new Error(`Refusing to open ${chosen}: cannot tell whether it is the default data directory (~/.trifold), which is off limits ${hint}`, { cause });
  }
  if (same) throw new Error(`Refusing to open the default data directory (~/.trifold) ${hint}`);
}

export function startServer(options: ServerOptions = {}) {
  const rawPort = options.port ?? PORT;
  const port = Number(rawPort);
  if (!/^\d+$/.test(String(rawPort)) || port > 65535) throw new Error('Expected a port from 0 to 65535.');
  const host = options.host ?? HOST;
  if (!isIPv6(host) && !/^[a-zA-Z0-9.-]+$/.test(host)) throw new Error('Expected a host name or IP address, not a URL.');
  if (options.dataDir !== undefined && !options.dataDir.trim()) throw new Error('--data-dir must not be empty');
  refuseDefaultStoreInWorker(options.dataDir);
  const store = new TrifoldStore(options.dataDir === undefined ? undefined : path.resolve(options.dataDir));
  const eventBus = new TrifoldEventBus();
  const server = http.createServer();
  const localHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  // The CLI, router and workers all need the bound port when the OS chooses it.
  function apiUrl() {
    const address = server.address();
    const boundPort = address && typeof address !== 'string' ? address.port : port;
    return `http://${isIPv6(localHost) ? `[${localHost}]` : localHost}:${boundPort}`;
  }
  const runtime = { store, eventBus, cliPath: CLI_PATH };
  const runner = new HarnessRunner({ ...runtime, get apiUrl() { return apiUrl(); } });

  if (options.seed !== false && !store.listGoals().length) {
    // An npx cache entry can disappear on upgrade and should never be the agent workspace.
    const workspace = path.resolve(store.dataDir, 'starter');
    mkdirSync(workspace, { recursive: true });
    ensureStarterGoal(store, eventBus, workspace);
  }

  const app = {
    ...runtime, server, runner, staticDir: STATIC_DIR, port, host, reload: options.reload,
    revealFile: options.revealFile,
    get apiUrl() { return apiUrl(); },
  };
  server.on('request', createRequestHandler(app));
  // Only the instance that actually got the port may reconcile: a replacement that fails to bind must leave the
  // live runs of the server still holding it untouched.
  server.once('listening', () => {
    const reconciled = store.reconcileOrphanedRuns();
    if (reconciled.length > 0) {
      console.log(`[trifold] reconciled ${reconciled.length} orphaned run(s) from prior crash`);
    }
    removeStagedAttachments(store.dataDir);
    // Unattended Goals carry on by themselves: resume what the last exit cut short, then dispatch what is ready.
    if (options.recover !== false) for (const goal of store.listGoals()) if (goal.autoAdvance) void runner.maybeAutoAdvance(goal.id);
  });
  installShutdownHandlers({ server, store, runner });
  return app;
}

/**
 * Stop every worker before exiting on SIGTERM/SIGINT. The port stays bound until workers are gone so a replacement
 * server cannot reconcile their still-live runs. Repeated signals are ignored: one Ctrl-C under `npm start` delivers
 * two, and killing a worker outright would leave the tools it runs in their own process groups.
 */
function installShutdownHandlers({ server, store, runner }: { server: http.Server; store: TrifoldStore; runner: HarnessRunner }) {
  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      // Never hang: whatever is left is killed by the exit hook and reconciled on the next start.
      setTimeout(() => process.exit(1), 10000).unref();
      console.log(`[trifold] ${signal} received; stopping live runs`);
      runner.shutdown().catch(error => console.error('[trifold] shutdown error', error)).finally(() => {
        server.closeAllConnections();
        server.close();
        store.close();
        process.exit(0);
      });
    });
  }
  // Backstop for uncaught exceptions and other exits that bypass the handlers above.
  process.on('exit', () => {
    runner.killAllNow();
    killProbesNow();
  });
}

export async function listen(options?: ServerOptions) {
  return bind(startServer(options));
}

export async function bind(app: ReturnType<typeof startServer>, port = app.port) {
  app.server.listen(port, app.host);
  await once(app.server, 'listening');
  console.log(`[trifold] listening on ${app.apiUrl}`);
  console.log(`[trifold] data directory: ${app.store.dataDir}`);
  void app.runner.detectHarnesses().catch(() => {});
  return app.apiUrl;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await listen();
}
