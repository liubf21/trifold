import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin';
// Use the exported PATH even in shells where $PATH is a list (fish).
const command = String.raw`/usr/bin/printf '\036'; /usr/bin/printenv PATH; /usr/bin/printf '\037'`;

function directories(path) {
  return [...new Set(path.split(':').filter(isAbsolute))];
}

export function parsePath(output) {
  const match = /^[^\x1e\x1f]*\x1e([^\x00\r\n\x1e\x1f]*)\n\x1f[^\x1e\x1f]*$/.exec(output);
  return match ? directories(match[1]) : [];
}

function probe(shell, env) {
  return new Promise(resolve => {
    const child = spawn(shell, ['-ilc', command], {
      cwd: env.HOME || homedir(), env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let bytes = 0;
    const chunks = [];
    const timer = setTimeout(cancel, 3000);
    function cancel() {
      clearTimeout(timer);
      // A startup script can exit leaving a descendant holding the pipes open.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      child.stdout.destroy();
      child.stderr.destroy();
      resolve([]);
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream.once('error', cancel);
      stream.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 65536) cancel();
        else if (stream === child.stdout) chunks.push(chunk);
      });
    }
    child.once('error', cancel);
    child.once('close', code => {
      clearTimeout(timer);
      resolve(code === 0 ? parsePath(Buffer.concat(chunks).toString()) : []);
    });
  });
}

export async function resolveEnvironment({ shell, env = process.env } = {}) {
  let paths = [];
  try {
    shell ??= userInfo().shell;
    if (shell && isAbsolute(shell)) paths = await probe(shell, env);
  } catch { /* Missing account information or unusable login shell. */ }
  const warning = paths.length ? undefined : 'Login shell PATH unavailable. Using the inherited PATH and system directories.';
  if (warning) paths = directories(`${env.PATH ?? ''}:${systemPath}`);

  // In a bundle harnessPath already prepends Contents/MacOS. In a checkout
  // the launcher lives here, outside the Electron dependency.
  const dev = existsSync(join(import.meta.dirname, 'node'));
  const launcher = join(dev ? import.meta.dirname : dirname(process.execPath), 'node');
  const systemNode = paths.map(dir => join(dir, 'node')).find(file => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile() && realpathSync(file) !== realpathSync(launcher);
    } catch { return false; }
  });
  if (dev) paths = [import.meta.dirname, ...paths.filter(dir => dir !== import.meta.dirname)];
  return { env: { ...env, PATH: paths.join(':'), TRIFOLD_SYSTEM_NODE_BIN: systemNode ?? '' }, warning };
}
