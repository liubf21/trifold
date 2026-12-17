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
import { HARNESSES } from '../shared/types.ts';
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
const { names } = createPageChecks();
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
if (requested.has('modals') || requested.has('responsive workspace')) requested.add('settings & auto-spawn quota');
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
      { type: 'session_meta', payload: { id, cwd: '/workspace/' + project } },
      { type: 'event_msg', payload: { type: 'user_message', message } },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'Completed ' + id } },
    ].map(row => JSON.stringify(row)).join('\n'));
  }
}

function seed({ store, eventBus }) {
  const goal = title => store.createGoal({ title, cwd: '/workspace/risk', description: 'Review exposure limits.' });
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
  const conclusion = summary => ({ summary, highlights: [], artifacts: [], source: 'agent_commit', updatedAt: now });
  store.updatePoint(rich.id, {
    status: 'done',
    conclusion: conclusion([
      '## Position limits', '', '- **Review** `exposure` before [release](./release).', '',
      '| Metric | Value |', '|---|---:|', '| Exposure | 42 |', '',
      'Size \\(q\\) and $x^2$. Replace ~~old~~ rules in [risk.rs](./src/risk.rs).', '',
      '\\[q+B\\le Q\\]', '', '$$a+b=c$$', '', '```text', '\\(not_math\\)', '```',
    ].join('\n')),
  });
  store.updatePoint(stale.id, {
    harness: 'cursor', status: 'stale', staleReason: 'Exposure limits changed', conclusion: conclusion('Previous hedge ratio: 0.8'),
  });
  let parent = gate;
  let asking;
  for (const title of ['Stress test', 'Rebalance', 'Reconcile', 'Validate', 'Publish', 'Monitor']) {
    parent = point(title, delivery, parent);
    if (title === 'Validate') asking = parent;
  }
  store.updatePoint(point('Sign off notes', delivery).id, {
    status: 'needs_human', staleReason: '上游节点「Draft」提交了新结论 (v3)',
    pendingQuestion: { question: 'Publish the notes?', options: [], askedAt: now, answeredAt: now, answer: 'Publish today' },
  });
  // An edited future gate with unfinished inputs must not count as pausing auto-advance.
  store.updatePoint(parent.id, {
    prompt: 'Review the updated monitoring plan', bumpVersion: true,
    status: 'needs_human', pendingQuestion: { question: 'Keep monitoring?', options: [], askedAt: now },
  });

  let runNumber = 0;
  const run = (p, nativeSessionId, mode = 'fresh') => store.createRun({
    goalId: main.id, pointId: p.id, harness: p.harness, mode, model: 'default',
    sessionStrategy: mode === 'resume' ? 'resume_self' : null,
    nativeSessionId, compiledPrompt: p.prompt, eventsPath: join(store.runsDir, p.id, `${++runNumber}.jsonl`),
  });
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
  const prior = run(session, 'fixture-simulation');
  const longReply = '**Checkpoint** ' + 'a'.repeat(4200);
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
    usage: { inputTokens: 1234567, outputTokens: 9821, cachedInputTokens: 555555, costUsd: 1.23 } });
  store.updatePointRuntime(session.id, {
    status: 'done', lastRunId: trace.id, nativeSessionId: trace.nativeSessionId, conclusion: conclusion('Trials complete'),
  });
  return {
    target, destination, rich, spawned, interrupted, failed, stale, blocked, gate, session,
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
    } else if (method === 'Network.responseReceived' && params.response.status >= 400) {
      report(`HTTP ${params.response.status} ${params.response.url}`);
    } else if (method === 'Network.loadingFailed' && !params.canceled) {
      report(`Network: ${params.type} ${params.errorText}`);
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
      report('Chrome: ' + params.entry.text);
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
      const [navigation] = await Promise.all([send('Page.navigate', { url }), load.promise]);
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
  const mobile = innerWidth <= 900;
  if (mobile) {
    $('.tf-topbar .tf-mobile-only').click();
    await wait(() => Math.abs($('.tf-sidebar').getBoundingClientRect().left) < 0.5);
    // With reduced motion, inherited visibility can settle after the sidebar reaches x=0.
    await wait(() => getComputedStyle(picker).visibility === 'visible');
  }
  const icon = picker.previousElementSibling.getBoundingClientRect();
  if (document.elementFromPoint(icon.x + icon.width / 2, icon.y + icon.height / 2) !== picker) {
    throw new Error('The language icon must open the picker directly');
  }
  if (mobile) {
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
  const details = $('.tf-topbar [popovertarget]');
  details.click();
  const background = $('.tf-goal-info:popover-open .tf-goal-info-desc')?.innerText;
  if (!background || /\p{Script=Han}/u.test(background)) throw new Error('Starter background not in English');
  details.click();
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
  save.click();
  await wait(() => $('.tf-commandbar-wrap').innerText.includes('Run ready (2)'));
  await wait(() => [...document.querySelectorAll('.tf-toast')].some(el => el.innerText.includes('Auto-advance is off')));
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
  async function wait(condition, description) {
    const deadline = performance.now() + 5000;
    while (!condition()) {
      if (performance.now() > deadline) throw new Error('Timed out waiting for ' + description);
      await frame();
    }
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
      if (height > 36 || getComputedStyle(el).whiteSpace !== 'nowrap' ||
          el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) {
        check(false, `${describe(el)} height=${height}, scroll=${el.scrollWidth}x${el.scrollHeight}, client=${el.clientWidth}x${el.clientHeight}`);
      }
    }
    for (const el of all('.tf-import, .tf-import *:not(input, option, .tf-clamp-1)')) {
      if (el.clientWidth && el.scrollWidth > el.clientWidth + 1) {
        check(false, `${describe(el)} horizontal overflow=${el.scrollWidth - el.clientWidth}px`);
      }
    }
    for (const box of all('.tf-drawer, .tf-sidebar, .tf-import')) {
      if (!visible(box)) continue;
      const { left, right } = box.getBoundingClientRect();
      for (const el of box.querySelectorAll('button, input, textarea, select, a, summary, [role="button"]')) {
        if (!visible(el) || el.closest('.tf-md-table-wrap, .tf-md-pre, .katex-display')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.left < left - 1 || rect.right > right) {
          check(false, `.${box.className} ${describe(el)} bounds=${rect.left}..${rect.right}, container=${left}..${right}`);
        }
      }
    }
    for (const alert of all('.tf-toast[data-tone="error"], .tf-drawer [role="alert"], .tf-import [role="alert"]')) {
      if (visible(alert)) check(false, `${describe(alert)}: ${alert.innerText}`);
    }
  }

  const nav = '.tf-sidebar';
  const action = label => `${nav} button[aria-label="${label}"]`;
  const modal = '.tf-modal-backdrop';
  const mobile = width <= 900;
  async function openSidebar() {
    if (!mobile || $(nav).dataset.open === 'true') return;
    await click('.tf-topbar .tf-mobile-only');
    await wait(() => Math.abs($(nav).getBoundingClientRect().left) < 0.5, 'mobile sidebar open');
  }
  async function closeSidebar() {
    if (!mobile) return;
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
      $('[aria-label="关闭探索点面板"]')?.click();
      if (mobile) $('[aria-label="关闭侧边栏"]')?.click();
      await frame();
    }
  }
  const cards = () => all('.tf-node-card').length;
  async function reachable(el) {
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    await frame();
    const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
    const hit = [left + 3, right - 3, left + width / 2].every(x =>
      el.contains(document.elementFromPoint(x, top + height / 2)));
    check(hit && width > 6 && height >= 24 && !el.disabled,
      `${describe(el)} unreachable at x=${left}..${right}, y=${top}..${bottom}`);
  }
  const toggle = '[aria-label="切换适读视图与全景概览"]';
  function zoom() {
    const card = $('.tf-node-card');
    return Number((100 * card.getBoundingClientRect().width / card.offsetWidth).toFixed(2));
  }
  scenarios.set('canvas', async () => {
    const initial = zoom();
    check(initial >= 85, `canvas zoom=${initial}% (expected >=85%)`);
    await click(toggle);
    await audit('overview');
    check(zoom() < initial, `canvas zoom=${zoom}% after overview, initial=${initial}%`);
    await click(toggle);
    await audit('readable graph');
    check(zoom() >= 85, `canvas zoom=${zoom}% after restoring readable mode`);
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
    await click(toggle);
    // Even a sub-frame CSS transition can leave the previous card width on the first frame.
    await wait(() => !$('.tf-canvas-viewport > div').getAnimations()
      .some(animation => animation.transitionProperty === 'transform'), 'canvas fit transition');
    if (zoom() < 85) await click(toggle);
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

    const updatedRes = await fetch(`/api/goals/${encodeURIComponent(external.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Live renamed goal', pinned: true }),
    });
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
    await click('.tf-sidebar button[title="Live selected goal"]');
    await wait(() => selectedGoal() === 'Live selected goal', 'selected external goal');
    const usage = new URL('/api/goals/' + tempGoal.id + '/usage', location.href);
    await wait(() => performance.getEntriesByName(usage.href).length > 0, 'selected goal usage loaded');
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
    const picker = action('在文件管理器中选择工作目录');
    for (const [name, placeholder] of [['新建目标', '目标标题（必填）'], ['编辑目标', '目标标题']]) {
      await click(action(name));
      await audit(name, () => !!$(`.tf-sidebar input[placeholder="${placeholder}"]`));
      check(visible($(picker)), `Missing ${picker}`);
      await click('.tf-sidebar form button', '取消');
    }
    await click(action('取消置顶'));
    await audit('unpinned', () => !!$(action('置顶')));
    await click(action('置顶'));
    await audit('pinned', () => !!$(action('取消置顶')));
    const target = `.tf-sidebar button[title="${fixture.target.title}"]`;
    await click(target);
    await closeSidebar();
    await audit('target goal', () => $(target)?.getAttribute('aria-current') === 'true' && cards() === 0 &&
      !!find('.tf-workspace-body', 'Backlog'));
    await openSidebar();
    await click(action('归档'));
    await audit('archived', () => !!find('.tf-sidebar button', '已归档 (2)') && cards() === fixture.count);
    await click('.tf-sidebar button', '已归档 (2)');
    await audit('archive expanded', () => all(action('取消归档')).length === 2);
    await click(target + ' + button[aria-label="取消归档"]');
    await audit('unarchived', () => !!find('.tf-sidebar button', '已归档 (1)') && !!$(target));
    check(!find('.tf-sidebar button', '默认思考强度'), 'sidebar top should not show an inline effort accordion');
    const settingsBtn = $('.tf-sidebar button[aria-label="打开设置"]');
    const importBtn = find('.tf-sidebar button', '导入本地会话');
    check(visible(settingsBtn) && visible(importBtn), 'bottom-left settings and import buttons should be visible');
    const sRect = settingsBtn.getBoundingClientRect();
    const iRect = importBtn.getBoundingClientRect();
    check(Math.abs(sRect.top - iRect.top) <= 1 && sRect.right <= iRect.left,
      `settings button should sit to the left of import button: settings=${JSON.stringify(sRect)}, import=${JSON.stringify(iRect)}`);
    await closeSidebar();
  });

  scenarios.set('permission changes while creating a point', async () => {
    await click('.tf-commandbar-wrap button', '新建点');
    const picker = $('#cp-harness');
    check(picker?.options.length === 1 && picker.value === 'codex',
      `only Codex is ready; found ${picker?.options.length} choices`);
    const cp = modal + '[aria-label="新建探索点"]';
    const dialog = modal + '[aria-label="设置"]';
    async function permission(label, count) {
      await click(cp + ' button', '本地执行器');
      await click(dialog + ' [role="tab"]', '运行设置');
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
    await audit('explicit tool reselection', () => $(cp + ' [aria-label="模型"]')?.value === 'default' &&
      !$(cp + ' option[value="alternate"]') && !!$(cp + ' button[type="submit"]:enabled') &&
      $('#cp-title').value === 'Permission change');
    await click(modal + ' button', '取消');
  });
  scenarios.set('settings & auto-spawn quota', checkSettings);
  scenarios.set('modals', async () => {
    await click('.tf-commandbar-wrap button', '新建点');
    const cp = modal + '[aria-label="新建探索点"]';
    await audit('create point', () => !!$(cp + ' .tf-modal') && !!$(cp + ' #cp-task option[value="__new__"]'));
    check([...$('#cp-harness').options].map(o => o.value).join(',') === 'agy,claude,codex,cursor,dsh',
      'refresh did not expose all ready harnesses in alphabetical order');
    choose(cp + ' #cp-harness', 'codex');
    choose(cp + ' .tf-point-effort', 'low');
    choose(cp + ' #cp-harness', 'cursor');
    check(!$(cp + ' .tf-point-effort'), 'Cursor must not expose a separate effort');
    await audit('Cursor CLI model', () => !!$(cp + ' [aria-label="模型"]:disabled') && !!find(cp, '自动（CLI 默认）'));
    choose(cp + ' #cp-harness', 'dsh');
    await audit('DSH profile model', () => !!$(cp + ' [aria-label="模型"]:disabled') && !!find(cp, '由 dsh 配置'));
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
    const downstream = all(cp + ' label').find(el => el.textContent.includes(fixture.spawned.title));
    check(!!downstream, 'create point modal should allow choosing a downstream Point');
    downstream.click();
    await audit('downstream selected in modal', () => !!find(cp + ' [role="tab"]', '下游 (1)'));
    await click(cp + ' button[type="submit"]', '创建探索点');
    await audit('created point in new task', () => !$(cp) && cards() === fixture.count + 1 &&
      $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：Temporary check' &&
      !!find('.tf-drawer', '下游') && !!find('.tf-drawer', fixture.spawned.title));
    check($('.tf-drawer [aria-label="切换执行器"]')?.value === 'dsh' &&
      !!$('.tf-drawer [aria-label="选择模型"]:disabled'), 'DSH Point should retain its profile-managed model');
    choose('.tf-drawer select[aria-label="关联方向"]', 'downstream');
    await audit('drawer downstream picker', () => !!$('.tf-drawer select[aria-label="选择下游探索点"]'));
    choose('.tf-drawer select[aria-label="选择下游探索点"]', fixture.interrupted.id);
    await click('.tf-drawer form button[type="submit"]', '关联');
    await audit('drawer downstream added', () => !!find('.tf-drawer', fixture.interrupted.title));
    await click('.tf-drawer button[aria-label="续接新探索点"]');
    const contModal = modal + '[aria-label="续接探索点"]';
    await audit('continue modal from drawer', () => !!$(contModal + ' .tf-modal') &&
      $('#cp-harness')?.value === 'dsh' && !!find(contModal, '承接 · Temporary check') && !!find(contModal + ' [role="tab"]', '前置 (1)') &&
      !!find(contModal + ' button[type="submit"]', '创建探索点'));
    await click(contModal + ' button', '取消');
    await audit('continue modal closed', () => !$(contModal));
    await closeDrawer();
    await click('.tf-node-card', fixture.rich.title);
    await wait(() => $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：' + fixture.rich.title,
      'select rich point for canvas continue');
    const canvasContinueBtn = `.tf-node-continue-btn[aria-label="在「${fixture.rich.title}」后续接探索点"]`;
    await wait(() => visible($(canvasContinueBtn)), 'canvas continue + handle should appear for selected node');
    await click(canvasContinueBtn);
    await audit('continue modal from canvas', () => !!$(contModal + ' .tf-modal') &&
      !!find(contModal, `承接 · ${fixture.rich.title}`) && !!find(contModal + ' [role="tab"]', '前置 (1)') &&
      !!find(contModal + ' button', '仅创建') && !!find(contModal + ' button[type="submit"]', '创建并运行'));
    setVal($(contModal + ' #cp-prompt'), 'Follow-up after rich');
    await click(contModal + ' button', '仅创建');
    await audit('continued point created', () => !$(contModal) && cards() === fixture.count + 2 &&
      $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：Follow-up after rich' &&
      !!find('.tf-drawer', '前置') && !!find('.tf-drawer', fixture.rich.title));
    // Hold DELETE responses briefly so SSE graph.changed arrives first and exercises the 404 guards.
    const realFetch = window.fetch;
    window.fetch = async (url, init) => {
      const response = await realFetch(url, init);
      if (init?.method === 'DELETE') await new Promise(done => setTimeout(done, 300));
      return response;
    };
    try {
      await click('.tf-drawer [role="tab"]', 'Session');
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
        await click('.tf-drawer [role="tab"]', 'Session');
        await wait(() => !!$('.tf-timeline'), 'task point session tab ready');
      }
      await click(action('删除任务 Renamed lane'));
      await click(delConfirm);
      await audit('task deleted', () => !$(action('删除任务 Renamed lane')) && !$('.tf-drawer') && cards() === fixture.count);
    } finally { window.fetch = realFetch; }
    await click(action('新建目标'));
    const newGoalForm = '.tf-sidebar section[aria-label="目标列表"] form';
    await audit('new goal ssh tab', () => !!$(newGoalForm + ' [role="tablist"][aria-label="工作区类型"]'));
    await click(newGoalForm + ' [role="tab"]', '远端 SSH');
    await audit('new goal ssh inputs', () => !!$(newGoalForm + ' select[aria-label="SSH 目标"]') &&
      !!$(newGoalForm + ' input[aria-label="远端目录"]'));
    setVal($(newGoalForm + ' input[placeholder="目标标题（必填）"]'), 'Remote SSH Box');
    choose(newGoalForm + ' select[aria-label="SSH 目标"]', 'devbox');
    const directory = () => $(newGoalForm + ' input[aria-label="远端目录"]');
    const browse = action('浏览远端目录');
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
    if (mobile) {
      await click('.tf-sidebar button', '导入本地会话');
      await closeSidebar();
      await click('.tf-import-header button[role="tab"]', 'SSH 会话');
    } else {
      await click('.tf-topbar [popovertarget]');
      await frame();
      const detail = $('.tf-goal-info:popover-open');
      check(detail?.innerText.includes('devbox:/srv/repo') && detail.innerText.includes('本地暂存目录：') &&
        detail.scrollWidth <= detail.clientWidth + 1, 'SSH popover missing remote/local paths or overflows');
      checkTarget($('.tf-goal-info:popover-open [aria-label="查看 SSH 会话"]'));
      await click('.tf-goal-info:popover-open [aria-label="查看 SSH 会话"]');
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
    } finally { window.fetch = fetch; }
    await click('.tf-sidebar button', '导入本地会话');
    await closeSidebar();
    await click('.tf-import-header button[role="tab"]', '导入到当前目标');
    await audit('import session', () => !!$('#import-target-task') && !!find('.tf-import-row', 'Design the alpha pipeline'));
    check(all('.tf-import-filters [role="tablist"] button').map(b => b.textContent).join(',') === '全部,AGY,Claude,Codex,Cursor,DSH',
      'local import filters should list all harnesses in alphabetical order');
    check(all('.tf-import-row button:enabled').length === 5, 'expected five unimported single-session actions by default');
    check(!find('.tf-import-row', 'Previously imported simulation'), 'single import should hide already-imported sessions by default');
    check(!find('.tf-import-row', '仅元数据'), 'metadata-only records should not clutter selectable session rows');
    await click('.tf-import-filters button', 'Cursor');
    await audit('cursor import filter', () => all('.tf-import-row').length === 1 && !!find('.tf-import-row', 'Inspect Cursor rollout'));
    await click('.tf-import-filters button', 'DSH');
    await audit('dsh import filter', () => all('.tf-import-row').length === 1 && !!find('.tf-import-row', 'Inspect DSH transcript'));
    await click('.tf-import-filters button', '全部');
    await audit('all import filter restored', () => all('.tf-import-row button:enabled').length === 5);
    await click('.tf-import-filters input[type="checkbox"]');
    await audit('single show previous imports', () => all('.tf-import-row button:enabled').length === 5 &&
      find('.tf-import-row', 'Previously imported simulation')?.querySelector('button').disabled);
    await click('[aria-label="关闭窗口"]');
  });

  const drawerShows = point => $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：' + point.title;
  async function drawer(point, name = point.title) {
    await click('.tf-node-card', point.title);
    await audit(name, () => drawerShows(point));
  }
  scenarios.set('continuation after health changes', async () => {
    const { fetch } = window;
    const dialog = modal + '[aria-label="设置"]';
    const cp = modal + '[aria-label="续接探索点"]';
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
      await click('.tf-drawer button[aria-label="续接新探索点"]');
      const input = $('#cp-prompt');
      setVal(input, 'Offline draft');
      choose(cp + ' [aria-label="模型"]', 'sample');
      await recheck(['codex', 'agy']);
      await audit('removed model', () => $(cp + ' button[type="submit"]')?.disabled &&
        !$(cp + ' option[value="sample"]') && input.value === 'Offline draft');
      shortcut();
      choose(cp + ' [aria-label="模型"]', 'default');
      await recheck(['agy']);
      await audit('offline upstream', () => $('#cp-harness')?.value === '' &&
        !$('#cp-harness option[value="codex"]') && $(cp + ' button[type="submit"]')?.disabled);
      shortcut();
      choose('#cp-harness', 'agy');
      await audit('explicit replacement', () => !!find(cp + ' button:enabled', '创建并运行'));
      await recheck([]);
      await audit('manual only', () => !$('#cp-harness') && !!find(cp, '绑定 AGY') &&
        !find(cp + ' button', '创建并运行') && !!find(cp + ' button:enabled', '创建探索点'));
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
      check(!$('#cp-harness') && !find(modal + ' button', '创建并运行'), 'offline first step offers a run');
      await click(modal + ' button', '取消');
      // Worker-restricted Claude Code (e.g. Linux / older CLI) still keeps read-only planning enabled.
      await openSidebar();
      await click('.tf-harness-summary');
      available = [];
      plannerOnly = ['claude'];
      await click(dialog + ' [aria-label="重新检测执行器"]');
      await wait(() => $(dialog + ' [aria-label="重新检测执行器"]:enabled'), 'planner-only health refreshed');
      await click(dialog + ' [aria-label="关闭窗口"]');
      await closeSidebar();
      setVal($('.tf-command-form input'), 'Plan read-only');
      await frame();
      check($('.tf-command-form select').value === '' && $('.tf-command-form button[type="submit"]').disabled,
        'an unavailable planner must not silently switch to another tool');
      choose('.tf-command-form select', 'claude');
      await frame();
      check($('.tf-command-form select').value === 'claude' && !$('.tf-command-form select').disabled &&
        !$('.tf-command-form button[type="submit"]').disabled && find('.tf-graph-actions button', '运行就绪步骤').disabled,
        'planner-ready harness should keep read-only planning enabled when only workers are restricted');
      setVal($('.tf-command-form input'), '');
      await goal(main);
      await wait(() => cards() === fixture.count, 'back to main goal');
      await drawer(fixture.rich);
      await click('.tf-drawer button[aria-label="续接新探索点"]');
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
      await click('.tf-commandbar-wrap button', '新建点');
      setVal($('#cp-title'), 'Unavailable default');
      await audit('unavailable default requires selection', () => $('#cp-harness')?.value === '' &&
        !!$('#cp-harness option[value="agy"]') && $(modal + ' button[type="submit"]')?.disabled);
      await click(modal + ' button', '取消');
    } finally { window.fetch = fetch; }
    await openSidebar();
    await click('.tf-harness-summary');
    await click(dialog + ' [aria-label="重新检测执行器"]');
    await wait(() => !!find('.tf-harness-summary', '5/5'), 'ready harnesses restored');
    await click(dialog + ' [aria-label="关闭窗口"]');
    await closeSidebar();
  });
  async function checkSettings() {
    check(!$('.tf-commandbar-wrap select[aria-label="自演化派生上限"]'),
      'command bar should not clutter the toolbar with a 21-item auto-spawn dropdown');
    check(!find('.tf-commandbar-wrap button', '直接应用') && !!find('.tf-commandbar-wrap button', '生成改动预览'),
      'command bar should keep only 生成改动预览 and omit 直接应用');
    const dialog = modal + '[aria-label="设置"]';
    const section = dialog + ' section[aria-label="本地执行器"]';
    const refresh = section + ' button[aria-label="重新检测执行器"]';
    const checkDiagnostics = (parts = [section, refresh]) => {
      const bounds = $(dialog + ' .tf-modal').getBoundingClientRect();
      const body = $(parts[0]).parentElement;
      check(body.scrollWidth <= body.clientWidth + 1 && body.scrollHeight <= body.clientHeight + 1,
        `settings body scroll=${body.scrollWidth}x${body.scrollHeight}, client=${body.clientWidth}x${body.clientHeight}`);
      for (const el of parts.map(part => $(part))) {
        const rect = el.getBoundingClientRect();
        check(visible(el) && rect.left >= bounds.left && rect.right <= bounds.right &&
          rect.top >= bounds.top && rect.bottom <= bounds.bottom && el.scrollWidth <= el.clientWidth + 1,
          `${describe(el)} rect=${JSON.stringify(rect)}, modal=${JSON.stringify(bounds)}, width=${el.scrollWidth}/${el.clientWidth}`);
      }
    };
    await openSidebar();
    const summaryBar = nav + ' button.tf-harness-summary[aria-haspopup="dialog"]';
    check(visible($(summaryBar)) && !!find(summaryBar, 'Codex') && !!find(summaryBar, '1/5'),
      `expected single-row harness summary showing Codex and 1/5, got ${$(summaryBar)?.textContent}`);
    await click(summaryBar);
    await audit('local harness diagnostics', () => visible($(refresh)) && !!find(section, '本地执行器'));
    checkDiagnostics();
    check($(section).innerText.includes('2.1.314'), 'Claude sandbox restriction is not visible without hover');
    check(!!find(section, 'Codex') && !!find(section, '1.0') && !!find(section, '就绪') &&
      !!find(section, '离线') && !!find(section, 'TRIFOLD_AGY_BIN') && !!find(section, 'TRIFOLD_CURSOR_BIN'), 'missing ready version or offline install hint');
    const path = $(section + ' [title$="/codex"]');
    check(visible(path) && path.scrollWidth > path.clientWidth && getComputedStyle(path).textOverflow === 'ellipsis',
      'long Codex binary path should be truncated with a full title');
    await click(refresh);
    await audit('harnesses refreshed', () => !!$(refresh + ':enabled') && !!find(section, '2.0') &&
      !find(section, '离线') && !!find('.tf-toast', 'AGY 就绪'));
    checkDiagnostics();
    check(!$(dialog + ' [aria-label="默认思考强度"]'), 'the harness tab should not show run settings');
    await click(dialog + ' [aria-label="关闭窗口"]');
    await openSidebar();
    check(!!find(summaryBar, 'Codex · AGY +3') && !!find(summaryBar, '5/5'),
      `expected refreshed harness summary showing Codex · AGY +3 and 5/5, got ${$(summaryBar)?.textContent}`);
    await click('.tf-sidebar button[aria-label="打开设置"]');
    const inputSelector = dialog + ' input[aria-label="Agent 自动派生上限"]';
    const permGroup = dialog + ' [aria-label="执行权限"]';
    await audit('settings modal', () => !!$(dialog + ' .tf-modal') && !!$(dialog + ' [aria-label="默认思考强度"]') &&
      !!$(permGroup) && find(permGroup + ' button', '工作区沙盒')?.getAttribute('aria-pressed') === 'true' &&
      $(inputSelector)?.value === '20' && !!find(dialog, '已派生 1 / 20') &&
      !!find(dialog + ' [aria-label="默认思考强度"] button', 'max') && !!find(dialog, '实际强度'));
    const defaults = dialog + ' [aria-label="默认执行器"]';
    check($(defaults)?.value === 'codex', 'default harness should not follow alphabetical order');
    choose(defaults, 'cursor');
    await audit('default harness changed', () => $(defaults + ':enabled')?.value === 'cursor' &&
      !!find(summaryBar, 'Cursor · AGY +3') && $('.tf-command-form select').value === 'cursor');
    await click(dialog + ' [aria-label="关闭窗口"]');
    await closeSidebar();
    await click('.tf-commandbar-wrap button', '新建点');
    await audit('custom default for creation', () => $('#cp-harness')?.value === 'cursor');
    await click(modal + ' button', '取消');
    await openSidebar();
    await click('.tf-sidebar button[aria-label="打开设置"]');
    choose(defaults, 'codex');
    await audit('default harness restored', () => $(defaults + ':enabled')?.value === 'codex' &&
      $('.tf-command-form select').value === 'codex');
    const modelRows = all(dialog + ' .tf-settings-model-row');
    check(modelRows.map(row => row.firstElementChild.textContent).join(',') === 'AGY,Claude,Codex,Cursor,DSH' &&
      !!$(dialog + ' [aria-label="DSH 默认模型"]:disabled') &&
      !!find(dialog + ' .tf-settings-model-row', '由 dsh 配置') &&
      modelRows[0].textContent.endsWith('max') && modelRows[2].textContent.endsWith('medium') && !$(section) &&
      modelRows.every((row, index) => !index || row.getBoundingClientRect().top >= modelRows[index - 1].getBoundingClientRect().bottom),
      'each harness should have its own model row in alphabetical order with the effort it really uses');
    await click(permGroup + ' button', '完全权限');
    await audit('permission mode full-access', () =>
      find(permGroup + ' button', '完全权限')?.getAttribute('aria-pressed') === 'true' &&
      !!find(dialog, 'full-access') && $(dialog).innerText.includes('跳过沙盒'));
    checkDiagnostics([dialog + ' section[aria-label="全局默认配置"]', permGroup]);
    await click(permGroup + ' button', '工作区沙盒');
    await audit('permission mode workspace-write', () =>
      find(permGroup + ' button', '工作区沙盒')?.getAttribute('aria-pressed') === 'true' &&
      !!find(dialog, 'workspace-write'));
    const input = $(inputSelector);
    input.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
    await audit('wheel quota', () => $(inputSelector)?.value === '21' && !!find(dialog, '已派生 1 / 21'));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '199');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await audit('typed quota', () => !input.disabled && $(inputSelector)?.value === '199' && !!find(dialog, '已派生 1 / 199'));
    await click(dialog + ' button[aria-label="增加自动派生上限"]');
    await audit('stepped quota', () => !input.disabled && $(inputSelector)?.value === '200' &&
      !!find(dialog, '已派生 1 / 200') && $(dialog + ' button[aria-label="增加自动派生上限"]')?.disabled);
    await click(dialog + ' [aria-label="关闭窗口"]');
    await audit('settings closed', () => !$(dialog));
    await closeSidebar();
  }

  scenarios.set('spawn lineage', async () => {
    const card = find('.tf-node-card', fixture.spawned.title);
    const badge = card.querySelector('.tf-badge-spawned');
    const bounds = card.getBoundingClientRect();
    const rect = badge?.getBoundingClientRect();
    check(visible(badge) && badge.textContent === '自动派生' && all('.tf-badge-spawned').length === 1 &&
      getComputedStyle(badge).whiteSpace === 'nowrap' && rect.left >= bounds.left && rect.right <= bounds.right &&
      rect.top >= bounds.top && rect.bottom <= bounds.bottom &&
      card.scrollWidth <= card.clientWidth + 1 && card.scrollHeight <= card.clientHeight + 1,
      `.tf-badge-spawned rect=${JSON.stringify(rect)}, card=${JSON.stringify(bounds)}`);
    const transformBefore = $('.tf-canvas-viewport > div')?.style.transform;
    await drawer(fixture.spawned);
    const afterOpen = card.getBoundingClientRect();
    const transformAfterOpen = $('.tf-canvas-viewport > div')?.style.transform;
    check(transformBefore === transformAfterOpen &&
      Math.abs(afterOpen.left - bounds.left) <= 0.5 && Math.abs(afterOpen.top - bounds.top) <= 0.5,
      `clicking a card jumped the canvas: before=${transformBefore} (${bounds.left},${bounds.top}), after=${transformAfterOpen} (${afterOpen.left},${afterOpen.top})`);
    await click('.tf-spawn-lineage button', fixture.rich.title);
    await audit('lineage parent', () => drawerShows(fixture.rich) && !!find('.tf-drawer [aria-selected="true"]', '详情'));
    await click('.tf-drawer [role="tab"]', 'Session');
    await click('.tf-event-row', 'Agent 派生新节点');
    await audit('spawn event', () => !!find('.tf-event-actions button', fixture.spawned.title));
    await click('.tf-event-actions button', fixture.spawned.title);
    await audit('spawn event target', () => drawerShows(fixture.spawned) && !!$('.tf-spawn-lineage button'));
    await closeDrawer();
    await audit('drawer closed without jump', () => !$('.tf-drawer'));
    const afterClose = card.getBoundingClientRect();
    const transformAfterClose = $('.tf-canvas-viewport > div')?.style.transform;
    check(transformBefore === transformAfterClose &&
      Math.abs(afterClose.left - bounds.left) <= 0.5 && Math.abs(afterClose.top - bounds.top) <= 0.5,
      `closing drawer jumped the canvas: before=${transformBefore} (${bounds.left},${bounds.top}), after=${transformAfterClose} (${afterClose.left},${afterClose.top})`);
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
    await closeDrawer();
  });
  scenarios.set('stale', async () => {
    await drawer(fixture.stale);
    check(!!find('.tf-drawer', '已过期：Exposure limits changed'), '.tf-drawer: missing stale reason');
    await closeDrawer();
  });
  scenarios.set('drawer controls', async () => {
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
    for (const point of [fixture.session, fixture.stale]) {
      await drawer(point);
      try {
        for (const lang of ['zh-CN', 'en']) {
          choose('.tf-language', lang);
          await audit('drawer controls ' + lang, () => document.documentElement.lang === lang);
          const model = $('.tf-point-model');
          checkFit(model, model.selectedOptions);
          checkFit($('.tf-drawer select[aria-label="切换执行器"], .tf-drawer select[aria-label="Switch harness"]'));
          checkFit($('.tf-drawer select[aria-label="下次运行模式"], .tf-drawer select[aria-label="Next run mode"]'));
          checkFit($('.tf-drawer select[aria-label="关联方向"], .tf-drawer select[aria-label="Link direction"]'));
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
    choose('.tf-drawer .tf-point-effort', '');
    await audit('point effort reset', () => $('.tf-drawer .tf-point-effort')?.value === '');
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
        return Response.json({ staledPointIds: [] });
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
      await audit('live rerun', () => !!find(actions + ':enabled', '停止'));
      phase = 'committed';
      await refresh();
      await audit('committed before exit', () => !!find('.tf-node-card[data-status="done"]', fixture.session.title));
      check(!find(actions, '停止') && !find(actions + ':enabled', '重跑'), 'committed point still offers Stop or rerun');
      await click('.tf-topbar [role="tab"]', '列表');
      check(!find('tbody tr', fixture.session.title).textContent.includes('停止'), 'list still offers Stop');
      await click('.tf-topbar [role="tab"]', '图谱');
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

  scenarios.set('human gate', async () => {
    await drawer(fixture.gate);
    const decision = '.tf-drawer form:has(textarea[placeholder="输入决策答复…"])';
    check(!!find(decision, 'Approve the revised risk budget?') && !!find(decision + ' button', 'Revise'),
      '.tf-drawer: missing question or option');
    await click(decision + ' button', 'Approve');
    await audit('decision selected', () => $(decision + ' textarea')?.value === 'Approve');
    const run = $('.tf-point-actions button[aria-label="重跑"]');
    check(!run.classList.contains('tf-btn-primary') &&
      $(decision + ' button[type="submit"].tf-btn-primary')?.textContent === '确认并继续执行',
      'answering a worker question should prioritize continuing the worker');
    const { fetch, confirm } = window;
    const requests = [];
    let warning = '';
    let live = false;
    let savedPrompt;
    window.confirm = text => { warning = text; return false; };
    window.fetch = async (url, init) => {
      if (init?.method === 'PATCH' && url.endsWith('/points/' + fixture.gate.id)) {
        savedPrompt = JSON.parse(init.body).prompt;
        return Response.json({ staledPointIds: [] });
      }
      if (savedPrompt && url.endsWith('/graph')) {
        const graph = await (await fetch(url, init)).json();
        const p = graph.points.find(p => p.id === fixture.gate.id);
        Object.assign(p, { prompt: savedPrompt, version: p.version + 1, questionId: 'q_edited' });
        return Response.json(graph);
      }
      if (live && /\/graph$/.test(url)) {
        const graph = await (await fetch(url, init)).json();
        const point = graph.points.find(p => p.id === fixture.gate.id);
        point.activeRunId = point.lastRunId;
        graph.liveRunIds.push(point.activeRunId);
        return Response.json(graph);
      }
      if (!/\/(answer|run|stop)$/.test(url)) return fetch(url, init);
      live = requests.length === 2 && url.endsWith('/answer');
      requests.push({ url, ...JSON.parse(init.body ?? '{}') });
      return Response.json({ point: { status: 'done' }, staledPointIds: [] });
    };
    try {
      run.click();
      await frame();
      check(run.disabled && !warning && !requests.length && $(decision + ' textarea').value === 'Approve',
        'direct Run must not bypass the decision');
      setVal($('#drawer-prompt'), 'Unsaved changes');
      await wait(() => !!find(decision, '请先撤销'), 'explain dirty prompt');
      check(all(decision + ' button').every(button => button.disabled), 'do not save edited instructions with an answer');
      await click('.tf-drawer button', '撤销');
      await wait(() => !$(decision + ' button[type="submit"]').disabled, 'decision enabled after undo');
      $(decision).requestSubmit();
      await wait(() => !$(decision + ' textarea').value, 'decision submitted');
      await click(decision + ' button', 'Revise');
      await click(decision + ' button[type="button"]', '只保存并结束本步');
      await wait(() => !$(decision + ' textarea').value, 'explicit save only');
      check(!!find('.tf-toast', '请手动运行就绪步骤'), 'explain manual dispatch when auto-advance is off');
      check(requests.length === 2 && requests.every(r => r.url === `/api/points/${fixture.gate.id}/answer` && r.questionId === fixture.questionId) &&
        requests[0].answer === 'Approve' && requests[0].rerunPoint === true &&
        requests[1].answer === 'Revise' && requests[1].rerunPoint === false,
        'unexpected decision requests: ' + JSON.stringify(requests));
      await click(decision + ' button', 'Revise');
      $(decision).requestSubmit();
      await audit('live gate', () => !!find('.tf-point-actions button:enabled', '停止'));
      await click(decision + ' button', 'Approve');
      check($(decision + ' button[type="submit"]').disabled &&
        !!find(decision, '请等当前运行结束'), 'do not start a second run while the worker exits');
      await click('.tf-point-actions button', '停止');
      await wait(() => !!find('.tf-point-actions button:disabled', '重跑') && !$(decision + ' button[type="submit"]').disabled, 'stopped gate');
      check(!$(decision + ' button[type="submit"]').disabled &&
        $(decision + ' textarea').value === 'Approve', 'enable continuation without losing the draft after exit');
      check(requests[2]?.url === `/api/points/${fixture.gate.id}/answer` && requests[2].rerunPoint &&
        requests[3]?.url === `/api/points/${fixture.gate.id}/stop`, 'answer-and-continue or stop failed');
      setVal($(decision + ' textarea'), 'Deploy after checking');
      setVal($('#drawer-prompt'), 'Changed instructions');
      await click('.tf-drawer section button', '保存');
      await wait(() => savedPrompt && !find('.tf-drawer button', '撤销'), 'prompt saved');
      check($(decision + ' textarea').value === 'Deploy after checking', 'saving the prompt discarded a decision draft');
      check(!!find(decision, '拍板依据已变化') && $(decision + ' button[type="submit"]').disabled,
        'draft must be reviewed against the changed context');
      await click(decision + ' button', '已重新核对');
      $(decision).requestSubmit();
      await wait(() => requests.length === 5, 'reviewed submission');
      check(requests[4].questionId === 'q_edited' && requests[4].answer === 'Deploy after checking',
        'wrong question after reviewing a draft');
    } finally { Object.assign(window, { fetch, confirm }); }
    await closeDrawer();
  });

  scenarios.set('native resume commands', async () => {
    await drawer(fixture.session);
    await click('.tf-drawer [role="tab"]', 'Session');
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
    await click('.tf-drawer [role="tab"]', 'Session');
    const rows = () => all('.tf-event-row').length;
    // Index intentionally excludes tool_result. Only the full trace contains the last row.
    await audit('session index', () => rows() === 200 && !!find('.tf-timeline', '200 / 204'));
    check(!!find('.tf-run-telemetry span[title*="当前已加载的时间线事件"]', '报错 1 次') &&
      !find('.tf-run-telemetry span', '工具'), 'Timeline errors must be scoped and visible without tool calls');
    await click('.tf-timeline-tools button', '全部轨迹');
    const more = '加载全部（剩余 5 条）';
    await audit('session first page', () => rows() === 200 && !!find('.tf-timeline button', more));
    await click('.tf-timeline button', more);
    await audit('session all', () => rows() === 205);
    await click('.tf-event-row', 'Simulation output');
    const body = '.tf-event-body';
    await audit('full tool result', () => $(body + ' pre')?.textContent.length === fixture.size);
    check(all('.tf-event-row[aria-expanded="true"]').length === 1, 'Expected one expanded .tf-event-row');
    await click(body + ' button', '原始 JSON');
    await audit('raw JSON', () => !!$(body + ' button[aria-pressed="true"]') && !!$(body + ' pre'));
    const event = JSON.parse($(body + ' pre').textContent);
    check(event.index === 204 && event.kind === 'tool_result' && event.raw?.bytes === fixture.size &&
      event.text === 'x'.repeat(fixture.size), `${body} pre: incomplete raw tool result`);
    await closeDrawer();
  });

  scenarios.set('session continuation', async () => {
    await drawer(fixture.session);
    await click('.tf-drawer [role="tab"]', 'Session');
    const anchor = '.tf-resume-anchor';
    await audit('resume anchor', () => visible($(anchor)) && !!find('.tf-timeline', '200 / 204'));
    const bar = $(anchor);
    const rect = bar.getBoundingClientRect();
    const panel = $('.tf-session').getBoundingClientRect();
    const label = $(anchor + ' .tf-clamp-1');
    const button = find(anchor + ' button', '查看前序轨迹');
    check(label?.textContent === `承接自中断运行 ${fixture.priorRunId} · 同一会话 fixture-…`,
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

    // Replies-only mode ("只看回复") shows user + message dialogue as readable Markdown cards.
    await click('.tf-timeline-tools button', '只看回复');
    await audit('replies view', () => all('.tf-reply-card').length === 2 &&
      !!$('.tf-reply-card[data-role="user"]') &&
      !!$('.tf-reply-card[data-role="assistant"] .tf-md strong') &&
      !!find('.tf-timeline', '已展示 2 / 2 条对话'));
    const expandBtn = find('.tf-reply-card[data-role="assistant"] button', '展开全文');
    check(!!expandBtn, 'Expected 展开全文 button for long reply');
    await click('.tf-reply-card[data-role="assistant"] button', '展开全文');
    await audit('reply expanded', () => !find('.tf-reply-card[data-role="assistant"] button', '展开全文') &&
      ($('.tf-reply-card[data-role="assistant"] .tf-md')?.textContent?.length ?? 0) > 4200);
    await click('.tf-reply-card[data-role="assistant"] button', '原始 JSON');
    await audit('reply raw JSON', () => !!$('.tf-reply-card[data-role="assistant"] pre') &&
      $('.tf-reply-card[data-role="assistant"] pre').textContent.includes('"checkpoint"'));
    await click('.tf-reply-card[data-role="assistant"] button', '返回正文');
    await audit('reply back to markdown', () => !$('.tf-reply-card[data-role="assistant"] pre') &&
      !!$('.tf-reply-card[data-role="assistant"] .tf-md strong'));
    await closeDrawer();

    // Empty replies state offers one-click switch back to 关键步骤.
    await drawer(fixture.rich);
    await click('.tf-drawer [role="tab"]', 'Session');
    await click('.tf-timeline-tools button', '只看回复');
    await audit('replies empty state', () => !!find('.tf-reply-empty', '本次运行暂无文本回复') &&
      !!find('.tf-reply-empty button', '查看关键步骤'));
    await click('.tf-reply-empty button', '查看关键步骤');
    await audit('switch back to key steps', () => !!find('.tf-event-row', 'Agent 派生新节点'));
    await closeDrawer();
  });

  const view = name => click('.tf-topbar [role="tab"]', name);
  scenarios.set('task archive', async () => {
    const archive = 'button[aria-label="归档命题「Release checks」"]';
    const restore = 'button[aria-label="恢复命题「Release checks」"]';
    const badge = '来自已归档命题 · 1';
    const confirm = window.confirm;
    let warning = '';
    try {
      window.confirm = text => { warning = text; return false; };
      await click(archive);
      check(warning.includes('未完成') && cards() === fixture.count, 'cancel must preserve unfinished task');
      window.confirm = () => true;
      await click(archive);
      await audit('collapsed task', () => !!find('summary', '已归档命题 (1)') &&
        !find('.tf-node-card', fixture.gate.title) && !!find('button', badge));
      await click('button', badge);
      await audit('archived input', () => drawerShows(fixture.gate));
      const upOpts = all('.tf-drawer select[aria-label="选择前置探索点"] option').map(o => o.textContent);
      check(upOpts.includes(fixture.rich.title) && !upOpts.includes(fixture.session.title),
        'drawer upstream picker showed archived point: ' + JSON.stringify(upOpts));
      choose('.tf-drawer select[aria-label="关联方向"]', 'downstream');
      await wait(() => !!$('.tf-drawer select[aria-label="选择下游探索点"]'), 'drawer downstream picker');
      const downOpts = all('.tf-drawer select[aria-label="选择下游探索点"] option').map(o => o.textContent);
      check(downOpts.includes(fixture.rich.title) && !downOpts.includes(fixture.session.title),
        'drawer downstream picker showed archived point: ' + JSON.stringify(downOpts));
      await click('.tf-drawer button[aria-label="续接新探索点"]');
      const contModal = '[role="dialog"][aria-label="续接探索点"]';
      await wait(() => !!$(contModal + ' .tf-modal'), 'continue archived point modal');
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
      await wait(() => !!$(createModal + ' .tf-modal'), 'create point modal');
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
      await click('summary', '已归档命题 (1)');
      await click(restore);
      await audit('restored list', () => !!find('tbody tr', fixture.gate.title) && !find('button', badge));
      await click(archive);
      await audit('archive from list', () => !!find('button', badge));
      await view('图谱');
      await click('button[aria-label="归档命题「Risk analysis」"]');
      await audit('all tasks archived', () => !cards() && !!find('summary', '已归档命题 (2)'));
      await view('列表');
      await view('图谱');
      await click('summary', '已归档命题 (2)');
      await click('button[aria-label="恢复命题「Risk analysis」"]');
      await audit('one lane restored', () => !!find('button', badge));
      await click(restore);
      await audit('restored canvas', () => cards() === fixture.count && !find('summary', '已归档命题'));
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
      check(find('.tf-workspace-body button', '待拍板')?.textContent === '待拍板3', 'list should count only due gates');
      await click('.tf-workspace-body button', '待拍板');
      await audit('due gates', () => all(rows).length === 3 && !find(rows, 'Keep monitoring?'));
      await click('.tf-workspace-body button', '全部');
      await wait(() => all(rows).length === fixture.count, 'all points');
      warning = '';
      find(rows, fixture.gate.title).querySelector('button').click();
      await frame();
      check(!warning && !runs.length && find(rows, fixture.gate.title).querySelector('button').disabled,
        'list Run must not bypass a human decision');
      await expectRun(find(rows, fixture.spawned.title).querySelector('button'), fixture.spawned, 'auto');
      await view('待拍板');
      const failed = 'section[aria-label="执行失败"]';
      const stale = 'section[aria-label="受上游更新影响的过期点"]';
      await audit('inbox', () => !!$(failed));
      resume(failed);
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
    const button = '.tf-commandbar-wrap button';
    const notice = '.tf-commandbar-wrap [role="status"]';
    check(!$(notice), 'pause notice shown while auto-advance is off');
    await click(button, '自动推进');
    await audit('auto-advance paused', () => !!find(notice, '2 个点执行失败') && !find(notice, '待拍板'));
    await click('.tf-planner-toggle');
    await reachable($(notice + ' button'));
    await click(notice + ' button', '去处理');
    await audit('paused in inbox', () => !!$('section[aria-label="执行失败"]'));
    check([fixture.failed, fixture.interrupted].some(drawerShows), 'pause action must open a failed point');
    if ($('.tf-drawer')) await closeDrawer();
    check(!!find(notice, '自动推进已暂停') && !find(notice + ' button', '去处理'), 'redundant inbox action');
    await view('图谱');
    await click('.tf-planner-toggle');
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
    check(find('.tf-topbar [role="tab"]', '待拍板')?.textContent === '待拍板7', 'badge should count three due gates, two stale and two failed points');
    await drawer({ title: 'Monitor' });
    await audit('future gate drawer', () => !!find('.tf-drawer', '等待前置完成：Publish'));
    check(!$('.tf-drawer textarea[placeholder="输入决策答复…"]'), 'future gate offers an answer');
    check(!find('.tf-point-actions button', '运行'), 'future gate offers a run');
    await closeDrawer();
    await view('待拍板');
    await wait(() => $('section[aria-label="待人工拍板"]'), 'decisions');
    check(all('section[aria-label="待人工拍板"] form').length === 3 && !find('.tf-workspace-body form', 'Keep monitoring?'),
      'Review should list only the gates that are due');
    await view('全局');
    await wait(() => !!find('form', 'Approve the revised risk budget?'), 'global worker question');
    check(!find('form', 'Keep monitoring?'), 'global inbox must hide the future decision');
    await view('图谱');
    await wait(() => cards() === fixture.count, 'graph');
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
      check(zoom() >= 85, `global jump zoom=${zoom()}% for ${title} (expected >=85%)`);
      check(
        cRect.left >= vRect.left - 1 && cRect.right <= visibleRight + 1
          && cRect.top >= vRect.top - 1 && cRect.bottom <= vRect.bottom + 1,
        `global jump card "${title}" out of unobstructed canvas: card=[${Math.round(cRect.left)}..${Math.round(cRect.right)}, ${Math.round(cRect.top)}..${Math.round(cRect.bottom)}], visible=[${Math.round(vRect.left)}..${Math.round(visibleRight)}, ${Math.round(vRect.top)}..${Math.round(vRect.bottom)}]`,
      );
    };

    // Pan the current Goal far off-screen first so the saved viewport would hide a jumped node if not re-fit.
    $('.tf-canvas-viewport')?.dispatchEvent(new WheelEvent('wheel', { deltaX: -900, deltaY: -700 }));
    await frame();

    await view('全局');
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
      ]);
      await wait(() =>
        !!find('.tf-global-row[data-status="done"]', 'Publish simulation verdict')
        && !find('.tf-global-row[data-status="done"]', fixture.session.title)
        && !!find('.tf-global-row[data-status="done"]', 'Release notes drafted'),
      'downstream completion supersedes upstream and done-only goal appears in global inbox');
      const goalHeaders = all('.tf-global-inbox section > h3').map(el => el.textContent?.trim());
      check(
        goalHeaders.indexOf('Portfolio risk review') < goalHeaders.indexOf(fixture.target.title),
        `active goal must precede completion-only goal: ${JSON.stringify(goalHeaders)}`,
      );
      await click('.tf-global-row[data-status="done"]', 'Publish simulation verdict');
      await wait(() => !!find('.tf-drawer', 'Simulation verdict published cleanly.'), 'clicking done row opens its drawer');
      await checkJumpedCardVisible('Publish simulation verdict');
      await closeDrawer();

      // Cross-Goal jump from global inbox must also land cleanly inside the unobstructed canvas.
      await view('全局');
      await wait(() => !!find('.tf-global-row[data-status="done"]', 'Release notes drafted'), 'global inbox reloaded for cross-goal jump');
      await click('.tf-global-row[data-status="done"]', 'Release notes drafted');
      await wait(() => !!find('.tf-drawer', 'Release notes ready for review.'), 'clicking cross-goal row opens its drawer');
      await checkJumpedCardVisible('Release notes drafted');
      await closeDrawer();
      await goal('Portfolio risk review');
    } finally {
      await Promise.all([
        fetch(`/api/points/${nextId}`, { method: 'DELETE' }),
        fetch(`/api/points/${targetDoneId}`, { method: 'DELETE' }),
      ]);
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
      await view('待拍板');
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
    const submit = async (form, button) => {
      const input = $(form + ' textarea, ' + form + ' input:not([type="radio"])');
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
        $(form).textContent.includes('没有后续步骤'), 'planned leaf should explain the end of this branch');
      const input = await submit(form, '确认决定');
      await wait(() => input.value === '', 'saved answer cleared');
      check(!!find('.tf-toast', '本分支已结束'), 'saved leaf should not promise future work');
      check(asked === 1 && answers.length === 1 && answers[0].rerunPoint === false,
        `saving only should not warn: asked=${asked}, answers=${JSON.stringify(answers)}`);
      await closeDrawer();
      await view('待拍板');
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
      await wait(() => !planned.querySelector('textarea').value, 'planned inbox decision');
      check(!!find('.tf-toast', '本步的输入已变更'), 'an answer to changed inputs must say that later steps stay blocked');
      const worker = find('form', 'Approve the revised risk budget?');
      check(worker.querySelector('button[type="submit"].tf-btn-primary')?.textContent === '确认并继续执行',
        'inbox worker question should prioritize continuation');
      setVal(worker.querySelector('textarea'), 'Proceed');
      await frame();
      worker.requestSubmit();
      await wait(() => !worker.querySelector('textarea').value, 'worker inbox decision');
      check(asked === 2 && runs === 0 && answers.length === 3 && answers.every(a => a.questionId) &&
        answers[1].rerunPoint === false && answers[2].rerunPoint === true,
        'unexpected inbox decision requests: ' + JSON.stringify(answers));
      await view('图谱');
      await wait(() => cards() === fixture.count, 'graph');
    } finally { Object.assign(window, { confirm, fetch }); }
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
    const preview = '[aria-label="图谱改动预览"]';
    const main = $(nav + ' button[aria-current="true"]').title;
    try {
      const input = $('.tf-command-form input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Split');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await click('.tf-command-form button', '生成改动预览');
      await goal(fixture.target.title);
      reply.resolve(Response.json({
        summary: 'Split', plannerHarness: 'codex', applied: false, staledPointIds: [], createdPointIds: [],
        ops: [{ op: 'create_task', title: 'Planned task' }], previewId: 'v_1',
      }));
      await audit('preview ready elsewhere', () => !!find('.tf-toast', '切回该目标查看'));
      check(!$(preview), 'preview leaked into another goal');
      await goal(main);
      await audit('preview restored', () => !!find(preview, 'Planned task') && cards() === fixture.count);
      await click('.tf-planner-toggle');
      await reachable($(preview + ' .tf-btn-primary'));
      await reachable(find(preview + ' button', '取消'));
      await click('.tf-planner-toggle');
      await click(preview + ' button', '应用改动');
      await audit('preview checked again', () => !!find(preview, '应用后有 1 个已完成的步骤') && !!find('.tf-toast', '图已变化'));
      check($('.tf-command-form input').value === 'Split', 'a refused plan lost its instruction');
      recheck = { error: 'Operation 1 (add_edge): Duplicate edge' };
      await click(preview + ' button', '应用改动');
      await audit('plan no longer fits', () => !!find(preview, 'Duplicate edge') && !!find(preview + ' button:enabled', '重新检查'));
      // Fixing the graph makes the paid plan usable again. No second planner call.
      recheck = { staledPointIds: [], previewId: 'v_3' };
      await click(preview + ' button', '重新检查');
      await wait(() => !find(preview, 'Duplicate edge') && find(preview + ' button:enabled', '应用改动'), 'plan fits again');
      await click(preview + ' button', '应用改动');
      await wait(() => !$(preview), 'preview applied');
      check(JSON.stringify(applied) === JSON.stringify(['v_1', 'v_2', 'v_3'].map(id => ['/api/goals/' + fixture.session.goalId + '/apply-patch', id])),
        'wrong preview destination or ID: ' + applied);
      check($('.tf-command-form input').value === '', 'an applied plan kept its instruction');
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
    check($(md + ' code[title="./src/risk.rs"]')?.textContent === 'risk.rs' && !$(md + ' a'),
      `${md}: relative link must be a code chip`);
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
    const planner = '.tf-planner-toggle';
    const bar = '.tf-commandbar-wrap';
    const sidebar = '.tf-sidebar-toggle';
    const transform = () => $('.tf-canvas-viewport > div').style.transform;
    const initial = transform();
    const input = $('.tf-command-form input');
    setVal(input, 'Keep this unsubmitted draft');
    choose('.tf-command-form select', 'claude');
    await frame();
    async function split(name, button) {
      await audit(name, () => !!$('.tf-drawer'));
      const panel = $('.tf-workspace-body').firstElementChild;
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
          const expanded = $(bar).offsetHeight;
          await reachable($(planner));
          await click(planner);
          const collapsed = $(bar).offsetHeight;
          check(!visible(input) && $(planner).getAttribute('aria-expanded') === 'false' &&
            transform() === initial, 'planner collapse hid the wrong controls or moved canvas');
          if (mobile) check(expanded - collapsed >= 70, `planner height ${expanded} → ${collapsed}`);
          for (const button of all('.tf-graph-actions button:not(:disabled)')) await reachable(button);
          const tabs = all('.tf-topbar [role="tab"]');
          for (const tab of tabs) await reachable(tab);
          const title = $('.tf-goal-title span').offsetWidth;
          check(!$('.tf-topbar-heading .tf-goal-usage') && !$('.tf-topbar-heading .tf-goal-cwd') &&
            !$('.tf-topbar-heading > button[aria-label="目标背景"]'),
            'topbar should keep background, directory and token details inside the goal popover');
          if (mobile) check(title >= 140, `phone title ${title}px`);
          const info = $('.tf-topbar [popovertarget]');
          if (info) {
            await reachable(info);
            info.click();
            await frame();
            const detail = $(':popover-open');
            check(detail?.innerText.includes('Portfolio risk review') && detail.innerText.includes('/workspace/risk') &&
              detail.innerText.includes((1234567).toLocaleString()) && detail.innerText.includes((555555).toLocaleString()) &&
              visible(detail?.querySelector('button[aria-label="目标背景"], button[aria-label="Goal background"]')) &&
              detail.scrollWidth <= detail.clientWidth + 1, 'missing full goal, directory, background or token details');
            info.click();
          } else check(false, 'missing goal details');
          const results = [theme, lang, 'title=' + title, 'planner=' + expanded + '→' + collapsed];
          const close = () => click(lang === 'en' ? '[aria-label="Close point panel"]' : '[aria-label="关闭探索点面板"]');
          if (!mobile) {
            await reachable($(sidebar));
            await click(sidebar);
            check(!visible($(nav)) && transform() === initial && $(sidebar).getAttribute('aria-expanded') === 'false',
              'collapsed sidebar still visible or changed viewport');
            await reachable($(sidebar));
            await click(sidebar);
            check(visible($(nav)) && transform() === initial, 'sidebar did not restore with original viewport');
          }
          tabs[2].click();
          await audit('compact list', () => !!$('tbody tr'));
          const row = find('tbody tr', fixture.session.title);
          row.focus();
          check(document.activeElement === row, 'list row not focusable');
          row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await wait(() => !!$('.tf-drawer'), 'keyboard row open');
          if (mobile) {
            check(!visible(row), 'list actions exposed beneath mobile drawer');
          } else {
            results.push('list=' + await split('list split', row.querySelector('button')));
            await click(sidebar);
            results.push('wide=' + await split('list split', row.querySelector('button')));
            await click(sidebar);
          }
          await close();
          const run = row.querySelector('button');
          await reachable(run);
          check(run.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })),
            'the row intercepted keyboard activation of the run button');
          tabs[1].click();
          await audit('compact inbox', () => !!$('article'));
          const [open, rerun] = all(`article[aria-label="${fixture.stale.title}"] button`);
          await reachable(open);
          open.click();
          await wait(() => !!$('.tf-drawer'), 'inbox drawer open');
          if (mobile) {
            check(!visible(rerun), 'inbox actions exposed beneath mobile drawer');
          } else {
            results.push('inbox=' + await split('inbox split', rerun));
            await reachable($('.tf-inbox-view form button[type="button"]'));
          }
          await close();
          await reachable(rerun);
          tabs[0].click();
          await wait(() => !!cards(), 'return to graph');
          await click(planner);
          check(visible(input) && input.value === 'Keep this unsubmitted draft' &&
            $('.tf-command-form select').value === 'claude' && transform() === initial, 'lost draft, harness or canvas position');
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
      check(rect.height <= 36 && rect.height === initial.height && rect.top === initial.top,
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
      const form = nav + ' form:has(textarea[aria-label="目标背景"])';
      if (!mobile) await click('.tf-sidebar-toggle');
      const info = $('.tf-topbar [popovertarget]');
      check(visible(info), 'missing goal info popover trigger');
      if (!info) return;
      info.click();
      await frame();
      const entry = $('.tf-goal-info:popover-open button[aria-label="目标背景"]');
      check(visible(entry), 'missing goal background action inside goal popover');
      if (!entry) return;
      checkTarget(entry);
      entry.click();
      await audit('topbar background editor', () => !$('.tf-goal-info:popover-open') && !!$(form) && Math.abs($(nav).getBoundingClientRect().left) < 1);
      const input = $(form + ' textarea');
      check(input.value === before.goal.description && document.activeElement === input, 'did not focus original background');
      setVal(input, 'Changed notes');
      await click(form + ' button[type="submit"]');
      await wait(() => warnings.length === 1, 'impact confirmation');
      check(done.length > 0 && warnings[0].includes(done.length + ' 个已完成') && warnings[0].includes('2 个进行中的人工提问') &&
        warnings[0].includes('过期') && !writes.length && input.isConnected && input.value === 'Changed notes',
        'decline lost draft or wrote: ' + warnings[0]);
      await click(form + ' button', '取消');
      await openSidebar();
      await click(action('编辑目标'));
      check($(form + ' textarea').value === before.goal.description && !writes.length, 'cancel wrote the background');
      choose('.tf-language', 'en');
      await frame();
      const editor = nav + ' textarea[aria-label="Goal background"]';
      setVal($(editor), 'Reviewed notes');
      accept = true;
      await click(nav + ' form button[type="submit"]', 'Save');
      await audit('background saved', () => !$(editor) &&
        done.every(p => !!find('.tf-node-card[data-status="stale"]', p.title)));
      check(warnings.length === 2 && warnings[1].includes(String(done.length)) && warnings[1].includes('Open questions: 2') &&
        /stale/i.test(warnings[1]) && writes.length === 1 && writes[0].description === 'Reviewed notes' && Object.keys(writes[0]).length === 1,
        'sidebar bypassed confirmation or wrote unrelated fields: ' + JSON.stringify({ warnings, writes }));
      await click(action('Edit goal'));
      await click(nav + ' form button[type="submit"]', 'Save');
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
    await click(nav + ' button', '导入本地会话');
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
    const expected = first === renamed ? ['Design the alpha pipeline', 'Verify the alpha pipeline'] : ['Review beta'];
    await click('.tf-import-footer button', '确认创建 2 个 Goal（共 3 个点）');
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
    const form = nav + ' section[aria-label="目标列表"] form';
    await click(form + ' [role="tab"]', '本地目录');
    setVal($(form + ' input[placeholder="目标标题（必填）"]'), 'Weekly update');
    const cwd = $(form + ' input[placeholder="工作目录（必填）"]');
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
    await click('.tf-topbar [popovertarget]');
    await frame();
    checkTarget($('.tf-goal-info:popover-open button[aria-label="Goal background"]'));
    await click('.tf-topbar [popovertarget]');
    await frame();
    checkTarget(find('.tf-lane button', 'Write the first step'));
    await click('.tf-lane button', 'Write the first step');
    await audit('first step form', () => !!$('#cp-task'));
    check($('#cp-task').value === task.id && $('#cp-task').selectedOptions[0].text === 'Main task', 'incorrect task in form');
    setVal($('#cp-title'), 'First note');
    await click(modal + ' button[type="submit"]', 'Create point');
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
      await audit('duplicate-only task skipped', () => all('.tf-import-card').length === 1 &&
        !find('.tf-import-assignment', 'Previously imported simulation') && $(submit).innerText.includes('New points: 2'));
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
      check($(task).value === 'Edited history' && body.sessions.length === 3 &&
        !body.sessions.some(s => s.sessionId === 'alpha-test') &&
        body.goals.every(g => g.targetGoalId === before.goal.id) && !JSON.stringify(body.goals).includes('alpha-test'),
        'draft lost on error, invalid target or removed session submitted');
      await click(submit, 'Append');
      await audit('batch appended', () => !$(modal) && !!find('.tf-toast', 'Duplicates skipped: 1'));
      const after = await graph();
      const added = after.points.filter(p => !before.points.some(old => old.id === p.id));
      const follow = added.find(p => p.title === 'Keep');
      const design = added.find(p => p.nativeSessionId === 'alpha-design');
      const existingSim = before.points.find(p => p.nativeSessionId === 'fixture-simulation');
      check(plans === 2 && added.length === 3 && added.some(p => p.nativeSessionId === 'beta-review') &&
        follow?.status === 'pending' && after.edges.some(e => e.fromPointId === design?.id && e.toPointId === follow.id) &&
        after.edges.some(e => e.fromPointId === existingSim?.id && e.toPointId === design?.id) &&
        !after.edges.some(e => e.fromPointId === design?.id && e.toPointId === existingSim?.id) &&
        after.tasks.some(t => t.id === design?.taskId && t.title === 'Edited history') &&
        after.goal.description === before.goal.description && after.goal.cwd === before.goal.cwd,
        'unexpected recovered session, duplicate edge, follow-up, task or goal metadata');
    } finally {
      window.fetch = original;
      choose('.tf-language', 'zh-CN');
    }
  });
  scenarios.set('continuous single import', async () => {
    await goal('Weekly update');
    await openSidebar();
    await click(nav + ' button', '导入本地会话');
    await closeSidebar();
    await click('.tf-import-header button[role="tab"]', '导入到当前目标');
    await click('.tf-import-filters input[type="checkbox"]');
    const search = '.tf-import-search input';
    setVal($(search), 'alpha');
    for (const remaining of [1, 0]) {
      await click('.tf-import-row button:enabled', '导入');
      await audit('continue single import ' + remaining, () => all('.tf-import-row').length === 2 &&
        all('.tf-import-row button:enabled').length === remaining && $(search)?.value === 'alpha');
    }
    await click('.tf-import-footer button', '完成');
    await audit('single imports done', () => !$(modal) && cards() === 3);
  });
  async function run(names) {
    await audit('initial graph', () => cards() === fixture.count && !!$(toggle));
    check(innerWidth === width && innerHeight === height, `unexpected viewport ${innerWidth}x${innerHeight}`);
    for (const name of names) await scenario(name, scenarios.get(name));
    return { problems, states, layout };
  }
  return { names: [...scenarios.keys()], run };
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
  const app = startServer({ host, port: 0, dataDir, seed: false });
  const { server, store, runner } = app;
  // Health discovery must not execute the operator's installed CLIs or read their settings.
  let refreshed = false;
  runner.detectHarnesses = async (settings, opts) => HARNESSES.map(kind => {
    if (opts?.forceRefresh) refreshed = true;
    const oldClaude = kind === 'claude' && !refreshed;
    const available = kind === 'codex' || refreshed || (oldClaude && settings.permissionMode === 'full-access');
    const cliManaged = kind === 'dsh' || kind === 'cursor';
    const version = kind === 'claude' ? (oldClaude ? '2.1.313' : '2.1.314') : kind === 'codex' ? '1.0' : '2.0';
    return {
      kind, available, defaultModel: '', defaultEffort: cliManaged ? 'none' : kind === 'codex' ? 'medium' : 'max',
      efforts: cliManaged ? [] : kind === 'codex' ? ['low', 'medium'] : ['low', 'medium', 'high', 'xhigh', 'max'],
      models: oldClaude ? ['alternate'] : available && !cliManaged ? ['sample'] : [],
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
        assert(current.prompt.startsWith(p.prompt) && current.prompt.endsWith('Complete multiple tasks'));
        assert.equal(current.status, 'done');
      } else assert.deepEqual(current, p, 'Changing language modified the starter');
    }
    assert.equal(store.listRunsForGoal(starter.id).length, 0);
    store.deleteGoal(starter.id);
    const fixture = seed(app);
    // Shown as waiting for an automatic resume until the page stops it.
    runner.getResumingPointIds = () => store.listRunsForPoint(fixture.interrupted.id)[0].status === 'interrupted' ? [fixture.interrupted.id] : [];
    // The remaining scenarios require the Chinese override to survive reload.
    await send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage: 'en-US' });
    await navigate(url);
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: `(${createPageChecks})(${JSON.stringify(fixture)}, ${width}, ${height}).run(${JSON.stringify(selected)})`,
      awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    const { states, problems, layout } = result.value;
    for (const measurement of layout) console.log(`${width}x${height} (panel/drawer/overlap px): ${measurement}`);
    for (const problem of problems) report(problem);
    if (requested.has('settings & auto-spawn quota')) {
      const updated = store.getGoal(fixture.spawned.goalId);
      if (updated?.maxAutoSpawns !== 200 || updated.autoAdvance) {
        report('Auto-spawn quota was not persisted independently of autoAdvance');
      }
    }
    if (requested.has('Markdown and point actions')) {
      const moved = store.getPoint(fixture.rich.id);
      if (moved?.goalId !== fixture.target.id || moved.taskId !== fixture.destination.id) {
        report('Cross-goal move was not persisted in the selected task');
      }
    }
    if (requested.has('organize native sessions')) {
      for (const [title, ids] of [['Alpha history', ['alpha-design', 'alpha-test']], ['beta', ['beta-review']]]) {
        const goals = store.listGoals().filter(goal => goal.title === title);
        const points = goals.flatMap(goal => store.listPoints(goal.id));
        if (goals.length !== 1 || points.length !== ids.length ||
            !ids.every(id => points.some(p => p.nativeSessionId === id && p.conclusion?.summary === 'Completed ' + id))) {
          report(`Unexpected native import for ${title}`);
        }
      }
    }
    console.log(`${width}x${height}: audited ${states.length} states`);
    await navigate('about:blank');
  } finally {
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
    writeFileSync(stub, '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o755 });
    for (const kind of HARNESSES) process.env['TRIFOLD_' + kind.toUpperCase() + '_BIN'] = stub;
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
