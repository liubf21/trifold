import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Load the real main process with no GUI, login shell or server.
const origin = 'http://127.0.0.1:12345';
const opened = [];
const contents = new EventEmitter();
contents.setWindowOpenHandler = handler => { contents.open = handler; };
export const shell = { async openExternal(url) { opened.push(url); } };
export const app = {
  isPackaged: false, setName() {}, setPath() {}, on() {}, getPath: () => '.',
  commandLine: { getSwitchValue: () => '.' },
  requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
};
export const clipboard = {}, dialog = {}, Menu = { buildFromTemplate() {} };
export class Tray { setToolTip() {} setContextMenu() {} }
export class BrowserWindow extends EventEmitter {
  webContents = contents;
  loadURL() {}
  isMinimized() { return false; }
  show() {}
  focus() {}
}
export const resolveEnvironment = async () => ({ env: {} });
export const startBackend = () => ({ ready: Promise.resolve(origin), exited: new Promise(() => {}) });

test('only external web links reach the browser and only the backend can navigate in-app', async t => {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (['electron', './environment.mjs', './backend.mjs'].includes(name)) {
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  await import('./main.mjs');

  function blocked(url, isMainFrame = true, event = 'will-frame-navigate') {
    let prevented = false;
    contents.emit(event, { url, isMainFrame, preventDefault() { prevented = true; } });
    return prevented;
  }
  const local = origin + '/goals';
  const external = 'https://example.org/docs?q=1#help';
  assert.equal(blocked(local), false);
  assert.equal(contents.open({ url: local }).action, 'deny');
  assert.equal(blocked(external, false), true);
  assert.equal(blocked(external, true, 'will-redirect'), true);
  for (const url of ['file:///tmp/test', 'mailto:a@example.org', 'javascript:void(0)', 'data:,x',
    'custom://example.org', 'blob:' + local, 'invalid']) {
    assert.equal(blocked(url), true);
    assert.equal(contents.open({ url }).action, 'deny');
  }
  assert.deepEqual(opened, []);
  const otherPort = 'http://127.0.0.1:12346/';
  assert.equal(blocked(otherPort), true);
  assert.equal(contents.open({ url: external }).action, 'deny');
  assert.deepEqual(opened, [otherPort, external]);
});
