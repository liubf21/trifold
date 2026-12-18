import { app } from 'electron';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function check(window, menu, pid) {
  writeFileSync(join(app.getPath('userData'), 'backend.pid'), String(pid));
  assert.ok(window.isVisible());
  for (let i = 0; i < 50; i++) {
    if (await window.webContents.executeJavaScript("!!document.querySelector('#root > *')")) break;
    if (i === 49) assert.fail('Web UI did not render');
    await delay(100);
  }
  console.log('UI loaded', window.webContents.getURL());
  window.close();
  assert.ok(!window.isDestroyed() && !window.isVisible());
  menu.getMenuItemById('show').click();
  assert.ok(window.isVisible());
  console.log('Close hid the window and Show restored it.');

  window.close();
  const args = [import.meta.dirname, '--user-data-dir=' + app.getPath('userData')];
  const second = spawn(process.execPath, args, { stdio: 'inherit', timeout: 5000 });
  const [code] = await once(second, 'exit');
  assert.equal(code, 0);
  for (let i = 0; i < 50 && !window.isFocused(); i++) await delay(100);
  assert.ok(window.isVisible() && window.isFocused());
  process.kill(pid, 0);
  console.log('Second launch focused the original window.');
  menu.getMenuItemById('quit').click();
}
