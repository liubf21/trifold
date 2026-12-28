import { COMMIT_GRAPH_OP_TITLE } from '../../../shared/types.ts';
import type { InboxRunSummary, PointConclusion, RunSummary, SessionEventKind } from '../../../shared/types.ts';
import { language, tr, type Message } from './i18n.ts';

export const EVENT_KIND_LABEL: Record<SessionEventKind, Message> = {
  system: '系统',
  user: '指令',
  thinking: '思考',
  message: '回复',
  tool_call: '调用工具',
  tool_result: '工具结果',
  cross_read: '跨读',
  graph_op: '图谱操作',
  error: '错误',
  usage: '用量',
};

export const SOURCE_LABEL: Record<PointConclusion['source'], Message> = {
  agent_commit: 'AI 提交',
  stream_extract: 'AI 回复',
  human_edit: '人工编辑',
  native_import: '导入',
};

export function terminalResumeCommand(run?: RunSummary): string | null {
  const id = run?.nativeSessionId;
  // Imported IDs are untrusted. Only copy a single plain, non-option argument.
  if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) return null;
  switch (run.harness) {
    case 'codex': return `codex resume ${id}`;
    case 'claude': return `claude --resume ${id}`;
    case 'agy': return `agy --conversation ${id}`;
    case 'cursor': return `cursor-agent --resume ${id}`;
    case 'dsh': return null; // --session-id is headless; an interactive profile is optional.
  }
}

export function failureMessage(latestRun?: RunSummary | InboxRunSummary | null): string {
  if (latestRun?.status === 'interrupted') return tr('上次执行被意外中断，请先查看轨迹确认进度。');
  const error = latestRun?.status === 'failed' && latestRun.error?.trim();
  return error || tr('运行异常终止，请打开 Session 轨迹检查原始日志。');
}

// The API returns prose, including in old runs. Match known system messages
// only; leave unknown diagnostics and embedded titles intact.
const explanations = new Map([
  ['AI 整理失败，请重试或改用按目录整理（0 Token）。', 'AI grouping failed. Try again or group by folder without AI.'],
  ['Agent 派生新节点 (spawn-point)', 'Agent spawned a point (spawn-point)'],
  ['Agent 添加依赖边 (link)', 'Agent added a dependency (link)'],
  ['Agent 新建任务泳道 (create-task)', 'Agent created a task (create-task)'],
  ['Agent 归档任务泳道 (archive-task)', 'Agent archived a task (archive-task)'],
  ['Agent 恢复任务泳道 (restore-task)', 'Agent restored a task (restore-task)'],
  [COMMIT_GRAPH_OP_TITLE, 'Agent submitted a result (commit)'],
  ['发起人类拍板请求 (ask-human)', 'Decision requested (ask-human)'],
  ['节点指令已更新', 'Brief changed'],
  ['节点指令已更新，建议重跑本节点', 'Brief changed. Rerun this point.'],
  ['目标描述已变更', 'Goal description changed'],
  ['目标工作目录已变更', 'Working directory changed'],
  ['目标远端 SSH 配置已变更', 'SSH workspace changed'],
  ['任务描述已变更', 'Task description changed'],
  ['无法验证 DSH 原生会话的压缩状态', 'Could not verify DSH session compaction'],
  ['AGY 原生会话曾调用过子 Agent，不支持分叉继承', 'This AGY session invoked subagents and does not support forks'],
  ['尝试从上游历史锚点分叉（隔离后续回合）', 'Try to fork from an earlier upstream turn, excluding later turns.'],
  ['本节点的历史锚点不是可验证的会话末端，无法原地续跑', 'This point’s anchor is not a verified session tail, so it cannot resume in place'],
  ['尝试通过分叉继承上下文（不改变上游会话）', 'Try to inherit context in a fork without changing the upstream session.'],
  ['尝试在同一线程续接上游会话', 'Try to continue the upstream session in the same thread.'],
  ['尝试续跑本节点原会话（缓存用量以运行遥测为准）', 'Try to resume this session. Check run metrics for cache usage.'],
  ['已注入同步增量', 'Changes included.'],
  ['已注入人工修订增量', 'Manual edits included.'],
  ['新建洁净会话', 'Start a fresh session'],
  ['同任务人工结论，直接内联文本（零跨读开销）', 'Include the decision directly. No session read needed.'],
  ['无独立会话，直接内联文本', 'No separate session. Include the text directly.'],
  ['无当前目标可继承会话', 'No session to inherit in this goal'],
  ['已选洁净新建', 'Fresh session selected'],
  ['未继承该会话', 'Session not inherited'],
  ['上游结论经人工拍板/修订（human_edit）', 'Human decision or edit'],
]);

const patterns: [RegExp, string][] = [
  [/^跳过仅含元数据的会话：(.*)$/, 'Skipped metadata-only session: $1'],
  [/^已忽略重复选择：(.*)$/, 'Ignored duplicate selection: $1'],
  [/^已忽略未知会话：(.*)$/, 'Ignored unknown session: $1'],
  [/^已忽略重复会话：(.*)$/, 'Ignored duplicate session: $1'],
  [/^已补回遗漏会话：(.*)$/, 'Restored omitted sessions: $1'],
  [/^已移除未知或跨目标依赖：(.*)$/, 'Removed unknown or cross-goal dependency: $1'],
  [/^已移除重复依赖：(.*)$/, 'Removed duplicate dependency: $1'],
  [/^已移除循环依赖：(.*)$/, 'Removed cyclic dependency: $1'],
  [/^读取节点 Session: (.*)$/, 'Read session: $1'],
  [/^上游节点「(.+)」指令变更 (\(v\d+\))$/, 'Brief changed: $1 $2'],
  [/^上游节点「(.+)」结论已手动修订 (\(v\d+\))$/, 'Result edited: $1 $2'],
  [/^上游节点「(.+)」提交了新结论 (\(v\d+\))$/, 'New result: $1 $2'],
  [/^上游节点「(.+)」已拍板 (\(v\d+\))$/, 'Decision saved: $1 $2'],
  [/^上游节点「(.+)」已移出当前目标$/, 'Moved out of this goal: $1'],
  [/^新增前置依赖「(.+)」$/, 'New dependency: $1'],
  [/^无法验证 ([A-Z]+) 原生会话的压缩状态$/, 'Could not verify $1 session compaction'],
  [/^「(.+)」的原生上下文已发生有损压缩$/, '“$1” has a compacted session'],
  [/^「(.+)」的会话已被其他节点占用$/, 'Another point uses the session of “$1”'],
  [/^「(.+)」仍在运行，可能继续写入「(.+)」的会话$/, '“$1” is still running and may keep writing to “$2”’s session'],
  [/^「(.+)」已过期，无法确认共享会话的最新上下文$/, '“$1” is stale, so the latest shared session context cannot be confirmed'],
  [/^「(.+)」尚未完成，无法确认共享会话的最新上下文$/, '“$1” is unfinished, so the latest shared session context cannot be confirmed'],
  [/^「(.+)」的多个上游共用同一会话，无法确认续接顺序$/, 'Multiple inputs of “$1” share one session, so the continuation order is unclear'],
  [/^「(.+)」与「(.+)」共享会话，但无法确认两者在同一条续接链上$/, '“$1” and “$2” share a session outside one verified continuation chain'],
  [/^([A-Z]+) 不支持中间锚点分叉$/, '$1 does not support mid-session anchor forks'],
  [/^([A-Z]+) 不支持分叉继承$/, '$1 does not support forks'],
  [/^跨执行器 (\([A-Z]+ → [A-Z]+\))$/, 'Different harnesses $1'],
  [/^导入会话在 Trifold 内已修订至 v(\d+)$/, 'Imported session edited in Trifold (v$1)'],
  [/^原生会话未记录同步版本（当前 v(\d+)）$/, 'Unknown session version (now v$1)'],
  [/^上游已修订至 v(\d+)（原会话停留在 v(\d+)）$/, 'Upstream revised to v$1 (session v$2)'],
];

function label(text: string): string {
  const exact = explanations.get(text);
  if (exact) return exact;
  for (const [pattern, replacement] of patterns) {
    if (pattern.test(text)) return text.replace(pattern, replacement);
  }
  return text;
}

function explain(text: string) {
  return label(text)
    .replace(/^「(.+)」：(.+)，缓存用量以运行遥测为准$/, (_, title, reason) => `“${title}”: ${label(reason)} Check run metrics for cache usage.`)
    .replace(/^(.+)，注入摘要 \+ 按需 read-session$/, (_, reason) => `${label(reason)}. Use the summary and read-session as needed.`)
    .replace(/^(?:(.+)，)?新建洁净会话(（隔离上下文，通过上游摘要 \+ 按需 read-session 组织）)?$/, (_, reason, inputs) =>
      (reason ? label(reason) + '. ' : '') + 'Start a fresh session' + (inputs ? ' with summaries and on-demand reads.' : ''));
}

/** The server's own words, in the terms this interface uses. Reasons saved earlier keep the old ones. */
const WORDING = [
  ['前置依赖', '上游依赖'], ['本节点', '此探索点'], ['节点', '探索点'],
] as const;

/** Titles come in 「」, after a half-width colon, or in an import warning. They stay as they were written. */
function reword(text: string) {
  return text.split(/(「.*?」|: .*$|^已(?:忽略|补回|移除).*$)/).map((part, i) => i % 2 ? part
    : WORDING.reduce((out, [from, to]) => out.replaceAll(from, to), part)).join('');
}

export function diagnostic(text: string): string {
  if (language() !== 'en') return reword(text);
  if (!/\p{Script=Han}/u.test(text)) return text;
  const translated = explain(text);
  if (translated !== text || !text.includes('；')) return translated;
  const parts = text.split('；').map(explain);
  return parts.some(p => /\p{Script=Han}/u.test(p)) ? text : parts.join(' ');
}
