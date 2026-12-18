import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

async function waitForHealth(child, dataDir, signal) {
  const [message] = await once(child, 'message', { signal });
  if (message?.error) throw new Error(message.error);
  const url = message?.url;
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url)
    || URL.parse(url)?.origin !== url) throw new Error('Invalid backend address.');
  const response = await fetch(url + '/api/health', { redirect: 'error', signal });
  const health = await response.json();
  if (!response.ok || health.ok !== true || health.dataDir !== dataDir) {
    throw new Error('Desktop backend failed its health check.');
  }
  return url;
}

export function startBackend(entry, dataDir, environment) {
  const env = { ...environment, ELECTRON_RUN_AS_NODE: '1' };
  for (const key of Object.keys(env)) {
    if (key === 'PORT' || (key.startsWith('TRIFOLD_') && !key.endsWith('_BIN'))) delete env[key];
  }
  mkdirSync(dataDir, { recursive: true });
  const log = openSync(join(dataDir, 'backend.log'), 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [join(import.meta.dirname, 'child.mjs'), entry, dataDir], {
      // Only the main process should receive a terminal's Ctrl-C.
      cwd: env.HOME || homedir(), detached: true, env, stdio: ['ignore', log, log, 'ipc'],
    });
  } finally {
    closeSync(log);
  }

  const startup = new AbortController();
  const exited = new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.on('error', error => {
      if (!child.pid) resolve({ error });
      else console.error(error);
    });
  });
  exited.then(() => startup.abort());
  const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(15000)]);
  const ready = waitForHealth(child, dataDir, signal);
  return {
    child, ready, exited,
    stop() {
      startup.abort();
      child.kill('SIGTERM');
    },
  };
}
