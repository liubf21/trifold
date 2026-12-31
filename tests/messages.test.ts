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
    '不支持中间锚点分叉',
    '上游位于共享会话历史回合，当前执行器不支持从历史锚点分叉，已安全降级为洁净新会话。',
    '原因未记录',
  ]) {
    assert.ok(dict[key], `missing English translation for ${key}`);
  }
});

test('chained import and anchor fork labels exist in English dictionary', () => {
  for (const key of [
    '已导入「{0}」（共 {1} 个探索点）',
    '导入 {0} 个探索点 · 新增 {1} 个待办',
    '导入粒度',
    '按轮次拆点',
    '单节点快照',
    '1 Query = 1 探索点，还原完整对话链',
    '整段会话收拢为 1 个探索点，适合超长碎聊',
    '共 {0} 轮对话，按轮次导入将拆为 {0} 个探索点',
    '{0} 轮',
    '确认创建 {0} 个 Goal（{1} 条会话 + {2} 个待办）',
    '确认追加（{0} 条会话 + {1} 个待办）',
    '确认创建 {0} 个 Goal（{1} 条会话）',
    '确认追加（{0} 条会话）',
    '即将运行上下文',
    '若再次运行',
    '本次运行实际输入',
    '从上游历史锚点切出',
    '本节点上次已写入该会话，按自动模式重跑将从上游历史锚点切出干净分支。',
    '原会话后续回合可能已改动工作区文件，运行时将自动注入工作区核对提示（[BRANCH NOTICE]）。',
  ]) {
    assert.ok(dict[key], `missing English translation for ${key}`);
  }
  assert.equal('锚点热分叉' in dict, false);
});

test('move task labels exist in English dictionary', () => {
  for (const key of [
    '移动任务',
    '移动任务「{0}」',
    '移动任务到其他目标',
    '包含 {0} 个探索点。',
    '包含 {0} 个探索点，将保留 {1} 条任务内依赖连线。',
    '暂无其他可移入的活跃目标，请先新建目标。',
    '该任务中仍有运行中的探索点，请先停止后再移动。',
    '跨目标移动将断开本目标内的 {0} 条跨任务依赖连线。',
    '跨目标移动将断开本目标内的 {0} 条跨任务依赖连线，并使下游节点需要重跑。',
    '移动后将保留完整运行历史，后续运行会在新目标下开启新会话。',
    '已将任务「{0}」移入「{1}」',
    '已将任务「{0}」移入「{1}」，本目标 {2} 个下游探索点需要重跑',
  ]) {
    assert.ok(dict[key], `missing English translation for ${key}`);
  }
});

test('floating create point dock labels exist in English dictionary', () => {
  for (const key of [
    '图片 ({0})',
    '最小化窗口',
    '最小化',
    '展开窗口',
    '展开',
    '拖动移动窗口，双击回到居中',
    '未保存',
    '放弃未保存的草稿？',
    '放弃草稿',
    '替换当前未保存草稿？',
    '替换草稿',
    '当前窗口有未保存内容，切换到续接「{0}」会清空现有草稿。',
    '当前窗口有未保存内容，打开新的创建表单会清空现有草稿。',
  ]) {
    assert.ok(dict[key], `missing English translation for ${key}`);
  }
});

test('graph tree fold labels exist in English dictionary', () => {
  for (const key of [
    '折叠树',
    '展开全部',
    '折叠所有任务内的树，仅保留每棵树的起点',
    '展开所有折叠的树与任务泳道',
    '折叠后续 {0} 个探索点',
    '折叠后续探索点',
    '展开后续探索点',
    '展开后续 {0} 个探索点',
    '{0} 已完成',
    '{0} 运行中',
    '{0} 待拍板',
    '{0} 失败',
    '{0} 已过期',
    '{0} 待执行',
    '{0} 棵树',
    '展开任务泳道「{0}」',
    '折叠任务泳道「{0}」',
    '图谱默认折叠',
    '全部展开',
    '折叠每棵树',
    '打开目标图谱时的默认展开方式，可随时在画布中单独展开或折叠。',
  ]) {
    assert.ok(dict[key], `missing English translation for ${key}`);
  }
});

test('post-commit final reply label exists in English dictionary', () => {
  assert.equal(dict['最后一次回复'], 'Final reply');
  assert.ok(dict['回复仍在生成中，完成后将显示完整内容。']);
});

test('searchable link picker labels exist in English dictionary', () => {
  for (const key of [
    '选择上游探索点',
    '选择下游探索点',
    '搜索上游探索点',
    '搜索下游探索点',
    '搜索上游探索点…',
    '搜索下游探索点…',
    '清空搜索',
    '没有匹配的探索点',
    '已选：{0}',
    '匹配 {0} / {1}',
    '共 {0} 个可选',
  ]) {
    assert.ok(dict[key], `missing English translation for ${key}`);
  }
});

test('run timeout hint label exists in English dictionary', () => {
  assert.ok(dict['已达到自动推进的单次运行超时上限（默认 2 小时，可通过 TRIFOLD_RUN_TIMEOUT_MS 调整）。']);
});

test('MCP settings use the agreed English labels', () => {
  const labels = {
    'MCP 与连接器': 'MCP & connectors',
    '全部启用': 'All', '自定义': 'Custom', '全部停用': 'None',
    '连接器': 'Connector', 'MCP 服务器': 'MCP server', '插件': 'Plugin', '未连接': 'Not connected',
    '仅对新会话生效。': 'Applies to new sessions only.',
  };
  assert.deepEqual(Object.fromEntries(Object.keys(labels).map(key => [key, dict[key]])), labels);
});

test('MCP refresh says in English that it connects to the services', () => {
  assert.equal(dict['重新检测会连接清单中的每个服务。'], 'Rechecking connects to every service in the list.');
});

test('MCP choices distinguish disabled from disconnected and explain empty selections', () => {
  assert.equal(dict['已停用'], 'Disabled');
  assert.equal(dict['全选'], 'Select all');
  assert.match(dict['取消全选'], /^(deselect|clear|unselect) all$/i);
  assert.match(dict['至少选一项，否则不保存'], /at least one.*sav/i);
  assert.match(dict['未配置服务'], /no services configured/i);
});

test('MCP translations keep the selected count, total and inherited choice', () => {
  assert.match(dict['已选 {0}/{1} 项'], /\{0\}\/\{1\}/);
  assert.match(dict['MCP 沿用原会话：{0}'], /MCP.*session.*\{0\}/i);
});

test('overview follow/pin and recent window labels exist in English dictionary', () => {
  for (const key of [
    '最近完成',
    '近期窗口',
    '近期完成窗口',
    '总览近期窗口',
    '未标记持续关注的已完成探索点在总览中的保留时长',
    '1 小时',
    '2 小时',
    '6 小时',
    '24 小时',
    '3 天',
    '7 天',
    '持续关注',
    '取消关注',
    '已持续关注',
    '持续关注「{0}」',
    '取消持续关注「{0}」',
    '持续关注：固定在总览中，超过 {0} 也不会自动隐藏',
    '取消持续关注：恢复由总览按最近 {0} 窗口自动管理',
    '已持续关注：固定显示在总览中',
    '已加入持续关注',
    '已取消持续关注',
    '更新关注状态失败：{0}',
    '没有运行中、待拍板、失败、持续关注或最近 {0} 完成的探索点。',
    '所有目标中运行中、待拍板、失败、持续关注及最近 {0} 完成的探索点',
  ]) {
    assert.ok(dict[key], `missing English translation for ${key}`);
  }
});
