// npm run build:web && npm run verify:ui
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HARNESSES } from '../shared/types.ts';
import { ensureStarterGoal } from '../server/src/api/seed.ts';
import { startServer } from '../server/src/index.ts';

const host = '127.0.0.1';
const viewports = [[1440, 900], [1080, 760], [390, 844]];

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
  mkdirSync(sessions, { recursive: true });
  mkdirSync(conversations, { recursive: true });
  writeFileSync(join(conversations, 'metadata.db'), '');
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
      '## Position limits', '| Metric | Value |', '|---|---:|', '| Exposure | 42 |', '',
      'Size \\(q\\) and $x^2$. Replace ~~old~~ rules in [risk.rs](./src/risk.rs).', '',
      '\\[q+B\\le Q\\]', '', '$$a+b=c$$', '', '```text', '\\(not_math\\)', '```',
    ].join('\n')),
  });
  store.updatePoint(stale.id, {
    status: 'stale', staleReason: 'Exposure limits changed', conclusion: conclusion('Previous hedge ratio: 0.8'),
  });
  store.updatePoint(gate.id, {
    status: 'needs_human',
    pendingQuestion: { question: 'Approve the revised risk budget?', options: ['Approve', 'Revise'], askedAt: now },
  });
  let parent = gate;
  for (const title of ['Stress test', 'Rebalance', 'Reconcile', 'Validate', 'Publish', 'Monitor']) {
    parent = point(title, delivery, parent);
  }
  // An untouched gate with unfinished inputs must not count as pausing auto-advance.
  store.updatePoint(parent.id, {
    status: 'needs_human', pendingQuestion: { question: 'Keep monitoring?', options: [], askedAt: now },
  });

  const run = (p, nativeSessionId, mode = 'fresh') => store.createRun({
    goalId: main.id, pointId: p.id, harness: p.harness, mode, model: 'default',
    sessionStrategy: mode === 'resume' ? 'resume_self' : null,
    nativeSessionId, compiledPrompt: p.prompt, eventsPath: join(store.runsDir, p.id, `${mode}.jsonl`),
  });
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

  const prior = run(session, 'fixture-simulation');
  const longReply = '**Checkpoint** ' + 'a'.repeat(4200);
  eventBus.appendSessionEvent(prior.eventsPath, {
    timestamp: now, kind: 'user', title: 'User', text: 'Run simulation and summarize progress',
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
  store.updateRun(trace.id, { status: 'done', endedAt: now });
  store.updatePointRuntime(session.id, {
    status: 'done', lastRunId: trace.id, nativeSessionId: trace.nativeSessionId, conclusion: conclusion('Trials complete'),
  });
  return {
    target, destination, rich, spawned, interrupted, stale, gate, session, priorRunId: prior.id,
    size, count: store.listPoints(main.id).length,
  };
}

async function connect(browser, profile, report) {
  const file = join(profile, 'DevToolsActivePort');
  let url;
  for (let attempt = 0; attempt < 150 && !url; attempt++) {
    if (browser.exitCode !== null || browser.signalCode) {
      throw new Error(`Chrome exited before CDP startup (${browser.signalCode ?? browser.exitCode}). Check CHROME_PATH and host permissions.`);
    }
    if (existsSync(file)) {
      const port = Number(readFileSync(file, 'utf8').split('\n')[0]);
      if (port) {
        const response = await fetch(`http://${host}:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
        url = (await response.json()).find(page => page.type === 'page')?.webSocketDebuggerUrl;
      }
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
    const timer = setTimeout(() => reply.reject(new Error('CDP timeout: ' + method)), 90_000);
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
  async function choose(value, expected) {
    picker.value = value;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(() => document.documentElement.lang === expected);
  }
  await choose('en', 'en');
  if (!$('[aria-label="New goal"]') || !$('.tf-next-step').innerText.includes('Make a choice') ||
      /\p{Script=Han}/u.test($('.tf-main').innerText)) throw new Error('Starter not in English');
  $('.tf-next-step button').click();
  await wait(() => $('.tf-drawer')?.innerText.includes('The future in science fiction'));
  if (/\p{Script=Han}/u.test($('.tf-drawer').innerText) || $('#drawer-prompt').checkVisibility()) {
    throw new Error('Expected a translated starter brief with the original available on request');
  }
  const input = $('.tf-drawer form textarea');
  $('.tf-drawer form button').click();
  await wait(() => input.value === 'The future in science fiction');
  await choose('zh-CN', 'zh-CN');
  if (!$('[aria-label="新建目标"]') || input.value !== 'The future in science fiction' || !input.isConnected) {
    throw new Error('Switching language must preserve the decision draft');
  }
  await choose('auto', browserDefault);
  await choose('en', 'en');
  const save = [...document.querySelectorAll('.tf-drawer form button')].find(b => b.innerText === 'Save decision');
  save.click();
  await wait(() => $('.tf-commandbar-wrap').innerText.includes('Run ready (2)'));
  if (/\p{Script=Han}/u.test($('.tf-main').innerText)) throw new Error('Untranslated starter decision');
  await choose('zh-CN', 'zh-CN');
}

// Runs in the page. Accumulate geometry failures instead of stopping after the first bad control.
async function inspectPage(fixture, width, height) {
  const $ = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const find = (selector, text = '') => all(selector).find(el => el.textContent.includes(text));
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const problems = [];
  const states = [];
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
  function visible(el) {
    if (!el?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0;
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
  const mobile = innerWidth <= 900;
  async function openSidebar() {
    if (!mobile || $(nav).dataset.open === 'true') return;
    await click('[aria-label="打开导航侧边栏"]');
    await wait(() => Math.abs($(nav).getBoundingClientRect().left) < 0.5, 'mobile sidebar open');
  }
  async function closeSidebar() {
    if (!mobile) return;
    if ($(nav).dataset.open === 'true') await click('[aria-label="关闭侧边栏"]');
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
  const toggle = '[aria-label="切换适读视图与全景概览"]';
  function zoom() {
    const card = $('.tf-node-card');
    return Number((100 * card.getBoundingClientRect().width / card.offsetWidth).toFixed(2));
  }
  await scenario('canvas', async () => {
    await audit('initial graph', () => cards() === fixture.count && !!$(toggle));
    check(innerWidth === width && innerHeight === height, `unexpected viewport ${innerWidth}x${innerHeight}`);
    const initial = zoom();
    check(initial >= 85, `canvas zoom=${initial}% (expected >=85%)`);
    await click(toggle);
    await audit('overview');
    check(zoom() < initial, `canvas zoom=${zoom}% after overview, initial=${initial}%`);
    await click(toggle);
    await audit('readable graph');
    check(zoom() >= 85, `canvas zoom=${zoom}% after restoring readable mode`);
  });

  await scenario('canvas position per goal', async () => {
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
    if (zoom() < 85) await click(toggle);
    check(transform() === initial, `manual fit did not restore ${initial}, got ${transform()}`);
  });

  await scenario('goal deletion', async () => {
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

  await scenario('sidebar', async () => {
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

  await scenario('modals', async () => {
    await click('.tf-commandbar-wrap button', '新建点');
    const cp = modal + '[aria-label="新建探索点"]';
    await audit('create point', () => !!$(cp + ' .tf-modal') && !!$(cp + ' #cp-task option[value="__new__"]'));
    choose(cp + ' #cp-harness', 'dsh');
    await audit('DSH profile model', () => !!$(cp + ' [aria-label="模型"]:disabled') && !!find(cp, '由 dsh 配置'));
    choose(cp + ' #cp-task', '__new__');
    await audit('create point new task', () => visible($(cp + ' input[aria-label="新任务名称"]')));
    const setVal = (el, value) => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setVal($(cp + ' input[aria-label="新任务名称"]'), 'Temp lane');
    check(!$(cp + ' #cp-title')?.placeholder.includes('留空') && !$(cp + ' #cp-prompt')?.placeholder.includes('留空'),
      'title/prompt placeholders should stay concise without fallback prose');
    setVal($(cp + ' #cp-title'), 'Temporary check');
    check(!$(cp + ' button[type="submit"]')?.disabled, 'title-only should enable creating a Point without requiring prompt');
    setVal($(cp + ' #cp-title'), '');
    setVal($(cp + ' #cp-prompt'), 'Temporary check\nVerify temporary task lifecycle.');
    check(!$(cp + ' button[type="submit"]')?.disabled, 'prompt-only should enable creating a Point without requiring title');
    await click(cp + ' [role="tab"]', '下游');
    const gateLabel = all(cp + ' label').find(el => el.textContent.includes(fixture.gate.title));
    check(!!gateLabel, 'create point modal should allow choosing a downstream Point');
    gateLabel.click();
    await audit('downstream selected in modal', () => !!find(cp + ' [role="tab"]', '下游 (1)'));
    await click(cp + ' button[type="submit"]', '创建探索点');
    await audit('created point in new task', () => !$(cp) && cards() === fixture.count + 1 &&
      $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：Temporary check' &&
      !!find('.tf-drawer', '下游') && !!find('.tf-drawer', fixture.gate.title));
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
      !!find(contModal, '承接 · Temporary check') && !!find(contModal + ' [role="tab"]', '前置 (1)') &&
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
    await click(action('删除任务 Renamed lane'));
    await click(delConfirm);
    await audit('task deleted', () => !$(action('删除任务 Renamed lane')) && cards() === fixture.count);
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
      (mobile || !!find('.tf-topbar', 'SSH · devbox:/srv/repo')));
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
      await click('.tf-topbar [aria-label="查看 SSH 会话"]');
    }
    await audit('SSH list', () => !!find('.tf-import-row', 'Inspect remote changes'));
    check(!find('.tf-import-row', 'Design the alpha pipeline'), 'local results leaked into SSH tab');
    await click('.tf-import-row button', '预览');
    await audit('SSH preview', () => !!find('.tf-import-scroll', 'Remote answer'));
    await click('.tf-import-footer button', '导入快照');
    await audit('SSH snapshot', () => !$(modal) && !!find('.tf-drawer', 'Remote answer'));
    await closeDrawer();
    await openSidebar();
    await click(action('删除目标'));
    await click('.tf-sidebar section[aria-label="目标列表"] button.tf-btn-danger', '删除');
    await audit('remote ssh goal deleted', () => !$(nav + ' [aria-label="远端 SSH 目标"]') && cards() === fixture.count);
    await click('.tf-sidebar button', '导入本地会话');
    await closeSidebar();
    await click('.tf-import-header button[role="tab"]', '导入到当前目标');
    await audit('import session', () => !!$('#import-target-task') && !!find('.tf-import-row', 'Design the alpha pipeline'));
    check(!!find('.tf-import-filters button', 'DSH'), 'missing local DSH filter');
    check(all('.tf-import-row button:enabled').length === 3, 'expected three unimported single-session actions by default');
    check(!find('.tf-import-row', 'Previously imported simulation'), 'single import should hide already-imported sessions by default');
    check(!find('.tf-import-row', '仅元数据'), 'metadata-only records should not clutter selectable session rows');
    await click('.tf-import-filters input[type="checkbox"]');
    await audit('single show previous imports', () => all('.tf-import-row button:enabled').length === 4 &&
      !!find('.tf-import-row', 'Previously imported simulation'));
    await click('[aria-label="关闭窗口"]');
  });

  const drawerShows = point => $('.tf-drawer')?.getAttribute('aria-label') === '探索点详情：' + point.title;
  async function drawer(point, name = point.title) {
    await click('.tf-node-card', point.title);
    await audit(name, () => drawerShows(point));
  }
  await scenario('settings & auto-spawn quota', async () => {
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
    check(visible($(summaryBar)) && !!find(summaryBar, 'Codex') && !!find(summaryBar, '1/4'),
      `expected single-row harness summary showing Codex and 1/4, got ${$(summaryBar)?.textContent}`);
    await click(summaryBar);
    await audit('local harness diagnostics', () => visible($(refresh)) && !!find(section, '本地执行器'));
    checkDiagnostics();
    check(!!find(section, 'Codex') && !!find(section, '1.0') && !!find(section, '就绪') &&
      !!find(section, '离线') && !!find(section, 'TRIFOLD_AGY_BIN'), 'missing ready version or offline install hint');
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
    check(!!find(summaryBar, 'Codex · AGY +2') && !!find(summaryBar, '4/4'),
      `expected refreshed harness summary showing Codex · AGY +2 and 4/4, got ${$(summaryBar)?.textContent}`);
    await click('.tf-sidebar button[aria-label="打开设置"]');
    const inputSelector = dialog + ' input[aria-label="Agent 自动派生上限"]';
    const permGroup = dialog + ' [aria-label="执行权限"]';
    await audit('settings modal', () => !!$(dialog + ' .tf-modal') && !!$(dialog + ' [aria-label="默认思考强度"]') &&
      !!$(permGroup) && find(permGroup + ' button', '工作区沙盒')?.getAttribute('aria-pressed') === 'true' &&
      $(inputSelector)?.value === '20' && !!find(dialog, '已派生 1 / 20') &&
      !!find(dialog + ' [aria-label="默认思考强度"] button', 'max') && !!find(dialog, '实际强度'));
    const modelRows = all(dialog + ' .tf-settings-model-row');
    check(modelRows.length === 4 && !!$(dialog + ' [aria-label="DSH 默认模型"]:disabled') &&
      !!find(dialog + ' .tf-settings-model-row', '由 dsh 配置') && modelRows[0].textContent.endsWith('medium') && !$(section) &&
      modelRows.every((row, index) => !index || row.getBoundingClientRect().top >= modelRows[index - 1].getBoundingClientRect().bottom),
      'each harness should have its own model row with the effort it really uses');
    await click(permGroup + ' button', '完全权限');
    await audit('permission mode full-access', () =>
      find(permGroup + ' button', '完全权限')?.getAttribute('aria-pressed') === 'true' &&
      !!find(dialog, 'full-access'));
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
  });

  await scenario('spawn lineage', async () => {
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
  await scenario('interrupted', async () => {
    await drawer(fixture.interrupted);
    resume('.tf-drawer');
    check(visible(find('.tf-drawer button', '取消自动续跑')), '.tf-drawer: missing 取消自动续跑 button');
    await closeDrawer();
  });
  await scenario('stale', async () => {
    await drawer(fixture.stale);
    check(!!find('.tf-drawer', '已过期：Exposure limits changed'), '.tf-drawer: missing stale reason');
    await closeDrawer();
  });
  await scenario('human gate', async () => {
    await drawer(fixture.gate);
    const decision = '.tf-drawer form:has(textarea[placeholder="输入决策答复…"])';
    check(!!find(decision, 'Approve the revised risk budget?') && !!find(decision + ' button', 'Revise'),
      '.tf-drawer: missing question or option');
    await click(decision + ' button', 'Approve');
    await audit('decision selected', () => $(decision + ' textarea')?.value === 'Approve');
    await closeDrawer();
  });

  await scenario('session', async () => {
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

  await scenario('session continuation', async () => {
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
  await scenario('views', async () => {
    await view('列表');
    await audit('list', () => all('.tf-workspace-body tbody tr').length === fixture.count);
    await view('待拍板');
    const failed = 'section[aria-label="执行失败"]';
    await audit('inbox', () => !!$(failed));
    resume(failed);
    await view('图谱');
    await wait(() => cards() === fixture.count, 'graph');
  });
  // After the inbox, which still needs the interrupted Run.
  await scenario('cancel automatic resume', async () => {
    await drawer(fixture.interrupted);
    await click('.tf-drawer button', '取消自动续跑');
    await audit('automatic resume cancelled', () => !find('.tf-drawer button', '取消自动续跑') && !find('.tf-drawer button', '从断点续跑'));
    await closeDrawer();
  });

  await scenario('auto-advance pause', async () => {
    const button = '.tf-commandbar-wrap button';
    const notice = '.tf-commandbar-wrap [role="status"]';
    check(!$(notice), 'pause notice shown while auto-advance is off');
    await click(button, '自动推进');
    await audit('auto-advance paused', () => !!find(notice, '1 个点待拍板，1 个点执行失败'));
    await click(button, '自动推进');
    await wait(() => !$(notice), 'pause notice cleared');
  });

  await scenario('unfinished upstream', async () => {
    const { confirm, fetch } = window;
    let asked = '', runs = 0;
    window.confirm = message => { asked = message; return false; };
    window.fetch = (url, init) => { runs += /\/run$/.test(url); return fetch(url, init); };
    try {
      await drawer({ title: 'Stress test' });
      await click('.tf-point-actions button', '运行');
      check(asked.includes(fixture.gate.title) && runs === 0, `expected a declined warning, asked=${asked}, runs=${runs}`);
      await closeDrawer();
    } finally { Object.assign(window, { confirm, fetch }); }
  });

  await scenario('answer with unfinished upstream', async () => {
    const { confirm, fetch } = window;
    const answers = [];
    let asked = 0, runs = 0;
    window.confirm = message => { asked += message.includes('Publish'); return false; };
    window.fetch = (url, init) => {
      runs += /\/run$/.test(url);
      if (!/\/answer$/.test(url)) return fetch(url, init);
      answers.push(JSON.parse(init.body));
      return Promise.resolve(Response.json({ staledPointIds: [] }));
    };
    const submit = async (form, button) => {
      const input = $(form + ' textarea, ' + form + ' input:not([type="radio"])');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, 'Yes');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await click(form + ' button', button);
      return input;
    };
    try {
      await drawer({ title: 'Monitor' });
      const form = '.tf-drawer form:has(button[type="submit"])';
      const input = await submit(form, '确认并继续执行');
      check(asked === 1 && answers.length === 0 && runs === 0,
        `declined drawer answer: asked=${asked}, answers=${answers.length}, runs=${runs}`);
      check(input.value === 'Yes', 'declining should keep the typed answer');
      await submit(form, '确认决定');
      await wait(() => input.value === '', 'saved answer cleared');
      check(asked === 1 && answers.length === 1 && answers[0].rerunPoint === false,
        `saving only should not warn: asked=${asked}, answers=${JSON.stringify(answers)}`);
      await closeDrawer();
      await view('待拍板');
      all('form').find(el => el.textContent.includes('Keep monitoring?')).dataset.test = 'monitor';
      const inboxInput = await submit('form[data-test="monitor"]', '确认并继续执行');
      check(asked === 2 && answers.length === 1 && runs === 0 && inboxInput.value === 'Yes',
        `declined inbox answer: asked=${asked}, answers=${answers.length}, runs=${runs}`);
      await view('图谱');
      await wait(() => cards() === fixture.count, 'graph');
    } finally { Object.assign(window, { confirm, fetch }); }
  });

  await scenario('plan preview after goal switch', async () => {
    const { fetch } = window;
    const reply = Promise.withResolvers();
    window.fetch = (url, init) => /\/plan$/.test(url) ? reply.promise : fetch(url, init);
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
        ops: [{ op: 'create_task', title: 'Planned task' }],
      }));
      await audit('preview ready elsewhere', () => !!find('.tf-toast', '切回该目标查看'));
      check(!$(preview), 'preview leaked into another goal');
      await goal(main);
      await audit('preview restored', () => !!find(preview, 'Planned task') && cards() === fixture.count);
      await click(preview + ' button', '取消');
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
  await scenario('dark theme', async () => {
    await switchTheme('dark');
    await drawer(fixture.rich, 'dark Markdown');
    checkMarkdown();
    await closeDrawer();
    await switchTheme('light');
  });

  await scenario('Markdown and point actions', async () => {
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

    await click('[title="移动到其他目标或任务"]');
    const goals = '[aria-label="移入目标"]';
    const tasks = '[aria-label="移入任务"]';
    await audit('move', () => visible($(goals)) && visible($(tasks)));
    checkToolbar();
    check(!$(bar), `${bar} still present after opening Move`);
    choose(goals, fixture.target.id);
    await wait(() => !!$(`${tasks} option[value="${fixture.destination.id}"]`), 'remote tasks');
    choose(tasks, fixture.destination.id);
    await audit('cross-goal destination', () => $(tasks).value === fixture.destination.id);
    checkToolbar();
    await click('.tf-point-panel button', '确认移动');
    await audit('moved', () => !$('.tf-drawer') && cards() === fixture.count - 1);
    await drawer(fixture.spawned, 'parent moved away');
    check(!!find('.tf-spawn-lineage', '由 Agent 运行自动派生') && !$('.tf-spawn-lineage button'),
      '.tf-spawn-lineage: missing fallback or broken link to parent in another Goal');
    await closeDrawer();
  });
  await scenario('organize native sessions', async () => {
    await openSidebar();
    await audit('import launcher');
    await click(nav + ' button', '导入本地会话');
    await closeSidebar();
    const rows = '.tf-import-row';
    const hidden = '.tf-import-filters input[type="checkbox"]';
    const imported = () => find(rows, 'Previously imported simulation');
    await audit('native groups', () => !!find('.tf-import-scroll', '已自动忽略 1 条仅含元数据的本地记录'));
    check($(hidden)?.checked && !imported(), 'previously imported session should be hidden by default');
    check(all(rows).length === 0, 'directory groups should start collapsed by default');
    await click('.tf-import-filters button', '全部展开');
    await audit('expanded groups', () => all(rows).length === 3);
    check(!find(rows, '仅元数据'), 'metadata-only session should not render as a selectable row');
    for (const [name, count] of [['alpha', 2], ['beta', 1]]) {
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
  return { problems, states };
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
  runner.detectHarnesses = async (_settings, opts) => HARNESSES.map(kind => {
    const available = kind === 'codex' || opts?.forceRefresh === true;
    return {
      kind, available, defaultModel: '', defaultEffort: kind === 'dsh' ? 'none' : kind === 'codex' ? 'medium' : 'max',
      efforts: kind === 'dsh' ? [] : kind === 'codex' ? ['low', 'medium'] : ['low', 'medium', 'high', 'xhigh', 'max'],
      models: available && kind !== 'dsh' ? ['default'] : [],
      binaryPath: available ? join(home, 'local-harness-installation'.repeat(4), 'bin', kind) : null,
      version: available ? (kind === 'codex' ? '1.0' : '2.0') : null,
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
        assert(current.prompt.startsWith(p.prompt) && current.prompt.endsWith('The future in science fiction'));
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
      expression: `(${inspectPage})(${JSON.stringify(fixture)}, ${width}, ${height})`,
      awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    const { states, problems } = result.value;
    for (const problem of problems) report(problem);
    const updated = store.getGoal(fixture.spawned.goalId);
    if (updated?.maxAutoSpawns !== 200 || updated.autoAdvance) {
      report('Auto-spawn quota was not persisted independently of autoAdvance');
    }
    const moved = store.getPoint(fixture.rich.id);
    if (moved?.goalId !== fixture.target.id || moved.taskId !== fixture.destination.id) {
      report('Cross-goal move was not persisted in the selected task');
    }
    for (const [title, ids] of [['Alpha history', ['alpha-design', 'alpha-test']], ['beta', ['beta-review']]]) {
      const goals = store.listGoals().filter(goal => goal.title === title);
      const points = goals.flatMap(goal => store.listPoints(goal.id));
      if (goals.length !== 1 || points.length !== ids.length ||
          !ids.every(id => points.some(p => p.nativeSessionId === id && p.conclusion?.summary === 'Completed ' + id))) {
        report(`Unexpected native import for ${title}`);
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
  const chrome = findChrome();
  const home = mkdtempSync(join(tmpdir(), 'trifold-ui-'));
  const profile = join(home, 'profile');
  process.env.HOME = home;
  process.env.CODEX_HOME = join(home, '.codex');
  process.env.DSH_HOME = join(home, '.dsh');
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
    process.env.TRIFOLD_CODEX_BIN = process.env.TRIFOLD_AGY_BIN = process.env.TRIFOLD_CLAUDE_BIN = process.env.TRIFOLD_DSH_BIN = stub;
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
    page?.ws.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const exited = once(browser, 'exit');
      browser.kill();
      const timer = setTimeout(() => browser.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(timer);
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
  if (failures.size) {
    for (const message of failures) console.error(message);
    throw new Error(`UI verification failed: ${failures.size} distinct findings.`);
  }
  console.log('UI verification passed at all three viewports.');
}

await main();
