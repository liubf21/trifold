import { subscribe } from 'node:diagnostics_channel';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

delete process.env.ELECTRON_RUN_AS_NODE;
process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));

const [, , entry, dataDir] = process.argv;
mkdirSync(dataDir, { recursive: true });
const owner = new DatabaseSync(join(dataDir, 'owner.sqlite'));
try {
  owner.exec('BEGIN EXCLUSIVE');
} catch (error) {
  process.send({ error: 'Cannot lock the desktop library. Retry after the previous backend has stopped.' });
  throw error;
}
let shutdownError = false;
process.on('exit', () => {
  owner.close();
  if (shutdownError) process.exitCode = 1;
});

const { listen } = await import(pathToFileURL(entry));
const url = await listen({ host: '127.0.0.1', port: 0, dataDir });
// The backend logs rejected shutdown/finalization promises but still calls exit(0).
// Observe errors during shutdown without parsing the log or replacing its handlers.
for (const signal of ['SIGTERM', 'SIGINT']) {
  if (process.listenerCount(signal)) {
    process.prependOnceListener(signal, () => subscribe('console.error', () => { shutdownError = true; }));
  }
}
if (process.connected) process.send({ url });
