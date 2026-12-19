import assert from 'node:assert/strict';
import test from 'node:test';
import { english } from '../web/src/lib/messages.ts';

const dict = english as Record<string, string>;

test('run-ready-with-stale labels and tooltip describe full dispatch scope', () => {
  assert.equal(dict['运行就绪点（含过期点 {0}）'], 'Run ready (incl. {0} stale)');
  assert.equal(dict['运行就绪点（含过期点）'], 'Run ready (incl. stale)');

  // The limit is the Goal's, so no tooltip names a fixed number.
  for (const key of ['运行全部 {0} 个就绪的待执行点和过期点，可能消耗额度', '运行所有就绪的待执行点和就绪的过期点，最多同时运行 {0} 个，可能消耗额度']) {
    const tooltipEn = dict[key];
    assert.ok(tooltipEn, 'missing English translation for run-ready-with-stale tooltip');
    assert.match(tooltipEn, /pending/i);
    assert.match(tooltipEn, /stale/i);
  }
  assert.deepEqual(Object.keys(dict).filter(key => /同时运行 3 个/.test(key)), []);

  assert.equal('重跑过期点 ({0})' in dict, false);
  assert.equal('重跑所有就绪的过期点' in dict, false);
  assert.equal('重跑已过期的探索点和受影响的下游' in dict, false);
});

test('decision save-only label avoids promising no downstream auto-advance', () => {
  assert.equal(dict['只保存并结束本步'], 'Save & finish step');
  assert.equal('只保存，不继续运行' in dict, false);

  const noteKey = '自动推进已开启，保存后就绪的下游仍可能自动继续运行。';
  assert.equal(
    dict[noteKey],
    'Auto-advance is on. Ready downstream steps may still run automatically.',
  );
});

test('decision waiting-for-exit labels exist in English dictionary', () => {
  assert.equal(dict['等待退出并继续…'], 'Waiting for exit…');
  assert.equal(
    dict['提问的进程仍在运行，系统会自动停止它。若已提交「确认并继续执行」，可点击「停止」缩短等待。'],
    'The worker that asked is still running. Trifold will stop it automatically. If you’ve submitted Save & run, click Stop to shorten the wait.',
  );
});
