import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  AUTO_SPAWNS, CONCURRENCY, effectiveRemoteExecutionMode, HARNESSES, isRemoteHarnessGoal,
  parseAutoSpawnLimit, parseConcurrencyLimit, REASONING_EFFORTS, REMOTE_EXECUTION_MODES, supportsRemoteHarness,
} from '../../../shared/types.ts';
import type {
  Edge, Goal, GoalGraphSnapshot, GraphPatchOp, GoalUsageSummary, HarnessKind, Point, PointContextPlan, Run, Task, TrifoldSettings,
} from '../../../shared/types.ts';
import { assessGoal, isCursor } from '../core/attention.ts';
import type { GoalAttention } from '../core/attention.ts';
import { remoteHarnessCandidateError } from '../../../shared/ready-points.ts';
import { getDownstreamPointIds } from '../core/graph.ts';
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
    isRemoteHarnessGoal(goal)
      ? `Workspace: ${goal.remote!.sshTarget}:${goal.remote!.remoteCwd} (remote-harness)`
      : `Workspace: ${goal.cwd}`,
    ...list('Settled since the cursor', view.resolved, p => ` [${p.status}]` + detail(p.outcome)),
    ...list('Needs a decision', view.needsHuman, p => detail(p.question) +
      p.options.map(o => '\n    - ' + o).join('') +
      detail(p.askedAgain && `Asked again: ${p.askedAgain}`) + detail(p.previousAnswer && `Previous decision: ${p.previousAnswer}`) + `\n    Question ID: ${p.questionId}` + '\n    After the answer: ' +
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
    const { usage } = await request<GoalUsageSummary>(`goals/${id(values.goal)}/usage?summary=true`);
    if (values.json) return printJson({ ...view, usage });
    console.log(formatGoal(view));
    console.log(`Tokens: ${usage.inputTokens ?? '?'} input, ${usage.cachedInputTokens ?? '?'} cached, ` +
      `${usage.outputTokens ?? '?'} output. Reported cost (USD): ${usage.costUsd ?? '?'}`);
    return;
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
    const blocked = view.failed.length;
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
const summary = ({ id, title, status, version, harness, model, effort }: Point) =>
  ({ id, title, status, version, harness, model, effort });

// Starting a run can include an SSH check, which takes longer than other requests.
const LAUNCH = { method: 'POST', timeoutMs: 60000 };

/** `-` reads the value from standard input, for text that is awkward to quote. */
const readText = (value: string) => value === '-' ? readFileSync(0, 'utf8') : value;

// ponytail: reads Goals one by one. Add a lookup endpoint if this gets slow with many Goals.
async function findGraph(target: string): Promise<GoalGraphSnapshot> {
  const { goals } = await request<{ goals: Goal[] }>('goals');
  for (const goal of goals) {
    const graph = await request<GoalGraphSnapshot>(`goals/${id(goal.id)}/graph`);
    if ([...graph.points, ...graph.tasks].some(item => item.id === target)) return graph;
  }
  throw new CliError(`Not found: ${target}`, EXIT.error);
}

async function findPoint(pointId: string): Promise<{ point: Point; graph: GoalGraphSnapshot }> {
  const graph = await findGraph(pointId);
  const point = graph.points.find(p => p.id === pointId);
  if (!point) throw new CliError(`Not a Point: ${pointId}`, EXIT.usage);
  return { point, graph };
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
  if (point.status !== 'needs_human' || point.questionId !== values['question-id']) {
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
    staleNote(result.staledPointIds));
}

function oneOf<T extends string>(flag: string, value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value === undefined || allowed.includes(value as T)) return value as T | undefined;
  throw new CliError(`--${flag} must be one of: ${allowed.join(', ')}.`, EXIT.usage);
}

/** DSH reads both from its own profile, and Cursor has no effort switch. The server fails a run that overrides them. */
function refuseOverride(harness: HarnessKind, model?: string | null, effort?: string) {
  if (harness === 'dsh' && ((model && model !== 'default') || effort)) {
    throw new CliError('DSH takes its model and effort from the headless profile.', EXIT.usage);
  }
  if (harness === 'cursor' && effort) throw new CliError('Cursor has no separate effort setting.', EXIT.usage);
}

/** What the server will use for this launch. See launchPointRun. */
async function launchPlan(
  { remote }: Goal,
  points: Point[],
  override: { harness?: HarnessKind; model?: string; effort?: string } = {},
  preloadedSettings?: TrifoldSettings,
) {
  const settings = preloadedSettings ?? (await request<{ settings: TrifoldSettings }>('settings')).settings;
  return {
    permissionMode: settings.permissionMode,
    ...(remote && { remote }),
    points: points.map(point => {
      const harness = override.harness ?? point.harness;
      const model = override.model || (point.harness === harness && point.model) || settings.defaultModels[harness] || 'default';
      refuseOverride(harness, model, override.effort);
      // Neither takes an effort from Trifold.
      const effort = harness === 'dsh' || harness === 'cursor' ? null : override.effort ?? point.effort ?? settings.defaultEffort;
      return { id: point.id, title: point.title, harness, model, effort };
    }),
  };
}

type Plan = Awaited<ReturnType<typeof launchPlan>>;

/** Commands that spend quota or delete data only show what they would do until `--yes` is added. */
function showPreview(json: boolean | undefined, data: object, lines: string[], next = 'Add --yes to go ahead.') {
  if (json) printJson({ preview: true, ...data });
  else console.log([...lines, `Nothing has changed yet. ${next}`].join('\n'));
  process.exitCode = EXIT.preview;
}

/** A remote Goal also has a local folder, which is not where the work happens. */
const workspace = ({ remote }: Plan, { goal }: GoalGraphSnapshot) => remote
  ? effectiveRemoteExecutionMode(remote) === 'remote-harness'
    ? `remote workspace ${remote.remoteCwd} on ${remote.sshTarget} (remote-harness)`
    : `remote workspace ${remote.remoteCwd} on ${remote.sshTarget} over SSH (local folder ${goal.cwd})`
  : `workspace ${goal.cwd}`;

const launchLines = (plan: Plan, graph: GoalGraphSnapshot, explicitEffort = false) => [
  ...plan.points.map(p => `  ${p.id} ${p.title} [${p.harness}, model ${p.model}${p.effort ? `, effort ${p.effort}` : ''}]`),
  ...(explicitEffort ? [] : ['A model that lacks this effort uses the nearest level it supports.']),
  `Permission ${plan.permissionMode}, ${workspace(plan, graph)}`,
  'This uses model quota.',
];

const printStarted = (json: boolean | undefined, runs: Run[]) => json
  ? printJson({ started: runs.map(run => ({ pointId: run.pointId, runId: run.id, harness: run.harness, model: run.model })) })
  : console.log((runs.map(run => `Started ${run.pointId} [${run.harness}, model ${run.model}] as ${run.id}.`).join('\n') || 'Nothing started.'));

async function run(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { mode: string, harness: string, model: string, effort: string, extra: string, yes: boolean, json: boolean },
  });
  const [pointId] = positionals;
  if (positionals.length !== 1) {
    throw new CliError('Usage: trifold run <pointId> [--mode auto|fresh|resume] [--harness <kind>] [--model <id>] ' +
      "[--effort <level>] [--extra '...'] [--yes]", EXIT.usage);
  }
  const mode = oneOf('mode', values.mode, ['auto', 'fresh', 'resume']) ?? 'auto';
  const harness = oneOf('harness', values.harness, HARNESSES);
  const effort = oneOf('effort', values.effort, REASONING_EFFORTS);
  const { model } = values;
  const extraInstruction = values.extra && readText(values.extra);
  const { point, graph } = await findPoint(pointId);
  if (point.status === 'needs_human') {
    throw new CliError('This Point is waiting for a decision. Use `trifold answer`.', EXIT.conflict);
  }
  if (point.activeRunId || point.status === 'running') throw new CliError('This Point is already running.', EXIT.conflict);
  const { settings } = await request<{ settings: TrifoldSettings }>('settings');
  const effectiveHarness = harness ?? point.harness;
  if (isRemoteHarnessGoal(graph.goal) && !supportsRemoteHarness(effectiveHarness)) {
    throw new CliError(
      `Remote harness mode currently supports only Codex (got "${effectiveHarness}"). Pass --harness codex or change the Goal to local-ssh.`,
      EXIT.usage,
    );
  }
  const query = new URLSearchParams({ mode, ...(harness && { harness }) });
  const contextPlan = await request<PointContextPlan>(`points/${id(pointId)}/context?${query}`);
  const { sessionStrategy } = contextPlan;
  if (mode === 'resume' && sessionStrategy !== 'resume_self') {
    throw new CliError('There is no session to resume with this harness. Use --mode auto or fresh.', EXIT.usage);
  }
  if (isRemoteHarnessGoal(graph.goal)) {
    const task = graph.tasks.find(t => t.id === point.taskId) ?? null;
    const remoteErr = remoteHarnessCandidateError(graph.goal, point, {
      harness: effectiveHarness, model, extraInstruction,
      allPoints: graph.points, edges: graph.edges, task, settings, plan: contextPlan,
    });
    if (remoteErr) throw new CliError(remoteErr, EXIT.usage);
  }
  const plan = await launchPlan(graph.goal, [point], { harness, model, effort }, settings);
  if (values.yes) {
    const { run } = await request<{ run: Run }>(
      `points/${id(pointId)}/run`, { mode, harness, model, effort, extraInstruction }, undefined, LAUNCH,
    );
    return printStarted(values.json, [run]);
  }
  const statusOf = new Map(graph.points.map(p => [p.id, p]));
  const unfinished = graph.edges.filter(e => e.toPointId === pointId).map(e => statusOf.get(e.fromPointId)!)
    .filter(p => p.status !== 'done').map(({ id, title, status }) => ({ id, title, status }));
  showPreview(values.json, { ...plan, sessionStrategy, unfinishedInputs: unfinished }, [
    'Would start:', ...launchLines(plan, graph, Boolean(effort)), `Session: ${sessionStrategy}`,
    ...(unfinished.length ? ['Warning: these inputs are not done, so the result will end up stale:',
      ...unfinished.map(p => `  ${p.id} ${p.title} [${p.status}]`)] : []),
  ]);
}

interface ReadyWavePreview {
  points: Point[];
  pausedReason: string | null;
  validationError: string | null;
}

/** Query the server's exact wave selection and pre-dispatch validation so previews match actual launches. */
async function previewReadyWave(
  goalPath: string,
  opts: { includeStale?: boolean; maxConcurrency?: number; automatic?: boolean; assumeAutoAdvance?: boolean } = {},
): Promise<ReadyWavePreview> {
  const query = new URLSearchParams({
    ...(opts.includeStale && { includeStale: 'true' }),
    ...(opts.maxConcurrency !== undefined && { maxConcurrency: String(opts.maxConcurrency) }),
    ...(opts.automatic && { automatic: 'true' }),
    ...(opts.assumeAutoAdvance && { assumeAutoAdvance: 'true' }),
  });
  return request<ReadyWavePreview>(`${goalPath}/ready-wave${query.size ? `?${query}` : ''}`);
}

async function runReady(argv: string[]) {
  const { values } = parseArgs({
    args: argv, options: { goal: string, 'include-stale': boolean, max: string, yes: boolean, json: boolean },
  });
  if (!values.goal) throw new CliError('run-ready requires --goal <id>.', EXIT.usage);
  const max = concurrencyLimit('max', values.max);
  const path = `goals/${id(values.goal)}`;
  const includeStale = values['include-stale'];
  if (values.yes) {
    const { startedRuns } = await request<{ startedRuns: Run[] }>(
      `${path}/run-ready`, { includeStale, maxConcurrency: max }, undefined, LAUNCH,
    );
    return printStarted(values.json, startedRuns);
  }
  const graph = await request<GoalGraphSnapshot>(`${path}/graph`);
  const { settings } = await request<{ settings: TrifoldSettings }>('settings');
  const preview = await previewReadyWave(path, { includeStale, maxConcurrency: max });
  if (preview.validationError) throw new CliError(preview.validationError, EXIT.usage);
  const wave = preview.points;
  if (!wave.length) {
    process.exitCode = EXIT.preview;
    return values.json ? printJson({ preview: true, points: [] }) : console.log('No Point is ready, or all slots are in use.');
  }
  const plan = await launchPlan(graph.goal, wave, {}, settings);
  showPreview(values.json, plan, ['Would start:', ...launchLines(plan, graph)]);
}

async function auto(argv: string[]) {
  const { values, positionals: [goalId, state, ...rest] } = parseArgs({
    args: argv, allowPositionals: true, options: { yes: boolean, json: boolean },
  });
  if (!goalId || rest.length || (state !== 'on' && state !== 'off')) {
    throw new CliError('Usage: trifold auto <goalId> on|off [--yes]', EXIT.usage);
  }
  const path = `goals/${id(goalId)}`;
  if (state === 'on' && !values.yes) {
    const graph = await request<GoalGraphSnapshot>(`${path}/graph`);
    if (graph.goal.archived) throw new CliError('This Goal is archived. Restore it first.', EXIT.error);
    const view = assessGoal(graph);
    const blocked = view.failed.length > 0 || view.resuming.length > 0;
    const { settings } = await request<{ settings: TrifoldSettings }>('settings');
    const wave = blocked ? [] : (await previewReadyWave(path, { automatic: true, assumeAutoAdvance: true })).points;
    const plan = await launchPlan(graph.goal, wave, {}, settings);
    return showPreview(values.json, { ...plan, blocked }, [
      blocked ? 'A failure pauses new waves, but an eligible worker can resume automatically.'
        : plan.points.length ? 'Would start now:' : 'Nothing is ready to start now.',
      ...launchLines(plan, graph),
      `Ready waves fill up to ${graph.goal.maxConcurrency} slots. Decisions block only downstream work. Archived Tasks and manually stopped Points are excluded.`,
      'A server restart can start paid work. Temporary failures or interruptions can trigger up to two automatic resumes.',
    ]);
  }
  const { goal } = await request<{ goal: Goal }>(path, { autoAdvance: state === 'on' }, undefined, { method: 'PATCH' });
  if (values.json) return printJson({ goal: { id: goal.id, title: goal.title, autoAdvance: goal.autoAdvance } });
  console.log(`Auto-advance is ${state} for ${goal.title}.` + (state === 'off' ? ' Live runs continue.' : ''));
}

async function stop(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { json: boolean } });
  if (positionals.length !== 1) throw new CliError('Usage: trifold stop <pointId>', EXIT.usage);
  const { point } = await request<{ point: Point }>(`points/${id(positionals[0])}/stop`, {});
  if (values.json) return printJson({ point: summary(point) });
  console.log(`${point.title} (${point.id}) is not running. Its status is ${point.status}.`);
}

const PATCH = { method: 'PATCH' };
const staleNote = (ids: string[]) => ids.length ? `\nNow stale: ${ids.join(', ')}` : '';

function spawnLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const limit = parseAutoSpawnLimit(value);
  if (limit === undefined) {
    throw new CliError(`--max-auto-spawns must be a whole number from ${AUTO_SPAWNS.min} to ${AUTO_SPAWNS.max}.`, EXIT.usage);
  }
  return limit;
}

function concurrencyLimit(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const limit = parseConcurrencyLimit(value);
  if (limit === undefined) {
    throw new CliError(`--${flag} must be a whole number from ${CONCURRENCY.min} to ${CONCURRENCY.max}.`, EXIT.usage);
  }
  return limit;
}

async function createGoal(argv: string[]) {
  const { values } = parseArgs({
    args: argv, options: {
      title: string, cwd: string, ssh: string, 'remote-cwd': string, 'remote-mode': string,
      description: string, 'max-auto-spawns': string, 'max-concurrency': string, json: boolean,
    },
  });
  const remoteMode = oneOf('remote-mode', values['remote-mode'], REMOTE_EXECUTION_MODES);
  if (remoteMode && !values.ssh) {
    throw new CliError('--remote-mode requires --ssh and --remote-cwd.', EXIT.usage);
  }
  if (Boolean(values.ssh) !== Boolean(values['remote-cwd'])) {
    throw new CliError('Pass --ssh and --remote-cwd together.', EXIT.usage);
  }
  // The server would fall back to its own folder, which is rarely the intended workspace.
  if (!values.title?.trim() || (!values.ssh && !values.cwd?.trim())) {
    throw new CliError(
      "Usage: trifold create-goal --title '...' [--cwd <dir>] [--ssh <target> --remote-cwd <dir> [--remote-mode local-ssh|remote-harness]] [--description '...'] [--max-auto-spawns N] [--max-concurrency N]",
      EXIT.usage,
    );
  }
  const cwd = values.cwd?.trim() ? resolve(values.cwd) : undefined;
  if (cwd && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CliError(`--cwd is not a directory: ${cwd}`, EXIT.usage);
  }
  const remote = values.ssh
    ? {
        sshTarget: values.ssh,
        remoteCwd: values['remote-cwd']!,
        ...(remoteMode === 'remote-harness' ? { executionMode: 'remote-harness' as const } : {}),
      }
    : undefined;
  const { goal } = await request<{ goal: Goal }>('goals', {
    remote,
    title: values.title, cwd, description: values.description && readText(values.description),
    maxAutoSpawns: spawnLimit(values['max-auto-spawns']),
    maxConcurrency: concurrencyLimit('max-concurrency', values['max-concurrency']),
  });
  if (values.json) {
    return printJson({ goal: { id: goal.id, title: goal.title, cwd: goal.cwd, ...(goal.remote && { remote: goal.remote }) } });
  }
  console.log(`Created ${goal.title} (${goal.id}) in ${goal.remote ? `${goal.remote.sshTarget}:${goal.remote.remoteCwd}` : goal.cwd}.`);
}

/** One line per operation, with the titles of existing Points and of those created earlier in the list. */
function describeOps(ops: GraphPatchOp[], { tasks, points }: GoalGraphSnapshot): string[] {
  const names = new Map([...tasks, ...points].map(item => [item.id, item.title]));
  const name = (id: string) => names.get(id) ?? id;
  return ops.map(op => {
    if ('tempId' in op && op.tempId) names.set(op.tempId, op.title);
    switch (op.op) {
      case 'create_task': return `  + Task ${op.title}`;
      case 'create_point': return `  + Point ${op.title} in ${name(op.taskId)}` +
        (op.dependsOn?.length ? `, after ${op.dependsOn.map(name).join(', ')}` : '');
      case 'update_point': {
        const { op: _op, pointId, ...fields } = op;
        const locked = points.find(p => p.id === pointId)?.lockedByHuman;
        const keys = Object.keys(fields), ignored = locked ? keys.filter(key => ['title', 'prompt'].includes(key)) : [];
        return `  ~ Point ${name(pointId)}: ${keys.filter(key => !ignored.includes(key)).join(', ') || 'no change'}` +
          (ignored.length ? ` (locked: ${ignored.join(' and ')} stay as they are)` : '');
      }
      case 'add_edge': return `  ${name(op.fromPointId)} -> ${name(op.toPointId)}`;
      case 'remove_edge': return `  - ${name(op.fromPointId)} -> ${name(op.toPointId)}`;
      case 'delete_point': return `  - Point ${name(op.pointId)}, with its edges and run history`;
      case 'move_point': return `  Point ${name(op.pointId)} -> Task ${name(op.taskId)}`;
      case 'update_task': return `  ~ Task ${name(op.taskId)}: ${[op.title !== undefined && 'title', op.description !== undefined && 'description']
        .filter(Boolean).join(', ') || 'no change'}`;
      case 'archive_task': return `  - Task ${name(op.taskId)} (archived)`;
      case 'delete_task': return `  - Task ${name(op.taskId)}, with its points, their edges and run history`;
    }
  });
}

async function apply(argv: string[]) {
  const { values } = parseArgs({
    args: argv, options: { goal: string, file: string, preview: boolean, 'preview-id': string, json: boolean },
  });
  if (!values.goal || !values.file || (values.preview && values['preview-id'] !== undefined)) {
    throw new CliError('Usage: trifold apply --goal <id> --file <ops.json | -> [--preview | --preview-id <id>]', EXIT.usage);
  }
  let ops: unknown;
  try {
    ops = JSON.parse(readFileSync(values.file === '-' ? 0 : values.file, 'utf8'));
  } catch (error) {
    throw new CliError(`Cannot read the operations: ${(error as Error).message}`, EXIT.usage);
  }
  if (!Array.isArray(ops)) throw new CliError('Expected a JSON array of operations.', EXIT.usage);
  const path = `goals/${id(values.goal)}`;
  if (values.preview) {
    const { staledPointIds, inputLostPointIds, deletedRunCount, previewId } = await request<{
      staledPointIds: string[]; inputLostPointIds: string[]; deletedRunCount: number; previewId: string;
    }>(`${path}/preview-patch`, { ops });
    const graph = await request<GoalGraphSnapshot>(`${path}/graph`);
    const stale = graph.points.filter(p => staledPointIds.includes(p.id));
    const inputLost = graph.points.filter(p => inputLostPointIds.includes(p.id));
    return showPreview(values.json, {
      previewId, operations: ops.length, stale: stale.map(summary), inputLost: inputLost.map(summary), deletedRunCount,
    }, [
      `Would apply ${ops.length} operations:`, ...describeOps(ops, graph),
      ...(stale.length ? ['These finished Points would become stale or ask for a decision again:',
        ...stale.map(p => `  ${p.id} ${p.title}`)] : []),
      ...(inputLost.length ? ['These Points would lose an input and stay as they are:',
        ...inputLost.map(p => `  ${p.id} ${p.title}`)] : []),
      ...(deletedRunCount ? [`${deletedRunCount} run records would be deleted with their Points.`] : []),
    ], `To apply exactly this, use --preview-id ${previewId} instead of --preview.`);
  }
  const { createdTaskIds, createdPointIds, staledPointIds, deletedPointIds, snapshot } = await request<{
    createdTaskIds: string[]; createdPointIds: string[]; staledPointIds: string[]; deletedPointIds: string[]; snapshot: GoalGraphSnapshot;
  }>(`${path}/apply-patch`, { ops, previewId: values['preview-id'] });
  const tasks = snapshot.tasks.filter(t => createdTaskIds.includes(t.id)).map(({ id, title }) => ({ id, title }));
  const points = snapshot.points.filter(p => createdPointIds.includes(p.id)).map(summary);
  if (values.json) return printJson({ tasks, points, staledPointIds, deletedPointIds });
  console.log([
    `Applied ${ops.length} operations. Nothing was started.`,
    ...deletedPointIds.map(id => `  Deleted Point ${id}`),
    ...tasks.map(t => `  Task ${t.id} ${t.title}`), ...points.map(p => `  Point ${p.id} ${p.title} [${p.harness}]`),
  ].join('\n') + staleNote(staledPointIds));
}

const EDITS = {
  goal: ['title', 'description', 'max-auto-spawns', 'max-concurrency', 'archive', 'pin', 'cwd', 'ssh', 'remote-cwd', 'remote-mode', 'clear-remote'],
  task: ['title', 'description'],
  point: ['title', 'prompt', 'harness', 'model', 'effort', 'lock', 'gate', 'question', 'options'],
};

/** IDs carry their kind: g_, t_ or p_. */
function kindOf(target: string | undefined): keyof typeof EDITS {
  const kind = ({ g: 'goal', t: 'task', p: 'point' } as const)[/^([gtp])_/.exec(target ?? '')?.[1] as 'g' | 't' | 'p'];
  if (!kind) throw new CliError('Expected a Goal, Task or Point ID (g_..., t_... or p_...).', EXIT.usage);
  return kind;
}

async function edit(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, allowNegative: true,
    options: {
      title: string, description: string, prompt: string, 'max-auto-spawns': string, 'max-concurrency': string, archive: boolean, pin: boolean, cwd: string,
      ssh: string, 'remote-cwd': string, 'remote-mode': string, 'clear-remote': boolean,
      effort: string, harness: string, model: string, lock: boolean, gate: boolean, question: string, options: string, json: boolean,
    },
  });
  if (positionals.length !== 1) throw new CliError('Usage: trifold edit <goalId | taskId | pointId> [options]', EXIT.usage);
  const [target] = positionals;
  const kind = kindOf(target);
  const { json, ...changes } = values;
  const given = Object.keys(changes);
  const wrong = given.filter(flag => !EDITS[kind].includes(flag));
  if (!given.length || wrong.length) {
    throw new CliError((wrong.length ? `A ${kind} has no --${wrong.join(', --')}. ` : 'Nothing to change. ') +
      `Available: ${EDITS[kind].map(flag => '--' + flag).join(', ')}.`, EXIT.usage);
  }
  if (given.includes('title') && !values.title!.trim()) throw new CliError('--title cannot be empty.', EXIT.usage);
  if (values.cwd !== undefined && !values.cwd.trim()) throw new CliError('--cwd cannot be empty.', EXIT.usage);
  if (values['clear-remote'] === false) throw new CliError('Use --ssh and --remote-cwd instead of --no-clear-remote.', EXIT.usage);
  const remoteMode = oneOf('remote-mode', values['remote-mode'], REMOTE_EXECUTION_MODES);
  const hasRemoteFlags = values.ssh !== undefined || values['remote-cwd'] !== undefined || remoteMode !== undefined;
  if (values['clear-remote'] && hasRemoteFlags) {
    throw new CliError('Cannot combine --clear-remote with --ssh, --remote-cwd, or --remote-mode.', EXIT.usage);
  }
  const body: Record<string, unknown> = {
    title: values.title?.trim(),
    description: values.description && readText(values.description),
    prompt: values.prompt && readText(values.prompt),
    maxAutoSpawns: spawnLimit(values['max-auto-spawns']),
    maxConcurrency: concurrencyLimit('max-concurrency', values['max-concurrency']),
    cwd: values.cwd === undefined ? undefined : resolve(values.cwd),
    pinned: values.pin, effort: values.effort === 'default' ? null : oneOf('effort', values.effort, REASONING_EFFORTS),
    archived: values.archive, lockedByHuman: values.lock,
    harness: oneOf('harness', values.harness, HARNESSES),
    // `default` follows the setting for the harness.
    model: values.model === 'default' ? null : values.model,
  };
  if (values['clear-remote']) {
    body.remote = null;
  } else if (hasRemoteFlags) {
    const { goals } = await request<{ goals: Goal[] }>('goals');
    const existing = goals.find(g => g.id === target);
    if (!existing) throw new CliError(`Not found: ${target}`, EXIT.error);
    const sshTarget = (values.ssh ?? existing.remote?.sshTarget)?.trim();
    const remoteCwd = (values['remote-cwd'] ?? existing.remote?.remoteCwd)?.trim();
    const executionMode = remoteMode ?? existing.remote?.executionMode;
    if (!sshTarget || !remoteCwd) {
      throw new CliError('Pass --ssh and --remote-cwd when configuring a remote Goal.', EXIT.usage);
    }
    body.remote = {
      sshTarget,
      remoteCwd,
      ...(executionMode === 'remote-harness' ? { executionMode: 'remote-harness' } : {}),
    };
  }
  const question = values.question && readText(values.question).trim();
  if (values.gate === false || !values.gate !== !question || (values.options && !values.gate)) {
    throw new CliError("A gate needs --gate --question '...' [--options 'A|B'].", EXIT.usage);
  }
  if (values.gate) {
    const { point } = await findPoint(target);
    if (point.activeRunId || point.status === 'running' || point.status === 'done') {
      throw new CliError(`Cannot turn a Point into a gate while it is ${point.status}.`, EXIT.conflict);
    }
    body.status = 'needs_human';
    body.pendingQuestion = {
      question, askedAt: new Date().toISOString(),
      options: (values.options ?? '').split('|').map(option => option.trim()).filter(Boolean),
    };
  }
  const result = await request<{ goal?: Goal; task?: Task; point?: Point; staledPointIds: string[] }>(
    `${kind}s/${id(target)}`, body, undefined, PATCH,
  );
  const { title } = (result.goal ?? result.task ?? result.point)!;
  if (json) {
    return printJson({
      [kind]: result.point ? summary(result.point) : { id: target, title }, staledPointIds: result.staledPointIds,
    });
  }
  console.log(`Updated ${title} (${target}).` + staleNote(result.staledPointIds));
}

async function unlink(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { json: boolean } });
  if (positionals.length !== 2) throw new CliError('Usage: trifold unlink <fromPointId> <toPointId>', EXIT.usage);
  const [from, to] = positionals;
  const { point, graph } = await findPoint(to);
  const edge: Edge | undefined = graph.edges.find(e => e.fromPointId === from && e.toPointId === to);
  if (!edge) throw new CliError(`${point.title} does not depend on ${from}.`, EXIT.error);
  await request(`edges/${id(edge.id)}`, undefined, undefined, { method: 'DELETE' });
  if (values.json) return printJson({ removed: { fromPointId: from, toPointId: to } });
  console.log(`${point.title} (${to}) no longer depends on ${from}.`);
}

async function move(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, options: { task: string, goal: string, json: boolean },
  });
  if (positionals.length !== 1) {
    throw new CliError('Usage: trifold move <pointId> [--task <id>] [--goal <id>] | trifold move <taskId> --goal <id>', EXIT.usage);
  }
  const [target] = positionals;
  if (target.startsWith('t_')) {
    if (!values.goal || values.task) {
      throw new CliError('Usage: trifold move <taskId> --goal <id>', EXIT.usage);
    }
    const {
      task, sourceGoalId, targetGoalId, movedPointIds, preservedEdgeCount, removedEdgeCount, staledPointIds,
    } = await request<{
      task: Task;
      sourceGoalId: string;
      targetGoalId: string;
      movedPointIds: string[];
      preservedEdgeCount: number;
      removedEdgeCount: number;
      staledPointIds: string[];
    }>(`tasks/${id(target)}/move`, { targetGoalId: values.goal });
    if (values.json) {
      return printJson({
        task: { id: task.id, title: task.title, goalId: task.goalId, archived: task.archived },
        sourceGoalId, targetGoalId, movedPointIds, preservedEdgeCount, removedEdgeCount, staledPointIds,
      });
    }
    const notes = [
      preservedEdgeCount ? `Preserved ${preservedEdgeCount} internal dependencies.` : '',
      removedEdgeCount ? `Removed ${removedEdgeCount} dependencies of the old Goal.` : '',
    ].filter(Boolean).join(' ');
    const count = movedPointIds.length;
    console.log(
      `Moved Task ${task.title} (${task.id}) (${count} point${count === 1 ? '' : 's'}) to Goal ${targetGoalId}.` +
      (notes ? ' ' + notes : '') + staleNote(staledPointIds),
    );
    return;
  }
  if (target.startsWith('g_') || (!values.task && !values.goal)) {
    throw new CliError('Usage: trifold move <pointId> [--task <id>] [--goal <id>] | trifold move <taskId> --goal <id>', EXIT.usage);
  }
  const { point, removedEdgeCount, staledPointIds } = await request<{
    point: Point; removedEdgeCount: number; staledPointIds: string[];
  }>(`points/${id(target)}/move`, { targetTaskId: values.task, targetGoalId: values.goal });
  if (values.json) {
    return printJson({ point: { ...summary(point), goalId: point.goalId, taskId: point.taskId }, removedEdgeCount, staledPointIds });
  }
  console.log(`Moved ${point.title} (${point.id}) to Task ${point.taskId} in Goal ${point.goalId}.` +
    (removedEdgeCount ? ` Removed ${removedEdgeCount} dependencies of the old Goal.` : '') + staleNote(staledPointIds));
}

async function fork(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { title: string, prompt: string, harness: string, model: string, effort: string, json: boolean },
  });
  if (positionals.length !== 1) {
    throw new CliError("Usage: trifold fork <pointId> [--title '...'] [--prompt '...'] [--harness <kind>] [--model <id>]", EXIT.usage);
  }
  const harness = oneOf('harness', values.harness, HARNESSES);
  const { point } = await request<{ point: Point }>(`points/${id(positionals[0])}/fork`, {
    title: values.title, prompt: values.prompt && readText(values.prompt), harness,
    effort: values.effort === 'default' ? null : oneOf('effort', values.effort, REASONING_EFFORTS),
    // A model belongs to one harness, so do not carry it over to another.
    model: values.model === 'default' || (harness && !values.model) ? null : values.model,
  });
  if (values.json) return printJson({ point: summary(point) });
  console.log(`Created ${point.title} (${point.id}) [${point.harness}] with the same dependencies. It was not started.`);
}

async function remove(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, options: { yes: boolean, json: boolean },
  });
  if (positionals.length !== 1) throw new CliError('Usage: trifold delete <goalId | taskId | pointId> [--yes]', EXIT.usage);
  const [target] = positionals;
  const kind = kindOf(target);
  const graph = kind === 'goal' ? await request<GoalGraphSnapshot>(`goals/${id(target)}/graph`) : await findGraph(target);
  const { title } = [graph.goal, ...graph.tasks, ...graph.points].find(item => item.id === target)!;
  const points = graph.points.filter(p => kind === 'goal' || p.id === target || p.taskId === target);
  const ids = new Set(points.map(p => p.id));
  const runs = points.flatMap(p => graph.runsByPoint[p.id] ?? []);
  const live = runs.filter(run => graph.liveRunIds.includes(run.id));
  if (live.length) {
    throw new CliError(`A run is still live on ${live.map(run => run.pointId).join(', ')}. Use \`trifold stop\` first.`, EXIT.conflict);
  }
  if (values.yes) {
    // The server checks again: a run can start after the read above.
    await request(`${kind}s/${id(target)}?refuseLive=true`, undefined, undefined, { method: 'DELETE' });
    if (values.json) return printJson({ deleted: { id: target, title } });
    return console.log(`Deleted ${title} (${target}).`);
  }
  const edges = graph.edges.filter(e => ids.has(e.fromPointId) || ids.has(e.toPointId)).length;
  const downstream = new Set(points.flatMap(p => getDownstreamPointIds(graph.edges, p.id)).filter(p => !ids.has(p)));
  const affected = graph.points.filter(p => downstream.has(p.id)).map(summary);
  showPreview(values.json, { target: { id: target, title }, points: points.map(summary), runs: runs.length, edges, downstream: affected }, [
    `Would delete ${kind} ${title} (${target}) with ${points.length} Points, ${runs.length} runs and ${edges} dependencies:`,
    ...points.map(p => `  ${p.id} ${p.title} [${p.status}]`),
    ...(affected.length ? ['These Points build on it. They stay, but lose that input:',
      ...affected.map(p => `  ${p.id} ${p.title} [${p.status}]`)] : []),
    `This cannot be undone. Files in ${graph.goal.cwd} are not touched.`,
    ...(kind === 'goal' ? ['To hide a Goal and keep its history, use `trifold edit <goalId> --archive`.'] : []),
  ]);
}

async function settings(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { model: { type: 'string', multiple: true }, effort: string,
    'max-auto-spawns': string, 'max-concurrency': string, 'default-harness': string, json: boolean } });
  const maxAutoSpawns = spawnLimit(values['max-auto-spawns']);
  const maxConcurrency = concurrencyLimit('max-concurrency', values['max-concurrency']);
  const defaultHarness = oneOf('default-harness', values['default-harness'], HARNESSES);
  const defaultEffort = oneOf('effort', values.effort, REASONING_EFFORTS);
  const defaultModels = values.model && Object.fromEntries(values.model.map(pair => {
    const [, harness, model] = /^([^=]+)=(.+)$/.exec(pair) ?? [];
    if (!model) throw new CliError('Use --model <harness>=<model>, or <harness>=default to clear it.', EXIT.usage);
    const kind = oneOf('model', harness, HARNESSES)!;
    refuseOverride(kind, model);
    return [kind, model === 'default' ? null : model];
  }));
  const write = defaultEffort || defaultModels || defaultHarness || maxAutoSpawns !== undefined || maxConcurrency !== undefined;
  const { settings } = await request<{ settings: TrifoldSettings }>('settings',
    write ? { defaultEffort, defaultModels, defaultHarness, maxAutoSpawns, maxConcurrency } : undefined, undefined,
    // The server checks every harness again after a change.
    write ? { ...PATCH, timeoutMs: 60000 } : {});
  if (values.json) return printJson({ settings });
  console.log([
    `Default harness: ${settings.defaultHarness}, new Goal spawn limit: ${settings.maxAutoSpawns}, run limit: ${settings.maxConcurrency}`,
    `Default effort: ${settings.defaultEffort}`, `Permission: ${settings.permissionMode} (change it in the web UI)`,
    ...HARNESSES.map(harness => `Default model for ${harness}: ${settings.defaultModels[harness] ?? 'default'}`),
  ].join('\n'));
}

async function archiveTask(argv: string[], archived: boolean) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { json: boolean } });
  if (positionals.length !== 1) {
    throw new CliError(`Usage: trifold ${archived ? 'archive' : 'restore'}-task <taskId>`, EXIT.usage);
  }
  const body: { archived: boolean; callerPointId?: string; runId?: string } = { archived };
  if (process.env.TRIFOLD_POINT_ID) body.callerPointId = process.env.TRIFOLD_POINT_ID;
  if (process.env.TRIFOLD_RUN_ID) body.runId = process.env.TRIFOLD_RUN_ID;
  const result = await request<{ task: Task }>(`tasks/${id(positionals[0])}`, body, undefined, PATCH);
  if (values.json) return printJson(result);
  console.log(`${archived ? 'Archived' : 'Restored'} ${result.task.title} (${result.task.id}).`);
}

type ServerHealth = {
  ok: boolean;
  dataDir: string;
  activeRunCount: number;
  activeRunGoalIds?: string[];
  activePlannerCount?: number;
  launchingCount?: number;
  reloadable?: boolean;
  reloading?: boolean;
  generation?: number;
  lastReloadError?: string;
};

type ReloadReply = {
  ok: boolean;
  status: 'draining';
  alreadyDraining: boolean;
  generation: number;
  activeRunCount: number;
  activePlannerCount: number;
  launchingCount: number;
};

async function reloadServer(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { yes: boolean, wait: boolean, timeout: string, json: boolean },
  });
  if (positionals.length) {
    throw new CliError('Usage: trifold reload [--yes] [--wait [--timeout <seconds>]] [--json]', EXIT.usage);
  }
  const inWorker = Boolean(process.env.TRIFOLD_POINT_ID || process.env.TRIFOLD_RUN_ID);
  if (inWorker && values.wait) {
    throw new CliError('Cannot use --wait from inside a running Point: exit so the server can finish draining and reload.', EXIT.usage);
  }
  if (values.timeout !== undefined && !values.wait) {
    throw new CliError('--timeout requires --wait.', EXIT.usage);
  }
  const seconds = values.timeout === undefined ? 60 : Number(values.timeout);
  if (!(seconds > 0 && seconds <= 2_000_000)) {
    throw new CliError('--timeout must be a number of seconds above 0.', EXIT.usage);
  }
  const health = await request<ServerHealth>('health');
  if (!health.reloadable) {
    throw new CliError(
      'This server does not support graceful reload. Start it with `trifold serve --supervised` (or `--watch`).',
      EXIT.conflict,
    );
  }
  const activePlanners = health.activePlannerCount ?? 0;
  const launching = health.launchingCount ?? 0;
  if (!values.yes) {
    return showPreview(values.json, {
      reloadable: true,
      reloading: Boolean(health.reloading),
      generation: health.generation ?? null,
      dataDir: health.dataDir,
      activeRunCount: health.activeRunCount,
      activePlannerCount: activePlanners,
      launchingCount: launching,
    }, [
      `Would drain and reload Trifold at ${apiBase()} (generation ${health.generation ?? 1}, dataDir ${health.dataDir}).`,
      `Active now: ${health.activeRunCount} run(s), ${activePlanners} planner(s), ${launching} launching.`,
      'New runs and auto-advance pause while active work finishes, then deferred auto-advance Goals resume on the new server.',
    ]);
  }
  const scheduled = await request<ReloadReply>('server/reload', {});
  if (!values.wait) {
    if (values.json) return printJson(scheduled);
    const active = scheduled.activeRunCount + scheduled.activePlannerCount + scheduled.launchingCount;
    console.log(
      `Reload scheduled (generation ${scheduled.generation}, draining ${active} active item(s)). ` +
      (inWorker
        ? 'Exit this Point so the server can finish draining and reload.'
        : 'New runs and auto-advance are paused until the new server binds.'),
    );
    return;
  }
  const beforeGeneration = scheduled.generation;
  const deadline = AbortSignal.timeout(seconds * 1000);
  for (;;) {
    try {
      const current = await request<ServerHealth>('health', undefined, deadline, { timeoutMs: 5000 });
      if (typeof current.generation === 'number' && current.generation > beforeGeneration) {
        if (values.json) return printJson({ reloaded: true, generation: current.generation, dataDir: current.dataDir });
        return console.log(`Reloaded Trifold at ${apiBase()} (generation ${current.generation}).`);
      }
      if (!current.reloading) {
        throw new CliError(
          `Reload failed; previous server retained (generation ${current.generation ?? beforeGeneration})` +
          (current.lastReloadError ? `: ${current.lastReloadError}` : '.'),
          EXIT.error,
        );
      }
    } catch (error) {
      if (deadline.aborted) {
        throw new CliError('Timed out waiting for reload to finish. Active work may still be draining.', EXIT.timeout);
      }
      const { exitCode, name } = error as CliError;
      const transient = exitCode === EXIT.unreachable || ['AbortError', 'TimeoutError'].includes(name);
      if (!transient) throw error;
    }
    try {
      await sleep(100, undefined, { signal: deadline });
    } catch {
      throw new CliError('Timed out waiting for reload to finish. Active work may still be draining.', EXIT.timeout);
    }
  }
}

const commands: Record<string, (argv: string[]) => Promise<void>> = {
  'archive-task': args => archiveTask(args, true), 'restore-task': args => archiveTask(args, false),
  status, wait, answer, run, 'run-ready': runReady, auto, stop, reload: reloadServer,
  'create-goal': createGoal, apply, edit, unlink, move, fork, delete: remove, settings,
};

const WORKER_ALLOWED = new Set(['status', 'reload', 'archive-task', 'restore-task']);

/** Runs a command meant for the person or agent operating Trifold. Returns false for any other command. */
export async function runOperatorCommand(name: string, argv: string[]): Promise<boolean> {
  if (!Object.hasOwn(commands, name)) return false;
  try {
    if ((process.env.TRIFOLD_POINT_ID || process.env.TRIFOLD_RUN_ID) && !WORKER_ALLOWED.has(name)) {
      throw new CliError(
        `${name} is for operators. Workers use status, reload, create-task, spawn-point, link, archive-task, restore-task, ask-human and commit.`,
        EXIT.usage,
      );
    }
    await commands[name](argv);
  } catch (error) {
    const { message, exitCode, code } = error as CliError & { code?: string };
    console.error('trifold:', message);
    process.exitCode = code?.startsWith('ERR_PARSE_ARGS') ? EXIT.usage : exitCode ?? EXIT.error;
  }
  return true;
}
