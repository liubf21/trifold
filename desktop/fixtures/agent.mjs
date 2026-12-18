#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { HOME, TRIFOLD_CLI, TRIFOLD_GOAL_ID, TRIFOLD_POINT_ID } = process.env;
if (process.argv[2] !== 'exec' || !TRIFOLD_POINT_ID) {
  console.log('1.0.0');
} else {
  delete process.env.ELECTRON_RUN_AS_NODE;
  const cli = command => execFileSync('node', [TRIFOLD_CLI, command], { encoding: 'utf8', timeout: 5000 });
  const version = cli('--version').trim();
  const graph = JSON.parse(cli('graph'));
  assert(graph.points.some(p => p.id === TRIFOLD_POINT_ID && p.goalId === TRIFOLD_GOAL_ID));
  const marker = join(HOME, 'worker.json');
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));
  setTimeout(() => process.exit(1), 60000);
  const loginPath = process.env.PATH.split(':').includes(join(HOME, 'login tools'));
  writeFileSync(marker + '.tmp', JSON.stringify({ pid: process.pid, version, cli: TRIFOLD_CLI, loginPath }));
  renameSync(marker + '.tmp', marker);
}
