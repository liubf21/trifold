// Manual UI preview with synthetic data. No model is ever called and ~/.trifold is never opened.
// npm run build:web && node scripts/preview-ui.mjs [port]
import { copyFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESSES } from '../shared/types.ts';

const home = mkdtempSync(join(tmpdir(), 'trifold-preview-'));
// Runs and plans start this instead of a real CLI. It speaks their stream format, so everything after the launch is
// the real server. Put [失败], [提问] or [慢] in a brief to see a failure, a question or a run worth stopping.
const stub = join(home, 'preview-worker.mjs');
copyFileSync(join(import.meta.dirname, 'preview-worker.mjs'), stub);
chmodSync(stub, 0o755);
for (const kind of HARNESSES) process.env[`TRIFOLD_${kind.toUpperCase()}_BIN`] = stub;
// Never open a real connection, and never let a remote command reach the worker above.
const noSsh = join(home, 'no-ssh');
writeFileSync(noSsh, '#!/bin/sh\necho "The preview does not connect anywhere." >&2\nexit 255\n', { mode: 0o755 });
process.env.TRIFOLD_SSH_BIN = noSsh;
// Started from inside a Trifold worker, the preview must not talk to the server of that worker.
for (const name of ['API_URL', 'CLI', 'GOAL_ID', 'POINT_ID', 'RUN_ID', 'SSH_TARGET', 'REMOTE_CWD', 'DATA_DIR', 'HOST']) delete process.env['TRIFOLD_' + name];
// Importers must not list the operator's own sessions. Windows reads USERPROFILE and APPDATA.
process.env.HOME = process.env.USERPROFILE = home;
process.env.APPDATA = join(home, 'AppData/Roaming');
process.env.CODEX_HOME = join(home, '.codex');
for (const name of ['DSH_HOME', 'CURSOR_DATA_DIR', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) delete process.env[name];
process.on('exit', () => rmSync(home, { recursive: true, force: true }));

// The server falls back to an installed CLI when it cannot execute the stub, for example on a noexec mount or on Windows.
const { resolveHarnessBin } = await import('../server/src/harnesses/detect.ts');
function assertStub() {
  const real = HARNESSES.filter(kind => resolveHarnessBin(kind) !== stub);
  if (real.length) throw new Error(`Preview stopped: ${real.join(', ')} would not use the preview worker.`);
}
assertStub();

const workspace = name => {
  const dir = join(home, 'workspace', name);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const { bind, startServer } = await import('../server/src/index.ts');
const app = startServer({ host: '127.0.0.1', port: Number(process.argv[2] ?? 4330), dataDir: join(home, 'data'), seed: false });
const { store, eventBus, runner } = app;
// Checked again for every run: a temp cleaner may delete the stub while the preview is open.
// Single runs, batches and automatic resumes all end up in launchPointRun.
const launch = runner.launchPointRun.bind(runner);
runner.launchPointRun = (...args) => { assertStub(); return launch(...args); };
// Plans and session organizing go this way instead.
const plan = runner.planJson.bind(runner);
runner.planJson = async (...args) => { assertStub(); return plan(...args); };
runner.detectHarnesses = async () => HARNESSES.map(kind => ({
  kind, available: ['codex', 'agy'].includes(kind),
  detail: ['codex', 'agy'].includes(kind) ? undefined : '预览只模拟 Codex 和 AGY',
  defaultModel: kind === 'codex' ? 'sample-a' : '', defaultEffort: 'high', efforts: ['low', 'medium', 'high'],
  // Codex reports the model it is set to, AGY does not: the page must show one and not guess the other.
  ...(kind === 'codex' && { currentModel: 'sample-a', currentEffort: 'medium' }),
  models: ['sample-a', 'sample-b', 'sample-plain'],
  modelEfforts: { 'sample-a': ['low', 'medium', 'high', 'xhigh', 'max'], 'sample-b': ['low', 'medium', 'high'], 'sample-plain': [] },
  binaryPath: stub,
  // A real CLI reports a version number here.
  version: ['codex', 'agy'].includes(kind) ? '合成执行器' : null,
}));

const at = minute => new Date(Date.UTC(2026, 0, 5, 14, minute)).toISOString();
const conclusion = summary => ({ summary, highlights: [], artifacts: [], source: 'agent_commit', updatedAt: at(0) });
const goal = store.createGoal({ title: '[合成数据] 移动端结算改版', cwd: workspace('mobile-checkout'), description: '优化移动端地址填写。此目标只用于预览界面。' });
store.updateGoal(goal.id, { pinned: true });
const lane = title => store.createTask({ goalId: goal.id, title });
const research = lane('用户体验研究');
const delivery = lane('交付范围确认');
const point = (task, title, prompt, parents = [], extra = {}) => store.createPoint({
  goalId: goal.id, taskId: task.id, title, prompt, dependsOn: parents.map(p => p.id), ...extra,
}).point;

const a = point(research, '整理访谈记录', '归纳 12 份用户访谈，按频次找出影响结算的主要问题。', [], { harness: 'codex', model: 'sample-a', lockedByHuman: true });
// Cards in one column are ordered by creation time.
const tick = () => new Promise(resolve => setTimeout(resolve, 2));
await tick();
const b = point(research, '分析退出原因', '从访谈中找出放弃下单的原因，按频率排序。', [a], { harness: 'codex', model: 'sample-b', lockedByHuman: true });
await tick();
const c = point(research, '对比竞品流程', '对比四种结算路径。', [a], { harness: 'claude' });
const d = point(research, '汇总研究发现', '整合两份分析结果。', [b, c], { harness: 'codex' });
const e = point(delivery, '核对交付周期', '读取交付计划并核对可用时间。', [], { harness: 'agy' });
await tick();
const f = point(delivery, '确认首发范围', '决定首发优先改哪一步。', [], { harness: 'codex', lockedByHuman: true });
point(delivery, '拆分开发任务', '按首发范围拆分任务。', [f], { harness: 'codex' });

let runs = 0;
function run(p, { harness = p.harness, session, mode = 'fresh', usage, status = 'done', error = null, events }) {
  const record = store.createRun({
    pointId: p.id, goalId: goal.id, harness, model: p.model ?? 'default', mode, compiledPrompt: p.prompt,
    nativeSessionId: session ?? null, pointVersion: p.version, upstreamVersions: {},
    sessionStrategy: mode === 'resume' ? 'resume_self' : 'fresh',
    eventsPath: join(store.dataDir, `preview-${++runs}.jsonl`),
  });
  events.forEach(([kind, title, text, toolName], i) => eventBus.appendSessionEvent(record.eventsPath, {
    timestamp: at(30 + i), kind, title, text, toolName, status: kind === 'error' ? 'error' : 'ok', raw: { source: 'synthetic', seq: i + 1 },
  }));
  store.updateRun(record.id, { status, error, usage, endedAt: new Date().toISOString() });
  store.updatePointRuntime(p.id, { lastRunId: record.id, nativeSessionId: session ?? null });
}
run(a, { harness: 'agy', session: 'demo-checkout-2026-12-16-interview-notes-8dce-4ac0-81f9-example',
  usage: { inputTokens: 2100, outputTokens: 420, cachedInputTokens: 2700, durationMs: 28000 },
  events: [['user', '用户要求', '划分访谈反馈的主题。'], ['message', '执行器回复', '主题包括地址、运费和支付。']] });
run(a, { session: 'demo-checkout-03', usage: { inputTokens: 1900, outputTokens: 310, cachedInputTokens: 470, ttftMs: 1200, durationMs: 19000 },
  events: [['user', '用户要求', '整理匿名访谈的样本规模。'], ['tool_call', '核对样本', '按受访者编号去重。', 'count_rows'], ['message', '执行器回复', '样本共 12 人。']] });
run(a, { session: 'demo-checkout-03', mode: 'resume',
  usage: { inputTokens: 3200, outputTokens: 620, cachedInputTokens: 1600, ttftMs: 840, durationMs: 42000, costUsd: 0.028 },
  events: [
    ['user', '用户要求', '按出现次数整理访谈反馈，检查重复填写地址的原因。'],
    ['tool_call', '读取访谈摘要', '读取 reports/interviews.csv 的主题与标签。', 'read_table'],
    ['tool_result', '读取结果', '12 条记录，3 个主题。', 'read_table'],
    ['message', '执行器回复', '7 人提到重复填写地址。优先复用已保存的收货地址。'],
    ...Array.from({ length: 24 }, (_, i) => ['message', `核对第 ${i + 1} 条`, `第 ${i + 1} 条记录已归类。`]),
  ] });
run(e, { status: 'failed', error: '示例目录没有找到 schedule.csv', usage: { durationMs: 8000 },
  events: [['tool_call', '读取交付计划', '读取 schedule.csv。', 'read_table'], ['error', '读取失败', '示例目录没有找到 schedule.csv。']] });
store.updatePoint(a.id, { status: 'done', conclusion: conclusion('7 人提到地址重复填写，3 人提到运费提示过晚，2 人提到支付方式不足。优先简化地址填写。') });
store.updatePoint(b.id, { status: 'stale', staleReason: '上游节点「整理访谈记录」版本已变更 (v1 → v2)', conclusion: conclusion('重复填写地址是最常见的退出原因。') });
store.updatePoint(c.id, { status: 'stale', staleReason: '上游节点「整理访谈记录」版本已变更 (v1 → v2)', conclusion: conclusion('已对比四种结算流程。') });
store.updatePointRuntime(e.id, { status: 'failed' });
store.updatePoint(f.id, { status: 'needs_human', pendingQuestion: { question: '本期只有两周，优先改哪一步？', options: ['简化地址填写', '优化支付选择'], askedAt: at(0) } });

const big = store.createGoal({ title: '[合成数据] 大图 · 4 任务 20 点', cwd: workspace('large'), description: '跨任务依赖的压力样例。' });
const rows = ['用户研究', '流程设计', '异常处理', '效果评估'].map((title, r) => {
  const task = store.createTask({ goalId: big.id, title });
  const row = [];
  for (let i = 0; i < 5; i++) row.push(store.createPoint({
    goalId: big.id, taskId: task.id, title: `${title} ${i + 1}`, prompt: '压力样例。', harness: 'codex', dependsOn: i ? [row[i - 1].id] : [],
  }).point);
  return row;
});
for (const [r, i, r2, i2] of [[0, 1, 1, 2], [1, 1, 0, 2], [2, 0, 1, 1], [1, 3, 2, 4], [2, 2, 3, 3], [3, 1, 2, 2],
  [0, 0, 2, 3], [1, 0, 1, 3], [3, 0, 0, 4]]) {
  store.createEdge({ goalId: big.id, fromPointId: rows[r][i].id, toPointId: rows[r2][i2].id });
}

// Something to import. The text is made up, and the folders exist only in this preview.
const sessions = join(home, '.codex/sessions/2026/01/05');
mkdirSync(sessions, { recursive: true });
for (const [id, project, message] of [
  ['preview-address', 'mobile-checkout', '[合成会话] 统计重复填写地址的反馈'],
  ['preview-shipping', 'mobile-checkout', '[合成会话] 对比运费提示出现的时机'],
  ['preview-copy', 'help-center', '[合成会话] 改写退货说明，要求新用户第一次读就能看懂每一步该做什么'],
]) {
  writeFileSync(join(sessions, `rollout-2026-01-05T00-00-00-${id}.jsonl`), [
    { type: 'session_meta', payload: { id, cwd: workspace(project) } },
    { type: 'event_msg', payload: { type: 'user_message', message } },
    { type: 'event_msg', payload: { type: 'agent_message', message: '合成回复。' } },
  ].map(row => JSON.stringify(row)).join('\n'));
}

console.log(`[preview] SYNTHETIC DATA at ${await bind(app)}`);
