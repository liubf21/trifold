import { effectiveRemoteExecutionMode, supportsRemoteHarness, type GoalRemoteConfig, type Point, type PointConclusion, type Run, type SessionEventKind } from '../../../shared/types.ts';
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

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatRemoteCd(remoteCwd: string): string {
  if (remoteCwd === '~') return 'cd -- ~';
  if (remoteCwd.startsWith('~/')) return `cd -- ~/${quotePosix(remoteCwd.slice(2))}`;
  return `cd -- ${quotePosix(remoteCwd)}`;
}

export function terminalResumeCommand(
  run?: Run,
  remote?: GoalRemoteConfig | null,
  point?: Pick<Point, 'harness' | 'nativeSessionId' | 'nativeSessionPath' | 'sessionVersion' | 'conclusion'> | null,
): string | null {
  const id = run?.nativeSessionId;
  // Imported IDs are untrusted. Only copy a single plain, non-option argument.
  if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) return null;
  if (remote && effectiveRemoteExecutionMode(remote) === 'remote-harness') {
    // Fail closed unless the Point still holds this exact remote session binding in the current Goal/domain.
    // Domain switches (host/mode/local-remote), cross-goal moves, and harness changes detach point.nativeSessionId.
    if (run.harness !== 'codex') return null;
    if (!point || point.nativeSessionId !== id || point.harness !== run.harness) return null;
    if (run.nativeSessionPath || point.nativeSessionPath || run.model === 'native' ||
        typeof point.sessionVersion !== 'number' || point.sessionVersion < 1) {
      return null;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._@:[\]/-]*$/.test(remote.sshTarget)) return null;
    const cmd = `${formatRemoteCd(remote.remoteCwd)} && codex resume ${id}`;
    return `ssh -t -- ${remote.sshTarget} ${quotePosix(cmd)}`;
  }
  // Harnesses that can run remotely (currently Codex) must prove local provenance on a local/local-ssh Goal
  // (either a verified local transcript path, or an active current binding on this Point) so detached remote-host
  // runs after clearing `remote`, switching modes, or moving Goals never produce misleading local resume commands.
  if (supportsRemoteHarness(run.harness)) {
    const provenLocal = Boolean(run.nativeSessionPath) ||
      Boolean(point && point.nativeSessionId === id && point.harness === run.harness);
    if (!provenLocal) return null;
  }
  switch (run.harness) {
    case 'codex': return `codex resume ${id}`;
    case 'claude': return `claude --resume ${id}`;
    case 'agy': return `agy --conversation ${id}`;
    case 'cursor': return `cursor-agent --resume ${id}`;
    case 'dsh': return null; // --session-id is headless; an interactive profile is optional.
  }
}

export function failureMessage(latestRun?: Run): string {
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
  ['Agent 提交节点结论 (commit)', 'Agent submitted a result (commit)'],
  ['发起人类拍板请求 (ask-human)', 'Decision requested (ask-human)'],
  ['节点指令已更新', 'Brief changed'],
  ['节点指令已更新，建议重跑本节点', 'Brief changed. Rerun this point.'],
  ['目标描述已变更', 'Goal description changed'],
  ['目标工作目录已变更', 'Working directory changed'],
  ['目标远端 SSH 配置已变更', 'SSH workspace changed'],
  ['任务描述已变更', 'Task description changed'],
  ['无法验证 DSH 原生会话的压缩状态', 'Could not verify DSH session compaction'],
  ['分叉继承上下文（隔离不污染上游，尝试在新线程内复用 KV Cache）', 'Try to reuse the KV cache in a fork without changing the original session.'],
  ['同线程续接（首轮尝试直接命中上游 KV Cache）', 'Continue in the same thread to try to reuse its KV cache.'],
  ['续跑本节点原会话：尝试复用 KV Cache（以运行遥测为准）', 'Resume this session. Check run metrics for actual cache reuse.'],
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
  [/^「(.+)」的原生上下文已发生有损压缩$/, '“$1” has a compacted session'],
  [/^「(.+)」的会话已被其他节点占用$/, 'Another point uses the session of “$1”'],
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
    .replace(/^「(.+)」：(.+)，以运行遥测为准$/, (_, title, reason) => `“${title}”: ${label(reason)} Check run metrics for actual usage.`)
    .replace(/^(.+)，注入摘要 \+ 按需 read-session$/, (_, reason) => `${label(reason)}. Use the summary and read-session as needed.`)
    .replace(/^(.+)，远端执行模式直接内联摘要$/, (_, reason) => `${label(reason)}. Remote harness mode inlines the summary directly.`)
    .replace(/^(?:(.+)，)?新建洁净会话(（隔离上下文，通过上游摘要 \+ 按需 read-session 组织）|（隔离上下文，直接内联上游摘要）)?$/, (_, reason, inputs) =>
      (reason ? label(reason) + '. ' : '') + 'Start a fresh session' + (
        inputs === '（隔离上下文，直接内联上游摘要）'
          ? ' with inline upstream summaries.'
          : inputs ? ' with summaries and on-demand reads.' : ''
      ));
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
