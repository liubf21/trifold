#!/usr/bin/env node
// Stands in for a CLI in scripts/preview-ui.mjs. It speaks the real Codex and AGY stream formats, so the server starts,
// parses, stops and records it like any worker. It calls no model and touches no file.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const codex = args[0] === 'exec';
const prompt = codex ? readFileSync(0, 'utf8') : args.join('\n');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const send = row => console.log(JSON.stringify(row));
const resumed = codex ? args[1] === 'resume' && args.at(-2) : args[args.indexOf('--conversation') + 1];
const session = (codex || args.includes('--conversation')) && resumed || randomUUID();

let answer = '';
function say(text) {
  answer = text;
  if (codex) send({ type: 'item.completed', item: { type: 'agent_message', text } });
}
function finish() {
  const usage = { input_tokens: 1800 + prompt.length, cached_input_tokens: 900, output_tokens: 240 };
  if (codex) send({ type: 'turn.completed', usage });
  else send({ event: 'result', conversation_id: session, result: { status: 'SUCCESS', response: answer, usage } });
}

if (codex) send({ type: 'thread.started', thread_id: session });
else send({ event: 'init', conversation_id: session, init: { model: 'sample-agy' } });

if (prompt.includes('Propose a minimal graph patch only.')) {
  const line = name => prompt.split('\n').find(l => l.startsWith(name + ': '))?.slice(name.length + 2);
  const { tasks, points } = JSON.parse(line('Graph'));
  const previous = line('Previous plan') && JSON.parse(line('Previous plan'));
  const instruction = (line('Instruction') ?? line('Follow-up instruction')).trim();
  await wait(1200);
  const draft = points.find(p => !p.lockedByHuman && p.status === 'pending');
  // A follow-up keeps the previous plan. "不要「X」" drops the changes whose title contains X; anything else adds a step.
  const unwanted = instruction.match(/不要「(.+?)」/)?.[1];
  const dropped = new Set(previous?.ops.filter(op => unwanted && op.title?.includes(unwanted)).map(op => op.tempId ?? op));
  if (previous) say(JSON.stringify({
    summary: `${previous.summary}；${instruction}`,
    ops: [
      ...previous.ops.filter(op => !dropped.has(op.tempId ?? op))
        .map(op => op.dependsOn ? { ...op, dependsOn: op.dependsOn.filter(id => !dropped.has(id)) } : op),
      ...(unwanted || !tasks.length ? [] : [{ op: 'create_point', taskId: tasks[0].id, title: '补充：' + instruction, prompt: instruction }]),
    ],
  }));
  else say(instruction.includes('[失败]') ? 'This is not a plan.' : JSON.stringify({
    summary: `[合成规划] ${instruction}`,
    ops: tasks.length === 0 ? [] : [
      { op: 'create_point', tempId: 'n1', taskId: tasks[0].id, title: '核查：' + instruction, prompt: instruction,
        ...(points[0] && { dependsOn: [points[0].id] }) },
      { op: 'create_point', taskId: tasks[0].id, title: '汇总核查结果', prompt: '用三句话总结核查结果。', dependsOn: ['n1'] },
      ...(draft ? [{ op: 'update_point', pointId: draft.id, prompt: draft.prompt + ' 同时说明依据。' }] : []),
      // "[删除]" in the instruction also removes the last unlocked Point that is not running.
      ...(instruction.includes('[删除]') ? points.filter(p => !p.lockedByHuman && p.status !== 'running' && p !== draft).slice(-1)
        .map(p => ({ op: 'delete_point', pointId: p.id })) : []),
      // "[拆分]" moves the last three idle Points of the first Task into a new one, renames the first Task and archives the last.
      ...(instruction.includes('[拆分]') ? [
        { op: 'create_task', tempId: 'split', title: '拆出的任务' },
        ...points.filter(p => p.taskId === tasks[0].id && p.status !== 'running').slice(-3)
          .map(p => ({ op: 'move_point', pointId: p.id, taskId: 'split' })),
        { op: 'update_task', taskId: tasks[0].id, title: tasks[0].title + '（主线）', description: '只保留主线步骤。' },
        ...(tasks.length > 1 ? [{ op: 'archive_task', taskId: tasks.at(-1).id }] : []),
      ] : []),
    ],
  }));
  finish();
} else {
  await wait(700);
  if (codex) {
    send({ type: 'item.completed', item: { type: 'reasoning', text: '先确认要求，再核对材料。' } });
    const command = { type: 'command_execution', command: 'ls reports', aggregated_output: '', status: 'in_progress' };
    send({ type: 'item.started', item: command });
    await wait(prompt.includes('[慢]') ? 60_000 : 1800);
    send({ type: 'item.completed', item: { ...command, aggregated_output: 'interviews.csv\n', exit_code: 0, status: 'completed' } });
  } else await wait(1500);
  if (prompt.includes('[失败]')) {
    const error = { message: '合成执行器：按要求模拟一次失败。' };
    if (codex) send({ type: 'turn.failed', error });
    else send({ event: 'error', conversation_id: session, error });
    process.exitCode = 1;
  } else if (prompt.includes('[提问]') && !prompt.includes('拍板决定：')) {
    execFileSync(process.execPath, [process.env.TRIFOLD_CLI, 'ask-human', '--question', '两种写法都可行，用哪一种？', '--options', '简短版|详细版']);
    say('已提出问题，等待决定。');
    finish();
  } else {
    say('合成结论：已按要求完成，依据来自 reports/interviews.csv。');
    finish();
  }
}
