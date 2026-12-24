import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync, watch } from 'node:fs';
import { extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { removeOperatorToken } from './cli/client.ts';
import { bind, startServer } from './index.ts';

type Options = NonNullable<Parameters<typeof startServer>[0]>;
type WatchOptions = Options & {
  reloadTimeoutMs?: number;
  /** Watch backend files for automatic reloads (default true). Set false for `--supervised` explicit-only reloads. */
  watch?: boolean;
};
type Command =
  | { type: 'prepare' | 'release' }
  | { type: 'drain'; reason?: string }
  | { type: 'bind'; options: Options; goals?: string[]; generation?: number; reloadError?: string | null };
type Reply = { url?: string; goals?: string[] };
type ChildEvent = { event: 'reload' };

const isChildEvent = (message: unknown): message is ChildEvent =>
  Boolean(message && typeof message === 'object' && 'event' in message);

const isMain = import.meta.main ?? (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(import.meta.filename); }
  catch { return false; }
})();

// Each generation has its own module cache. Loading a candidate must not open the store or reconcile Runs.
if (isMain) {
  let app: ReturnType<typeof startServer> | undefined;
  let currentGeneration = 1;
  let lastReloadError: string | null = null;
  process.on('disconnect', () => process.kill(process.pid, 'SIGTERM'));
  process.on('message', async (command: Command) => {
    if (command.type === 'prepare') {
      await import(new URL('../../bin/trifold.mjs', import.meta.url).href);
      process.send!({});
    } else if (command.type === 'bind') {
      if (command.generation !== undefined) currentGeneration = command.generation;
      if (command.reloadError !== undefined) lastReloadError = command.reloadError;
      // A reload checks only the Goals the old process hands over; a first start checks every unattended one.
      app ??= startServer({
        ...command.options,
        recover: !command.goals,
        reload: {
          get generation() { return currentGeneration; },
          request() {
            lastReloadError = null;
            process.send!({ event: 'reload' });
          },
          lastError: () => lastReloadError,
        },
      });
      const url = app.server.listening ? app.apiUrl : await bind(app, Number(command.options.port ?? app.port));
      app.runner.resumeAfterReload(command.goals ?? app.runner.getDeferredGoalIds());
      process.send!({ url });
    } else if (command.type === 'drain') {
      lastReloadError = null;
      console.log(`[trifold] ${command.reason ?? 'backend changed'}; draining workers and planners`);
      await app!.runner.drainForReload();
      process.send!({});
    } else {
      const { server, eventBus, runner } = app!;
      const closed = once(server, 'close');
      server.close();
      eventBus.endStreams();
      // Allow the final SSE frames to flush without waiting on speculative browser sockets.
      const timeout = setTimeout(() => server.closeAllConnections(), 250);
      await closed;
      clearTimeout(timeout);
      process.send!({ goals: runner.getDeferredGoalIds() });
    }
  });
}

// Only one outstanding request per child. A drain has no deadline: only explicit shutdown may stop live work.
async function request(child: ChildProcess, command: Command, timeoutMs = 10000): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const onMessage = (message: unknown) => {
      if (isChildEvent(message)) return;
      cleanup();
      resolve(message as Reply);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`${command.type} failed: replacement exited (${signal ?? code ?? 'unknown'})`));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const timeout = command.type === 'prepare' || command.type === 'bind'
      ? setTimeout(() => {
        cleanup();
        reject(new Error(`${command.type} timed out`));
      }, timeoutMs)
      : undefined;
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
    try {
      child.send(command);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  const escalation = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, 3000);
  try { await exited; }
  finally { clearTimeout(escalation); }
}

export async function listen(options: WatchOptions) {
  const { reloadTimeoutMs = 10000, watch: watchFiles = true, ...rawServerOptions } = options;
  // Keep one operator token across supervised reloads so Web UI cookies and CLI sessions stay valid.
  const operatorToken = rawServerOptions.operatorToken?.trim()
    || process.env.TRIFOLD_OPERATOR_TOKEN?.trim()
    || randomBytes(32).toString('hex');
  const serverOptions: Options = { ...rawServerOptions, operatorToken };
  // Watch before the first server starts: it announces its URL before the bind below returns, and a change made
  // after that must not be missed. A change seen before the bind returns reloads once it has.
  const watchers = watchFiles ? ['server/src', 'shared', 'bin'].map(directory =>
    watch(join(import.meta.dirname, '../..', directory), { recursive: true }, (_, name) => {
      if (name && (directory === 'bin' ? name !== 'trifold.mjs' : extname(name) !== extname(import.meta.filename))) return;
      triggerReload('backend changed', 250);
    }).on('error', error => console.error('[trifold] watch failed for', directory, error))) : [];
  let current = fork(import.meta.filename);
  let candidate: ChildProcess | undefined;
  let stopping = false;
  let generation = 1;
  let revision = 0;
  let busy = false;
  let pendingReason = 'reload requested';
  let pendingDebounceMs = 25;
  let fixed: Options | undefined;

  function triggerReload(reason: string, debounceMs: number) {
    if (stopping) return;
    revision++;
    pendingReason = reason;
    pendingDebounceMs = debounceMs;
    if (!busy && fixed) void reload().catch(error => console.error('[trifold] reload error', error));
  }

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      if (url) removeOperatorToken(url, operatorToken);
      candidate?.kill();
      current.kill(signal);
    });
  }
  process.on('exit', () => {
    if (url) removeOperatorToken(url, operatorToken);
  });
  if (process.platform !== 'win32') {
    process.on('SIGHUP', () => triggerReload('SIGHUP received', 25));
  }
  const supervise = (child: ChildProcess) => {
    child.once('exit', code => {
      if (current !== child) return;
      candidate?.kill();
      process.exit(code ?? 1);
    });
    child.on('message', (message: unknown) => {
      if (current !== child || !isChildEvent(message) || message.event !== 'reload') return;
      triggerReload('reload requested', 25);
    });
  };
  let url: string | undefined;
  try {
    ({ url } = await request(current, { type: 'bind', options: serverOptions, generation }, reloadTimeoutMs));
  } catch (error) {
    for (const watcher of watchers) watcher.close();
    await stopChild(current);
    throw error;
  }
  supervise(current);
  // Preserve even an OS-assigned port so SSE, MCP and external clients reconnect to the same URL.
  fixed = { ...serverOptions, port: Number(new URL(url!).port) || 80 };
  if (revision) void reload().catch(error => console.error('[trifold] reload error', error));

  async function reload() {
    busy = true;
    try {
      await request(current, { type: 'drain', reason: pendingReason });
      while (!stopping) {
        const seen = revision;
        await delay(pendingDebounceMs);
        if (seen !== revision || stopping) continue;
        candidate = fork(import.meta.filename);
        try {
          await request(candidate, { type: 'prepare' }, reloadTimeoutMs);
          if (seen !== revision || stopping) {
            await stopChild(candidate);
            continue;
          }
          const { goals } = await request(current, { type: 'release' });
          const nextGeneration = generation + 1;
          await request(candidate, { type: 'bind', options: fixed!, goals, generation: nextGeneration }, reloadTimeoutMs);
          generation = nextGeneration;
          const previous = current;
          current = candidate;
          supervise(current);
          previous.kill();
        } catch (error) {
          await stopChild(candidate);
          if (stopping) return;
          const reloadError = error instanceof Error ? error.message : String(error);
          console.error('[trifold] reload failed; retaining previous server', error);
          await request(current, { type: 'bind', options: fixed!, generation, reloadError }, reloadTimeoutMs);
        } finally {
          candidate = undefined;
        }
        if (seen === revision) break;
        await request(current, { type: 'drain', reason: pendingReason });
      }
    } finally {
      busy = false;
    }
  }

  return url;
}
