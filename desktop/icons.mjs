import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function renderTray(directory) {
  mkdirSync(directory, { recursive: true });
  for (const [suffix, size] of [['', '18'], ['@2x', '36']]) {
    execFileSync('rsvg-convert', [
      '-w', size, '-h', size, '-o', join(directory, `trayTemplate${suffix}.png`),
      join(import.meta.dirname, '../web/src/trifold.svg'),
    ]);
  }
}
