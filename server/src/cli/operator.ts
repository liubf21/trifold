import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import type { Goal, GoalGraphSnapshot, Point, Run } from '../../../shared/types.ts';
import { assessGoal, isCursor } from '../core/attention.ts';
import type { GoalAttention } from '../core/attention.ts';
import { questionId } from '../core/graph.ts';
import { apiBase, CliError, connect, EXIT, id, request } from './client.ts';

const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;

const MAX_ITEMS = 30;
// The cursor covers every question, failure and outcome, so those lists are never shortened.
function formatGoal(view: GoalAttention) {
  const { goal, progress, reason, phase, cursor } = view;
  const list = <T extends { id: string; title: string | null }>(
    title: string, items: T[], describe?: (item: T) => string, max = Infinity,
  ) => items.length ? [`${title}:`,
    ...items.slice(0, max).map(item => `  ${item.id} ${item.title ?? ''}${describe?.(item) ?? ''}`),
    ...(items.length > max ? [`  ${items.length - max} more: use --json`] : [])] : [];
  const detail = (text: string | null) => text ? '\n    ' + text.replaceAll('\n', '\n    ') : '';
  return [
    `${goal.title} (${goal.id}): ${reason ?? phase}, ${progress.done}/${progress.total} done, ` +
      `auto-advance ${goal.autoAdvance ? 'on' : 'off'}`,
    `Workspace: ${goal.cwd}`,
    ...list('Settled since the cursor', view.resolved, p => ` [${p.status}]` + detail(p.outcome)),
    ...list('Needs a decision', view.needsHuman, p => detail(p.question) +
      p.options.map(o => '\n    - ' + o).join('') + `\n    Question ID: ${p.questionId}` + '\n    After the answer: ' +
      (p.rerunsAfterAnswer ? 'this Point runs again and uses quota' : 'the decision is recorded') +
      (goal.autoAdvance ? '; auto-advance may start more Points' : '')),
    ...list('Failed', view.failed, p => detail(p.error)),
    ...list('Running', view.running, p => ` [${p.harness}]` + (p.startedAt ? ` since ${p.startedAt}` : ''), MAX_ITEMS),
    ...list('Resuming automatically', view.resuming, undefined, MAX_ITEMS),
    ...list('Stale', view.stale, p => detail(p.reason), MAX_ITEMS),
    ...list('Ready to run', view.ready, undefined, MAX_ITEMS),
    `Cursor: ${cursor}`,
  ].join('\n');
}

async function status(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { goal: string, json: boolean } });
  const assess = async (goalId: string) => assessGoal(await request<GoalGraphSnapshot>(`goals/${id(goalId)}/graph`));
  if (values.goal !== undefined) {
    const view = await assess(values.goal);
    return console.log(values.json ? JSON.stringify(view, null, 2) : formatGoal(view));
  }
  const { goals } = await request<{ goals: Goal[] }>('goals');
  const open = goals.filter(goal => !goal.archived);
  const views = await Promise.all(open.slice(0, MAX_ITEMS).map(goal => assess(goal.id)));
  const rows = views.map(({ goal, phase, progress, needsHuman, failed, running }) => ({
    ...goal, phase, progress, needsHuman: needsHuman.length, failed: failed.length, running: running.length,
  }));
  const omitted = open.length - rows.length;
  if (values.json) return console.log(JSON.stringify({ apiUrl: apiBase(), goals: rows, omitted }, null, 2));
  console.log([
    `Trifold at ${apiBase()}: ${open.length} open Goals`,
    ...rows.map(g => `  ${g.id} ${g.title}: ${g.phase}, ${g.progress.done}/${g.progress.total} done` +
      (g.needsHuman ? `, ${g.needsHuman} need a decision` : '') + (g.failed ? `, ${g.failed} failed` : '') +
      (g.running ? `, ${g.running} running` : '')),
    ...(omitted ? [`  ${omitted} more: open the web UI, or use status --goal <id>`] : []),
  ].join('\n'));
}

// Events only say "look again": connect first, then read the graph, so nothing is missed in between.
async function waitForAttention(goalId: string, after: string | undefined, deadline: AbortSignal | undefined) {
  const assess = async () => assessGoal(
    await request<GoalGraphSnapshot>(`goals/${id(goalId)}/graph`, undefined, deadline), after,
  );
  const check = async () => {
    const view = await assess();
    // Checking a remote workspace leaves a gap between two automatic runs. Look twice before reporting idle.
    const blocked = view.needsHuman.length || view.failed.length;
    if (view.reason !== 'idle' || !view.goal.remote || !view.goal.autoAdvance || !view.ready.length || blocked) return view;
    await sleep(10000, undefined, { signal: deadline });
    return assess();
  };
  let connected = false;
  let lostAt = 0;
  for (;;) {
    const silent = new AbortController();
    // The server sends a heartbeat every 15 seconds.
    const watchdog = setTimeout(() => silent.abort(), 45000);
    try {
      const response = await connect(`events?goalId=${id(goalId)}`, {
        signal: deadline ? AbortSignal.any([silent.signal, deadline]) : silent.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      connected = true;
      let view = await check();
      if (view.reason) return view;
      lostAt = 0;
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        watchdog.refresh();
        const frames = (buffer + decoder.decode(chunk, { stream: true })).split('\n\n');
        buffer = frames.pop()!;
        if (frames.every(frame => /^data: \{"type":"(?:heartbeat|run\.delta|run\.event|session\.cross_read)"/.test(frame))) continue;
        view = await check();
        if (view.reason) return view;
        watchdog.refresh();
      }
    } catch (error) {
      const { exitCode, name, message } = error as CliError;
      const dropped = exitCode === EXIT.unreachable || ['AbortError', 'TimeoutError'].includes(name) || message === 'terminated';
      if (!dropped || !connected || deadline?.aborted) throw error;
      lostAt ||= Date.now();
      if (Date.now() - lostAt > 120000) {
        throw new CliError(`Lost the connection to Trifold at ${apiBase()} (${message.split('\n')[0]}).`, EXIT.unreachable);
      }
    } finally {
      clearTimeout(watchdog);
      silent.abort();
    }
    await sleep(2000, undefined, { signal: deadline });
  }
}

async function wait(argv: string[]) {
  const { values } = parseArgs({
    args: argv, options: { goal: string, after: string, timeout: string, json: boolean },
  });
  if (!values.goal) throw new CliError('wait requires --goal <id>. List Goals with `trifold status`.', EXIT.usage);
  if (values.after !== undefined && !isCursor(values.after)) {
    throw new CliError('Invalid --after. Copy the cursor printed by status or wait.', EXIT.usage);
  }
  const seconds = Number(values.timeout ?? 0);
  if (values.timeout !== undefined && !(seconds > 0 && seconds <= 2_000_000)) {
    throw new CliError('--timeout must be a number of seconds above 0.', EXIT.usage);
  }
  const deadline = seconds ? AbortSignal.timeout(seconds * 1000) : undefined;
  const view = await waitForAttention(values.goal, values.after, deadline).catch(error => {
    throw deadline?.aborted
      ? new CliError('Nothing needs attention yet. Run the same command to keep waiting.', EXIT.timeout) : error;
  });
  console.log(values.json ? JSON.stringify(view, null, 2) : formatGoal(view));
}

const printJson = (value: unknown) => console.log(JSON.stringify(value, null, 2));
// Prompts and conclusions can be long. read-session has them.
const summary = ({ id, title, status, version, harness, model }: Point) => ({ id, title, status, version, harness, model });

// Starting a run can include an SSH check, which takes longer than other requests.
const LAUNCH = { method: 'POST', timeoutMs: 60000 };

/** `-` reads the value from standard input, for text that is awkward to quote. */
const readText = (value: string) => value === '-' ? readFileSync(0, 'utf8') : value;

// ponytail: reads Goals one by one. Add a lookup endpoint if this gets slow with many Goals.
async function findPoint(pointId: string): Promise<{ point: Point; graph: GoalGraphSnapshot }> {
  const { goals } = await request<{ goals: Goal[] }>('goals');
  for (const goal of goals) {
    const graph = await request<GoalGraphSnapshot>(`goals/${id(goal.id)}/graph`);
    const point = graph.points.find(p => p.id === pointId);
    if (point) return { point, graph };
  }
  throw new CliError(`Point not found: ${pointId}`, EXIT.error);
}

async function answer(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, allowNegative: true,
    options: { 'question-id': string, text: string, rerun: boolean, json: boolean },
  });
  const [pointId] = positionals;
  if (positionals.length !== 1 || !values['question-id'] || !values.text) {
    throw new CliError("Usage: trifold answer <pointId> --question-id <id> --text '...' [--rerun | --no-rerun]\n" +
      'Copy the question ID from status or wait, and pass on only an answer the user gave.', EXIT.usage);
  }
  const text = readText(values.text).trim();
  if (!text) throw new CliError('The answer is empty.', EXIT.usage);
  const { point, graph } = await findPoint(pointId);
  // The server checks this again. A server from before this command would ignore the question ID.
  if (point.status !== 'needs_human' || questionId(point) !== values['question-id']) {
    throw new CliError(point.status === 'needs_human' ? 'The question has changed. Read it again before answering.'
      : 'This Point is not waiting for a decision. It may already have been answered.', EXIT.conflict);
  }
  const rerunPoint = values.rerun ?? Boolean(graph.runsByPoint[pointId]?.length);
  const result = await request<{ point: Point; staledPointIds: string[]; run?: Run }>(
    `points/${id(pointId)}/answer`, { answer: text, questionId: values['question-id'], rerunPoint }, undefined, LAUNCH,
  );
  if (values.json) {
    return printJson({ point: summary(result.point), runId: result.run?.id ?? null, staledPointIds: result.staledPointIds });
  }
  console.log(`Recorded the answer for ${result.point.title} (${pointId}).` +
    (result.run ? ` It is running again (${result.run.id}).` : '') +
    (result.point.status === 'stale' ? `\nIts inputs changed, so later steps stay blocked until it runs again: ${result.point.staleReason}` : '') +
    (result.staledPointIds.length ? `\nNow stale: ${result.staledPointIds.join(', ')}` : ''));
}

const commands: Record<string, (argv: string[]) => Promise<void>> = { status, wait, answer };

/** Runs a command meant for the person or agent operating Trifold. Returns false for any other command. */
export async function runOperatorCommand(name: string, argv: string[]): Promise<boolean> {
  if (!Object.hasOwn(commands, name)) return false;
  try {
    if (process.env.TRIFOLD_POINT_ID && name !== 'status') {
      throw new CliError(`${name} is for operators. Workers use spawn-point, link, ask-human and commit.`, EXIT.usage);
    }
    await commands[name](argv);
  } catch (error) {
    const { message, exitCode, code } = error as CliError & { code?: string };
    console.error('trifold:', message);
    process.exitCode = code?.startsWith('ERR_PARSE_ARGS') ? EXIT.usage : exitCode ?? EXIT.error;
  }
  return true;
}
