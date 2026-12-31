import type { ChildProcess } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  agyModelEffort, ATTACHMENT_NAME, ATTACHMENT_URL, MAX_IMAGE_BYTES,
} from '../../../shared/types.ts';
import type { ReasoningEffort, RunUsage, SessionEvent, TrifoldSettings } from '../../../shared/types.ts';
import { expandAttachments } from '../core/context-compiler.ts';
import { onLines } from '../core/lines.ts';
import { ACP_CLIENT_INFO, hasAgyAcpForkCapability } from './detect.ts';
import { findAgySessionFile } from './native-sessions.ts';
import { nativeToolTitle, readAgyForkBaseline, RUN_TIMED_OUT, verifyAgyAcpForkCutoff } from './parsers.ts';

type Event = Omit<SessionEvent, 'index'>;
type Row = Record<string, unknown>;

export type AgyAcpPermissionMode = 'planning' | 'workspace-write' | 'full-access';

export interface AgyAcpInvocation {
  model: string | null;
  effort: ReasoningEffort | null;
  cwd: string;
  prompt: string;
  resumeId?: string;
  forkId?: string;
  forkAnchorId?: string;
  planning?: { timeoutMs: number };
  timeoutMs?: number;
  shouldTimeout?: () => boolean;
  remote?: boolean;
  stopped?: () => boolean;
  onSpawn?: (child: ChildProcess) => void;
  onCancelReady?: (cancel: () => void) => void;
  onSession?: (id: string) => void;
  onModel?: (model: string) => void;
  onEvent?: (event: Event) => void;
  onDelta?: (text: string) => void;
  settings: TrifoldSettings;
  dataDir: string;
}

export interface AgyAcpResult {
  message: string;
  anchorId?: string;
  usage?: RunUsage;
  error?: string;
  stderr?: string;
  unconfirmed?: boolean;
  /** ACP returns exact per-turn token usage, so runner must not subtract cumulative baselines. */
  perTurnUsage: true;
}

export type AgyPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

const ALLOWED_TRIFOLD_SUBCOMMANDS = new Set([
  'graph', 'read-session', 'create-task', 'spawn-point', 'link', 'archive-task', 'restore-task', 'ask-human', 'commit',
]);

const READ_ONLY_TOOLS = new Set([
  'read_file', 'read_url', 'view_file', 'list_dir', 'find_by_name', 'grep_search', 'search_web',
]);

const INTERACTIVE_TOOLS = new Set(['ask_question', 'ask_user']);

const WORKER_SYSTEM_APPEND = [
  'You are running headlessly inside a Trifold worker turn.',
  'Never call interactive prompt tools such as ask_question.',
  'For blocking human decisions, run `node "$TRIFOLD_CLI" ask-human --question \'...\'` and end your turn immediately.',
].join(' ');

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const now = () => new Date().toISOString();

function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function finiteNumber(...candidates: unknown[]): number | undefined {
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function positiveNumber(...candidates: unknown[]): number | undefined {
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/**
 * Strictly validate a single `node "$TRIFOLD_CLI" <subcommand> ...` worker command
 * without shell chaining, redirection, parameter/command expansion, or unclosed quotes.
 */
export function isAllowedTrifoldCliCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  const prefix = /^node\s+(?:"\$TRIFOLD_CLI"|\$\{TRIFOLD_CLI\}|\$TRIFOLD_CLI)\s+([a-z-]+)(?=\s|$)/.exec(trimmed);
  if (!prefix || !ALLOWED_TRIFOLD_SUBCOMMANDS.has(prefix[1])) return false;
  const rest = trimmed.slice(prefix[0].length);
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === '"') {
        quote = null;
        continue;
      }
      // Reject all shell expansion and escape syntax inside double quotes (e.g. $x, ${...}, $(...), `...`, \...).
      if (c === '$' || c === '`' || c === '\\' || c === '\n' || c === '\r') return false;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (/[;&|<>`$\n\r()\\]/.test(c)) return false;
  }
  return quote === null;
}

function hasBypassFlag(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 5) return false;
  if (Array.isArray(value)) return value.some(item => hasBypassFlag(item, depth + 1));
  for (const [key, entry] of Object.entries(value as Row)) {
    if (/bypass/i.test(key) && entry && entry !== 'false') return true;
    if (hasBypassFlag(entry, depth + 1)) return true;
  }
  return false;
}

/** Programmatic fail-closed decision for AGY ACP `session/request_permission` callbacks. */
export function decideAgyAcpPermission(params: unknown, mode: AgyAcpPermissionMode): 'allow' | 'reject' {
  const p = object(params);
  const toolCall = object(p.toolCall);
  const name = str(toolCall.name);
  const kind = str(toolCall.kind);
  if (INTERACTIVE_TOOLS.has(name)) return 'reject';
  if (kind === 'read' || READ_ONLY_TOOLS.has(name)) return 'allow';
  if (mode === 'planning') return 'reject';
  if (mode === 'full-access') return 'allow';

  // workspace-write: accept-edits auto-approves in-workspace edits without escalating.
  // Any escalated edit/write is outside the workspace or protected -> reject.
  if (name !== 'run_command' && kind !== 'execute') return 'reject';

  const rawInput = object(toolCall.rawInput);
  const args = object(toolCall.args);
  const cmd = str(rawInput.CommandLine ?? rawInput.command ?? args.CommandLine ?? args.command);
  const bypass = hasBypassFlag(toolCall.rawInput) || hasBypassFlag(toolCall.args);
  const autoReview = object(object(object(p._meta).antigravity).autoReview);
  const triggerType = str(object(autoReview.trigger).type);

  // Fail closed: allow a non-Trifold command only when metadata positively confirms it stayed in-sandbox.
  if (!bypass && triggerType === 'default_fallback') {
    return 'allow';
  }
  return cmd && isAllowedTrifoldCliCommand(cmd) ? 'allow' : 'reject';
}

/** Build ACP prompt content blocks, attaching local images natively when supported by ACP. */
export function buildAgyAcpPromptBlocks(
  prompt: string, attachmentsDir: string, remote: boolean, supportsImage: boolean,
): AgyPromptBlock[] {
  const urls = [...new Set(prompt.match(ATTACHMENT_URL) ?? [])];
  if (!urls.length) return [{ type: 'text', text: prompt }];
  if (!supportsImage || remote) {
    return [{ type: 'text', text: expandAttachments(prompt, attachmentsDir, remote) }];
  }
  const images: AgyPromptBlock[] = [];
  const fallbackUrls: string[] = [];
  for (const url of urls) {
    const name = url.slice('/api/attachments/'.length);
    if (!ATTACHMENT_NAME.test(name)) {
      fallbackUrls.push(url);
      continue;
    }
    const ext = name.slice(name.lastIndexOf('.') + 1);
    const mimeType = EXT_TO_MIME[ext];
    if (!mimeType) {
      fallbackUrls.push(url);
      continue;
    }
    const filePath = join(attachmentsDir, name);
    let fd: number | undefined;
    try {
      fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_BYTES) {
        fallbackUrls.push(url);
        continue;
      }
      const data = readFileSync(fd).toString('base64');
      images.push({ type: 'image', data, mimeType });
    } catch {
      fallbackUrls.push(url);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  const text = fallbackUrls.length
    ? [
        prompt,
        '\nRead these images using a local image viewer:',
        ...fallbackUrls.map(url => url + ' → ' + join(attachmentsDir, url.slice('/api/attachments/'.length))),
      ].join('\n')
    : prompt;
  return [{ type: 'text', text }, ...images];
}

/** Normalize AGY ACP per-turn usage + live context window metrics into Trifold's RunUsage. */
export function parseAgyAcpUsage(
  rawUsage: unknown, contextTokens?: number, contextWindow?: number,
): RunUsage | undefined {
  const u = object(rawUsage);
  const uncached = finiteNumber(u.inputTokens, u.input_tokens);
  const cachedRead = finiteNumber(u.cachedReadTokens, u.cached_read_tokens, u.cachedInputTokens, u.cached_input_tokens);
  const cachedWrite = finiteNumber(u.cachedWriteTokens, u.cached_write_tokens, u.cacheWriteTokens, u.cache_write_tokens);
  const output = finiteNumber(u.outputTokens, u.output_tokens);
  const thought = positiveNumber(u.thoughtTokens, u.thought_tokens, u.reasoningTokens, u.reasoning_tokens);
  const result: RunUsage = {};
  if (uncached !== undefined) {
    result.inputTokens = uncached + (cachedRead ?? 0) + (cachedWrite ?? 0);
  }
  if (cachedRead !== undefined) result.cachedInputTokens = cachedRead;
  if (cachedWrite !== undefined) result.cacheWriteTokens = cachedWrite;
  if (output !== undefined) result.outputTokens = output;
  if (thought !== undefined) result.reasoningTokens = Math.round(thought);
  if (contextTokens !== undefined && contextTokens > 0) result.contextTokens = Math.round(contextTokens);
  if (contextWindow !== undefined && contextWindow > 0) result.contextWindow = Math.round(contextWindow);
  return Object.keys(result).length ? result : undefined;
}

function extractToolOutputText(update: Row): unknown {
  const rawOutput = object(update.rawOutput);
  if (rawOutput.error !== undefined) return object(rawOutput.error).message ?? rawOutput.error;
  if (rawOutput.output !== undefined) return rawOutput.output;
  if (Array.isArray(update.content)) {
    const texts: string[] = [];
    for (const item of update.content) {
      const entry = object(item);
      const inner = object(entry.content);
      const text = str(inner.text ?? entry.text);
      if (text) texts.push(text);
    }
    if (texts.length) return texts.join('\n');
  }
  return Object.keys(rawOutput).length ? rawOutput : '';
}

export function pickPermissionOptionId(options: unknown, decision: 'allow' | 'reject'): string | null {
  if (!Array.isArray(options)) return null;
  const wantKind = decision === 'allow' ? 'allow_once' : 'reject_once';
  const exact = options.map(object).find(opt => str(opt.kind) === wantKind && str(opt.optionId));
  if (exact) return str(exact.optionId);
  // Never fall back to allow_always, which could bypass future permission checks.
  if (decision === 'allow') return null;
  const match = options.map(object).find(opt => str(opt.kind).startsWith('reject') && str(opt.optionId));
  if (match) return str(match.optionId);
  const deny = options.map(object).find(opt => /deny|reject|cancel/i.test(str(opt.optionId)) || /deny|reject|cancel/i.test(str(opt.name)));
  return deny ? str(deny.optionId) : null;
}

function resolveOptionChange(
  configOptions: unknown,
  configId: 'model' | 'thought_level',
  wanted: string | null,
): { value: string; impliedEffort?: ReasoningEffort } | null {
  if (!wanted || !Array.isArray(configOptions)) return null;
  const opt = configOptions.map(object).find(o => str(o.id) === configId);
  if (!opt) return null;
  const allowed = new Set(
    (Array.isArray(opt.options) ? opt.options : []).map(item => str(object(item).value)).filter(Boolean),
  );
  let value = wanted;
  let impliedEffort: ReasoningEffort | undefined;
  if (configId === 'model' && !allowed.has(value)) {
    const suffix = agyModelEffort(value);
    if (suffix) {
      const base = value.slice(0, value.lastIndexOf('-'));
      if (allowed.has(base)) {
        value = base;
        impliedEffort = suffix;
      }
    }
  }
  if (!allowed.has(value)) return null;
  if (str(opt.currentValue) === value) return impliedEffort ? { value: '', impliedEffort } : null;
  return { value, ...(impliedEffort ? { impliedEffort } : {}) };
}

/**
 * Execute a full AGY turn in a single `agy acp` process:
 * initialize -> new/resume/fork(anchor) -> configure model/effort/mode -> prompt -> close.
 */
export async function executeAgyAcp(
  bin: string,
  args: AgyAcpInvocation,
  env: NodeJS.ProcessEnv,
  spawnChild: (bin: string, flags: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess,
  terminateChild: (child: ChildProcess, signal: NodeJS.Signals) => void,
): Promise<AgyAcpResult> {
  const permMode: AgyAcpPermissionMode = args.planning
    ? 'planning'
    : args.settings.permissionMode === 'full-access'
      ? 'full-access'
      : 'workspace-write';
  const flags = ['acp', ...(permMode === 'full-access' ? ['--dangerously-skip-permissions'] : ['--sandbox'])];
  let cwd = args.cwd;
  try { cwd = realpathSync(args.cwd); } catch { /* Keep configured cwd if realpath fails. */ }

  const child = spawnChild(bin, flags, { cwd: args.cwd, env });
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
  child.stdin?.on('error', () => { /* ACP exited before reading. */ });
  const closed = new Promise<number | null>(resolve => {
    child.once('close', resolve);
    child.once('error', error => { stderr = (stderr + '\n' + error.message).trim(); resolve(null); });
  });

  try {
    args.onSpawn?.(child);
    if (args.stopped?.()) throw new Error('Stopped before launch');
  } catch (error) {
    terminateChild(child, 'SIGKILL');
    await closed;
    throw error;
  }

  let nextId = 1;
  const pendingRpc = new Map<number, {
    resolve: (result: Row) => void;
    reject: (error: Error) => void;
    timer?: NodeJS.Timeout;
  }>();
  const send = (payload: unknown) => {
    if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(JSON.stringify(payload) + '\n');
    }
  };
  const callRpc = (method: string, params: object, timeoutMs?: number): Promise<Row> => new Promise((resolve, reject) => {
    const id = nextId++;
    const entry: { resolve: (r: Row) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout } = { resolve, reject };
    if (timeoutMs) {
      entry.timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`AGY ACP ${method} timed out`));
      }, timeoutMs);
    }
    pendingRpc.set(id, entry);
    send({ jsonrpc: '2.0', id, method, params });
  });

  let sessionId: string | undefined;
  let promptStartedAt: number | undefined;
  let ttftMs: number | undefined;
  const markFirstEvent = () => {
    if (promptStartedAt !== undefined && ttftMs === undefined) {
      ttftMs = Math.round(performance.now() - promptStartedAt);
    }
  };

  let thoughtBuf = '';
  let msgBuf = '';
  let finalMessage = '';
  let lastMessageId: string | undefined;
  let answered = false;
  let seen = false;
  let promptRunning = false;
  const startedTools = new Set<string>();
  const finishedTools = new Set<string>();
  const activeTools = new Set<string>();
  let lastContextTokens: number | undefined;
  let lastContextWindow: number | undefined;
  let lastTurnUsage: unknown;

  const flushThought = () => {
    if (!thoughtBuf) return;
    const body = thoughtBuf;
    thoughtBuf = '';
    args.onEvent?.({ timestamp: now(), kind: 'thinking', title: 'Thinking', text: body, status: 'ok' });
  };
  const flushMessage = () => {
    if (!msgBuf) return;
    const body = msgBuf;
    msgBuf = '';
    if (body.trim()) {
      finalMessage = body;
      answered = true;
    }
    args.onEvent?.({ timestamp: now(), kind: 'message', title: 'Antigravity', text: body, status: 'ok' });
  };

  const handleUpdate = (update: Row) => {
    const kind = str(update.sessionUpdate);
    if (kind === 'usage_update') {
      const used = positiveNumber(update.used);
      const size = positiveNumber(update.size);
      if (used !== undefined) lastContextTokens = used;
      if (size !== undefined) lastContextWindow = size;
      const turnUsage = object(object(update._meta).antigravity).turnUsage;
      if (turnUsage && typeof turnUsage === 'object') lastTurnUsage = turnUsage;
      return;
    }
    if (!promptRunning) return;
    if (kind === 'agent_thought_chunk') {
      const chunk = str(object(update.content).text);
      if (!chunk) return;
      seen = true;
      markFirstEvent();
      thoughtBuf += chunk;
      return;
    }
    if (kind === 'agent_message_chunk') {
      const chunk = str(object(update.content).text);
      const mid = str(update.messageId);
      if (/^step-(?:0|[1-9]\d*)$/.test(mid)) lastMessageId = mid;
      if (!chunk) return;
      seen = true;
      markFirstEvent();
      flushThought();
      msgBuf += chunk;
      args.onDelta?.(chunk);
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const callId = str(update.toolCallId) || `${str(update.name)}:${startedTools.size}`;
      const name = str(update.name) || 'tool';
      const status = str(update.status);
      const input = update.rawInput ?? update.args;
      seen = true;
      markFirstEvent();
      if (!startedTools.has(callId)) {
        flushThought();
        flushMessage();
        startedTools.add(callId);
        activeTools.add(callId);
        answered = false;
        lastMessageId = undefined;
        args.onEvent?.({
          timestamp: now(), kind: 'tool_call', title: nativeToolTitle(name, input),
          text: typeof input === 'string' ? input : JSON.stringify(input ?? {}),
          toolName: name, status: 'running',
        });
      }
      if ((status === 'completed' || status === 'failed' || status === 'error') && !finishedTools.has(callId)) {
        finishedTools.add(callId);
        activeTools.delete(callId);
        const rawOutput = object(update.rawOutput);
        const exitCode = finiteNumber(rawOutput.exit_code, rawOutput.exitCode);
        const failed = status !== 'completed' || Boolean(rawOutput.error) || (exitCode !== undefined && exitCode !== 0);
        const body = extractToolOutputText(update);
        args.onEvent?.({
          timestamp: now(), kind: 'tool_result', title: name,
          text: typeof body === 'string' ? body : JSON.stringify(body),
          toolName: name, status: failed ? 'error' : 'ok',
        });
      }
    }
  };

  let failure = '';
  let streamFailed = false;

  onLines(child.stdout!, line => {
    if (streamFailed) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Row;
    try { msg = object(JSON.parse(trimmed)); } catch { return; }

    try {
      // Server -> client request (e.g., session/request_permission)
      if (typeof msg.method === 'string' && msg.id !== undefined) {
        if (msg.method === 'session/request_permission') {
          const decision = decideAgyAcpPermission(msg.params, permMode);
          const optionId = pickPermissionOptionId(object(msg.params).options, decision);
          if (optionId) {
            send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId } } });
          } else {
            send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
          }
        } else {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported by Trifold ACP client' } });
        }
        return;
      }

      // Server -> client notification
      if (typeof msg.method === 'string') {
        if (msg.method === 'session/update') {
          const params = object(msg.params);
          if (!sessionId || !params.sessionId || params.sessionId === sessionId) {
            handleUpdate(object(params.update));
          }
        }
        return;
      }

      // Response to our RPC request
      if (typeof msg.id === 'number') {
        const pending = pendingRpc.get(msg.id);
        if (!pending) return;
        pendingRpc.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          const err = object(msg.error);
          pending.reject(new Error(str(err.message) || JSON.stringify(msg.error)));
        } else {
          pending.resolve(object(msg.result));
        }
      }
    } catch (error) {
      streamFailed = true;
      const message = error instanceof Error ? error.message : String(error);
      failure ||= message;
      for (const [id, pending] of pendingRpc) {
        clearTimeout(pending.timer);
        pendingRpc.delete(id);
        pending.reject(new Error(message));
      }
      terminateChild(child, 'SIGKILL');
    }
  });

  child.once('close', () => {
    for (const [id, pending] of pendingRpc) {
      clearTimeout(pending.timer);
      pendingRpc.delete(id);
      const detail = stderr.trim();
      pending.reject(new Error(args.stopped?.()
        ? 'Stopped before completion'
        : detail ? `AGY ACP exited early: ${detail}` : 'AGY ACP exited unexpectedly'));
    }
  });

  let promptResult: Row | undefined;
  let cancelTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const start = performance.now();

  try {
    // 1. Initialize
    const initRes = await callRpc('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: ACP_CLIENT_INFO,
    }, 20_000);
    const agentCaps = object(initRes.agentCapabilities);
    const supportsImage = object(agentCaps.promptCapabilities).image === true;
    const supportsSystemAppend = object(object(object(agentCaps._meta).antigravity).systemPrompt).append === true;

    if (args.forkId && !hasAgyAcpForkCapability({ result: initRes })) {
      throw new Error('AGY CLI does not advertise ACP session/fork support.');
    }

    // 2. Open session (fork / resume / new) in the same process
    let sessionRes: Row;
    let verifiedForkPrePrompt = false;
    if (args.forkId) {
      sessionRes = await callRpc('session/fork', {
        sessionId: args.forkId,
        cwd,
        mcpServers: [],
        ...(args.forkAnchorId ? { _meta: { jetbrains: { air: { fork: { messageId: args.forkAnchorId } } } } } : {}),
      }, 20_000);
      const forkedId = str(sessionRes.sessionId);
      if (!forkedId || !/^\w[\w-]*$/.test(forkedId) || forkedId === args.forkId) {
        throw new Error('AGY ACP session/fork did not return a distinct valid session ID');
      }
      if (args.forkAnchorId) {
        const prePath = findAgySessionFile(forkedId);
        if (prePath?.endsWith('.jsonl')) {
          readAgyForkBaseline(prePath, args.forkAnchorId);
          verifiedForkPrePrompt = true;
        }
      }
      sessionId = forkedId;
    } else if (args.resumeId) {
      sessionRes = await callRpc('session/resume', { sessionId: args.resumeId, cwd, mcpServers: [] }, 20_000);
      sessionId = str(sessionRes.sessionId) || args.resumeId;
    } else {
      sessionRes = await callRpc('session/new', {
        cwd,
        mcpServers: [],
        ...(!args.planning && supportsSystemAppend
          ? { _meta: { antigravity: { systemPrompt: { append: WORKER_SYSTEM_APPEND } } } }
          : {}),
      }, 20_000);
      sessionId = str(sessionRes.sessionId);
      if (!sessionId || !/^\w[\w-]*$/.test(sessionId)) {
        throw new Error('AGY ACP session/new did not return a valid session ID');
      }
    }
    args.onSession?.(sessionId);
    args.onCancelReady?.(() => {
      if (sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    });

    // 3. Configure model, then re-read configOptions before configuring effort (switching model can reset effort)
    let activeConfigOptions = sessionRes.configOptions;
    let targetEffort = args.effort;
    const modelChange = resolveOptionChange(activeConfigOptions, 'model', args.model);
    if (modelChange?.impliedEffort && !targetEffort) targetEffort = modelChange.impliedEffort;
    if (modelChange?.value) {
      const updated = await callRpc('session/set_config_option', { sessionId, configId: 'model', value: modelChange.value }, 10_000);
      if (Array.isArray(updated.configOptions)) activeConfigOptions = updated.configOptions;
    }
    const effortChange = resolveOptionChange(activeConfigOptions, 'thought_level', targetEffort);
    if (effortChange?.value) {
      const updated = await callRpc('session/set_config_option', { sessionId, configId: 'thought_level', value: effortChange.value }, 10_000);
      if (Array.isArray(updated.configOptions)) activeConfigOptions = updated.configOptions;
    }
    const desiredMode = permMode === 'planning' ? 'plan' : permMode === 'full-access' ? 'auto' : 'accept-edits';
    const currentMode = str(object(sessionRes.modes).currentModeId);
    const availableModes = Array.isArray(object(sessionRes.modes).availableModes)
      ? (object(sessionRes.modes).availableModes as unknown[]).map(m => str(object(m).id))
      : [];
    if (desiredMode !== currentMode && (!availableModes.length || availableModes.includes(desiredMode))) {
      await callRpc('session/set_mode', { sessionId, modeId: desiredMode }, 10_000);
    }

    const reportedModel = Array.isArray(activeConfigOptions)
      ? str((activeConfigOptions as unknown[]).map(object).find(o => str(o.id) === 'model')?.currentValue)
      : str(object(sessionRes.models).currentModelId);
    if (reportedModel) args.onModel?.(reportedModel);

    if (args.stopped?.()) throw new Error('Stopped before launch');

    // 4. Send prompt with native multimodal blocks (zero argv prompt passing)
    const promptBlocks = buildAgyAcpPromptBlocks(
      args.prompt, join(args.dataDir, 'attachments'), Boolean(args.remote), supportsImage,
    );
    promptRunning = true;
    promptStartedAt = performance.now();

    const limit = args.planning?.timeoutMs ?? args.timeoutMs;
    let timedOut = false;
    if (limit) {
      const onTimeout = () => {
        if (!args.planning && args.shouldTimeout && !args.shouldTimeout()) {
          if (promptRunning) cancelTimer = setTimeout(onTimeout, limit);
          return;
        }
        timedOut = true;
        failure = args.planning ? 'Planner timed out' : RUN_TIMED_OUT;
        if (sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
        killTimer = setTimeout(() => {
          terminateChild(child, 'SIGTERM');
          setTimeout(() => terminateChild(child, 'SIGKILL'), 2000).unref();
        }, args.planning ? 500 : 2000);
      };
      cancelTimer = setTimeout(onTimeout, limit);
    }

    promptResult = await callRpc('session/prompt', { sessionId, prompt: promptBlocks });
    clearTimeout(cancelTimer);
    clearTimeout(killTimer);
    promptRunning = false;
    flushThought();
    flushMessage();

    if (timedOut && !failure) failure = args.planning ? 'Planner timed out' : RUN_TIMED_OUT;
    const stopReason = str(promptResult.stopReason);
    if (!failure && stopReason && stopReason !== 'end_turn') {
      failure = `AGY ACP stopped early (${stopReason})`;
    }

    // 5. Close session gracefully so transcript.jsonl is flushed to disk before exit
    try {
      await callRpc('session/close', { sessionId }, 3_000);
    } catch { /* Best-effort flush; exiting stdin below also closes cleanly. */ }

    if (args.forkId && args.forkAnchorId && !failure && !verifiedForkPrePrompt) {
      verifyAgyAcpForkCutoff(findAgySessionFile(sessionId), args.forkAnchorId, findAgySessionFile(args.forkId));
    }
  } catch (error) {
    promptRunning = false;
    if (!streamFailed) {
      try {
        flushThought();
        flushMessage();
      } catch (flushError) {
        console.warn('Failed to flush AGY ACP events on error', flushError);
      }
    }
    if (!failure) failure = error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(cancelTimer);
    clearTimeout(killTimer);
    child.stdin?.end();
    const term = setTimeout(() => terminateChild(child, 'SIGTERM'), 3000);
    const kill = setTimeout(() => terminateChild(child, 'SIGKILL'), 4500);
    await closed;
    clearTimeout(term);
    clearTimeout(kill);
    terminateChild(child, 'SIGKILL');
  }

  const rawUsage = promptResult?.usage ?? lastTurnUsage;
  const usage = parseAgyAcpUsage(rawUsage, lastContextTokens, lastContextWindow) ?? {};
  usage.durationMs = Math.round(performance.now() - (promptStartedAt ?? start));
  if (ttftMs !== undefined) usage.ttftMs = ttftMs;

  const unconfirmed = seen && !answered;
  const stopReason = str(promptResult?.stopReason);
  const anchorId = !failure && !unconfirmed && (!stopReason || stopReason === 'end_turn') ? lastMessageId : undefined;
  return {
    message: finalMessage,
    ...(anchorId ? { anchorId } : {}),
    usage,
    ...(failure ? { error: failure } : {}),
    stderr: stderr.trim(),
    unconfirmed,
    perTurnUsage: true,
  };
}
