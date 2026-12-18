import { app, BrowserWindow, clipboard, dialog, Menu, shell, Tray } from 'electron';
import { join } from 'node:path';
import { startBackend } from './backend.mjs';
import { resolveEnvironment } from './environment.mjs';

app.setName('Trifold');
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (!app.isPackaged && !profile) throw new Error('Use desktop:dev with a temporary profile.');
if (profile) app.setPath('userData', profile);
const dataDir = join(app.getPath('userData'), 'backend');
const checking = !app.isPackaged && process.argv.includes('--check');
let tray, window, backend, origin, warning;
let stopping = false;

function show() {
  // Startup always shows and focuses the window as soon as the UI has loaded.
  if (stopping || !window || !origin) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function updateTray() {
  const menu = Menu.buildFromTemplate(stopping ? [
    { label: 'Stopping live runs…', enabled: false },
  ] : [
    ...(warning ? [{ label: warning, enabled: false }] : []),
    { id: 'show', label: 'Show Trifold', enabled: !!origin, click: show },
    { label: 'Copy Server URL', enabled: !!origin, click: () => clipboard.writeText(origin) },
    { type: 'separator' },
    { id: 'quit', label: 'Quit Trifold', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  return menu;
}

async function checkStall() {
  const { response } = await dialog.showMessageBox({
    type: 'warning', message: 'Trifold is still stopping live runs.',
    detail: 'If you force quit, agents may keep running and incur charges.',
    buttons: ['Keep Waiting', 'Force Quit'], defaultId: 0, cancelId: 0,
  });
  if (response === 1) backend.child.kill('SIGKILL');
  else stallTimer = setTimeout(checkStall, 12000);
}

let stallTimer;
async function quit(error) {
  if (stopping) return;
  stopping = true;
  if (tray) updateTray();
  window?.destroy();
  if (backend) {
    if (backend.child.exitCode === null && !backend.child.signalCode && backend.child.pid) {
      backend.stop();
      stallTimer = setTimeout(checkStall, 12000);
    }
    const { code, signal, error: spawnError } = await backend.exited;
    clearTimeout(stallTimer);
    if (code !== 0) {
      error ??= spawnError ?? new Error(`Backend stopped unexpectedly (${signal ?? code}). Agents may still be running.`);
    }
  }
  if (error) {
    const detail = `${error.message}\nBackend log: ${join(dataDir, 'backend.log')}`;
    if (checking) console.error(detail);
    else dialog.showErrorBox('Trifold', detail);
  }
  tray?.destroy();
  app.exit(error ? 1 : 0);
}

async function start() {
  if (stopping) return;
  const assets = app.isPackaged ? import.meta.dirname : join(import.meta.dirname, 'dist');
  tray = new Tray(join(assets, 'trayTemplate.png'));
  tray.setToolTip('Trifold');
  updateTray();
  const environment = await resolveEnvironment();
  warning = environment.warning;
  if (stopping) return;
  const entry = app.isPackaged
    ? join(process.resourcesPath, 'trifold/server/src/index.js')
    : join(import.meta.dirname, '../server/src/index.ts');
  backend = startBackend(entry, dataDir, environment.env);
  backend.exited.then(({ error }) => quit(error ?? new Error('The desktop backend exited unexpectedly. Agents may still be running.')));
  const url = await backend.ready;
  if (stopping) return;

  window = new BrowserWindow({
    width: 1280, height: 840, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.on('close', event => {
    event.preventDefault();
    window.hide();
  });
  const contents = window.webContents;
  function openExternal(target) {
    if (!target || target.origin === url) return;
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return;
    shell.openExternal(target.href).catch(() => console.warn('Could not open link in the default browser.'));
  }
  contents.setWindowOpenHandler(details => {
    openExternal(URL.parse(details.url));
    return { action: 'deny' };
  });
  contents.on('will-frame-navigate', event => {
    const target = URL.parse(event.url);
    if (target?.protocol === 'http:' && target.origin === url) return;
    event.preventDefault();
    if (event.isMainFrame) openExternal(target);
  });
  contents.on('will-redirect', event => event.preventDefault());
  await window.loadURL(url);
  if (stopping) return;
  origin = url;
  const menu = updateTray();
  show();
  if (checking) {
    const { check } = await import('./check.mjs');
    await check(window, menu, backend.child.pid);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', show);
  app.on('activate', show);
  app.on('before-quit', event => {
    event.preventDefault();
    void quit();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => app.quit());
  app.whenReady().then(start).catch(quit);
}
