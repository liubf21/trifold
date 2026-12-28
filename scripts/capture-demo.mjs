// npm run build:web && node scripts/capture-demo.mjs [--lang en|zh|all] [--target demo|getting-started|all]
// Requires Node 24, Chrome (override with CHROME_PATH) and python3 with Pillow.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../server/src/index.ts';

const root = dirname(import.meta.dirname);
const pythonHome = process.env.HOME; // Preserve user-installed Pillow outside the isolated demo home.
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const host = '127.0.0.1';
const cwd = '/workspace/acme-billing';

const LOCALES = {
  en: {
    code: 'en',
    acceptLanguage: 'en-US',
    files: {
      hero: 'trifold-hero-en.png',
      heroDark: 'trifold-hero-dark-en.png',
      demo: 'trifold-demo-en.gif',
      gettingStarted: 'getting-started-en.png',
      gettingStartedChoice: 'getting-started-choice-en.png',
    },
    ui: {
      summaryRead: 'Summary + on-demand read',
      modelSelectLabel: 'Choose model',
      darkLabel: 'Switch to dark mode',
      lightLabel: 'Switch to light mode',
      sessionTab: 'Session',
      saveBtn: 'Save',
      rerunStale: 'Run ready (incl. 1 stale)',
      closePanel: 'Close point panel',
      makeChoice: 'Make a choice',
      firstOption: 'Complete multiple tasks',
      saveDecision: 'Save decision',
    },
    data: {
      goalTitle: 'Billing v2 rollout',
      goalDesc: 'Move checkout to Billing v2 without duplicate charges or slower payments.',
      taskInvestigate: 'Parallel audits',
      taskShip: 'Release plan',
      auditTitle: 'Audit Stripe webhooks',
      auditPrompt: 'Verify that replayed Stripe events never post a second charge.',
      auditConclusion: [
        '### No duplicate charges in 1,000 retries',
        '- Claim `event.id` and write the ledger entry in one transaction.',
        '- Return `200` on replay. See [stripe.ts:42](server/webhooks/stripe.ts#L42).',
      ].join('\n'),
      auditRevised: '### No duplicate charges after 24h\n- Replayed 1,000 delayed events. Each `event.id` produced one ledger entry.',
      auditAppendChunks: ['\nAlso', ' test', ' delayed', ' retries', ' after', ' 24h.'],
      benchmarkTitle: 'Benchmark checkout',
      benchmarkPrompt: 'Measure checkout p99 under load and verify the retry flow on timeout.',
      benchmarkNote: 'Checkout p99 reached 318 ms, leaving 82 ms of headroom.',
      benchmarkConclusion: [
        '### p99: 318 ms across 12,000 checkouts',
        '- **50 concurrent users** sustained for five minutes.',
        '- Retry reuses the original `PaymentIntent`. All 8 timeout tests passed.',
      ].join('\n'),
      gateTitle: 'Set rollout guardrails',
      gateDecision: 'Canary at 5%. Roll back if p99 exceeds 400 ms.',
      runbookTitle: 'Write migration runbook',
      runbookPrompt: 'Turn both audits and the rollout decision into a release checklist.',
      runbookConclusion: [
        '### Ready for a 5% canary',
        '1. Verify `event.id` deduplication in [stripe.ts:42](server/webhooks/stripe.ts#L42).',
        '2. Enable `billing_v2` for **5%** of customers. Baseline p99: **318 ms**.',
        '3. **Roll back automatically** if checkout `p99 > 400ms`.',
      ].join('\n'),
    },
  },
  zh: {
    code: 'zh',
    acceptLanguage: 'zh-CN',
    files: {
      hero: 'trifold-hero.png',
      heroDark: 'trifold-hero-dark.png',
      demo: 'trifold-demo.gif',
      gettingStarted: 'getting-started.png',
      gettingStartedChoice: 'getting-started-choice.png',
    },
    ui: {
      summaryRead: '摘要 + 按需跨读',
      modelSelectLabel: '选择模型',
      darkLabel: '切换深色外观',
      lightLabel: '切换浅色外观',
      sessionTab: '轨迹',
      saveBtn: '保存',
      rerunStale: '运行就绪点（含过期点 1）',
      closePanel: '关闭探索点面板',
      makeChoice: '先做选择',
      firstOption: '批量完成',
      saveDecision: '确认决定',
    },
    data: {
      goalTitle: 'Billing v2 上线迁移',
      goalDesc: '将结账流程切换至 Billing v2，确保不重复扣款且支付延迟不退化。',
      taskInvestigate: '并行审查',
      taskShip: '发布方案',
      auditTitle: '审查 Stripe Webhook',
      auditPrompt: '确认重复投递的 Stripe 事件不会触发二次扣款。',
      auditConclusion: [
        '### 1,000 次重试零重复扣款',
        '- 在同一事务中锁定 `event.id` 并写入账本。',
        '- 重放事件直接返回 `200`，见 [stripe.ts:42](server/webhooks/stripe.ts#L42)。',
      ].join('\n'),
      auditRevised: '### 24 小时延迟重试零重复扣款\n- 重放 1,000 条延迟事件，每个 `event.id` 仅生成一条账本记录。',
      auditAppendChunks: ['\n同时', '验证', ' 24 ', '小时后', '延迟重试', '。'],
      benchmarkTitle: '压测结账延迟',
      benchmarkPrompt: '测量高并发下的结账 p99，并验证超时重试流程。',
      benchmarkNote: '结账 p99 为 318 ms，距 400 ms 红线还有 82 ms 余量。',
      benchmarkConclusion: [
        '### 12,000 次结账 p99：318 ms',
        '- **50 并发**持续稳定运行 5 分钟。',
        '- 超时重试复用原 `PaymentIntent`，8 项重试测试全部通过。',
      ].join('\n'),
      gateTitle: '设定灰度护栏',
      gateDecision: '5% 流量灰度，p99 超过 400 ms 自动回滚。',
      runbookTitle: '编写迁移手册',
      runbookPrompt: '汇总两项审查结论与灰度护栏，生成上线检查清单。',
      runbookConclusion: [
        '### 可启动 5% 灰度发布',
        '1. 确认 [stripe.ts:42](server/webhooks/stripe.ts#L42) 的 `event.id` 去重逻辑。',
        '2. 对 **5%** 用户开启 `billing_v2`，基线 p99：**318 ms**。',
        '3. 若结账 `p99 > 400ms`，**立即自动回滚**。',
      ].join('\n'),
    },
  },
};

function makeApi(origin) {
  return async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(origin + '/api' + path, body === undefined ? {} : {
      method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${data.error}`);
    return data;
  };
}

function saveResult(api, point, summary, artifacts = []) {
  return api('/points/' + point.id, {
    status: 'done', staleReason: null,
    conclusion: { summary, source: 'human_edit', artifacts, highlights: [], updatedAt: new Date().toISOString() },
  }, 'PATCH');
}

async function seed(api, home, locale) {
  const d = locale.data;
  const { goal } = await api('/goals', {
    title: d.goalTitle, cwd, description: d.goalDesc,
  });
  const base = '/goals/' + goal.id;
  const { tasks: [investigate] } = await api(base + '/graph');
  await api('/tasks/' + investigate.id, { title: d.taskInvestigate }, 'PATCH');
  const { task: ship } = await api(base + '/tasks', { title: d.taskShip });

  // Import synthetic native transcripts so Trifold itself builds the runs and events.jsonl.
  async function session(task, title, harness, sessionId, rows) {
    const path = harness === 'codex'
      ? join(home, '.codex/sessions/2026/09/17', `rollout-2026-09-17T12-00-00-${sessionId}.jsonl`)
      : join(home, '.gemini/antigravity/brain', sessionId, 'transcript.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    const end = Date.now() - (task === investigate ? 4 : 0) * 60_000;
    writeFileSync(path, rows.map((row, i) => JSON.stringify({
      timestamp: new Date(end - (rows.length - i) * 60_000).toISOString(), ...row,
    })).join('\n') + '\n');
    const { point } = await api(base + '/import-native-session', {
      taskId: task.id, harness, title, sessionId, path,
    });
    await api('/points/' + point.id, { lockedByHuman: true }, 'PATCH');
    return point;
  }

  const audit = await session(investigate, d.auditTitle, 'codex',
    '01999ac4-f687-7592-9bd1-bde285e6ab63', [
      { type: 'session_meta', payload: { cwd } },
      { type: 'event_msg', payload: { type: 'user_message', message: d.auditPrompt } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: 'npm test -- webhook.replay' } },
      { type: 'response_item', payload: { type: 'function_call_output', output: '1,000 redeliveries · 1 ledger entry · 0 duplicate charges' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: d.auditConclusion } },
    ]);

  const benchmark = await session(investigate, d.benchmarkTitle, 'agy',
    'd7f09de5-8102-4893-b116-ff87a203cfc3', [
      { type: 'USER_INPUT', content: d.benchmarkPrompt },
      { tool_calls: [{ name: 'run_command', args: 'k6 run --vus 50 --duration 5m checkout.js' }] },
      { type: 'GENERIC', content: '12,000 checkouts · p50 96 ms · p95 218 ms · p99 318 ms' },
      { type: 'PLANNER_RESPONSE', content: d.benchmarkNote },
      { tool_calls: [{ name: 'run_command', args: 'npm test -- checkout.retry.spec.ts' }] },
      { type: 'GENERIC', content: '8 tests passed · 0 failures · 1 payment intent per order' },
      { type: 'PLANNER_RESPONSE', content: d.benchmarkConclusion },
    ]);

  const { point: gate } = await api(base + '/points', {
    title: d.gateTitle, taskId: ship.id, prompt: d.gateDecision, lockedByHuman: true,
  });
  await saveResult(api, gate, d.gateDecision);
  const runbook = await session(ship, d.runbookTitle, 'codex',
    '01999ad5-c9a6-7a49-821f-7332d211b597', [
      { type: 'event_msg', payload: { type: 'user_message', message: d.runbookPrompt } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: 'cat ops/billing/canary.yml' } },
      { type: 'response_item', payload: { type: 'function_call_output', output: 'flag: billing_v2\ncohort: customer_id\nmetric: checkout.p99' } },
    ]);
  const dependsOn = [audit.id, benchmark.id, gate.id];
  for (const fromPointId of dependsOn) {
    await api(base + '/edges', { fromPointId, toPointId: runbook.id });
  }
  for (const [target, level] of [[audit, 'index'], [benchmark, 'slice']]) {
    const result = await api(`/points/${target.id}/session?callerPointId=${runbook.id}&level=${level}`);
    assert(result.events.some(e => e.kind === 'tool_call'));
  }
  await saveResult(api, runbook, d.runbookConclusion, ['ops/billing/runbook.md', 'ops/billing/canary.yml']);

  const graph = await api(base + '/graph');
  assert.equal(graph.points.length, 4);
  assert(graph.points.every(p => p.lockedByHuman && p.status === 'done' && !p.model));
  assert.deepEqual(graph.edges.filter(e => e.toPointId === runbook.id).map(e => e.fromPointId), dependsOn);
  assert.equal(graph.crossReads.length, 2);
  const plan = await api(`/points/${runbook.id}/context`);
  assert.equal(plan.sessionStrategy, 'fork_upstream');
  assert.deepEqual(plan.upstreams.map(u => u.delivery), ['inherited_prefix', 'card_and_read', 'inline_text']);
  const trace = await api(`/points/${runbook.id}/session?level=slice`);
  assert.deepEqual(trace.events.filter(e => e.kind === 'cross_read').map(e => e.targetPointId), [audit.id, benchmark.id]);
  return { audit, benchmark, runbook };
}

async function until(probe, description) {
  const deadline = Date.now() + 12_000;
  do {
    const result = await probe();
    if (result) return result;
    await sleep(50);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

async function connect(browser, origin, locale, options = {}) {
  const { width = 1560, height = 900, mobile = false, expectedCwd = cwd } = options;
  const startup = join('profile', 'DevToolsActivePort');
  const url = await until(async () => {
    if (browser.exitCode !== null || browser.signalCode) {
      throw new Error(`Chrome exited before CDP startup (${browser.signalCode || browser.exitCode})`);
    }
    if (!existsSync(startup)) return;
    const port = readFileSync(startup, 'utf8').split('\n')[0];
    if (!port) return;
    const pages = await (await fetch(`http://${host}:${port}/json/list`)).json();
    return pages.find(page => page.type === 'page')?.webSocketDebuggerUrl;
  }, 'Chrome');
  const ws = new WebSocket(url);
  await once(ws, 'open', { signal: AbortSignal.timeout(10_000) });
  const pending = new Map();
  const errors = [];
  let seq = 0;
  ws.onmessage = ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (id) {
      const { resolve, reject } = pending.get(id);
      pending.delete(id);
      if (error) reject(new Error(error.message));
      else resolve(result);
    } else if (method === 'Runtime.exceptionThrown') {
      errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
    } else if (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(params.type)) {
      errors.push(params.args.map(arg => arg.value || arg.description).join(' '));
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
      errors.push(params.entry.text);
    }
  };
  ws.onclose = () => {
    for (const { reject } of pending.values()) reject(new Error('CDP disconnected'));
  };
  function send(method, params) {
    const id = ++seq;
    const reply = Promise.withResolvers();
    pending.set(id, reply);
    ws.send(JSON.stringify({ id, method, params }));
    return reply.promise;
  }
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || expression);
    return result.value;
  }
  const wait = expression => until(() => evaluate(expression), expression);
  await send('Log.enable');
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile });
  await send('Emulation.setUserAgentOverride', {
    userAgent: (await send('Browser.getVersion')).userAgent, acceptLanguage: locale.acceptLanguage,
  });
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `localStorage.setItem('trifold-language', ${JSON.stringify(locale.acceptLanguage === 'en-US' ? 'en' : 'zh-CN')});`,
  });
  await send('Page.navigate', { url: origin });
  await wait(`document.querySelectorAll('.tf-node-card').length === 4`);
  if (!mobile) await wait(`document.querySelector('.tf-sidebar') !== null`);
  await evaluate('document.fonts.ready.then(() => true)');
  await sleep(250);

  async function capture(file) {
    const allText = await evaluate(`[document.body.innerText,
      ...Array.from(document.querySelectorAll('input,textarea,select'), e => e.value),
      ...Array.from(document.querySelectorAll('[title]'), e => e.title)
    ].join('\\n')`);
    const visibleText = await evaluate(`[document.body.innerText,
      ...Array.from(document.querySelectorAll('input,textarea,select'), e => e.closest('details:not([open])') ? '' : e.value),
      ...Array.from(document.querySelectorAll('[title]'), e => e.title)
    ].join('\\n')`);
    if (expectedCwd) assert(visibleText.includes(expectedCwd), `Missing workspace path ${expectedCwd}`);
    if (locale.code === 'en') {
      assert.doesNotMatch(visibleText.replace('简体中文', ''), /\p{Script=Han}/u, 'Non-English demo copy');
    } else {
      assert.match(visibleText, /\p{Script=Han}/u, 'Expected Chinese demo copy');
    }
    assert.doesNotMatch(allText, /\/(?:Users|home|private|var|tmp)\/|gh[op]_|bnpm[.]byted/i);
    assert(!await evaluate(`!!document.querySelector('.tf-toast[data-tone="error"],select[aria-label=${JSON.stringify(locale.ui.modelSelectLabel)}] option[value]:not([value=""])')`));
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    assert.deepEqual(errors, [], 'Browser errors: ' + errors.join('; '));
    writeFileSync(file, Buffer.from(data, 'base64'));
  }
  return { send, evaluate, wait, capture, ws };
}

async function storyboard(api, { send, evaluate, wait, capture }, { audit, benchmark, runbook }, locale) {
  const ui = locale.ui;
  const frames = [];
  async function frame(duration, file = `frame-${frames.length}.png`) {
    await capture(file);
    frames.push({ file, duration });
  }

  async function click(selector, label, pause = 140) {
    const pos = await evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(e => e.textContent.trim().includes(${JSON.stringify(label || '')}) && e.offsetParent !== null);
      if (!el) return;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const rect = el.getBoundingClientRect();
      const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
      const hit = document.elementFromPoint(x, y);
      if (hit && (el.contains(hit) || hit.contains(el))) return { x, y };
    })()`);
    assert(pos, `Missing or obscured: ${selector} ${label || ''}`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos });
    if (pause) {
      frames.at(-1).move = pos;
      await sleep(180);
      await frame(pause);
      frames.at(-1).click = true;
    }
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...pos });
    }
  }

  async function ensureGraphVisible() {
    const rect = await evaluate(`(() => {
      const canvas = document.querySelector('.tf-canvas-viewport')?.getBoundingClientRect();
      const drawer = document.querySelector('.tf-drawer')?.getBoundingClientRect();
      const cards = [...document.querySelectorAll('.tf-node-card')].map(e => e.getBoundingClientRect());
      if (!canvas || !cards.length) return null;
      return {
        left: Math.min(...cards.map(c => c.left)),
        right: Math.max(...cards.map(c => c.right)),
        canvasLeft: canvas.left,
        canvasRight: drawer ? Math.min(canvas.right, drawer.left) : canvas.right,
        canvasCenterY: Math.round(canvas.top + canvas.height / 2),
        canvasCenterX: Math.round(canvas.left + 80),
      };
    })()`);
    if (!rect) return;
    const avail = rect.canvasRight - rect.canvasLeft;
    const width = rect.right - rect.left;
    const desiredLeft = rect.canvasLeft + Math.max(20, (avail - width) / 2);
    const shift = rect.left - desiredLeft;
    if (Math.abs(shift) > 12) {
      await send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: rect.canvasCenterX, y: rect.canvasCenterY, deltaX: shift, deltaY: 0,
      });
      await sleep(220);
    }
  }

  await ensureGraphVisible();
  await frame(950);
  await click('.tf-node-card', runbook.title, 240);
  await wait(`document.querySelector('.tf-drawer')?.innerText.includes(${JSON.stringify(ui.summaryRead)})`);
  await sleep(260);
  await ensureGraphVisible();
  await frame(400);

  const { mdScroll, ctxScroll } = await evaluate(`(() => {
    const body = document.querySelector('.tf-drawer-body');
    const md = document.querySelector('.tf-drawer .tf-md')?.closest('section');
    const ctx = document.querySelector('.tf-context-list')?.closest('section');
    if (!body || !md) return { mdScroll: 0, ctxScroll: 0 };
    const topOf = el => el.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
    const bottomOf = el => el.getBoundingClientRect().bottom - body.getBoundingClientRect().top + body.scrollTop;
    const mdScroll = Math.max(0, Math.round(topOf(md) - 16));
    const ctxScroll = ctx ? Math.max(mdScroll, Math.round(bottomOf(ctx) - body.clientHeight + 24)) : mdScroll;
    return { mdScroll, ctxScroll };
  })()`);
  if (mdScroll > 0) {
    for (const progress of [0.35, 0.75, 1]) {
      await evaluate(`document.querySelector('.tf-drawer-body').scrollTop = ${Math.round(mdScroll * progress)}`);
      if (progress < 1) await frame(50);
    }
    await frame(500);
  }
  if (ctxScroll > mdScroll) {
    for (const progress of [0.35, 0.75, 1]) {
      await evaluate(`document.querySelector('.tf-drawer-body').scrollTop = ${Math.round(mdScroll + (ctxScroll - mdScroll) * progress)}`);
      if (progress < 1) await frame(50);
    }
  }
  assert(await evaluate(`[...document.querySelectorAll('.tf-md-code')].some(e => e.textContent === 'stripe.ts:42')`),
    'Relative Markdown link was not rendered as a chip');
  await wait(`document.querySelectorAll('.tf-canvas-viewport svg path[stroke*=link][marker-end]').length === 2`);

  await click(`[aria-label=${JSON.stringify(ui.darkLabel)}]`, '', 0);
  await wait(`document.documentElement.dataset.theme === 'dark'`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 310, y: 230 });
  await sleep(240);
  await capture(locale.files.heroDark);

  await click(`[aria-label=${JSON.stringify(ui.lightLabel)}]`, '', 0);
  await wait(`!document.documentElement.dataset.theme`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 310, y: 230 });
  await sleep(240);
  await frame(1500, locale.files.hero);

  await click('.tf-drawer [role=tab]', ui.sessionTab);
  await wait(`document.querySelector('.tf-drawer')?.innerText.includes('exec_command')`);
  await frame(950);
  await click('.tf-drawer button.tf-badge-xread', benchmark.title);
  await wait(`document.querySelector('.tf-drawer')?.innerText.includes('k6 run')`);
  await sleep(180);
  await frame(1000);

  await click('.tf-node-card', audit.title);
  await wait(`document.querySelector('#drawer-prompt')?.value === ${JSON.stringify(audit.prompt)}`);
  await sleep(180);
  await frame(460);
  await click('#drawer-prompt');
  await evaluate(`document.activeElement.setSelectionRange(${audit.prompt.length}, ${audit.prompt.length})`);
  for (const text of locale.data.auditAppendChunks) {
    await send('Input.insertText', { text });
    await frame(100);
  }
  await click('.tf-drawer button.tf-btn-primary', ui.saveBtn);
  // A brief edit invalidates *both* the audit and its dependent. Show the audit's
  // revised result before the final shot; don't fake a downstream-only counter.
  await wait(`document.querySelectorAll('.tf-node-card[data-status=stale]').length === 2`);
  await sleep(180);
  await frame(450);
  await saveResult(api, audit, locale.data.auditRevised);
  await wait(`document.querySelector('.tf-graph-actions')?.innerText.includes(${JSON.stringify(ui.rerunStale)}) &&
    document.querySelector('.tf-node-card[data-status=stale]')?.innerText.includes(${JSON.stringify(runbook.title)})`);
  await sleep(200);
  await frame(600);
  await click(`[aria-label=${JSON.stringify(ui.closePanel)}]`);
  await wait(`!document.querySelector('.tf-drawer')`);
  await sleep(240);
  await ensureGraphVisible();
  await frame(1500);
  return frames;
}

function encode(frames, outputFile) {
  execFileSync('python3', ['-c', String.raw`
import json, sys
from PIL import Image, ImageDraw

shots = json.load(sys.stdin)
out_file = sys.argv[1]
# A single adaptive palette keeps static text identical between frames.
sheet = Image.new('RGB', (1560, 900 * len(shots)))
for i, shot in enumerate(shots):
    with Image.open(shot['file']) as im:
        sheet.paste(im.resize((1560, 900), Image.Resampling.LANCZOS), (0, i * 900))
sheet = sheet.quantize(colors=256)
cursor = Image.new('RGBA', (80, 100))
ImageDraw.Draw(cursor).polygon([(4,4),(4,79),(22,61),(37,96),(52,89),(36,56),(66,56)],
                               fill='#171717', outline='white', width=5)
cursor = cursor.resize((20,25), Image.Resampling.LANCZOS)
frames, delays = [], []
def add(image, duration, x, y, click=False):
    im = image.copy()
    # Only composite the moving pointer, not another full-frame quantization.
    left, top = round(x)-14, round(y)-14
    sprite = Image.new('RGBA', (35, 40))
    if click:
        ImageDraw.Draw(sprite).ellipse((1,1,27,27), outline='#0070f3', width=2)
    sprite.alpha_composite(cursor, (13,13))
    tile = im.crop((left, top, left+35, top+40)).convert('RGB')
    tile.paste(sprite, mask=sprite)
    mask = sprite.getchannel('A').point(lambda a: 255 if a else 0)
    im.paste(tile.quantize(palette=sheet, dither=Image.Dither.NONE), (left, top), mask)
    frames.append(im)
    delays.append(duration)

x, y = 780, 400
for i, shot in enumerate(shots):
    image = sheet.crop((0, 900*i, 1560, 900*(i+1)))
    add(image, shot['duration'], x, y, shot.get('click'))
    if 'move' in shot:
        u, v = shot['move']['x'], shot['move']['y']
        for step in range(1, 8):
            t = step / 8
            t = t*t*(3-2*t)
            add(image, 40, x+(u-x)*t, y+(v-y)*t)
        x, y = u, v
assert 9500 <= sum(delays) <= 13500, f'Unexpected duration: {sum(delays)}ms'
frames[0].save(out_file, save_all=True, append_images=frames[1:], duration=delays,
               loop=0, optimize=True, disposal=1)
print(f'{out_file}: {len(frames)} frames, {sum(delays)/1000:.2f}s')
`, outputFile], { input: JSON.stringify(frames), stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, HOME: pythonHome } });
}

async function launchChrome(home, width, height) {
  const browser = spawn(chrome, [
    '--headless', '--use-mock-keychain', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--disable-gpu', '--hide-scrollbars',
    '--force-color-profile=srgb', `--window-size=${width},${height}`, '--user-data-dir=' + join(home, 'profile'),
    ...(chrome.endsWith('chrome-headless-shell') ? ['--single-process'] : []), 'about:blank',
  ], { stdio: 'ignore', env: { HOME: home, TMPDIR: home, PATH: process.env.PATH } });
  await once(browser, 'spawn');
  return browser;
}

// The demo stores are the default directory of a temporary home, which a server inside a worker refuses to open.
delete process.env.TRIFOLD_RUN_ID;

async function captureGettingStarted(locale) {
  const starterCwd = './.trifold/starter';
  const assets = join(root, 'docs/assets');
  mkdirSync(assets, { recursive: true });
  for (const mobile of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), `trifold-gs-${locale.code}-${mobile ? 'm' : 'd'}-`));
    process.chdir(home);
    process.env.HOME = home;
    process.env.TRIFOLD_DATA_DIR = './.trifold';
    const allHarnesses = ['codex', 'claude', 'agy', 'dsh', 'cursor'];
    const { server, store, runner } = startServer({ host, port: 0, seed: true });
    runner.detectHarnesses = async () => allHarnesses.map(kind => ({
      kind,
      available: !mobile && kind === 'codex',
      binaryPath: null,
      version: null,
      defaultModel: '',
      models: [],
      efforts: ['high'],
      defaultEffort: 'high',
    }));
    let browser;
    try {
      server.listen(0, host);
      await once(server, 'listening');
      const origin = `http://${host}:${server.address().port}`;
      const api = makeApi(origin);
      const { goals } = await api('/goals');
      assert.equal(goals.length, 1);
      await api('/goals/' + goals[0].id, { cwd: starterCwd }, 'PATCH');
      const { points } = await api('/goals/' + goals[0].id + '/graph');
      for (const p of points) {
        if (p.harness !== 'codex') await api('/points/' + p.id, { harness: 'codex' }, 'PATCH');
      }
      const [width, height] = mobile ? [390, 844] : [1560, 900];
      browser = await launchChrome(home, width, height);
      const page = await connect(browser, origin, locale, { width, height, mobile, expectedCwd: mobile ? null : starterCwd });
      const { ui } = locale;
      if (mobile) {
        await page.wait(`[...document.querySelectorAll('button')].some(b => b.textContent.includes(${JSON.stringify(ui.makeChoice)}) && b.offsetParent !== null)`);
        await page.evaluate(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes(${JSON.stringify(ui.makeChoice)}) && b.offsetParent !== null);
          btn?.click();
        })()`);
        await page.wait(`[...document.querySelectorAll('button')].some(b => b.textContent.includes(${JSON.stringify(ui.firstOption)}) && b.offsetParent !== null)`);
        await page.evaluate(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes(${JSON.stringify(ui.firstOption)}) && b.offsetParent !== null);
          btn?.click();
        })()`);
        await page.wait(`document.body.innerText.includes(${JSON.stringify(ui.saveDecision)}) && [...document.querySelectorAll('textarea')].some(t => t.value.includes(${JSON.stringify(ui.firstOption)}))`);
        await page.evaluate(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes(${JSON.stringify(ui.saveDecision)}));
          btn?.scrollIntoView({ block: 'end' });
        })()`);
        await sleep(250);
        const file = locale.files.gettingStartedChoice;
        await page.capture(file);
        copyFileSync(file, join(assets, file));
        console.log(`[${locale.code}] ${file} ${statSync(file).size} bytes`);
      } else {
        await page.wait(`document.body.innerText.includes(${JSON.stringify(ui.makeChoice)})`);
        const shift = await page.evaluate(`(() => {
          const canvas = document.querySelector('.tf-canvas-viewport')?.getBoundingClientRect();
          const cards = [...document.querySelectorAll('.tf-node-card')].map(e => e.getBoundingClientRect());
          if (!canvas || !cards.length) return null;
          const left = Math.min(...cards.map(c => c.left));
          const right = Math.max(...cards.map(c => c.right));
          const desiredLeft = canvas.left + Math.max(24, (canvas.width - (right - left)) / 2);
          return { x: Math.round(canvas.left + 80), y: Math.round(canvas.top + canvas.height / 2), dx: left - desiredLeft };
        })()`);
        if (shift && Math.abs(shift.dx) > 12) {
          await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: shift.x, y: shift.y, deltaX: shift.dx, deltaY: 0 });
          await sleep(220);
        }
        await sleep(200);
        const file = locale.files.gettingStarted;
        await page.capture(file);
        copyFileSync(file, join(assets, file));
        console.log(`[${locale.code}] ${file} ${statSync(file).size} bytes`);
      }
      page.ws.close();
    } finally {
      if (browser?.kill()) await once(browser, 'exit');
      server.close();
      server.closeAllConnections();
      store.close();
      process.chdir(root);
      rmSync(home, { recursive: true, force: true });
    }
  }
}

async function captureLocale(locale) {
  const home = mkdtempSync(join(tmpdir(), `trifold-demo-${locale.code}-`));
  process.chdir(home);
  process.env.HOME = home;
  process.env.TRIFOLD_DATA_DIR = './.trifold';
  const { server, store, runner } = startServer({ host, port: 0, seed: false });
  // Keep health checks away from the host's binaries, model settings and sessions.
  runner.detectHarnesses = async () => ['codex', 'agy'].map(kind => ({
    kind, available: true, binaryPath: null, version: null, defaultModel: '', models: [], efforts: ['high'], defaultEffort: 'high',
  }));
  let browser;
  try {
    server.listen(0, host);
    await once(server, 'listening');
    const origin = `http://${host}:${server.address().port}`;
    const api = makeApi(origin);
    const points = await seed(api, home, locale);
    console.log(`[${locale.code}] Verified four locked points, three context deliveries and two session reads`);
    browser = await launchChrome(home, 1560, 900);
    const page = await connect(browser, origin, locale);
    const frames = await storyboard(api, page, points, locale);
    page.ws.close();
    encode(frames, locale.files.demo);
    assert(statSync(locale.files.demo).size <= 1_800_000, `${locale.files.demo} exceeds 1.8 MB`);
    const assets = join(root, 'docs/assets');
    mkdirSync(assets, { recursive: true });
    for (const name of [locale.files.hero, locale.files.heroDark, locale.files.demo]) {
      copyFileSync(name, join(assets, name));
      console.log(`[${locale.code}] ${name} ${statSync(name).size} bytes`);
    }
  } finally {
    if (browser?.kill()) await once(browser, 'exit');
    server.close();
    server.closeAllConnections();
    store.close();
    process.chdir(root);
    rmSync(home, { recursive: true, force: true });
  }
}

assert(existsSync(join(root, 'dist/web/index.html')), 'Run npm run build:web first');
try {
  execFileSync('python3', ['-c', 'from PIL import Image, ImageDraw; assert Image.Resampling.LANCZOS']);
} catch {
  throw new Error('Demo capture requires python3 with Pillow 9.1 or newer.');
}

const langArgIndex = process.argv.indexOf('--lang');
const langArg = langArgIndex >= 0 ? process.argv[langArgIndex + 1] : 'all';
assert(['en', 'zh', 'all'].includes(langArg), `Unsupported --lang value: ${langArg}`);
const targetArgIndex = process.argv.indexOf('--target');
const targetArg = targetArgIndex >= 0 ? process.argv[targetArgIndex + 1] : 'all';
assert(['demo', 'getting-started', 'all'].includes(targetArg), `Unsupported --target value: ${targetArg}`);
const locales = langArg === 'all' ? [LOCALES.en, LOCALES.zh] : [LOCALES[langArg]];

for (const locale of locales) {
  if (targetArg === 'demo' || targetArg === 'all') await captureLocale(locale);
  if (targetArg === 'getting-started' || targetArg === 'all') await captureGettingStarted(locale);
}
