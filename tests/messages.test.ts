import assert from 'node:assert/strict';
import test from 'node:test';
import { english } from '../web/src/lib/messages.ts';

const dict = english as Record<string, string>;

test('run-ready-with-stale labels and tooltip describe full dispatch scope', () => {
  assert.equal(dict['运行就绪点（含过期点 {0}）'], 'Run ready (incl. {0} stale)');
  assert.equal(dict['运行就绪点（含过期点）'], 'Run ready (incl. stale)');

  const tooltipKey = '运行所有就绪的待执行点（含曾人工停止的点）和就绪的过期点，最多同时运行 3 个，可能消耗额度';
  const tooltipEn = dict[tooltipKey];
  assert.ok(tooltipEn, 'missing English translation for run-ready-with-stale tooltip');
  assert.match(tooltipEn, /pending/i);
  assert.match(tooltipEn, /stopped manually/i);
  assert.match(tooltipEn, /stale/i);
  assert.match(tooltipEn, /3/);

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
    dict['当前运行正在收尾，提交后将在其退出后继续执行。'],
    'Current run is finishing; submitting will continue once it exits.',
  );
});

test('fresh session reason labels exist in English dictionary', () => {
  for (const key of [
    '洁净新会话原因',
    '显式新建',
    '无上游起点',
    '上游无可继承会话',
    '跨执行器',
    '上游已压缩降级',
    '压缩状态未确认',
    '会话冲突',
    '执行器不支持分叉',
    '无本节点会话',
    '原因未记录',
  ]) {
    assert.ok(dict[key], `missing English translation for ${key}`);
  }
});
