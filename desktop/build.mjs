import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import electron from 'electron';
import { renderTray } from './icons.mjs';

assert.equal(process.platform, 'darwin');
assert.equal(process.arch, 'arm64');
const id = 'io.github.liubf21.trifold';
const desktop = import.meta.dirname;
const root = dirname(desktop);
const dist = join(desktop, 'dist');
mkdirSync(dist, { recursive: true });
const temp = mkdtempSync(join(dist, '.build-'));
const image = join(temp, 'volume');
const app = join(image, 'Trifold.app');
const contents = join(app, 'Contents');
const resources = join(contents, 'Resources');
const run = (file, ...args) => execFileSync(file, args, { stdio: 'inherit' });

function configure(bundle, name, identifier, version) {
  const plist = join(bundle, 'Contents/Info.plist');
  const info = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist]));
  const mac = join(bundle, 'Contents/MacOS');
  renameSync(join(mac, info.CFBundleExecutable ?? info.CFBundleName), join(mac, name));
  delete info.ElectronAsarIntegrity;
  Object.assign(info, {
    CFBundleName: name, CFBundleExecutable: name, CFBundleDisplayName: name,
    CFBundleIdentifier: identifier, CFBundleVersion: version, CFBundleShortVersionString: version,
  });
  writeFileSync(plist, JSON.stringify(info));
  run('plutil', '-convert', 'xml1', plist);
}

// Modern ICNS stores PNGs in tagged, length-prefixed chunks.
function chunk(tag, data) {
  const header = Buffer.alloc(8);
  header.write(tag);
  header.writeUInt32BE(8 + data.length, 4);
  return Buffer.concat([header, data]);
}

function icons() {
  const sizes = { icp4: 16, icp5: 32, ic07: 128, ic08: 256, ic09: 512, ic10: 1024, ic11: 32, ic12: 64, ic13: 256, ic14: 512 };
  const pngs = Object.entries(sizes).map(([tag, size]) =>
    chunk(tag, execFileSync('rsvg-convert', ['-w', String(size), join(root, 'web/src/trifold.svg')])));
  writeFileSync(join(resources, 'electron.icns'), chunk('icns', Buffer.concat(pngs)));
  renderTray(join(resources, 'app'));
}

try {
  const [pack] = JSON.parse(execFileSync('npm', [
    'pack', '--json', '--silent', '--offline', '--cache', join(temp, 'cache'), '--pack-destination', temp,
  ], { cwd: root, encoding: 'utf8' }));
  assert.equal(pack.name, 'trifold');
  assert(!pack.files.some(f => f.path.endsWith('.ts')));
  for (const file of ['server/src/index.js', 'dist/web/index.html', 'bin/trifold.mjs', 'shared/types.js']) {
    assert(pack.files.some(f => f.path === file), `Missing ${file} in npm package`);
  }

  const source = join(electron, '../../..');
  assert.equal(execFileSync('lipo', ['-archs', electron], { encoding: 'utf8' }).trim(), 'arm64');
  mkdirSync(image);
  run('ditto', '--noextattr', '--noqtn', source, app);
  configure(app, 'Trifold', id, pack.version);
  const frameworks = join(contents, 'Frameworks');
  for (const entry of readdirSync(frameworks).filter(file => file.startsWith('Electron Helper') && file.endsWith('.app'))) {
    const name = entry.slice(0, -4).replace('Electron', 'Trifold');
    const suffix = name.match(/\((\w+)\)/)?.[1];
    configure(join(frameworks, entry), name, id + '.helper' + (suffix ? '.' + suffix : ''), pack.version);
    renameSync(join(frameworks, entry), join(frameworks, name + '.app'));
  }

  rmSync(join(resources, 'default_app.asar'));
  for (const file of ['LICENSE', 'LICENSES.chromium.html']) {
    copyFileSync(join(dirname(source), file), join(resources, file));
  }
  const shell = join(resources, 'app');
  mkdirSync(shell);
  for (const file of ['main.mjs', 'backend.mjs', 'child.mjs', 'environment.mjs']) {
    copyFileSync(join(desktop, file), join(shell, file));
  }
  writeFileSync(join(shell, 'package.json'), JSON.stringify({ name: 'Trifold', version: pack.version, main: 'main.mjs', type: 'module' }));
  // Scripts signed as nested code rely on xattrs lost during imaging. Seal
  // the launcher as a resource and keep its executable entry beside Trifold.
  const node = join(resources, 'node');
  copyFileSync(join(desktop, 'node'), node);
  chmodSync(node, 0o755);
  symlinkSync('../Resources/node', join(contents, 'MacOS/node'));
  const payload = join(resources, 'trifold');
  mkdirSync(payload);
  run('tar', '-xzf', join(temp, pack.filename), '--strip-components=1', '-C', payload);
  icons();
  run('codesign', '--force', '--deep', '--sign', '-', app);
  run('codesign', '--verify', '--deep', '--strict', app);

  // makehybrid -hfs writes FinderInfo (-1, -1) even on clean signed files.
  // Copy the staged tree into a fresh filesystem without synthesizing it.
  symlinkSync('/Applications', join(image, 'Applications'));
  const dmg = 'Trifold-arm64.dmg';
  run('hdiutil', 'create', '-srcfolder', image, '-fs', 'APFS', '-volname', 'Trifold',
    '-format', 'UDZO', join(temp, dmg));
  run('hdiutil', 'verify', join(temp, dmg));
  const output = join(dist, 'Trifold.app');
  rmSync(output, { recursive: true, force: true });
  renameSync(app, output);
  renameSync(join(temp, dmg), join(dist, dmg));
  run('du', '-sh', output);
  console.log(join(dist, dmg), statSync(join(dist, dmg)).size, 'bytes');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
