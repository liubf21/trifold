// npm run build:web && npm run verify:ui
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { zstdCompressSync } from 'node:zlib';
import { COMMIT_GRAPH_OP_TITLE, HARNESSES } from '../shared/types.ts';
import { ensureStarterGoal } from '../server/src/api/seed.ts';
import { startServer } from '../server/src/index.ts';

const host = '127.0.0.1';
const { values } = parseArgs({ options: {
  'desktop-only': { type: 'boolean' },
  scenario: { type: 'string', multiple: true },
  'list-scenarios': { type: 'boolean' },
} });
const desktop = [1440, 900];
const viewports = values['desktop-only'] ? [desktop] : [desktop, [1080, 760], [390, 844]];
const mcpCases = mcpScenarios();
const mcpNames = [...Object.keys(mcpCases), 'MCP keyboard and Escape'];
const { names } = createPageChecks();
const navigation = 'URL navigation';
const folding = 'graph tree and lane folding';
names.unshift(navigation, folding);
names.push(...mcpNames);
if (values['list-scenarios']) {
  console.log(names.join('\n'));
  process.exit(0);
}
const requested = new Set(values.scenario ?? names);
for (const name of requested) {
  if (!names.includes(name)) {
    console.error(`Unknown scenario "${name}". Run npm run verify:ui -- --list-scenarios for valid names.`);
    process.exit(2);
  }
}
// Settings refreshes the available harnesses; the new-goal flow creates the single-import target.
if (requested.has('paste images') || requested.has('modals') || requested.has('responsive workspace')) requested.add('settings & auto-spawn quota');
if (requested.has('continuous single import')) requested.add('first step in a real new goal');
const selected = names.filter(name => requested.has(name));

function findChrome() {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...['google-chrome', 'chromium-browser', 'chromium'].flatMap(name => dirs.map(dir => join(dir, name))),
  ];
  for (const path of candidates) {
    if (!path) continue;
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return resolve(path);
    } catch { /* Try the next executable. */ }
  }
  throw new Error('Install Google Chrome or Chromium and put it on PATH, or set CHROME_PATH to its executable.');
}

function seedNativeSessions(home) {
  const sessions = join(home, '.codex/sessions/2026/01/01');
  const conversations = join(home, '.gemini/antigravity-cli/conversations');
  const cursorDir = join(home, '.cursor/projects/workspace-gamma/agent-transcripts/cursor-review');
  const cursorTermDir = join(home, '.cursor/projects/workspace-gamma/terminals');
  const dshDir = join(home, '.dsh/sessions/--workspace-delta--/session-dsh-review');
  mkdirSync(sessions, { recursive: true });
  mkdirSync(conversations, { recursive: true });
  mkdirSync(cursorDir, { recursive: true });
  mkdirSync(cursorTermDir, { recursive: true });
  mkdirSync(dshDir, { recursive: true });
  writeFileSync(join(conversations, 'metadata.db'), '');
  writeFileSync(join(cursorTermDir, '1.txt'), '---\ncwd: "/workspace/gamma"\n---\n');
  writeFileSync(join(cursorDir, 'cursor-review.jsonl'), [
    { role: 'user', message: { content: [{ type: 'text', text: '<user_query>\nInspect Cursor rollout\n</user_query>' }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: 'Completed cursor-review' }] } },
    { type: 'turn_ended', status: 'success' },
  ].map(row => JSON.stringify(row)).join('\n'));
  writeFileSync(join(dshDir, 'session.v4.jsonl.zstd'), zstdCompressSync([
    { type: 'session', version: 4, id: 'session-dsh-review', cwd: '/workspace/delta', createdAt: Date.now(), delegationDepth: 0, isSeeded: false, agentPreset: 'standard' },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect DSH transcript' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Completed dsh-review' }] } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n'));
  for (const [id, project, message] of [
    ['alpha-design', 'alpha', 'Design the alpha pipeline'],
    ['alpha-test', 'alpha', 'Verify the alpha pipeline'],
    ['beta-review', 'beta', 'Review beta'],
    ['fixture-simulation', 'risk', 'Previously imported simulation'],
  ]) {
    writeFileSync(join(sessions, `rollout-2026-01-01T00-00-00-${id}.jsonl`), [
      { type: 'session_meta', payload: { id, cwd: project === 'risk' ? join(home, 'workspace/risk') : '/workspace/' + project } },
      { type: 'event_msg', payload: { type: 'user_message', message } },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'Completed ' + id } },
      ...(id === 'alpha-design' ? [
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'design-start' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'Refine alpha design' } },
        { type: 'event_msg', payload: { type: 'agent_message', message: 'Refined' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'design-end' } },
      ] : []),
    ].map(row => JSON.stringify(row)).join('\n'));
  }
}

function seed({ store, eventBus }, home) {
  const cwd = join(home, 'workspace/risk');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'chart #1%.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 100">' +
    '<rect width="180" height="100" fill="#eeeeff"/><path d="M15 80 L60 42 L90 60 L165 18" stroke="#5157d7" stroke-width="5" fill="none"/></svg>');
  writeFileSync(join(cwd, 'invalid.png'), 'not an image');
  writeFileSync(join(cwd, 'trials#1.csv'), 'trial,value');
  writeFileSync(join(cwd, 'a%41.txt'), 'literal percent');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src/risk.rs'), 'pub fn check() {}\n');
  const outsideArchive = join(home, 'outside-export.tar.gz');
  writeFileSync(outsideArchive, 'archive-bytes');
  const goal = title => store.createGoal({ title, cwd, description: 'Review exposure limits.' });
  const main = goal('Portfolio risk review');
  const target = goal('Next release');
  const archive = goal('Completed release');
  store.updateGoal(main.id, { pinned: true });
  store.updateGoal(archive.id, { archived: true });
  const task = (g, title) => store.createTask({ goalId: g.id, title });
  const research = task(main, 'Risk analysis');
  const delivery = task(main, 'Release checks');
  task(target, 'Backlog');
  const destination = task(target, 'Implementation');
  task(archive, 'Results');

  const point = (title, group = research, parent) => store.createPoint({
    goalId: main.id, taskId: group.id, title, prompt: `Review ${title} and report any risks.`,
    dependsOn: parent ? [parent.id] : [],
  }).point;
  const rich = point('Exposure limits and scenario analysis');
  const interrupted = point('Recover exposure snapshot');
  const stale = point('Recompute hedges', research, rich);
  const gate = point('Approve risk budget', delivery);
  const session = point('Inspect simulation log', delivery);
  const now = new Date().toISOString();
  const conclusion = (summary, artifacts = []) => ({ summary, highlights: [], artifacts, source: 'agent_commit', updatedAt: now });
  store.updatePoint(rich.id, {
    status: 'done',
    conclusion: { ...conclusion([
      '## Position limits', '', '- **Review** `exposure` before [release](./release).', '',
      '| Metric | Value |', '|---|---:|', '| Exposure | 42 |', '',
      'Size \\(q\\) and $x^2$. Replace ~~old~~ rules in [risk.rs](./src/risk.rs).', '',
      '\\[q+B\\le Q\\]', '', '$$a+b=c$$', '', '```text', '\\(not_math\\)', '```',
    ].join('\n'), ['exposure.csv']), highlights: ['exposure'] },
  });
  store.updatePoint(stale.id, {
    harness: 'cursor', status: 'stale', staleReason: 'Exposure limits changed', conclusion: conclusion('Previous hedge ratio: 0.8', [outsideArchive]),
  });
  let parent = gate;
  let asking;
  for (const title of ['Stress test', 'Rebalance', 'Reconcile', 'Validate', 'Publish', 'Monitor']) {
    parent = point(title, delivery, parent);
    if (title === 'Validate') asking = parent;
  }
  const previousDecision = 'Publish the notes? → 拍板决定：Publish today';
  store.updatePoint(point('Sign off notes', delivery).id, {
    status: 'needs_human', staleReason: '上游节点「Draft」提交了新结论 (v3)',
    conclusion: { ...conclusion('Notes drafted.\n\n' + previousDecision), source: 'human_edit', highlights: ['Notes', previousDecision] },
    pendingQuestion: { question: 'Publish the notes?', options: [], askedAt: now, answeredAt: now, answer: 'Publish today' },
  });
  // An edited future gate with unfinished inputs must not count as pausing auto-advance.
  store.updatePoint(parent.id, {
    prompt: 'Review the updated monitoring plan', bumpVersion: true,
    status: 'needs_human', pendingQuestion: { question: 'Keep monitoring?', options: [], askedAt: now },
  });

  let runNumber = 0;
  const run = (p, nativeSessionId, mode = 'fresh') => store.createRun({
    goalId: p.goalId, pointId: p.id, harness: p.harness, mode, model: 'default',
    sessionStrategy: mode === 'resume' ? 'resume_self' : null,
    nativeSessionId, compiledPrompt: p.prompt, eventsPath: join(store.runsDir, p.id, `${++runNumber}.jsonl`),
  });
  if (requested.has('streamed reply after answer')) {
    const goal = store.createGoal({ title: 'Streaming', cwd: store.dataDir });
    const step = store.createPoint({
      goalId: goal.id, taskId: task(goal, 'Review').id, title: 'Budget check', prompt: 'Check limits', harness: 'agy',
    }).point;
    const prior = run(step, null);
    store.updateRun(prior.id, { status: 'done', endedAt: now });
    store.updatePointRuntime(step.id, { lastRunId: prior.id });
    store.updatePoint(step.id, {
      status: 'needs_human',
      pendingQuestion: { question: 'Proceed?', options: ['Approve'], askedAt: now, runId: prior.id },
    });
  }
  let earlyCommitPointId = null;
  let earlyCommitGoalId = null;
  if (requested.has('early commit stays running')) {
    const liveGoal = store.createGoal({ title: 'Early commit live', cwd: store.dataDir });
    const liveStep = store.createPoint({
      goalId: liveGoal.id, taskId: task(liveGoal, 'Delivery').id,
      title: 'Early commit live check', prompt: 'EARLY_COMMIT_LIVE_CHECK', harness: 'agy',
    }).point;
    earlyCommitGoalId = liveGoal.id;
    earlyCommitPointId = liveStep.id;
  }
  let commitFinalPointId = null;
  if (requested.has('commit final reply')) {
    const commitGoal = store.createGoal({ title: 'Commit reply check', cwd });
    const commitStep = store.createPoint({
      goalId: commitGoal.id, taskId: task(commitGoal, 'Delivery').id,
      title: 'Deploy with structured commit', prompt: 'Deploy service and report verification.', harness: 'agy',
    }).point;
    commitFinalPointId = commitStep.id;
    const commitRun = run(commitStep, 'fixture-commit-reply');
    const commitSummary = 'Compact commit summary for downstream L0 card.';
    const commitAt = new Date(Date.parse(commitRun.startedAt) + 50).toISOString();
    const endedAt = new Date(Date.parse(commitRun.startedAt) + 100).toISOString();
    const fullReply = [
      'Full post-commit deployment report opening paragraph.',
      '',
      'Detail block: ' + 'verified-section-entry '.repeat(240),
      '',
      'Final verified marker: COMMIT_REPLY_TAIL_COMPLETE_5200',
    ].join('\n');
    eventBus.appendSessionEvent(commitRun.eventsPath, {
      timestamp: commitRun.startedAt, kind: 'message', status: 'ok', title: 'Antigravity',
      text: 'PRE_COMMIT_INTERMEDIATE_CHATTER',
    });
    eventBus.appendSessionEvent(commitRun.eventsPath, {
      timestamp: commitAt, kind: 'graph_op', status: 'ok', title: COMMIT_GRAPH_OP_TITLE,
      text: commitSummary,
    });
    eventBus.appendSessionEvent(commitRun.eventsPath, {
      timestamp: endedAt, kind: 'message', status: 'ok', title: 'Antigravity',
      text: fullReply,
    });
    store.updateRun(commitRun.id, { status: 'done', endedAt });
    // Start as stale so earlier global-inbox recent-completion counts stay untouched; the scenario promotes it to done.
    store.updatePointRuntime(commitStep.id, {
      status: 'stale',
      staleReason: 'Waiting for scenario check',
      lastRunId: commitRun.id,
      nativeSessionId: commitRun.nativeSessionId,
      conclusion: {
        summary: commitSummary,
        artifacts: ['src/risk.rs'],
        highlights: ['Verified rollout'],
        updatedAt: commitAt,
        source: 'agent_commit',
      },
    });
  }
  // A worker's question can be answered even while an input is unfinished.
  const askingRun = run(asking, null);
  store.updateRun(askingRun.id, { status: 'done', endedAt: now });
  store.updatePointRuntime(asking.id, { lastRunId: askingRun.id });
  store.updatePoint(asking.id, {
    status: 'needs_human', pendingQuestion: { question: 'Skip the slow checks?', options: [], askedAt: now, runId: askingRun.id },
  });
  const question = run(gate, 'fixture-question');
  store.updatePoint(gate.id, {
    status: 'needs_human',
    pendingQuestion: { question: 'Approve the revised risk budget?', options: ['Approve', 'Revise'], askedAt: now, runId: question.id },
  });
  store.updateRun(question.id, { status: 'done', endedAt: now });
  store.updatePointRuntime(gate.id, { lastRunId: question.id, nativeSessionId: question.nativeSessionId });
  const orphan = run(interrupted, 'fixture-interrupted');
  store.updatePointRuntime(interrupted.id, {
    status: 'running', lastRunId: orphan.id, activeRunId: orphan.id, nativeSessionId: orphan.nativeSessionId,
  });
  assert.deepEqual(store.reconcileOrphanedRuns(), [orphan.id]);

  const review = run(rich, null);
  const { point: spawned } = store.createPoint({
    goalId: main.id, taskId: research.id, title: 'Verify revised limits', prompt: 'Check the revised limits.',
    spawnedByRunId: review.id, dependsOn: [rich.id], lockedByHuman: true,
  });
  eventBus.appendSessionEvent(review.eventsPath, {
    timestamp: now, kind: 'graph_op', status: 'ok', title: 'Agent 派生新节点 (spawn-point)',
    text: spawned.title, targetPointId: spawned.id,
  });
  store.updateRun(review.id, { status: 'done', endedAt: now });
  store.updatePointRuntime(rich.id, { lastRunId: review.id });

  const { point: blocked } = store.createPoint({
    goalId: main.id, taskId: research.id, title: 'Revise assumptions', prompt: 'Check inputs.',
    dependsOn: [rich.id, gate.id, spawned.id],
  });
  store.updatePoint(blocked.id, { status: 'stale', staleReason: 'Inputs changed' });
  const failed = point('Load market history');
  store.updatePoint(failed.id, { model: 'sample-'.repeat(10) });
  const failedRun = run(failed, null);
  store.updateRun(failedRun.id, { status: 'failed', endedAt: now, error: '\nData file missing\nStack details' });
  store.updatePointRuntime(failed.id, {
    status: 'failed', lastRunId: failedRun.id, conclusion: conclusion('Obsolete result'),
  });

  const history = [
    ['claude', 'fixture-claude', 'claude --resume fixture-claude'],
    ['agy', 'fixture-agy', 'agy --conversation fixture-agy'],
    ['cursor', '00000000-1111-4222-8333-444444444444', 'cursor-agent --resume 00000000-1111-4222-8333-444444444444'],
    ['dsh', 'fixture-dsh', null],
    ['codex', null, null],
    ['codex', '--last', null],
    ['cursor', 'chat; echo unexpected', null],
  ].map(([harness, id, expected]) => {
    const record = run({ ...session, harness }, id);
    store.updateRun(record.id, { status: 'done', endedAt: now });
    return [record.id, expected];
  });
  const prior = run({ ...session, prompt: 'Run simulation and summarize progress' }, 'fixture-simulation');
  const longReply = '[Docs](https://example.org/guide) http://a.test **Checkpoint** `https://code.test` ' +
    'https://example.org/' + 'b'.repeat(200) + ' ' + '\n\n![Trend](chart%20%231%25.svg) ![Invalid](invalid.png)\n\n' +
    '[Results](trials%231.csv#L10) · [Notes](a%2541.txt) · [Export](' + outsideArchive + ') · ![External](https://example.org/chart.png) ![Skipped](data:image/png;base64,AA) [unsafe](javascript:alert)\n\n' + 'a'.repeat(4200);
  eventBus.appendSessionEvent(prior.eventsPath, {
    timestamp: now, kind: 'user', title: '指令', text: 'Run simulation and summarize progress',
  });
  eventBus.appendSessionEvent(prior.eventsPath, {
    timestamp: now, kind: 'tool_call', title: 'run_sim', toolName: 'run_sim', text: '--trials 200', status: 'ok',
  });
  eventBus.appendSessionEvent(prior.eventsPath, {
    timestamp: now, kind: 'message', title: 'Simulation checkpoint', text: longReply, raw: { stage: 'checkpoint' },
  });
  store.updateRun(prior.id, { status: 'interrupted', endedAt: now });
  const trace = run(session, prior.nativeSessionId, 'resume');
  const size = 25 * 1024;
  for (let i = 0; i < 205; i++) {
    eventBus.appendSessionEvent(trace.eventsPath, {
      timestamp: now, status: i === 0 ? 'error' : 'ok',
      ...(i === 204
        ? { kind: 'tool_result', title: 'Simulation output', text: 'x'.repeat(size), raw: { bytes: size } }
        : { kind: 'message', title: 'Simulation', text: `Checked trial ${i + 1}` }),
    });
  }
  store.updateRun(trace.id, { status: 'done', endedAt: now,
    usage: { inputTokens: 1234567, outputTokens: 9821, cachedInputTokens: 555555, contextTokens: 46231, contextWindow: 258400, costUsd: 1.23 } });
  store.updatePointRuntime(session.id, {
    status: 'done', lastRunId: trace.id, nativeSessionId: trace.nativeSessionId,
    conclusion: {
      ...conclusion('Trials complete'), highlights: ['No limit breaches'],
      artifacts: ['chart #1%.svg', 'trials#1.csv', 'a%41.txt', 'PR #12', 'https://example.org/notes'],
    },
  });
  return {
    target, archive, destination, rich, spawned, interrupted, failed, stale, blocked, gate, session, research, delivery, outsideArchive,
    commitFinalPointId, earlyCommitGoalId, earlyCommitPointId,
    // The last three Points of the first Task, for splitting it.
    tail: store.listPoints(main.id).filter(p => p.taskId === research.id).slice(-3),
    questionId: store.getGoalGraphSnapshot(main.id, []).points.find(p => p.id === gate.id).questionId,
    priorRunId: prior.id,
    history, size, count: store.listPoints(main.id).length,
  };
}

async function connect(browser, profile, report) {
  const file = join(profile, 'DevToolsActivePort');
  let url;
  // A cold CI runner can take over 15 seconds to start Chrome.
  for (const deadline = Date.now() + 60_000; Date.now() < deadline && !url;) {
    if (browser.exitCode !== null || browser.signalCode) {
      throw new Error(`Chrome exited before CDP startup (${browser.signalCode ?? browser.exitCode}). Check CHROME_PATH and host permissions.`);
    }
    let port;
    try {
      port = Number(readFileSync(file, 'utf8').split('\n')[0]);
    } catch (error) {
      // On Windows the file can already exist but still be locked by Chrome.
      if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
    }
    if (port) {
      try {
        const response = await fetch(`http://${host}:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
        url = (await response.json()).find(page => page.type === 'page')?.webSocketDebuggerUrl;
      } catch { /* Chrome can open its port before it answers. Try again. */ }
    }
    if (!url) await sleep(100);
  }
  assert(url, 'Timed out waiting for Chrome DevTools. Check CHROME_PATH and headless Chrome support.');
  const ws = new WebSocket(url);
  await once(ws, 'open', { signal: AbortSignal.timeout(10_000) });
  const pending = new Map();
  // A scenario that means the server to refuse one request says so first: console.debug('refusal expected', status, url).
  const refusals = [];
  const refused = [];
  let load;
  let seq = 0;
  ws.onmessage = ({ data }) => {
    const { id, method, params, result, error } = JSON.parse(data);
    if (id) {
      const reply = pending.get(id);
      pending.delete(id);
      if (error) reply.reject(new Error(error.message));
      else reply.resolve(result);
    } else if (method === 'Page.loadEventFired') {
      load?.resolve();
    } else if (method === 'Runtime.exceptionThrown') {
      report('pageerror: ' + (params.exceptionDetails.exception?.description ?? params.exceptionDetails.text));
    } else if (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(params.type)) {
      report('console.error: ' + params.args.map(arg => arg.value ?? arg.description).join(' '));
    } else if (method === 'Runtime.consoleAPICalled' && params.args[0]?.value === 'refusal expected') {
      refusals.push(`HTTP ${params.args[1].value} ${params.args[2].value}`);
    } else if (method === 'Network.responseReceived' && params.response.status >= 400) {
      const refusal = refusals.indexOf(`HTTP ${params.response.status} ${params.response.url}`);
      if (refusal < 0) report(`HTTP ${params.response.status} ${params.response.url}`);
      else refused.push(...refusals.splice(refusal, 1).map(() => params.response.url));
    } else if (method === 'Network.loadingFailed' && !params.canceled) {
      report(`Network: ${params.type} ${params.errorText}`);
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
      // Chrome logs the refusal too.
      const logged = params.entry.source === 'network' ? refused.indexOf(params.entry.url) : -1;
      if (logged < 0) report('Chrome: ' + params.entry.text);
      else refused.splice(logged, 1);
    }
  };
  ws.onclose = () => {
    for (const reply of pending.values()) reply.reject(new Error('Chrome disconnected'));
  };
  async function send(method, params = {}) {
    if (ws.readyState !== WebSocket.OPEN) throw new Error('Chrome disconnected');
    const id = ++seq;
    const reply = Promise.withResolvers();
    pending.set(id, reply);
    ws.send(JSON.stringify({ id, method, params }));
    const timer = setTimeout(() => reply.reject(new Error('CDP timeout: ' + method)), 180_000);
    try {
      return await reply.promise;
    } finally {
      clearTimeout(timer);
    }
  }
  async function navigate(url) {
    load = Promise.withResolvers();
    const timer = setTimeout(() => load.reject(new Error('Page load timed out')), 15_000);
    try {
      const [navigation] = await Promise.all([url ? send('Page.navigate', { url }) : send('Page.reload'), load.promise]);
      if (navigation.errorText) throw new Error(navigation.errorText);
    } finally {
      clearTimeout(timer);
      load = undefined;
    }
  }
  for (const domain of ['Page', 'Runtime', 'Network', 'Log']) await send(domain + '.enable');
  return { send, navigate, ws };
}

async function inspectLanguage(browserDefault) {
  const $ = selector => document.querySelector(selector);
  const wait = async condition => {
    for (let i = 0; i < 200; i++) {
      if (condition()) return;
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    throw new Error('Language check timed out: ' + condition);
  };
  await wait(() => document.querySelectorAll('.tf-node-card').length === 4);
  const picker = $('.tf-language');
  if (picker?.value !== 'auto' || document.documentElement.lang !== browserDefault) {
    throw new Error('Expected browser language: ' + browserDefault);
  }
  const overlayNav = innerWidth < 1200;
  if (overlayNav) {
    $('.tf-topbar .tf-mobile-only').click();
    await wait(() => Math.abs($('.tf-sidebar').getBoundingClientRect().left) < 0.5);
    // With reduced motion, inherited visibility can settle after the sidebar reaches x=0.
    await wait(() => getComputedStyle(picker).visibility === 'visible');
  }
  const icon = picker.previousElementSibling.getBoundingClientRect();
  if (document.elementFromPoint(icon.x + icon.width / 2, icon.y + icon.height / 2) !== picker) {
    throw new Error('The language icon must open the picker directly');
  }
  if (overlayNav) {
    $('.tf-sidebar .tf-mobile-only').click();
    await wait(() => $('.tf-sidebar').getBoundingClientRect().right <= 0);
  }
  async function choose(value, expected) {
    picker.value = value;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(() => document.documentElement.lang === expected);
  }
  await choose('en', 'en');
  if (!$('[aria-label="New goal"]') || !$('.tf-next-step').innerText.includes('Make a choice') ||
      /\p{Script=Han}/u.test($('.tf-main').innerText)) throw new Error('Starter not in English');
  const background = $('.tf-goal-title').title.split('\n')[1];
  if (!background || /\p{Script=Han}/u.test(background)) throw new Error('Starter background not in English');
  $('.tf-next-step button').click();
  await wait(() => $('.tf-drawer')?.innerText.includes('Complete multiple tasks'));
  if (/\p{Script=Han}/u.test($('.tf-drawer').innerText) || $('#drawer-prompt').checkVisibility()) {
    throw new Error('Expected a translated starter brief with the original available on request');
  }
  const input = $('.tf-drawer form textarea');
  $('.tf-drawer form button').click();
  await wait(() => input.value === 'Complete multiple tasks');
  await choose('zh-CN', 'zh-CN');
  if (!$('[aria-label="新建目标"]') || input.value !== 'Complete multiple tasks' || !input.isConnected) {
    throw new Error('Switching language must preserve the decision draft');
  }
  await choose('auto', browserDefault);
  await choose('en', 'en');
  const save = [...document.querySelectorAll('.tf-drawer form button')].find(b => b.innerText === 'Save decision');
  if (!save.matches('[type="submit"].tf-btn-primary') || $('.tf-point-actions .tf-btn-primary')) {
    throw new Error('The starter must prioritize saving the decision, not running AI');
  }
  const question = $('.tf-decision-question').textContent;
  save.click();
  await wait(() => $('.tf-graph-actions').textContent.includes('Run ready (2)'));
  await wait(() => [...document.querySelectorAll('.tf-toast')].some(el => el.innerText.includes('Auto-advance is off')));
  const saved = $('.tf-drawer-body > .tf-saved-decision')?.innerText;
  if (!saved?.includes(question) || !saved.includes('Complete multiple tasks')) {
    throw new Error('Saving a decision should show the question and answer in place of the form');
  }
  if (/\p{Script=Han}/u.test($('.tf-main').innerText)) throw new Error('Untranslated starter decision');
  await choose('zh-CN', 'zh-CN');
}

// Node reads the names without a DOM. Chrome runs the same registry against the seeded page.
function createPageChecks(fixture, width, height) {
  const scenarios = new Map();
  const $ = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const find = (selector, text = '') => all(selector).find(el => el.textContent.includes(text));
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const problems = [];
  const states = [];
  const layout = [];
  let state = 'startup';
  function check(ok, message) {
    if (!ok) problems.push(`${state}: ${message}`);
  }
  // Scenarios set window.confirm to the person's answer. The app itself asks in its own dialog, answered here.
  // Node also calls this function, only to list the scenario names.
  if (globalThis.document) new MutationObserver(() => {
    const dialog = $('.tf-confirm[open]');
    if (!dialog || String(window.confirm).includes('[native code]')) return;
    const text = [...dialog.querySelectorAll('h2, p')].map(el => el.textContent).join('\n');
    dialog.querySelector(window.confirm(text) ? '.tf-btn-primary' : '.tf-btn').click();
  }).observe(document.body, { childList: true });
  async function wait(condition, description) {
    const deadline = performance.now() + 5000;
    while (!condition()) {
      if (performance.now() > deadline) throw new Error('Timed out waiting for ' + description);
      await frame();
    }
  }
  // Nothing replays what happens while an event stream is closed. Every stream the page opens from here on stays shut
  // until the returned function is called, so a page that reopens its stream at this point loses those events.
  function holdStreams() {
    const { EventSource } = window;
    const held = [];
    window.EventSource = class {
      listeners = [];
      constructor(url) {
        held.push(() => {
          if (this.closed) return;
          this.source = Object.assign(new EventSource(url), { onopen: this.onopen, onmessage: this.onmessage, onerror: this.onerror });
          for (const args of this.listeners) this.source.addEventListener(...args);
        });
      }
      addEventListener(...args) { this.listeners.push(args); }
      close() { this.closed = true; this.source?.close(); }
    };
    return () => { window.EventSource = EventSource; for (const open of held) open(); };
  }
  async function click(selector, text) {
    const element = () => find(selector, text);
    await wait(() => element() && !element().disabled, `${selector} ${text ?? ''}`);
    const el = element();
    if (!el.closest('.tf-canvas-viewport')) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    el.click();
    await frame();
  }
  function choose(selector, value) {
    const el = $(selector);
    if (!el || el.disabled || ![...el.options].some(option => option.value === value)) {
      throw new Error(`Missing option in ${selector}: ${value}`);
    }
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function setVal(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function visible(el) {
    if (!el?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0;
  }
  function checkTarget(el) {
    const rect = el.getBoundingClientRect();
    check(rect.height >= 32 && el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
      describe(el) + ' too small or covered: ' + JSON.stringify(rect));
  }
  function describe(el) {
    const label = el.getAttribute('aria-label') || el.title || el.placeholder || el.textContent.trim().slice(0, 45);
    return `${el.localName}${el.classList.length ? '.' + [...el.classList].join('.') : ''} "${label}"`;
  }
  async function audit(name, ready = () => true) {
    state = name;
    await wait(ready, name);
    await document.fonts.ready;
    await frame();
    await frame();
    states.push(name);
    const page = document.documentElement.scrollWidth;
    check(page <= innerWidth + 1, `html scrollWidth=${page}, innerWidth=${innerWidth}`);
    for (const el of all('.tf-btn:not(.tf-node-card), .tf-import button')) {
      if (!visible(el)) continue;
      const height = el.getBoundingClientRect().height;
      if (height > 44 || getComputedStyle(el).whiteSpace !== 'nowrap' ||
          el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) {
        check(false, `${describe(el)} height=${height}, scroll=${el.scrollWidth}x${el.scrollHeight}, client=${el.clientWidth}x${el.clientHeight}`);
      }
    }
    for (const el of all('.tf-import, .tf-import *:not(input, option, .tf-clamp-1)')) {
      if (el.clientWidth && el.scrollWidth > el.clientWidth + 1) {
        check(false, `${describe(el)} horizontal overflow=${el.scrollWidth - el.clientWidth}px`);
      }
    }
    for (const box of all('.tf-drawer, .tf-sidebar, .tf-import, .tf-create-dock')) {
      if (!visible(box)) continue;
      const { left, right } = box.getBoundingClientRect();
      for (const el of box.querySelectorAll('button, input, textarea, select, a, summary, [role="button"]')) {
        if (!visible(el) || el.closest('.tf-md-table-wrap, .tf-md-pre, .katex-display')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.left < left - 1 || rect.right > right + 1) {
          check(false, `.${box.className} ${describe(el)} bounds=${rect.left}..${rect.right}, container=${left}..${right}`);
        }
      }
    }
    for (const alert of all('.tf-toast[data-tone="error"], .tf-drawer [role="alert"], .tf-import [role="alert"]')) {
      if (visible(alert)) check(false, `${describe(alert)}: ${alert.innerText}`);
    }
  }

  const linkWarning = () => find('.tf-toast', '链接指向的目标或点已不存在');
  const nav = '.tf-sidebar';
  const action = label => `${nav} button[aria-label="${label}"]`;
  const modal = '.tf-modal-backdrop';
  const mobile = width <= 900;
  const splitView = width >= 780;
  const overlayNav = width < 1200;
  async function openSidebar() {
    if (!overlayNav || $(nav).dataset.open === 'true') return;
    await click('.tf-topbar .tf-mobile-only');
    await wait(() => Math.abs($(nav).getBoundingClientRect().left) < 0.5, 'mobile sidebar open');
  }
  async function closeSidebar() {
    if (!overlayNav) return;
    if ($(nav).dataset.open === 'true') await click(nav + ' .tf-mobile-only');
    await wait(() => $(nav).getBoundingClientRect().right <= 0, 'mobile sidebar closed');
  }
  async function goal(title) {
    await openSidebar();
    await click(`${nav} button[title="${title}"]`);
    await closeSidebar();
  }
  const closeDrawer = () => click('[aria-label="关闭探索点面板"]');
  async function scenario(name, run) {
    state = name;
    try {
      await run();
    } catch (error) {
      check(false, `${name}: ${error.message}`);
      // A broken panel should not prevent auditing unrelated views.
      $(modal + ' [aria-label="关闭窗口"]')?.click();
      $('.tf-create-dock [aria-label="关闭窗口"]')?.click();
      $('.tf-confirm[open] .tf-btn-primary')?.click();
      $('[aria-label="关闭探索点面板"]')?.click();
      if (overlayNav) $('[aria-label="关闭侧边栏"]')?.click();
      await frame();
    }
  }
  const cards = () => all('.tf-node-card').length;
  const settled = async () => {
    for (let i = 0; i < 10; i++) {
      const running = $('.tf-canvas-viewport > div')?.getAnimations() ?? [];
      if (!running.length) break;
      await Promise.allSettled(running.map(a => a.finished));
    }
  };
  async function reachable(el) {
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    await frame();
    const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
    const hit = [left + 3, right - 3, left + width / 2].every(x =>
      el.contains(document.elementFromPoint(x, top + height / 2)));
    check(hit && width > 6 && height >= 24 && !el.disabled,
      `${describe(el)} unreachable at x=${left}..${right}, y=${top}..${bottom}`);
  }
  const fitAll = ['.tf-canvas-tools button', '适配'];
  const reset = ['.tf-canvas-tools button', '重置'];
  function zoom() {
    const card = $('.tf-node-card');
    return Number((100 * card.getBoundingClientRect().width / card.offsetWidth).toFixed(2));
  }
  scenarios.set('canvas', async () => {
    await audit('initial graph', () => cards() === fixture.count && !!find(...fitAll) && !!find(...reset));
    check(innerWidth === width && innerHeight === height, `unexpected viewport ${innerWidth}x${innerHeight}`);
    const world = () => $('.tf-canvas-viewport > div');
    const initial = zoom();
    check(initial >= 85, `canvas zoom=${initial}% (expected >=85%)`);
    check(world().dataset.far === 'false' && world().style.willChange === 'transform',
      `expected readable canvas willChange="transform", got far=${world().dataset.far} willChange=${JSON.stringify(world().style.willChange)}`);
    await click(...fitAll);
    await audit('overview');
    check(zoom() < 80 && zoom() < initial, `canvas zoom=${zoom()}% after overview, initial=${initial}%`);
    check(world().dataset.far === 'true' && world().style.willChange === '',
      `expected zoomed-out canvas to release will-change, got far=${world().dataset.far} willChange=${JSON.stringify(world().style.willChange)}`);
    const [firstCard, secondCard] = all('.tf-node-card');
    const edgePath = $('.tf-canvas-viewport svg[style*="z-index: 2"] path');
    check(getComputedStyle(firstCard).transitionDuration === '0s',
      `expected zoomed-out card transitions disabled, got ${getComputedStyle(firstCard).transitionDuration}`);
    check(!edgePath || getComputedStyle(edgePath).transitionDuration === '0s',
      `expected edge paths without opacity transition, got ${edgePath && getComputedStyle(edgePath).transitionDuration}`);
    firstCard.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await frame();
    check(all('.tf-node-card[data-dimmed="true"]').length > 0, 'hovering zoomed-out card should dim unrelated cards');
    firstCard.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: $('.tf-canvas-viewport') }));
    await frame();
    check(all('.tf-node-card[data-dimmed="true"]').length > 0,
      'crossing a narrow gap between zoomed-out cards should not immediately flash the whole canvas un-dimmed');
    secondCard.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await frame();
    check(secondCard.dataset.dimmed === 'false', 'moving to a second card should transfer hover focus immediately');
    secondCard.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: $('.tf-canvas-viewport') }));
    await wait(() => all('.tf-node-card[data-dimmed="true"]').length === 0, 'hover dimming should clear after leaving cards');
    await click(...reset);
    await audit('readable graph');
    check(zoom() >= 85, `canvas zoom=${zoom}% after restoring readable mode`);
    check(world().dataset.far === 'false' && world().style.willChange === 'transform',
      `expected readable canvas to restore willChange="transform", got far=${world().dataset.far} willChange=${JSON.stringify(world().style.willChange)}`);
  });

  scenarios.set('canvas position per goal', async () => {
    const main = $(nav + ' button[aria-current="true"]').title;
    const transform = () => $('.tf-canvas-viewport > div').style.transform;
    const visit = async title => {
      await goal(title);
      await audit('canvas: ' + title, () => title === main
        ? cards() === fixture.count
        : !!find('.tf-workspace-body', 'Backlog'));
    };
    const initial = transform();
    await click('[aria-label="放大画布"]');
    const zoomed = transform();
    check(zoomed !== initial, 'zoom button did not change the canvas');
    $('.tf-canvas-viewport').dispatchEvent(new WheelEvent('wheel', { deltaX: 73, deltaY: 41 }));
    await frame();
    const first = transform();
    check(first !== zoomed, 'wheel did not pan the canvas');
    await visit(fixture.target.title);
    check(transform() !== first, 'new goal inherited the previous viewport');
    await click('[aria-label="缩小画布"]');
    const second = transform();
    await visit(main);
    check(transform() === first, `expected ${first}, got ${transform()}`);
    await visit(fixture.target.title);
    check(transform() === second, `expected ${second}, got ${transform()}`);
    await visit(main);
    await click(...reset);
    check(transform() === initial, `manual fit did not restore ${initial}, got ${transform()}`);
  });

  scenarios.set('goal deletion', async () => {
    await openSidebar();
    const trash = action('删除目标');
    const cancel = action('取消删除');
    const confirm = nav + ' button.tf-btn-danger';
    const selectedGoal = () => $(nav + ' button[aria-current="true"]')?.title;
    const selected = selectedGoal();
    await click(trash);
    await audit('goal delete confirmation', () => visible($(confirm)) && visible($(cancel)));
    const bounds = $(nav).getBoundingClientRect();
    const confirmRect = $(confirm).getBoundingClientRect();
    const cancelRect = $(cancel).getBoundingClientRect();
    check($(confirm).textContent.trim() === '删除' && getComputedStyle($(confirm)).whiteSpace === 'nowrap' &&
      Math.abs(confirmRect.top - cancelRect.top) <= 1 && confirmRect.right <= cancelRect.left,
      `${nav}: expected single-row delete/cancel, delete=${confirmRect.right},${confirmRect.top} cancel=${cancelRect.left},${cancelRect.top}`);
    for (const button of [$(confirm), $(cancel)]) {
      const pos = button.getBoundingClientRect();
      check(pos.left >= bounds.left && pos.right <= bounds.right && pos.top >= bounds.top && pos.bottom <= bounds.bottom &&
        button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1,
        `${nav} ${describe(button)} rect=${JSON.stringify(pos)}, sidebar=${JSON.stringify(bounds)}, scroll=${button.scrollWidth}x${button.scrollHeight}`);
    }
    await click(cancel);
    // Row actions show on hover, and for the keyboard on focus.
    $(trash)?.focus();
    await wait(() => !$(confirm) && !$(cancel) && visible($(trash)) && selectedGoal() === selected, 'goal deletion cancelled');
    await closeSidebar();
  });

  scenarios.set('live goal list sync', async () => {
    await openSidebar();
    const selectedGoal = () => $(nav + ' button[aria-current="true"]')?.title;
    const before = selectedGoal();
    check(before === 'Portfolio risk review', `expected Portfolio risk review selected before live sync, got ${before}`);

    const createdRes = await fetch('/api/goals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Live external goal', description: 'Created outside the UI' }),
    });
    check(createdRes.status === 201, `external create goal returned ${createdRes.status}`);
    const { goal: external } = await createdRes.json();
    await wait(
      () => !!$(`.tf-sidebar button[title="Live external goal"]`) && selectedGoal() === before,
      'external goal appears in sidebar via SSE without switching selection',
    );

    // The connection drops and the rename lands before the page listens again, as a change can while the page loads
    // or the server restarts. Once the stream is open the page reads what it missed.
    const resume = holdStreams();
    window.__sse.onerror();
    const updatedRes = await fetch(`/api/goals/${encodeURIComponent(external.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Live renamed goal', pinned: true }),
    });
    resume();
    check(updatedRes.status === 200, `external update goal returned ${updatedRes.status}`);
    await wait(
      () => !$(`.tf-sidebar button[title="Live external goal"]`) &&
        !!$(`.tf-sidebar button[title="Live renamed goal"]`) && selectedGoal() === before,
      'external goal rename syncs in sidebar without switching selection',
    );

    const deletedRes = await fetch(`/api/goals/${encodeURIComponent(external.id)}`, { method: 'DELETE' });
    check(deletedRes.status === 200, `external delete goal returned ${deletedRes.status}`);
    await wait(
      () => !$(`.tf-sidebar button[title="Live renamed goal"]`) && selectedGoal() === before,
      'external goal deletion removes item from sidebar without switching selection',
    );

    const tempRes = await fetch('/api/goals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Live selected goal', description: 'Will be deleted externally while selected' }),
    });
    check(tempRes.status === 201, `second external create goal returned ${tempRes.status}`);
    const { goal: tempGoal } = await tempRes.json();
    await wait(() => !!$(`.tf-sidebar button[title="Live selected goal"]`), 'second external goal appears');
    // A change right after the switch must show, even if a stream opened for the new Goal would not be listening yet.
    const reopen = holdStreams();
    try {
      await click('.tf-sidebar button[title="Live selected goal"]');
      await wait(() => selectedGoal() === 'Live selected goal' && cards() === 0, 'selected external goal');
      const pointRes = await fetch('/api/goals/' + tempGoal.id + '/points', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Added right after the switch' }),
      });
      check(pointRes.status === 201, `external create point returned ${pointRes.status}`);
      await wait(() => cards() === 1, 'a Point added right after switching Goals');
    } finally { reopen(); }
    // The new Point made the page read usage a second time. Wait, so the deletion does not race that request.
    const usage = new URL('/api/goals/' + tempGoal.id + '/usage', location.href);
    await wait(() => performance.getEntriesByName(usage.href).length > 1, 'selected goal usage loaded');
    const delSelectedRes = await fetch(`/api/goals/${encodeURIComponent(tempGoal.id)}`, { method: 'DELETE' });
    check(delSelectedRes.status === 200, `external delete selected goal returned ${delSelectedRes.status}`);
    await wait(
      () => !$(`.tf-sidebar button[title="Live selected goal"]`) &&
        selectedGoal() === before && cards() === fixture.count,
      'external deletion of selected goal falls back cleanly to remaining goal',
    );
    await closeSidebar();
  });

  scenarios.set('sidebar', async () => {
    await openSidebar();
    const { confirm } = window;
    let asked = 0;
    let leave = false;
    window.confirm = () => { asked++; return leave; };
    try {
      for (const [name, heading] of [['新建目标', '新建目标'], ['编辑目标', '目标设置']]) {
        const form = modal + `[aria-label="${heading}"] form`;
        const title = form + ' #goal-title';
        leave = false;
        await click(action(name));
        await audit(name, () => visible($(title)));
        check(document.activeElement === $(title), name + ' should start in the name field');
        check(visible($(form + ' [aria-label="在文件管理器中选择工作目录"]')), name + ': missing folder picker');
        const box = $(form).getBoundingClientRect();
        check(Math.abs(box.left + box.right - innerWidth) <= 2 && Math.abs(box.top + box.bottom - innerHeight) <= 2,
          name + ' is not centred: ' + JSON.stringify(box));
        // Untouched, it closes at once. With changes it asks, and staying keeps them.
        await click(form + ' button', '取消');
        await wait(() => !$(form), name + ' closed');
        check(asked === 0, name + ' asked about changes nobody made');
        await click(action(name));
        setVal($(title), 'Draft name');
        await click(form + ' button', '取消');
        check(asked === 1 && $(title)?.value === 'Draft name', name + ' dropped unsaved changes');
        leave = true;
        await click(form + ' button', '取消');
        await wait(() => !$(form), name + ' discarded');
        asked = 0;
      }
    } finally { window.confirm = confirm; }
    const hasHover = matchMedia('(hover: hover)').matches;
    const currentGoalRow = '.tf-nav-goal[data-current="true"]';
    const currentLeftUnpin = () => $(currentGoalRow + ' > button.tf-nav-pin-btn[aria-label="取消置顶"]');
    const currentRightPin = () => $(currentGoalRow + ' .tf-nav-actions button[aria-label="置顶"]');
    const currentRightUnpin = () => $(currentGoalRow + ' .tf-nav-actions button[aria-label="取消置顶"]');
    const checkPinnedRowLayout = () => {
      const btn = currentLeftUnpin();
      const folder = $(currentGoalRow + ' > .tf-nav-goal-icon');
      const titleBtn = $(currentGoalRow + ' > button:not(.tf-icon-btn)');
      const pinIcon = btn?.querySelector('.tf-nav-pin-icon');
      const unpinIcon = btn?.querySelector('.tf-nav-unpin-icon');
      check(visible(btn) && !btn.closest('.tf-nav-actions'), 'pinned goal should render left inline unpin button');
      check(!currentRightUnpin() && !currentRightPin(), 'pinned goal should not show a duplicate pin/unpin action on the right');
      const folderRect = folder.getBoundingClientRect();
      const pinRect = btn.getBoundingClientRect();
      const titleRect = titleBtn.getBoundingClientRect();
      check(folderRect.right <= pinRect.left + 1 && pinRect.right <= titleRect.left + 1,
        `left pin button should sit between folder icon and title: folder=${JSON.stringify(folderRect)}, pin=${JSON.stringify(pinRect)}, title=${JSON.stringify(titleRect)}`);
      if (hasHover) {
        check(Number(getComputedStyle(pinIcon).opacity) > 0.9 && Number(getComputedStyle(unpinIcon).opacity) < 0.1,
          'idle left pin button on hover devices should show Pin and hide PinOff until hovered/focused');
      } else {
        check(Number(getComputedStyle(pinIcon).opacity) < 0.1 && Number(getComputedStyle(unpinIcon).opacity) > 0.9,
          'selected pinned goal on touch devices should show PinOff directly');
      }
    };
    checkPinnedRowLayout();
    const mainTitle = $(currentGoalRow + ' > button:not(.tf-icon-btn)').title;
    await click(currentGoalRow + ' > button.tf-nav-pin-btn[aria-label="取消置顶"]');
    await audit('unpinned', () => !currentLeftUnpin() && !!currentRightPin());
    await click(action('置顶'));
    await audit('pinned', () => !!currentLeftUnpin() && !currentRightUnpin() && !currentRightPin());
    checkPinnedRowLayout();
    const target = `.tf-sidebar button[title="${fixture.target.title}"]`;
    const targetFolder = $(target).closest('.tf-nav-goal')?.querySelector('.tf-nav-goal-icon');
    const targetFolderRect = targetFolder.getBoundingClientRect();
    check($(target).contains(document.elementFromPoint(
      targetFolderRect.x + targetFolderRect.width / 2,
      targetFolderRect.y + targetFolderRect.height / 2,
    )), 'clicking the folder icon should hit the goal selection button');
    await click(target);
    await closeSidebar();
    await audit('target goal', () => $(target)?.getAttribute('aria-current') === 'true' && cards() === 0 &&
      !!find('.tf-workspace-body', 'Backlog'));
    await openSidebar();
    if (hasHover) {
      // On hover devices, unpinning an unselected pinned goal via its left pin icon keeps selection intact.
      await click(action('取消置顶'));
      await wait(() => !$(action('取消置顶')), 'unselected pinned goal unpinned via left pin icon');
      check($(target)?.getAttribute('aria-current') === 'true', 'unpinning another goal must not switch selection');
      await click(`.tf-sidebar button[title="${mainTitle}"]`);
      await openSidebar();
      await wait(() => $(`.tf-sidebar button[title="${mainTitle}"]`)?.getAttribute('aria-current') === 'true', 'selected main to restore pin');
      await click(action('置顶'));
      await wait(() => !!currentLeftUnpin(), 'restored main pin');
      await click(target);
      await openSidebar();
      await wait(() => $(target)?.getAttribute('aria-current') === 'true', 'reselected target before archive');
    } else {
      // On touch devices, an unselected pinned goal shows a passive Pin icon and taps pass through to select it.
      const mainBtn = $(`.tf-sidebar button[title="${mainTitle}"]`);
      const mainPin = mainBtn.closest('.tf-nav-goal')?.querySelector('.tf-nav-pin-btn');
      const mainPinRect = mainPin.getBoundingClientRect();
      await wait(
        () => Number(getComputedStyle(mainPin.querySelector('.tf-nav-pin-icon')).opacity) > 0.9 &&
          Number(getComputedStyle(mainPin.querySelector('.tf-nav-unpin-icon')).opacity) < 0.1,
        'unselected pinned goal on touch devices should keep passive Pin icon',
      );
      check(mainBtn.contains(document.elementFromPoint(
        mainPinRect.x + mainPinRect.width / 2,
        mainPinRect.y + mainPinRect.height / 2,
      )), 'tapping an unselected pinned goal pin area on touch should hit the goal selection button');
    }
    await click(action('归档'));
    await audit('archived', () => !!find('.tf-sidebar button', '已归档 (2)') && cards() === fixture.count);
    await click('.tf-sidebar button', '已归档 (2)');
    await audit('archive expanded', () => all(action('取消归档')).length === 2);
    await click(target + ' + button[aria-label="取消归档"]');
    await audit('unarchived', () => !!find('.tf-sidebar button', '已归档 (1)') && !!$(target));
    check(!find('.tf-sidebar button', '默认思考强度'), 'sidebar top should not show an inline effort accordion');
    const settingsBtn = $('.tf-sidebar button[aria-label="打开设置"]');
    const importBtn = find('.tf-sidebar button', '导入原生 Session');
    check(visible(settingsBtn) && visible(importBtn), 'bottom-left settings and import buttons should be visible');
    const sRect = settingsBtn.getBoundingClientRect();
    const iRect = importBtn.getBoundingClientRect();
    check(Math.abs(sRect.left - iRect.left) <= 1 && sRect.top >= iRect.bottom,
      `settings button should sit below the import button: settings=${JSON.stringify(sRect)}, import=${JSON.stringify(iRect)}`);
    await closeSidebar();
  });

  scenarios.set('permission changes while creating a point', async () => {
    await click('.tf-viewbar button', '新建点');
    const picker = $('#cp-harness');
    check(picker?.options.length === 1 && picker.value === 'codex',
      `only Codex is ready; found ${picker?.options.length} choices`);
    const cp = '.tf-create-dock[aria-label="新建探索点"]';
    const dialog = modal + '[aria-label="设置"]';
    async function permission(label, count) {
      await click(cp + ' button', '本地执行器');
      await click(dialog + ' [role="tab"]', '运行');
      const buttons = dialog + ' [aria-label="执行权限"] button';
      await click(buttons, label);
      await audit(label, () => find(buttons, label)?.getAttribute('aria-pressed') === 'true');
      check(!!find(dialog + ' [role="tab"]', count) && !!find('.tf-harness-summary', count),
        label + ': settings and sidebar must show ' + count + ' without rechecking');
      await click(dialog + ' [aria-label="关闭窗口"]');
    }
    setVal($('#cp-title'), 'Permission change');
    await permission('完全权限', '2/5');
    choose('#cp-harness', 'claude');
    choose(cp + ' [aria-label="模型"]', 'alternate');
    await permission('工作区沙盒', '1/5');
    await audit('restricted selection removed', () => !$('#cp-harness option[value="claude"]') &&
      $('#cp-harness')?.value === '' && !$(cp + ' [aria-label="模型"]') &&
      $(cp + ' button[type="submit"]')?.disabled && !find(cp + ' button', '创建并运行'));
    choose('#cp-harness', 'codex');
    await audit('explicit tool reselection', () => $(cp + ' [aria-label="模型"]')?.value === 'sample' &&
      !$(cp + ' option[value="alternate"]') && !!$(cp + ' button[type="submit"]:enabled') &&
      $('#cp-title').value === 'Permission change');
    await click(cp + ' button', '取消');
    await click('.tf-confirm[open] button', '放弃草稿');
    await wait(() => !$(cp), 'permission draft closed');
  });
  scenarios.set('settings & auto-spawn quota', checkSettings);
  scenarios.set('modals', async () => {
    await click('.tf-viewbar button', '新建点');
    const cp = '.tf-create-dock[aria-label="新建探索点"]';
    await audit('create point', () => !!$(cp + ' .tf-create-dock-card') && !!$(cp + ' #cp-task option[value="__new__"]'));
    const footerLabels = (sel) => all(sel + ' form > div:last-child button').map(b => b.textContent.trim()).join('|');
    check(footerLabels(cp) === '取消|仅创建|创建并运行' &&
      $(cp + ' button[type="submit"]')?.textContent.trim() === '仅创建',
      'create modal should keep create before create-and-run with create as default submit');
    check([...$('#cp-harness').options].map(o => o.value).join(',') === 'agy,claude,codex,cursor,dsh',
      'refresh did not expose all ready harnesses in alphabetical order');
    choose(cp + ' #cp-harness', 'codex');
    choose(cp + ' .tf-point-effort', 'low');
    choose(cp + ' #cp-harness', 'cursor');
    await audit('Cursor picks the model', () => $(cp + ' [aria-label="模型"]:enabled')?.value === 'auto' &&
      !!$(cp + ' .tf-point-effort:disabled') && $(cp + ' .tf-point-effort').selectedOptions[0].text === '不可调' &&
      [...$(cp + ' [aria-label="模型"]').querySelectorAll('optgroup')].map(g => g.label).join() === 'OpenAI,Cursor 与 Grok');
    choose(cp + ' [aria-label="模型"]', 'gpt-sample');
    await audit('Cursor levels follow the model', () =>
      [...$(cp + ' .tf-point-effort').options].map(o => o.value).join() === 'none,low,high' && !!find(cp + ' button', '恢复默认'));
    choose(cp + ' #cp-harness', 'dsh');
    await audit('DSH current model', () => $(cp + ' [aria-label="模型"]:enabled')?.value === 'sample' &&
      $(cp + ' .tf-point-effort')?.value === 'max' && !find(cp + ' button', '恢复默认'));
    choose(cp + ' #cp-task', '__new__');
    await audit('create point new task', () => visible($(cp + ' input[aria-label="新任务名称"]')));
    setVal($(cp + ' input[aria-label="新任务名称"]'), 'Temp lane');
    check(!$(cp + ' #cp-title')?.placeholder.includes('留空') && !$(cp + ' #cp-prompt')?.placeholder.includes('留空'),
      'title/prompt placeholders should stay concise without fallback prose');
    setVal($(cp + ' #cp-title'), 'Temporary check');
    check(!$(cp + ' button[type="submit"]')?.disabled, 'title-only should enable creating a Point without requiring prompt');
    setVal($(cp + ' #cp-title'), '');
    setVal($(cp + ' #cp-prompt'), 'Temporary check\nVerify temporary task lifecycle.');
    check(!$(cp + ' button[type="submit"]')?.disabled, 'prompt-only should enable creating a Point without requiring title');
    await click(cp + ' [role="tab"]', '下游');
    const cpLinkSearch = $(cp + ' input[aria-label="搜索下游探索点"]');
    check(!!cpLinkSearch, 'create point modal should render downstream search input');
    setVal(cpLinkSearch, 'no-such-point-xyz');
    await wait(() => !!find(cp + ' .tf-create-dock-links', '没有匹配的探索点'), 'create point modal empty link search');
    await click(cp + ' button[aria-label="清空搜索"]');
    await wait(() => all(cp + ' .tf-create-dock-link').length > 1, 'create point modal clear link search');
    setVal($(cp + ' input[aria-label="搜索下游探索点"]'), fixture.spawned.title);
    await wait(() => all(cp + ' .tf-create-dock-link').length === 1 &&
      all(cp + ' .tf-create-dock-link')[0].textContent.includes(fixture.spawned.title),
      'create point modal filtered downstream list');
    const downstream = all(cp + ' .tf-create-dock-link').find(el => el.textContent.includes(fixture.spawned.title));
    check(!!downstream, 'create point modal should allow choosing a downstream Point');
    downstream.click();
    await audit('downstream selected in modal', () => !!find(cp + ' [role="tab"]', '下游 (1)'));
    await click(cp + ' button[type="submit"]', '仅创建');
    await audit('created point in new task', () => !$(cp) && cards() === fixture.count + 1 &&
      $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：Temporary check' &&
      !!find('.tf-drawer', '下游') && !!find('.tf-drawer', fixture.spawned.title));
    check($('.tf-drawer [aria-label="切换执行器"]')?.value === 'dsh' &&
      $('.tf-drawer [aria-label="选择模型"]:enabled')?.value === 'sample' && !find('.tf-drawer button', '恢复默认'),
      'an untouched Point should follow the settings, not store them');
    await click('.tf-drawer button[aria-label="添加下游探索点"]');
    await audit('drawer downstream picker', () => !!$('.tf-drawer input[aria-label="搜索下游探索点"]') &&
      !!$('.tf-drawer [role="listbox"][aria-label="选择下游探索点"]'));
    setVal($('.tf-drawer input[aria-label="搜索下游探索点"]'), 'no-such-point-xyz');
    await wait(() => !!find('.tf-drawer .tf-link-options', '没有匹配的探索点'), 'drawer empty link search');
    $('.tf-drawer input[aria-label="搜索下游探索点"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(() => $('.tf-drawer input[aria-label="搜索下游探索点"]')?.value === '' && !!$('.tf-drawer'),
      'Escape clears drawer link search without closing drawer');
    setVal($('.tf-drawer input[aria-label="搜索下游探索点"]'), fixture.interrupted.title);
    await wait(() => all('.tf-drawer [role="listbox"][aria-label="选择下游探索点"] [role="option"]').length === 1 &&
      !!$(`.tf-drawer [role="option"][data-point-id="${fixture.interrupted.id}"]`),
      'drawer filtered downstream option');
    await click(`.tf-drawer [role="option"][data-point-id="${fixture.interrupted.id}"]`);
    await wait(() => $(`.tf-drawer [role="option"][data-point-id="${fixture.interrupted.id}"]`)?.getAttribute('aria-selected') === 'true',
      'drawer downstream option selected');
    await click('.tf-drawer form button[type="submit"]', '关联');
    await audit('drawer downstream added', () => !!find('.tf-drawer', fixture.interrupted.title));
    await click('.tf-point-actions button', '续接');
    const contModal = '.tf-create-dock[aria-label="续接探索点"]';
    await audit('continue modal from drawer', () => !!$(contModal + ' .tf-create-dock-card') &&
      $('#cp-harness')?.value === 'dsh' && !!find(contModal, '上游 · Temporary check') && !!find(contModal + ' [role="tab"]', '上游 (1)') &&
      !!find(contModal + ' button[type="submit"]', '仅创建'));
    await click(contModal + ' button', '取消');
    await audit('continue modal closed', () => !$(contModal));
    await closeDrawer();
    await click('.tf-node-card', fixture.rich.title);
    await wait(() => $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：' + fixture.rich.title,
      'select rich point for canvas continue');
    const canvasContinueBtn = `.tf-node-continue-btn[aria-label="在「${fixture.rich.title}」后续接探索点"]`;
    await wait(() => visible($(canvasContinueBtn)), 'canvas continue + handle should appear for selected node');
    {
      const cs = getComputedStyle($(canvasContinueBtn));
      check(parseFloat(cs.width) >= 24 && parseFloat(cs.height) >= 24,
        `canvas continue button should be >= 24x24 CSS px, got ${cs.width} x ${cs.height}`);
    }
    await click(canvasContinueBtn);
    await audit('continue modal from canvas', () => !!$(contModal + ' .tf-create-dock-card') &&
      !!find(contModal, `上游 · ${fixture.rich.title}`) && !!find(contModal + ' [role="tab"]', '上游 (1)') &&
      !!find(contModal + ' button', '仅创建') && !!find(contModal + ' button[type="submit"]', '创建并运行'));
    check(footerLabels(contModal) === '取消|仅创建|创建并运行',
      'continue modal should keep create before create-and-run');
    setVal($(contModal + ' #cp-prompt'), 'Follow-up after rich');
    await click(contModal + ' button', '仅创建');
    await audit('continued point created', () => !$(contModal) && cards() === fixture.count + 2 &&
      $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：Follow-up after rich' &&
      !!find('.tf-drawer', '上游') && !!find('.tf-drawer', fixture.rich.title));
    // Hold DELETE responses briefly so SSE graph.changed arrives first and exercises the 404 guards.
    const realFetch = window.fetch;
    window.fetch = async (url, init) => {
      const response = await realFetch(url, init);
      if (init?.method === 'DELETE') await new Promise(done => setTimeout(done, 300));
      return response;
    };
    try {
      await click('.tf-drawer [role="tab"]', '轨迹');
      await wait(() => !!$('.tf-timeline'), 'continued point session tab ready');
      await click('[aria-label="删除探索点"]');
      await click('[aria-label="确认删除探索点"] button', '确认删除');
      await audit('continued point deleted', () => !$('.tf-drawer') && cards() === fixture.count + 1);
      await openSidebar();
      await click(action('编辑任务 Temp lane'));
      await audit('edit task inline', () => !!$('.tf-sidebar input[placeholder="任务名称"]'));
      setVal($('.tf-sidebar input[placeholder="任务名称"]'), 'Renamed lane');
      setVal($('.tf-sidebar input[placeholder="任务描述（可选）"]'), 'Updated scope');
      await click('.tf-sidebar form button[type="submit"]', '保存');
      await audit('task renamed', () => !!$(action('编辑任务 Renamed lane')) && !!$(action('删除任务 Renamed lane')));
      await click(action('删除任务 Renamed lane'));
      const delConfirm = '.tf-sidebar section[aria-label="任务列表"] button.tf-btn-danger';
      const delCancel = action('取消删除任务');
      await audit('task delete confirm', () => visible($(delConfirm)) && visible($(delCancel)));
      const dRect = $(delConfirm).getBoundingClientRect();
      const cRect = $(delCancel).getBoundingClientRect();
      check(getComputedStyle($(delConfirm)).whiteSpace === 'nowrap' && Math.abs(dRect.top - cRect.top) <= 1 &&
        dRect.right <= cRect.left, `task delete confirmation wrapped: del=${JSON.stringify(dRect)}, cancel=${JSON.stringify(cRect)}`);
      await click(delCancel);
      await audit('task delete cancelled', () => !$(delConfirm) && !!$(action('删除任务 Renamed lane')));
      if (!mobile) {
        await click('.tf-node-card', 'Temporary check');
        await wait(() => $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：Temporary check',
          'open point in task before deleting task');
        await click('.tf-drawer [role="tab"]', '轨迹');
        await wait(() => !!$('.tf-timeline'), 'task point session tab ready');
      }
      await click(action('删除任务 Renamed lane'));
      await click(delConfirm);
      await audit('task deleted', () => !$(action('删除任务 Renamed lane')) && !$('.tf-drawer') && cards() === fixture.count);
    } finally { window.fetch = realFetch; }
    await click(action('新建目标'));
    const newGoalForm = '.tf-goal-form';
    const { confirm } = window;
    window.confirm = () => true; // Leaving a dialog with changes asks first.
    await audit('new goal ssh tab', () => !!$(newGoalForm + ' [role="tablist"][aria-label="工作区类型"]'));
    await click(newGoalForm + ' [role="tab"]', '远端 SSH');
    await audit('new goal ssh inputs', () => !!$(newGoalForm + ' select[aria-label="SSH 目标"]') &&
      !!$(newGoalForm + ' input[aria-label="远端目录"]'));
    setVal($(newGoalForm + ' #goal-title'), 'Remote SSH Box');
    choose(newGoalForm + ' select[aria-label="SSH 目标"]', 'devbox');
    const directory = () => $(newGoalForm + ' input[aria-label="远端目录"]');
    const browse = newGoalForm + ' [aria-label="浏览远端目录"]';
    await click(browse);
    await audit('browse SSH home', () => !!find(newGoalForm + ' button', 'repo/'));
    await click(newGoalForm + ' button', 'repo/');
    await audit('browse SSH child', () => !!find(newGoalForm, '/srv/repo'));
    check(!directory().value, 'browsing should not change the draft');
    await click(newGoalForm + ' button', '选择此目录');
    await audit('pick SSH directory', () => directory().value === '/srv/repo');
    await click(newGoalForm + ' button', '测试连接');
    await audit('ssh connection tested', () => !!find(newGoalForm, '已连通') && !!find(newGoalForm, '未启用自动复用'));
    await click(newGoalForm + ' summary', '未启用自动复用');
    await audit('ssh reuse guidance', () => !!find(newGoalForm + ' pre', 'ControlMaster auto') &&
      !!find(newGoalForm + ' button', '复制配置'));
    setVal($(newGoalForm + ' input[aria-label="远端目录"]'), '/srv/repo/');
    await audit('ssh diagnostics reset', () => !find(newGoalForm, '已连通'));
    const { fetch } = window;
    try {
      for (const latencyMs of [999, 1000]) {
        window.fetch = (url, init) => url === '/api/system/test-ssh'
          ? Promise.resolve(Response.json({ ...JSON.parse(init.body), ok: true, reuse: 'available', latencyMs }))
          : fetch(url, init);
        await click(newGoalForm + ' button', '测试连接');
        await audit(`ssh master available at ${latencyMs}ms`, () => !!find(newGoalForm, `${latencyMs}ms`) &&
          !!find(newGoalForm, '主连接可用'));
        check(!find(newGoalForm, '未启用自动复用'), 'live master reported as disabled');
        check(!!$(newGoalForm + ' summary') === (latencyMs === 1000), 'unexpected SSH configuration guidance');
      }
      await click(newGoalForm + ' summary', '复用配置');
      await audit('slow ssh guidance', () => !!find(newGoalForm, '再测一次') &&
        !!find(newGoalForm + ' pre', 'ControlPersist 5m') && visible(find(newGoalForm + ' button', '复制配置')));
    } finally { window.fetch = fetch; }
    setVal($(newGoalForm + ' input[aria-label="远端目录"]'), '/srv/repo');
    await click(newGoalForm + ' button[type="submit"]', '创建');
    await audit('remote ssh goal created', () => !$(newGoalForm) &&
      !!$(nav + ' [aria-label="远端 SSH 目标"]') &&
      (mobile || !!find('.tf-topbar', 'devbox:/srv/repo')));
    await openSidebar();
    await click(action('新建目标'));
    await click(newGoalForm + ' [role="tab"]', '远端 SSH');
    choose(newGoalForm + ' select[aria-label="SSH 目标"]', 'devbox');
    await audit('reuse SSH directory in new draft', () => !directory()?.value &&
      directory()?.list?.options[0]?.value === '/srv/repo');
    await click(newGoalForm + ' button', '取消');
    await click(action('编辑目标'));
    await audit('saved SSH directories', () => directory()?.list?.options[0]?.value === '/srv/repo');
    await click(browse);
    await audit('edit SSH directory', () => !!find(newGoalForm + ' button', '上一级'));
    await click(newGoalForm + ' button', '上一级');
    await audit('browse SSH parent', () => !!find(newGoalForm + ' button', 'repo/'));
    choose(newGoalForm + ' select[aria-label="SSH 目标"]', 'other');
    await audit('SSH suggestions isolated by target', () => !directory().list?.options.length &&
      !find(newGoalForm + ' button', '选择此目录'));
    await click(newGoalForm + ' button', '取消');
    window.confirm = confirm;
    if (mobile) {
      await click('.tf-sidebar button', '导入原生 Session');
      await closeSidebar();
      await click('.tf-import-header button[role="tab"]', 'SSH 会话');
    } else {
      await closeSidebar();
      await click('.tf-topbar [popovertarget]');
      await frame();
      const detail = $('#tf-usage-info:popover-open');
      check(detail?.innerText.includes('devbox') && detail.innerText.includes('/srv/repo') && detail.innerText.includes('本地暂存目录') &&
        detail.scrollWidth <= detail.clientWidth + 1, 'SSH popover missing remote/local paths or overflows');
      checkTarget(find('#tf-usage-info:popover-open button', '查看 SSH 会话'));
      await click('#tf-usage-info:popover-open button', '查看 SSH 会话');
    }
    await audit('SSH list', () => !!find('.tf-import-row', 'Inspect remote changes'));
    check(!find('.tf-import-row', 'Design the alpha pipeline'), 'local results leaked into SSH tab');
    await click('.tf-import-row button', '预览');
    await audit('SSH preview', () => !!find('.tf-import-scroll', 'Remote answer'));
    let ledgerSignal;
    window.fetch = (url, init) => {
      if (url.endsWith('/usage')) ledgerSignal = init.signal;
      if (init?.method === 'DELETE') {
        check(ledgerSignal?.aborted, 'the selected Goal must cancel its usage request before deletion');
      }
      return fetch(url, init);
    };
    try {
      await click('.tf-import-footer button', '导入快照');
      await audit('SSH snapshot', () => !$(modal) && !!find('.tf-drawer', 'Remote answer'));
      await closeDrawer();
      await openSidebar();
      await click(action('删除目标'));
      await click('.tf-sidebar section[aria-label="目标列表"] button.tf-btn-danger', '删除');
      await audit('remote ssh goal deleted', () => !$(nav + ' [aria-label="远端 SSH 目标"]') && cards() === fixture.count);
      check(!linkWarning(), 'deleting the current goal reported a broken link');
    } finally { window.fetch = fetch; }
    await click('.tf-sidebar button', '导入原生 Session');
    await closeSidebar();
    await click('.tf-import-header button[role="tab"]', '导入到当前目标');
    await audit('import session', () => !!$('#import-target-task') && all('.tf-import-group').length === 4);
    check(all('.tf-import-row').length === 0, 'single import directory groups without a matching goal cwd should start collapsed');
    check(!find('.tf-import-row', 'Previously imported simulation'), 'single import should hide already-imported sessions by default');
    const source = '.tf-import-filters select[aria-label="按执行器筛选"]';
    check([...$(source).options].map(o => o.textContent).join(',') === '来源：全部,AGY,Claude,Codex,Cursor,DSH',
      'local import filters should list all harnesses in alphabetical order');
    const searchBox = $('.tf-import-search input');
    const hintWidth = document.createElement('canvas').getContext('2d');
    hintWidth.font = getComputedStyle(searchBox).font;
    check(searchBox.clientWidth - 42 >= hintWidth.measureText(searchBox.placeholder).width,
      `the search hint needs more than ${searchBox.clientWidth}px`);
    // Showing already-imported sessions reveals the current goal folder pinned first and expanded by default.
    await click('.tf-import-filters input[type="checkbox"]');
    await audit('single current folder pinned', () => {
      const firstGroup = all('.tf-import-group')[0];
      return !!firstGroup?.textContent?.includes('/workspace/risk') &&
        !!firstGroup.textContent.includes('当前目录') &&
        all('.tf-import-row').length === 1 &&
        Boolean(find('.tf-import-row', 'Previously imported simulation')?.querySelector('button')?.disabled);
    });
    await click('.tf-import-filters input[type="checkbox"]');
    await audit('single hide previous imports restored', () => all('.tf-import-row').length === 0 && all('.tf-import-group').length === 4);
    choose(source, 'cursor');
    await audit('cursor import filter', () => all('.tf-import-row').length === 1 && !!find('.tf-import-row', 'Inspect Cursor rollout'));
    // Collapsing a single auto-expanded folder must remain collapsed once the filter is cleared.
    await click('.tf-import-group-toggle', '/workspace/gamma');
    await audit('cursor import collapsed', () => all('.tf-import-row').length === 0);
    choose(source, 'dsh');
    await audit('dsh import filter', () => all('.tf-import-row').length === 1 && !!find('.tf-import-row', 'Inspect DSH transcript'));
    choose(source, 'all');
    await audit('all import filter restored', () => all('.tf-import-group').length === 4 && all('.tf-import-row').length === 0);
    await click('.tf-import-filters button', '全部展开');
    await audit('single import expanded', () => all('.tf-import-row button:enabled').length === 5 && !!find('.tf-import-row', 'Design the alpha pipeline'));
    check(!find('.tf-import-row', '仅元数据'), 'metadata-only records should not clutter selectable session rows');
    await click('.tf-import-filters input[type="checkbox"]');
    await audit('single show previous imports', () => all('.tf-import-row button:enabled').length === 5 &&
      find('.tf-import-row', 'Previously imported simulation')?.querySelector('button').disabled);
    await click('.tf-import-filters button', '全部折叠');
    await audit('single import collapsed', () => all('.tf-import-row').length === 0);
    await click('[aria-label="关闭窗口"]');
  });

  const drawerShows = point => $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：' + point.title;
  async function drawer(point, name = point.title) {
    await click('.tf-node-card', point.title);
    await audit(name, () => drawerShows(point));
  }
  scenarios.set('floating create dock', async () => {
    const dockSel = '.tf-create-dock';
    const contSel = `${dockSel}[aria-label="续接探索点"]`;
    const createSel = `${dockSel}[aria-label="新建探索点"]`;
    const main = $(nav + ' button[aria-current="true"]').title;
    await drawer(fixture.rich, 'floating dock source point');
    await click('.tf-point-actions button', '续接');
    await audit('floating continue dock open', () => visible($(contSel + ' #cp-prompt')));
    const dock = $(contSel);
    check(dock.getAttribute('role') === 'dialog' && dock.getAttribute('aria-modal') === 'false' &&
      !dock.closest('.tf-modal-backdrop') && !$('.tf-modal-backdrop'),
      'create dock must be non-modal without a blocking backdrop');
    check(document.activeElement === $('#cp-prompt'), 'continue dock should focus prompt on open');

    const checkGeometry = (label, expectCentered = false) => {
      const dRect = $(dockSel).getBoundingClientRect();
      check(dRect.left >= -1 && dRect.top >= -1 && dRect.right <= innerWidth + 1 && dRect.bottom <= innerHeight + 1,
        `${label}: dock escaped viewport ${JSON.stringify(dRect)} in ${innerWidth}x${innerHeight}`);
      check($(dockSel).scrollWidth <= $(dockSel).clientWidth + 1,
        `${label}: dock horizontal overflow scroll=${$(dockSel).scrollWidth}, client=${$(dockSel).clientWidth}`);
      if (splitView) {
        if (expectCentered) {
          check(Math.abs(dRect.left + dRect.right - innerWidth) <= 2 && Math.abs(dRect.top + dRect.bottom - innerHeight) <= 2,
            `${label}: expected dock centered like original modal, got ${JSON.stringify(dRect)} in ${innerWidth}x${innerHeight}`);
        }
      } else {
        check(Math.abs(dRect.bottom - innerHeight) <= 2 && Math.abs(dRect.left) <= 1 && Math.abs(dRect.right - innerWidth) <= 1,
          `${label}: narrow dock should attach cleanly to bottom edge ${JSON.stringify(dRect)}`);
      }
    };
    checkGeometry('initial expanded', true);

    setVal($('#cp-title'), 'Floating draft title');
    setVal($('#cp-prompt'), 'Draft body comparing nodes');

    let draggedRect = null;
    if (splitView) {
      // Drag the floating window by its header and verify it moves freely within viewport bounds.
      const header = $(contSel + ' .tf-create-dock-header');
      const beforeDrag = $(contSel).getBoundingClientRect();
      const startX = beforeDrag.left + 80;
      const startY = beforeDrag.top + 16;
      header.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0, clientX: startX, clientY: startY, bubbles: true }));
      header.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, button: 0, clientX: startX - 220, clientY: startY - 60, bubbles: true }));
      header.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, button: 0, clientX: startX - 220, clientY: startY - 60, bubbles: true }));
      await frame();
      draggedRect = $(contSel).getBoundingClientRect();
      check(draggedRect.left < beforeDrag.left - 100 && draggedRect.top < beforeDrag.top - 20,
        `dragging header should move floating dock: before=${JSON.stringify(beforeDrag)}, after=${JSON.stringify(draggedRect)}`);
      checkGeometry('after drag');

      // Canvas remains pannable while the dock is open.
      const beforePan = $('.tf-canvas-viewport > div').style.transform;
      $('.tf-canvas-viewport').dispatchEvent(new WheelEvent('wheel', { deltaX: 48, deltaY: 28 }));
      await frame();
      check($('.tf-canvas-viewport > div').style.transform !== beforePan,
        'canvas must remain pannable while floating create dock is open');
      // Clicking another node opens it in PointDrawer without losing the draft or dragged position.
      await click('.tf-node-card', fixture.session.title);
      await audit('switch node while drafting', () => drawerShows(fixture.session) &&
        $('#cp-title')?.value === 'Floating draft title' && $('#cp-prompt')?.value === 'Draft body comparing nodes');
      await click('.tf-drawer [role="tab"]', '轨迹');
      await wait(() => !!$('.tf-timeline'), 'drawer session tab with dock open');
      check($('#cp-title')?.value === 'Floating draft title' && $('#cp-prompt')?.value === 'Draft body comparing nodes',
        'switching drawer tabs dropped create dock draft');
      // Switching views preserves the draft.
      await click('.tf-viewtab', '列表');
      await audit('list view keeps dock draft', () => !!$('.tf-list-view') &&
        $('#cp-title')?.value === 'Floating draft title' && $('#cp-prompt')?.value === 'Draft body comparing nodes');
      await click('.tf-viewtab', '待处理');
      await audit('inbox view keeps dock draft', () => !!$('.tf-inbox-view') &&
        $('#cp-title')?.value === 'Floating draft title' && $('#cp-prompt')?.value === 'Draft body comparing nodes');
      await click('.tf-viewtab', '图谱');
      await audit('graph view keeps dock draft', () => !!$('.tf-canvas') &&
        $('#cp-title')?.value === 'Floating draft title' && $('#cp-prompt')?.value === 'Draft body comparing nodes');
      // Collapsing and expanding desktop sidebar preserves the draft.
      if (!overlayNav) {
        await click('.tf-sidebar-toggle');
        await frame();
        check($('#cp-title')?.value === 'Floating draft title' && $('#cp-prompt')?.value === 'Draft body comparing nodes',
          'collapsing sidebar dropped create dock draft');
        await click('.tf-sidebar-toggle');
        await frame();
      }
    }

    // Minimize -> compact single-line bar with unsaved indicator, then expand.
    await click(contSel + ' [aria-label="最小化窗口"]');
    await audit('floating dock minimized', () => $(contSel)?.dataset.minimized === 'true' && !$('#cp-prompt'));
    const barRect = $(contSel).getBoundingClientRect();
    check(barRect.height <= 56 && $(contSel).textContent.includes('未保存') &&
      $(contSel).textContent.includes('Floating draft title'),
      'minimized dock should be a compact bar with unsaved badge and summary: ' + JSON.stringify(barRect));
    checkGeometry('minimized');

    // On narrow/mobile, minimizing lets the user inspect PointDrawer and switch nodes while keeping the bar docked.
    if (!splitView) {
      await click('.tf-drawer [role="tab"]', '轨迹');
      await wait(() => !!$('.tf-timeline'), 'mobile drawer usable while dock minimized');
      await closeDrawer();
      await click('.tf-node-card', fixture.session.title);
      await wait(() => drawerShows(fixture.session), 'mobile switched node while dock minimized');
    }

    await click(contSel + ' [aria-label="展开窗口"]');
    await audit('floating dock expanded', () => $(contSel)?.dataset.minimized === 'false' &&
      $('#cp-title')?.value === 'Floating draft title' && $('#cp-prompt')?.value === 'Draft body comparing nodes');
    check(document.activeElement === $('#cp-prompt'), 'expanding continue dock should restore focus to prompt');
    if (splitView && draggedRect) {
      const restoredRect = $(contSel).getBoundingClientRect();
      check(Math.abs(restoredRect.left - draggedRect.left) <= 2 && Math.abs(restoredRect.top - draggedRect.top) <= 2,
        `expanding should restore dragged position: expected=${JSON.stringify(draggedRect)}, got=${JSON.stringify(restoredRect)}`);
      // Double-clicking the header resets back to centered position.
      $(contSel + ' .tf-create-dock-header').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await frame();
      checkGeometry('after double-click recenter', true);
    }

    // Clicking continue on a different node asks before replacing the unsaved draft.
    await click('.tf-drawer [role="tab"]', '详情');
    await wait(() => !!find('.tf-point-actions button', '续接'), 'drawer overview ready for second node');
    await click('.tf-point-actions button', '续接');
    await wait(() => !!$('.tf-confirm[open]') && $('.tf-confirm[open]').textContent.includes('替换当前未保存草稿'),
      'replace draft confirmation');
    await click('.tf-confirm[open] button', '取消');
    await wait(() => !$('.tf-confirm[open]'), 'cancelled replace draft');
    check($('#cp-title')?.value === 'Floating draft title' && $('#cp-prompt')?.value === 'Draft body comparing nodes' &&
      !!find(contSel, `上游 · ${fixture.rich.title}`), 'cancelling replace must keep existing draft');

    // Escape inside dock asks before discarding unsaved draft and leaves PointDrawer open.
    $('#cp-prompt').focus();
    $('#cp-prompt').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(() => !!$('.tf-confirm[open]') && $('.tf-confirm[open]').textContent.includes('放弃未保存的草稿'),
      'escape unsaved confirmation');
    await click('.tf-confirm[open] button', '取消');
    await wait(() => !$('.tf-confirm[open]'), 'cancelled escape discard');
    check(drawerShows(fixture.session) && $('#cp-prompt')?.value === 'Draft body comparing nodes',
      'cancelling escape discard must keep both dock draft and PointDrawer');

    // Close button asks and discards on confirm.
    await click(contSel + ' [aria-label="关闭窗口"]');
    await wait(() => !!$('.tf-confirm[open]'), 'close unsaved confirmation');
    await click('.tf-confirm[open] button', '放弃草稿');
    await audit('floating dock discarded', () => !$(dockSel));

    // Empty dock closes immediately on Escape without confirmation.
    await closeDrawer();
    await click('.tf-viewbar button', '新建点');
    await wait(() => visible($(createSel + ' #cp-title')), 'empty create dock open');
    $('#cp-title').focus();
    $('#cp-title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(() => !$(createSel), 'empty dock closed immediately on Escape');
    check(!$('.tf-confirm[open]'), 'empty dock must not prompt before closing');

    // Switching Goal resets the draft.
    await click('.tf-viewbar button', '新建点');
    await wait(() => visible($(createSel + ' #cp-title')), 'create dock open before goal switch');
    setVal($('#cp-title'), 'Cleared on goal switch');
    await goal(fixture.target.title);
    await wait(() => !$(dockSel) && !!find('.tf-workspace-body', 'Backlog'), 'goal switch cleared dock');
    await goal(main);
    await wait(() => cards() === fixture.count && !$(dockSel), 'back on main goal without stale dock');
  });

  scenarios.set('continuation after health changes', async () => {
    const { fetch } = window;
    const dialog = modal + '[aria-label="设置"]';
    const cp = '.tf-create-dock[aria-label="续接探索点"]';
    const createDock = '.tf-create-dock[aria-label="新建探索点"]';
    const shortcut = () => $('#cp-prompt').dispatchEvent(new KeyboardEvent('keydown',
      { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    const created = [];
    const runs = [];
    let available;
    window.fetch = async (url, init) => {
      if (/\/run$/.test(url)) {
        runs.push({ url, method: init.method, mode: JSON.parse(init.body).mode });
        return Response.json({});
      }
      const res = await fetch(url, init);
      if (/\/points$/.test(url) && init?.method === 'POST') {
        created.push({ ...JSON.parse(init.body), id: (await res.clone().json()).point.id });
      }
      if (!available || url !== '/api/health?refresh=true') return res;
      const health = await res.json();
      for (const h of health.harnesses) {
        h.available = available.includes(h.kind);
        h.plannerAvailable = plannerOnly ? plannerOnly.includes(h.kind) : h.available;
        h.models = [];
      }
      return Response.json(health);
    };
    let plannerOnly;
    async function recheck(kinds, planners) {
      available = kinds;
      plannerOnly = planners;
      await click(cp + ' button', '本地执行器');
      await click(dialog + ' [aria-label="重新检测执行器"]');
      await wait(() => $(dialog + ' [aria-label="重新检测执行器"]:enabled'), 'health refreshed');
      await click(dialog + ' [aria-label="关闭窗口"]');
    }
    try {
      await drawer(fixture.rich);
      await click('.tf-point-actions button', '续接');
      const input = $('#cp-prompt');
      setVal(input, 'Offline draft');
      choose(cp + ' [aria-label="模型"]', 'deep');
      await recheck(['codex', 'agy']);
      await audit('unlisted model kept', () => $(cp + ' [aria-label="模型"]')?.value === 'deep' &&
        !!$(cp + ' button[type="submit"]:enabled') && input.value === 'Offline draft');
      await recheck(['agy']);
      await audit('offline upstream', () => $('#cp-harness')?.value === '' &&
        !$('#cp-harness option[value="codex"]') && $(cp + ' button[type="submit"]')?.disabled);
      shortcut();
      choose('#cp-harness', 'agy');
      await audit('explicit replacement', () => !!find(cp + ' button:enabled', '创建并运行'));
      await recheck([]);
      await audit('manual only', () => !$('#cp-harness') && !!find(cp, '绑定 AGY') &&
        !find(cp + ' button', '创建并运行') && !!find(cp + ' button:enabled', '仅创建'));
      shortcut();
      await audit('offline continuation saved', () => !$(cp) && drawerShows({ title: 'Offline draft' }));
      check(!runs.length && created.length === 1 && created[0].harness === 'agy' && !created[0].model &&
        created[0].dependsOn.includes(fixture.rich.id), 'stale choices leaked into a request or started a run');
      await click('[aria-label="删除探索点"]');
      await click('[aria-label="确认删除探索点"] button', '确认删除');
      await wait(() => !$('.tf-drawer') && cards() === fixture.count, 'removed offline draft');
      const main = $(nav + ' button[aria-current="true"]').title;
      await goal(fixture.target.title);
      await audit('empty goal without tools', () => !!find('.tf-lane', 'Backlog') && !!find('.tf-next-step', '查看安装提示'));
      check(!!find('.tf-lane button', '自己写第一步') && !find('.tf-next-step', '拆成三步') &&
        $('.tf-command-form button').disabled, 'offline guidance should offer manual creation, not AI planning');
      find('.tf-lane', fixture.destination.title).querySelector('button[aria-label*="新增探索点"]').click();
      await audit('second empty lane', () => $('#cp-task')?.value === fixture.destination.id);
      check(!$('#cp-harness') && !find(createDock + ' button', '创建并运行'), 'offline first step offers a run');
      await click(createDock + ' button', '取消');
      // Worker-restricted Claude Code (e.g. Linux / older CLI) still keeps read-only planning enabled.
      await openSidebar();
      await click('.tf-harness-summary');
      available = [];
      plannerOnly = ['claude'];
      await click(dialog + ' [aria-label="重新检测执行器"]');
      await wait(() => $(dialog + ' [aria-label="重新检测执行器"]:enabled'), 'planner-only health refreshed');
      await click(dialog + ' [aria-label="关闭窗口"]');
      await closeSidebar();
      setVal($('.tf-command-form textarea'), 'Plan read-only');
      await frame();
      check($('.tf-command-form select').value === '' && $('.tf-command-form button[type="submit"]').disabled,
        'an unavailable planner must not silently switch to another tool');
      choose('.tf-command-form select', 'claude');
      await frame();
      check($('.tf-command-form select').value === 'claude' && !$('.tf-command-form select').disabled &&
        !$('.tf-command-form button[type="submit"]').disabled && find('.tf-graph-actions button', '运行就绪点').disabled,
        'planner-ready harness should keep read-only planning enabled when only workers are restricted');
      setVal($('.tf-command-form textarea'), '');
      await goal(main);
      await wait(() => cards() === fixture.count, 'back to main goal');
      await drawer(fixture.rich);
      await click('.tf-point-actions button', '续接');
      setVal($('#cp-prompt'), 'Reassigned continuation');
      await recheck(['agy']);
      await audit('only replacement ready', () => $('#cp-harness')?.value === '' &&
        all('#cp-harness option:enabled').length === 1 && $(cp + ' button[type="submit"]')?.disabled);
      choose('#cp-harness', 'agy');
      await audit('ready continuation', () => !!find(cp + ' button[type="submit"]:enabled', '创建并运行'));
      shortcut();
      await audit('reassigned continuation saved', () => !$(cp) && drawerShows({ title: 'Reassigned continuation' }) &&
        !!find('.tf-timeline', '暂无运行事件'));
      const next = created[1];
      check(created.length === 2 && next.harness === 'agy' && !next.model && next.dependsOn.includes(fixture.rich.id) &&
        runs.length === 1 && runs[0].method === 'POST' && runs[0].url === `/api/points/${next.id}/run` &&
        runs[0].mode === 'auto', 'expected one automatic run for the explicitly reassigned Point');
      await click('.tf-drawer [role="tab"]', '详情');
      await click('[aria-label="删除探索点"]');
      await click('[aria-label="确认删除探索点"] button', '确认删除');
      await wait(() => !$('.tf-drawer') && cards() === fixture.count, 'removed reassigned continuation');
      await click('.tf-viewbar button', '新建点');
      setVal($('#cp-title'), 'Unavailable default');
      await audit('unavailable default requires selection', () => $('#cp-harness')?.value === '' &&
        !!$('#cp-harness option[value="agy"]') && $(createDock + ' button[type="submit"]')?.disabled);
      await click(createDock + ' button', '取消');
      await click('.tf-confirm[open] button', '放弃草稿');
      await wait(() => !$(createDock), 'unavailable default dock discarded');
    } finally { window.fetch = fetch; }
    await openSidebar();
    await click('.tf-harness-summary');
    await click(dialog + ' [aria-label="重新检测执行器"]');
    await wait(() => !!find('.tf-harness-summary', '5/5'), 'ready harnesses restored');
    await click(dialog + ' [aria-label="关闭窗口"]');
    await closeSidebar();
  });
  // Native selects can clip text without reporting horizontal overflow. Measure
  // the intrinsic width with the same font, padding and native dropdown arrow.
  function checkFit(select, options = select.options) {
    const probe = select.cloneNode(false);
    probe.append(...Array.from(options, o => o.cloneNode(true)));
    Object.assign(probe.style, { position: 'absolute', visibility: 'hidden', width: 'max-content' });
    select.after(probe);
    const required = probe.offsetWidth;
    probe.remove();
    check(select.offsetWidth >= required, `${describe(select)} width=${select.offsetWidth}, needs ${required}px`);
  }
  async function checkSettings() {
    check(!$('.tf-commandbar-wrap select[aria-label="自演化派生上限"]'),
      'command bar should not clutter the toolbar with a 21-item auto-spawn dropdown');
    check(!find('.tf-commandbar-wrap button', '直接应用') && !!find('.tf-commandbar-wrap button', '生成改动预览'),
      'command bar should keep only 生成改动预览 and omit 直接应用');
    const dialog = modal + '[aria-label="设置"]';
    const section = dialog + ' section[aria-label="执行器与模型"]';
    const refresh = dialog + ' button[aria-label="重新检测执行器"]';
    const rows = dialog + ' .tf-settings-harness';
    // A page of settings may scroll down, never sideways.
    const checkDiagnostics = (parts = [section, refresh]) => {
      const bounds = $(dialog + ' .tf-modal').getBoundingClientRect();
      const body = $(dialog + ' .tf-settings-main');
      check(body.scrollWidth <= body.clientWidth + 1,
        `settings body scroll=${body.scrollWidth}, client=${body.clientWidth}`);
      for (const el of parts.map(part => $(part))) {
        const rect = el.getBoundingClientRect();
        check(visible(el) && rect.left >= bounds.left && rect.right <= bounds.right && el.scrollWidth <= el.clientWidth + 1,
          `${describe(el)} rect=${JSON.stringify(rect)}, modal=${JSON.stringify(bounds)}, width=${el.scrollWidth}/${el.clientWidth}`);
      }
    };
    await openSidebar();
    const summaryBar = nav + ' button.tf-harness-summary[aria-haspopup="dialog"]';
    check(visible($(summaryBar)) && !$(summaryBar).hasAttribute('aria-label') &&
      !!find(summaryBar, '执行器') && !!find(summaryBar, '1/5 就绪') && $(summaryBar).title.includes('Codex'),
      `expected a harness row without overriding aria-label saying 1/5 ready, with names on hover, got ${$(summaryBar)?.textContent}`);
    {
      const settingsBtn = $('.tf-sidebar button[aria-label="打开设置"]');
      check(settingsBtn?.getAttribute('aria-label')?.toLowerCase().includes(settingsBtn.textContent.trim().toLowerCase()),
        'settings button aria-label should contain its visible label');
    }
    $(summaryBar).focus();
    await click(summaryBar);
    await audit('local harness diagnostics', () => visible($(refresh)) && !!find(section, 'Codex'));
    check($(dialog)?.tagName === 'DIALOG' && $(dialog).open === true && $(dialog).contains(document.activeElement),
      'settings modal should open as a native <dialog> and move focus inside');
    checkDiagnostics();
    check($(section).innerText.includes('2.1.314'), 'Claude sandbox restriction is not visible without hover');
    check(!!find(section, 'Codex') && !!find(section, '1.0') && !!find(section, '就绪') &&
      !!find(section, '离线') && !!find(section, 'TRIFOLD_AGY_BIN') && !!find(section, 'TRIFOLD_CURSOR_BIN'), 'missing ready version or offline install hint');
    const path = $(section + ' [title$="/codex"]');
    const pathBox = path.getBoundingClientRect();
    check(visible(path) && !path.innerText.includes('…') && path.innerText.endsWith('/codex') &&
      path.scrollWidth > path.clientWidth && pathBox.right <= $(dialog).getBoundingClientRect().right && pathBox.height < 24,
      'a long Codex binary path should be written out in full and cut at the end of one line, with the full path on hover');
    await click(refresh);
    await audit('harnesses refreshed', () => !!$(refresh + ':enabled') && !!find(section, '2.0') &&
      !find(section, '离线') && !!find('.tf-toast', 'AGY 就绪'));
    checkDiagnostics();
    check(!$(dialog + ' #settings-default-limit'), 'the harness tab should not show run settings');
    await click(dialog + ' [aria-label="关闭窗口"]');
    await openSidebar();
    check(!!find(summaryBar, '5/5 就绪') && $(summaryBar).title.includes('Codex（默认）'),
      `expected a refreshed harness row saying 5/5 ready, got ${$(summaryBar)?.textContent}`);
    await click('.tf-sidebar button[aria-label="打开设置"]');
    const permGroup = dialog + ' [aria-label="执行权限"]';
    await audit('settings modal', () => !!$(dialog + ' .tf-modal') && !!$(dialog + ' #settings-default-limit') &&
      !!$(permGroup) && find(permGroup + ' button', '工作区沙盒')?.getAttribute('aria-pressed') === 'true');
    check(!$(rows), 'the run page should not list the tools');
    const modalHeight = $(dialog + ' .tf-modal').offsetHeight;
    await click(dialog + ' [role="tab"]', '界面');
    await wait(() => !!$(dialog + ' [aria-label="界面语言"]'), 'language setting');
    const select = $(dialog + ' [aria-label="界面语言"]');
    const pickLanguage = async (value) => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(() => $('.tf-language').value === value, 'sidebar language should follow Settings: ' + value);
    };
    const savedLanguage = $('.tf-language').value;
    for (const value of ['en', 'auto', savedLanguage]) {
      await pickLanguage(value);
      if (value === 'en') {
        const enSettings = $('.tf-sidebar .tf-nav-settings > button:first-child');
        const enSummary = $(summaryBar);
        check(enSettings?.getAttribute('aria-label')?.toLowerCase().includes(enSettings.textContent.trim().toLowerCase()),
          `English settings button label mismatch: aria-label="${enSettings?.getAttribute('aria-label')}", text="${enSettings?.textContent}"`);
        check(!enSummary?.hasAttribute('aria-label') && enSummary?.textContent.includes('Harness'),
          `English harness summary should derive name from visible text, got "${enSummary?.textContent}"`);
      }
    }
    await wait(() => !!find(dialog + ' [role="tab"]', '界面'), 'language restored');
    const checkFaintContrast = (mode) => {
      const parseHex = (hex) => {
        const clean = hex.trim().replace(/^#/, '');
        const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean;
        return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) / 255)
          .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      };
      const lum = (hex) => { const [r, g, b] = parseHex(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const ratio = (a, b) => { const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x); return (l1 + 0.05) / (l2 + 0.05); };
      const cs = getComputedStyle(document.documentElement);
      const faint = cs.getPropertyValue('--color-faint').trim();
      for (const token of ['--color-surface', '--color-canvas', '--color-surface-soft', '--color-card']) {
        const bg = cs.getPropertyValue(token).trim();
        const r = ratio(faint, bg);
        check(r >= 4.5, `${mode} --color-faint (${faint}) vs ${token} (${bg}) contrast ${r.toFixed(2)} < 4.5`);
      }
    };
    checkFaintContrast('light');
    await click(dialog + ' [aria-label="主题"] button', '深色');
    await audit('dark from settings', () => document.documentElement.dataset.theme === 'dark');
    checkFaintContrast('dark');
    await click(dialog + ' [aria-label="主题"] button', '浅色');
    await audit('light from settings', () => !document.documentElement.dataset.theme && !!$(dialog + ' [aria-label="界面语言"]'));
    await click(dialog + ' [role="tab"]', '服务与数据');
    await audit('service page', () => !!find(dialog, '已连接') && !!find(dialog, '数据目录'));
    await click(dialog + ' [role="tab"]', '执行器与模型');
    await audit('default models', () => !!$(rows + ' select'));
    check($(dialog + ' .tf-modal').offsetHeight === modalHeight, 'the dialog changed height between tabs');
    await click(dialog + ' [role="tab"]', '运行');
    // Every other setting applies at once, so a typed limit must not be lost by closing the dialog.
    const spawnLimit = dialog + ' #settings-default-limit';
    const savedLimit = async () => (await (await fetch('/api/health')).json()).settings.maxAutoSpawns;
    const original = $(spawnLimit).value;
    const closers = {
      close: () => { $(spawnLimit).blur(); $(dialog + ' [aria-label="关闭窗口"]').click(); },
      escape: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    };
    for (const [how, value] of [['close', '37'], ['escape', original]]) {
      $(spawnLimit).focus();
      setVal($(spawnLimit), value);
      await frame();
      closers[how]();
      await wait(() => !$(dialog), 'settings closed by ' + how);
      for (let i = 0; i < 40 && await savedLimit() !== Number(value); i++) await new Promise(r => setTimeout(r, 50));
      check(await savedLimit() === Number(value), `closing with ${how} lost the typed limit ${value}`);
      await openSidebar();
      await click('.tf-sidebar button[aria-label="打开设置"]');
      await wait(() => $(spawnLimit + ':enabled')?.value === value, 'saved limit shown again');
    }
    // The run limit for new Goals sits under the spawn limit and saves the same way.
    const runLimit = dialog + ' #settings-default-concurrency';
    const savedRunLimit = async () => (await (await fetch('/api/health')).json()).settings.maxConcurrency;
    check($(runLimit)?.value === '3' && $(runLimit).min === '1' && $(runLimit).max === '16' &&
      !!find(dialog, '新目标开启自动推进时最多同时运行的点数，1–16。现有目标在「目标设置」中调整。') &&
      $(spawnLimit).compareDocumentPosition($(runLimit)) & Node.DOCUMENT_POSITION_FOLLOWING,
      'the run limit for new goals should start at 3, state its range and follow the spawn limit');
    for (const value of ['5', '3']) {
      $(runLimit).focus();
      setVal($(runLimit), value);
      $(runLimit).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      for (let i = 0; i < 40 && await savedRunLimit() !== Number(value); i++) await new Promise(r => setTimeout(r, 50));
      check(await savedRunLimit() === Number(value), 'the run limit for new goals was not saved as ' + value);
      await wait(() => $(runLimit + ':enabled')?.value === value, 'saved run limit shown');
    }
    await audit('run limit for new goals', () => visible($(runLimit)));
    await click(dialog + ' [role="tab"]', '执行器与模型');
    const defaults = dialog + ' [aria-label="默认执行器"]';
    check($(defaults)?.value === 'codex', 'default harness should not follow alphabetical order');
    choose(defaults, 'cursor');
    await audit('default harness changed', () => $(defaults + ':enabled')?.value === 'cursor' && $(summaryBar).title.includes('Cursor（默认）') &&
      $('.tf-command-form select').value === 'cursor');
    await click(dialog + ' [aria-label="关闭窗口"]');
    await closeSidebar();
    await click('.tf-viewbar button', '新建点');
    await audit('custom default for creation', () => $('#cp-harness')?.value === 'cursor');
    await click('.tf-create-dock button', '取消');
    await openSidebar();
    await click('.tf-sidebar button[aria-label="打开设置"]');
    await click(dialog + ' [role="tab"]', '执行器与模型');
    choose(defaults, 'codex');
    await audit('default harness restored', () => $(defaults + ':enabled')?.value === 'codex' &&
      $('.tf-command-form select').value === 'codex');
    await click(dialog + ' [role="tab"]', '执行器与模型');
    await audit('default models again', () => !!$(rows + ' select'));
    const modelRows = all(rows);
    check(modelRows.map(row => row.querySelector('strong').firstChild.textContent).join(',') === 'AGY,Claude,Codex,Cursor,DeepSeek Harness' &&
      modelRows.every(row => row.querySelector('.tf-model-select').value) &&
      modelRows.map(row => row.querySelector('.tf-effort-select').selectedOptions[0].text).join() === 'max,max,medium,不可调,max' &&
      modelRows.every((row, index) => !index || row.getBoundingClientRect().top >= modelRows[index - 1].getBoundingClientRect().bottom),
      'each harness should have its own model row in alphabetical order with the model and effort it really uses');
    const all5 = dialog + ' [aria-label="批量设置思考强度"] button';
    const levels = () => all(rows + ' .tf-effort-select').map(s => s.selectedOptions[0].text).join();
    check(all(all5).map(b => b.textContent).join() === 'low,medium,high,xhigh,max', 'effort for all');
    await click(all5, 'high');
    await audit('effort for every harness', () => levels() === 'high,high,medium,不可调,high' &&
      find(all5, 'high').getAttribute('aria-pressed') === 'true' && !!$(rows + ' select:enabled'));
    choose(dialog + ' [aria-label="Cursor 模型"]', 'grok-sample');
    await audit('Cursor levels after choosing a model', () => levels() === 'high,high,medium,medium,high');
    choose(dialog + ' [aria-label="DSH 思考强度"]', 'off');
    await audit('one harness apart', () => levels().endsWith(',off') && all(all5).every(b => b.getAttribute('aria-pressed') === 'false'));
    choose(dialog + ' [aria-label="Codex 模型"]', 'deep');
    await audit('Codex persistent option offered', () =>
      [...$(dialog + ' [aria-label="Codex 思考强度"]').options].map(o => o.value).includes('persistent'));
    choose(dialog + ' [aria-label="Codex 思考强度"]', 'persistent');
    await audit('Codex persistent selected', () => levels() === 'high,high,persistent,medium,off' &&
      all(all5).every(b => b.getAttribute('aria-pressed') === 'false') && !!$(rows + ' select:enabled'));
    checkFit($(dialog + ' [aria-label="Codex 思考强度"]'));
    choose(dialog + ' [aria-label="Codex 模型"]', 'sample');
    await audit('Codex persistent downgrades on smaller model', () => levels() === 'high,high,medium,medium,off' && !!$(rows + ' select:enabled'));
    choose(dialog + ' [aria-label="Codex 模型"]', 'deep');
    await audit('Codex deep restored before resetting effort', () => levels() === 'high,high,persistent,medium,off' && !!$(rows + ' select:enabled'));
    choose(dialog + ' [aria-label="Codex 思考强度"]', 'high');
    await audit('Codex effort restored to high', () => levels() === 'high,high,high,medium,off' && !!$(rows + ' select:enabled'));
    choose(dialog + ' [aria-label="Codex 模型"]', 'sample');
    await audit('Codex model restored', () => levels() === 'high,high,medium,medium,off' && !!$(rows + ' select:enabled'));
    // Later scenarios start from these.
    choose(dialog + ' [aria-label="DSH 思考强度"]', 'max');
    await audit('DSH effort restored', () => levels().endsWith(',max') && !!$(rows + ' select:enabled'));
    choose(dialog + ' [aria-label="Cursor 模型"]', 'auto');
    await audit('Cursor picks again', () => levels() === 'high,high,medium,不可调,max' && !!$(rows + ' select:enabled'));
    await click(dialog + ' [role="tab"]', '运行');
    await click(permGroup + ' button', '完全权限');
    await audit('permission mode full-access', () =>
      find(permGroup + ' button', '完全权限')?.getAttribute('aria-pressed') === 'true' &&
      !!find(dialog + ' .tf-settings-warning', '跳过沙盒'));
    checkDiagnostics([dialog + ' section[aria-label="全局默认配置"]', permGroup]);
    await click(permGroup + ' button', '工作区沙盒');
    await audit('permission mode workspace-write', () =>
      find(permGroup + ' button', '工作区沙盒')?.getAttribute('aria-pressed') === 'true' &&
      !$(dialog + ' .tf-settings-warning'));
    check(!find(dialog, '当前目标'), 'settings for every goal should not mix in those of one goal');
    await click(dialog + ' [aria-label="关闭窗口"]');
    await audit('settings closed', () => !$(dialog));
    // The limit of one Goal lives with that Goal, and is saved with the rest of the dialog.
    const limit = '.tf-goal-form #goal-limit';
    const save = '.tf-goal-form button[type="submit"]';
    await click('.tf-topbar button[aria-label="目标设置"]');
    await audit('goal limit', () => $(limit)?.value === '20' && !!find('.tf-goal-form', '已派生 1 个'));
    for (const bad of ['', '201', '1.5']) {
      setVal($(limit), bad);
      await frame();
      check($(save).disabled, `limit "${bad}" must not be saved`);
    }
    setVal($(limit), '200');
    // The run limit sits under it, with one line of help.
    const concurrency = '.tf-goal-form #goal-concurrency';
    check($(concurrency)?.value === '3' && !!find('.tf-goal-form small', '范围 1–16。只在开启自动推进时生效。') &&
      $(limit).compareDocumentPosition($(concurrency)) & Node.DOCUMENT_POSITION_FOLLOWING &&
      $(concurrency).getBoundingClientRect().width === $(limit).getBoundingClientRect().width,
      'goal settings should offer the run limit under the spawn limit, at 3');
    check(all('.tf-goal-form .tf-field > span').some(el => el.textContent === '工作目录'), 'the working directory label should be plain');
    for (const bad of ['', '0', '17', '1.5']) {
      setVal($(concurrency), bad);
      await frame();
      check($(save).disabled, `run limit "${bad}" must not be saved`);
    }
    setVal($(concurrency), '5');
    await audit('goal run limit', () => !$(save).disabled);
    await click(save);
    await wait(() => !$(limit), 'goal limit saved');
    await closeSidebar();
  }

  scenarios.set('folding and resizing the sidebar', async () => {
    await openSidebar();
    const tasks = nav + ' section[aria-label="任务列表"]';
    const list = tasks + ' .tf-nav-points button';
    check(!$(list), 'tasks should start folded');
    await click(tasks + ' .tf-nav-task > .tf-icon-btn:enabled');
    await audit('task unfolded', () => all(list).length > 0);
    const title = $(list).title;
    await click(list);
    await wait(() => $('.tf-drawer-title')?.title.startsWith(title), 'a point in the list opens its panel');
    if (overlayNav) check($(nav).dataset.open !== 'true', 'opening a point should close the overlay sidebar');
    await closeDrawer();
    await openSidebar();
    await click(tasks + ' .tf-nav-task > .tf-icon-btn:enabled');
    check(!$(list), 'the arrow should fold the task again');
    await click(tasks + ' .tf-nav-fold');
    await audit('tasks folded', () => !visible($(tasks + ' .tf-nav-task')));
    await click(tasks + ' .tf-nav-fold');
    const handle = $(nav + ' .tf-resize');
    if (visible(handle)) {
      const before = $(nav).offsetWidth;
      check(handle.getAttribute('aria-valuemin') === '180' && handle.getAttribute('aria-valuemax') === '420' &&
        Number(handle.getAttribute('aria-valuenow')) === before,
        `resize handle ARIA attrs should reflect [180, 420] and ${before}, got min=${handle.getAttribute('aria-valuemin')} max=${handle.getAttribute('aria-valuemax')} now=${handle.getAttribute('aria-valuenow')}`);
      const drag = (type, x) => handle.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x }));
      handle.setPointerCapture = () => {};
      handle.hasPointerCapture = () => true;
      drag('pointerdown', before);
      drag('pointermove', before + 80);
      await audit('wider sidebar', () => $(nav).offsetWidth === before + 80 && Number(handle.getAttribute('aria-valuenow')) === before + 80);
      drag('pointermove', 5000);
      await audit('widest sidebar', () => $(nav).offsetWidth === 420 && Number(handle.getAttribute('aria-valuenow')) === 420);
      drag('pointermove', 0);
      await audit('narrowest sidebar', () => $(nav).offsetWidth === 180 && Number(handle.getAttribute('aria-valuenow')) === 180);
      // At 180px minimum sidebar width, footer icon buttons and task row action buttons must stay >= 24x24 without clipping.
      {
        const footerBox = $(nav + ' .tf-nav-footer').getBoundingClientRect();
        for (const el of all(nav + ' .tf-nav-settings > button, ' + nav + ' .tf-nav-settings > .tf-language-icon')) {
          const r = el.getBoundingClientRect();
          check(r.width >= 24 && r.height >= 24 && r.right <= footerBox.right + 1,
            `180px sidebar footer control ${describe(el)} rect=${JSON.stringify(r)} footerRight=${footerBox.right}`);
        }
        for (const el of all(tasks + ' .tf-nav-task .tf-nav-actions button')) {
          const r = el.getBoundingClientRect();
          check(r.width >= 24 && r.height >= 24,
            `sidebar task action button ${describe(el)} should be >= 24x24, got ${r.width}x${r.height}`);
        }
      }
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await audit('arrow wider sidebar', () => $(nav).offsetWidth === 196 && Number(handle.getAttribute('aria-valuenow')) === 196);
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      await audit('arrow narrower sidebar', () => $(nav).offsetWidth === 180 && Number(handle.getAttribute('aria-valuenow')) === 180);
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await audit('standard sidebar', () => $(nav).offsetWidth === before && Number(handle.getAttribute('aria-valuenow')) === before);
    }
    await closeSidebar();
  });

  scenarios.set('spawn lineage', async () => {
    await settled(); // The last panel may still be gliding shut.
    const card = find('.tf-node-card', fixture.spawned.title);
    const badge = card.querySelector('.tf-badge-spawned');
    const bounds = card.getBoundingClientRect();
    const rect = badge?.getBoundingClientRect();
    check(visible(badge) && badge.textContent === '自动派生' && all('.tf-badge-spawned').length === 1 &&
      getComputedStyle(badge).whiteSpace === 'nowrap' && rect.left >= bounds.left && rect.right <= bounds.right &&
      rect.top >= bounds.top && rect.bottom <= bounds.bottom &&
      card.scrollWidth <= card.clientWidth + 1 && card.scrollHeight <= card.clientHeight + 1,
      `.tf-badge-spawned rect=${JSON.stringify(rect)}, card=${JSON.stringify(bounds)}`);
    // Opening a panel may only pan to uncover the card it belongs to, and closing it undoes that pan.
    const inside = () => {
      const box = card.getBoundingClientRect();
      const pane = $('.tf-canvas-viewport').getBoundingClientRect();
      return box.left >= pane.left && box.right <= pane.right && box.top >= pane.top && box.bottom <= pane.bottom;
    };
    const moved = () => {
      const box = card.getBoundingClientRect();
      return Math.max(Math.abs(box.left - bounds.left), Math.abs(box.top - bounds.top));
    };
    await drawer(fixture.spawned);
    await settled();
    if (splitView) {
      check(inside(), `the panel covers its own card: ${JSON.stringify(card.getBoundingClientRect())}`);
      // No further than it takes: 16px from the sides, 64px above the zoom controls.
      const pane = $('.tf-canvas-viewport').getBoundingClientRect();
      const need = (start, end, min, max) => start < min ? min - start : Math.min(0, max - end);
      const box = card.getBoundingClientRect();
      const dx = need(bounds.left, bounds.right, pane.left + 16, pane.right - 16);
      const dy = need(bounds.top, bounds.bottom, pane.top + 16, pane.bottom - 64);
      check(Math.abs(box.left - bounds.left - dx) <= 1 && Math.abs(box.top - bounds.top - dy) <= 1,
        `opening panned by ${box.left - bounds.left},${box.top - bounds.top}, expected ${dx},${dy}`);
    } else check(moved() <= 0.5, `opening a full-width panel moved the canvas by ${moved()}px`);
    await closeDrawer();
    await settled();
    check(moved() <= 0.5, `closing the panel left the canvas ${moved()}px away`);
    await drawer(fixture.spawned);
    await click('.tf-spawn-lineage button', fixture.rich.title);
    await audit('lineage parent', () => drawerShows(fixture.rich) && !!find('.tf-drawer [aria-selected="true"]', '详情'));
    await click('.tf-drawer [role="tab"]', '轨迹');
    await click('.tf-event-row', 'Agent 派生新探索点');
    await audit('spawn event', () => !!find('.tf-event-actions button', fixture.spawned.title));
    await click('.tf-event-actions button', fixture.spawned.title);
    await audit('spawn event target', () => drawerShows(fixture.spawned) && !!$('.tf-spawn-lineage button'));
    await closeDrawer();
    await audit('drawer closed without jump', () => !$('.tf-drawer'));
  });

  const resume = scope => {
    const button = find(scope + ' button', '从断点续跑');
    check(!!find(scope, '上次执行被意外中断') && visible(button) && !button.disabled,
      `${scope}: missing interrupted banner or enabled 从断点续跑 button`);
  };
  scenarios.set('interrupted', async () => {
    await drawer(fixture.interrupted);
    resume('.tf-drawer');
    check(visible(find('.tf-drawer button', '取消自动续跑')), '.tf-drawer: missing 取消自动续跑 button');
    // While the brief waits on a choice between the draft and a text saved elsewhere, resuming is off and says why.
    const box = $('#drawer-prompt');
    const saved = box.value;
    setVal(box, saved + ' mine');
    await fetch('/api/points/' + fixture.interrupted.id, { method: 'PATCH', body: JSON.stringify({ prompt: saved + ' elsewhere' }) });
    await wait(() => !!find('.tf-draft-conflict', 'elsewhere'), 'the brief saved elsewhere to show under the draft');
    const held = find('.tf-drawer button', '从断点续跑');
    check(held.disabled && held.title.includes('意图与要求已在别处更新'), '从断点续跑 should be off, saying why, while the brief waits on the choice');
    await click('.tf-draft-conflict button', '放弃我的草稿');
    await wait(() => !find('.tf-draft-conflict'), 'the draft to be dropped');
    resume('.tf-drawer');
    await fetch('/api/points/' + fixture.interrupted.id, { method: 'PATCH', body: JSON.stringify({ prompt: saved }) });
    await closeDrawer();
  });
  scenarios.set('stale', async () => {
    await drawer(fixture.stale);
    check(!!find('.tf-point-status', '已过期') && !!find('.tf-point-reason', 'Exposure limits changed'), '.tf-drawer: missing stale status or reason');
    const outsideBtn = $('.tf-drawer button.tf-file-card[data-file-path="' + CSS.escape(fixture.outsideArchive) + '"]');
    check(!!outsideBtn && outsideBtn.textContent.includes('outside-export.tar.gz'), '.tf-drawer: missing outside-workspace file card');
    outsideBtn?.click();
    await wait(() => !outsideBtn?.disabled, 'outside artifact reveal');
    check(!outsideBtn?.querySelector('.tf-file-error'), '.tf-drawer: outside artifact reveal failed');
    await closeDrawer();
  });
  scenarios.set('drawer controls', async () => {
    for (const point of [fixture.session, fixture.stale]) {
      await drawer(point);
      try {
        for (const lang of ['zh-CN', 'en']) {
          choose('.tf-language', lang);
          await audit('drawer controls ' + lang, () => document.documentElement.lang === lang);
          const model = $('.tf-point-model');
          checkFit(model, model.selectedOptions);
          const harness = $('.tf-drawer select[aria-label="切换执行器"], .tf-drawer select[aria-label="Switch harness"]');
          checkFit(harness, harness.selectedOptions); // It is as wide as the chosen name.
          checkFit($('.tf-drawer select[aria-label="下次运行模式"], .tf-drawer select[aria-label="Next run mode"]'));
          const effort = $('.tf-drawer select.tf-point-effort');
          if (effort) checkFit(effort);
        }
      } finally {
        choose('.tf-language', 'zh-CN');
        await frame();
      }
      await closeDrawer();
    }
    await drawer(fixture.session);
    choose('.tf-drawer .tf-point-effort', 'low');
    await audit('point effort saved', () => $('.tf-drawer .tf-point-effort')?.value === 'low');
    await closeDrawer();
    await drawer(fixture.session);
    check($('.tf-drawer .tf-point-effort')?.value === 'low', 'Point lost its effort');
    const card = `.tf-node-card[data-point-id="${fixture.session.id}"]`;
    check(!$(card + ' .tf-node-effort'), 'a run that recorded no effort must not borrow the current one');
    check(!!find('.tf-drawer .tf-point-used', '未记录'), 'an older run should say its model was not recorded');
    await click('.tf-drawer button', '恢复默认');
    await audit('point effort reset', () => $('.tf-drawer .tf-point-effort')?.value === 'medium' && !find('.tf-drawer button', '恢复默认'));
    await closeDrawer();
    await drawer(fixture.failed);
    const model = $('.tf-point-model');
    check(model.value.length > 50 && model.title === model.value, 'long model name unavailable');
    await closeDrawer();
  });
  scenarios.set('save before run', async () => {
    const { fetch } = window;
    const reply = Promise.withResolvers();
    const requests = [];
    const draft = 'Run the revised simulation.';
    const url = '/api/points/' + fixture.session.id;
    const actions = '.tf-point-actions button';
    window.fetch = async (path, init) => {
      if (path.endsWith('/run')) {
        requests.push([path, JSON.parse(init.body).mode]);
        return Response.json({});
      }
      if (path === url && init?.method === 'PATCH') {
        requests.push([path, JSON.parse(init.body).prompt]);
        if (requests.length === 1) return reply.promise;
        // A save answers with the saved Point, which the drawer shows without waiting for the graph.
        const graph = await (await fetch('/api/goals/' + fixture.session.goalId + '/graph')).json();
        return Response.json({ point: { ...graph.points.find(p => p.id === fixture.session.id), prompt: draft }, staledPointIds: [] });
      }
      if (path.endsWith('/graph') && requests.length >= 2) {
        const graph = await (await fetch(path, init)).json();
        graph.points.find(p => p.id === fixture.session.id).prompt = draft;
        return Response.json(graph);
      }
      return fetch(path, init);
    };
    try {
      await drawer(fixture.spawned);
      setVal($('#drawer-prompt'), draft);
      await frame();
      check(!!find(actions, '保存并运行'), 'first run must advertise saving');
      await click('.tf-drawer button', '撤销');
      check($('#drawer-prompt').value === fixture.spawned.prompt && !requests.length, 'undo changed the server');
      setVal($('#drawer-prompt'), draft);
      await click('.tf-drawer section button', '保存');
      await wait(() => !find('.tf-drawer button', '撤销'), 'standalone save');
      const graph = await (await fetch('/api/goals/' + fixture.spawned.goalId + '/graph')).json();
      check(graph.points.find(p => p.id === fixture.spawned.id).prompt === draft && !requests.length,
        'standalone save must persist the draft without running');
      await closeDrawer();
      await drawer(fixture.session);
      choose('.tf-drawer [aria-label="下次运行模式"]', 'fresh');
      setVal($('#drawer-prompt'), draft);
      await audit('dirty rerun');
      const run = find(actions, '保存并重跑');
      if (!run) throw new Error('dirty rerun must advertise saving');
      run.click();
      await frame();
      run.click();
      check(run.disabled && run.innerText.includes('保存中…') && requests.length === 1 && requests[0][1] === draft,
        'save must block a second click and precede any run: ' + JSON.stringify(requests));
      reply.resolve(Response.json({ error: 'Test save failure' }, { status: 409 }));
      await wait(() => !!find('.tf-toast', 'Test save failure'), 'failed save notification');
      check(!run.disabled && $('#drawer-prompt').value === draft && requests.length === 1, 'failed save lost draft or ran');
      find('.tf-toast', 'Test save failure').querySelector('button').click();
      await click(actions, '保存并重跑');
      await audit('saved rerun', () => !!$('.tf-point-actions [aria-label="重跑"]:enabled'));
      check(JSON.stringify(requests) === JSON.stringify([[url, draft], [url, draft], [url + '/run', 'fresh']]),
        'retry must save and then run exactly once with the chosen mode: ' + JSON.stringify(requests));
      await closeDrawer();
    } finally { window.fetch = fetch; }
  });

  scenarios.set('rerun completion', async () => {
    const { fetch } = window;
    const url = '/api/points/' + fixture.session.id;
    const actions = '.tf-point-actions button';
    const refresh = () => fetch(url, { method: 'PATCH', body: JSON.stringify({ title: fixture.session.title }) });
    const late = Promise.withResolvers();
    let phase = 'idle';
    window.fetch = async (path, init) => {
      if (path === url + '/run') {
        phase = 'running';
        return Response.json({});
      }
      if (!path.endsWith('/graph') || phase === 'idle') return fetch(path, init);
      const graph = await (await fetch(path, init)).json();
      const point = graph.points.find(p => p.id === fixture.session.id);
      point.activeRunId = point.lastRunId;
      graph.liveRunIds.push(point.activeRunId);
      graph.runsByPoint[point.id][0].status = 'running';
      if (phase !== 'committed') point.status = 'running';
      if (phase === 'delay') {
        phase = 'idle';
        await late.promise;
      }
      return Response.json(graph);
    };
    try {
      await drawer(fixture.session);
      await click(actions, '重跑');
      await audit('live rerun', () => !!find(actions + ':enabled', '停止') &&
        !!find('.tf-context-head', '本次运行实际输入') &&
        !find('.tf-context-head', '若再次运行') && !find('.tf-context-head', '即将运行上下文'));
      phase = 'committed';
      await refresh();
      await audit('committed before exit stays running', () => {
        const card = find('.tf-node-card', fixture.session.title);
        return card?.dataset.status === 'running'
          && card.dataset.live === 'true'
          && !!card.querySelector('.tf-run-progress')
          && (card.textContent ?? '').includes('运行中')
          && !(card.textContent ?? '').includes('已完成');
      });
      check(!!find(actions + ':enabled', '停止') && !find(actions, '重跑'), 'committed live point must keep Stop and hide rerun');
      await click('.tf-viewbar [role="tab"]', '列表');
      check(find('tbody tr', fixture.session.title).textContent.includes('停止'), 'list must keep Stop while live');
      await click('.tf-viewbar [role="tab"]', '图谱');
      phase = 'delay';
      await refresh();
      await wait(() => phase === 'idle', 'old graph in flight');
      await refresh();
      await wait(() => !!$('.tf-drawer [aria-label="下次运行模式"]'), 'worker exit');
      late.resolve();
      await audit('late graph after exit');
      check(!!find(actions + ':enabled', '重跑') && !find(actions, '停止'), 'older graph resurrected Stop');
      await closeDrawer();
    } finally { late.resolve(); window.fetch = fetch; }
  });

  scenarios.set('paste images', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 96;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#eeeeff';
    ctx.fillRect(0, 0, 160, 96);
    ctx.fillStyle = '#5157d7';
    [30, 54, 42, 72].forEach((h, i) => ctx.fillRect(16 + i * 36, 84 - h, 20, h));
    const png = await new Promise(resolve => canvas.toBlob(resolve));
    function paste(input, count, image = png) {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'clipboard');
      for (let i = 0; i < count; i++) clipboardData.items.add(new File([image], 'chart.png', { type: 'image/png' }));
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData });
      input.dispatchEvent(event);
      check(event.defaultPrevented === !!count, 'intercept only image paste');
    }
    const { fetch } = window;
    let created;
    const sent = [];
    const patched = [];
    // The status of each save the server answered.
    const answered = [];
    // Set to hold graph reads or a save back, or to refuse a save once released, so requests are answered in a chosen order.
    let reads, refuse, hold;
    window.fetch = async (path, init) => {
      if (init?.method === 'PATCH' && path.includes('/api/points/')) patched.push(JSON.parse(init.body).prompt);
      if (init?.method === 'PATCH') await hold;
      if (refuse && init?.method === 'PATCH') {
        await refuse;
        return Response.json({ error: 'Test conflict' }, { status: 409 });
      }
      if (reads && path.endsWith('/graph')) {
        const response = await fetch(path, init);
        await new Promise(resolve => reads.push(resolve));
        return response;
      }
      if (init?.method === 'POST' && path.endsWith('/points')) {
        const response = await fetch(path, init);
        created = (await response.clone().json()).point.id;
        return response;
      }
      if (/\/(answer|run)$/.test(path)) {
        sent.push(JSON.parse(init.body));
        return Response.json({ error: 'Test attachment failure' }, { status: 409 });
      }
      const response = await fetch(path, init);
      if (init?.method === 'PATCH') answered.push(response.status);
      return response;
    };
    const thumbs = '.tf-pasted-images .tf-thumbnail';
    try {
      await drawer(fixture.gate);
      const box = $('.tf-drawer form textarea');
      paste(box, 0);
      paste(box, 2);
      await audit('decision images', () => all(thumbs + ' img').filter(img => img.naturalWidth === 160).length === 2);
      const second = all(thumbs + ' img')[1];
      await click(thumbs);
      await audit('pasted preview', () => $('.tf-image-preview[open] img')?.naturalWidth === 160);
      await click('.tf-image-preview button');
      await click('.tf-pasted-images .tf-icon-btn');
      check($(thumbs + ' img') === second && second.naturalWidth === 160, 'second image lost after removal');
      await click('.tf-drawer form button', '只保存并结束本步');
      await wait(() => !!find('.tf-toast', 'Test attachment failure'), 'answer rejected');
      check(!sent[0].rerunPoint && /^!\[图片 1\]\(\/api\/attachments\/[a-f0-9]{64}\.png\)$/.test(sent[0].answer) &&
        $(thumbs + ' img') === second && !box.value, 'image-only answer or retry lost');
      find('.tf-toast', 'Test attachment failure').querySelector('button').click();
      await click('.tf-pasted-images .tf-icon-btn');
      await closeDrawer();
      await drawer(fixture.rich);
      await click('.tf-point-actions button', '续接');
      paste($('#cp-prompt'), 1);
      choose('#cp-harness', 'cursor');
      await audit('cursor images', () => !!find('.tf-create-dock button:enabled', '创建并运行') && !!find('.tf-create-dock button:enabled', '仅创建'));
      await click('.tf-create-dock button', '取消');
      await click('.tf-confirm[open] button', '放弃草稿');
      await wait(() => !$('.tf-create-dock'), 'cursor image draft discarded');
      await closeDrawer();
      await drawer(fixture.stale);
      await click('.tf-point-actions button', '续接');
      paste($('#cp-prompt'), 1);
      await audit('unfinished upstream image', () => !!find('.tf-create-dock button:enabled', '仅创建') && !!$(thumbs));
      check(!find('.tf-create-dock button', '创建并运行'), 'unfinished upstream can run');
      $('#cp-prompt').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      const saved = '.tf-drawer :not(.tf-draft-conflict) > .tf-pasted-images .tf-thumbnail img[src^="/api/attachments/"]';
      await audit('saved image', () => !$('#cp-prompt') && $(saved)?.naturalWidth === 160);
      // The box and the thumbnail name the image; nobody reads the link itself.
      check($('#drawer-prompt').value === '[图片 1]' && $(saved).alt === '图片 1' && sent.length === 1 &&
        !$('.tf-drawer-body').innerText.includes('/api/attachments/'), 'image-only create started a run, lost image or shows its link');
      check(!!find('.tf-point-actions button:enabled', '运行'), 'saved image cannot run');
      await click('.tf-drawer .tf-thumbnail');
      await audit('saved preview', () => $('.tf-image-preview[open] img')?.naturalWidth === 160);
      await click('.tf-image-preview button');
      paste($('#drawer-prompt'), 1);
      await wait(() => !!$('.tf-pasted-images .tf-icon-btn'), 'paste into existing Cursor point');
      check(!!find('.tf-point-actions button:enabled', '保存并运行'), 'draft image cannot run');
      await click('.tf-drawer .tf-btn-sm.tf-btn-primary', '保存');
      await audit('cursor save only', () => $('#drawer-prompt').value === '[图片 1]\n\n[图片 2]' &&
        !$('.tf-pasted-images .tf-icon-btn') && sent.length === 1);
      // A later paste continues the numbering, in the language of the interface. Edited text keeps its images.
      choose('.tf-language', 'en');
      await wait(() => document.documentElement.lang === 'en', 'English');
      const prompt = $('#drawer-prompt');
      setVal(prompt, 'Compare [图片 2](before) with（[图片 1]）');
      paste(prompt, 1);
      await click('.tf-drawer .tf-btn-sm.tf-btn-primary', 'Save');
      // Saving text with a new image leaves nothing to save: a second save would send the text without the new image.
      await audit('pasted image labels en', () => $('#drawer-prompt').value === 'Compare [图片 2](before) with（[图片 1]）\n\n[Image 3]' &&
        !find('.tf-drawer .tf-btn-sm.tf-btn-primary', 'Save') && !find('.tf-drawer button', 'Undo'));
      const link = sent[0].answer.slice('![图片 1]'.length);
      check(patched.at(-1) === 'Compare ![图片 2]' + link + '(before) with（![图片 1]' + link + '）\n\n![Image 3]' + link,
        'saved text lost an image link: ' + patched.at(-1));
      choose('.tf-language', 'zh-CN');
      await wait(() => document.documentElement.lang === 'zh-CN', 'Chinese');
      // Older text can hold two different images under one name. Each keeps the number it is shown with after a save.
      ctx.fillRect(0, 0, 8, 8);
      paste(prompt, 1, await new Promise(resolve => canvas.toBlob(resolve)));
      await click('.tf-drawer .tf-btn-sm.tf-btn-primary', '保存');
      await wait(() => prompt.value.endsWith('[图片 4]'), 'second image saved');
      const other = patched.at(-1).split('![图片 4]')[1];
      check(other !== link, 'second image is not a different file');
      await fetch('/api/points/' + created, { method: 'PATCH', body: JSON.stringify({ prompt: '![图片 1]' + link + ' ![图片 1]' + other }) });
      await wait(() => prompt.value === '[图片 1] [图片 2]', 'images sharing a name');
      setVal(prompt, '[图片 2](before) [图片 1]');
      await click('.tf-drawer .tf-btn-sm.tf-btn-primary', '保存');
      await wait(() => patched.at(-1) === '![图片 2]' + other + '(before) ![图片 1]' + link, 'swapped images saved under their numbers');
      await audit('swapped image labels', () => prompt.value === '[图片 2](before) [图片 1]' && !find('.tf-drawer .tf-btn-sm.tf-btn-primary', '保存'));
      // A save's own read of the graph is overtaken by a later one, so the save ends before the page shows its text.
      // What is typed then keeps the label of the image that save uploaded, and the next save keeps the image.
      const elsewhere = body => fetch('/api/points/' + created, { method: 'PATCH', body: JSON.stringify(body) });
      const save = () => click('.tf-drawer .tf-btn-sm.tf-btn-primary', '保存');
      reads = [];
      setVal(prompt, prompt.value + ' more');
      ctx.fillRect(0, 0, 16, 16);
      paste(prompt, 1, await new Promise(resolve => canvas.toBlob(resolve)));
      await save();
      await wait(() => reads.length > 0, 'the read that follows the save');
      const before = reads.length;
      await elsewhere({ title: 'Renamed elsewhere' });
      await wait(() => reads.length > before, 'a later read to overtake it');
      reads.splice(0, reads.length - 1).forEach(answer => answer());
      await wait(() => !prompt.disabled, 'the save to end');
      // The thumbnails are the draft's, so the new image shows with its label.
      check(prompt.value === '[图片 2](before) [图片 1] more\n\n[图片 3]' && all(saved).length === 3,
        'a finished save shows its text, image label and image before the graph does: ' + prompt.value);
      setVal(prompt, prompt.value + ' typed');
      reads.splice(0).forEach(answer => answer());
      reads = undefined;
      await audit('typed before a save shows', () => all(saved).length === 3 && !!find('.tf-drawer-title', 'Renamed elsewhere'));
      check(prompt.value === '[图片 2](before) [图片 1] more\n\n[图片 3] typed', 'keep text typed before a save shows, with its image label: ' + prompt.value);
      const withImage = patched.at(-1);
      await save();
      await wait(() => !find('.tf-drawer button', '撤销'), 'typed text saved');
      check(patched.at(-1) === withImage + ' typed' && all(saved).length === 3, 'the next save lost the image: ' + patched.at(-1));
      // A change from elsewhere shows while a save is on its way, and the save is then refused.
      // The draft and its pasted image stay, with the text saved elsewhere under them and the choice between the two.
      let answer;
      refuse = new Promise(resolve => { answer = resolve; });
      const sentSaves = patched.length;
      setVal(prompt, 'Mine');
      paste(prompt, 1);
      await save();
      await wait(() => patched.length > sentSaves, 'the save to be sent');
      await elsewhere({ prompt: 'Elsewhere', title: 'Renamed again' });
      await wait(() => !!find('.tf-drawer-title', 'Renamed again'), 'the change from elsewhere to show');
      answer();
      await wait(() => !!find('.tf-toast', 'Test conflict'), 'the save to be refused');
      refuse = undefined;
      find('.tf-toast', 'Test conflict').querySelector('button').click();
      await audit('refused save keeps the draft', () => !prompt.disabled && !!find('.tf-draft-conflict', 'Elsewhere'));
      check(prompt.value === 'Mine' && all('.tf-pasted-images .tf-icon-btn').length === 1, 'a refused save lost the draft or its image: ' + prompt.value);
      const over = () => click('.tf-draft-conflict button', '用我的草稿覆盖');
      await over();
      await wait(() => prompt.value === 'Mine\n\n[图片 1]' && !find('.tf-drawer button', '撤销') && all(saved).length === 1, 'the kept draft saved');
      // A result typed in while it saves stays in its open editor, still to be saved.
      let release;
      hold = new Promise(resolve => { release = resolve; });
      await click('.tf-drawer button', '编辑结论');
      const result = '.tf-drawer form textarea';
      setVal($(result), 'First');
      await click('.tf-drawer form button', '保存结论');
      await wait(() => !!find('.tf-drawer form button', '保存…'), 'the result save to start');
      setVal($(result), 'First, then more');
      release();
      hold = undefined;
      await audit('typed while a result saves', () => !!find('.tf-drawer form button:enabled', '保存结论'));
      check($(result)?.value === 'First, then more', 'a finished save dropped the result typed meanwhile: ' + $(result)?.value);
      await click('.tf-drawer form button', '保存结论');
      await wait(() => !$(result) && !!find('.tf-drawer-body .tf-md', 'First, then more'), 'the typed result saved');
      // A title that cannot be saved comes back in its editor instead of staying out of sight.
      refuse = Promise.resolve();
      const title = '.tf-drawer-heading input';
      await click('.tf-drawer-title');
      setVal($(title), 'Refused title');
      $(title).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await wait(() => !!find('.tf-toast', 'Test conflict') && $(title)?.value === 'Refused title', 'a refused title to come back');
      refuse = undefined;
      find('.tf-toast', 'Test conflict').querySelector('button').click();
      $(title).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wait(() => !$(title) && !!find('.tf-drawer-title', 'Renamed again'), 'the title left as saved');
      // A title saves once at a time. While one save waits the title cannot be edited again, so an older answer
      // cannot land on top of a newer title.
      hold = new Promise(resolve => { release = resolve; });
      const titleSaves = patched.length;
      await click('.tf-drawer-title');
      setVal($(title), 'First title');
      $(title).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await wait(() => patched.length > titleSaves, 'the title save to be sent');
      await audit('title saving', () => !$(title) && $('.tf-drawer-title')?.disabled === true);
      release();
      hold = undefined;
      await wait(() => !!find('.tf-drawer-title:enabled', 'First title'), 'the title saved');
      check(patched.length === titleSaves + 1, 'a title was saved more than once');
      // An open editor with nothing typed shows a title changed elsewhere, and closing it saves nothing.
      await click('.tf-drawer-title');
      await elsewhere({ title: 'Titled elsewhere' });
      await wait(() => $(title)?.value === 'Titled elsewhere', 'an open title editor to show the new title');
      $(title).dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await wait(() => !$(title) && !!find('.tf-drawer-title', 'Titled elsewhere'), 'the title editor to close');
      check(patched.length === titleSaves + 1, 'closing a title editor with nothing typed saved it');
      // Someone else puts another image behind the same name while the brief is edited. The draft goes on showing
      // the image it had, stays unsaved even when the words come to match, and saves the image it shows once the
      // person writes it over the other.
      const shown = () => all(saved).map(img => img.getAttribute('src')).join();
      const mine = shown();
      const theirs = [link, other].map(url => url.slice(1, -1)).find(url => url !== mine);
      check(/^\/api\/attachments\/[a-f0-9]{64}\.png$/.test(mine) && !!theirs, 'expected one saved image and another to swap in: ' + mine);
      const swap = async (words, title) => {
        await elsewhere({ prompt: words + '\n\n![图片 1](' + theirs + ')', title });
        await wait(() => !!find('.tf-drawer-title', title), 'the swapped image to reach the page');
      };
      setVal(prompt, 'Mine, edited\n\n[图片 1]');
      await swap('Theirs', 'Swapped elsewhere');
      await audit('image swapped under an edit', () => !!find('.tf-draft-conflict', 'Theirs'));
      const told = all('.tf-draft-conflict img').map(img => img.getAttribute('src')).join();
      check(told === theirs, 'the notice should show the image saved elsewhere: ' + told);
      check(shown() === mine, 'an edited draft shows the image swapped in elsewhere: ' + shown());
      await swap('Mine, edited', 'Swapped again');
      check(shown() === mine && !!find('.tf-draft-conflict', 'Mine, edited'),
        'the same words with another image took the draft\'s image or left nothing to save: ' + shown());
      await over();
      await wait(() => !$('.tf-draft-conflict') && !find('.tf-drawer button', '撤销'), 'the edited draft saved');
      check(patched.at(-1) === 'Mine, edited\n\n![图片 1](' + mine + ')' && shown() === mine, 'saved another image than the one shown: ' + patched.at(-1));
      // A draft with no edit takes the new image, and so does Undo.
      await swap('Theirs', 'Swapped unedited');
      await wait(() => shown() === theirs, 'a draft with no edit to show the new image');
      // A save is held up, the drawer is closed and opened again, and a newer save of the same text is answered first.
      // The older save was made on the text before that one: the server refuses it, and the newer text stays.
      const stored = async () => (await (await fetch('/api/goals/' + fixture.stale.goalId + '/graph')).json()).points.find(p => p.id === created);
      let titled = 'Swapped unedited';
      const fields = {
        title: {
          read: point => point.title,
          type: async text => {
            await click('.tf-drawer-title');
            setVal($(title), text);
            $(title).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          },
          shows: text => !!find('.tf-drawer-title:enabled', text),
        },
        brief: {
          read: point => point.prompt,
          type: async text => {
            setVal($('#drawer-prompt'), text);
            await save();
          },
          shows: text => $('#drawer-prompt')?.value === text && !find('.tf-drawer button', '撤销'),
        },
        result: {
          read: point => point.conclusion?.summary,
          type: async text => {
            await click('.tf-drawer button', '编辑结论');
            setVal($(result), text);
            await click('.tf-drawer form button', '保存结论');
          },
          shows: text => !$(result) && !!find('.tf-drawer-body .tf-md', text),
        },
      };
      const refusal = () => find('.tf-toast', '内容已在别处更新');
      for (const [name, field] of Object.entries(fields)) {
        const [older, newer] = ['Late ' + name, 'Newer ' + name];
        const [saves, answers] = [patched.length, answered.length];
        hold = new Promise(resolve => { release = resolve; });
        await field.type(older);
        await wait(() => patched.length > saves, 'the older ' + name + ' save to be sent');
        hold = undefined;
        await closeDrawer();
        await click('.tf-node-card', titled);
        await wait(() => drawerShows({ title: titled }), 'the drawer to open again');
        await field.type(newer);
        await wait(() => answered.length > answers && field.shows(newer), 'the newer ' + name + ' to be saved');
        console.debug('refusal expected', 409, location.origin + '/api/points/' + created);
        release();
        await wait(() => answered.length > answers + 1, 'the older ' + name + ' save to be answered');
        const kept = field.read(await stored());
        check(kept === newer, 'a ' + name + ' save answered late wrote over the newer one: ' + kept);
        if (name === 'title') titled = kept;
        await wait(() => !!refusal() || field.shows(older), 'the older ' + name + ' save to be refused, or to show');
        check(answered.at(-1) === 409 && !!refusal(), 'a ' + name + ' save made on an older text should be refused, and say so');
        refusal()?.querySelector('button').click();
        await audit('late ' + name + ' save refused', () => !refusal() && field.shows(kept));
      }
      // The same from another tab: the Point is changed there while a save is held up. The save is refused, the draft
      // stays, and saved again on the Point as it now is, it goes through.
      const [saves, answers] = [patched.length, answered.length];
      hold = new Promise(resolve => { release = resolve; });
      setVal($('#drawer-prompt'), 'Mine, in this tab');
      await save();
      await wait(() => patched.length > saves, 'the save to be sent');
      hold = undefined;
      await elsewhere({ title: 'Other tab' });
      await wait(() => !!find('.tf-drawer-title', 'Other tab'), 'the change from the other tab to show');
      console.debug('refusal expected', 409, location.origin + '/api/points/' + created);
      release();
      await wait(() => !!refusal(), 'a save made before the other tab\'s change to be refused');
      refusal().querySelector('button').click();
      await audit('save refused for another tab', () => !refusal() && !!find('.tf-drawer .tf-btn-sm.tf-btn-primary', '保存'));
      check($('#drawer-prompt').value === 'Mine, in this tab' && !!find('.tf-drawer button', '撤销'), 'a refused save lost its draft: ' + $('#drawer-prompt').value);
      await save();
      await wait(() => answered.length === answers + 2 && !find('.tf-drawer button', '撤销'), 'the kept draft to be saved');
      const both = await stored();
      check(answered.at(-1) === 200 && both.prompt === 'Mine, in this tab' && both.title === 'Other tab',
        'saving again after a refusal should keep both changes: ' + both.title + ' / ' + both.prompt);
      await closeDrawer();
      await fetch('/api/points/' + created, { method: 'DELETE' });
    } finally { window.fetch = fetch; }
  });

  // Two tabs on one Point. The other tab is played by plain requests; this one is the page.
  scenarios.set('edits in two tabs', async () => {
    const { fetch } = window;
    const goalId = fixture.stale.goalId;
    const json = (method, body) => ({ method, body: JSON.stringify(body) });
    const { point: made } = await (await fetch('/api/goals/' + goalId + '/points', json('POST', { title: 'Two tabs', prompt: 'Saved brief' }))).json();
    const url = '/api/points/' + made.id;
    const stored = async () => (await (await fetch('/api/goals/' + goalId + '/graph')).json()).points.find(p => p.id === made.id);
    // Every save this tab sends, with its answer once it has one. `hold` keeps a save from reaching the server yet.
    const sent = [];
    let hold;
    // The time of the newest Point this tab has read.
    let told = '';
    window.fetch = async (path, init) => {
      if (path.endsWith('/graph')) {
        const response = await fetch(path, init);
        const at = (await response.clone().json()).points.find(p => p.id === made.id)?.updatedAt ?? '';
        if (at > told) told = at;
        return response;
      }
      if (path !== url || init?.method !== 'PATCH') return fetch(path, init);
      const save = JSON.parse(init.body);
      sent.push(save);
      await hold;
      const response = await fetch(path, init);
      save.status = response.status;
      return response;
    };
    const title = '.tf-drawer-heading input';
    const result = '.tf-drawer form textarea';
    const notice = () => $('.tf-drawer .tf-draft-conflict');
    const refusal = () => find('.tf-toast', '内容已在别处更新');
    const enter = () => $(title).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const fields = {
      title: {
        write: text => ({ title: text }),
        read: point => point.title,
        open: () => click('.tf-drawer-title'),
        box: () => $(title),
        save: enter,
        plain: () => false,
        shows: text => !$(title) && !!find('.tf-drawer-title:enabled', text),
      },
      brief: {
        write: text => ({ prompt: text }),
        read: point => point.prompt,
        open: () => {},
        box: () => $('#drawer-prompt'),
        save: () => click('.tf-drawer .tf-btn-sm.tf-btn-primary', '保存'),
        plain: () => !!find('.tf-drawer .tf-btn-sm.tf-btn-primary', '保存') || !!find('.tf-drawer button', '撤销'),
        shows: text => $('#drawer-prompt')?.value === text && !find('.tf-drawer button', '撤销'),
      },
      result: {
        write: text => ({ conclusion: { summary: text, artifacts: [], highlights: [], updatedAt: new Date().toISOString(), source: 'human_edit' } }),
        read: point => point.conclusion?.summary,
        open: () => click('.tf-drawer button', '编辑结论'),
        box: () => $(result),
        save: () => click('.tf-drawer form button', '保存结论'),
        plain: () => !!find('.tf-drawer form button', '保存结论'),
        shows: text => !$(result) && !!find('.tf-drawer-body .tf-md', text),
      },
    };
    async function reopen() {
      if ($('.tf-drawer')) await closeDrawer();
      const point = await stored();
      await click('.tf-node-card', point.title);
      await wait(() => drawerShows(point), 'the drawer to open again');
    }
    // One part failing leaves the others to be checked, each from a drawer opened anew.
    async function part(name, run) {
      try {
        await run();
      } catch (error) {
        check(false, name + ': ' + error.message);
        hold = undefined;
        for (const toast of all('.tf-toast button')) toast.click();
        await reopen();
      }
    }
    const settle = async () => { for (let i = 0; i < 12; i++) await frame(); };
    try {
      await wait(() => !!find('.tf-node-card', 'Two tabs'), 'the new Point to show');
      await reopen();
      for (const [name, field] of Object.entries(fields)) {
        const other = async text => {
          const { point } = await (await fetch(url, json('PATCH', field.write(text)))).json();
          await wait(() => told >= point.updatedAt, 'this tab to read the ' + name + ' saved in the other');
          await settle();
          return point;
        };
        // This tab's save is on its way when the other tab saves. The server refuses it. Closing that notice and
        // leaving the box send nothing more: the title used to be saved again right then, over the other tab's.
        await part(name + ' saved in both tabs', async () => {
          const [mine, theirs] = ['Mine ' + name, 'Theirs ' + name];
          await field.open();
          setVal(field.box(), mine);
          const count = sent.length;
          let release;
          hold = new Promise(resolve => { release = resolve; });
          await field.save();
          await wait(() => sent.length > count, 'the ' + name + ' save to be sent');
          hold = undefined;
          await other(theirs);
          console.debug('refusal expected', 409, location.origin + url);
          release();
          await wait(() => !!refusal() && field.box()?.value === mine, 'the ' + name + ' save to be refused, with the draft left in its box');
          check(sent[count].status === 409, 'a ' + name + ' save made before the other tab\'s should be refused: ' + sent[count].status);
          refusal().querySelector('button').click();
          field.box().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
          await settle();
          const kept = field.read(await stored());
          check(sent.length === count + 1 && kept === theirs,
            'closing the notice of a refused ' + name + ' save, or leaving its box, saved it again over the other tab\'s: ' + kept);
          // The other tab's text is shown under the draft, with the choice between the two in place of a plain save.
          await wait(() => !!notice()?.textContent.includes(theirs), 'the other tab\'s ' + name + ' to show under the refused draft, with the choice between them');
          await audit(name + ' refused for another tab', () => !refusal());
          check(field.box().value === mine && !field.plain(), 'a refused ' + name + ' draft should stay, with no plain save: ' + field.box().value);
          await click('.tf-draft-conflict button', '放弃我的草稿');
          await wait(() => !notice() && field.shows(theirs), 'the other tab\'s ' + name + ' to be taken');
          check(sent.length === count + 1 && field.read(await stored()) === theirs, 'dropping a ' + name + ' draft should send nothing');
        });
        // This tab only types, the other saves, this tab reads the saved Point. Its draft is still an edit of the
        // older text: a save used to go through then, on the newer Point, and write over the other tab's with no word.
        await part(name + ' typed before the other tab saved', async () => {
          const [mine, theirs] = ['Mine again ' + name, 'Theirs again ' + name];
          await field.open();
          setVal(field.box(), mine);
          const count = sent.length;
          const newer = await other(theirs);
          await wait(() => !!notice()?.textContent.includes(theirs), 'the other tab\'s ' + name + ' to show under the draft, with the choice between them');
          await audit(name + ' changed in another tab');
          check(field.box().value === mine && !field.plain() && sent.length === count,
            'an edited ' + name + ' should stay, unsent, with no plain save: ' + field.box().value);
          field.box().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
          await settle();
          check(sent.length === count && field.box()?.value === mine, 'leaving the box of an edited ' + name + ' sent it');
          if (name === 'title') {
            // Enter is a plain save. It names the Point the title was typed on, so the server refuses it.
            console.debug('refusal expected', 409, location.origin + url);
            enter();
            await wait(() => !!refusal() && $(title)?.value === mine, 'a plain save of the older title to be refused');
            check(sent.at(-1).status === 409 && sent.at(-1).baseUpdatedAt < newer.updatedAt, 'a plain save should name the older Point');
            refusal().querySelector('button').click();
            await wait(() => !refusal() && !!notice(), 'the choice to show again');
          }
          const kept = field.read(await stored());
          check(kept === theirs, 'an edit made before the other tab\'s save wrote over it unasked: ' + kept);
          await click('.tf-draft-conflict button', '用我的草稿覆盖');
          await wait(() => sent.at(-1).status === 200 && !notice() && field.shows(mine), 'the ' + name + ' draft to be written over the other tab\'s');
          check(sent.at(-1).baseUpdatedAt === newer.updatedAt && field.read(await stored()) === mine,
            'writing over should be made on the Point the other tab saved');
        });
        // A long text from elsewhere, opened in full, scrolls inside the notice: the choice under it stays on screen.
        // While the brief waits on that choice, Run (which would save it first) is off and says why.
        await part('a long ' + name + ' saved elsewhere', async () => {
          const theirs = ('Long ' + name + ' from elsewhere. ').repeat(120).trim();
          await field.open();
          setVal(field.box(), 'Mine long ' + name);
          await other(theirs);
          await wait(() => !!notice()?.textContent.includes('Long ' + name), 'the long ' + name + ' to show under the draft');
          await click('.tf-draft-conflict .tf-decisions-more');
          const text = notice().querySelector('.tf-decisions-text');
          await wait(() => text.hasAttribute('data-full'), 'the long ' + name + ' to open in full');
          await audit('long ' + name + ' changed elsewhere, opened in full');
          check(text.scrollHeight > text.clientHeight, 'the long ' + name + ' should scroll inside the notice');
          for (const button of notice().querySelectorAll(':scope > :last-child button')) {
            // The details body scrolls, so there a choice only has to be reachable. The title's sits in the header,
            // which does not scroll: scrolling it there by script would hide a choice a person cannot reach.
            if (name !== 'title') button.scrollIntoView({ block: 'nearest' });
            await frame();
            const box = button.getBoundingClientRect();
            check(box.top >= 0 && box.bottom <= innerHeight, `the ${name} choice "${button.textContent}" is off screen: ${Math.round(box.top)}..${Math.round(box.bottom)} of ${innerHeight}`);
          }
          const run = $('.tf-drawer button[title*="意图与要求已在别处更新"]');
          check(name === 'brief' ? !!run?.disabled : !run, 'Run should be off, saying why, only while the brief waits on the choice');
          await click('.tf-draft-conflict button', '放弃我的草稿');
          await wait(() => !notice() && field.shows(theirs), 'the long ' + name + ' to be taken');
          check(!$('.tf-drawer button[title*="意图与要求已在别处更新"]'), 'Run should be back once the choice is made');
        });
      }
      // A box emptied by hand stays empty, saves as empty and opens empty.
      await part('an emptied brief', async () => {
        const box = () => $('#drawer-prompt');
        check(box().value !== '', 'expected a brief to empty');
        setVal(box(), '');
        await frame();
        if (box().value !== '') throw new Error('the saved text came back into the emptied box: ' + box().value);
        await fields.brief.save();
        await wait(() => sent.at(-1).prompt === '' && sent.at(-1).status === 200 && fields.brief.shows(''), 'the empty brief to be saved');
        check((await stored()).prompt === '', 'an emptied brief was saved with text');
        await reopen();
        check(box().value === '', 'an emptied brief opened with text again: ' + box().value);
      });
      await part('an emptied result', async () => {
        const shown = (await stored()).conclusion.summary;
        await fields.result.open();
        setVal($(result), '');
        await frame();
        if ($(result).value !== '') throw new Error('the saved text came back into the emptied box: ' + $(result).value);
        await fields.result.save();
        await wait(() => sent.at(-1).status === 200 && !$(result), 'the empty result to be saved');
        check(!(await stored()).conclusion?.summary, 'an emptied result was saved with text');
        await reopen();
        check(!find('.tf-drawer-body .tf-md', shown), 'an emptied result opened with text again');
        await fields.result.open();
        await audit('emptied brief and result', () => $(result)?.value === '' && $('#drawer-prompt').value === '');
      });
      await closeDrawer();
    } finally {
      window.fetch = fetch;
      await fetch(url, { method: 'DELETE' });
    }
  });

  scenarios.set('human gate', async () => {
    await drawer(fixture.gate);
    const decision = '.tf-drawer form:has(textarea[placeholder="输入决策答复…"])';
    check(!!find(decision, 'Approve the revised risk budget?') && !!find(decision + ' button', 'Revise'),
      '.tf-drawer: missing question or option');
    const details = $('.tf-drawer-body');
    check($(decision).parentElement === details, 'the question should scroll away with the details');
    // Once the question scrolls away, the action bar offers a way back to it.
    check(!$('.tf-back-to-question'), 'no way back while the question is in view');
    details.scrollTop = details.scrollHeight;
    const questionBottom = () => $(decision).getBoundingClientRect().bottom - details.getBoundingClientRect().top;
    if (questionBottom() <= 0) {
      await audit('question out of view', () => !!find('.tf-point-actions .tf-back-to-question', '回到问题'));
      $('.tf-back-to-question').click();
      await wait(() => !$('.tf-back-to-question') && document.activeElement === $(decision + ' textarea') &&
        questionBottom() > 0, 'back to the question');
    }
    details.scrollTop = 0;
    // A person at a gate reads what a downstream agent would be given.
    const post = { method: 'POST', headers: { 'content-type': 'application/json' } };
    const edges = [];
    let edge;
    let reopen;
    try {
      for (const input of [fixture.rich, fixture.session]) {
        const { edge: created } = await (await window.fetch('/api/goals/' + fixture.session.goalId + '/edges', {
          ...post, body: JSON.stringify({ fromPointId: input.id, toPointId: fixture.gate.id }),
        })).json();
        edges.push(created.id);
        if (input === fixture.rich) edge = created;
      }
      await audit('inputs to review', () => !!find('.tf-drawer-body > .tf-section:first-child button', fixture.rich.title) &&
        !!find('.tf-drawer-body > .tf-section:first-child .tf-md', 'Position limits') && !!$(decision));
      check(!all('.tf-drawer-body li').some(li => li.textContent === 'exposure'),
        'an upstream result shows its text and files, not its highlights');
      // A long upstream opens as a few lines, so the question stays near; a short one needs no toggle.
      const inputs = '.tf-drawer-body > .tf-section:first-child';
      const [long, short] = all(inputs + ' .tf-conclusion-preview');
      const more = $(inputs + ' .tf-conclusion-toggle');
      const height = () => long.getBoundingClientRect().height;
      const collapsed = height();
      check(short && all(inputs + ' .tf-conclusion-toggle').length === 1 && long.nextElementSibling === more &&
        collapsed <= 160 && long.scrollHeight > long.clientHeight + 1 &&
        more.ariaExpanded === 'false' && more.textContent === '展开全文', 'a long input should open as a short preview');
      const file = find(inputs + ' .tf-file-card', 'exposure.csv');
      check(visible(file) && !long.contains(file), 'the long input’s file should stay visible outside the clipped preview');
      const answer = () => $(decision + ' textarea').getBoundingClientRect().top - details.getBoundingClientRect().top + details.scrollTop;
      check(answer() <= 700, `the answer box sits ${Math.round(answer())}px down the details`);
      more.click();
      await audit('long input expanded', () => more.ariaExpanded === 'true' && more.textContent === '收起全文' &&
        height() > collapsed + 80 && long.scrollHeight <= long.clientHeight + 1);
      more.click();
      await audit('long input collapsed', () => more.ariaExpanded === 'false' && Math.abs(height() - collapsed) < 1);
      await closeDrawer();
      async function review(name) {
        const selector = name === 'inbox' ? '.tf-inbox-view form' : '.tf-global-inbox form';
        await wait(() => !!find(selector, fixture.gate.title), name + ' decision');
        const form = find(selector, fixture.gate.title);
        const toggle = form.querySelector('button[aria-expanded]');
        check(toggle?.textContent.includes('待审阅') && toggle.ariaExpanded === 'false' && !form.querySelector('.tf-md'),
          name + ' should defer rendering review inputs');
        check(!find('form', 'Publish the notes?').querySelector('button[aria-expanded]'), 'no inputs to review');
        toggle.click();
        await audit(name + ' inputs to review', () => toggle.ariaExpanded === 'true' && form.textContent.includes('trials#1.csv'));
        check([fixture.rich.title, 'Position limits', fixture.session.title, 'Trials complete']
          .every(text => form.innerText.includes(text)), name + ' missing input details');
        check(!form.innerText.includes('No limit breaches'), name + ' should not list highlights');
        const base = '/api/points/' + fixture.session.id + '/file?path=';
        for (const fileName of ['trials#1.csv', 'a%41.txt']) {
          const file = form.querySelector('button.tf-file-card[data-file-path="' + CSS.escape(fileName) + '"]');
          check(file && file.textContent.includes(fileName) && file.title.includes(fileName), 'artifact reveal button: ' + fileName);
        }
        const csvBtn = form.querySelector('button.tf-file-card[data-file-path="trials\\#1.csv"]');
        csvBtn?.click();
        await wait(() => !csvBtn?.disabled, name + ' artifact reveal');
        check(!csvBtn?.querySelector('.tf-file-error'), name + ' artifact reveal failed');
        check(form.querySelector('.tf-thumbnail img')?.getAttribute('src') === base + encodeURIComponent('chart #1%.svg') &&
          find(selector + ' .tf-badge', 'PR #12') &&
          form.querySelector('a.tf-file-card[href="https://example.org/notes"]'), name + ' artifact links');
        check(form.scrollWidth <= form.clientWidth + 1, name + ' inputs overflow the card');
        const expand = form.querySelector('.tf-conclusion-preview[data-clipped] + .tf-conclusion-toggle');
        check(expand?.ariaExpanded === 'false', name + ' long input should open as a short preview');
        expand.click();
        await wait(() => expand.ariaExpanded === 'true' && form.querySelector('.tf-conclusion-preview[data-full]'), name + ' input expanded');
        expand.click();
        await wait(() => expand.ariaExpanded === 'false' && form.querySelector('.tf-conclusion-preview[data-clipped]'), name + ' input collapsed');
        toggle.click();
        await wait(() => !form.querySelector('.tf-md'), name + ' review collapsed');
        return form;
      }
      await view('待处理');
      await review('inbox');
      await openSidebar();
      await click(nav + ' button', '总览');
      await closeSidebar();
      const gate = await review('global inbox');
      // The edges go right after the way back to the Goal, when a page that reopened its stream would not hear of it.
      reopen = holdStreams();
      [...gate.querySelectorAll('button')].find(b => b.textContent === '查看详情').click();
      await wait(() => drawerShows(fixture.gate), 'return to gate');
    } finally {
      for (const id of edges) await window.fetch('/api/edges/' + id, { method: 'DELETE' });
      reopen?.();
    }
    await wait(() => $(decision)?.parentElement.firstElementChild === $(decision), 'gate without inputs');
    // Long replies expand the box without narrowing it, and a long question above the session tab cannot crush it.
    const box = $(decision + ' textarea');
    const base = box.getBoundingClientRect();
    setVal(box, Array.from({ length: 12 }, (_, i) => `Decision line ${i + 1}`).join('\n'));
    await frame();
    const grown = box.getBoundingClientRect();
    check(grown.height > base.height + 80 && Math.abs(grown.width - base.width) <= 1,
      `decision textarea should grow with long text: base=${JSON.stringify(base)} grown=${JSON.stringify(grown)}`);
    setVal(box, Array.from({ length: 40 }, (_, i) => `Decision line ${i + 1}`).join('\n'));
    await frame();
    const capped = box.getBoundingClientRect();
    check(capped.height <= Math.min(420, innerHeight * 0.5) + 1 && box.scrollHeight > box.clientHeight,
      `decision textarea should cap and scroll: height=${capped.height} scroll=${box.scrollHeight}/${box.clientHeight}`);
    // Beside the session the decision is one line that leads back to the form, however long the question.
    await click('.tf-drawer [role="tab"]', '轨迹');
    await audit('decision line above session', () => $('.tf-decision-bar')?.parentElement === $('.tf-drawer') && !$(decision));
    const bar = $('.tf-decision-bar');
    const asked = bar.querySelector('.tf-clamp-1');
    check(bar.textContent === '待拍板Approve the revised risk budget?', 'the line names the waiting decision: ' + bar.textContent);
    checkTarget(bar);
    const line = bar.getBoundingClientRect().height;
    asked.textContent = 'Long question paragraph '.repeat(40);
    check(bar.getBoundingClientRect().height === line && asked.scrollWidth > asked.clientWidth,
      'a long question must stay on one line beside the session');
    asked.textContent = 'Approve the revised risk budget?';
    bar.click();
    await wait(() => $(decision)?.parentElement === $('.tf-drawer-body') && $(decision + ' textarea').value.startsWith('Decision line 1'),
      'decision back in details with its draft');
    check(getComputedStyle($(decision)).borderTopWidth === '1px' && $(decision + ' .tf-decision-kicker')?.textContent === '待拍板',
      'the decision is a bordered card that says it is waiting');
    await click(decision + ' button', 'Approve');
    await audit('decision selected', () => $(decision + ' textarea')?.value === 'Approve');
    check(!find('.tf-point-actions button', '重跑') && !find('.tf-point-actions button', '运行') &&
      $(decision + ' button[type="submit"].tf-btn-primary')?.textContent === '确认并继续执行',
      'answering a worker question should prioritize continuing the worker');
    const { fetch, confirm } = window;
    const requests = [];
    let warning = '';
    let live = false;
    let releaseAnswer = null;
    let reviewed;
    let outdatedReply = false;
    let savedPrompt;
    let mockAutoAdvance;
    const goalUrl = '/api/goals/' + fixture.session.goalId;
    window.confirm = text => { warning = text; return false; };
    window.fetch = async (url, init) => {
      if (init?.method === 'PATCH' && url.endsWith(goalUrl)) {
        mockAutoAdvance = JSON.parse(init.body).autoAdvance;
        const graph = await (await fetch(goalUrl + '/graph')).json();
        return Response.json({ goal: { ...graph.goal, autoAdvance: mockAutoAdvance }, staledPointIds: [] });
      }
      if (init?.method === 'PATCH' && url.endsWith('/points/' + fixture.gate.id)) {
        if (reviewed) Object.assign(reviewed, JSON.parse(init.body));
        else savedPrompt = JSON.parse(init.body).prompt;
        const graph = await (await fetch(goalUrl + '/graph')).json();
        const point = reviewed ?? { ...graph.points.find(p => p.id === fixture.gate.id), prompt: savedPrompt };
        return Response.json({ point, staledPointIds: [] });
      }
      if ((savedPrompt || live || mockAutoAdvance !== undefined) && url.endsWith('/graph')) {
        const graph = await (await fetch(url, init)).json();
        const p = graph.points.find(p => p.id === fixture.gate.id);
        if (savedPrompt) {
          Object.assign(p, { prompt: savedPrompt, version: p.version + 1, questionId: 'q_edited' });
          graph.edges.push(edge);
          graph.points.find(p => p.id === fixture.rich.id).conclusion.summary = '- Review this input.\n'.repeat(60);
        }
        if (reviewed) Object.assign(p, reviewed);
        if (live) {
          p.activeRunId = p.lastRunId;
          graph.liveRunIds.push(p.activeRunId);
        }
        if (mockAutoAdvance !== undefined) graph.goal.autoAdvance = mockAutoAdvance;
        return Response.json(graph);
      }
      if (!/\/(answer|run|stop)$/.test(url)) return fetch(url, init);
      const hold = live && url.endsWith('/answer');
      live = requests.length === 2 && url.endsWith('/answer') || hold;
      requests.push({ url, ...JSON.parse(init.body ?? '{}') });
      if (hold) {
        await new Promise(resolve => { releaseAnswer = resolve; });
        live = false;
      }
      return Response.json({ point: reviewed ?? { status: 'done' }, staledPointIds: [], ...(outdatedReply && { replyOutdated: true }) });
    };
    try {
      setVal($('#drawer-prompt'), 'Unsaved changes');
      await wait(() => !!find(decision, '请先撤销'), 'explain dirty prompt');
      check(all(decision + ' button').every(button => button.disabled), 'do not save edited instructions with an answer');
      await click('.tf-drawer button', '撤销');
      await wait(() => !$(decision + ' button[type="submit"]').disabled, 'decision enabled after undo');
      $(decision).requestSubmit();
      await wait(() => !$(decision + ' textarea').value, 'decision submitted');
      await click(decision + ' button', 'Revise');
      check(!find(decision, '自动推进已开启') && !find(decision + ' button', '只保存，不继续运行'),
        'decision form should hide auto-advance footnote when off and avoid the misleading save-only label');
      await click(decision + ' button[type="button"]', '只保存并结束本步');
      await wait(() => !$(decision + ' textarea').value, 'explicit save only');
      check(!!find('.tf-toast', '请手动运行就绪点'), 'explain manual dispatch when auto-advance is off');
      check(requests.length === 2 && requests.every(r => r.url === `/api/points/${fixture.gate.id}/answer` && r.questionId === fixture.questionId) &&
        requests[0].answer === 'Approve' && requests[0].rerunPoint === true &&
        requests[1].answer === 'Revise' && requests[1].rerunPoint === false &&
        !('allowAutoAdvance' in requests[1]),
        'unexpected decision requests: ' + JSON.stringify(requests));
      await click('.tf-graph-actions .tf-switch');
      await wait(() => !!find(decision, '自动推进已开启，保存后就绪的下游仍可能自动继续运行。'),
        'decision form should warn when auto-advance is enabled');
      await click('.tf-graph-actions .tf-switch');
      await wait(() => !find(decision, '自动推进已开启'), 'decision form auto-advance warning cleared');
      mockAutoAdvance = undefined;
      await click(decision + ' button', 'Revise');
      $(decision).requestSubmit();
      await audit('live gate', () => !!find('.tf-point-actions button:enabled', '停止'));
      await click(decision + ' button', 'Approve');
      check(!$(decision + ' button[type="submit"]').disabled &&
        !!find(decision, '提问的进程仍在运行，系统会自动停止它'), 'allow submitting while the asking worker exits');
      $(decision).requestSubmit();
      await wait(() => !!find(decision + ' button[type="submit"]:disabled', '等待退出并继续…'),
        'show waiting label while submitting during exit');
      check(!!find('.tf-point-actions button:enabled', '停止'),
        'keep stop enabled while waiting for the asking worker to exit');
      await click('.tf-point-actions button', '停止');
      await wait(() => !find('.tf-point-actions button', '停止'), 'stopped gate');
      releaseAnswer?.();
      await wait(() => !$(decision + ' textarea').value, 'queued answer completed after exit');
      check(requests[2]?.url === `/api/points/${fixture.gate.id}/answer` && requests[2].rerunPoint &&
        requests[3]?.url === `/api/points/${fixture.gate.id}/answer` && requests[3].rerunPoint &&
        requests[4]?.url === `/api/points/${fixture.gate.id}/stop`, 'answer-and-continue or stop failed');
      setVal($(decision + ' textarea'), 'Deploy after checking');
      setVal($('#drawer-prompt'), 'Changed instructions');
      await click('.tf-drawer section button', '保存');
      await wait(() => savedPrompt && !find('.tf-drawer button', '撤销'), 'prompt saved');
      check($(decision + ' textarea').value === 'Deploy after checking', 'saving the prompt discarded a decision draft');
      check(!!find(decision, '拍板依据已变化') && $(decision + ' button[type="submit"]').disabled,
        'draft must be reviewed against the changed context');
      await click(decision + ' button', '已重新核对');
      // Open the long upstream in full, so saving has to scroll back to the decision.
      $('.tf-drawer-body .tf-conclusion-toggle[aria-expanded="false"]').click();
      await frame();
      $(decision).scrollIntoView({ block: 'end' });
      await frame();
      check($('.tf-drawer-body').scrollTop > 0, 'scroll past the upstream input before answering');
      const line = 'Approve the revised risk budget? → 拍板决定：Deploy after checking';
      const graph = await (await fetch(goalUrl + '/graph')).json();
      const answeredAt = new Date().toISOString();
      reviewed = {
        ...graph.points.find(p => p.id === fixture.gate.id), status: 'done', pendingQuestion: null, prompt: savedPrompt,
        updatedAt: answeredAt,
        decisions: [{
          question: 'Approve the revised risk budget?', options: [], answer: 'Deploy after checking', runId: null,
          askedAt: answeredAt, answeredAt,
        }],
        conclusion: { summary: '', highlights: [line], artifacts: [], source: 'human_edit', updatedAt: answeredAt },
      };
      $(decision).requestSubmit();
      await wait(() => requests.length === 6, 'reviewed submission');
      check(requests[5].questionId === 'q_edited' && requests[5].answer === 'Deploy after checking',
        'wrong question after reviewing a draft');
      await audit('saved after reviewing inputs', () => !!$('.tf-drawer-body > .tf-saved-decision'));
      const saved = $('.tf-saved-decision').getBoundingClientRect();
      const viewport = $('.tf-drawer-body').getBoundingClientRect();
      check(saved.top >= viewport.top && saved.bottom <= viewport.bottom,
        'keep the saved decision in view when the upstream input disappears');
      check(find('.tf-drawer-body .tf-decisions', 'Deploy after checking') && !find('.tf-drawer-body', '拍板决定') &&
        !$('#drawer-prompt').value.includes('Deploy after checking') && !!find('.tf-drawer-body', '已拍板，见上方「你的决定」。'),
        'list the saved decision under Your decisions, not in the brief, the result or a highlight');
      await click('.tf-drawer button', '编辑结论');
      setVal($('.tf-drawer form textarea'), '');
      await click('.tf-drawer form button', '保存结论');
      await wait(() => !$('.tf-drawer form') && !$('.tf-saved-decision'), 'clear confirmation after removing conclusion');

      // A reply confirmation has two actions. Neither should submit the other one's default.
      const options = ['Use this text as the result', 'Continue and finish with a final reply'];
      Object.assign(reviewed, { status: 'needs_human', questionId: 'q_reply',
        pendingQuestion: { runId: reviewed.lastRunId, askedAt: answeredAt, question: 'Review', options, unconfirmedReply: 'Draft text' } });
      await fetch('/api/points/' + fixture.gate.id, { method: 'PATCH', body: JSON.stringify({ title: fixture.gate.title }) });
      const actions = '.tf-drawer .tf-decision-footer button';
      await audit('reply confirmation', () => !!find('.tf-decision-question', 'Draft text') && all(actions).length === 2);
      for (const [i, label] of ['采用这段文字', '继续执行并给出最终回复'].entries()) {
        const before = requests.length;
        outdatedReply = i === 0;
        await click(actions, label);
        await wait(() => requests.length > before && !$(actions + ':disabled'), label);
        if (outdatedReply) await wait(() => find('.tf-toast', '这段文字已过时，未采用'), 'say that the outdated text was not used');
        check(requests[before].answer === options[i] && requests[before].rerunPoint === Boolean(i), 'wrong confirmation action');
      }
    } finally { Object.assign(window, { fetch, confirm }); }
    // Refresh the real gate after showing the mocked answer.
    await fetch('/api/points/' + fixture.gate.id, { method: 'PATCH', body: JSON.stringify({ title: fixture.gate.title }) });
    await wait(() => !!$(decision), 'restore unanswered gate');
    await closeDrawer();
  });

  scenarios.set('MCP next run preview', async () => {
    const original = window.fetch;
    let changed = false;
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      if (new URL(input.url ?? input, location.href).pathname !== '/api/points/' + fixture.session.id + '/context') return response;
      const plan = await response.json();
      changed = plan.requestedMode === 'resume';
      return Response.json({ ...plan, mcpSelectionChanged: changed, mcpSelection: changed ? 'none' : 'all' });
    };
    try {
      await drawer(fixture.session);
      const preview = () => $('.tf-context-toggle')?.closest('.tf-context')?.innerText ?? '';
      await wait(() => preview().includes('若再次运行'), 'rerun preview');
      choose('[aria-label="下次运行模式"]', 'resume');
      await wait(() => changed && preview().includes('续跑'), 'resume preview');
      await frame();
      check(/MCP 沿用原会话：全部停用/.test(preview()), 'missing Chinese inherited MCP choice');
      choose('.tf-language', 'en');
      await wait(() => preview().includes('If rerun'), 'English preview');
      check(/MCP.*session.*None/i.test(preview()), 'missing English inherited MCP choice');
      choose('[aria-label="Next run mode"]', 'fresh');
      await wait(() => !changed && preview().includes('Fresh'), 'fresh preview');
      check(!/MCP.*session/i.test(preview()), 'fresh session has an inheritance warning');
    } finally {
      window.fetch = original;
      choose('.tf-language', 'zh-CN');
      await frame();
      await closeDrawer();
    }
  });

  scenarios.set('native resume commands', async () => {
    await drawer(fixture.session);
    await click('.tf-drawer [role="tab"]', '轨迹');
    let copied;
    const clipboard = navigator.clipboard;
    clipboard.writeText = async text => { copied = text; };
    try {
      for (const [id, expected] of [...fixture.history, ['', 'codex resume fixture-simulation']]) {
        choose('[aria-label="选择运行记录"]', id);
        await frame();
        const button = find('.tf-session button', '复制');
        copied = null;
        button?.click();
        const command = button?.parentElement.querySelector('code');
        check(expected ? copied === expected && command?.textContent === expected &&
          command.scrollWidth <= command.clientWidth + 1 : !button,
          `run ${id}: expected ${expected}, copied ${copied}`);
      }
    } finally { delete clipboard.writeText; }
    await closeDrawer();
  });

  scenarios.set('session', async () => {
    await drawer(fixture.session);
    await click('.tf-drawer [role="tab"]', '轨迹');
    const rows = () => all('.tf-event-row').length;
    // Index intentionally excludes tool_result. Only the full trace contains the last row.
    await audit('session index', () => rows() === 200 && !!find('.tf-timeline', '200 / 204'));
    check(!!find('.tf-run-telemetry span[title*="当前已加载的时间线事件"]', '报错 1 次') &&
      !find('.tf-run-telemetry span', '工具'), 'Timeline errors must be scoped and visible without tool calls');
    const contextDd = find('.tf-run-telemetry dd[title="46,231 / 258,400 Token"]', '46.2k / 258.4k (17.9%)');
    check(!!contextDd && !!find('.tf-run-telemetry dt', '上下文'), 'Single-request context window must appear in RunTelemetry');
    await click('.tf-timeline-tools button', '全部轨迹');
    const more = '加载全部（剩余 5 条）';
    await audit('session first page', () => rows() === 200 && !!find('.tf-timeline button', more));
    await click('.tf-timeline button', more);
    await audit('session all', () => rows() === 205);
    await click('.tf-event-row', 'Simulation output');
    const body = '.tf-event-body';
    await audit('full tool result', () => $(body + ' pre')?.textContent.length === fixture.size);
    check(all('.tf-event[open]').length === 1, 'Expected one expanded .tf-event-row');
    await click(body + ' button', '原始 JSON');
    await audit('raw JSON', () => !!$(body + ' button[aria-pressed="true"]') && !!$(body + ' pre'));
    const event = JSON.parse($(body + ' pre').textContent);
    check(event.index === 204 && event.kind === 'tool_result' && event.raw?.bytes === fixture.size &&
      event.text === 'x'.repeat(fixture.size), `${body} pre: incomplete raw tool result`);
    await closeDrawer();
  });

  scenarios.set('failed decision', async () => {
    const { fetch } = window;
    window.fetch = (path, init) => path === '/api/points/' + fixture.gate.id + '/answer'
      ? Promise.resolve(Response.json({ error: 'Decision rejected' }, { status: 409 }))
      : fetch(path, init);
    try {
      await drawer(fixture.gate);
      await click('.tf-drawer form button', 'Revise');
      await click('.tf-drawer form button', '只保存并结束本步');
      await wait(() => !!find('.tf-toast', 'Decision rejected'), 'decision failure');
      check(!$('.tf-saved-decision') && $('.tf-drawer form textarea')?.value === 'Revise',
        'a failed answer must keep the draft without a confirmation');
      find('.tf-toast', 'Decision rejected').querySelector('button').click();
      await closeDrawer();
    } finally { window.fetch = fetch; }
  });

  // Answering the gate starts the live run "continued". Its replies arrive once `replying` is set.
  function continueAfterAnswer() {
    const { fetch } = window;
    const { id, goalId } = fixture.gate;
    const url = '/api/points/' + id;
    let answer;
    const prompt = ['Continue the risk review.', 'Decision: Approve', 'Check all limits.', 'Report any exceptions.'].join('\n');
    const state = {
      replying: false, reads: 0, pastReads: 0, prompt, answer: undefined,
      // Set to add one more run after the answer, as a later Run would.
      rerun: false,
      // Milliseconds an earlier Run's replies take to come back.
      pastDelay: 0,
      // Milliseconds the graph takes to come back after the answer.
      graphDelay: 0,
      // Awaited while the answer is on its way. Returning false rejects the answer.
      beforeAnswer: () => true,
      // Set once the graph shows the resumed run finished, as a later refresh would.
      finished: false,
      // Answers as another window would: this page only learns that the graph changed.
      elsewhere: text => { answer = state.answer = text; state.emit('graph.changed'); },
      // The page reloads the real graph, so the gate asks again.
      restore: () => { window.fetch = fetch; state.emit('graph.changed'); },
      // Replays a server event through the page's live connection.
      emit: (type, payload) => window.__sse.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type, goalId, pointId: id, runId: 'continued', payload }),
      })),
    };
    const resumed = asked => ({ ...asked, id: 'continued', status: 'running', mode: 'resume',
      sessionStrategy: 'resume_self', answer: { text: answer, runId: asked.id }, compiledPrompt: prompt });
    window.fetch = async (path, init) => {
      if (path === url + '/answer') {
        answer = state.answer = JSON.parse(init.body).answer;
        // As the server does, the response carries the run it started.
        const graph = await (await fetch('/api/goals/' + goalId + '/graph')).json();
        const point = { ...graph.points.find(p => p.id === id), status: 'running', activeRunId: 'continued',
          pendingQuestion: null, updatedAt: new Date().toISOString() };
        if (await state.beforeAnswer() === false) {
          answer = state.answer = undefined;
          return Response.json({ error: 'Decision rejected' }, { status: 409 });
        }
        return Response.json({ point, staledPointIds: [], run: resumed(graph.runsByPoint[id][0]) });
      }
      if (answer && path.endsWith('/graph')) {
        if (state.graphDelay) await new Promise(resolve => setTimeout(resolve, state.graphDelay));
        const graph = await (await fetch(path, init)).json();
        const runs = graph.runsByPoint[id];
        runs.unshift(resumed(runs[0]));
        if (state.rerun) runs.unshift({ ...runs[0], id: 'rerun', answer: undefined });
        graph.liveRunIds.push(runs[0].id);
        Object.assign(graph.points.find(p => p.id === id), {
          status: 'running', activeRunId: runs[0].id, pendingQuestion: null,
        }, state.finished && { status: 'done', activeRunId: null, updatedAt: new Date(Date.now() + 60000).toISOString() });
        return Response.json(graph);
      }
      if (path.startsWith(url + '/session?')) {
        const runId = new URL(path, location.href).searchParams.get('runId');
        state.reads++;
        if (answer && runId !== 'continued') state.pastReads++;
        if (runId !== 'continued' && state.pastDelay) await new Promise(resolve => setTimeout(resolve, state.pastDelay));
        if (state.replying) await frame(); // Let the scroll event during loading fire before the replies arrive.
        const length = runId === 'continued' && !state.replying ? 1 : 12;
        const events = Array.from({ length }, (_, index) => ({
          index, timestamp: new Date().toISOString(), title: '', kind: index ? 'message' : 'user',
          promptEcho: !index && runId === 'continued',
          text: index === 0 ? (runId === 'continued' ? prompt : 'Check the budget')
            : index === 2 ? ['## Risk summary', '', 'Both scenarios meet the budget.', '', '- Base case', '- Stress test',
              '', '```', 'limits = ' + '1234567890'.repeat(10), '```'].join('\n') : 'Reviewing risk limit ' + index,
        }));
        return Response.json({ runId, events, totalEvents: events.length });
      }
      return fetch(path, init);
    };
    return state;
  }
  // Answer and reply start must be visible below the sticky tools without following the stream.
  function answerInView(panel) {
    const latest = $('.tf-turn[data-latest]');
    const reply = latest.querySelector('.tf-reply-card[data-role="assistant"] .tf-reply-body');
    return panel.scrollTop > 0 && latest.getBoundingClientRect().top >= $('.tf-timeline-tools').getBoundingClientRect().bottom &&
      !!find('[data-latest] .tf-reply-user-text', 'Approve') && reply.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom;
  }
  // A decision is answered in the details. Beside the session one line leads there.
  async function answerFromSession(option) {
    await wait(() => !!$('.tf-decision-bar'), 'decision line');
    check(!$('.tf-drawer form textarea'), 'the session must not hold the decision form');
    $('.tf-decision-bar').click();
    await click('.tf-drawer-body form button', option);
    await click('.tf-drawer-body form button[type="submit"]');
    await click('.tf-drawer [role="tab"]', '轨迹');
  }
  scenarios.set('session after answer', async () => {
    const session = continueAfterAnswer();
    const { prompt } = session;
    try {
      await drawer(fixture.gate);
      await click('.tf-drawer [role="tab"]', '轨迹');
      session.reads = 0;
      await click('.tf-timeline-tools button', '只看回复');
      // Every turn starts folded, the one waiting for an answer included, and a folded turn reads nothing.
      await wait(() => $('[data-latest] > button.tf-turn-head')?.ariaExpanded === 'false', 'folded turns');
      await new Promise(resolve => setTimeout(resolve, 100));
      check(!$('.tf-reply-card') && $('.tf-turn-head').textContent.startsWith('第 1 轮等你回答'), 'a waiting turn should be folded and say so');
      check(session.reads === 0, 'folded turns must not read their replies, reads=' + session.reads);
      await click('button.tf-turn-head', '第 1 轮');
      await wait(() => !!find('.tf-reply-card', 'Check the budget'), 'initial conversation');
      const first = find('.tf-reply-card', 'Reviewing risk limit 1');
      check(first.querySelector('.tf-reply-header strong').textContent && first.querySelector('.tf-reply-header .tf-meta').textContent.startsWith('#1 · ') &&
        getComputedStyle(first).borderTopWidth === '0px' &&
        visible(find(first.tagName + ' button', '原始 JSON')), 'each reply says who spoke, its number and raw JSON, without a frame');
      await answerFromSession('Approve');
      // Back beside the session, the turn that is now running is open and earlier ones are folded again.
      await audit('answer received', () => !!find('[data-latest] .tf-reply-user-text', 'Approve') &&
        !!find('.tf-reply-empty', '正在执行中'));
      const panel = $('.tf-session');
      const { answer } = session;
      const saved = $('.tf-drawer > .tf-saved-decision');
      check(saved?.innerText.includes('Approve the revised risk budget?') && saved.innerText.split('\n').includes(answer),
        'show the submitted question and answer above the resumed session without relying on the brief or highlights');
      session.replying = true;
      await click('.tf-timeline-tools button[aria-label="刷新轨迹"]');
      await audit('continued conversation', () => !!find('.tf-reply-card', 'Reviewing risk limit 1'));
      const [past, latest] = all('.tf-turn');
      // The running turn opens by itself. An answered turn has no status.
      check(!$('.tf-run-select') && !past.querySelector('.tf-timeline') &&
        past.textContent.includes('第 1 轮') && !past.querySelector('.tf-turn-head [data-status]') &&
        latest.querySelector('.tf-turn-head').textContent.startsWith('第 2 轮运行中') && latest.hasAttribute('data-latest'), 'ordered turns');
      const [user, reply] = all('[data-latest] .tf-reply-card .tf-reply-body');
      check(all('[data-latest] .tf-reply-card[data-role="user"]').length === 1 &&
        user.querySelector('.tf-reply-user-text').textContent === 'Approve' && !user.querySelector('details').open &&
        user.closest('article').querySelector('.tf-reply-header strong').textContent === '你' &&
        getComputedStyle(user).backgroundColor === getComputedStyle($('.tf-drawer > .tf-saved-decision')).backgroundColor,
        'show the answer once above the folded prompt, set apart from the replies');
      const code = $('[data-latest] .tf-md-pre');
      check(code.scrollWidth > code.clientWidth && panel.scrollWidth <= panel.clientWidth + 1 &&
        getComputedStyle($('[data-latest] .tf-md-h2')).fontSize === '15px', 'code scrolls inside the turn and headings stay compact');
      check(panel.scrollTop > 0 && latest.getBoundingClientRect().top >= $('.tf-timeline-tools').getBoundingClientRect().bottom &&
        reply.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom,
        'keep the answer and start of the reply in view, scrollTop=' + panel.scrollTop);
      const extra = document.createTextNode('Long question paragraph\n'.repeat(40));
      saved.append(extra);
      check(saved.scrollHeight > saved.clientHeight && reply.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom,
        'a long decision should scroll within its own area and leave the first reply visible');
      extra.remove();
      await click('.tf-timeline-tools button', '跟随最新');
      await wait(() => panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 1, 'follow latest after answer');

      await click('.tf-turn summary', '查看发送的完整提示');
      await audit('full prompt', () => !!find('.tf-turn details[open] .tf-reply-user-text', prompt));
      await click('button.tf-turn-head', '第 1 轮');
      await audit('earlier conversation', () => !!find('.tf-turn:not([data-latest]) .tf-reply-card', 'Check the budget'));
      await click('button.tf-turn-head', '第 1 轮');
      await click('button.tf-turn-head', '第 2 轮');
      await audit('folded turns', () => !$('.tf-reply-card') && !$('.tf-live-text') && latest.isConnected);
      await click('.tf-timeline-tools button', '全部轨迹');

      // Manual navigation keeps the run selector visible, even when returning to a live run.
      panel.scrollTop = 32;
      await click('.tf-resume-anchor button', '查看前序轨迹');
      await audit('previous run via history', () => !!find('.tf-event-row', 'Check the budget'));
      check(!$('.tf-saved-decision'), 'do not show a later decision above a previous run');
      check(panel.scrollTop === 0, 'previous run should open at the top, scrollTop=' + panel.scrollTop);
      checkTarget($('.tf-run-select'));
      panel.scrollTop = 32;
      await frame();
      choose('.tf-run-select', '');
      await audit('latest run via selector', () => !!find('.tf-event-row', 'Approve'));
      check(panel.scrollTop === 0, 'selected run should open at the top, scrollTop=' + panel.scrollTop);
      checkTarget($('.tf-run-select'));
      await click('.tf-drawer [role="tab"]', '详情');
      await audit('saved decision in details', () => !!find('.tf-drawer-body > .tf-saved-decision', answer));
      session.rerun = true;
      await fetch('/api/points/' + fixture.gate.id, { method: 'PATCH', body: JSON.stringify({ title: fixture.gate.title }) });
      await click('.tf-drawer [role="tab"]', '轨迹');
      await audit('next run', () => $('.tf-run-select')?.options.length === 4);
      check(!$('.tf-saved-decision'), 'a new run must clear the saved decision');
      await closeDrawer();
    } finally { session.restore(); }
  });

  scenarios.set('replies after answering elsewhere', async () => {
    const session = continueAfterAnswer();
    // The timeline is reopened before the graph comes back, so the answer alone has to name the new run.
    session.graphDelay = 300;
    try {
      await drawer(fixture.gate);
      await click('.tf-drawer [role="tab"]', '轨迹');
      await click('.tf-timeline-tools button', '关键步骤');
      await answerFromSession('Approve');
      await audit('answered from key steps', () => !!find('.tf-resume-anchor button', '查看前序轨迹'));
      await click('.tf-timeline-tools button', '只看回复');
      await audit('replies after answering', () => !!find('[data-latest] .tf-reply-user-text', 'Approve') &&
        !!find('.tf-reply-empty', '正在执行中'));
      check(session.pastReads === 0 && !$('.tf-turn:not([data-latest]) .tf-timeline'), 'earlier turns stay folded and unread');
      // Streamed text replaces the waiting notice before the reply is saved.
      session.emit('run.delta', 'Drafting the risk summary');
      await audit('streaming reply', () => !!find('[data-latest] .tf-live-text', 'Drafting') && !$('.tf-reply-empty'));
      // Folding the running turn by hand sticks while it keeps streaming.
      await click('button.tf-turn-head', '第 2 轮');
      session.emit('run.delta', ' in detail');
      await frame();
      check(!$('.tf-live-text') && !$('.tf-reply-card'), 'a turn folded by hand must stay folded');
      await click('button.tf-turn-head', '第 2 轮');
      await wait(() => !!find('[data-latest] .tf-live-text', 'in detail'), 'reopened running turn');
      session.replying = true;
      session.emit('run.event', { kind: 'message' });
      await audit('reply after answering elsewhere', () => !!find('.tf-reply-card', 'Reviewing risk limit 1'));
      const panel = $('.tf-session');
      check(answerInView(panel), 'entering replies must show the answer and reply start, scrollTop=' + panel.scrollTop);
      for (let i = 0; i < 3; i++) {
        session.emit('run.delta', 'More streamed detail.\n'.repeat(20));
        await frame();
      }
      check(answerInView(panel) && panel.scrollTop + panel.clientHeight < panel.scrollHeight - 48,
        'streaming must not move the answer out of view, scrollTop=' + panel.scrollTop);
      await click('.tf-timeline-tools button', '跟随最新');
      await wait(() => panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 1, 'follow latest when chosen');
      session.emit('run.delta', 'Final line.\n'.repeat(20));
      await wait(() => panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 1, 'keep following new text');
      // Reopening the tab while on replies also lands on the latest turn.
      await click('.tf-drawer [role="tab"]', '详情');
      await click('.tf-drawer [role="tab"]', '轨迹');
      await audit('reopened replies', () => !!find('.tf-reply-card', 'Reviewing risk limit 1') && !!find('[data-latest] .tf-live-text', 'Final line'));
      const reopened = $('.tf-session');
      check(answerInView(reopened) && reopened.scrollTop + reopened.clientHeight < reopened.scrollHeight - 48,
        'reopened replies must show the answer, scrollTop=' + reopened.scrollTop);
      await closeDrawer();
    } finally { session.restore(); }
  });

  scenarios.set('timeline while the answer is sent', async () => {
    const session = continueAfterAnswer();
    const slow = ok => () => new Promise(resolve => setTimeout(resolve, 300, ok));
    try {
      await drawer(fixture.gate);
      await click('.tf-drawer [role="tab"]', '轨迹');
      // Key steps read the latest run without unfolding anything.
      await click('.tf-timeline-tools button', '关键步骤');
      await wait(() => !!$('.tf-decision-bar') && session.reads > 0, 'the asking run');
      // The timeline is reopened while the answer is still on its way. A rejected answer brings the asking run back.
      // The answer is held, so the check cannot race its return. Reads are counted from the moment it is on its way.
      let reads, reject;
      session.beforeAnswer = () => new Promise(resolve => { reads = session.reads; reject = () => resolve(false); });
      await answerFromSession('Approve');
      await wait(() => !!reject, 'the answer on its way');
      await frame();
      await frame();
      check(session.reads === reads, 'nothing is read while the answer is sent, reads=' + (session.reads - reads));
      session.reads = 0;
      reject();
      await wait(() => !!find('.tf-toast', 'Decision rejected') && session.reads > 0, 'the asking run after a rejected answer');
      check(!!$('.tf-decision-bar') && !find('.tf-resume-anchor button', '查看前序轨迹'), 'a rejected answer must leave the asking run current');
      find('.tf-toast', 'Decision rejected').querySelector('button').click();
      // An accepted answer goes straight to the run it started.
      session.beforeAnswer = slow(true);
      await answerFromSession('Approve');
      await audit('answered slowly', () => !!find('.tf-resume-anchor button', '查看前序轨迹'));
      await click('.tf-timeline-tools button', '只看回复');
      await audit('replies after a slow answer', () => !!find('[data-latest] .tf-reply-user-text', 'Approve'));
      check(session.pastReads === 0 && !$('.tf-turn:not([data-latest]) .tf-timeline'),
        'the run that asked must not be read as the current one, pastReads=' + session.pastReads);
      await closeDrawer();
    } finally { session.restore(); }
  });

  scenarios.set('answer returns after a newer state', async () => {
    const session = continueAfterAnswer();
    let release;
    session.beforeAnswer = () => new Promise(resolve => { release = resolve; });
    const status = () => $('.tf-drawer .tf-point-status')?.textContent;
    try {
      await drawer(fixture.gate);
      await wait(() => !!$('.tf-drawer-body form') && !find('.tf-toast', '已确认决定'), 'the gate asks again');
      const asking = status();
      await click('.tf-drawer-body form button', 'Approve');
      await click('.tf-drawer-body form button[type="submit"]');
      // Before the answer comes back, the graph already shows the resumed run finished.
      session.finished = true;
      session.emit('graph.changed');
      await wait(() => status() !== asking && !$('.tf-drawer-body form'), 'finished Point');
      const finished = status();
      // Hold the refresh that follows the answer, so only the answer could change the Point.
      session.graphDelay = 1000;
      release();
      await wait(() => !!find('.tf-toast', '已确认决定'), 'late answer');
      await frame();
      check(status() === finished, 'a late answer must not replace the newer Point: ' + status());
      await closeDrawer();
    } finally { session.restore(); }
  });

  scenarios.set('answered in another window', async () => {
    const session = continueAfterAnswer();
    try {
      await drawer(fixture.gate);
      await click('.tf-drawer [role="tab"]', '轨迹');
      await click('.tf-timeline-tools button', '只看回复');
      // The scenario before this one answered the gate; start once it asks again.
      await wait(() => !!$('.tf-decision-bar') && all('.tf-turn').length === 1, 'one turn waiting for an answer');
      await click('button.tf-turn-head', '第 1 轮');
      await wait(() => all('.tf-reply-card').length > 1, 'first turn replies');
      const panel = $('.tf-session');
      panel.scrollTop = panel.scrollHeight;
      await frame();
      // Without leaving the session, the open turn becomes an earlier one whose replies would come back late.
      session.pastDelay = 450;
      session.elsewhere('Approve');
      await wait(() => !!find('[data-latest] .tf-reply-user-text', 'Approve'), 'new turn after an answer elsewhere');
      await new Promise(resolve => setTimeout(resolve, 600));
      check($('.tf-turn:not([data-latest]) > button').ariaExpanded === 'false' && !$('.tf-turn:not([data-latest]) .tf-timeline'),
        'the turn that became an earlier one must fold');
      const head = $('[data-latest] > button').getBoundingClientRect();
      check(head.top >= $('.tf-timeline-tools').getBoundingClientRect().bottom - 1 && head.bottom <= panel.getBoundingClientRect().bottom,
        'the new turn must stay in view, top=' + head.top);
      await closeDrawer();
    } finally { session.restore(); }
  });

  scenarios.set('session continuation', async () => {
    await drawer(fixture.session);
    await click('.tf-drawer [role="tab"]', '轨迹');
    const anchor = '.tf-resume-anchor';
    await audit('resume anchor', () => visible($(anchor)) && !!find('.tf-timeline', '200 / 204'));
    const result = $('.tf-session-card').textContent;
    check(result.includes('Trials complete') && result.includes('trials#1.csv') && !result.includes('No limit breaches'),
      'the current result shows its text and files, not its highlights');
    check($('.tf-session').scrollTop === 0, 'a different Point should open at the top');
    const bar = $(anchor);
    const rect = bar.getBoundingClientRect();
    const panel = $('.tf-session').getBoundingClientRect();
    const label = $(anchor + ' .tf-clamp-1');
    const button = find(anchor + ' button', '查看前序轨迹');
    check(label?.textContent === `延续自中断运行 ${fixture.priorRunId} · 同一会话 fixture-…`,
      `${anchor}: unexpected label ${label?.textContent}`);
    check(rect.left >= panel.left && rect.right <= panel.right && rect.top >= panel.top && rect.bottom <= panel.bottom &&
      bar.scrollWidth <= bar.clientWidth + 1 && rect.height <= 36,
      `${anchor} rect=${JSON.stringify(rect)}, panel=${JSON.stringify(panel)}, scrollWidth=${bar.scrollWidth}`);
    check([label, button].every(el => {
      if (!visible(el)) return false;
      const pos = el.getBoundingClientRect();
      return getComputedStyle(el).whiteSpace === 'nowrap' && el.scrollHeight <= el.clientHeight + 1 &&
        Math.abs(pos.top + pos.height / 2 - rect.top - rect.height / 2) <= 1;
    }), `${anchor}: expected visible, single-line label and button`);
    await click(anchor + ' button', '查看前序轨迹');
    await audit('prior interrupted run', () => $('[aria-label="选择运行记录"]')?.value === fixture.priorRunId &&
      !!find('.tf-event-row', 'Simulation checkpoint'));
    check(!$(anchor), `${anchor}: unexpected continuation on the first run`);
    await click('.tf-timeline-tools button', '全部轨迹');
    await wait(() => all('.tf-event-row').length === 3, 'full prior trace');
    const prompt = $('.tf-event-row').textContent;
    check(prompt.split('指令').length === 2 && prompt.includes('Run simulation') &&
      !!find('.tf-event-row', 'run_sim') && !!find('.tf-event-row', '--trials 200'),
      'duplicate label or missing title/preview: ' + prompt);

    const row = find('.tf-event-row', 'Simulation checkpoint');
    const links = [...row.querySelectorAll('a')];
    check(links.length === 2 && links[0].href === 'https://example.org/guide' && links[1].href === 'http://a.test/' &&
      links.every(a => a.target === '_blank' && a.relList.contains('noopener') && a.relList.contains('noreferrer')),
      'Expected only complete external links in the collapsed reply');
    const docs = links[0];
    docs.scrollIntoView({ block: 'center' });
    const { left, top } = docs.getBoundingClientRect();
    check(document.elementFromPoint(left + 2, top + 2) === docs, 'Collapsed link is covered');
    // Observe the click after app handlers, then keep verification offline.
    let navigable = false;
    window.addEventListener('click', e => {
      navigable = !e.defaultPrevented;
      e.preventDefault();
    }, { once: true });
    docs.click();
    check(navigable && !row.closest('details').open, 'Link click swallowed or toggled the event');
    await click('.tf-event-row', 'Simulation checkpoint');
    await audit('expanded reply link', () => $('.tf-event-body a')?.href === docs.href);

    // The latest run has no user event. Its prompt still precedes the replies.
    await click('.tf-timeline-tools button', '只看回复');
    // Searching with every turn folded opens the latest one.
    await wait(() => all('button.tf-turn-head[aria-expanded="false"]').length === fixture.history.length + 2, 'folded turns');
    const search = $('.tf-timeline-search input');
    setVal(search, 'trial 1');
    await wait(() => !!find('[data-latest] .tf-reply-card', 'Checked trial 1') &&
      all('button.tf-turn-head[aria-expanded="true"]').length === 1, 'search opens the latest turn');
    check($('[data-latest] > button').getBoundingClientRect().top >= $('.tf-timeline-tools').getBoundingClientRect().bottom - 1 &&
      find('[data-latest] .tf-reply-card', 'Checked trial 1').getBoundingClientRect().bottom <= $('.tf-session').getBoundingClientRect().bottom,
      'a search must show the turn it opened from its start, with the first match in view');
    setVal(search, '');
    await audit('latest replies', () => !!find('[data-latest] .tf-reply-user-text', fixture.session.prompt));
    check(!!find('[data-latest] .tf-reply-user-text', fixture.session.prompt), 'missing prompt without user event');
    const past = '.tf-turn:not([data-latest]) ';
    const reply = past + '.tf-reply-card[data-role="assistant"]';
    await click('button.tf-turn-head', '第 ' + (fixture.history.length + 1) + ' 轮');
    await audit('replies view', () => all(past + '.tf-reply-card').length === 2 &&
      !!$(past + '.tf-reply-card[data-role="user"]') &&
      $(reply + ' a')?.href === docs.href &&
      !!$(reply + ' .tf-md strong') &&
      !!find(past + '.tf-reply-user-text', 'Run simulation'));
    const expandBtn = find(reply + ' button', '展开全文');
    check(!!expandBtn, 'Expected 展开全文 button for long reply');
    await click(reply + ' button', '展开全文');
    await audit('reply expanded', () => !find(reply + ' button', '展开全文') &&
      ($(reply + ' .tf-md')?.textContent?.length ?? 0) > 4200);
    const thumb = $(reply + ' .tf-thumbnail');
    thumb.scrollIntoView({ block: 'center' });
    await audit('reply files', () => thumb.querySelector('img')?.naturalWidth > 0 &&
      !!find(reply + ' .tf-file-card', 'invalid.png'));
    check(all(reply + ' img').length === 1 && $(reply + ' a[href="https://example.org/chart.png"]')?.target === '_blank' &&
      !find(reply + ' a, ' + reply + ' button', 'unsafe'), 'unsafe or broken file links');
    for (const filePath of ['trials#1.csv', 'a%41.txt', fixture.outsideArchive]) {
      const btn = $(reply + ' button.tf-local-file-btn[data-file-path="' + CSS.escape(filePath) + '"]');
      check(!!btn && btn.title.includes(filePath), 'wrong Markdown local file button: ' + filePath);
      btn?.click();
      await wait(() => !btn?.disabled, 'reveal Markdown file ' + filePath);
      check(!btn?.nextElementSibling?.classList.contains('tf-file-error'), 'reveal Markdown file failed: ' + filePath);
    }
    thumb.focus();
    thumb.click();
    await audit('image preview', () => $('.tf-image-preview[open] img')?.naturalWidth > 0);
    check(document.activeElement === $('.tf-image-preview button'), 'preview close button must have focus');
    $('.tf-image-preview button').click();
    await wait(() => !$('.tf-image-preview') && document.activeElement === thumb, 'restore thumbnail focus');
    await click(reply + ' button', '原始 JSON');
    await audit('reply raw JSON', () => !!$(reply + ' pre') &&
      $(reply + ' pre').textContent.includes('"checkpoint"'));
    await click(reply + ' button', '返回正文');
    await audit('reply back to markdown', () => !$(reply + ' pre') &&
      !!$(reply + ' .tf-md strong'));
    await closeDrawer();

    // Empty replies state offers one-click switch back to 关键步骤.
    await drawer(fixture.rich);
    await click('.tf-drawer [role="tab"]', '轨迹');
    await click('.tf-timeline-tools button', '只看回复');
    await click('[data-latest] > button.tf-turn-head');
    await audit('replies empty state', () => !!find('.tf-reply-empty', '本次运行暂无文本回复') &&
      !!find('.tf-reply-empty button', '查看关键步骤'));
    await click('.tf-reply-empty button', '查看关键步骤');
    await audit('switch back to key steps', () => !!find('.tf-event-row', 'Agent 派生新探索点'));
    await closeDrawer();
  });

  const view = name => click('.tf-viewbar [role="tab"]', name);
  scenarios.set('task archive', async () => {
    const archive = 'button[aria-label="归档任务「Release checks」"]';
    const restore = 'button[aria-label="恢复任务「Release checks」"]';
    const badge = '来自已归档任务 · 1';
    const confirm = window.confirm;
    let warning = '';
    try {
      await click(archive);
      await audit('archive question', () => visible($('.tf-confirm .tf-btn-primary')));
      check(document.activeElement === $('.tf-confirm .tf-btn-primary') && $('.tf-confirm h2').textContent === '归档「Release checks」？',
        'the question must name the task and take focus');
      await click('.tf-confirm button', '取消');
      await wait(() => !$('.tf-confirm'), 'question closed');
      check(cards() === fixture.count, 'cancel must preserve unfinished task');
      window.confirm = text => { warning = text; return false; };
      await click(archive);
      check(warning.includes('未完成') && cards() === fixture.count, 'cancel must preserve unfinished task');
      window.confirm = () => true;
      await click(archive);
      await audit('collapsed task', () => !!find('summary', '已归档任务 (1)') &&
        !find('.tf-node-card', fixture.gate.title) && !!find('button', badge));
      await click('button', badge);
      await audit('archived input', () => drawerShows(fixture.gate));
      await click('.tf-drawer button[aria-label="添加上游探索点"]');
      await wait(() => !!$('.tf-drawer [role="listbox"][aria-label="选择上游探索点"]'), 'drawer upstream picker');
      const upOpts = all('.tf-drawer [role="listbox"][aria-label="选择上游探索点"] [role="option"]').map(o => o.textContent);
      check(upOpts.some(t => t.includes(fixture.rich.title)) && !upOpts.some(t => t.includes(fixture.session.title)),
        'drawer upstream picker showed archived point: ' + JSON.stringify(upOpts));
      await click('.tf-drawer button[aria-label="添加下游探索点"]');
      await wait(() => !!$('.tf-drawer [role="listbox"][aria-label="选择下游探索点"]'), 'drawer downstream picker');
      const downOpts = all('.tf-drawer [role="listbox"][aria-label="选择下游探索点"] [role="option"]').map(o => o.textContent);
      check(downOpts.some(t => t.includes(fixture.rich.title)) && !downOpts.some(t => t.includes(fixture.session.title)),
        'drawer downstream picker showed archived point: ' + JSON.stringify(downOpts));
      await click('.tf-point-actions button', '续接');
      const contModal = '[role="dialog"][aria-label="续接探索点"]';
      await wait(() => !!$(contModal + ' .tf-create-dock-card'), 'continue archived point modal');
      const contLabels = all(contModal + ' label').map(el => el.textContent);
      check(contLabels.some(t => t.includes(fixture.gate.title)) &&
        contLabels.some(t => t.includes(fixture.rich.title)) &&
        !contLabels.some(t => t.includes(fixture.session.title)),
        'continue modal leaked other archived points: ' + JSON.stringify(contLabels));
      await click(contModal + ' button', '取消');
      await wait(() => !$(contModal), 'close continue modal');
      await click('[title="移动到其他目标或任务"]');
      await wait(() => !!$('[aria-label="移入任务"]'), 'move panel');
      const moveTasks = all('[aria-label="移入任务"] option').map(o => o.textContent);
      check(moveTasks.includes('Risk analysis') && !moveTasks.includes('Release checks') &&
        !find('.tf-point-panel button', '确认移动')?.disabled,
        'move panel showed archived task or blocked moving out: ' + JSON.stringify(moveTasks));
      await closeDrawer();
      find('.tf-lane', 'Risk analysis').querySelector('button[aria-label*="新增探索点"]').click();
      const createModal = '[role="dialog"][aria-label="新建探索点"]';
      await wait(() => !!$(createModal + ' .tf-create-dock-card'), 'create point modal');
      const createLabels = all(createModal + ' label').map(el => el.textContent);
      check(createLabels.some(t => t.includes(fixture.rich.title)) &&
        !createLabels.some(t => t.includes(fixture.gate.title)) &&
        !createLabels.some(t => t.includes(fixture.session.title)),
        'create modal link list showed archived points: ' + JSON.stringify(createLabels));
      await click(createModal + ' button', '取消');
      await wait(() => !$(createModal), 'close create modal');
      await view('列表');
      await audit('archived task in list', () => !find('tbody tr', fixture.gate.title) &&
        find('tbody tr', fixture.blocked.title)?.textContent.includes(badge));
      await click('summary', '已归档任务 (1)');
      await click(restore);
      await audit('restored list', () => !!find('tbody tr', fixture.gate.title) && !find('button', badge));
      await click(archive);
      await audit('archive from list', () => !!find('button', badge));
      await view('图谱');
      await click('button[aria-label="归档任务「Risk analysis」"]');
      await audit('all tasks archived', () => !cards() && !!find('summary', '已归档任务 (2)'));
      await view('列表');
      await view('图谱');
      await click('summary', '已归档任务 (2)');
      await click('button[aria-label="恢复任务「Risk analysis」"]');
      await audit('one lane restored', () => !!find('button', badge));
      await click(restore);
      await audit('restored canvas', () => cards() === fixture.count && !find('summary', '已归档任务'));
      const wheel = new WheelEvent('wheel', { deltaY: 10, cancelable: true });
      $('.tf-canvas-viewport').dispatchEvent(wheel);
      check(wheel.defaultPrevented, 'restored canvas no longer handles wheel input');
    } finally {
      window.confirm = confirm;
    }
  });
  scenarios.set('views and run shortcuts', async () => {
    const checkPreviews = selector => {
      const preview = point => find(selector, point.title)?.textContent ?? '';
      const rich = preview(fixture.rich);
      check(rich.includes('Position limits') && rich.includes('Review exposure before release.') &&
        !/[#*|`\[]/.test(rich), selector + ': expected heading and plain body, got ' + rich);
      const error = preview(fixture.failed);
      check(error.includes('Data file missing') && !/Stack details|Obsolete result/.test(error),
        selector + ': expected first error line, got ' + error);
      check(preview(fixture.interrupted).includes('中断') && !preview(fixture.interrupted).includes('断点续跑'),
        selector + ': missing neutral interruption notice');
      check(preview(fixture.gate).includes('Approve the revised risk budget?') &&
        preview(fixture.stale).includes('Exposure limits changed') &&
        preview(fixture.session).includes('Trials complete'), selector + ': incorrect preview priority');
    };
    const { fetch, confirm } = window;
    const runs = [];
    let warning = '';
    window.confirm = message => { warning = message; return false; };
    window.fetch = (url, init) => {
      if (!/\/run$/.test(url)) return fetch(url, init);
      runs.push({ url, method: init.method, mode: JSON.parse(init.body).mode });
      return Promise.resolve(Response.json({}));
    };
    async function expectRun(button, point, mode) {
      button.click();
      await frame();
      await wait(() => runs.length && !button.disabled, point.title + ' run');
      const request = runs.shift();
      check(request.method === 'POST' && request.url === `/api/points/${point.id}/run` && request.mode === mode,
        `${point.title}: expected ${mode}, got ${JSON.stringify(request)}`);
    }
    try {
      checkPreviews('.tf-node-card');
      await drawer(fixture.session, 'manual run modes');
      for (const mode of ['fresh', 'resume']) {
        choose('.tf-drawer [aria-label="下次运行模式"]', mode);
        await frame();
        await expectRun($('.tf-drawer button[aria-label="重跑"]'), fixture.session, mode);
      }
      await closeDrawer();
      await view('列表');
      const rows = '.tf-workspace-body tbody tr';
      await audit('list', () => all(rows).length === fixture.count);
      checkPreviews(rows);
      const future = find(rows, 'Keep monitoring?');
      check(future?.textContent.includes('尚未轮到拍板') && !future.querySelector('button'), 'future gate must wait in the list');
      check(find('.tf-list-filters button', '待拍板')?.textContent === '待拍板3', 'list should count only due gates');
      await click('.tf-list-filters button', '待拍板');
      await audit('due gates', () => all(rows).length === 3 && !find(rows, 'Keep monitoring?'));
      await click('.tf-list-filters button', '全部');
      await wait(() => all(rows).length === fixture.count, 'all points');
      warning = '';
      find(rows, fixture.gate.title).querySelector('button').click();
      await frame();
      check(!warning && !runs.length && find(rows, fixture.gate.title).querySelector('button').disabled,
        'list Run must not bypass a human decision');
      await expectRun(find(rows, fixture.spawned.title).querySelector('button'), fixture.spawned, 'auto');
      await view('待处理');
      const failed = 'section[aria-label="执行失败"]';
      const stale = 'section[aria-label="受上游更新影响的过期点"]';
      await audit('inbox', () => !!$(failed));
      resume(failed);
      const staleBulk = find(stale + ' button', '运行就绪点（含过期点）');
      check(!!staleBulk && !find(stale + ' button', '重跑所有就绪的过期点') &&
        /^运行全部 \d+ 个就绪的待执行点和过期点，可能消耗额度$/.test(staleBulk.title),
        'inbox stale bulk action should count the ready pending and stale points, with no aside and no limit while auto-advance is off');
      const blockedCard = stale + ` article[aria-label="${fixture.blocked.title}"]`;
      const blocked = find(blockedCard + ' button', '仍要重跑');
      const reason = $(blockedCard).innerText;
      check(reason.includes(fixture.gate.title) && reason.includes(fixture.spawned.title) &&
        !reason.includes(fixture.rich.title) && !blocked.classList.contains('tf-btn-primary'),
        'blocked stale point must name only unfinished inputs and use a secondary action');
      blocked.click();
      await frame();
      check(warning.includes(fixture.gate.title) && warning.includes(fixture.spawned.title) && !runs.length,
        'declining a blocked rerun must keep the request local');
      window.confirm = () => true;
      await expectRun(blocked, fixture.blocked, 'auto');
      await expectRun(find(stale + ' button', '立即重跑'), fixture.stale, 'auto');
      await expectRun(find(failed + ' button', '从断点续跑'), fixture.interrupted, 'resume');
      await expectRun(find(failed + ' button', '重试'), fixture.failed, 'fresh');
      check(!runs.length, 'unexpected additional runs');
    } finally {
      Object.assign(window, { fetch, confirm });
      await view('图谱');
      await wait(() => cards() === fixture.count, 'graph');
    }
  });
  // After the inbox, which still needs the interrupted Run.
  scenarios.set('cancel automatic resume', async () => {
    await drawer(fixture.interrupted);
    await click('.tf-drawer button', '取消自动续跑');
    await audit('automatic resume cancelled', () => !find('.tf-drawer button', '取消自动续跑') && !find('.tf-drawer button', '从断点续跑'));
    await closeDrawer();
  });

  scenarios.set('auto-advance pause', async () => {
    const button = '.tf-graph-actions button';
    const notice = '.tf-commandbar-wrap [role="status"]';
    check(!$(notice), 'pause notice shown while auto-advance is off');
    await click(button, '自动推进');
    await audit('auto-advance paused', () => !!find(notice, '2 个点执行失败') && !find(notice, '待拍板'));
    await reachable($(notice + ' button'));
    await click(notice + ' button', '去处理');
    await audit('paused in inbox', () => !!$('section[aria-label="执行失败"]'));
    check([fixture.failed, fixture.interrupted].some(drawerShows), 'pause action must open a failed point');
    if ($('.tf-drawer')) await closeDrawer();
    check(!!find(notice, '自动推进已暂停') && !find(notice + ' button', '去处理'), 'redundant inbox action');
    await view('图谱');
    await click(button, '自动推进');
    await wait(() => !$(notice), 'pause notice cleared');
  });

  scenarios.set('unfinished upstream', async () => {
    const { confirm, fetch } = window;
    let asked = '', runs = 0, saves = 0;
    window.confirm = message => { asked = message; return false; };
    window.fetch = (url, init) => {
      runs += /\/run$/.test(url);
      saves += init?.method === 'PATCH';
      return fetch(url, init);
    };
    try {
      await drawer({ title: 'Stress test' });
      setVal($('#drawer-prompt'), 'Not approved');
      await click('.tf-point-actions button', '保存并运行');
      check(asked.includes(fixture.gate.title) && asked.includes('消耗额度') && asked.includes('标为过期') &&
        !runs && !saves && $('#drawer-prompt').value === 'Not approved',
        `declined warning must not save or launch, asked=${asked}, runs=${runs}, saves=${saves}`);
      await closeDrawer();
    } finally { Object.assign(window, { confirm, fetch }); }
  });

  scenarios.set('gate not due yet', async () => {
    check(!!find('.tf-node-card[data-status="pending"]', '尚未轮到拍板'), 'future gate is not marked on the graph');
    check(find('.tf-viewbar [role="tab"]', '待处理')?.textContent === '待处理7', 'badge should count three due gates, two stale and two failed points');
    await drawer({ title: 'Monitor' });
    await audit('future gate drawer', () => !!find('.tf-drawer', '等待上游完成：Publish'));
    check(!$('.tf-drawer textarea[placeholder="输入决策答复…"]'), 'future gate offers an answer');
    check(!find('.tf-point-actions button', '运行'), 'future gate offers a run');
    await closeDrawer();
    await view('待处理');
    await wait(() => $('section[aria-label="待人工拍板"]'), 'decisions');
    check(all('section[aria-label="待人工拍板"] form').length === 3 && !find('.tf-workspace-body form', 'Keep monitoring?'),
      'Review should list only the gates that are due');
    await openSidebar();
    await click(nav + ' button', '总览');
    await wait(() => !!find('form', 'Approve the revised risk budget?'), 'global worker question');
    check(!find('form', 'Keep monitoring?'), 'global inbox must hide the future decision');
    await goal($(nav + ' button[title="Portfolio risk review"]').title);
    await wait(() => cards() === fixture.count, 'graph');
  });

  scenarios.set('run limit', async () => {
    // What "Run ready" says and does follows auto-advance and the Goal's limit. The page is shown each state by
    // rewriting what it reads; nothing is started.
    const { fetch } = window;
    const goalId = fixture.rich.goalId;
    const path = '/api/goals/' + goalId;
    const { title } = (await (await fetch('/api/goals')).json()).goals.find(g => g.id === goalId);
    const actions = '.tf-graph-actions button';
    const ready = () => find(actions, '运行就绪点');
    const withStale = () => find(actions, '运行就绪点（含过期点');
    const inboxStale = () => find('section[aria-label="受上游更新影响的过期点"] button', '运行就绪点（含过期点）');
    const count = () => Number(/\((\d+)\)/.exec(ready().textContent)?.[1]);
    const toast = text => all('.tf-toast').some(el => el.innerText.trim().startsWith(text));
    const faint = getComputedStyle(Object.assign(document.body.appendChild(document.createElement('i')), { style: 'color: var(--color-faint)' })).color;
    const sent = [];
    let auto = false, live = 0, paused = false, stopped = false, reply;
    const patch = goal => Object.assign(goal, { autoAdvance: auto, maxConcurrency: 2 });
    window.fetch = async (url, init) => {
      if (url === path + '/run-ready') {
        sent.push(JSON.parse(init.body));
        return Response.json(reply);
      }
      const response = await fetch(url, init);
      if ((init?.method ?? 'GET') !== 'GET' || !response.ok) return response;
      if (url === '/api/goals') {
        const body = await response.json();
        patch(body.goals.find(g => g.id === goalId));
        return Response.json(body);
      }
      if (url !== path + '/graph') return response;
      const graph = await response.json();
      patch(graph.goal);
      // The fixture has a failed Point, which pauses auto-advance. Outside the paused states it reads as finished.
      if (!paused) for (const p of graph.points) if (p.status === 'failed') p.status = 'done';
      // A worker that committed early still holds a slot, so finished Points can stand in for live ones.
      for (const p of graph.points.filter(p => p.status === 'done').slice(0, live)) {
        p.activeRunId = 'r_live_' + p.id;
        graph.liveRunIds.push(p.activeRunId);
      }
      // A person stopped the last run of every Point still to do, so auto-advance leaves them all alone.
      const [anyRun] = Object.values(graph.runsByPoint).flat();
      if (stopped) for (const p of graph.points.filter(p => p.status === 'pending')) {
        graph.runsByPoint[p.id] = [{ ...anyRun, id: 'r_stopped_' + p.id, pointId: p.id, status: 'stopped', error: null }, ...graph.runsByPoint[p.id] ?? []];
      }
      return Response.json(graph);
    };
    const show = async (next, shown) => {
      ({ auto, live, paused = false, stopped = false } = next);
      await fetch(path, { method: 'PATCH', body: JSON.stringify({ title }) });
      await wait(shown, 'run limit state ' + JSON.stringify(next));
    };
    const run = async (button, response, expected) => {
      reply = { skippedPointIds: [], ...response, startedRuns: Array(response.started).fill({}) };
      // An earlier notice must not pass for this one.
      for (const close of all('.tf-toast button')) close.click();
      await wait(() => !$('.tf-toast'), 'earlier notices dismissed');
      button.click();
      await wait(() => toast(expected), 'notice "' + expected + '", got ' + all('.tf-toast').map(el => el.innerText.trim()).join(' | '));
      await wait(() => !ready().querySelector('.animate-spin'), 'run request settled');
    };
    try {
      await show({ auto: false, live: 0 }, () => ready()?.title.startsWith('启动全部'));
      const n = count();
      const everything = /^运行全部 (\d+) 个就绪的待执行点和过期点，可能消耗额度$/;
      check(n > 0 && ready().title === `启动全部 ${n} 个就绪点，可能消耗额度` && !ready().disabled &&
        everything.exec(withStale().title)?.[1] >= n && !withStale().disabled,
        'with auto-advance off both buttons should offer every ready point: ' + ready().title + ' / ' + withStale().title);
      await run(ready(), { started: n, maxConcurrency: null, runningCount: 0, queuedCount: 0 }, `已启动 ${n} 个就绪点`);
      check(sent.length === 1 && !('maxConcurrency' in sent[0]), 'the page must leave the limit to the server: ' + JSON.stringify(sent));
      await audit('run ready with auto-advance off');

      await show({ auto: true, live: 1 }, () => ready()?.title.startsWith('最多同时运行'));
      check(ready().title === '最多同时运行 2 个，其余排队，跑完一个自动补上。可能消耗额度' && !ready().disabled &&
        withStale().title === '运行所有就绪的待执行点和就绪的过期点，最多同时运行 2 个，可能消耗额度' && !withStale().disabled &&
        !find(actions, '已满'), 'with a free slot both buttons should name the limit: ' + ready().title + ' / ' + withStale().title);
      await run(ready(), { started: 1, maxConcurrency: 2, runningCount: 1, queuedCount: 4 }, '已启动 1 个，4 个在排队，跑完一个会自动补上');
      // Stale Points left over are not queued, so the notice must not promise them.
      await run(withStale(), { started: 1, maxConcurrency: 2, runningCount: 1, queuedCount: 0 }, '已启动 1 个就绪点');
      // The last slot can go between drawing the button and pressing it.
      await run(ready(), { started: 0, maxConcurrency: 2, runningCount: 2, queuedCount: 4 },
        '已有 2 个在运行，达到上限 2。跑完一个会自动补上，可在目标设置中调整上限');
      check(!toast('当前没有可立即启动的就绪探索点'), 'a full goal must not be reported as having nothing ready');
      await run(ready(), { started: 0, maxConcurrency: 2, runningCount: 3, queuedCount: 4 }, '已有 3 个在运行，达到上限 2，可在目标设置中调整上限');
      await audit('run ready with a free slot');

      // A failed Point pauses auto-advance, so nothing left over starts by itself until it is handled.
      await show({ auto: true, live: 1, paused: true }, () => ready()?.title.includes('已暂停'));
      check(ready().title === '最多同时运行 2 个。自动推进已暂停，处理完失败点才会继续补上。可能消耗额度' && !ready().disabled,
        'a paused goal must not promise that the rest start by themselves: ' + ready().title);
      await show({ auto: true, live: 2, paused: true }, () => ready()?.disabled && ready().textContent.includes('已满'));
      check(ready().title === '已有 2 个在运行，达到上限 2，可在目标设置中调整上限',
        'a full and paused goal must not promise the next start: ' + ready().title);

      await show({ auto: true, live: 2 }, () => ready()?.disabled && ready().title.includes('跑完一个'));
      const mark = button => [...button.querySelectorAll('span')].find(el => el.textContent === '· 已满 2/2');
      check(ready().textContent.replace(/\s+/g, '') === `运行就绪点(${count()})·已满2/2` && getComputedStyle(mark(ready())).color === faint &&
        ready().title === '已有 2 个在运行，达到上限 2。跑完一个会自动补上，可在目标设置中调整上限',
        'a full goal should disable Run ready and say why: ' + ready().textContent + ' / ' + ready().title);
      check(withStale().disabled && !!mark(withStale()) && withStale().title === '已有 2 个在运行，达到上限 2，可在目标设置中调整上限',
        'a full goal should disable the stale variant too: ' + withStale().textContent + ' / ' + withStale().title);
      await audit('run ready when full');

      // Over the limit, one run finishing frees no slot, so neither the hover nor the notice may promise the next start.
      await show({ auto: true, live: 3 }, () => ready()?.textContent.includes('已满 3/2'));
      check(ready().disabled && ready().title === '已有 3 个在运行，达到上限 2，可在目标设置中调整上限',
        'a goal over its limit must not promise the next start: ' + ready().title);
      // Points a person stopped are started by pressing the button, never by auto-advance.
      await show({ auto: true, live: 1, stopped: true }, () => ready()?.title === '最多同时运行 2 个。可能消耗额度');
      check(!ready().disabled && count() > 0, 'manually stopped points stay startable by hand: ' + ready().textContent);
      await show({ auto: true, live: 2, stopped: true }, () => ready()?.disabled && ready().textContent.includes('已满 2/2'));
      check(ready().title === '已有 2 个在运行，达到上限 2，可在目标设置中调整上限',
        'a full goal with only manually stopped points must not promise the next start: ' + ready().title);
      await show({ auto: true, live: 2 }, () => ready()?.title.includes('跑完一个'));
      await view('待处理');
      await audit('run ready when full in the inbox', () => inboxStale()?.disabled && !!mark(inboxStale()));
      check(inboxStale().title === withStale().title, 'the inbox button should explain the limit like the command bar: ' + inboxStale().title);
      await show({ auto: false, live: 0 }, () => inboxStale() && !inboxStale().disabled);
      check(everything.test(inboxStale().title), 'inbox button with auto-advance off: ' + inboxStale().title);
      await view('图谱');
    } finally {
      window.fetch = fetch;
      await fetch(path, { method: 'PATCH', body: JSON.stringify({ title }) });
    }
    await wait(() => ready() && !ready().disabled && !find(actions, '已满'), 'run actions restored');
  });

  scenarios.set('run actions keep their place', async () => {
    // "Run ready" disables itself once pressed. A second click at the same spot must not reach the auto-advance switch.
    const { fetch } = window;
    window.fetch = (url, init) => /run-ready$/.test(url) ? new Promise(() => {}) : fetch(url, init);
    try {
      const ready = find('.tf-graph-actions button', '运行就绪点');
      const staleAction = find('.tf-graph-actions button', '运行就绪点（含过期点');
      check(!!staleAction && !find('.tf-graph-actions button', '重跑过期点') &&
        /^运行全部 \d+ 个就绪的待执行点和过期点，可能消耗额度$/.test(staleAction.title),
        'command bar stale action should count the ready pending and stale points, with no aside and no limit while auto-advance is off');
      const { left, top, width, height } = ready.getBoundingClientRect();
      ready.click();
      await wait(() => ready.disabled, 'run request in flight');
      await frame();
      for (const x of [left + 4, left + width / 2, left + width - 4]) {
        const hit = document.elementFromPoint(x, top + height / 2)?.closest('button');
        check(!hit || hit === ready, 'a second click on "run ready" would press ' + (hit && describe(hit)));
      }
    } finally { window.fetch = fetch; }
  });

  scenarios.set('kept prompt', async () => {
    const card = () => find('.tf-node-card', fixture.rich.title);
    const locked = () => !!card()?.querySelector('.tf-node-lock');
    const before = locked();
    await drawer(fixture.rich, 'kept prompt');
    const toggle = '.tf-drawer .tf-lock-toggle';
    check($(toggle).getAttribute('aria-pressed') === String(before), 'the switch and the lock on the card disagree');
    for (const want of [!before, before]) {
      await click(toggle + ':enabled');
      await audit('kept prompt ' + (want === before ? 'restored' : 'switched'), () =>
        $(toggle + ':enabled')?.getAttribute('aria-pressed') === String(want) && locked() === want);
    }
    await closeDrawer();
  });

  scenarios.set('archived point over the graph', async () => {
    const confirm = window.confirm;
    window.confirm = () => true;
    try {
      await click('button[aria-label="归档任务「Release checks」"]');
      await click('button', '来自已归档任务 · 1');
      await audit('archived input open', () => drawerShows(fixture.gate));
      const covered = all('.tf-view button, .tf-view summary, .tf-view textarea').filter(el =>
        el.checkVisibility({ visibilityProperty: true }) && !el.closest('[inert]'));
      check(splitView || !covered.length, 'controls under the panel stay in the tab order: ' + covered.slice(0, 3).map(describe).join(', '));
      await closeDrawer();
      await click('summary', '已归档任务 (1)');
      await click('button[aria-label="恢复任务「Release checks」"]');
      await audit('restored', () => cards() === fixture.count);
    } finally { window.confirm = confirm; }
  });

  scenarios.set('cross-task return badges', async () => {
    const jsonPost = (url, body) => fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(r => r.json());
    const { goal } = await jsonPost('/api/goals', { title: 'Return badge check', cwd: '/workspace/return-badges' });
    try {
      const { tasks: [t0] } = await (await fetch(`/api/goals/${goal.id}/graph`)).json();
      const { task: t1 } = await jsonPost(`/api/goals/${goal.id}/tasks`, { title: 'Follow-up' });
      const mk = (taskId, title) => jsonPost(`/api/goals/${goal.id}/points`, { taskId, title, prompt: 'x' }).then(r => r.point);
      const link = (fromPointId, toPointId) => jsonPost(`/api/goals/${goal.id}/edges`, { fromPointId, toPointId });
      const a0 = await mk(t0.id, 'A0 root');
      const a1 = await mk(t0.id, 'A1 row');
      const a01 = await mk(t0.id, 'A0 step 1');
      const a02 = await mk(t0.id, 'A0 step 2');
      const b0 = await mk(t1.id, 'B0 root');
      const b1 = await mk(t1.id, 'B1 step 1');
      await link(a0.id, a01.id);
      await link(a01.id, a02.id);
      await link(b0.id, b1.id);
      // Cross-Task returns: multi-input select on B0, multi-output select on A0_2, consecutive-row A0/A1 badges.
      await link(a02.id, b0.id);
      await link(a02.id, b1.id);
      await link(a0.id, b0.id);
      await link(b1.id, a1.id);

      await openSidebar();
      await click(nav + ' button', 'Return badge check');
      await audit('return badges shown', () => cards() === 6 && all('.tf-return-badge').length >= 5);
      await closeSidebar();

      const badges = all('.tf-return-badge').map(el => ({ el, r: el.getBoundingClientRect() }));
      const cardRects = all('.tf-node-card').map(el => el.getBoundingClientRect());
      for (let i = 0; i < badges.length; i++) {
        const a = badges[i].r;
        for (let j = i + 1; j < badges.length; j++) {
          const b = badges[j].r;
          const overlap = a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
          check(!overlap, `return badges overlap: "${badges[i].el.textContent}" vs "${badges[j].el.textContent}"`);
        }
        for (const c of cardRects) {
          const overlap = a.left < c.right - 1 && a.right > c.left + 1 && a.top < c.bottom - 1 && a.bottom > c.top + 1;
          check(!overlap, `return badge overlaps a card: "${badges[i].el.textContent}"`);
        }
      }
      check(all('.tf-canvas-viewport svg').every(s => s.style.zIndex !== '4'), 'return overlay arc should be hidden at rest');

      const a1Badge = find('button.tf-return-badge', 'B1 step 1');
      check(!!a1Badge, 'missing A1 incoming return badge button');
      check(all('select.tf-return-badge').length === 2, 'expected multi-input and multi-output return badge selects');
      a1Badge?.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      a1Badge?.dispatchEvent(new FocusEvent('focus', { bubbles: false }));
      await wait(() => all('.tf-canvas-viewport svg').some(s => s.style.zIndex === '4' && s.querySelector('path[stroke-dasharray]')),
        'hover/focus should draw return overlay arc');
      await click('button.tf-return-badge', 'B1 step 1');
      await audit('badge click opens upstream', () => drawerShows(b1));
      await closeDrawer();
    } finally {
      await openSidebar();
      await click(nav + ' button', 'Portfolio risk review');
      await wait(() => cards() === fixture.count, 'restored fixture goal');
      await fetch(`/api/goals/${encodeURIComponent(goal.id)}`, { method: 'DELETE' });
      await wait(
        () => !$(`.tf-sidebar button[title="Return badge check"]`) && cards() === fixture.count,
        'removed temporary return-badge goal from sidebar',
      );
      await closeSidebar();
    }
  });

  scenarios.set('global inbox', async () => {
    const checkJumpedCardVisible = async (title) => {
      await wait(() => !$('.tf-canvas-viewport > div')?.getAnimations()
        .some(animation => animation.transitionProperty === 'transform'), 'global jump canvas transition');
      const viewport = $('.tf-canvas-viewport');
      const card = find('.tf-node-card', title);
      const drawer = $('.tf-drawer');
      check(Boolean(viewport && card && drawer), `global jump missing viewport/card/drawer for ${title}`);
      if (!viewport || !card || !drawer) return;
      const vRect = viewport.getBoundingClientRect();
      const cRect = card.getBoundingClientRect();
      const dRect = drawer.getBoundingClientRect();
      const visibleRight = vRect.width - dRect.width >= 200 ? dRect.left : vRect.right;
      // A Goal opens whole down to 60%.
      check(zoom() >= 60, `global jump zoom=${zoom()}% for ${title} (expected >=60%)`);
      check(
        cRect.left >= vRect.left - 1 && cRect.right <= visibleRight + 1
          && cRect.top >= vRect.top - 1 && cRect.bottom <= vRect.bottom + 1,
        `global jump card "${title}" out of unobstructed canvas: card=[${Math.round(cRect.left)}..${Math.round(cRect.right)}, ${Math.round(cRect.top)}..${Math.round(cRect.bottom)}], visible=[${Math.round(vRect.left)}..${Math.round(visibleRight)}, ${Math.round(vRect.top)}..${Math.round(vRect.bottom)}]`,
      );
    };

    // Pan the current Goal far off-screen first so the saved viewport would hide a jumped node if not re-fit.
    $('.tf-canvas-viewport')?.dispatchEvent(new WheelEvent('wheel', { deltaX: -900, deltaY: -700 }));
    await frame();

    await click(nav + ' button', '总览');
    await audit('global inbox recent completions', () =>
      !!find('.tf-global-counts', '最近完成 2')
      && !!find('.tf-global-row[data-status="done"]', fixture.session.title)
      && !!find('.tf-global-row[data-status="done"]', fixture.rich.title));
    const section = $('section[aria-label="Portfolio risk review"]');
    check(!!section, 'global inbox main goal section');
    const items = [...section.querySelectorAll('form, .tf-global-row')];
    const firstDone = items.findIndex(el => el.dataset.status === 'done');
    const lastActive = items.reduce((max, el, i) => (el.dataset.status !== 'done' ? i : max), -1);
    check(firstDone > lastActive && lastActive >= 0, `done rows must appear after active rows (lastActive=${lastActive}, firstDone=${firstDone})`);
    check(!!find('.tf-global-row[data-status="done"]', 'Trials complete'), 'done row must show conclusion preview');

    // Completing a downstream point hides its done upstream so only the latest frontier stays,
    // and a completion-only Goal stays below Goals with active items.
    const created = await fetch(`/api/goals/${fixture.session.goalId}/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        taskId: fixture.session.taskId,
        title: 'Publish simulation verdict',
        prompt: 'Summarize the final simulation verdict.',
        dependsOn: [fixture.session.id],
      }),
    }).then(r => r.json());
    const targetDone = await fetch(`/api/goals/${fixture.target.id}/points`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        taskId: fixture.destination.id,
        title: 'Release notes drafted',
        prompt: 'Draft release notes.',
      }),
    }).then(r => r.json());
    const nextId = created.point.id;
    const targetDoneId = targetDone.point.id;
    const extraDoneSpecs = [
      { title: 'Recent frontier kept', minutesAgo: 10 },
      { title: 'Recent frontier trimmed', minutesAgo: 90 },
      { title: 'Expired frontier hidden', minutesAgo: 125 },
    ];
    const extraCreated = await Promise.all(extraDoneSpecs.map(({ title }) =>
      fetch(`/api/goals/${fixture.session.goalId}/points`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: fixture.session.taskId, title, prompt: title }),
      }).then(r => r.json())));
    const extraIds = extraCreated.map(r => r.point.id);
    try {
      await Promise.all([
        fetch(`/api/points/${nextId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: 'done',
            conclusion: {
              summary: 'Simulation verdict published cleanly.',
              highlights: [],
              artifacts: [],
              source: 'human_edit',
              updatedAt: new Date().toISOString(),
            },
          }),
        }),
        fetch(`/api/points/${targetDoneId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: 'done',
            conclusion: {
              summary: 'Release notes ready for review.',
              highlights: [],
              artifacts: [],
              source: 'human_edit',
              updatedAt: new Date().toISOString(),
            },
          }),
        }),
        ...extraCreated.map((res, idx) => fetch(`/api/points/${res.point.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: 'done',
            conclusion: {
              summary: extraDoneSpecs[idx].title,
              highlights: [],
              artifacts: [],
              source: 'human_edit',
              updatedAt: new Date(Date.now() - extraDoneSpecs[idx].minutesAgo * 60_000).toISOString(),
            },
          }),
        })),
      ]);
      await wait(() =>
        !!find('.tf-global-row[data-status="done"]', 'Publish simulation verdict')
        && !find('.tf-global-row[data-status="done"]', fixture.session.title)
        && !!find('.tf-global-row[data-status="done"]', 'Recent frontier kept')
        && !find('.tf-global-row[data-status="done"]', 'Recent frontier trimmed')
        && !find('.tf-global-row[data-status="done"]', 'Expired frontier hidden')
        && !!find('.tf-global-row[data-status="done"]', 'Release notes drafted')
        && !!find('.tf-global-counts', '最近完成 5')
        && !!find('button.tf-global-more', '展开其余 1 条'),
      'global inbox shows 3 newest recent completions collapsed with true 2h total badge');
      await click('button.tf-global-more', '展开其余 1 条');
      await wait(() =>
        !!find('.tf-global-row[data-status="done"]', 'Recent frontier trimmed')
        && !find('.tf-global-row[data-status="done"]', 'Expired frontier hidden')
        && !!find('button.tf-global-more', '收起'),
      'expanding recent completions reveals remaining items within 2h only');
      await click('button.tf-global-more', '收起');
      await wait(() =>
        !find('.tf-global-row[data-status="done"]', 'Recent frontier trimmed')
        && !!find('button.tf-global-more', '展开其余 1 条'),
      'collapsing recent completions hides overflow again');
      // Widening the configurable recent window reveals the 125m-old frontier immediately, and resets cleanly back to 2h.
      choose('select[aria-label="近期完成窗口"]', '6');
      await wait(() =>
        !!find('.tf-global-counts', '最近完成 6')
        && !!find('button.tf-global-more', '展开其余 2 条'),
      'widening recent window to 6h includes 125m-old completion');
      await click('button.tf-global-more', '展开其余 2 条');
      await wait(() => !!find('.tf-global-row[data-status="done"]', 'Expired frontier hidden'),
        'expanding under 6h window reveals 125m-old frontier');
      choose('select[aria-label="近期完成窗口"]', '2');
      await wait(() =>
        !find('.tf-global-row[data-status="done"]', 'Expired frontier hidden')
        && !!find('.tf-global-counts', '最近完成 5'),
      'returning recent window to 2h hides 125m-old frontier again');
      await click('button.tf-global-more', '收起');
      await wait(() => !!find('button.tf-global-more', '展开其余 1 条'), 're-collapsed after window test');
      // Pinning a completed line in Overview keeps it under Following, and pinning an >2h frontier surfaces it past the 2h cutoff.
      await click('button[aria-label="持续关注「Recent frontier kept」"]');
      await wait(() =>
        !!find('.tf-global-counts', '持续关注 1')
        && !!find('.tf-global-counts', '最近完成 4')
        && !!find('button[aria-label="取消持续关注「Recent frontier kept」"]'),
      'pinning a recent completion moves it to Following without changing total visibility');
      const expiredId = extraIds[2];
      await fetch(`/api/points/${expiredId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: true }),
      });
      await wait(() =>
        !!find('.tf-global-counts', '持续关注 2')
        && !!find('.tf-global-row[data-status="done"][data-pinned="true"]', 'Expired frontier hidden'),
      'pinning an older (>2h) completion surfaces it in Overview without collapsing');
      await click('button[aria-label="取消持续关注「Expired frontier hidden」"]');
      await wait(() =>
        !find('.tf-global-row[data-status="done"]', 'Expired frontier hidden')
        && !!find('.tf-global-counts', '持续关注 1'),
      'unpinning an older (>2h) completion lets it drop back out of the 2h window');
      await click('button[aria-label="取消持续关注「Recent frontier kept」"]');
      await wait(() =>
        !find('.tf-global-counts', '持续关注')
        && !!find('.tf-global-counts', '最近完成 5'),
      'unpinning the last followed point restores default recent-only counts');
      const goalHeaders = all('.tf-global-inbox section > h3').map(el => el.textContent?.trim());
      check(
        goalHeaders.indexOf('Portfolio risk review') < goalHeaders.indexOf(fixture.target.title),
        `active goal must precede completion-only goal: ${JSON.stringify(goalHeaders)}`,
      );
      await click('.tf-global-row[data-status="done"]', 'Publish simulation verdict');
      await wait(() => !!find('.tf-drawer', 'Simulation verdict published cleanly.'), 'clicking done row opens its drawer');
      await checkJumpedCardVisible('Publish simulation verdict');
      // PointDrawer also lets the user follow/unfollow and reflects the pin marker on the graph card.
      await click('.tf-point-status button', '持续关注');
      await wait(() =>
        !!find('.tf-point-status button', '取消关注')
        && !!find('.tf-node-card', 'Publish simulation verdict')?.querySelector('.tf-node-pin'),
      'drawer follow toggles to Unfollow and shows pin indicator on graph card');
      await click('.tf-point-status button', '取消关注');
      await wait(() =>
        !!find('.tf-point-status button', '持续关注')
        && !find('.tf-node-card', 'Publish simulation verdict')?.querySelector('.tf-node-pin'),
      'drawer unfollow toggles back to Follow and removes pin indicator on graph card');
      await closeDrawer();

      // Cross-Goal jump from global inbox must also land cleanly inside the unobstructed canvas.
      await click(nav + ' button', '总览');
      await wait(() => !!find('.tf-global-row[data-status="done"]', 'Release notes drafted'), 'global inbox reloaded for cross-goal jump');
      await click('.tf-global-row[data-status="done"]', 'Release notes drafted');
      await wait(() => !!find('.tf-drawer', 'Release notes ready for review.'), 'clicking cross-goal row opens its drawer');
      await checkJumpedCardVisible('Release notes drafted');
      await closeDrawer();
      await goal('Portfolio risk review');
    } finally {
      await Promise.all([nextId, targetDoneId, ...extraIds].map(id =>
        fetch(`/api/points/${id}`, { method: 'DELETE' })));
    }
    await wait(() => cards() === fixture.count, 'graph restored after global inbox check');
  });

  scenarios.set('decision asked again', async () => {
    const { fetch } = window;
    const answers = [];
    window.fetch = (url, init) => {
      if (!/\/answer$/.test(url)) return fetch(url, init);
      answers.push(JSON.parse(init.body));
      return Promise.resolve(Response.json({ point: { status: 'done' }, staledPointIds: [] }));
    };
    try {
      await view('待处理');
      await audit('decision asked again', () => !!find('.tf-decision-previous', '你上次的决定：Publish today'));
      check(!!find('.tf-decision-previous', 'Draft') && all('.tf-decision-previous').length === 1,
        'only a decision asked again should say what changed');
      await click('.tf-decision-previous button', '维持原决定');
      await wait(() => answers.length, 'kept decision');
      check(answers[0].answer === 'Publish today' && answers[0].rerunPoint === false,
        'keeping a decision must record it again without a run: ' + JSON.stringify(answers));
      await view('图谱');
      await wait(() => cards() === fixture.count, 'graph');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('answer with unfinished upstream', async () => {
    const { confirm, fetch } = window;
    const answers = [];
    let asked = 0, runs = 0;
    window.confirm = message => { asked += message.includes('Reconcile'); return false; };
    window.fetch = (url, init) => {
      runs += /\/run$/.test(url);
      if (!/\/answer$/.test(url)) return fetch(url, init);
      answers.push(JSON.parse(init.body));
      return Promise.resolve(Response.json({ point: { status: answers.length === 2 ? 'stale' : 'done' }, staledPointIds: [] }));
    };
    const field = form => $(form + ' textarea, ' + form + ' input:not([type="radio"])');
    const submit = async (form, button) => {
      const input = field(form);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, 'Yes');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await click(form + ' button', button);
      return input;
    };
    try {
      await drawer({ title: 'Validate' });
      const form = '.tf-drawer form:has(button[type="submit"])';
      const declined = await submit(form, '确认并继续执行');
      check(asked === 1 && answers.length === 0 && runs === 0,
        `declined drawer answer: asked=${asked}, answers=${answers.length}, runs=${runs}`);
      check(declined.value === 'Yes', 'declining should keep the typed answer');
      await closeDrawer();
      await drawer({ title: 'Sign off notes' });
      check($(form + ' button[type="submit"].tf-btn-primary')?.textContent === '确认决定' &&
        $(form).textContent.includes('没有下游探索点'), 'planned leaf should explain the end of this branch');
      await submit(form, '确认决定');
      // These answers change nothing on the server, so each question comes back. It must come back empty.
      await wait(() => field(form)?.value === '', 'saved answer cleared');
      check(!!find('.tf-toast', '本分支已结束'), 'saved leaf should not promise future work');
      check(asked === 1 && answers.length === 1 && answers[0].rerunPoint === false,
        `saving only should not warn: asked=${asked}, answers=${JSON.stringify(answers)}`);
      await closeDrawer();
      await view('待处理');
      const asking = find('form', 'Skip the slow checks?');
      asking.dataset.test = 'asking';
      const inboxInput = await submit('form[data-test="asking"]', '确认并继续执行');
      check(asked === 2 && answers.length === 1 && runs === 0 && inboxInput.value === 'Yes',
        `declined inbox answer: asked=${asked}, answers=${answers.length}, runs=${runs}`);
      const planned = find('form', 'Publish the notes?');
      check(planned.querySelector('button[type="submit"].tf-btn-primary')?.textContent === '确认决定',
        'planned inbox gate must default to saving');
      setVal(planned.querySelector('textarea'), 'Yes');
      await frame();
      planned.requestSubmit();
      await wait(() => find('form', 'Publish the notes?')?.querySelector('textarea').value === '', 'planned inbox decision');
      check(!!find('.tf-toast', '上游内容已变更'), 'an answer to changed inputs must say that later steps stay blocked');
      const worker = find('form', 'Approve the revised risk budget?');
      check(worker.querySelector('button[type="submit"].tf-btn-primary')?.textContent === '确认并继续执行',
        'inbox worker question should prioritize continuation');
      setVal(worker.querySelector('textarea'), 'Proceed');
      await frame();
      worker.requestSubmit();
      await wait(() => find('form', 'Approve the revised risk budget?')?.querySelector('textarea').value === '', 'worker inbox decision');
      check(asked === 2 && runs === 0 && answers.length === 3 && answers.every(a => a.questionId) &&
        answers[1].rerunPoint === false && answers[2].rerunPoint === true,
        'unexpected inbox decision requests: ' + JSON.stringify(answers));
      await view('图谱');
      await wait(() => cards() === fixture.count, 'graph');
    } finally { Object.assign(window, { confirm, fetch }); }
  });

  scenarios.set('replace a saved decision', async () => {
    const notes = { title: 'Sign off notes' };
    await drawer(notes);
    const prompt = $('#drawer-prompt').value;
    setVal($('.tf-drawer form textarea'), 'Wait until Monday');
    await click('.tf-drawer form button[type="submit"]');
    await audit('revised decision', () => !!find('.tf-saved-decision', 'Wait until Monday'));
    // This Point was decided before decisions were records, so its result still ends with the old one. It is left as saved.
    check(find('.tf-drawer-body .tf-decisions', 'Wait until Monday') && !find('.tf-drawer-body .tf-decisions', 'Publish today') &&
      !find('.tf-drawer-body .tf-md', 'Wait until Monday') && !!find('.tf-drawer-body .tf-md', 'Publish today') &&
      !all('.tf-drawer-body li').some(li => li.textContent === 'Notes'),
      'show only the new decision under Your decisions, leave the result as saved, without the highlights');
    check($('#drawer-prompt').value === prompt, 'a decision leaves the brief as it was');
    await drawer(fixture.session);
    check(!$('.tf-saved-decision'), 'do not carry a decision to another Point');
    await drawer(notes);
    check(!$('.tf-saved-decision'), 'returning to the Point must not restore the confirmation');
    // Edit the brief and restore it, so this human gate is open again for subsequent scenarios.
    // The restoring edit is typed the moment the first save shows, and must not be dropped.
    setVal($('#drawer-prompt'), prompt + ' Check the dates.');
    const typed = new Promise(resolve => {
      const shown = new MutationObserver(() => {
        if (find('.tf-drawer button', '撤销')) return;
        shown.disconnect();
        setVal($('#drawer-prompt'), prompt);
        resolve();
      });
      shown.observe($('.tf-drawer'), { childList: true, subtree: true });
    });
    await click('.tf-drawer section button', '保存');
    await typed;
    await wait(() => !!find('.tf-drawer section button', '保存'), 'an edit typed as a save shows to be kept');
    check($('#drawer-prompt').value === prompt, 'keep what is typed the moment a save shows');
    await click('.tf-drawer section button', '保存');
    await wait(() => !find('.tf-drawer button', '撤销'), 'brief saved');
    // That save is over. After a change from elsewhere, the saved text typed again is an edit: the next change leaves it.
    const { id } = (await (await fetch(`/api/goals/${fixture.gate.goalId}/graph`)).json()).points.find(p => p.title === notes.title);
    const elsewhere = body => fetch('/api/points/' + id, { method: 'PATCH', body: JSON.stringify(body) });
    await elsewhere({ prompt: prompt + ' B' });
    await wait(() => $('#drawer-prompt').value === prompt + ' B', 'a change from elsewhere to show');
    setVal($('#drawer-prompt'), prompt);
    // The new title tells when the second change has reached the page.
    await elsewhere({ prompt: prompt + ' C', title: 'Renamed elsewhere' });
    await wait(() => !!find('.tf-drawer-title', 'Renamed elsewhere'), 'a second change from elsewhere');
    check($('#drawer-prompt').value === prompt, 'keep the saved text typed again when a change arrives from elsewhere');
    await elsewhere({ prompt, title: notes.title });
    await wait(() => !!find('.tf-drawer-title', notes.title) && !find('.tf-drawer button', '撤销'), 'brief restored');
    await wait(() => !!find('.tf-drawer form', 'Publish the notes?'), 'reopen gate after brief edit');
    await closeDrawer();
  });

  scenarios.set('your decisions', async () => {
    const notes = { title: 'Sign off notes' };
    const stored = async () => (await (await fetch(`/api/goals/${fixture.gate.goalId}/graph`)).json())
      .points.find(p => p.title === notes.title);
    const { id, goalId, taskId } = await stored();
    const ask = async (question, pointId = id) => {
      const res = await fetch('/api/points/' + pointId, {
        method: 'PATCH', body: JSON.stringify({ status: 'needs_human', pendingQuestion: { question, options: [] } }),
      });
      if (!res.ok) throw new Error('ask: ' + await res.text());
    };
    const decide = async (question, answer, pointId = id) => {
      await ask(question, pointId);
      const res = await fetch(`/api/points/${pointId}/answer`, { method: 'POST', body: JSON.stringify({ answer, rerunPoint: false }) });
      if (!res.ok) throw new Error('answer: ' + await res.text());
    };
    const box = '.tf-drawer-body .tf-decisions';
    const title = () => find('.tf-drawer-body .tf-section-title', '你的决定');
    const items = () => all(box + ' > .tf-decisions-item');
    const lines = el => Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight));
    const numbered = (first, last, n) => [first, ...Array.from({ length: n }, (_, i) => `${i + 1}. Point ${i + 1} of the second cut.`), last].join('\n');
    const question = numbered('The second cut is ready. What changed:', 'Can this cut be published?', 9);
    const answer = numbered('Mostly, with changes:', 'Keep the theme.', 7);

    await drawer(fixture.rich);
    check(!$(box) && !title(), 'a Point without decisions has no decisions block');

    if (!(await stored()).decisions.length) await decide('Publish the notes?', 'Publish on Monday');
    await drawer(notes, 'one decision');
    await wait(() => title()?.querySelector('.tf-meta').textContent === '1', 'one decision listed');
    const headings = all('.tf-drawer-body .tf-section-title').map(el => el.textContent);
    const at = headings.indexOf(title().textContent);
    check(headings[at - 1] === '意图与要求' && headings[at + 1]?.startsWith('当前结论'), 'decisions sit between the brief and the result: ' + headings);
    check(items().length === 1 && !$(box + ' .tf-decisions-earlier') && !$(box + ' .tf-decisions-more'),
      'one short decision needs no earlier row and no expander');
    check(!!find(box + ' button.tf-decisions-row', 'Publish the notes?') && !$('#drawer-prompt').value.includes('拍板决定'),
      'the question is one line above its answer, and the brief holds no decision');

    await decide('Use the short title?', 'Yes, the short one.');
    await decide(question, answer);
    await audit('several decisions', () => title()?.querySelector('.tf-meta').textContent === '3');
    const asked = $(box + ' button.tf-decisions-row');
    check(asked.textContent.includes('Can this cut be published?') && !asked.textContent.includes('What changed'),
      'the closed question shows its last line');
    const text = () => $(box + ' .tf-decisions-text:not([data-quoted])');
    const more = () => text().nextElementSibling;
    await wait(() => text().matches('[data-clipped]'), 'long answer cut');
    check(lines(text()) === 5 && more()?.textContent === '展开全文' && more().getAttribute('aria-expanded') === 'false',
      `a long answer shows five lines and an expander: ${lines(text())}`);
    more().focus();
    check(document.activeElement === more() && more().localName === 'button', 'the expander takes keyboard focus');
    more().click();
    await wait(() => text().matches('[data-full]'), 'answer opened');
    check(text().scrollHeight <= text().clientHeight + 1 && text().textContent === answer && more().textContent === '收起全文',
      'the open answer is whole and can be closed again');
    more().click();
    await wait(() => text().matches('[data-clipped]'), 'answer closed');
    asked.click();
    await wait(() => $(box + ' .tf-decisions-text[data-quoted][data-clipped]'), 'long question opened, cut to five lines');
    const quoted = $(box + ' .tf-decisions-text[data-quoted]');
    check(lines(quoted) === 5 && quoted.textContent === question && quoted.nextElementSibling?.textContent === '展开全文',
      'an opened long question is cut like the answer');
    asked.click();
    await wait(() => !$(box + ' .tf-decisions-text[data-quoted]'), 'question closed');

    const earlier = $(box + ' .tf-decisions-earlier');
    check(earlier.textContent === '更早的 2 条' && earlier.getAttribute('aria-expanded') === 'false' && items().length === 1,
      'earlier decisions start closed behind their count');
    earlier.click();
    await audit('earlier decisions', () => items().length === 3);
    check(items()[1].textContent.includes('Yes, the short one.') && !items()[1].textContent.includes('Use the short title?') &&
      items()[2].textContent.includes('Monday'), 'earlier decisions are one answer line each, newest first');
    const row = items()[1].querySelector('button');
    row.click();
    await wait(() => row.getAttribute('aria-expanded') === 'true', 'earlier decision opened');
    check(items()[1].textContent.split('Yes, the short one.').length === 2 && items()[1].textContent.includes('Use the short title?'),
      'an opened earlier decision shows its answer once, then its question');
    const page = $('.tf-drawer-body');
    check(page.scrollWidth <= page.clientWidth + 1, 'decisions must not widen the details');
    if (width <= 640) {
      // Where a tap lands on a button, which reaches past the line it draws.
      const small = all(box + ' button').filter(button => {
        button.scrollIntoView({ block: 'center' });
        const { left, top, height } = button.getBoundingClientRect();
        return [-19, 19].some(dy => document.elementFromPoint(left + 6, top + height / 2 + dy)?.closest('button') !== button);
      });
      check(all(box + ' button').length >= 5 && !small.length,
        'on a phone a finger gets 40px of every button in the block: ' + small.map(b => b.textContent.slice(0, 24)));
    }

    await ask('Publish the notes?');
    await wait(() => !!find('.tf-drawer form', 'Publish the notes?'), 'gate open again');
    await closeDrawer();

    // A Point that was only ever decided has no written result. A gate after it still reviews the decision, and the list finds it.
    const create = async (title, dependsOn) => (await (await fetch(`/api/goals/${goalId}/points`, {
      method: 'POST', body: JSON.stringify({ taskId, title, prompt: title, dependsOn }),
    })).json()).point.id;
    const picked = await create('Pick a date', []);
    const confirmed = await create('Confirm the date', [picked]);
    try {
      await decide('Which day suits everyone?', 'Thursday, after the review.', picked);
      await ask('Is the date final?', confirmed);
      await wait(() => !!find('.tf-node-card', 'Confirm the date'), 'gate after a decided Point');
      await drawer({ title: 'Confirm the date' }, 'review a decided input');
      await wait(() => !!find('.tf-drawer form', 'Is the date final?'), 'confirmation gate ready');
      const input = find('.tf-drawer-body .tf-section', '待审阅');
      check(input?.textContent.includes('Pick a date') && !input.textContent.includes('暂无已提交的结论') &&
        !!find('.tf-drawer-body .tf-section .tf-decisions', 'Thursday, after the review.') &&
        !!find('.tf-drawer-body .tf-section .tf-decisions button', 'Which day suits everyone?'),
        'a gate shows the decision of an input that has no written result');
      await closeDrawer();
      await view('列表');
      const rows = '.tf-workspace-body tbody tr';
      setVal($('input[aria-label="筛选探索点"]'), 'which day suits');
      await audit('list filtered by a question', () => all(rows).length === 1 && !!find(rows, 'Pick a date'));
      setVal($('input[aria-label="筛选探索点"]'), 'after the review');
      await wait(() => all(rows).length === 1 && !!find(rows, 'Pick a date'), 'list filtered by an answer');
      setVal($('input[aria-label="筛选探索点"]'), '');
      await view('图谱');
    } finally {
      for (const pointId of [confirmed, picked]) await fetch('/api/points/' + pointId, { method: 'DELETE' });
    }
    await wait(() => cards() === fixture.count, 'graph restored after the decision checks');
  });

  scenarios.set('planner draft and keys', async () => {
    const { fetch } = window;
    let plans = 0;
    window.fetch = (url, init) => /\/plan$/.test(url) ? (plans++, new Promise(() => {})) : fetch(url, init);
    const input = () => $('.tf-command-form textarea');
    const enter = init => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }));
    const main = $(nav + ' button[aria-current="true"]').title;
    try {
      setVal(input(), 'Keep me');
      await goal(fixture.target.title);
      await wait(() => input() && !input().disabled, 'composer of the other goal');
      check(input().value === '', 'a plan draft leaked into another goal');
      setVal(input(), 'Other goal');
      await goal(main);
      await audit('draft after goal switch', () => cards() === fixture.count && input()?.value === 'Keep me');
      // Choosing a word in an input method: the second is Safari, which has already ended the composition.
      enter({ isComposing: true });
      enter({ keyCode: 229 });
      enter({ shiftKey: true });
      await frame();
      check(plans === 0, 'confirming a word or adding a line submitted the plan');
      setVal(input(), '');
      // A wheel over the fixed parts of the panel scrolls it once, and not at all over the body itself.
      await drawer(fixture.rich);
      const body = $('.tf-drawer-body');
      $('.tf-point-actions').dispatchEvent(new WheelEvent('wheel', { deltaY: 30, bubbles: true }));
      await frame();
      check(body.scrollTop === 30, `wheel over the panel buttons scrolled ${body.scrollTop}px, expected 30`);
      $('#drawer-prompt').dispatchEvent(new WheelEvent('wheel', { deltaY: 30, bubbles: true }));
      await frame();
      check(body.scrollTop === 30, 'the panel scrolls twice for a wheel over the prompt');
      await closeDrawer();
    } finally { window.fetch = fetch; }
  });

  function planResponse(title, previewId) {
    return Response.json({
      summary: title, plannerHarness: 'codex', applied: false, staledPointIds: [], createdPointIds: [],
      ops: [{ op: 'create_task', title }], previewId,
    });
  }

  scenarios.set('stop a plan being generated', async () => {
    const { fetch } = window;
    let signal;
    window.fetch = (url, init) => url.endsWith('/plan')
      ? (signal = init.signal, new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))))
      : fetch(url, init);
    try {
      setVal($('.tf-command-form textarea'), 'Stop me');
      await click('.tf-command-form button', '生成改动预览');
      await wait(() => find('.tf-command-form button', '取消生成'), 'stop button while planning');
      await reachable(find('.tf-command-form button', '取消生成'));
      await click('.tf-command-form button', '取消生成');
      await wait(() => find('.tf-command-form button', '生成改动预览'), 'planning stopped');
      check(signal?.aborted, 'stopping must abort the plan request');
      check(!$('.tf-plan-bar') && !find('.tf-toast', '规划失败'), 'a stopped plan must leave no preview and no error');
      check($('.tf-command-form textarea').value === 'Stop me', 'stopping a plan lost the words');
      setVal($('.tf-command-form textarea'), '');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('plan preview after goal switch', async () => {
    const { fetch } = window;
    const reply = Promise.withResolvers();
    const applied = [];
    let recheck = { staledPointIds: ['p_x'], previewId: 'v_2' };
    window.fetch = (url, init) => {
      if (url.endsWith('/plan')) return reply.promise;
      // The first two attempts meet a graph that changed after the preview.
      if (url.endsWith('/apply-patch')) {
        applied.push([url, JSON.parse(init.body).previewId]);
        return Promise.resolve(applied.length < 3 ? Response.json({ error: 'changed' }, { status: 409 }) : Response.json({ staledPointIds: [] }));
      }
      if (url.endsWith('/preview-patch')) return Promise.resolve(Response.json(recheck, { status: recheck.error ? 409 : 200 }));
      return fetch(url, init);
    };
    // The bar holds the outcome and the buttons; the side panel lists the changes.
    const preview = '.tf-plan-bar';
    const main = $(nav + ' button[aria-current="true"]').title;
    try {
      const input = $('.tf-command-form textarea');
      setVal(input, 'Split');
      await click('.tf-command-form button', '生成改动预览');
      await goal(fixture.target.title);
      reply.resolve(Response.json({
        summary: 'Planned task', plannerHarness: 'codex', applied: false, staledPointIds: [], createdPointIds: [],
        ops: [{ op: 'create_task', title: 'Planned task' }], previewId: 'v_1', usage: { durationMs: 12300, outputTokens: 240 },
      }));
      await audit('preview ready elsewhere', () => !!find('.tf-toast', '切回该目标查看'));
      check(!$(preview), 'preview leaked into another goal');
      await goal(main);
      await audit('preview restored', () => !!find(preview, 'Planned task') && cards() === fixture.count);
      await reachable($(preview + ' .tf-btn-primary'));
      await reachable(find(preview + ' button', '取消'));
      check(!!find(preview, '用时 12.3s') && !!find(preview, '输出 240') && !find(preview, '输入 '),
        'plan usage must show what was reported and leave out what was not');
      setVal($('.tf-command-form textarea'), 'Newer words');
      await click(preview + ' button', '应用改动');
      await audit('preview checked again', () => !!find(preview, '应用后有 1 个已完成的步骤') && !!find('.tf-toast', '图已变化'));
      check($('.tf-command-form textarea').value === 'Newer words', 'a refused plan lost the draft');
      recheck = { error: 'Operation 1 (add_edge): Duplicate edge' };
      await click(preview + ' button', '应用改动');
      await audit('plan no longer fits', () => !!find(preview, 'Duplicate edge') && !!find(preview + ' button:enabled', '重新检查'));
      // Fixing the graph makes the paid plan usable again. No second planner call.
      recheck = { staledPointIds: [], previewId: 'v_3' };
      await click(preview + ' button', '重新检查');
      await wait(() => !find(preview, 'Duplicate edge') && find(preview + ' button:enabled', '应用改动'), 'plan fits again');
      await click(preview + ' button', '应用改动');
      await wait(() => !$(preview), 'preview applied');
      check($('.tf-command-form textarea').value === 'Newer words', 'applying an older preview cleared a newer draft');
      setVal($('.tf-command-form textarea'), '');
      check(JSON.stringify(applied) === JSON.stringify(['v_1', 'v_2', 'v_3'].map(id => ['/api/goals/' + fixture.session.goalId + '/apply-patch', id])),
        'wrong preview destination or ID: ' + applied);
    } finally { window.fetch = fetch; }
  });

  scenarios.set('independent goal previews', async () => {
    const { fetch } = window;
    const main = $(nav + ' button[aria-current="true"]').title;
    const input = () => $('.tf-command-form textarea');
    const preview = '.tf-plan-bar';
    window.fetch = (url, init) => url.endsWith('/plan')
      ? Promise.resolve(planResponse(JSON.parse(init.body).instruction)) : fetch(url, init);
    async function generate(title) {
      await wait(() => input() && !input().disabled, 'composer ready');
      setVal(input(), title);
      await click('.tf-command-form button', '生成改动预览');
      await wait(() => find(preview, title), title);
    }
    try {
      await generate('First task');
      await goal(fixture.target.title);
      await generate('Second task');
      await goal(main);
      await audit('first goal after second preview', () => cards() === fixture.count);
      check(find(preview, 'First task'), 'the second goal overwrote the first preview');
      if ($(preview)) await click(preview + ' button', '取消');
      setVal(input(), '');
      await goal(fixture.target.title);
      // The words moved into the plan, so the box is empty until the plan is dismissed.
      await wait(() => input()?.value === '' && find(preview, 'Second task'), 'second goal restored');
      if ($(preview)) await click(preview + ' button', '取消');
      setVal(input(), '');
      await goal(main);
      await wait(() => cards() === fixture.count, 'back to main goal');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('concurrent goal previews', async () => {
    const { fetch } = window;
    const main = $(nav + ' button[aria-current="true"]').title;
    const input = () => $('.tf-command-form textarea');
    const preview = '.tf-plan-bar';
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const firstUrl = '/api/goals/' + fixture.session.goalId + '/plan';
    const secondUrl = '/api/goals/' + fixture.target.id + '/plan';
    const requests = [];
    window.fetch = (url, init) => {
      if (!url.endsWith('/plan')) return fetch(url, init);
      requests.push(url);
      if (url === firstUrl) return first.promise;
      if (url === secondUrl) return second.promise;
      throw new Error('Unexpected plan destination: ' + url);
    };
    async function generate(title) {
      await wait(() => input() && !input().disabled, 'composer ready');
      setVal(input(), title);
      await click('.tf-command-form button', '生成改动预览');
    }
    try {
      await generate('First pending plan');
      await goal(fixture.target.title);
      await generate('Second pending plan');
      check(JSON.stringify(requests) === JSON.stringify([firstUrl, secondUrl]), 'wrong concurrent plan destinations');
      second.resolve(planResponse('Second arrived first'));
      await audit('second preview arrives first', () => !!find(preview, 'Second arrived first'));
      first.resolve(planResponse('First arrived last'));
      await goal(main);
      await audit('late first preview restored', () => cards() === fixture.count && !!find(preview, 'First arrived last'));
      await click(preview + ' button', '取消');
      setVal(input(), '');
      await goal(fixture.target.title);
      await audit('second preview survives late first response', () => !!find(preview, 'Second arrived first'));
      await click(preview + ' button', '取消');
      setVal(input(), '');
      await goal(main);
      await wait(() => cards() === fixture.count, 'back to main goal');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('goal switch while applying preview', async () => {
    const { fetch } = window;
    const main = $(nav + ' button[aria-current="true"]').title;
    const input = () => $('.tf-command-form textarea');
    const reply = Promise.withResolvers();
    let attempts = 0;
    window.fetch = (url, init) => {
      if (url.endsWith('/plan')) return Promise.resolve(planResponse('Apply me'));
      if (url.endsWith('/apply-patch')) {
        if (++attempts === 1) return Promise.resolve(Response.json({ error: 'Test apply failure' }, { status: 500 }));
        return reply.promise;
      }
      return fetch(url, init);
    };
    try {
      setVal(input(), ' Apply me ');
      await click('.tf-command-form button', '生成改动预览');
      await click('.tf-plan-bar button', '应用改动');
      await wait(() => find('.tf-toast', 'Test apply failure'), 'failed apply notification');
      check(input().value === '' && find('.tf-plan-bar', 'Apply me'), 'failed apply lost the preview or refilled the box');
      find('.tf-toast', 'Test apply failure').querySelector('button').click();
      await click('.tf-plan-bar button', '应用改动');
      await goal(fixture.target.title);
      await wait(() => input() && !input().disabled, 'other composer');
      setVal(input(), 'Other draft');
      await goal(main);
      await audit('applying after return', () => cards() === fixture.count && !!$('.tf-plan-bar .tf-btn-primary:disabled'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await frame();
      check($('.tf-plan-bar') && attempts === 2, 'Escape dismissed a pending apply or the retry ran twice');
      reply.resolve(Response.json({ staledPointIds: [] }));
      await wait(() => !$('.tf-plan-bar'), 'delayed apply completed');
      check(input().value === '', 'the remounted composer kept the applied draft');
      await goal(fixture.target.title);
      await wait(() => input()?.value === 'Other draft', 'other draft preserved');
      setVal(input(), '');
      await goal(main);
      await wait(() => cards() === fixture.count, 'back to main goal');
    } finally { window.fetch = fetch; }
  });

  // Opens the itemised plan if the layout starts with it closed, as a keyboard user would with the bar's button.
  async function openReview() {
    const closed = !$('.tf-plan-review');
    if (closed) await click('.tf-plan-bar button', '改动明细');
    await wait(() => $('.tf-plan-review'), 'plan details');
    if (closed) check(document.activeElement?.closest('.tf-plan-review'), 'opening the details left the keyboard focus behind them');
    for (const el of all('.tf-plan-review button')) {
      check(el.tabIndex >= 0, describe(el) + ' cannot be reached with Tab');
      await reachable(el);
    }
  }
  async function closeReview() {
    if (innerWidth >= 780) return;
    await click('.tf-plan-review button[aria-label="收起明细"]');
    check(document.activeElement?.closest('.tf-plan-bar'), 'closing the details lost the keyboard focus');
  }
  function planned(body) {
    return Response.json({ summary: 'Tidy up', plannerHarness: 'codex', applied: false, staledPointIds: [], createdPointIds: [], ...body });
  }

  scenarios.set('plan removal preview', async () => {
    const { fetch } = window;
    const { rich, spawned, blocked, gate, session } = fixture;
    const applied = [];
    const ops = [
      { op: 'delete_point', pointId: rich.id },
      { op: 'remove_edge', fromPointId: gate.id, toPointId: blocked.id },
      { op: 'update_point', pointId: spawned.id, title: 'Renamed' },
    ];
    window.fetch = (url, init) => {
      if (url.endsWith('/plan')) {
        return Promise.resolve(planned({ ops, staledPointIds: [session.id], inputLostPointIds: [spawned.id, blocked.id], deletedRunCount: 1, previewId: 'v_rm' }));
      }
      if (url.endsWith('/apply-patch')) {
        applied.push(JSON.parse(init.body).previewId);
        return Promise.resolve(Response.json({ staledPointIds: [session.id], deletedPointIds: [rich.id] }));
      }
      return fetch(url, init);
    };
    const card = id => $(`.tf-node-card[data-point-id="${id}"]`);
    try {
      setVal($('.tf-command-form textarea'), 'Drop the review');
      await click('.tf-command-form button', '生成改动预览');
      await audit('removal on the graph', () => card(rich.id)?.dataset.preview === 'removed');
      check(card(spawned.id).dataset.preview === 'changed' && card(spawned.id).dataset.previewEffect === 'input-lost',
        'the locked point is not marked as changed and losing an input');
      check(card(blocked.id).dataset.effectLabel === '少一个输入', 'a point losing an input is not labelled');
      check(card(session.id).dataset.previewEffect === 'stale' && card(session.id).dataset.effectLabel === '将过期',
        'a point that would go stale is not marked on the graph');
      check(all('.tf-canvas-viewport [stroke-dasharray="2 5"]').length >= 3, 'removed dependencies are not drawn as removed');
      check(cards() === fixture.count, 'a removed point left the graph before applying');
      check(find('.tf-plan-bar', '−2') && find('.tf-plan-bar', '~1') && find('.tf-plan-bar', '应用后有 1 个'), 'bar counts or stale note missing');
      await openReview();
      await click('.tf-plan-rows button', 'Exposure limits');
      await wait(() => find('.tf-plan-detail', '1 条运行记录'), 'deletion names the run records it takes');
      await click('.tf-plan-rows button', 'Verify revised limits');
      await audit('removal details', () => !!find('.tf-plan-detail', '已锁定，标题和要求不会被改'));
      check(find('.tf-plan-effects', '将过期') && find('.tf-plan-effects', '少一个输入'), 'effects list missing');
      await closeReview();
      await reachable(find('.tf-plan-bar button', '应用改动'));
      await click('.tf-plan-bar button', '应用改动');
      await wait(() => !$('.tf-plan-bar'), 'removal applied');
      check(JSON.stringify(applied) === '["v_rm"]', 'applied with the wrong preview: ' + applied);
      setVal($('.tf-command-form textarea'), '');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('plan splits a task', async () => {
    const { fetch } = window;
    const { research, delivery, tail, gate } = fixture;
    const applied = [];
    const ops = [
      { op: 'create_task', tempId: 'split', title: 'Hedge follow-up' },
      ...tail.map(p => ({ op: 'move_point', pointId: p.id, taskId: 'split' })),
      { op: 'update_task', taskId: research.id, title: 'Exposure review', description: 'Limits only' },
      { op: 'archive_task', taskId: delivery.id },
    ];
    window.fetch = (url, init) => {
      if (url.endsWith('/plan')) return Promise.resolve(planned({ ops, previewId: 'v_split' }));
      if (url.endsWith('/apply-patch')) {
        applied.push(JSON.parse(init.body).previewId);
        return Promise.resolve(Response.json({ staledPointIds: [], deletedPointIds: [] }));
      }
      return fetch(url, init);
    };
    const card = id => $(`.tf-node-card[data-point-id="${id}"]`);
    const lane = title => all('.tf-lane').find(el => el.querySelector('.tf-lane-title')?.textContent === title);
    const inside = (el, box) => {
      const a = el.getBoundingClientRect(), b = box.getBoundingClientRect();
      return a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;
    };
    try {
      setVal($('.tf-command-form textarea'), 'Move the last three points into their own task');
      await click('.tf-command-form button', '生成改动预览');
      await audit('split on the graph', () => lane('Hedge follow-up')?.dataset.preview === 'new');
      check(cards() === fixture.count, 'moving changed the number of cards');
      for (const p of tail) {
        check(card(p.id).dataset.preview === 'changed' && card(p.id).dataset.effectLabel?.includes('原在「Risk analysis」'),
          `"${p.title}" does not say where it came from`);
        check(inside(card(p.id), lane('Hedge follow-up')), `"${p.title}" is not drawn in the new task`);
      }
      check(lane('Exposure review')?.dataset.preview === 'changed' && find('.tf-lane-preview', '有改动'), 'the renamed task is not marked');
      check(lane('Release checks')?.dataset.preview === 'archived' && card(gate.id).dataset.effectLabel === '随任务归档',
        'the archived task or its points are not marked');
      check(find('.tf-plan-bar', '+1') && find('.tf-plan-bar', '~4') && find('.tf-plan-bar', '−1'), 'bar counts are wrong');
      await openReview();
      await click('.tf-plan-rows button', tail[0].title);
      await wait(() => find('.tf-plan-detail del', 'Risk analysis') && find('.tf-plan-detail ins', 'Hedge follow-up'),
        'the move shows the task before and after');
      check(find('.tf-plan-detail del', 'Risk analysis') && find('.tf-plan-detail ins', 'Exposure review')
        && find('.tf-plan-detail ins', 'Limits only'), 'the task edit does not show before and after');
      await audit('split details', () => !!find('.tf-plan-detail', `${gate.title}`) && !!find('.tf-plan-detail', '随任务一起收起'));
      await closeReview();
      await reachable(find('.tf-plan-bar button', '应用改动'));
      await click('.tf-plan-bar button', '应用改动');
      await wait(() => !$('.tf-plan-bar'), 'split applied');
      check(JSON.stringify(applied) === '["v_split"]', 'applied with the wrong preview: ' + applied);
      setVal($('.tf-command-form textarea'), '');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('plan deletes a task', async () => {
    const { fetch } = window;
    const { delivery, gate } = fixture;
    window.fetch = (url, init) => url.endsWith('/plan')
      ? Promise.resolve(planned({ ops: [{ op: 'delete_task', taskId: delivery.id }], previewId: 'v_task', deletedPointIds: [gate.id] }))
      : fetch(url, init);
    const lane = title => all('.tf-lane').find(el => el.querySelector('.tf-lane-title')?.textContent === title);
    try {
      setVal($('.tf-command-form textarea'), 'Delete the release checks task');
      await click('.tf-command-form button', '生成改动预览');
      await audit('deleted task on the graph', () => lane('Release checks')?.dataset.preview === 'deleted');
      const card = $(`.tf-node-card[data-point-id="${gate.id}"]`);
      check(cards() === fixture.count && card.dataset.preview === 'removed' && card.dataset.effectLabel === '随任务删除，不能恢复',
        'the points of the deleted task are not marked as deleted');
      check(find('.tf-lane-preview', '将删除，不能恢复') && find('.tf-plan-bar', '会删除 1 个任务，不能恢复。') && find('.tf-plan-bar', '−1'),
        'the task or the bar does not say the task is deleted for good');
      await openReview();
      await audit('deleted task details', () => !!find('.tf-plan-detail', gate.title) && !!find('.tf-plan-detail', '一起删除，不能恢复') &&
        !!find('.tf-plan-detail', '条运行记录') && !find('.tf-plan-detail', '随任务一起收起'));
      await closeReview();
      await click('.tf-plan-bar button', '取消');
      await wait(() => !$('.tf-plan-bar') && !lane('Release checks')?.dataset.preview, 'plan cancelled');
      setVal($('.tf-command-form textarea'), '');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('adjust plan items', async () => {
    const { fetch } = window;
    const { rich, blocked, failed, spawned } = fixture;
    const goalId = rich.goalId, taskId = rich.taskId;
    const ops = [
      { op: 'create_point', tempId: 'n1', taskId, title: 'Draft memo', prompt: 'Write the memo', dependsOn: [rich.id] },
      { op: 'create_point', taskId, title: 'Review memo', prompt: 'Read the memo', dependsOn: ['n1'] },
      { op: 'add_edge', fromPointId: 'n1', toPointId: blocked.id },
      { op: 'create_point', taskId, title: 'Side note', prompt: 'Note it' },
      { op: 'update_point', pointId: failed.id, prompt: 'Load the data again' },
      { op: 'update_point', pointId: spawned.id, title: 'Ignored' },
      { op: 'create_task', tempId: 't1', title: 'Follow-up' },
      { op: 'create_point', taskId: 't1', title: 'Plan follow-up', prompt: 'List next steps' },
    ];
    const sent = [];
    let plans = 0;
    // Only the planner is stubbed. Rechecks and the apply go to the real server.
    window.fetch = (url, init) => {
      if (url.endsWith('/plan')) { plans++; return Promise.resolve(planned({ ops, previewId: 'v_planner' })); }
      if (url.endsWith('/preview-patch') || url.endsWith('/apply-patch')) sent.push([url.split('/').pop(), JSON.parse(init.body)]);
      return fetch(url, init);
    };
    const row = name => all('.tf-plan-rows > li').find(li => li.querySelector('.tf-plan-name')?.textContent.includes(name));
    const settled = () => !find('.tf-plan-bar', '正在重新核对') && $('.tf-plan-bar .tf-btn-primary:enabled');
    async function toggle(name, label) {
      const button = [...row(name).querySelectorAll('.tf-plan-row button')].find(b => b.textContent.includes(label));
      await reachable(button);
      button.click();
      await frame();
      await wait(settled, `${name} ${label}`);
    }
    async function rewrite(name, field, value) {
      if (row(name).dataset.open !== 'true') row(name).querySelector('.tf-plan-row button').click();
      await wait(() => row(name).querySelector(`.tf-plan-edit[aria-label="${field}"]`), `${name} ${field} field`);
      const input = row(name).querySelector(`.tf-plan-edit[aria-label="${field}"]`);
      setVal(input, value);
      // Leaving the field saves it. Fired directly: a headless window may not have the focus to send it.
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await frame();
      await wait(settled, `${name} rewritten`);
    }
    try {
      setVal($('.tf-command-form textarea'), 'Write a memo');
      await click('.tf-command-form button', '生成改动预览');
      await wait(() => find('.tf-plan-bar', 'Tidy up'), 'plan');
      await openReview();
      // Without the new Point, the step after it and the edge from it go too, and the panel says why.
      await toggle('Draft memo', '去掉');
      await audit('item taken out', () => row('Review memo')?.dataset.removed === 'true');
      check(row('Review memo').textContent.includes('一起去掉') && row('Review memo').textContent.includes('Draft memo'), 'no reason for the dependent removal');
      check(row('memo') && all('.tf-plan-rows > li[data-removed="true"]').length === 3, 'wrong items removed with the new Point');
      check(!all('.tf-node-card').some(c => c.textContent.includes('memo')), 'a removed item is still drawn');
      await toggle('Review memo', '恢复');
      check(!$('.tf-plan-rows > li[data-removed="true"]'), 'restoring a step did not bring back what it needs');
      await rewrite('Draft memo', '意图与要求', 'Write a one-page memo');
      await rewrite('Load market history', '意图与要求', 'Load the data twice');
      await audit('items rewritten', () => row('Load market history')?.querySelector('del')?.textContent === failed.prompt);
      row('Verify revised limits').querySelector('.tf-plan-row button').click();
      await wait(() => find('.tf-plan-detail', '已锁定'), 'locked item details');
      check(!row('Verify revised limits').querySelector('.tf-plan-edit'), 'a locked Point can be rewritten');
      await toggle('Side note', '去掉');
      await toggle('Load market history', '去掉');
      check(plans === 1, 'adjusting the plan called the planner again');
      const checks = sent.filter(([route]) => route === 'preview-patch');
      check(checks.length === 6 && checks.at(-1)[1].ops.length === 6, 'each adjustment was not checked again: ' + checks.length);
      await closeReview();
      await click('.tf-plan-bar button', '应用改动');
      await wait(() => !$('.tf-plan-bar'), 'adjusted plan applied');
      const [, body] = sent.at(-1);
      check(body.previewId && body.previewId !== 'v_planner' && body.ops.length === 6, 'applied without the new preview ID or with removed items');
      const graph = await (await fetch(`/api/goals/${goalId}/graph`)).json();
      const memo = graph.points.find(p => p.title === 'Draft memo');
      check(memo?.prompt === 'Write a one-page memo' && memo.lockedByHuman === false, 'the edited brief was not written, or it was locked');
      check(!graph.points.some(p => p.title === 'Side note') && graph.points.find(p => p.id === failed.id).prompt === failed.prompt,
        'a removed item was applied');
      // Put the fixture back for the scenarios after this one.
      for (const p of graph.points.filter(p => ['Draft memo', 'Review memo'].includes(p.title))) {
        await fetch('/api/points/' + p.id, { method: 'DELETE' });
      }
      const task = graph.tasks.find(t => t.title === 'Follow-up');
      if (task) await fetch('/api/tasks/' + task.id, { method: 'DELETE' });
      await wait(() => cards() === fixture.count, 'fixture restored');
      setVal($('.tf-command-form textarea'), '');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('plan effort', async () => {
    const { fetch } = window;
    const { rich } = fixture;
    const goalId = rich.goalId, taskId = rich.taskId;
    const reason = 'Concurrent writes are easy to get wrong';
    const planner = $('.tf-command-form select');
    check(planner.selectedOptions[0].text === 'Codex', 'the planner choice should be the harness name: ' + planner.selectedOptions[0].text);
    await reachable(planner);
    const sent = [];
    window.fetch = (url, init) => {
      const body = init?.body && JSON.parse(init.body);
      if (url.endsWith('/plan')) {
        sent.push(body);
        return Promise.resolve(planned({ previewId: 'v_a', ops: body.previous?.ops ?? [
          { op: 'create_point', taskId, title: 'Rewrite locks', prompt: 'Rewrite', effort: 'low', effortReason: reason },
          { op: 'create_point', taskId, title: 'Fix examples', prompt: 'Fix' },
          { op: 'create_point', taskId, title: 'Check wording', prompt: 'Check', harness: 'cursor' },
          { op: 'update_point', pointId: rich.id, effort: 'low' },
        ] }));
      }
      return fetch(url, init);
    };
    const row = name => all('.tf-plan-rows > li').find(li => li.querySelector('.tf-plan-name')?.textContent.includes(name));
    const effort = name => `.tf-plan-run [aria-label="「${name}」的思考强度"]`;
    const settled = () => !find('.tf-plan-bar', '正在重新核对') && $('.tf-plan-bar .tf-btn-primary:enabled');
    try {
      setVal($('.tf-command-form textarea'), 'Rewrite the locks');
      await click('.tf-command-form button', '生成改动预览');
      await wait(() => find('.tf-plan-bar', 'Tidy up'), 'plan');
      await openReview();
      // Everything is readable and editable without opening a row.
      await audit('efforts in the plan', () => $(effort('Rewrite locks'))?.value === 'low' && $(effort('Fix examples'))?.value === 'medium');
      check(!$('.tf-plan-rows > li[data-open="true"]') && row('Rewrite locks').textContent.includes(reason), 'the reason is not beside the suggestion');
      check(row('Fix examples').querySelector('.tf-plan-run-name').textContent === 'Codex sample', 'the harness and model are not named');
      check($(effort('Check wording')).disabled && ['不可调', '未知'].includes($(effort('Check wording')).selectedOptions[0].text), 'Cursor offers an effort for Auto, or before it was read');
      row(rich.title).querySelector('.tf-plan-row button').click();
      await wait(() => row(rich.title).querySelector('del')?.textContent === 'medium' &&
        row(rich.title).querySelector('ins').textContent === 'low', 'old and new effort of an existing Point');
      await reachable($(effort('Rewrite locks')));
      choose(effort('Rewrite locks'), 'medium');
      await wait(() => $(effort('Rewrite locks')).value === 'medium' && settled(), 'effort changed');
      check(!row('Rewrite locks').textContent.includes(reason), 'the reason for another effort is still shown');
      for (const label of ['去掉', '恢复']) {
        [...row('Rewrite locks').querySelectorAll('.tf-plan-row button')].find(b => b.textContent.includes(label)).click();
        await frame();
        await wait(settled, label);
      }
      check($(effort('Rewrite locks')).value === 'medium', 'taking the item out and back lost the effort');
      await closeReview();
      // Where the details stay open, the new plan closes them. On a slow machine a person can open them again before
      // the page has finished closing them.
      const reopen = $('.tf-plan-review') && new MutationObserver(() => {
        if ($('.tf-plan-review')) return;
        reopen.disconnect();
        find('.tf-plan-bar button', '改动明细').click();
      });
      reopen?.observe(document.body, { childList: true, subtree: true });
      setVal($('.tf-command-form textarea'), 'Go on');
      await click('.tf-command-form button', '修改计划');
      await wait(() => sent.length === 2 && settled(), 'revised plan');
      if (reopen) {
        await wait(() => $('.tf-plan-review'), 'details opened again');
        check(document.activeElement.closest('.tf-plan-review'), 'opening the details while the new plan closed them left the keyboard focus behind them');
      }
      const [first, second] = sent[1].previous.ops;
      check(first.effort === 'medium' && !('effortReason' in first) && !('effort' in second), 'the follow-up lost the edit or invented one: ' + JSON.stringify([first, second]));
      // The planner is stubbed, so its preview ID is not one of the server. Changing an item gets a real one.
      await openReview();
      choose(effort('Fix examples'), 'low');
      await wait(() => $(effort('Fix examples')).value === 'low' && settled(), 'second edit');
      await closeReview();
      await click('.tf-plan-bar button', '应用改动');
      await wait(() => !$('.tf-plan-bar'), 'plan applied');
      const graph = await (await fetch(`/api/goals/${goalId}/graph`)).json();
      const saved = title => graph.points.find(p => p.title === title);
      check(saved('Rewrite locks').effort === 'medium' && saved('Fix examples').effort === 'low' && saved('Check wording').effort === null,
        'the applied efforts are not the ones on screen');
      check(!JSON.stringify(graph.points).includes(reason), 'the reason was stored');
      for (const title of ['Rewrite locks', 'Fix examples', 'Check wording']) await fetch('/api/points/' + saved(title).id, { method: 'DELETE' });
      await fetch('/api/points/' + rich.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ effort: rich.effort }) });
      await wait(() => cards() === fixture.count, 'fixture restored');
      setVal($('.tf-command-form textarea'), '');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('refused plan', async () => {
    const { fetch } = window;
    const { rich, spawned } = fixture;
    let applies = 0;
    window.fetch = (url, init) => {
      if (url.endsWith('/plan')) {
        return Promise.resolve(planned({
          ops: [{ op: 'update_point', pointId: rich.id, prompt: 'Shorter' }, { op: 'delete_point', pointId: spawned.id }],
          problem: 'Operation 2 (delete_point): "Verify revised limits" is locked by a person and cannot be deleted by a plan',
        }));
      }
      if (url.endsWith('/apply-patch')) applies++;
      return fetch(url, init);
    };
    try {
      setVal($('.tf-command-form textarea'), 'Drop the locked check');
      await click('.tf-command-form button', '生成改动预览');
      await audit('refused plan', () => !!find('.tf-plan-bar', '这份计划不能应用') && !!find('.tf-plan-bar button', '重新检查'));
      check(find('.tf-plan-bar', 'locked by a person'), 'the reason is not shown');
      await openReview();
      check(find('.tf-plan-refused', '已锁定'), 'the refused deletion is not marked in the details');
      await closeReview();
      await click('.tf-plan-bar button', '取消');
      await wait(() => !$('.tf-plan-bar'), 'refused plan dismissed');
      check(applies === 0, 'a refused plan was sent to apply');
      setVal($('.tf-command-form textarea'), '');
    } finally { window.fetch = fetch; }
  });

  scenarios.set('plan follow-up', async () => {
    const { fetch } = window;
    const input = () => $('.tf-command-form textarea');
    const first = [{ op: 'create_task', title: 'Keep me' }, { op: 'create_task', title: 'Drop me' }];
    const sent = [];
    window.fetch = (url, init) => {
      if (!url.endsWith('/plan')) return fetch(url, init);
      const body = JSON.parse(init.body);
      sent.push(body);
      if (body.instruction === 'Fail now') return Promise.resolve(Response.json({ error: 'Planner timed out' }, { status: 500 }));
      return Promise.resolve(Response.json(body.previous
        ? { summary: 'Only one', plannerHarness: 'codex', applied: false, staledPointIds: [], createdPointIds: [], ops: [first[0]], previewId: 'v_b' }
        : { summary: 'Two tasks', plannerHarness: 'codex', applied: false, staledPointIds: [], createdPointIds: [], ops: first, previewId: 'v_a' }));
    };
    try {
      setVal(input(), 'Make two');
      await click('.tf-command-form button', '生成改动预览');
      await wait(() => find('.tf-plan-bar', 'Two tasks'), 'first plan');
      await audit('ready to say more', () => input().value === '' && !!find('.tf-command-form button', '修改计划'));
      check(input().placeholder.startsWith('接着说'), 'the box does not invite a follow-up');
      setVal(input(), 'Drop the second');
      await click('.tf-command-form button', '修改计划');
      await wait(() => find('.tf-plan-bar', 'Only one'), 'revised plan');
      check(JSON.stringify(sent[1].previous) === JSON.stringify({ instructions: ['Make two'], summary: 'Two tasks', ops: first.map((op, i) => ({ ...op, tempId: `~${i + 1}` })) }),
        'the follow-up did not carry the previous plan: ' + JSON.stringify(sent[1]));
      setVal(input(), 'Fail now');
      await click('.tf-command-form button', '修改计划');
      await wait(() => find('.tf-toast', 'Planner timed out'), 'failed follow-up');
      find('.tf-toast', 'Planner timed out').querySelector('button')?.click();
      check(find('.tf-plan-bar', 'Only one') && input().value === 'Fail now', 'a failed follow-up changed the preview or lost the words');
      check(JSON.stringify(sent[2].previous.instructions) === '["Make two","Drop the second"]', 'earlier instructions were not kept in order');
      setVal(input(), '');
      // Cancelling goes back to the words the plan started from.
      await click('.tf-plan-bar button', '取消');
      await wait(() => !$('.tf-plan-bar') && input().value === 'Make two', 'dismissed follow-up');
      check(find('.tf-command-form button', '生成改动预览'), 'the composer still offers to revise a dismissed plan');
      setVal(input(), '');
    } finally { window.fetch = fetch; }
  });

  function checkMarkdown() {
    const md = '.tf-drawer .tf-md';
    check(visible($(md + ' .tf-md-table-wrap table')) && !find(md, '|---|---:|'), `${md}: missing table or raw delimiter`);
    const cell = $(md + ' tbody td:last-child');
    check(cell && getComputedStyle(cell).textAlign === 'right', `${md} tbody td:last-child: expected right alignment`);
    for (const [selector, count] of [['.katex', 4], ['.katex-display', 2], ['.katex-error', 0]]) {
      const actual = all(md + ' ' + selector).length;
      check(actual === count, `${md} ${selector}: expected ${count}, got ${actual}`);
    }
    check(all(md + ' .katex').every(visible), `${md}: hidden KaTeX output`);
    check($(md + ' pre code')?.textContent.trim() === '\\(not_math\\)', `${md} pre code: literal changed`);
    check($(md + ' del')?.textContent === 'old', `${md} del: missing strikethrough`);
    const link = $(md + ' button.tf-local-file-btn[data-file-path="./src/risk.rs"]');
    check(link?.querySelector('code')?.textContent === 'risk.rs' && link.title.includes('./src/risk.rs'),
      'relative file link must reveal in file manager');
  }

  async function switchTheme(theme) {
    await openSidebar();
    await click(action(theme === 'dark' ? '切换深色外观' : '切换浅色外观'));
    await audit(theme + ' theme', () => getComputedStyle(document.documentElement).colorScheme === theme);
    await closeSidebar();
  }
  scenarios.set('dark theme', async () => {
    await switchTheme('dark');
    await drawer(fixture.rich, 'dark Markdown');
    checkMarkdown();
    await closeDrawer();
    await switchTheme('light');
  });

  scenarios.set('responsive workspace', async () => {
    const bar = '.tf-commandbar-wrap';
    const sidebar = '.tf-sidebar-toggle';
    const at = () => $('.tf-node-card').getBoundingClientRect();
    // Opening the sidebar pushes a half hidden first column clear of it, so do not start from wherever the last scenario stopped.
    await click('.tf-canvas button', '重置');
    await wait(() => !$('.tf-canvas-viewport > div').getAnimations().length, 'canvas at rest');
    const initial = at();
    // The canvas resizes with the panels around it. The cards must not move on screen.
    const still = () => Math.abs(at().left - initial.left) <= 0.5 && Math.abs(at().top - initial.top) <= 0.5;
    const input = $('.tf-command-form textarea');
    setVal(input, 'Keep this unsubmitted draft');
    choose('.tf-command-form select', 'claude');
    await frame();
    async function split(name, button) {
      await audit(name, () => !!$('.tf-drawer'));
      const panel = $('.tf-view');
      const drawer = $('.tf-drawer').getBoundingClientRect();
      const overlap = Math.max(0, panel.getBoundingClientRect().right - drawer.left);
      check(!overlap, `${name}: drawer overlaps by ${overlap}px, visible width ${drawer.left - panel.getBoundingClientRect().left}`);
      check(panel.scrollWidth <= panel.clientWidth + 1, `${name}: panel overflow ${panel.scrollWidth - panel.clientWidth}px`);
      await reachable(button);
      if (name === 'list split') {
        const row = button.closest('tr');
        for (const cell of row.cells) {
          const box = cell.getBoundingClientRect();
          check(box.left >= panel.getBoundingClientRect().left && box.right <= drawer.left + 1,
            `list cell outside split: x=${box.left}..${box.right}, drawer starts ${drawer.left}`);
        }
      }
      return [panel.clientWidth, drawer.width, overlap].map(Math.round).join('/');
    }
    try {
      for (const theme of ['light', 'dark']) {
        if (theme === 'dark') await switchTheme(theme);
        for (const lang of ['zh-CN', 'en']) {
          choose('.tf-language', lang);
          await audit('workspace ' + theme + ' ' + lang, () => document.documentElement.lang === lang);
          // The planner is the composer under the view: always there, and typing in it grows it upwards.
          await reachable(input);
          const composer = $(bar).getBoundingClientRect();
          check(Math.abs(composer.bottom - innerHeight) <= 1 && composer.top >= $('.tf-canvas').getBoundingClientRect().bottom - 1 &&
            composer.height <= 140 && still(), `composer ${composer.top}..${composer.bottom}, height ${composer.height}`);
          setVal(input, 'One\nTwo\nThree\nFour');
          await frame();
          check($(bar).offsetHeight > composer.height && still(), 'a longer plan did not grow the composer, or moved the canvas');
          setVal(input, 'Keep this unsubmitted draft');
          await frame();
          for (const button of all('.tf-graph-actions button:not(:disabled)')) await reachable(button);
          const tabs = all('.tf-viewbar [role="tab"]');
          for (const tab of tabs) await reachable(tab);
          const title = $('.tf-goal-title span').offsetWidth;
          if (mobile) check(title >= 140, `phone title ${title}px`);
          const info = $('.tf-topbar [popovertarget]');
          if (info) {
            await reachable(info);
            info.click();
            await frame();
            const detail = $(':popover-open');
            check(detail?.innerText.includes('Portfolio risk review') && detail.innerText.includes('/workspace/risk') &&
              detail.innerText.includes((1234567).toLocaleString()) && detail.innerText.includes((555555).toLocaleString()) &&
              visible($('.tf-topbar button[aria-label="目标设置"], .tf-topbar button[aria-label="Goal settings"]')) &&
              detail.scrollWidth <= detail.clientWidth + 1, 'missing full goal, directory, background or token details');
            info.click();
          } else check(false, 'missing goal details');
          const results = [theme, lang, 'title=' + title, 'composer=' + Math.round(composer.height)];
          const close = () => click(lang === 'en' ? '[aria-label="Close point panel"]' : '[aria-label="关闭探索点面板"]');
          if (!overlayNav) {
            await reachable($(sidebar));
            await click(sidebar);
            check(!visible($(nav)) && still() && $(sidebar).getAttribute('aria-expanded') === 'false',
              'collapsed sidebar still visible or changed viewport');
            await reachable($(sidebar));
            await click(sidebar);
            check(visible($(nav)) && still(), 'sidebar did not restore with original viewport');
          }
          tabs[1].click();
          await audit('compact list', () => !!$('tbody tr'));
          const row = find('tbody tr', fixture.session.title);
          row.focus();
          check(document.activeElement === row, 'list row not focusable');
          row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await wait(() => !!$('.tf-drawer'), 'keyboard row open');
          if (!splitView) {
            check(!visible(row), 'list actions exposed beneath mobile drawer');
          } else {
            results.push('list=' + await split('list split', row.querySelector('button')));
            if (!overlayNav) {
              await click(sidebar);
              results.push('wide=' + await split('list split', row.querySelector('button')));
              await click(sidebar);
            }
          }
          await close();
          const run = row.querySelector('button');
          await reachable(run);
          check(run.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })),
            'the row intercepted keyboard activation of the run button');
          tabs[2].click();
          await audit('compact inbox', () => !!$('article'));
          const [open, rerun] = all(`article[aria-label="${fixture.stale.title}"] button`);
          await reachable(open);
          open.click();
          await wait(() => !!$('.tf-drawer'), 'inbox drawer open');
          if (!splitView) {
            check(!visible(rerun), 'inbox actions exposed beneath mobile drawer');
          } else {
            results.push('inbox=' + await split('inbox split', rerun));
            await reachable($('.tf-inbox-view form button[type="button"]'));
          }
          await close();
          await reachable(rerun);
          tabs[0].click();
          await wait(() => !!cards(), 'return to graph');
          check(visible(input) && input.value === 'Keep this unsubmitted draft' &&
            $('.tf-command-form select').value === 'claude' && still(), 'lost draft, harness or canvas position');
          layout.push(results.join(' '));
        }
        choose('.tf-language', 'zh-CN');
        await frame();
      }
    } finally {
      choose('.tf-language', 'zh-CN');
      setVal(input, '');
      choose('.tf-command-form select', 'codex');
      await frame();
      if (document.documentElement.dataset.theme === 'dark') await switchTheme('light');
    }
  });

  scenarios.set('Markdown and point actions', async () => {
    await drawer(fixture.rich);
    checkMarkdown();

    const toolbar = '.tf-point-actions';
    const initial = $(toolbar).getBoundingClientRect();
    function checkToolbar() {
      const rect = $(toolbar).getBoundingClientRect();
      check(rect.height <= 68 && rect.height === initial.height && rect.top === initial.top,
        `${toolbar} top/height=${rect.top}/${rect.height}, initial=${initial.top}/${initial.height}`);
      for (const button of all(toolbar + ' button, ' + toolbar + ' select')) {
        const pos = button.getBoundingClientRect();
        check(Math.abs(pos.top + pos.height / 2 - rect.top - rect.height / 2) <= 1,
          `${toolbar} ${describe(button)} top=${pos.top}, toolbarTop=${rect.top}`);
      }
    }
    checkToolbar();
    await click('[aria-label="删除探索点"]');
    const bar = '[aria-label="确认删除探索点"]';
    await audit('delete confirmation', () => visible($(bar)));
    checkToolbar();
    const panel = $(bar);
    const buttons = all(bar + ' button');
    const message = $(bar + ' .tf-clamp-1');
    check(panel.textContent.includes(`确定删除探索点「${fixture.rich.title}」？此操作不可恢复。`) &&
      buttons.map(el => el.textContent).join('/') === '取消/确认删除', `${bar}: incorrect confirmation content`);
    check(visible(message) && message.scrollHeight <= message.clientHeight + 1 &&
      getComputedStyle(message).whiteSpace === 'nowrap' && buttons.every(el =>
        visible(el) && Math.abs(el.getBoundingClientRect().top - buttons[0].getBoundingClientRect().top) <= 1) &&
      panel.scrollWidth <= panel.clientWidth + 1 && panel.offsetHeight <= 56,
      `${bar} height=${panel.offsetHeight}, scrollWidth=${panel.scrollWidth}, clientWidth=${panel.clientWidth}`);

    const targetGraph = await (await fetch('/api/goals/' + fixture.target.id + '/graph')).json();
    const backlog = targetGraph.tasks.find(t => t.title === 'Backlog');
    check(!!backlog, 'missing Backlog task on target goal');
    await fetch('/api/tasks/' + backlog.id, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    try {
      await click('[title="移动到其他目标或任务"]');
      const goals = '[aria-label="移入目标"]';
      const tasks = '[aria-label="移入任务"]';
      await audit('move', () => visible($(goals)) && visible($(tasks)));
      checkToolbar();
      check(!$(bar), `${bar} still present after opening Move`);
      choose(goals, fixture.target.id);
      await wait(() => !!$(`${tasks} option[value="${fixture.destination.id}"]`), 'remote tasks');
      check(!$(`${tasks} option[value="${backlog.id}"]`),
        'cross-goal move showed archived task: ' + all(tasks + ' option').map(o => o.textContent).join(', '));
      choose(tasks, fixture.destination.id);
      await audit('cross-goal destination', () => $(tasks).value === fixture.destination.id);
      checkToolbar();
      await click('.tf-point-panel button', '确认移动');
      await audit('moved', () => !$('.tf-drawer') && cards() === fixture.count - 1);
      check(!linkWarning(), 'moving the current point reported a broken link');
    } finally {
      await fetch('/api/tasks/' + backlog.id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: false }),
      });
    }
    await drawer(fixture.spawned, 'parent moved away');
    check(!!find('.tf-spawn-lineage', '由 Agent 运行自动派生') && !$('.tf-spawn-lineage button'),
      '.tf-spawn-lineage: missing fallback or broken link to parent in another Goal');
    await closeDrawer();
  });
  scenarios.set('goal background', async () => {
    const url = '/api/goals/' + fixture.session.goalId;
    const before = await (await fetch(url + '/graph')).json();
    const done = before.points.filter(p => p.status === 'done');
    const { fetch: original, confirm } = window;
    const writes = [], warnings = [];
    let accept = false;
    window.confirm = message => { warnings.push(message); return accept; };
    window.fetch = (path, init) => {
      if (path === url && init?.method === 'PATCH') writes.push(JSON.parse(init.body));
      return original(path, init);
    };
    try {
      const form = '.tf-goal-form';
      const entry = $('.tf-topbar button[aria-label="目标设置"]');
      check(visible(entry), 'missing goal settings next to the goal name');
      if (!entry) return;
      checkTarget(entry);
      entry.click();
      await audit('topbar background editor', () => visible($(form)));
      const input = $(form + ' textarea');
      check(input.value === before.goal.description && document.activeElement === input, 'did not focus original background');
      setVal(input, 'Changed notes');
      await click(form + ' button[type="submit"]');
      await wait(() => warnings.length === 1, 'impact confirmation');
      check(done.length > 0 && warnings[0].includes(done.length + ' 个已完成') && warnings[0].includes('2 个进行中的人工提问') &&
        warnings[0].includes('过期') && !writes.length && input.isConnected && input.value === 'Changed notes',
        'decline lost draft or wrote: ' + warnings[0]);
      accept = true;
      await click(form + ' button', '取消');
      accept = false;
      warnings.length = 1;
      await openSidebar();
      await click(action('编辑目标'));
      check($(form + ' textarea').value === before.goal.description && !writes.length, 'cancel wrote the background');
      await click(form + ' button', '取消');
      choose('.tf-language', 'en');
      await frame();
      await click(action('Edit goal'));
      const editor = form + ' textarea[aria-label="Goal background"]';
      setVal($(editor), 'Reviewed notes');
      accept = true;
      await click(form + ' button[type="submit"]', 'Save');
      await audit('background saved', () => !$(editor) &&
        done.every(p => !!find('.tf-node-card[data-status="stale"]', p.title)));
      check(warnings.length === 2 && warnings[1].includes(String(done.length)) && warnings[1].includes('Open questions: 2') &&
        /stale/i.test(warnings[1]) && writes.length === 1 && writes[0].description === 'Reviewed notes' && Object.keys(writes[0]).length === 1,
        'the dialog bypassed confirmation or wrote unrelated fields: ' + JSON.stringify({ warnings, writes }));
      await click(action('Edit goal'));
      await click(form + ' button[type="submit"]', 'Save');
      await wait(() => !$(editor), 'unchanged save');
      check(warnings.length === 2 && writes.length === 1, 'unchanged save should not prompt or write');
    } finally {
      Object.assign(window, { fetch: original, confirm });
      choose('.tf-language', 'zh-CN');
      await frame();
      await closeSidebar();
    }
  });
  scenarios.set('organize native sessions', async () => {
    await openSidebar();
    await audit('import launcher');
    await click(nav + ' button', '导入原生 Session');
    await closeSidebar();
    const rows = '.tf-import-row';
    const hidden = '.tf-import-filters input[type="checkbox"]';
    const imported = () => find(rows, 'Previously imported simulation');
    await audit('native groups', () => !!find('.tf-import-scroll', '已自动忽略 1 条仅含元数据的本地记录'));
    check($('.tf-import-footer [aria-label="AI 执行器"]')?.value === 'codex', 'AI organization ignored the default harness');
    check($(hidden)?.checked && !imported(), 'previously imported session should be hidden by default');
    check(all(rows).length === 0, 'directory groups should start collapsed by default');
    await click('.tf-import-filters button', '全部展开');
    await audit('expanded groups', () => all(rows).length === 5);
    check(!find(rows, '仅元数据'), 'metadata-only session should not render as a selectable row');
    for (const [name, count] of [['alpha', 2], ['beta', 1], ['gamma', 1], ['delta', 1]]) {
      const group = find('.tf-import-group', '/workspace/' + name);
      check(group?.querySelectorAll(rows).length === count, `expected ${count} rows in ${name}`);
    }
    await click(hidden);
    await audit('show previous imports', () => !!imported()?.querySelector('.tf-import-pill'));
    await click(hidden);
    await audit('hide previous imports', () => !imported());
    await click('.tf-import-filters button', '全部折叠');
    await audit('collapsed groups', () => all(rows).length === 0);
    for (const [name, count] of [['alpha', 2], ['beta', 3]]) {
      await click(`.tf-import-group input[aria-label="全选 ${name}"]`);
      await audit('select ' + name, () => !!find('.tf-import-footer', `已选 ${count} 条会话`));
    }
    await click('.tf-import-footer button', '按目录组织（0 Token）');
    const titles = () => all('.tf-import-card input[aria-label="目标标题"]');
    await audit('directory preview', () => titles().length === 2);
    const alpha = titles().find(input => input.value === 'alpha');
    check(titles().some(input => input.value === 'beta'), 'missing beta preview');
    check(alpha && !alpha.disabled && !alpha.readOnly, 'missing editable alpha preview');
    const renamed = 'Alpha history';
    // Use the native setter so React sees the change as input from the browser.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(alpha, renamed);
    alpha.dispatchEvent(new Event('input', { bubbles: true }));
    await audit('renamed preview', () => titles().some(input => input.value === renamed));
    const first = titles()[0].value;
    const expected = first === renamed
      ? ['Design the alpha pipeline', 'Refine alpha design', 'Verify the alpha pipeline'] : ['Review beta'];
    await click('.tf-import-footer button', '确认创建 2 个 Goal（共 4 个点）');
    await audit('imported canvas', () => !$(modal) && cards() === expected.length &&
      expected.every(title => find('.tf-node-card[data-status="done"]', title)));
    await openSidebar();
    await audit('imported goals', () => $(nav + ' button[aria-current="true"]')?.title === first);
    for (const title of [renamed, 'beta']) {
      check(visible($(`${nav} button[title="${title}"]`)), `missing imported Goal: ${title}`);
    }
    await closeSidebar();
  });
  scenarios.set('first step in a real new goal', async () => {
    await openSidebar();
    await click(action('新建目标'));
    const form = '.tf-goal-form';
    await click(form + ' [role="tab"]', '本地目录');
    setVal($(form + ' #goal-title'), 'Weekly update');
    const cwd = $(form + ' input[aria-label="工作目录"]');
    setVal(cwd, '   ');
    await frame();
    check(cwd.required && $(form + ' button[type="submit"]').disabled, 'blank working directory must block creation');
    setVal(cwd, '/workspace/weekly');
    setVal($(form + ' textarea'), 'Original notes');
    await click(form + ' button[type="submit"]');
    await audit('new goal with default task', () => !!find('.tf-lane', '主线任务') && !cards());
    await closeSidebar();
    check(!!find('.tf-lane button', '自己写第一步') && !!find('.tf-next-step', '拆成三步'), 'missing manual or AI path');
    const { goals } = await (await fetch('/api/goals')).json();
    const { id, cwd: savedCwd } = goals.find(g => g.title === 'Weekly update');
    check(savedCwd === '/workspace/weekly', 'new goal did not use the chosen directory');
    const graph = async () => (await fetch(`/api/goals/${id}/graph`)).json();
    const [task] = (await graph()).tasks;
    choose('.tf-language', 'en');
    await audit('English empty goal', () => document.documentElement.lang === 'en');
    check(!!find('.tf-lane', 'Main task') && !!$(action('Edit task Main task')) &&
      !!find('.tf-next-step', 'three steps'), 'default task or guidance not localized');
    await openSidebar();
    await click(action('Edit task Main task'));
    check($(nav + ' form input').value === 'Main task', 'editor missing localized task label');
    await click(nav + ' form button[type="submit"]', 'Save');
    await wait(() => !!$(action('Edit task Main task')), 'saved task');
    await closeSidebar();
    checkTarget($('.tf-topbar button[aria-label="Goal settings"]'));
    checkTarget(find('.tf-lane button', 'Write the first step'));
    await click('.tf-lane button', 'Write the first step');
    await audit('first step form', () => !!$('#cp-task'));
    check($('#cp-task').value === task.id && $('#cp-task').selectedOptions[0].text === 'Main task', 'incorrect task in form');
    setVal($('#cp-title'), 'First note');
    await click('.tf-create-dock button[type="submit"]', 'Create without running');
    await audit('first step saved', () => cards() === 1 && !!find('.tf-drawer', 'Main task'));
    await click('[aria-label="Close point panel"]');
    check(!find('.tf-next-step', 'three steps'), 'empty guidance remained after creation');
    choose('.tf-language', 'zh-CN');
    await frame();
    await openSidebar();
    await click(action('新建任务'));
    setVal($(nav + ' section[aria-label="任务列表"] form input'), '主线任务');
    await click(nav + ' section[aria-label="任务列表"] form button[type="submit"]');
    await closeSidebar();
    choose('.tf-language', 'en');
    await audit('user task with same name', () => all('.tf-lane').length === 2 && document.documentElement.lang === 'en');
    check(all('.tf-lane')[1].innerText.includes('主线任务'), 'user-created task was translated');
    const saved = await graph();
    check(saved.tasks[0].title === '主线任务' && saved.points[0].taskId === task.id && !saved.points[0].lastRunId,
      'translated title written back, wrong task or manual creation launched a run');
    choose('.tf-language', 'zh-CN');
  });
  scenarios.set('edit and append local sessions', async () => {
    await goal('Portfolio risk review');
    choose('.tf-language', 'en');
    const { fetch: original } = window;
    const graph = async () => (await original('/api/goals/' + fixture.session.goalId + '/graph')).json();
    const before = await graph();
    const organize = '/api/native-sessions/organize';
    const submit = '.tf-import-footer .tf-btn-primary';
    const remove = title => click(`.tf-import-assignment button[aria-label="Remove session: ${title}"]`);
    let plans = 0, body;
    window.fetch = async (url, init) => {
      if (url === organize) {
        // Use real digests and commit validation. Never send the AI request to a planner.
        const input = JSON.parse(init.body);
        const preview = await (await original(url, { ...init, body: JSON.stringify({ ...input, mode: 'deterministic' }) })).json();
        plans++;
        if (input.mode === 'deterministic') {
          const beta = preview.digests.find(s => s.sessionId === 'beta-review');
          delete beta.cwd;
          preview.plan.goals.find(g => g.title === 'beta').title = '未分组历史会话';
        } else {
          preview.plan = { mode: 'ai', warnings: ['已移除重复依赖：a → b'], goals: [
            { title: '未分组历史会话', cwd: '/workspace/alpha', tasks: [{
              title: '历史会话', sessionIds: ['alpha-design', 'alpha-test', 'fixture-simulation'],
              edges: [
                { from: 'alpha-test', to: 'alpha-design' },
                { from: 'alpha-design', to: 'fixture-simulation' },
                { from: 'fixture-simulation', to: 'alpha-design' },
              ],
              followUps: [
                { title: 'Orphan', prompt: 'Review test', dependsOn: ['alpha-test'] },
                { title: 'Keep', prompt: 'Review design', dependsOn: ['alpha-design'] },
              ],
            }] },
            { title: 'Beta', cwd: '/workspace/beta', tasks: [{ title: 'Review', sessionIds: ['beta-review'] }] },
          ] };
        }
        return Response.json(preview);
      }
      if (url === '/api/native-sessions/commit-goals' && !body) {
        body = JSON.parse(init.body);
        return Response.json({ error: 'Fixture conflict' }, { status: 409 });
      }
      return original(url, init);
    };
    try {
      await openSidebar();
      await click(nav + ' button', 'Import sessions');
      await closeSidebar();
      await click('.tf-import-filters input[type="checkbox"]');
      const select = name => click(`.tf-import-group input[aria-label="Select all in ${name}"]`);
      await select('alpha');
      await select('beta');
      await select('risk');
      await click('.tf-import-footer button', 'By folder');
      await audit('English folder preview', () => all('.tf-import-card').length === 3);
      const task = '.tf-import-card input[aria-label="Task title"]';
      check(all(task).every(input => input.value === 'Session history') && all('.tf-import-card input').some(
        input => input.value === 'Ungrouped sessions') &&
        !!find('.tf-import-card', '2 past sessions (Codex)'), 'untranslated directory defaults');
      await remove('Review beta');
      await audit('pruned group', () => all('.tf-import-card').length === 2);
      await click('.tf-import-preview button', 'Append to current goal');
      const split = '.tf-import-preview [role="radio"]';
      await audit('duplicate-only task skipped', () => all('.tf-import-card').length === 1 &&
        !find('.tf-import-assignment', 'Previously imported simulation') && $(submit).innerText.includes('New points: 3'));
      check(visible(find('.tf-import-turns', '2 turns')) && !!find(split + '[aria-checked="true"]', 'Split by turns'),
        'the default import must show both queries');
      await click(split, 'Single snapshot');
      await audit('snapshot count', () => $(submit).innerText.includes('New points: 2'));
      await click(split, 'Split by turns');
      await audit('chain count', () => $(submit).innerText.includes('New points: 3'));
      await click('.tf-import-back button', 'Back');
      await wait(() => find('.tf-import-footer', 'Sessions selected: 3'), 'selection after removal');
      await select('beta');
      await click('.tf-import-footer button', 'Group with AI');
      await audit('AI preview', () => !!find('.tf-import-notice', 'Removed duplicate dependency: a → b'));
      check($(task).value === '历史会话' && $('.tf-import-card input').value === '未分组历史会话', 'AI text translated');
      setVal($(task), 'Edited history');
      await remove('Verify the alpha pipeline');
      await audit('AI draft after removal', () => !!find('.tf-import-back', 'Sessions: 3'));
      check($(task).value === 'Edited history' && plans === 2 && !find('.tf-import-follow', 'Orphan'),
        'lost edit, replanned, or orphaned follow-up');
      await click('.tf-import-preview button', 'Append to current goal');
      await click(submit, 'Append');
      await wait(() => find('.tf-import-error', 'Fixture conflict'), 'commit failure');
      check($(task).value === 'Edited history' && body.sessions.length === 3 && body.granularity === 'turns' &&
        !body.sessions.some(s => s.sessionId === 'alpha-test') &&
        body.goals.every(g => g.targetGoalId === before.goal.id) && !JSON.stringify(body.goals).includes('alpha-test'),
        'draft lost on error, invalid target or removed session submitted');
      await click(submit, 'Append');
      await audit('batch appended', () => !$(modal) && !!find('.tf-toast', 'Duplicates skipped: 1'));
      const after = await graph();
      const added = after.points.filter(p => !before.points.some(old => old.id === p.id));
      const follow = added.find(p => p.title === 'Keep');
      const design = added.find(p => p.nativeAnchorId === 'design-start');
      const tail = added.find(p => p.nativeAnchorId === 'design-end');
      const existingSim = before.points.find(p => p.nativeSessionId === 'fixture-simulation');
      check(plans === 2 && added.length === 4 && added.some(p => p.nativeSessionId === 'beta-review') &&
        after.edges.some(e => e.fromPointId === design?.id && e.toPointId === tail?.id) &&
        follow?.status === 'pending' && after.edges.some(e => e.fromPointId === tail?.id && e.toPointId === follow.id) &&
        after.edges.some(e => e.fromPointId === existingSim?.id && e.toPointId === design?.id) &&
        !after.edges.some(e => e.fromPointId === design?.id && e.toPointId === existingSim?.id) &&
        after.tasks.some(t => t.id === design?.taskId && t.title === 'Edited history') &&
        after.goal.description === before.goal.description && after.goal.cwd === before.goal.cwd,
        'unexpected recovered session, duplicate edge, follow-up, task or goal metadata');
      await click('.tf-node-card', 'Refine alpha design');
      await audit('rerun preview collapsed on done point', () => {
        const heads = all('.tf-context-head').map(el => el.textContent ?? '');
        const toggle = $('.tf-context-toggle');
        return heads.length >= 2 && heads[0].includes('Last run input') &&
          heads[1].includes('If rerun') && heads[1].includes('Fork') &&
          toggle?.getAttribute('aria-expanded') === 'false' && !$('.tf-context-anchor');
      });
      await click('.tf-context-toggle', 'If rerun');
      await audit('anchor fork preview expanded', () =>
        $('.tf-context-toggle')?.getAttribute('aria-expanded') === 'true' &&
        !!find('.tf-context-anchor', 'design-start') &&
        !!find('.tf-context-anchor', 'already wrote to that session') &&
        !!find('.tf-context-anchor', '[BRANCH NOTICE]'));
      choose('.tf-language', 'zh-CN');
      await audit('分叉继承与历史锚点提示', () => {
        const heads = all('.tf-context-head').map(el => el.textContent ?? '');
        return heads.length >= 2 && heads[0].includes('上次运行实际输入') &&
          heads[1].includes('若再次运行') && heads[1].includes('分叉继承') &&
          !!find('.tf-context-anchor', '从上游历史锚点切出');
      });
      await closeDrawer();
    } finally {
      window.fetch = original;
      choose('.tf-language', 'zh-CN');
    }
  });
  scenarios.set('continuous single import', async () => {
    await goal('Weekly update');
    await switchTheme('dark');
    await openSidebar();
    await click(nav + ' button', '导入原生 Session');
    await closeSidebar();
    await click('.tf-import-header button[role="tab"]', '导入到当前目标');
    await click('.tf-import-filters input[type="checkbox"]');
    const search = '.tf-import-search input';
    setVal($(search), 'alpha');
    await audit('dark query chain', () => visible(find('.tf-import-turns', '2 轮')) &&
      !!find('.tf-import [role="radio"][aria-checked="true"]', '按轮次拆点'));
    await click('.tf-import [role="radio"]', '单节点快照');
    for (const remaining of [1, 0]) {
      await click('.tf-import-row button:enabled', '导入');
      await audit('continue single import ' + remaining, () => all('.tf-import-row').length === 2 &&
        all('.tf-import-row button:enabled').length === remaining && $(search)?.value === 'alpha');
    }
    await click('.tf-import-footer button', '完成');
    await audit('single imports done', () => !$(modal) && cards() === 3);
    await switchTheme('light');
  });
  scenarios.set('streamed reply after answer', async () => {
    await goal('Streaming');
    await drawer({ title: 'Budget check' });
    await click('.tf-drawer [role="tab"]', '轨迹');
    await click('.tf-timeline-tools button', '只看回复');
    await answerFromSession('Approve');
    await audit('long live reply', () => !!find('.tf-live-text', 'Stress case'));
    const panel = $('.tf-session');
    const answer = find('.tf-reply-card[data-role="user"]', 'Approve');
    const top = answer.getBoundingClientRect().top;
    check(top >= $('.tf-timeline-tools').getBoundingClientRect().bottom - 1 &&
      panel.scrollHeight - panel.scrollTop - panel.clientHeight > 100, 'expected answer above a long stream');
    const observer = new MutationObserver(() => {
      check(panel.textContent.includes('Stress case') && !$('.tf-reply-empty'), 'lost reply during save');
    });
    observer.observe(panel, { childList: true, subtree: true });
    try {
      await audit('saved reply', () => !!find('.tf-reply-card[data-role="assistant"]', 'Stress case') && !$('.tf-live-text'));
      const shift = answer.getBoundingClientRect().top - top;
      check(Math.abs(shift) <= 1, 'answer shifted by ' + shift + 'px on save');
      await wait(() => !$('.tf-drawer .tf-dot-running-live'), 'worker exit');
      check(!!find('.tf-reply-card[data-role="assistant"]', 'Base case'), 'missing first chunk after worker exit');
    } finally { observer.disconnect(); }
    await closeDrawer();
  });
  scenarios.set('commit final reply', async () => {
    await fetch(`/api/points/${fixture.commitFinalPointId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    });
    await goal('Commit reply check');
    await drawer({ title: 'Deploy with structured commit' });
    await audit('commit final reply loaded', () =>
      !!find('.tf-commit-reply', 'COMMIT_REPLY_TAIL_COMPLETE_5200')
      && !!find('.tf-drawer .tf-file-card', 'risk.rs'));
    const replyBlock = $('.tf-commit-reply');
    const text = replyBlock?.textContent ?? '';
    check(
      text.includes('最后一次回复')
      && text.includes('#2')
      && text.includes('Full post-commit deployment report opening paragraph.')
      && text.includes('COMMIT_REPLY_TAIL_COMPLETE_5200')
      && !text.includes('PRE_COMMIT_INTERMEDIATE_CHATTER'),
      'post-commit final reply must render completely without pre-commit chatter: ' + text.slice(0, 200),
    );
    try {
      choose('.tf-language', 'en');
      await audit('commit final reply en', () => document.documentElement.lang === 'en' && !!find('.tf-commit-reply-head', 'Final reply'));
    } finally {
      choose('.tf-language', 'zh-CN');
      await wait(() => document.documentElement.lang === 'zh-CN', 'restore zh-CN');
    }
    await click('.tf-drawer button', '编辑结论');
    const editor = $('.tf-drawer section form textarea');
    setVal(editor, 'Human edited conclusion');
    await click('.tf-drawer button', '保存结论');
    await audit('human edit replaces commit final reply', () =>
      !!find('.tf-drawer .tf-md', 'Human edited conclusion') && !$('.tf-commit-reply'));
    await closeDrawer();
  });
  scenarios.set('early commit stays running', async () => {
    await goal('Early commit live');
    const res = await fetch(`/api/points/${fixture.earlyCommitPointId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'fresh' }),
    });
    check(res.ok, 'failed to start early commit live run: ' + res.status);
    // Wait until agent/commit has persisted the conclusion while the worker is still streaming.
    let committedLive = false;
    for (let i = 0; i < 120 && !committedLive; i++) {
      const r = await fetch(`/api/goals/${fixture.earlyCommitGoalId}/graph`);
      if (r.ok) {
        const graph = await r.json();
        const point = graph.points.find(p => p.id === fixture.earlyCommitPointId);
        if (point?.status === 'done' && point.conclusion?.source === 'agent_commit'
            && point.activeRunId && graph.liveRunIds.includes(point.activeRunId)) {
          committedLive = true;
          break;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    check(committedLive, 'early commit did not persist while still live');
    await audit('early-committed node stays running on canvas', () => {
      const card = $(`.tf-node-card[data-point-id="${fixture.earlyCommitPointId}"]`);
      if (!card) return false;
      const text = card.textContent ?? '';
      return card.dataset.status === 'running'
        && card.dataset.live === 'true'
        && text.includes('运行中')
        && !text.includes('已完成')
        && Boolean(card.querySelector('.tf-run-progress'));
    });
    await drawer({ title: 'Early commit live check' });
    await audit('early-committed drawer stays running with stop and streaming notice', () => {
      const panel = $('.tf-drawer');
      if (!panel) return false;
      const text = panel.textContent ?? '';
      return text.includes('运行中')
        && !text.includes('已完成')
        && text.includes('Early summary committed mid-turn')
        && text.includes('回复仍在生成中，完成后将显示完整内容。')
        && Boolean(panel.querySelector('.tf-dot-running-live'))
        && Boolean(find('.tf-drawer .tf-point-actions button', '停止'));
    });
    await audit('post-commit run finishes and loads full final reply', () => {
      const panel = $('.tf-drawer');
      const reply = $('.tf-commit-reply');
      if (!panel || !reply) return false;
      const text = panel.textContent ?? '';
      return text.includes('已完成')
        && !panel.querySelector('.tf-dot-running-live')
        && (reply.textContent ?? '').includes('POST_COMMIT_FINAL_TAIL_OK');
    });
    await closeDrawer();
    await audit('canvas card transitions to done after exit', () => {
      const card = $(`.tf-node-card[data-point-id="${fixture.earlyCommitPointId}"]`);
      if (!card) return false;
      const text = card.textContent ?? '';
      return card.dataset.status === 'done'
        && card.dataset.live === 'false'
        && text.includes('已完成');
    });
  });
  scenarios.set('move task to another goal', async () => {
    const api = async (path, method = 'GET', body) => {
      const res = await fetch('/api/' + path, {
        method,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
      return res.json();
    };
    const { goal: src } = await api('goals', 'POST', { title: 'Task Move Source' });
    const { goal: dst } = await api('goals', 'POST', { title: 'Task Move Target' });
    try {
      const srcGraph = await api(`goals/${src.id}/graph`);
      const keepTask = srcGraph.tasks[0];
      const { task: portable } = await api(`goals/${src.id}/tasks`, 'POST', { title: 'Portable Lane' });
      const { point: extIn } = await api(`goals/${src.id}/points`, 'POST', {
        taskId: keepTask.id, title: 'External Input', prompt: 'Before lane',
      });
      const { point: p1 } = await api(`goals/${src.id}/points`, 'POST', {
        taskId: portable.id, title: 'Lane Step 1', prompt: 'Step 1', dependsOn: [extIn.id],
      });
      const { point: p2 } = await api(`goals/${src.id}/points`, 'POST', {
        taskId: portable.id, title: 'Lane Step 2', prompt: 'Step 2', dependsOn: [p1.id],
      });

      await goal(src.title);
      await wait(() => !!find('.tf-lane', 'Portable Lane'), 'portable lane visible');
      const moveBtn = 'button[aria-label="移动任务「Portable Lane」"]';
      check(!$(`.tf-lane ${moveBtn}`), 'move task button should not appear on canvas lane header');
      await openSidebar();
      check(!$(`.tf-nav-actions ${moveBtn}`), 'move task button should not clutter sidebar row actions');
      await click('button[aria-label="编辑任务 Portable Lane"]');
      await audit('sidebar edit form shows move button', () => visible($(moveBtn)));
      await click(moveBtn);
      const dialog = 'dialog[aria-label="移动任务"]';
      await audit('move task modal incoming-only boundary warning', () => visible($(dialog)) &&
        $(dialog).textContent.includes('包含 2 个探索点，将保留 1 条任务内依赖连线') &&
        $(dialog).textContent.includes('跨目标移动将断开本目标内的 1 条跨任务依赖连线。') &&
        !$(dialog).textContent.includes('需要重跑'));
      await click(`${dialog} button[aria-label="关闭窗口"]`);
      await wait(() => !$(dialog), 'move task modal closed');

      await api(`goals/${src.id}/points`, 'POST', {
        taskId: keepTask.id, title: 'External Consumer', prompt: 'After lane', dependsOn: [p2.id],
      });
      await wait(() => cards() === 4, 'external consumer visible');
      await openSidebar();
      await click('button[aria-label="编辑任务 Portable Lane"]');
      await click(moveBtn);
      await audit('move task modal with outgoing boundary warning', () => visible($(dialog)) &&
        $(dialog).textContent.includes('包含 2 个探索点，将保留 1 条任务内依赖连线') &&
        $(dialog).textContent.includes('跨目标移动将断开本目标内的 2 条跨任务依赖连线，并使下游节点需要重跑。'));
      choose(`${dialog} [aria-label="移入目标"]`, dst.id);
      await click(`${dialog} button[type="submit"]`, '确认移动');
      await audit('task moved out of source', () => !$(dialog) && !find('.tf-lane', 'Portable Lane') && cards() === 2);

      await goal(dst.title);
      await audit('task arrived in target', () => !!find('.tf-lane', 'Portable Lane') && cards() === 2);
      const dstGraph = await api(`goals/${dst.id}/graph`);
      check(
        dstGraph.tasks.some(t => t.id === portable.id) &&
        dstGraph.edges.some(e => e.fromPointId === p1.id && e.toPointId === p2.id),
        'moved task did not preserve internal edge in target goal',
      );
    } finally {
      await api(`goals/${src.id}`, 'DELETE').catch(() => {});
      await api(`goals/${dst.id}`, 'DELETE').catch(() => {});
    }
  });
  async function run(names) {
    await audit('initial graph', () => cards() === fixture.count && !!find(...fitAll));
    check(innerWidth === width && innerHeight === height, `unexpected viewport ${innerWidth}x${innerHeight}`);
    for (const name of names) await scenario(name, scenarios.get(name));
    return { problems, states, layout };
  }
  // Change the browser preference before any per-Goal override. The driver reloads the real page
  // and sends native Tab/Enter events between steps, so neither storage nor keyboard handling is mocked.
  async function checkFolding(step) {
    const { rich, stale, blocked, gate, failed, research } = fixture;
    const card = point => $(`.tf-node-card[data-point-id="${point.id}"]`);
    const branch = (point, selector) => card(point)?.parentElement.querySelector(selector);
    const pill = point => branch(point, '.tf-fold-pill');
    const lane = title => find('.tf-lane', title);
    const researchLane = () => lane(research.title);
    const tools = '.tf-canvas-tools button';
    const samePosition = (before, el) => {
      const after = el.getBoundingClientRect();
      check(Math.hypot(before.x - after.x, before.y - after.y) < 1 && Math.abs(before.width - after.width) < 1,
        `lost anchor: ${describe(el)} moved from ${before.x},${before.y} to ${after.x},${after.y}`);
    };
    const changeDefault = async (from, to, theme) => {
      await openSidebar();
      await click(action('打开设置'));
      await click(modal + ' [role="tab"]', '界面');
      const options = modal + ' [aria-label="图谱默认折叠"] button';
      check(find(options, from)?.ariaPressed === 'true', 'expected default: ' + from);
      await click(options, to);
      check(find(options, to)?.ariaPressed === 'true', 'did not select ' + to);
      await click(modal + ' [aria-label="主题"] button', theme);
      await click(modal + ' [aria-label="关闭窗口"]');
      await closeSidebar();
    };
    const checkTrees = () => {
      check(cards() === fixture.count - 9 && all('.tf-fold-deck').length === 2 &&
        pill(rich)?.textContent === '+3' && pill(gate)?.textContent === '+6' &&
        branch(rich, '.tf-fold-deck')?.childElementCount === 2 && !card(stale), 'wrong folded roots, sheets or counts');
      check(!branch(failed, '.tf-fold-deck, .tf-fold-collapse-btn, .tf-fold-pill'), 'leaf has fold controls');
    };
    if (step === 'initial') {
      await audit('folding: default graph', () => cards() === fixture.count);
      check(!$('.tf-fold-deck, .tf-fold-pill, .tf-lane[data-collapsed="true"]'), 'not expanded by default');
      await changeDefault('全部展开', '折叠每棵树', '深色');
    } else if (step === 'reloaded') {
      await audit('folding: saved preference', () => !!card(rich));
      checkTrees();
      check(document.documentElement.dataset.theme === 'dark' && visible(pill(rich)), 'dark folded graph missing');
      await changeDefault('折叠每棵树', '全部展开', '浅色');
      await audit('folding: expanded again', () => cards() === fixture.count && !$('.tf-fold-pill'));
      await click(...fitAll);
      await click(tools, '折叠树');
      await settled();
      checkTrees();
      const button = pill(rich);
      const { x, y, width, height } = button.getBoundingClientRect();
      check(button.ariaExpanded === 'false' && button.ariaLabel?.includes('展开后续 3 个探索点') &&
        button.contains(document.elementFromPoint(x + width / 2, y + height / 2)), 'expand pill covered or not labelled');
      const before = card(rich).getBoundingClientRect();
      button.click();
      await audit('folding: expand one tree', () => !!card(stale));
      samePosition(before, card(rich));
      check(!$('.tf-drawer') && !!pill(gate) && !pill(rich), 'pill opened details or expanded another branch');
      card(rich).dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await frame();
      check(branch(rich, '.tf-fold-collapse-btn')?.dataset.visible === 'true', 'hover did not expose collapse');
      branch(rich, '.tf-node-continue-btn').focus();
    } else if (step === 'tab') {
      const button = branch(rich, '.tf-fold-collapse-btn');
      await audit('folding: keyboard collapse', () => visible(button));
      check(document.activeElement === button && button.ariaExpanded === 'true' &&
        button.ariaLabel?.includes('折叠后续 3 个探索点'), 'expected labelled collapse button, focused: ' + describe(document.activeElement));
    } else if (step === 'collapsed') {
      await audit('folding: one branch', () => !!pill(rich));
      checkTrees();
      check(document.activeElement === pill(rich) && !$('.tf-drawer'), 'keyboard toggle lost focus or opened details');
      await click('.tf-node-card', rich.title);
      await wait(() => drawerShows(rich) && pill(rich), 'stack body opens its own details');
      await closeDrawer();
      await settled();
      const jump = branch(gate, '.tf-return-badge');
      check(jump?.title.includes(blocked.title), 'proxy badge attributed a dependency to the root');
      jump.click();
      await wait(() => !!$('.tf-drawer'), 'cross-task jump');
      check(drawerShows(blocked) && card(blocked), 'proxy badge did not reveal the real dependency');
      await closeDrawer();
      await click(tools, '折叠树');
      await settled();
      const toggle = title => lane(title).querySelector('.tf-lane-fold-btn');
      const header = toggle(research.title);
      const before = header.getBoundingClientRect();
      header.click();
      await audit('folding: lane summary', () => header.ariaExpanded === 'false');
      samePosition(before, header);
      check(researchLane().offsetHeight === 44 && !card(rich) && header.ariaLabel.includes(research.title) &&
        find('.tf-lane[data-collapsed="true"] .tf-lane-count', '1/6') &&
        researchLane().querySelector('[data-tone="stale"]')?.textContent === '2' &&
        researchLane().querySelector('[data-tone="failed"]')?.textContent === '2', 'wrong lane height, progress or signals');
      toggle(fixture.delivery.title).click();
      await wait(() => !cards(), 'all lanes folded');
      const closed = header.getBoundingClientRect();
      header.click();
      await audit('folding: reopen first lane', () => header.ariaExpanded === 'true' && !!pill(rich));
      await settled();
      samePosition(closed, header);
      header.click();
      await wait(() => !cards(), 'both lanes closed for preview');
      const { fetch } = window;
      window.fetch = (url, init) => url.endsWith('/plan') ? Promise.resolve(planned({ previewId: 'v_fold', ops: [
        { op: 'add_edge', fromPointId: stale.id, toPointId: blocked.id },
        { op: 'archive_task', taskId: fixture.delivery.id },
      ] })) : fetch(url, init);
      try {
        setVal($('.tf-command-form textarea'), 'Review a dependency');
        await click('.tf-command-form button', '生成改动预览');
        await audit('folding: plan over closed lanes', () => !!$('.tf-plan-bar'));
        check(card(stale) && card(blocked) && $('.tf-canvas-viewport [stroke-dasharray="6 4"]') &&
          cards() === fixture.count, 'folds hid a proposed edge or an archived task’s points');
        await click('.tf-plan-bar button', '取消');
        await wait(() => !$('.tf-plan-bar') && !cards(), 'preview restored both folds');
      } finally { window.fetch = fetch; }
      await openSidebar();
      await click(action(research.title + ' 的探索点'));
      await click('.tf-nav-points button', stale.title);
      await closeSidebar();
      await audit('folding: sidebar reveal', () => drawerShows(stale) && card(stale)?.dataset.selected === 'true');
      await closeDrawer();
      await settled();
      check(card(stale) && !card(gate) && header.ariaExpanded === 'true', 'sidebar did not persist just the selected path');
      await click(tools, '折叠树');
      history.replaceState(null, '', '#g=' + rich.goalId + '&p=' + blocked.id);
    } else if (step === 'linked') {
      await audit('folding: deep link', () => drawerShows(blocked) && card(blocked)?.dataset.selected === 'true');
      check(!card(gate), 'deep link opened an unrelated lane');
      await closeDrawer();
      await click(tools, '折叠树');
      await click(tools, '展开全部');
      await wait(() => cards() === fixture.count, 'restore expanded graph');
    }
    return problems;
  }

  // The driver reloads the document between steps, destroying this execution context.
  async function checkNavigation(step) {
    const { rich, session, target, spawned, archive } = fixture;
    const row = point => 'tr[data-point-id="' + point.id + '"]';
    const scope = label => find('.tf-scope [aria-pressed="true"]', label);
    const main = '#g=' + rich.goalId;
    const list = main + '&v=list';
    const trace = list + '&p=' + session.id + '&t=session';
    const inbox = () => find('.tf-goal-title', target.title) && find('.tf-view', '暂无待人工处理项');
    const globalRow = () => find('.tf-global-row', session.title);
    const expectLength = expected => {
      if (history.length !== expected) throw new Error(step + ': expected history length ' + expected + ', got ' + history.length);
    };
    if (step === 'select') {
      await wait(() => cards() === fixture.count, 'initial graph');
      await goal(target.title);
      await wait(() => find('.tf-workspace-body', 'Backlog'), 'second goal');
      history.back();
      await wait(() => cards() === fixture.count, 'back to first goal');
      history.forward();
      await wait(() => find('.tf-workspace-body', 'Backlog'), 'forward to second goal');
      await view('待处理');
      await wait(inbox, 'second goal inbox');
      history.back();
      await wait(() => find('.tf-workspace-body', 'Backlog'), 'back to graph');
      history.forward();
      await wait(inbox, 'forward to inbox');
    } else if (step === 'inbox') {
      await wait(inbox, 'restored goal and inbox');
      await openSidebar();
      await click(nav + ' button', '总览');
      await wait(globalRow, 'global inbox');
    } else if (step === 'global') {
      await wait(() => globalRow() && location.hash === '#g=' + target.id + '&v=global', 'restored global inbox');
      await click('.tf-global-row', session.title);
      await wait(() => drawerShows(session) && location.hash === main + '&p=' + session.id, 'cross-goal jump');
      history.back();
      await wait(() => globalRow() && !$('.tf-drawer'), 'back to global inbox');
      await goal('Portfolio risk review');
      await wait(() => cards() === fixture.count, 'first goal graph');
      await view('列表');
      const before = history.length;
      await click(row(spawned));
      await wait(() => drawerShows(spawned), 'first point');
      expectLength(before + 1);
      await click('.tf-spawn-lineage button', rich.title);
      await wait(() => drawerShows(rich), 'linked point');
      await click('.tf-drawer button', '返回 ' + spawned.title);
      await wait(() => drawerShows(spawned), 'jump back inside drawer');
      await click(row(session));
      await wait(() => drawerShows(session), 'switch point');
      await click('.tf-drawer-tabs button', '轨迹');
      await click('.tf-scope button', '只看回复');
      await click(row(session));
      await wait(() => scope('只看回复') && location.hash === trace + '&s=replies', 'reselect keeps session tab');
      expectLength(before + 1);
    } else if (step === 'replies') {
      await wait(() => $(row(session)) && drawerShows(session) && scope('只看回复'), 'restored list, point and replies');
      const before = history.length;
      await click('.tf-scope button', '全部轨迹');
      await wait(() => scope('全部轨迹') && location.hash === trace + '&s=slice', 'full trace');
      expectLength(before);
    } else if (step === 'trace') {
      await wait(() => drawerShows(session) && scope('全部轨迹') && $('.tf-event-row'), 'restored full trace');
      history.back();
      await wait(() => $(row(session)) && !$('.tf-drawer') && location.hash === list, 'back closes drawer');
      history.forward();
      await wait(() => drawerShows(session) && scope('全部轨迹'), 'forward restores drawer');
      const before = history.length;
      await click('.tf-drawer-tabs button', '详情');
      await wait(() => location.hash === list + '&p=' + session.id + '&s=slice', 'omit the tab on overview but keep the timeline filter');
      await closeDrawer();
      await wait(() => location.hash === list, 'close drawer');
      expectLength(before + 1);
      location.hash = 'g=g_missing';
      await wait(() => cards() === fixture.count && location.hash === main && linkWarning(), 'missing goal fallback');
      expectLength(before + 2); // Only the explicit hash change adds an entry.
    } else if (step === 'overview') {
      await wait(() => globalRow() && !linkWarning(), 'direct global link without a goal');
    } else if (step === 'missing') {
      await wait(() => $(row(rich)) && !$('.tf-drawer') && location.hash === list && linkWarning(), 'missing point fallback');
    } else if (step === 'archive') {
      await wait(() => find('.tf-goal-title', archive.title) && find('.tf-workspace-body', 'Results'), 'archived goal link');
      if (linkWarning() || location.hash !== '#g=' + archive.id) throw new Error('Archived link was rejected');
    } else if (step === 'invalid') {
      await wait(() => cards() === fixture.count && drawerShows(session) && location.hash === main + '&p=' + session.id,
        'invalid view and tab defaults');
    } else if (step === 'scope') {
      await wait(() => scope('关键步骤') && location.hash === main + '&p=' + session.id + '&t=session', 'invalid scope default');
      const before = history.length;
      let writes = 0;
      history.pushState = history.replaceState = () => {
        writes++;
        throw new DOMException('History unavailable', 'SecurityError');
      };
      await click('.tf-scope button', '只看回复');
      await wait(() => scope('只看回复'), 'scope after blocked replace');
      await closeDrawer();
      await view('列表');
      await wait(() => $(row(session)) && !$('.tf-drawer'), 'navigation after blocked push');
      expectLength(before);
      if (writes !== 3) throw new Error('Unexpected history retries: ' + writes);
    }
  }
  return { names: [...scenarios.keys()], run, checkNavigation, checkFolding,
    controls: { wait, frame, openSidebar, click, choose, visible, setVal } };
}

/** Drive one page across the layout breakpoints: what a fixed-size audit cannot see. Expects the fixture goal at 1440x900. */
async function verifyResize(send, report, { rich, stale }) {
  const evaluate = async body => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const size = async (width, height = 900) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
  };
  const key = async (key, code, text, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key, code: key, modifiers, windowsVirtualKeyCode: code, ...(type === 'keyDown' && text && { text }) });
    }
    await sleep(350);
  };
  await evaluate(`
    window.card = id => document.querySelector('.tf-node-card[data-point-id="' + id + '"]');
    window.look = id => {
      const c = card(id).getBoundingClientRect(), v = document.querySelector('.tf-canvas-viewport').getBoundingClientRect();
      return { x: c.left, y: c.top, inside: c.left >= v.left && c.right <= v.right && c.top >= v.top && c.bottom <= v.bottom,
        inert: document.querySelector('.tf-canvas').inert };
    };
    for (const end = Date.now() + 5000; !document.querySelector('.tf-node-card') && Date.now() < end;) await new Promise(r => setTimeout(r, 50));`);
  const ids = await evaluate(`return [...document.querySelectorAll('.tf-node-card')]
    .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left).map(c => c.dataset.pointId)`);
  const look = id => evaluate(`return look('${id}')`);
  const open = async id => { await evaluate(`card('${id}').click()`); await sleep(350); };
  const close = async () => { await evaluate(`document.querySelector('.tf-drawer [aria-label="关闭探索点面板"], .tf-drawer [aria-label="Close point panel"]').click()`); await sleep(350); };
  const wheel = (x, y) => evaluate(`document.querySelector('.tf-canvas-viewport').dispatchEvent(new WheelEvent('wheel', { deltaX: ${x}, deltaY: ${y} }));
    await new Promise(r => setTimeout(r, 100))`);
  const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) <= 1;
  const same = (a, b, what) => near(a, b) || report(`${what}: card went from ${Math.round(a.x)},${Math.round(a.y)} to ${Math.round(b.x)},${Math.round(b.y)}`);
  const last = ids.at(-1);

  // The docked sidebar may push the graph right, but crossing back must undo it.
  await size(1199);
  await evaluate(`[...document.querySelectorAll('.tf-canvas-tools button')].find(b => /重置|Reset/.test(b.textContent)).click(); await new Promise(r => setTimeout(r, 100))`);
  const before = await look(ids[0]);
  await size(1200);
  if (await evaluate(`return getComputedStyle(document.querySelector('.tf-sidebar')).position`) !== 'relative') {
    report('1200: sidebar should be docked');
  }
  await size(1199);
  same(before, await look(ids[0]), 'resizing 1199 → 1200 → 1199');

  const checkSidebar = async (expanded, label) => {
    if (!await evaluate(`return document.querySelector('.tf-sidebar').checkVisibility({ visibilityProperty: true }) === ${expanded} &&
      document.querySelector('.tf-sidebar-toggle').ariaExpanded === '${expanded}'`)) report(label);
  };
  await size(1244, 796);
  await checkSidebar(true, '1244: navigation missing while browsing');
  if (await evaluate(`return document.querySelector('.tf-viewbar').getBoundingClientRect().bottom > 105`)) {
    report('1244: workspace header not compact');
  }
  const home = await look(last);
  await open(last);
  await checkSidebar(false, '1244: navigation competes with details');
  if (!(await look(last)).inside) report('1244: selected card clipped');
  await close();
  await checkSidebar(true, '1244: navigation not restored');
  same(home, await look(last), 'opening and closing details at 1244');
  // Clip the parent even after the navigation space is reclaimed. Both cards fit without zooming.
  await wheel((await look(rich.id)).x + 60, 0);
  const clipped = await look(rich.id);
  await open(stale.id);
  if (clipped.inside || !(await look(rich.id)).inside || !(await look(stale.id)).inside) {
    report('1244: opening details should reveal the selected card and its input');
  }
  await close();
  same(clipped, await look(rich.id), 'restoring the pan after showing an input');
  await open(last);
  await size(1440);
  await checkSidebar(true, '1440: expected three panes');
  await size(1439);
  await checkSidebar(false, '1439: expected two panes');
  await close();

  // P2 regressions at 1244px: partial-clip round trip, view-switch close, and empty-canvas pull-back.
  await size(1244, 796);
  await evaluate(`[...document.querySelectorAll('.tf-canvas-tools button')].find(b => /重置|Reset/.test(b.textContent)).click(); await new Promise(r => setTimeout(r, 100))`);
  await wheel(100, 0);
  const partial = await look(ids[0]);
  await open(ids[1] ?? last);
  await close();
  same(partial, await look(ids[0]), '1244: open/close shifted a partially clipped first column');

  const beforeSwitch = await look(last);
  await open(last);
  await evaluate(`[...document.querySelectorAll('.tf-viewtab')].find(b => /列表|List/.test(b.textContent)).click(); await new Promise(r => setTimeout(r, 100))`);
  await close();
  await evaluate(`[...document.querySelectorAll('.tf-viewtab')].find(b => /图谱|Graph/.test(b.textContent)).click(); await new Promise(r => setTimeout(r, 150))`);
  same(beforeSwitch, await look(last), '1244: closing details in another view shifted cached graph');

  await open(last);
  await wheel(5000, 0);
  await close();
  const visibleCount = await evaluate(`
    const pane = document.querySelector('.tf-canvas-viewport').getBoundingClientRect();
    return [...document.querySelectorAll('.tf-node-card')].filter(c => {
      const r = c.getBoundingClientRect();
      return r.right > pane.left && r.left < pane.right && r.bottom > pane.top && r.top < pane.bottom;
    }).length;
  `);
  if (visibleCount === 0) report('1244: closing details after far pan left canvas empty');

  const sbOpened = await evaluate(`
    let btn = document.querySelector('.tf-nav-points button[data-current]');
    if (!btn) {
      const toggle = document.querySelector('.tf-nav-task button[aria-expanded="false"]:not(:disabled)');
      if (toggle) { toggle.click(); await new Promise(r => setTimeout(r, 100)); }
      btn = document.querySelector('.tf-nav-points button[data-current]');
    }
    if (!btn) return false;
    btn.focus();
    btn.click();
    await new Promise(r => setTimeout(r, 100));
    return true;
  `);
  if (!sbOpened) {
    report('1244: could not expand sidebar task to test focus transfer');
  } else {
    if (!await evaluate(`return !!document.activeElement?.closest('.tf-drawer')`)) {
      report('1244: opening Point from sidebar dropped keyboard focus');
    }
    await close();
  }
  await evaluate(`[...document.querySelectorAll('.tf-canvas-tools button')].find(b => /重置|Reset/.test(b.textContent)).click(); await new Promise(r => setTimeout(r, 100))`);

  await size(1080);
  const closed = await look(last);
  await open(last);
  const docked = await look(last);
  if (!docked.inside) report('1080: the panel covers its own card');
  await size(1180);
  same(docked, await look(last), 'widening the window moved a card that was already visible');
  for (const width of [1079, 900, 780, 779, 390, 780, 1080]) {
    await size(width);
    const { inside, inert } = await look(last);
    if (width >= 780 ? !inside || inert : !inert) report(`${width}: selected card visible=${inside}, canvas inert=${inert}`);
    if (width >= 780) {
      const issues = await evaluate(`
        const $ = selector => document.querySelector(selector);
        const drawer = $('.tf-drawer').getBoundingClientRect();
        const view = $('.tf-view').getBoundingClientRect();
        const issues = [];
        if (view.right > drawer.left || drawer.width < 380) issues.push('invalid split');
        for (const selector of ['.tf-view', '.tf-viewbar', '.tf-drawer', '.tf-drawer-body', '.tf-commandbar-wrap']) {
          const el = $(selector);
          if (el.scrollWidth > el.clientWidth + 1) issues.push(selector + ' overflows by ' + (el.scrollWidth - el.clientWidth));
        }
        if (document.querySelector('.tf-point-actions')?.offsetHeight > 68) issues.push('wrapped Point actions');
        for (const button of document.querySelectorAll('.tf-viewbar button, .tf-canvas-tools button')) {
          const box = button.getBoundingClientRect();
          if (box.left < view.left || box.right > view.right) issues.push('clipped: ' + button.textContent);
        }
        return issues;`);
      for (const issue of issues) report(width + ': ' + issue);
    }
  }
  await close();
  same(closed, await look(last), 'closing after crossing 780 twice');

  // Moving on to a visible card keeps the pan, also across a visit to another view.
  await open(last);
  const other = await evaluate(`return [...document.querySelectorAll('.tf-node-card')].map(c => c.dataset.pointId).find(id => id !== '${last}' && look(id).inside)`);
  if (other) {
    const kept = await look(other);
    await open(other);
    const tab = i => evaluate(`document.querySelectorAll('.tf-viewbar [role="tab"]')[${i}].click(); await new Promise(r => setTimeout(r, 400))`);
    await tab(1);
    await tab(0);
    same(kept, await look(other), 'returning from the list');
  } else report('no second visible card to move on to');
  await close();

  // Tab scrolls a clipped card into view natively. Opening and closing it must not lose it.
  await wheel(-900, 0);
  await evaluate(`card('${ids[0]}').focus({ preventScroll: true }); card('${last}').focus()`);
  await sleep(200);
  const focused = await look(last);
  if (!focused.inside) report('focus did not bring an off-screen card into view');
  await key('Enter', 13, '\r');
  if (!await evaluate(`return !!document.activeElement.closest('.tf-drawer')`)) report('Enter on a card did not open its panel and move focus there');
  if (!(await look(last)).inside) {
    report('opening a card reached by keyboard hides it ' + JSON.stringify(await evaluate(`
      const r = e => { const b = e?.getBoundingClientRect(); return b && [b.left, b.top, b.right, b.bottom].map(Math.round); };
      const v = document.querySelector('.tf-canvas-viewport'), w = card('${last}')?.closest('.tf-canvas-viewport > div');
      const now = { card: r(card('${last}')), pane: r(v), drawer: r(document.querySelector('.tf-drawer')), scroll: [v.scrollLeft, v.scrollTop],
        transform: w?.style.transform, anims: document.getAnimations().map(a => a.playState) };
      await new Promise(f => setTimeout(f, 1000));
      return { ...now, later: r(card('${last}')) };`)));
  }
  await key('Escape', 27);
  if (!await evaluate(`return !document.querySelector('.tf-drawer') && document.activeElement === card('${last}')`)) {
    report('Escape did not close the panel and give focus back to the card');
  }
  same(focused, await look(last), 'closing a card reached by keyboard');

  // Opening a card before the focus scroll's own scroll event arrives must still count that scroll.
  await wheel(-900, 0);
  const scrolled = await evaluate(`card('${ids[0]}').focus({ preventScroll: true }); card('${last}').focus();
    const { scrollLeft } = document.querySelector('.tf-canvas-viewport'); card('${last}').click(); return scrollLeft`);
  await sleep(350);
  if (!scrolled) report('focus did not scroll the canvas, so the pending-scroll check tested nothing');
  else if (!(await look(last)).inside) report('opening a card right after focus scrolled to it hides it');
  await key('Escape', 27);

  // Tab and Shift+Tab walk the whole graph, whichever side the next card is on.
  for (const [modifiers, name] of [[0, 'Tab'], [8, 'Shift+Tab']]) {
    for (let i = 0; i < ids.length * 2 + 4; i++) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', modifiers, windowsVirtualKeyCode: 9 });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', modifiers, windowsVirtualKeyCode: 9 });
      await sleep(60);
      const id = await evaluate(`return document.activeElement.dataset.pointId ?? null`);
      if (id && !(await look(id)).inside) { report(`${name} focused a card outside the canvas`); break; }
    }
  }

  // Showing the sidebar again must not cover a first column that sits at the left edge.
  const toggle = selector => evaluate(`document.querySelector('${selector}').click(); await new Promise(r => setTimeout(r, 250))`);
  await size(1440);

  // SettingsModal native <dialog> traps Tab/Shift+Tab inside and restores focus to the trigger on Escape.
  const settingsOpened = await evaluate(`
    const btn = document.querySelector('.tf-sidebar .tf-nav-settings > button:first-child');
    btn.focus();
    btn.click();
    await new Promise(r => setTimeout(r, 80));
    const dlg = document.querySelector('dialog.tf-dialog[aria-label="设置"]');
    return Boolean(dlg && dlg.open && dlg.contains(document.activeElement));
  `);
  if (!settingsOpened) report('SettingsModal did not open as a native <dialog> with focus inside');
  else {
    for (const [modifiers, name] of [[8, 'Shift+Tab'], [0, 'Tab'], [0, 'Tab'], [8, 'Shift+Tab']]) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', modifiers, windowsVirtualKeyCode: 9 });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', modifiers, windowsVirtualKeyCode: 9 });
      await sleep(40);
      const insideDialog = await evaluate(`
        const dlg = document.querySelector('dialog.tf-dialog[aria-label="设置"]');
        return Boolean(dlg && dlg.contains(document.activeElement));
      `);
      if (!insideDialog) { report(`${name} escaped SettingsModal native <dialog>`); break; }
    }
    await key('Escape', 27);
    await sleep(60);
    const settingsRestored = await evaluate(`
      const dlg = document.querySelector('dialog.tf-dialog[aria-label="设置"]');
      const btn = document.querySelector('.tf-sidebar .tf-nav-settings > button:first-child');
      return !dlg && document.activeElement === btn;
    `);
    if (!settingsRestored) report('Escape did not close SettingsModal and restore focus to the settings trigger');
  }

  await toggle('.tf-sidebar-toggle');
  // The keyboard walk above can end with this card above or below the pane.
  await evaluate(`[...document.querySelectorAll('.tf-canvas-tools button')].find(b => /重置|Reset/.test(b.textContent)).click(); await new Promise(r => setTimeout(r, 300))`);
  // Which rows are on screen depends on the point that needs attention, so take the leftmost card that is.
  const left = await evaluate(`return ${JSON.stringify(ids)}.filter(id => look(id).inside).sort((a, b) => look(a).x - look(b).x)[0] ?? null`);
  if (!left) report('no card on screen after resetting the view');
  const { x } = await look(left ?? ids[0]);
  await wheel(x - 20, 0);
  await toggle('.tf-sidebar-toggle');
  if (left && !(await look(left)).inside) report('expanding the sidebar covers the first column');

  await size(1244);
  await open(last);
  await checkSidebar(false, 'expanding while browsing should restore automatic collapse');
  await toggle('.tf-sidebar-toggle');
  await checkSidebar(true, 'temporary navigation did not open');
  await open(rich.id);
  await checkSidebar(false, 'temporary navigation followed selection to another Point');
  await open(last);
  await checkSidebar(false, 'temporary navigation returned with a previous Point');
  await toggle('.tf-sidebar-toggle');
  await close();
  await checkSidebar(true, 'closing details should restore browsing navigation');
  await open(last);
  await checkSidebar(false, 'temporary navigation persisted after close and reopen');
  await close();
  await toggle('.tf-sidebar-toggle');
  await open(last);
  await toggle('.tf-sidebar-toggle');
  await checkSidebar(true, 'cannot peek after explicitly hiding navigation');
  await close();
  await checkSidebar(false, 'temporary navigation erased manual collapse');

  // Cross into the overlay without changing the canvas width (1235px - 456px = 779px; sidebar auto-collapses).
  await size(1235);
  await open(ids[0]);
  await size(779);
  if (!(await look(ids[0])).inert) report('canvas stays focusable after 1235 → 779');

  // 适配 means "keep showing the whole graph": it follows the pane until the reader pans or zooms.
  const cutOff = () => evaluate(`const pane = document.querySelector('.tf-canvas-viewport').getBoundingClientRect();
    const cards = [...document.querySelectorAll('.tf-node-card')];
    return ${ids.length} - cards.length + cards.filter(c => { const b = c.getBoundingClientRect();
      return b.left < pane.left || b.right > pane.right || b.top < pane.top || b.bottom > pane.bottom; }).length`);
  const zoomed = () => evaluate(`return document.querySelector('.tf-zoom').textContent`);
  const tool = pattern => evaluate(`[...document.querySelectorAll('.tf-canvas-tools button')]
    .find(b => ${pattern}.test(b.textContent + b.ariaLabel)).click(); await new Promise(r => setTimeout(r, 350))`);
  await close();
  await size(1440);
  await tool('/适配|Fit/');
  if (await cutOff()) report('fitting does not show every card');
  const whole = await zoomed();
  await open(last);
  if (await cutOff()) report('opening a panel after fitting hides part of the graph');
  await close();
  if (await zoomed() !== whole) report(`closing the panel left the fitted graph at ${await zoomed()}, was ${whole}`);

  // Looking at the list in between, and changing the window, must not end it.
  await evaluate(`document.querySelectorAll('.tf-viewbar [role="tab"]')[1].click(); await new Promise(r => setTimeout(r, 300));
    document.querySelectorAll('.tf-viewbar [role="tab"]')[0].click(); await new Promise(r => setTimeout(r, 300))`);
  await open(last);
  if (await cutOff()) report('a fitted graph is cut off after a visit to the list');
  for (const width of [1080, 1300, 1440]) {
    await size(width);
    if (await cutOff()) report(`a fitted graph is cut off at ${width}`);
  }
  await size(1440, 480);
  if (await cutOff()) report('a fitted graph is cut off in a short window');
  await size(1440);
  await close();

  // A pan by hand ends it, also when the next change of size comes right after.
  await wheel(60, 40);
  const panned = await look(ids[0]);
  await size(1500);
  same(panned, await look(ids[0]), 'resizing after panning a fitted graph');
  await size(1440);
  await tool('/适配|Fit/');

  // No wheel, however long, leaves an empty canvas, and fitting always brings everything back.
  for (const [x, y] of [[0, 9000], [0, -9000], [9000, 0], [-9000, 0]]) {
    await wheel(x, y);
    const left = await evaluate(`const pane = document.querySelector('.tf-canvas-viewport').getBoundingClientRect();
      return [...document.querySelectorAll('.tf-lane')].some(c => { const b = c.getBoundingClientRect();
        return b.right > pane.left && b.left < pane.right && b.bottom > pane.top && b.top < pane.bottom; })`);
    if (!left) report(`wheel ${x},${y} left an empty canvas`);
    await sleep(150);
    await tool('/适配|Fit/');
    if (await cutOff()) report(`fitting after wheel ${x},${y} did not bring the graph back`);
    await sleep(150);
  }

  // Zooming in keeps the selected card on screen.
  await open(ids[0]);
  for (let i = 0; i < 4; i++) {
    await tool('/放大|Zoom in/');
    if (!(await look(ids[0])).inside) { report('zooming in pushed the selected card out of view'); break; }
  }
  await tool('/重置|Reset/');
  await size(779);

  // A card deleted elsewhere takes its panel with it. The graph must be usable again.
  await close();
  const added = await evaluate(`
    const post = (url, method, body) => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const { goals } = await (await fetch('/api/goals')).json();
    const goal = goals.find(g => g.pinned);
    const { tasks } = await (await fetch('/api/goals/' + goal.id + '/graph')).json();
    const { point } = await (await post('/api/goals/' + goal.id + '/points', 'POST', { taskId: tasks[0].id, title: 'Removed elsewhere', prompt: 'x' })).json();
    for (const end = Date.now() + 5000; !card(point.id) && Date.now() < end;) await new Promise(r => setTimeout(r, 50));
    card(point.id).click();
    await new Promise(r => setTimeout(r, 300));
    await post('/api/points/' + point.id, 'DELETE');
    for (const end = Date.now() + 5000; card(point.id) && Date.now() < end;) await new Promise(r => setTimeout(r, 50));
    return { gone: !card(point.id), drawer: !!document.querySelector('.tf-drawer'), inert: document.querySelector('.tf-canvas').inert };`);
  if (!added.gone || added.drawer || added.inert) report('graph unusable after its selected card was deleted elsewhere: ' + JSON.stringify(added));
}

// Each case gets a fresh page and real settings writes in the viewport's temporary store.
function mcpFixture(name) {
  const original = window.fetch.bind(window);
  const state = window.mcp = { reads: [], writes: [], hold: Promise.withResolvers(), completed: 0 };
  window.fetch = async (input, init) => {
    const url = new URL(input.url ?? input, location.href);
    if (name === 'MCP offline' && url.pathname === '/api/health') {
      const health = await (await original(input, init)).json();
      for (const h of health.harnesses) h.available = !['agy', 'codex'].includes(h.kind);
      return Response.json(health);
    }
    if (url.pathname === '/api/mcp-servers') {
      const harness = url.searchParams.get('harness');
      const refresh = url.searchParams.get('refresh') === 'true';
      state.reads.push({ harness, refresh });
      if (refresh && state.slow) await state.hold.promise;
      if (harness === 'dsh') {
        if (refresh) state.configured = true;
        const servers = state.configured ? ['example-docs', 'example-mail'].map(name =>
          ({ name, id: 'server:' + name, type: 'server', connected: true })) : [];
        return Response.json({ servers, checkedAt: new Date().toISOString() });
      }
      const servers = [
        { id: 'connector:docs', name: 'example-docs', type: 'connector', connected: true },
        { id: 'server:mail', name: 'example-mail', type: 'server', connected: false },
        { id: 'plugin:notes', name: 'example-notes', type: 'plugin', connected: true },
        ...Array.from({ length: harness === 'claude' ? 6 : 5 }, (_, i) => ({
          id: 'server:item-' + i, name: 'example-item-' + i, type: 'server', connected: true,
        })),
      ];
      if (name === 'MCP display names') {
        Object.assign(servers[0], { name: 'claude.ai example-docs', id: 'connector:claude.ai%20example-docs' });
        Object.assign(servers[2], { name: 'plugin:example:example-notes', id: 'plugin:plugin%3Aexample%3Aexample-notes' });
      }
      if (refresh && !state.fail) state.refreshed = true;
      if (state.refreshed) servers[3].name = 'example-updated';
      return Response.json({ servers, checkedAt: new Date().toISOString(),
        ...(refresh && state.fail && { error: 'Example inventory timed out' }) });
    }
    if (url.pathname === '/api/settings' && init?.method === 'PATCH') {
      const choice = JSON.parse(init.body).mcpSelection;
      if (choice) {
        state.writes.push(choice);
        const response = state.reject ? Response.json({ error: 'Example save failed' }, { status: 500 }) : await original(input, init);
        if (state.pause && state.writes.length === 1) await state.hold.promise;
        state.completed++;
        return response;
      }
    }
    return original(input, init);
  };
}

async function openMcp(en, controls) {
  const { wait, frame, openSidebar, click, choose, visible, setVal } = controls;
  const expect = (ok, reason) => { if (!ok) throw new Error(reason); };
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  await wait(() => /[35]\/5/.test(document.querySelector('.tf-harness-summary')?.textContent), 'ready harness summary');
  await openSidebar();
  choose('.tf-language', en ? 'en' : 'zh-CN');
  await wait(() => document.documentElement.lang === (en ? 'en' : 'zh-CN'), 'language');
  await click('.tf-harness-summary');
  const dialog = document.querySelector('dialog[open].tf-modal-backdrop');
  await wait(() => dialog?.querySelector('.tf-settings-harness'), 'harness tab');
  const title = en ? 'MCP & connectors' : 'MCP 与连接器';
  const heading = () => all('h2,h3,h4,h5,legend,[role=heading]', dialog).find(el => el.innerText.trim() === title);
  expect(heading(), 'missing heading "' + title + '" on harness tab');
  const group = () => {
    const node = heading();
    return all('.tf-settings-group', dialog).find(el => node?.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  };
  expect(group(), 'missing MCP settings rows');
  // Looked up each time: switching pages replaces the rows.
  const rows = () => { const section = group(); return section ? all('.tf-settings-row', section) : []; };
  const trigger = (name = 'Claude') => rows().find(row => row.innerText.includes(name))?.querySelector('button[aria-expanded]');
  const count = (el, n, total) => el.innerText.includes(n + '/' + total) &&
    (en ? /selected/i.test(el.innerText) : el.innerText.includes('已选 ' + n + '/' + total + ' 项'));
  await wait(() => trigger() && mcp.reads.some(r => r.harness === 'claude'), 'cached Claude inventory');
  await frame();
  for (const row of rows()) {
    const rect = row.getBoundingClientRect();
    expect(rect.left >= 0 && rect.right <= innerWidth && row.scrollWidth <= row.clientWidth + 1, 'MCP row overflows settings');
  }
  const panel = () => all(':popover-open,dialog:modal').find(el => el !== dialog);
  const boxes = () => all('input[type=checkbox]', panel());
  const label = box => box.labels[0];
  const box = name => boxes().find(b => label(b)?.innerText.includes(name));
  const search = () => panel().querySelector('input[type=search],input[type=text],input:not([type])');
  const mode = text => all('button,[role=radio]', panel()).find(el => el.innerText.trim() === text);
  const press = async el => {
    expect(el && !el.disabled, 'missing or disabled control');
    el.scrollIntoView({ block: 'nearest' });
    await frame();
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    expect(el.contains(hit) || el.labels?.[0]?.contains(hit), 'covered control: ' + el.outerHTML.slice(0, 120));
    el.click();
    await frame();
  };
  const open = async (name = 'Claude') => {
    await press(trigger(name));
    await wait(() => panel() && trigger(name).getAttribute('aria-expanded') === 'true', 'top-layer MCP panel');
    if (name === 'Claude') await wait(() => box('docs'), 'cached Claude catalog');
  };
  const close = async (name = 'Claude') => {
    await press(trigger(name));
    await wait(() => !panel() && dialog.open, 'panel closed without closing settings');
  };
  /** Show another settings page and come back, which unmounts the pickers. */
  const switchPages = async () => {
    const tab = text => all('[role=tab]', dialog).find(el => el.innerText.includes(text));
    await press(tab(en ? 'Appearance' : '界面'));
    await wait(() => !dialog.querySelector('.tf-mcp-row'), 'pickers unmounted');
    await press(tab(en ? 'Harness and model' : '执行器与模型'));
    await wait(() => trigger(), 'pickers mounted again');
  };
  Object.assign(window.mcp, { en, count, switchPages, wait, frame, expect, visible, setVal, dialog, group, rows, trigger, panel, boxes,
    label, box, search, mode, press, open, close });
}

function mcpScenarios() {
  const bilingual = {
    'MCP ready order': async ({ rows, dialog, expect }) => {
      const model = [...dialog.querySelectorAll('.tf-settings-harness strong')].map(el =>
        el.firstChild.textContent.trim().replace('DeepSeek Harness', 'DSH'));
      const names = rows().map(row => row.querySelector('strong').innerText.trim());
      expect(model.length === 5 && names.join() === model.join(), 'MCP rows should follow the five models, got ' + names);
    },
    'MCP offline': async ({ rows, expect, dialog }) => {
      expect(dialog.querySelectorAll('.tf-settings-harness .tf-ready').length === 2, 'expected two offline models');
      expect(rows().map(row => row.querySelector('strong').innerText.trim()).join() === 'Claude,Cursor,DSH',
        'offline AGY and Codex must be omitted');
    },
    'MCP read only': async ({ rows, expect, en }) => {
      for (const name of ['Cursor', 'AGY']) {
        const row = rows().find(el => el.innerText.includes(name));
        expect(row && !row.querySelector('button:not(:disabled),input:not(:disabled),select:not(:disabled)') && (en
          ? /config|settings/i.test(row.innerText) : row.innerText.includes('沿用 ' + name + ' 配置')), 'expected read-only ' + name);
      }
      expect(!mcp.reads.some(r => ['cursor', 'agy'].includes(r.harness)), 'read-only inventory requested');
    },
    'MCP permission': async ({ rows, expect, en, limited }) => {
      const agy = rows().find(row => row.innerText.includes('AGY'));
      expect(agy, 'AGY missing');
      const note = en ? /MCP.*(unavailable|disabled|cannot|not available|can.t).*limit|limit.*MCP/i : /受限权限下无法使用 MCP/;
      expect(agy.innerText.includes(en ? 'Uses AGY config' : '沿用 AGY 配置'), 'missing AGY config label');
      expect(!note.test(agy.innerText), 'unexpected AGY MCP warning with ' + (limited ? 'limited' : 'full') + ' permissions');
    },
    'MCP DSH inventory': async ({ en, trigger, open, mode, press, wait, panel, boxes, close, expect }) => {
      expect(trigger('DSH')?.innerText.trim().match(en ? /no services configured/i : /^未配置服务$/), 'missing DSH empty summary');
      await open('DSH');
      expect(panel().innerText.includes(en ? 'No MCP servers or connectors found.' : '没有找到 MCP 服务器或连接器。') &&
        !mode(en ? 'Custom' : '自定义'), 'expected DSH empty state without modes');
      await press(mode(en ? 'Recheck' : '重新检测'));
      await wait(() => ['All', 'Custom', 'None'].every((word, i) => mode(en ? word : ['全部启用', '自定义', '全部停用'][i])), 'DSH modes');
      await press(mode(en ? 'Custom' : '自定义'));
      expect(boxes().length === 2 && boxes().every(b => b.checked), 'DSH should start with both services selected');
      await press(boxes()[0]);
      await close('DSH');
      await wait(() => mcp.completed, 'DSH saved');
      expect(mcp.writes.length === 1 && mcp.writes[0].dsh?.join() === 'server:example-mail', 'wrong DSH selection');
    },
    'MCP all to custom': async ({ en, open, press, mode, boxes, close, trigger, expect }) => {
      await open('Codex');
      await press(mode(en ? 'Custom' : '自定义'));
      expect(boxes().length === 8 && boxes().filter(b => b.checked).length === 7, 'custom should start with all seven enabled items');
      await close('Codex');
      expect(!mcp.writes.length && trigger('Codex').innerText.trim() === (en ? 'All' : '全部启用'), 'unchanged all was overwritten');
    },
    'MCP enabled choices': async ({ en, open, press, mode, boxes, box, label, expect, count, panel }) => {
      await open('Codex');
      await press(mode(en ? 'Custom' : '自定义'));
      const off = box('mail');
      expect(off?.disabled && !off.checked && label(off).innerText.includes(en ? 'Disabled' : '已停用'), 'disabled Codex item remains selectable');
      const muted = b => [label(b), label(b).querySelector('span')].filter(Boolean).map(el => {
        const style = getComputedStyle(el);
        return [style.opacity, style.color].join();
      }).join();
      expect(muted(off) !== muted(box('docs')), 'disabled service is not visually muted');
      expect(boxes().filter(b => b.checked).length === 7 && count(panel(), 7, 7), 'disabled item counted in total');
      await press(mode(en ? 'Deselect all' : '取消全选'));
      await press(mode(en ? 'Select all' : '全选'));
      expect(!box('mail').checked && count(panel(), 7, 7), 'bulk selection enabled a disabled item');
    },
    'MCP empty draft': async ({ en, open, press, mode, boxes, close, trigger, expect, panel, count }) => {
      await open();
      for (const b of boxes().filter(b => b.checked)) await press(b);
      expect(!boxes().some(b => b.checked), 'failed to clear selection');
      const hint = panel().innerText;
      await close();
      expect(!mcp.writes.length, 'empty draft saved instead of discarded');
      expect(count(trigger(), 3, 9), 'empty draft changed saved summary');
      expect(en ? /at least one.*sav/i.test(hint) : hint.includes('至少选一项，否则不保存'), 'missing empty draft warning');
      await open();
      expect(boxes().filter(b => b.checked).length === 3 && mode(en ? 'Select all' : '全选'), 'saved choices not restored');
    },
    'MCP bulk selection': async ({ en, open, press, mode, boxes, close, trigger, expect, panel, count, wait }) => {
      await open();
      expect(mode(en ? 'Select all' : '全选'), 'missing select all');
      await press(mode(en ? 'Select all' : '全选'));
      expect(count(panel(), 9, 9) && boxes().every(b => b.checked), 'select all excluded disconnected Claude service');
      await press(mode(en ? 'Deselect all' : '取消全选'));
      expect(boxes().every(b => !b.checked) && !mcp.writes.length, 'clear all did not stay local');
      await press(mode(en ? 'Select all' : '全选'));
      await close();
      await wait(() => mcp.completed, 'all saved');
      expect(mcp.writes.length === 1 && mcp.writes[0].claude === 'all' && trigger().innerText.trim() === (en ? 'All' : '全部启用'),
        'full selection must persist as all');
    },
    'MCP stable order': async ({ open, press, box, boxes, label, close, trigger, expect, count, wait }) => {
      await open();
      const order = () => boxes().map(b => label(b).innerText).join();
      const before = order();
      await press(box('docs'));
      await press(box('item-4'));
      expect(order() === before, 'list reordered during editing');
      await close();
      await wait(() => mcp.completed, 'custom saved');
      await open();
      expect(boxes().every((b, i) => b.checked === (i < 3)), 'selected services not first on reopen');
      expect(count(trigger(), 3, 9), 'missing multi-selection summary');
    },
    'MCP display names': async ({ en, open, press, box, label, close, trigger, expect, wait }) => {
      await open();
      const text = ['docs', 'notes'].map(name => label(box(name)).innerText).join();
      expect(!box('mail').disabled && label(box('mail')).innerText.includes(en ? 'Not connected' : '未连接'), 'Claude disconnected state');
      await press(box('mail'));
      await press(box('notes'));
      await close();
      await wait(() => mcp.completed, 'single choice saved');
      expect(mcp.writes[0].claude?.join() === 'connector:claude.ai%20example-docs', 'connector ID changed');
      expect(trigger().innerText.trim() === 'example-docs' && !/claude\.ai |plugin:example:/.test(text), 'prefix leaked into displayed name');
      await open();
      await press(box('notes'));
      await press(box('docs'));
      await close();
      await wait(() => mcp.completed === 2, 'plugin saved');
      expect(trigger().innerText.trim() === 'example-notes' && mcp.writes[1].claude?.join() === 'plugin:plugin%3Aexample%3Aexample-notes', 'plugin name or ID changed');
    },
    'MCP checking': async ({ en, open, press, mode, panel, box, expect, wait, checking }) => {
      await open(checking);
      if (checking === 'Codex') await press(mode(en ? 'Custom' : '自定义'));
      mcp.fail = mcp.slow = true;
      await press(mode(en ? 'Recheck' : '重新检测'));
      await wait(() => mcp.reads.some(r => r.refresh && r.harness === checking.toLowerCase()), 'refresh request');
      const pending = panel().innerText;
      mcp.hold.resolve();
      await wait(() => panel().innerText.includes('Example inventory timed out'), 'failure reason');
      expect(box('item-0') && !mcp.writes.length, 'failed refresh discarded cached inventory');
      expect(en ? /checking/i.test(pending) : pending.includes('正在检测'), 'missing in-progress text');
      expect((en ? /(?:1|one|a) minute/i : /约需 1 分钟/).test(pending) === (checking === 'Codex'), 'wrong Codex time estimate');
    },
  };
  bilingual['MCP full permission'] = bilingual['MCP permission'];
  bilingual['MCP Codex checking'] = bilingual['MCP checking'];
  return {
    ...bilingual,
    ...Object.fromEntries(Object.entries(bilingual).map(([key, test]) => [key + ' EN', test])),
    'MCP rows and modes': async ({ expect, dialog, rows, trigger, open, mode, press, boxes, visible, search, wait }) => {
      expect(rows().length === 5 && trigger() && trigger('Codex'), 'expected five ready harnesses');
      expect(dialog.innerText.includes('仅对新会话生效。'), 'missing new-session note');
      expect(trigger().innerText.trim() === '已选 3/9 项' && trigger('Codex').innerText.trim() === '全部启用',
        'expected custom and all summaries');
      const height = dialog.querySelector('.tf-settings-main').scrollHeight;
      await open('Codex');
      expect(['全部启用', '自定义', '全部停用'].every(mode), 'missing mode');
      await press(mode('自定义'));
      await wait(() => boxes().length === 8, 'eight Codex items');
      expect(!visible(search()), 'eight items should not show search');
      expect(boxes().filter(b => b.checked).length === 7, 'custom starts with all enabled items');
      await press(mode('取消全选'));
      await press(boxes()[0]);
      await press(trigger('Codex'));
      await wait(() => trigger('Codex').innerText.trim() === 'example-docs', 'single selection summary');
      await open('Codex');
      expect(dialog.querySelector('.tf-settings-main').scrollHeight === height, 'list expanded settings');
      await press(mode('全部停用'));
      await press(trigger('Codex'));
      await wait(() => trigger('Codex').innerText.trim() === '全部停用', 'none summary');
    },
    'MCP top layer and search': async ({ open, panel, boxes, label, expect, search, setVal, frame, visible }) => {
      await open();
      const r = panel().getBoundingClientRect();
      expect(r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
        panel().scrollWidth <= panel().clientWidth + 1, 'panel overflows viewport');
      for (const x of [r.left + 12, r.right - 12]) for (const y of [r.top + 12, r.bottom - 12]) {
        expect(panel().contains(document.elementFromPoint(x, y)), 'panel clipped or covered');
      }
      expect(boxes().length === 9 && visible(search()), 'nine items require search');
      let list = label(boxes()[0]).parentElement;
      while (list !== panel() && !/^(auto|scroll)$/.test(getComputedStyle(list).overflowY)) list = list.parentElement;
      const step = label(boxes()[1]).getBoundingClientRect().top - label(boxes()[0]).getBoundingClientRect().top;
      expect(list !== panel() && list.scrollHeight > list.clientHeight && Math.abs(list.clientHeight - 5 * step) <= 2,
        'expected a scrollable five-row list');
      list.scrollTop = list.scrollHeight;
      await frame();
      const last = label(boxes().at(-1)).getBoundingClientRect();
      expect(list.scrollTop > 0 && list.contains(document.elementFromPoint(last.x + 12, last.y + last.height / 2)), 'last row unreachable');
      setVal(search(), 'ITEM-5');
      await frame();
      expect(boxes().length === 1 && label(boxes()[0]).innerText.includes('example-item-5'), 'search did not filter');
      setVal(search(), '');
      await frame();
      expect(boxes().length === 9, 'clearing search did not restore list');
    },
    'MCP disconnected and types': async ({ open, box, label, expect, close }) => {
      await open();
      for (const [name, type] of [['docs', '连接器'], ['mail', 'MCP 服务器'], ['notes', '插件']]) {
        expect(label(box(name)).innerText.includes(type), 'wrong type for ' + name);
      }
      expect(box('mail').checked && label(box('mail')).innerText.includes('未连接'), 'lost disconnected selection');
      await close();
      await open();
      expect(box('mail').checked && !mcp.writes.length, 'reopening changed the saved selection');
    },
    'MCP inventory refresh': async ({ open, panel, press, expect, wait, box }) => {
      await open();
      expect(box('item-0') && mcp.reads.some(r => r.harness === 'claude') && !mcp.reads.some(r => r.refresh),
        'show cached catalog before explicit refresh');
      const refresh = () => [...document.querySelectorAll('.tf-settings button, :popover-open button, dialog[open] button')]
        .find(b => /重新检测|刷新/.test(b.innerText + b.title + b.ariaLabel) && !/执行器/.test(b.ariaLabel));
      await press(refresh());
      await wait(() => box('updated') && !refresh()?.disabled, 'new catalog name');
      mcp.fail = true;
      await press(refresh());
      await wait(() => document.body.innerText.includes('Example inventory timed out'), 'visible reason for failed refresh');
      expect(panel() && box('updated') && box('mail').checked && !mcp.writes.length, 'failed refresh discarded cache or choice');
      expect(mcp.reads.filter(r => r.refresh && r.harness === 'claude').length === 2, 'expected two Claude refreshes');
    },
    'MCP refresh hint': async ({ open, panel, expect }) => {
      await open();
      const refresh = [...panel().querySelectorAll('button')].find(b => b.innerText.trim() === '重新检测');
      expect(refresh?.title === '重新检测会连接清单中的每个服务。', 'refresh button does not say it connects to the services');
    },
    'MCP save on close': async ({ open, close, press, box, expect, wait, trigger }) => {
      mcp.pause = true;
      await open();
      await press(box('docs'));
      await press(box('notes'));
      expect(!mcp.writes.length, 'checkbox edits sent a PATCH before closing');
      await close();
      await wait(() => mcp.writes.length, 'first save');
      expect(mcp.writes.length === 1 && mcp.writes[0].claude?.length === 1 && mcp.writes[0].claude[0] === 'server:mail', 'first close should save both edits once');
      await open();
      await press(box('item-0'));
      expect(box('item-0').checked && !box('docs').checked && !mcp.completed, 'click lost while saving');
      await close();
      mcp.hold.resolve();
      await wait(() => mcp.completed === 2, 'two saves');
      await mcp.frame();
      expect(trigger().innerText.includes('已选 2/9 项'), 'wrong summary after two saves');
      expect(mcp.writes.length === 2, 'duplicate save');
      await open();
      expect(box('mail').checked && box('item-0').checked && !box('docs').checked && !box('notes').checked, 'stale save won');
    },
    'MCP removal survives page switch while saving': async ({ open, close, press, box, expect, wait, trigger, switchPages }) => {
      mcp.pause = true;
      await open();
      await press(box('docs'));
      await close();
      await wait(() => mcp.writes.length === 1, 'first save');
      await switchPages();
      await open();
      expect(!mcp.completed && !box('docs').checked, 'removed service came back after switching pages while saving');
      await press(box('item-0'));
      await close();
      mcp.hold.resolve();
      await wait(() => mcp.completed === 2, 'two saves');
      await mcp.frame();
      expect(trigger().innerText.includes('已选 3/9 项'), 'wrong summary after two saves');
    },
    'MCP addition survives page switch while saving': async ({ open, close, press, box, expect, wait, trigger, switchPages }) => {
      mcp.pause = true;
      await open();
      await press(box('item-0'));
      await close();
      await wait(() => mcp.writes.length === 1, 'first save');
      await switchPages();
      await open();
      expect(!mcp.completed && box('item-0').checked, 'added service was lost after switching pages while saving');
      await press(box('docs'));
      await close();
      mcp.hold.resolve();
      await wait(() => mcp.completed === 2, 'two saves');
      await mcp.frame();
      expect(trigger().innerText.includes('已选 3/9 项'), 'wrong summary after two saves');
    },
    'MCP failed save after page switch': async ({ open, close, press, box, expect, wait, switchPages }) => {
      mcp.pause = mcp.reject = true;
      await open();
      await press(box('docs'));
      await close();
      await wait(() => mcp.writes.length === 1, 'first save');
      await switchPages();
      await open();
      expect(!box('docs').checked, 'pending choice was lost after switching pages');
      mcp.hold.resolve();
      await wait(() => mcp.completed === 1 && box('docs').checked, 'failed save falls back to the stored choice');
    },
    'MCP English': async ({ open, dialog, trigger, mode, box, label, expect, press, close }) => {
      expect(dialog.innerText.includes('Applies to new sessions only.') && mcp.count(trigger(), 3, 9) &&
        trigger('Codex').innerText.trim() === 'All', 'English summaries or note');
      await open();
      expect(['All', 'Custom', 'None'].every(mode), 'English modes');
      for (const [name, text] of [['docs', 'Connector'], ['mail', 'MCP server'], ['mail', 'Not connected'], ['notes', 'Plugin']]) {
        expect(label(box(name)).innerText.includes(text), 'missing ' + text);
      }
      await close();
      await open('Codex');
      await press(mode('Custom'));
      expect(mcp.boxes().filter(b => b.checked).length === 7, 'English custom starts fully selected');
      await press(mode('None'));
      await close('Codex');
      expect(trigger('Codex').innerText.trim() === 'None', 'English none summary');
    },
  };
}

async function verifyMcp(send, navigate, store, report) {
  const evaluate = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description.split('\n')[0] ?? exceptionDetails.text);
    return result.value;
  };
  const key = async (key, code, text) => {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: code,
        ...(type === 'keyDown' && text && { text }) });
    }
    await evaluate('mcp.frame()');
  };
  const tabTo = async condition => {
    for (let i = 0; i < 40; i++) {
      if (await evaluate(condition)) return;
      await key('Tab', 9);
    }
    throw new Error('Tab could not reach ' + condition);
  };
  for (const name of mcpNames.filter(n => requested.has(n))) {
    const scenario = name.replace(/ EN$/, '');
    const limited = scenario !== 'MCP full permission';
    const checking = scenario === 'MCP Codex checking' ? 'Codex' : 'Claude';
    const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mcpFixture + ')(' + JSON.stringify(scenario) + ')' });
    try {
      // Reload in place so cached documents cannot exhaust Chrome's SSE connections.
      await evaluate("history.replaceState(null, '', '/')");
      const claude = scenario === 'MCP display names'
        ? ['connector:claude.ai%20example-docs', 'server:mail', 'plugin:plugin%3Aexample%3Aexample-notes']
        : ['connector:docs', 'server:mail', 'plugin:notes'];
      store.updateSettings({ permissionMode: limited ? 'workspace-write' : 'full-access', mcpSelection: { claude, codex: 'all', dsh: 'all' } });
      await navigate();
      await evaluate(`(${openMcp})(${name === 'MCP English' || name.endsWith(' EN')}, (${createPageChecks})(undefined, innerWidth, innerHeight).controls)`);
      if (name === 'MCP keyboard and Escape') {
        await tabTo('document.activeElement === mcp.trigger()');
        await key('Enter', 13, '\r');
        await evaluate("mcp.wait(() => mcp.panel(), 'Enter opens panel')");
        await tabTo("document.activeElement === mcp.box('docs')");
        await key(' ', 32, ' ');
        assert(await evaluate("!mcp.box('docs').checked"), 'Space did not toggle checkbox');
        await key('Escape', 27);
        assert(await evaluate('!mcp.panel() && mcp.dialog.open && document.activeElement === mcp.trigger()'),
          'first Escape must close only the picker and restore focus');
        await key('Escape', 27);
        assert(await evaluate('!mcp.dialog.open'), 'second Escape should close settings');
      } else {
        await evaluate(`(${mcpCases[name]})({ ...window.mcp, limited: ${limited}, checking: '${checking}' })`);
        if (name === 'MCP save on close') {
          const saved = store.getSettings().mcpSelection;
          assert.deepEqual(saved.claude.toSorted(), ['server:item-0', 'server:mail']);
          assert.equal(saved.codex, 'all');
        }
        if (/ survives page switch /.test(name)) {
          assert.deepEqual(store.getSettings().mcpSelection.claude.toSorted(), ['plugin:notes', 'server:item-0', 'server:mail']);
        }
      }
    } catch (error) {
      report(name + ': ' + error.message);
    } finally {
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      await evaluate('window.mcp?.hold.resolve()');
    }
  }
}

async function verifySettingsResilience(send, navigate, url, store, report) {
  const prev = store.getSettings();
  const check = (ok, message) => { if (!ok) report('settings resilience: ' + message); };
  const evaluate = async (fn) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: `(${fn})()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  let scriptId = null;
  try {
    // 1. Initial GET /api/health failure must not show workspace-write or high as selected, and must alert on the Run tab.
    store.updateSettings({ permissionMode: 'full-access', maxAutoSpawns: 20 });
    const added = await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const orig = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const target = typeof input === 'string' ? input : input.url;
          if (new URL(target, location.href).pathname === '/api/health') {
            return Promise.resolve(new Response(JSON.stringify({ error: 'health unavailable' }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            }));
          }
          return orig(input, init);
        };
      })();`,
    });
    scriptId = added.identifier;
    await navigate('about:blank');
    await navigate(url);
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId });
    scriptId = null;
    const unknown = await evaluate(async () => {
      const $ = s => document.querySelector(s);
      const all = s => [...document.querySelectorAll(s)];
      const frame = () => new Promise(r => requestAnimationFrame(r));
      const wait = async (cond, desc) => {
        for (let i = 0; i < 300; i++) { if (cond()) return; await frame(); }
        throw new Error('Timed out waiting for ' + desc);
      };
      await wait(() => !!$('.tf-sidebar button[aria-label="打开设置"]'), 'settings button');
      $('.tf-sidebar button[aria-label="打开设置"]').click();
      const run = '.tf-modal-backdrop[aria-label="设置"] section[aria-label="全局默认配置"]';
      await wait(() => !!$(run + ' [role="alert"]'), 'run tab health alert');
      const alert = $(run + ' [role="alert"]');
      const perms = all(run + ' [aria-label="执行权限"] button').map(b => ({
        text: b.textContent.trim(),
        pressed: b.getAttribute('aria-pressed'),
        disabled: b.disabled,
      }));
      const tab = name => [...document.querySelectorAll('.tf-settings [role="tab"]')].find(b => b.textContent.includes(name)).click();
      const limit = $(run + ' #settings-default-limit');
      const page = { limitDisabled: limit?.disabled, limitValue: limit?.value, warning: !!$(run + ' .tf-settings-warning') };
      tab('执行器与模型');
      const tools = '.tf-settings section[aria-label="执行器与模型"]';
      await wait(() => !!$(tools), 'harness tab');
      const efforts = all(tools + ' [aria-label="批量设置思考强度"] button').map(b => ({
        text: b.textContent.trim(),
        pressed: b.getAttribute('aria-pressed'),
        active: b.dataset.active,
        disabled: b.disabled,
      }));
      const harness = $(tools + ' [aria-label="默认执行器"]');
      return {
        alertText: alert.textContent.trim(),
        alertTitle: alert.title,
        perms,
        efforts,
        harnessDisabled: harness?.disabled,
        harnessValue: harness?.value,
        ...page,
      };
    });
    check(unknown.alertText.includes('检测失败') && unknown.alertTitle === 'health unavailable',
      'expected run tab health alert, got ' + JSON.stringify(unknown));
    check(unknown.perms.length === 2 && unknown.perms.every(p => p.pressed === 'false' && p.disabled),
      'unknown permission mode must stay unselected and disabled: ' + JSON.stringify(unknown.perms));
    check(unknown.efforts.length > 0 && unknown.efforts.every(e => e.pressed === 'false' && e.active === 'false' && e.disabled),
      'unknown default effort must stay unselected and disabled: ' + JSON.stringify(unknown.efforts));
    check(unknown.harnessDisabled && unknown.harnessValue === '' && unknown.limitDisabled && unknown.limitValue === '' && !unknown.warning,
      'unknown harness/limit controls should be disabled and empty without warning: ' + JSON.stringify(unknown));

    // 2. Auto-save serialization, revert before response, health refresh ordering, and retry after failure.
    store.updateSettings({ permissionMode: 'workspace-write', maxAutoSpawns: 20 });
    await navigate('about:blank');
    await navigate(url);
    await send('Page.bringToFront');
    const race = await evaluate(async () => {
      const $ = s => document.querySelector(s);
      const all = s => [...document.querySelectorAll(s)];
      const find = (s, t) => all(s).find(el => el.textContent.includes(t));
      const frame = () => new Promise(r => requestAnimationFrame(r));
      const issues = [];
      const requests = [];
      const assert = (ok, msg) => { if (!ok) issues.push(msg); };
      const wait = async (cond, desc) => {
        for (let i = 0; i < 300; i++) { if (cond()) return; await frame(); }
        throw new Error(`Timed out waiting for ${desc}; active=${document.activeElement?.id}; hasFocus=${document.hasFocus()}; issues=${JSON.stringify(issues)}; reqs=${JSON.stringify(requests.map(r => ({ m: r.method, p: r.path, b: r.body })))}`);
      };
      const setVal = (el, value) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      await wait(() => !!$('.tf-sidebar button[aria-label="打开设置"]'), 'settings button');
      $('.tf-sidebar button[aria-label="打开设置"]').click();
      const dialog = '.tf-modal-backdrop[aria-label="设置"]';
      const limitSel = dialog + ' #settings-default-limit';
      const permBtn = (label) => find(dialog + ' [aria-label="执行权限"] button', label);
      await wait(() => $(limitSel + ':enabled')?.value === '20', 'initial limit 20');

      const origFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const parsed = new URL(typeof input === 'string' ? input : input.url, location.href);
        const method = (init?.method ?? 'GET').toUpperCase();
        const isPatch = method === 'PATCH' && parsed.pathname === '/api/settings';
        const isRefresh = method === 'GET' && parsed.pathname === '/api/health' && parsed.searchParams.get('refresh') === 'true';
        if (!isPatch && !isRefresh) return origFetch(input, init);
        const gate = Promise.withResolvers();
        const req = {
          method,
          path: parsed.pathname + parsed.search,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
          sendReal: async () => {
            const res = await origFetch(input, init);
            gate.resolve(res);
          },
          fail: (error) => {
            gate.resolve(new Response(JSON.stringify({ error }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            }));
          },
        };
        requests.push(req);
        return gate.promise;
      };
      try {
        // 2a. Limit change (20 -> 0) + immediate full-access click are serialized; stale workspace-write never wins.
        $(limitSel).focus();
        setVal($(limitSel), '0');
        await frame();
        permBtn('完全权限').focus();
        $(limitSel).blur();
        permBtn('完全权限').click();
        await wait(() => requests.length === 1, 'first PATCH (maxAutoSpawns: 0)');
        assert(requests[0].body?.maxAutoSpawns === 0, 'expected first PATCH maxAutoSpawns=0');
        assert($(limitSel).value === '0', 'draft should stay 0 while first PATCH is in flight');
        await frame(); await frame();
        assert(requests.length === 1, 'second PATCH must wait behind in-flight PATCH');
        requests[0].sendReal();
        await wait(() => requests.length === 2, 'second PATCH (permissionMode: full-access)');
        assert(requests[1].body?.permissionMode === 'full-access', 'expected second PATCH permissionMode=full-access');
        requests[1].sendReal();
        await wait(() => permBtn('完全权限')?.getAttribute('aria-pressed') === 'true' && !permBtn('完全权限').disabled, 'full-access applied');
        assert($(limitSel).value === '0' && permBtn('工作区沙盒')?.getAttribute('aria-pressed') === 'false',
          'expected limit=0 and workspace-write unselected after serialized saves');

        // 2b. Reverting 0 -> 20 -> 0 before the first response returns must not be skipped.
        $(limitSel).focus();
        setVal($(limitSel), '20');
        await frame();
        $(limitSel).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => requests.length === 3, 'third PATCH (maxAutoSpawns: 20)');
        setVal($(limitSel), '0');
        await frame();
        $(limitSel).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await frame(); await frame();
        assert(requests.length === 3, 'revert PATCH must queue behind in-flight PATCH');
        requests[2].sendReal();
        await wait(() => requests.length === 4, 'fourth PATCH (revert maxAutoSpawns: 0)');
        assert(requests[3].body?.maxAutoSpawns === 0, 'expected revert PATCH maxAutoSpawns=0');
        assert($(limitSel).value === '0', 'input must keep reverted draft 0');
        requests[3].sendReal();
        await frame(); await frame();
        assert($(limitSel).value === '0', 'input must stay 0 after revert PATCH resolves');

        // 2c. Health refresh waits behind an in-flight commitLimit PATCH.
        setVal($(limitSel), '12');
        await frame();
        $(limitSel).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => requests.length === 5, 'fifth PATCH (maxAutoSpawns: 12)');
        find(dialog + ' [role="tab"]', '执行器与模型').click();
        const refreshBtn = dialog + ' button[aria-label="重新检测执行器"]';
        await wait(() => !!$(refreshBtn + ':enabled'), 'refresh button enabled');
        $(refreshBtn).click();
        await frame(); await frame();
        assert(requests.length === 5, 'health refresh must wait behind in-flight PATCH');
        requests[4].sendReal();
        await wait(() => requests.length === 6, 'queued health refresh');
        assert(requests[5].method === 'GET' && requests[5].path === '/api/health?refresh=true', 'expected queued GET /api/health?refresh=true');
        requests[5].sendReal();
        await wait(() => !!$(refreshBtn + ':enabled'), 'refresh button re-enabled');
        find(dialog + ' [role="tab"]', '运行').click();
        await wait(() => $(limitSel)?.value === '12', 'limit 12 preserved after refresh');

        // 2d. Failed PATCH retains draft so user can retry cleanly.
        $(limitSel).focus();
        setVal($(limitSel), '7');
        await frame();
        $(limitSel).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => requests.length === 7, 'seventh PATCH (maxAutoSpawns: 7)');
        requests[6].fail('simulated save error');
        await wait(() => all('.tf-toast[data-tone="error"]').some(el => el.textContent.includes('simulated save error')), 'error toast');
        assert($(limitSel).value === '7', 'failed PATCH must preserve draft 7');
        $(limitSel).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(() => requests.length === 8, 'retry PATCH (maxAutoSpawns: 7)');
        assert(requests[7].body?.maxAutoSpawns === 7, 'expected retry PATCH maxAutoSpawns=7');
        await requests[7].sendReal();
        await wait(() => all('.tf-toast').some(el => el.textContent.includes('已更新默认配置')), 'retry success toast');
        await frame(); await frame();
        assert($(limitSel).value === '7', 'input must show 7 after retry succeeds');
      } finally {
        window.fetch = origFetch;
      }
      return { issues, count: requests.length };
    });
    for (const msg of race.issues) check(false, msg);
    check(race.count === 8, `expected 8 intercepted requests, got ${race.count}`);
    const after = store.getSettings();
    check(after.maxAutoSpawns === 7 && after.permissionMode === 'full-access',
      'expected final persisted settings maxAutoSpawns=7, full-access; got ' + JSON.stringify(after));
  } finally {
    if (scriptId) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }).catch(() => {});
    store.updateSettings(prev);
  }
}

async function verifyViewport({ send, navigate }, home, width, height, report) {
  const dataDir = join(home, 'data-' + width);
  process.env.TRIFOLD_DATA_DIR = dataDir;
  const remoteDir = join(home, 'remote');
  const sessions = join(remoteDir, '.codex/sessions/2026/01/01');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, 'rollout-2026-01-01T00-00-00-ssh-test.jsonl'), [
    { type: 'session_meta', payload: { id: 'ssh-test', cwd: remoteDir } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Inspect remote changes' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Remote answer' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const fakeSsh = join(home, 'fake-ssh');
  writeFileSync(fakeSsh, `#!/bin/sh
if [ "$1" = "-G" ]; then
  echo "controlmaster false"
  echo "controlpersist no"
elif [ "$7" != "cd -- '/srv/repo' && pwd" ]; then
  case "$7" in
    *" && node "*)
      cd "$HOME/remote" || exit 1
      export HOME="$PWD" CODEX_HOME="$PWD/.codex"
      exec /bin/sh -c "\${7#* && }"
      ;;
    "cd -- ~ && "*|"cd -- '/srv' && "*) printf '\\000/srv\\000repo/\\000very-long-directory-name-that-would-overflow-the-sidebar/\\000' ;;
    "cd -- '/srv/repo' && "*) printf '\\000/srv/repo\\000' ;;
    *) exit 1 ;;
  esac
else
  echo "/srv/repo"
fi
`, { mode: 0o755 });
  process.env.TRIFOLD_SSH_BIN = fakeSsh;
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'config'), 'Host devbox\n  HostName 10.0.0.8\n  User dev\nHost other\n');
  const revealedFiles = [];
  const app = startServer({
    host, port: 0, dataDir, seed: false,
    revealFile: async resolvedPath => { revealedFiles.push(resolvedPath); },
  });
  const { server, store, runner } = app;
  // Health discovery must not execute the operator's installed CLIs or read their settings.
  let refreshed = false;
  runner.detectHarnesses = async (settings, opts) => HARNESSES.map(kind => {
    if (opts?.forceRefresh) refreshed = true;
    const oldClaude = kind === 'claude' && !refreshed;
    const available = kind === 'codex' || refreshed || (oldClaude && settings.permissionMode === 'full-access');
    const levels = {
      codex: { sample: ['low', 'medium'], deep: ['low', 'medium', 'high', 'xhigh', 'persistent'] },
      cursor: { auto: [], 'gpt-sample': ['none', 'low', 'high'], 'grok-sample': ['low', 'medium'] },
      dsh: { sample: ['off', 'low', 'high', 'max'] },
    }[kind] ?? { [oldClaude ? 'alternate' : 'sample']: ['low', 'medium', 'high', 'xhigh', 'max'] };
    const version = kind === 'claude' ? (oldClaude ? '2.1.313' : '2.1.314') : kind === 'codex' ? '1.0' : '2.0';
    return {
      kind, available, defaultModel: '', defaultEffort: 'medium', efforts: [],
      ...(available || oldClaude ? {
        models: Object.keys(levels), modelEfforts: levels, currentModel: Object.keys(levels)[0],
        ...(kind !== 'cursor' && { currentEffort: kind === 'codex' ? 'medium' : 'max' }),
      } : { models: [] }),
      ...(!available && kind === 'claude' && { detail: 'Requires macOS and Claude Code 2.1.314 or later.' }),
      binaryPath: available || kind === 'claude' ? join(home, 'local-harness-installation'.repeat(4), 'bin', kind) : null,
      version: available || oldClaude ? version : null,
    };
  });
  try {
    ensureStarterGoal(store, app.eventBus, home, () => null);
    const [starter] = store.listGoals();
    const points = store.listPoints(starter.id);
    server.listen(0, host);
    await once(server, 'listening');
    const url = `http://${host}:${server.address().port}/`;
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width === 390 });
    const userAgent = (await send('Browser.getVersion')).userAgent;
    const acceptLanguage = width === 390 ? 'zh-CN' : width === 1080 ? 'fr-FR' : 'en-US';
    await send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage });
    // Lets scenarios replay server events through the page's own live connection.
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `{
      const Native = EventSource;
      window.EventSource = class extends Native { constructor(...args) { super(...args); window.__sse = this; } };
    }` });
    await navigate(url);
    const { exceptionDetails: error } = await send('Runtime.evaluate', {
      expression: `(${inspectLanguage})('${acceptLanguage === 'zh-CN' ? 'zh-CN' : 'en'}')`,
      awaitPromise: true,
    });
    if (error) throw new Error(error.exception?.description ?? error.text);
    await navigate('about:blank');
    const saved = store.listPoints(starter.id);
    const choice = points.find(p => p.status === 'needs_human');
    for (const p of points) {
      const current = saved.find(s => s.id === p.id);
      if (p.id === choice.id) {
        assert(current.prompt === p.prompt && current.decisions.at(-1).answer === 'Complete multiple tasks');
        assert.equal(current.status, 'done');
      } else assert.deepEqual(current, p, 'Changing language modified the starter');
    }
    assert.equal(store.listRunsForGoal(starter.id).length, 0);
    store.deleteGoal(starter.id);
    const fixture = seed(app, home);
    // Shown as waiting for an automatic resume until the page stops it.
    runner.getResumingPointIds = () => store.listRunsForPoint(fixture.interrupted.id)[0].status === 'interrupted' ? [fixture.interrupted.id] : [];
    // The remaining scenarios require the Chinese override to survive reload.
    await send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage: 'en-US' });
    await navigate(url);
    if (requested.has(folding)) {
      for (const step of ['initial', 'reloaded', 'tab', 'collapsed', 'linked']) {
        if (step === 'reloaded' || step === 'linked') await navigate();
        if (step === 'tab' || step === 'collapsed') {
          const key = step === 'tab' ? 'Tab' : 'Enter';
          for (const type of ['keyDown', 'keyUp']) {
            await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'Tab' ? 9 : 13,
              ...(type === 'keyDown' && key === 'Enter' && { text: '\r' }) });
          }
        }
        const { result, exceptionDetails } = await send('Runtime.evaluate', {
          expression: `(${createPageChecks})(${JSON.stringify(fixture)}, ${width}, ${height}).checkFolding('${step}')`,
          awaitPromise: true, returnByValue: true,
        });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        for (const problem of result.value) report(problem);
      }
      await navigate(url);
    }
    if (requested.has(navigation)) {
      await send('Page.resetNavigationHistory');
      const links = {
        overview: '#v=global',
        missing: '#g=' + fixture.rich.goalId + '&v=list&p=p_missing&t=session&s=slice',
        archive: '#g=' + fixture.archive.id,
        invalid: '#g=' + fixture.session.goalId + '&v=bad&p=' + fixture.session.id + '&t=bad&s=bad',
        scope: '#g=' + fixture.session.goalId + '&p=' + fixture.session.id + '&t=session&s=bad',
      };
      for (const step of ['select', 'inbox', 'global', 'replies', 'trace', ...Object.keys(links)]) {
        if (links[step]) {
          // Reload in place so cached documents don't hold open SSE connections.
          await send('Runtime.evaluate', { expression: `history.replaceState(null, '', ${JSON.stringify(links[step])})` });
        }
        if (step !== 'select') await navigate();
        const { exceptionDetails } = await send('Runtime.evaluate', {
          expression: `(${createPageChecks})(${JSON.stringify(fixture)}, ${width}, ${height}).checkNavigation('${step}')`,
          awaitPromise: true,
        });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      }
      await navigate('about:blank');
      await navigate(url);
    }
    if (width === 1440) {
      await verifyResize(send, message => report('resize: ' + message), fixture);
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await navigate('about:blank');
      await navigate(url);
    }
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: `(${createPageChecks})(${JSON.stringify(fixture)}, ${width}, ${height}).run(${JSON.stringify(selected.filter(name => name !== navigation && name !== folding && !mcpNames.includes(name)))})`,
      awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    const { states, problems, layout } = result.value;
    for (const measurement of layout) console.log(`${width}x${height} (panel/drawer/overlap px): ${measurement}`);
    for (const problem of problems) report(problem);
    if (requested.has('stale') && !revealedFiles.includes(fixture.outsideArchive)) {
      report('stale did not invoke revealFile for outside-workspace artifact');
    }
    if (requested.has('human gate') && !revealedFiles.includes(join(home, 'workspace/risk', 'trials#1.csv'))) {
      report('human gate did not invoke revealFile for trials#1.csv');
    }
    if (requested.has('session continuation')) {
      for (const expectedPath of [
        join(home, 'workspace/risk', 'trials#1.csv'),
        join(home, 'workspace/risk', 'a%41.txt'),
        fixture.outsideArchive,
      ]) {
        if (!revealedFiles.includes(expectedPath)) {
          report('session continuation did not invoke revealFile for ' + expectedPath);
        }
      }
    }
    if (requested.has('settings & auto-spawn quota')) {
      const updated = store.getGoal(fixture.spawned.goalId);
      if (updated?.maxAutoSpawns !== 200 || updated.maxConcurrency !== 5 || updated.autoAdvance) {
        report('Auto-spawn quota and run limit were not persisted independently of autoAdvance');
      }
      if (width === 1440) {
        await verifySettingsResilience(send, navigate, url, store, report);
      }
    }
    if (requested.has('Markdown and point actions')) {
      const moved = store.getPoint(fixture.rich.id);
      if (moved?.goalId !== fixture.target.id || moved.taskId !== fixture.destination.id) {
        report('Cross-goal move was not persisted in the selected task');
      }
    }
    if (requested.has('organize native sessions')) {
      for (const [title, sessions] of [
        ['Alpha history', [['alpha-design', 'Completed alpha-design'], ['alpha-design', 'Refined'], ['alpha-test', 'Completed alpha-test']]],
        ['beta', [['beta-review', 'Completed beta-review']]],
      ]) {
        const goals = store.listGoals().filter(goal => goal.title === title);
        const points = goals.flatMap(goal => store.listPoints(goal.id));
        if (goals.length !== 1 || points.length !== sessions.length ||
            !sessions.every(([id, summary]) => points.some(p => p.nativeSessionId === id && p.conclusion?.summary === summary))) {
          report(`Unexpected native import for ${title}`);
        }
      }
    }
    refreshed = true;
    await verifyMcp(send, navigate, store, report);
    console.log(`${width}x${height}: audited ${states.length} states`);
    await navigate('about:blank');
  } finally {
    await runner.shutdown();
    server.close();
    server.closeAllConnections();
    store.close();
  }
}

async function main() {
  assert(existsSync(join(import.meta.dirname, '../dist/web/index.html')), 'Run npm run build:web first.');
  if (values.scenario) console.log('Running scenarios: ' + selected.join(', '));
  const chrome = findChrome();
  const home = mkdtempSync(join(tmpdir(), 'trifold-ui-'));
  const profile = join(home, 'profile');
  process.env.HOME = home;
  process.env.CODEX_HOME = join(home, '.codex');
  process.env.DSH_HOME = join(home, '.dsh');
  delete process.env.CURSOR_DATA_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  let browser, page;
  let stderr = '';
  let viewport = 'startup';
  const failures = new Set();
  const report = message => failures.add(`[${viewport}] ${message}`);
  try {
    seedNativeSessions(home);
    // Fail closed if the zero-token path ever attempts to launch a planner.
    const stub = join(home, 'unexpected-planner');
    writeFileSync(stub, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== 'app-server' || args[1] !== 'generate-json-schema') process.exit(1);
const dir = args[args.indexOf('--out') + 1];
const fs = require('node:fs');
fs.mkdirSync(dir, {recursive: true});
fs.writeFileSync(require('node:path').join(dir, 'ClientRequest.json'), JSON.stringify({
  oneOf: [{properties: {method: {enum: ['thread/fork']}}}],
  definitions: {ThreadForkParams: {properties: {threadId: {}, lastTurnId: {}, excludeTurns: {}}}},
}));
`, { mode: 0o755 });
    for (const kind of HARNESSES) process.env['TRIFOLD_' + kind.toUpperCase() + '_BIN'] = stub;
    if (requested.has('streamed reply after answer') || requested.has('early commit stays running')) {
      process.env.TRIFOLD_AGY_BIN = join(home, 'streaming-agy');
      writeFileSync(process.env.TRIFOLD_AGY_BIN, `#!/usr/bin/env node
const prompt = process.argv.at(-1) || '';
if (!process.env.TRIFOLD_RUN_ID) process.exit(1);
const step = (step_index, step_type, state, text_delta) =>
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index, step_type, state, text_delta } }));
if (prompt.includes('EARLY_COMMIT_LIVE_CHECK')) {
  step(0, 'user_input', 'DONE', prompt.slice(3));
  fetch(process.env.TRIFOLD_API_URL + '/api/points/' + process.env.TRIFOLD_POINT_ID + '/agent/commit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ summary: 'Early summary committed mid-turn', runId: process.env.TRIFOLD_RUN_ID }),
  }).then(async res => {
    if (!res.ok) process.exit(2);
    step(1, 'agent_response', 'ACTIVE', 'POST_COMMIT_STREAMING_CHUNK\\n\\n');
    setTimeout(() => step(1, 'agent_response', 'ACTIVE', 'POST_COMMIT_FINAL_TAIL_OK'), 1600);
    setTimeout(() => step(1, 'agent_response', 'DONE', ''), 1900);
    setTimeout(() => process.exit(0), 2100);
  }).catch(() => process.exit(3));
} else {
  if (!prompt.includes('Approve')) process.exit(1);
  step(0, 'user_input', 'DONE', prompt.slice(3));
  step(1, 'agent_response', 'ACTIVE', 'Base case\\n\\n');
  setTimeout(() => step(1, 'agent_response', 'ACTIVE', 'Stress case\\n\\n'.repeat(60)), 200);
  setTimeout(() => step(1, 'agent_response', 'DONE', ''), 900);
  setTimeout(() => process.exit(0), 1600);
}
`, { mode: 0o755 });
    }
    browser = spawn(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--use-mock-keychain',
      '--password-store=basic',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-domain-reliability',
      '--disable-extensions',
      '--disable-sync',
      '--disable-breakpad',
      '--disable-crash-reporter',
      '--disable-notifications',
      '--disable-client-side-phishing-detection',
      '--disable-features=MediaRouter,DialMediaRouteProvider,CastMediaRouteProvider,GlobalMediaControls,LocalNetworkAccessCheck,OptimizationHints,Translate,AutofillServerCommunication,CertificateTransparencyComponentUpdater,InterestFeedContentSuggestions,WebRtcHideLocalIpsWithMdns',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost',
      '--no-pings',
      '--deny-permission-prompts',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-service-autorun',
      '--user-data-dir=' + profile,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], env: { HOME: home, TMPDIR: home, PATH: process.env.PATH } });
    browser.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = (stderr + chunk).slice(-64 * 1024);
    });
    await once(browser, 'spawn');
    page = await connect(browser, profile, report);
    for (const [width, height] of viewports) {
      viewport = `${width}x${height}`;
      try {
        await verifyViewport(page, home, width, height, report);
      } catch (error) {
        report(error.message);
        if (page.ws.readyState !== WebSocket.OPEN) break;
      }
    }
  } finally {
    if (!page || page.ws.readyState !== WebSocket.OPEN || browser.exitCode !== null || browser.signalCode) {
      if (stderr) console.error('Chrome stderr:\n' + stderr.trimEnd());
      if (page) report(`Chrome disconnected unexpectedly (${browser.signalCode ?? browser.exitCode ?? 'CDP closed'})`);
    }
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const exited = once(browser, 'exit');
      // Ask Chrome to flush the profile and stop its helpers before deleting their files.
      const timer = setTimeout(() => browser.kill('SIGKILL'), 5000);
      if (page?.ws.readyState === WebSocket.OPEN) {
        // Chrome can close the socket before acknowledging Browser.close.
        void page.send('Browser.close').catch(() => browser.kill());
      } else {
        browser.kill();
      }
      await exited;
      clearTimeout(timer);
    }
    page?.ws.close();
    for (const message of failures) console.error(message);
    // Chrome helpers can still be flushing profile files after the parent exits.
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
  if (failures.size) {
    throw new Error(`UI verification failed: ${failures.size} distinct findings.`);
  }
  console.log(`UI verification passed: ${selected.length} scenarios at ${viewports.map(v => v.join('x')).join(', ')}.`);
}

await main();
