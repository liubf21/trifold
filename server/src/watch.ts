import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { watch } from 'node:fs';
import { extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bind, startServer } from './index.ts';

type Options = NonNullable<Parameters<typeof startServer>[0]>;
type Command = { type: 'prepare' | 'drain' | 'release' } | { type: 'bind'; options: Options; goals?: string[] };
type Reply = { url?: string; goals?: string[] };

// Each generation has its own module cache. Loading a candidate must not open the store or reconcile Runs.
if (import.meta.main) {
  let app: ReturnType<typeof startServer> | undefined;
  process.on('disconnect', () => process.kill(process.pid, 'SIGTERM'));
  process.on('message', async (command: Command) => {
    if (command.type === 'prepare') {
      await import(new URL('../../bin/trifold.mjs', import.meta.url).href);
      process.send!({});
    } else if (command.type === 'bind') {
      app ??= startServer(command.options);
      const url = app.server.listening ? app.apiUrl : await bind(app, Number(command.options.port ?? app.port));
      app.runner.resumeAfterReload(command.goals ?? app.runner.getDeferredGoalIds());
      process.send!({ url });
    } else if (command.type === 'drain') {
      console.log('[trifold] backend changed; draining workers and planners');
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
async function request(child: ChildProcess, command: Command): Promise<Reply> {
  const controller = new AbortController();
  const exited = () => controller.abort();
  child.once('exit', exited);
  const timeout = command.type === 'prepare' ? setTimeout(exited, 10000) : undefined;
  try {
    const reply = once(child, 'message', { signal: controller.signal });
    child.send(command);
    return (await reply)[0];
  } finally {
    clearTimeout(timeout);
    child.off('exit', exited);
  }
}

export async function listen(options: Options) {
  let current = fork(import.meta.filename);
  let candidate: ChildProcess | undefined;
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      candidate?.kill();
      current.kill(signal);
    });
  }
  const supervise = (child: ChildProcess) => child.once('exit', code => {
    if (current !== child) return;
    candidate?.kill();
    process.exit(code ?? 1);
  });
  supervise(current);
  const { url } = await request(current, { type: 'bind', options });
  // Preserve even an OS-assigned port so SSE, MCP and external clients reconnect to the same URL.
  const fixed = { ...options, port: Number(new URL(url!).port) || 80 };
  let revision = 0;
  let busy = false;

  async function reload() {
    busy = true;
    await request(current, { type: 'drain' });
    while (!stopping) {
      const seen = revision;
      await delay(250);
      if (seen !== revision || stopping) continue;
      candidate = fork(import.meta.filename);
      try {
        await request(candidate, { type: 'prepare' });
        if (seen !== revision || stopping) {
          candidate.kill();
          continue;
        }
        const { goals } = await request(current, { type: 'release' });
        await request(candidate, { type: 'bind', options: fixed, goals });
        const previous = current;
        current = candidate;
        supervise(current);
        previous.kill();
      } catch (error) {
        candidate.kill();
        if (stopping) return;
        console.error('[trifold] reload failed; retaining previous server', error);
        await request(current, { type: 'bind', options: fixed });
      } finally {
        candidate = undefined;
      }
      if (seen === revision) break;
      await request(current, { type: 'drain' });
    }
    busy = false;
  }

  const root = join(import.meta.dirname, '../..');
  for (const directory of ['server/src', 'shared', 'bin']) {
    watch(join(root, directory), { recursive: true }, (_, name) => {
      if (name && (directory === 'bin' ? name !== 'trifold.mjs' : extname(name) !== extname(import.meta.filename))) return;
      revision++;
      if (!busy && !stopping) void reload();
    }).on('error', error => console.error('[trifold] watch failed for', directory, error));
  }
  return url;
}
