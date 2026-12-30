import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Worker, workerData } from 'node:worker_threads';
import { createZstdDecompress, zstdDecompressSync } from 'node:zlib';
import { HARNESS_NAMES, RUN_TIMED_OUT } from '../../../shared/types.ts';
import type { HarnessKind, Run, RunUsage, SessionEvent } from '../../../shared/types.ts';

export { RUN_TIMED_OUT };

type Event = Omit<SessionEvent, 'index'>;
type Row = Record<string, unknown>;
interface Frame {
  events: Event[];
  mcpServers?: { name: string; status: string }[];
  sessionId?: string;
  /** A new main-thread assistant message supersedes the previous candidate, even without a usable ID. */
  anchorId?: string | null;
  model?: string;
  finalMessage?: string;
  /** Codex may send a phase-less message before the actual end of the turn. */
  turnComplete?: boolean;
  usage?: RunUsage;
  contextTokens?: number;
  contextWindows?: Record<string, number>;
  step?: { index: number; done: boolean };
  failure?: string;
  /** From a subagent: its tool calls say nothing about the main agent's reply. */
  subagent?: boolean;
  /** IDs of the tool calls and results in `events`, in order. */
  toolIds?: (string | number)[];
  /** Live answer text. Empty for output that is not answer text, such as thinking. */
  delta?: string;
}

function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function decode(line: string): Row {
  try { return object(JSON.parse(line)); }
  catch { return {}; }
}

function string(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join('\n');
  if (typeof value === 'string') return value;
  if (value == null) return '';
  // Do not store base64 image data as event text.
  if (object(value).type === 'image') return '[image]';
  return string(object(value).text) || JSON.stringify(value);
}

function event(timestamp: string, kind: Event['kind'], title: string, body: unknown, status?: Event['status']): Event {
  return { timestamp, kind, title, text: text(body), ...(status && { status }) };
}

export function compactionEvent(now: string, harness: HarnessKind): Event {
  const source = HARNESS_NAMES[harness];
  return {
    ...event(now, 'system', '上下文已压缩 · ' + source,
      '原生会话可能丢失早期细节。下游自动继承时将改用洁净新会话，注入 L0 卡片并按需跨读。'),
    contextCompacted: true,
  };
}

function isCodexCompaction(row: Row): boolean {
  if (row.type === 'compacted' || row.type === 'context_compacted') return true;
  if (row.type === 'event_msg') return object(row.payload).type === 'context_compacted';
  const item = object(row.item);
  return row.type === 'item.completed' && item.status !== 'failed' &&
    (item.type === 'context_compaction' || item.type === 'context_compacted');
}

function isAgyCompaction(type: unknown): boolean {
  const name = string(type).toLowerCase();
  return name === 'context_compacted' || name === 'context_compaction' || name === 'compact_boundary';
}

function isAgyCompactionCheckpoint(row: Row): boolean {
  if (row.type !== 'CHECKPOINT') return false;
  if (row.status != null && row.status !== 'DONE') return false;
  if (/^\s*#\s*Resuming from a compaction\b/i.test(string(row.content))) return true;
  // Structural signature fallback: AGY auto-compaction checkpoints are SYSTEM-authored LLM
  // summarization steps with positive input and output token counts.
  return row.source === 'SYSTEM'
    && positiveNumber(row.input_tokens, row.inputTokens) !== undefined
    && positiveNumber(row.output_tokens, row.outputTokens) !== undefined;
}

function agyAnchor(row: Row): string | undefined {
  if (row.type !== 'PLANNER_RESPONSE' && row.type !== 'AGENT_RESPONSE') return;
  if (row.status != null && row.status !== 'DONE') return;
  if (typeof row.step_index !== 'number' || !Number.isSafeInteger(row.step_index) || row.step_index < 0) return;
  if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) return;
  if (!string(row.content).trim()) return;
  return 'step-' + row.step_index;
}

function isCompactBoundary(row: Row): boolean {
  return row.type === 'system' && row.subtype === 'compact_boundary' && !row.parent_tool_use_id && !row.isSidechain;
}

function nativeCompactionDetector(harness: HarnessKind) {
  if (harness === 'codex') return isCodexCompaction;
  if (harness === 'claude' || harness === 'cursor') return isCompactBoundary;
  if (harness === 'dsh') {
    let summaryId = '';
    return (row: Row) => {
      const data = object(row.data);
      if (row.type === 'compaction/summary') summaryId = string(data.compactionId);
      if (row.type !== 'compaction/end') return false;
      const completed = !!summaryId && data.compactionId === summaryId && data.error === undefined;
      summaryId = '';
      return completed;
    };
  }
  // AGY writes ordinary checkpoints too. Auto-compaction writes a completed CHECKPOINT
  // starting with `# Resuming from a compaction`, while manual /compact precedes a CHECKPOINT.
  let manual = false;
  return (row: Row) => {
    if (row.type === 'USER_INPUT') {
      manual = /^\s*(?:<USER_REQUEST>\s*)?\/compact(?:\s|<\/USER_REQUEST>|$)/.test(string(row.content));
      return false;
    }
    if (row.type === 'SYSTEM_MESSAGE') return false;
    const compacted = isAgyCompaction(row.type) || isAgyCompactionCheckpoint(row) || (manual && row.type === 'CHECKPOINT');
    manual = false;
    return compacted;
  };
}

export function hasNativeCompaction(harness: HarnessKind, lines: Iterable<string>): boolean {
  const detect = nativeCompactionDetector(harness);
  for (const line of lines) {
    if (harness !== 'agy' && !line.includes('compact')) continue;
    if (detect(decode(line))) return true;
  }
  return false;
}

export function hasNativeCompactionBefore(
  harness: HarnessKind, lines: Iterable<string>, anchorId?: string | null,
): boolean {
  if (anchorId == null) return hasNativeCompaction(harness, lines);
  return inspectNativeAnchor(harness, lines, anchorId, false).compacted;
}

/** AGY CLI rejects `session/fork` for conversations that have invoked subagents (resume still works). */
export function hasAgySubagentInvocation(lines: Iterable<string>): boolean {
  for (const line of lines) {
    if (!line.includes('invoke_subagent')) continue;
    const row = decode(line);
    if (!Array.isArray(row.tool_calls)) continue;
    if (row.tool_calls.some(tc => string(object(tc).name) === 'invoke_subagent')) return true;
  }
  return false;
}

// Tolerant decoding is useful for displaying damaged transcripts, but cannot
// establish that an inherited prefix contains no compaction or later query.
function* checkedRows(lines: Iterable<string>) {
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = decode(line);
    if (!string(row.type)) throw new Error('Invalid native session record');
    yield row;
  }
}

function advancesHistory(harness: HarnessKind, row: Row): boolean {
  if (harness === 'claude') return isCompactBoundary(row) || (!!claudeMessage(row) && !row.parent_tool_use_id);
  if (harness === 'agy') {
    if (isAgyCompaction(row.type) || isAgyCompactionCheckpoint(row)) return true;
    const type = string(row.type);
    return type === 'USER_INPUT' || type === 'PLANNER_RESPONSE' || type === 'AGENT_RESPONSE'
      || type === 'GENERIC';
  }
  return isCodexCompaction(row) || row.type === 'turn_context' || row.type === 'response_item' ||
    (row.type === 'event_msg' && ['task_started', 'user_message', 'agent_message', 'task_complete', 'turn_aborted']
      .includes(string(object(row.payload).type)));
}

export function inspectNativeAnchor(harness: HarnessKind, lines: Iterable<string>, anchorId: string, checkTail = true) {
  return scanAnchor(harness, checkedRows(lines), anchorId, checkTail);
}

function scanAnchor(harness: HarnessKind, rows: Iterable<Row>, anchorId: string, checkTail: boolean) {
  const detect = nativeCompactionDetector(harness);
  const codex = harness === 'codex' ? codexRecords(true) : null;
  let compacted = false;
  let found = false;
  for (const row of rows) {
    if (found) {
      if (advancesHistory(harness, row)) return { compacted, atTail: false };
      continue;
    }
    if (detect(row)) compacted = true;
    // Finding compaction isn't proof that the requested prefix exists.
    const completed = codex ? codex(row, '').completed
      : harness === 'claude' ? claudeAnchor(row)
      : harness === 'agy' ? agyAnchor(row)
      : null;
    if (completed !== anchorId) continue;
    // A legacy completion inferred from the next turn cannot be the tip.
    if (!checkTail || (codex && object(row.payload).type !== 'task_complete')) return { compacted, atTail: false };
    found = true;
  }
  if (!found) throw new Error('Native session anchor not found');
  return { compacted, atTail: true };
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

function pickUsageObject(row: Row, fallback?: Row): Row {
  for (const candidate of [row.usage, row.token_usage, row.tokenUsage, fallback?.usage, fallback?.token_usage, fallback?.tokenUsage]) {
    const obj = object(candidate);
    if (Object.keys(obj).length) return obj;
  }
  return {};
}

function usage(row: Row, fallback?: Row): RunUsage | undefined {
  const values = pickUsageObject(row, fallback);
  const inputDetails = object(values.input_tokens_details);
  const promptDetails = object(values.prompt_tokens_details);
  const usageCost = object(values.cost);
  const rowCost = object(row.cost);
  const fallbackCost = object(fallback?.cost);

  const input = finiteNumber(
    values.input_tokens,
    values.inputTokens,
    values.prompt_tokens,
    values.promptTokens,
    values.prompt_token_count,
    values.promptTokenCount,
  );
  const cachedInput = finiteNumber(
    values.cached_input_tokens,
    values.cachedInputTokens,
    values.cache_read_input_tokens,
    values.cacheReadInputTokens,
    values.cache_read_tokens,
    values.cacheReadTokens,
    values.cached_content_token_count,
    values.cachedContentTokenCount,
    values.cached_tokens,
    values.cachedTokens,
    inputDetails.cached_tokens,
    promptDetails.cached_tokens,
  );
  const cacheWrite = finiteNumber(
    values.cache_creation_input_tokens,
    values.cacheCreationInputTokens,
    values.cache_write_input_tokens,
    values.cacheWriteInputTokens,
    values.cache_write_tokens,
    values.cacheWriteTokens,
    values.cache_creation_tokens,
    values.cacheCreationTokens,
    inputDetails.cache_creation_tokens,
    promptDetails.cache_creation_tokens,
  );
  const output = finiteNumber(
    values.output_tokens,
    values.outputTokens,
    values.completion_tokens,
    values.completionTokens,
    values.candidates_token_count,
    values.candidatesTokenCount,
  );
  const contextTokens = positiveNumber(
    values.context_tokens,
    values.contextTokens,
  );
  const contextWindow = positiveNumber(
    values.context_window,
    values.contextWindow,
    values.model_context_window,
    values.modelContextWindow,
  );
  const ttftMs = finiteNumber(
    values.ttft_ms,
    values.ttftMs,
    values.time_to_first_token_ms,
    values.timeToFirstTokenMs,
    row.ttft_ms,
    row.ttftMs,
    fallback?.ttft_ms,
    fallback?.ttftMs,
  );
  const durationMs = finiteNumber(
    row.duration_ms,
    row.durationMs,
    values.duration_ms,
    values.durationMs,
    fallback?.duration_ms,
    fallback?.durationMs,
  );
  const durationSeconds = finiteNumber(
    row.duration_seconds,
    row.durationSeconds,
    values.duration_seconds,
    values.durationSeconds,
    fallback?.duration_seconds,
    fallback?.durationSeconds,
  );
  const costUsd = finiteNumber(
    values.cost_usd,
    values.costUsd,
    values.total_cost_usd,
    values.totalCostUsd,
    values.cost,
    usageCost.usd,
    usageCost.total_usd,
    usageCost.totalUsd,
    row.cost_usd,
    row.costUsd,
    row.total_cost_usd,
    row.totalCostUsd,
    row.cost,
    rowCost.usd,
    rowCost.total_usd,
    rowCost.totalUsd,
    fallback?.cost_usd,
    fallback?.costUsd,
    fallback?.total_cost_usd,
    fallback?.totalCostUsd,
    fallback?.cost,
    fallbackCost.usd,
    fallbackCost.total_usd,
    fallbackCost.totalUsd,
  );

  const result: RunUsage = {};
  if (input !== undefined) result.inputTokens = input;
  if (cachedInput !== undefined) result.cachedInputTokens = cachedInput;
  if (cacheWrite !== undefined) result.cacheWriteTokens = cacheWrite;
  if (output !== undefined) result.outputTokens = output;
  if (contextTokens !== undefined) result.contextTokens = Math.round(contextTokens);
  if (contextWindow !== undefined) result.contextWindow = Math.round(contextWindow);
  if (ttftMs !== undefined) result.ttftMs = Math.round(ttftMs);
  if (durationMs !== undefined) result.durationMs = Math.round(durationMs);
  else if (durationSeconds !== undefined) result.durationMs = Math.round(durationSeconds * 1000);
  if (costUsd !== undefined) result.costUsd = costUsd;
  return Object.keys(result).length ? result : undefined;
}

export type CumulativeTokenCounts = Required<Pick<RunUsage, 'inputTokens' | 'cachedInputTokens' | 'cacheWriteTokens' | 'outputTokens'>>;

export interface RolloutUsageSnapshot {
  cumulative: CumulativeTokenCounts;
  contextTokens?: number;
  contextWindow?: number;
}

function* codexTailWindows(filePath: string) {
  const fd = openSession(filePath);
  if (fd === null) return;
  try {
    const size = fstatSync(fd).size;
    for (let length = 16384; ; length *= 2) {
      const start = Math.max(0, size - length);
      const buffer = Buffer.alloc(size - start);
      const bytes = readSync(fd, buffer, 0, buffer.length, start);
      const lines = buffer.toString('utf8', 0, bytes).split('\n');
      if (start) lines.shift();
      yield { lines, start };
      if (!start) return;
    }
  } finally {
    closeSync(fd);
  }
}

function codexUsageSnapshot(info: Row): RolloutUsageSnapshot | null {
  const counts = usage({ usage: info.total_token_usage });
  if (counts?.inputTokens === undefined) return null;
  const lastCounts = usage({ usage: info.last_token_usage });
  const contextTokens = positiveNumber(lastCounts?.inputTokens);
  const contextWindow = positiveNumber(info.model_context_window);
  return {
    cumulative: {
      inputTokens: counts.inputTokens,
      cachedInputTokens: counts.cachedInputTokens ?? 0,
      cacheWriteTokens: counts.cacheWriteTokens ?? 0,
      outputTokens: counts.outputTokens ?? 0,
    },
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow: Math.round(contextWindow) } : {}),
  };
}

export function readCodexRolloutUsage(filePath: string): RolloutUsageSnapshot | null {
  function snapshot(line: string) {
    if (!line.includes('total_token_usage')) return null;
    const row = decode(line);
    const payload = object(row.payload);
    return row.type === 'event_msg' && payload.type === 'token_count' ? codexUsageSnapshot(object(payload.info)) : null;
  }
  if (filePath.endsWith('.zst')) {
    let last: RolloutUsageSnapshot | null = null;
    try {
      for (const line of zstdLines(filePath, undefined, CODEX_TRANSCRIPT_LIMIT)) last = snapshot(line) ?? last;
      return last;
    } catch (error) {
      console.warn('Cannot read compressed Codex rollout', error);
      return null;
    }
  }
  for (const { lines } of codexTailWindows(filePath)) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const result = snapshot(lines[i]);
      if (result) return result;
    }
  }
  return null;
}

// A fork either copies the source prefix or references it via session_meta.payload.history_base.
// Validate identity, cutoff and accounting from the resolved history before mutating it with exec resume.
export function readCodexForkBaseline(
  path: string,
  id: string,
  anchor: string,
  resolveBase?: (threadId: string) => string | null,
): CumulativeTokenCounts {
  let baseline: CumulativeTokenCounts | undefined;
  function* forkRows() {
    for (const row of checkedRows(codexRolloutLines(path, resolveBase, { expectedId: id, strictBase: true }))) {
      const payload = object(row.payload);
      if (row.type === 'event_msg' && payload.type === 'task_started') baseline = undefined;
      if (row.type === 'event_msg' && payload.type === 'token_count' && payload.info != null) {
        baseline = codexUsageSnapshot(object(payload.info))?.cumulative;
        if (!baseline) throw new Error('Invalid Codex fork usage');
      }
      yield row;
    }
  }
  const { atTail, compacted } = scanAnchor('codex', forkRows(), anchor, true);
  if (!atTail || compacted || !baseline) throw new Error('Cannot verify Codex fork cutoff or usage baseline');
  return baseline;
}

export function readCodexLastCompletedTurnId(filePath: string): string | null {
  const windows = filePath.endsWith('.zst') ? [{ lines: zstdLines(filePath), start: 0 }] : codexTailWindows(filePath);
  for (const { lines, start } of windows) {
    const records = codexRecords(true);
    let last: string | undefined;
    let inTurn = !start;
    for (const line of lines) {
      const row = decode(line);
      if (row.type === 'turn_context' || (row.type === 'event_msg' && object(row.payload).type === 'task_started')) inTurn = true;
      if (inTurn) last = records(row, '').completed ?? last;
    }
    if (last) return last;
  }
  return null;
}

export function readCodexCumulativeUsage(filePath: string): CumulativeTokenCounts | null {
  return readCodexRolloutUsage(filePath)?.cumulative ?? null;
}

function agyUsage(row: Row, fallback?: Row): RunUsage | undefined {
  const counts = usage(row, fallback);
  if (!counts) return;
  // Antigravity reports uncached input separately from cache reads and writes.
  if (counts.inputTokens !== undefined) {
    counts.inputTokens += (counts.cachedInputTokens ?? 0) + (counts.cacheWriteTokens ?? 0);
  }
  return counts;
}

interface AgyUsageAccumulator {
  summed?: RunUsage;
  contextTokens?: number;
  contextWindow?: number;
}

function accumulateAgyRow(acc: AgyUsageAccumulator, row: Row): boolean {
  const step = agyUsage({ usage: row });
  if (!step || (step.inputTokens === undefined && step.cachedInputTokens === undefined && step.outputTokens === undefined)) {
    return false;
  }
  const prev = acc.summed;
  acc.summed = {
    ...(prev?.inputTokens !== undefined || step.inputTokens !== undefined
      ? { inputTokens: (prev?.inputTokens ?? 0) + (step.inputTokens ?? 0) } : {}),
    ...(prev?.cachedInputTokens !== undefined || step.cachedInputTokens !== undefined
      ? { cachedInputTokens: (prev?.cachedInputTokens ?? 0) + (step.cachedInputTokens ?? 0) } : {}),
    ...(prev?.cacheWriteTokens !== undefined || step.cacheWriteTokens !== undefined
      ? { cacheWriteTokens: (prev?.cacheWriteTokens ?? 0) + (step.cacheWriteTokens ?? 0) } : {}),
    ...(prev?.outputTokens !== undefined || step.outputTokens !== undefined
      ? { outputTokens: (prev?.outputTokens ?? 0) + (step.outputTokens ?? 0) } : {}),
  };
  if (step.inputTokens && step.inputTokens > 0) acc.contextTokens = step.inputTokens;
  if (step.contextWindow !== undefined) acc.contextWindow = step.contextWindow;
  return true;
}

export function readAgyLastCompletedAnchor(filePath: string): string | null {
  if (!filePath.endsWith('.jsonl')) return null;
  let last: string | null = null;
  for (const line of jsonlLines(filePath)) {
    if (!line.trim()) continue;
    const row = decode(line);
    const anchor = agyAnchor(row);
    if (anchor) {
      last = anchor;
      continue;
    }
    const type = string(row.type);
    if (type === 'USER_INPUT' || type === 'GENERIC' || type === 'PLANNER_RESPONSE' || type === 'AGENT_RESPONSE') {
      last = null;
    }
  }
  return last;
}

/**
 * Verify a lazily materialized AGY ACP anchored fork transcript actually cut off at `anchorId`
 * (no compaction before `anchorId`, and at most the single new turn after `anchorId`).
 *
 * Supports both AGY transcript layouts:
 * - Delta-only (real `agy acp`): forked `transcript.jsonl` omits inherited prefix rows `0..anchorStep`
 *   and starts at `step_index = anchorStep + 1`; prefix anchor & compaction state are verified on `sourceFilePath`.
 * - Full-prefix: forked `transcript.jsonl` includes rows up to `anchorId` followed by the new turn.
 */
export function verifyAgyAcpForkCutoff(
  filePath: string | null,
  anchorId: string,
  sourceFilePath?: string | null,
): void {
  if (!filePath || !filePath.endsWith('.jsonl')) {
    throw new Error('Cannot verify AGY ACP fork cutoff: missing fork transcript');
  }
  const anchorMatch = /^step-(\d+)$/.exec(anchorId);
  const anchorStep = anchorMatch ? Number(anchorMatch[1]) : NaN;
  if (!Number.isSafeInteger(anchorStep) || anchorStep < 0) {
    throw new Error('Cannot verify AGY ACP fork cutoff or compaction state');
  }
  const detect = nativeCompactionDetector('agy');
  let mode: 'delta' | 'full' | null = null;
  let found = false;
  let compacted = false;
  let sawFirstTurnAfter = false;
  let userInputsAfter = 0;
  for (const row of checkedRows(jsonlLines(filePath))) {
    if (mode === null) {
      const firstStep = typeof row.step_index === 'number' && Number.isSafeInteger(row.step_index)
        ? row.step_index : null;
      if (firstStep !== null && firstStep > anchorStep) {
        if (firstStep !== anchorStep + 1) {
          throw new Error('Cannot verify AGY ACP fork cutoff: forked transcript contains history after anchor');
        }
        mode = 'delta';
        found = true;
      } else {
        mode = 'full';
      }
    }
    if (mode === 'delta' && typeof row.step_index === 'number' && row.step_index <= anchorStep) {
      throw new Error('Cannot verify AGY ACP fork cutoff or compaction state');
    }
    if (!found) {
      if (detect(row)) compacted = true;
      if (agyAnchor(row) === anchorId) found = true;
      continue;
    }
    if (!advancesHistory('agy', row)) continue;
    if (string(row.type) === 'USER_INPUT') {
      userInputsAfter++;
      sawFirstTurnAfter = true;
      if (userInputsAfter > 1) {
        throw new Error('Cannot verify AGY ACP fork cutoff: forked transcript contains excluded turns');
      }
      continue;
    }
    if (!sawFirstTurnAfter) {
      throw new Error('Cannot verify AGY ACP fork cutoff: forked transcript contains history after anchor');
    }
  }
  if (!found || compacted || (mode === 'delta' && userInputsAfter !== 1)) {
    throw new Error('Cannot verify AGY ACP fork cutoff or compaction state');
  }
  if (mode === 'delta') {
    if (!sourceFilePath || !sourceFilePath.endsWith('.jsonl')) {
      throw new Error('Cannot verify AGY ACP fork cutoff or compaction state');
    }
    let src: { compacted: boolean; atTail: boolean };
    try {
      src = inspectNativeAnchor('agy', jsonlLines(sourceFilePath), anchorId, false);
    } catch {
      throw new Error('Cannot verify AGY ACP fork cutoff or compaction state');
    }
    if (src.compacted) {
      throw new Error('Cannot verify AGY ACP fork cutoff or compaction state');
    }
  }
}

/** Verify an anchored AGY fork transcript stops cleanly at `anchorId` without compaction and sum its baseline usage. */
export function readAgyForkBaseline(filePath: string, anchorId: string): CumulativeTokenCounts {
  if (!filePath.endsWith('.jsonl')) throw new Error('Missing or unreadable AGY fork transcript');
  const acc: AgyUsageAccumulator = {};
  function* forkRows() {
    for (const row of checkedRows(jsonlLines(filePath))) {
      accumulateAgyRow(acc, row);
      yield row;
    }
  }
  const { atTail, compacted } = scanAnchor('agy', forkRows(), anchorId, true);
  if (!atTail || compacted) throw new Error('Cannot verify AGY fork cutoff or compaction state');
  return {
    inputTokens: acc.summed?.inputTokens ?? 0,
    cachedInputTokens: acc.summed?.cachedInputTokens ?? 0,
    cacheWriteTokens: acc.summed?.cacheWriteTokens ?? 0,
    outputTokens: acc.summed?.outputTokens ?? 0,
  };
}

export function readAgyTranscriptUsage(filePath: string): RolloutUsageSnapshot | null {
  if (!filePath.endsWith('.jsonl')) return null;
  let textContent: string;
  try {
    textContent = readTranscriptText(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const acc: AgyUsageAccumulator = {};
  for (const line of textContent.split('\n')) {
    if (!line.trim()) continue;
    accumulateAgyRow(acc, decode(line));
  }
  if (!acc.summed) return null;
  return {
    cumulative: {
      inputTokens: acc.summed.inputTokens ?? 0,
      cachedInputTokens: acc.summed.cachedInputTokens ?? 0,
      cacheWriteTokens: acc.summed.cacheWriteTokens ?? 0,
      outputTokens: acc.summed.outputTokens ?? 0,
    },
    ...(acc.contextTokens !== undefined ? { contextTokens: acc.contextTokens } : {}),
    ...(acc.contextWindow !== undefined ? { contextWindow: acc.contextWindow } : {}),
  };
}

export function parseCodexStreamLine(line: string, now = new Date().toISOString()): Frame {
  const row = decode(line);
  if (isCodexCompaction(row)) return { events: [compactionEvent(now, 'codex')] };
  const item = object(row.item);
  const started = row.type === 'item.started';
  switch (row.type) {
    case 'thread.started':
      return { sessionId: string(row.thread_id), events: [event(now, 'system', 'Codex thread', row.thread_id)] };
    case 'turn.started':
      return { turnComplete: false, events: [event(now, 'system', 'Turn started', '', 'running')] };
    case 'turn.completed':
      return { turnComplete: true, usage: usage(row), events: [event(now, 'usage', 'Turn completed', row.usage, 'ok')] };
    case 'turn.failed':
    case 'error': {
      const failure = text(object(row.error).message ?? row.message ?? row.error) || 'Codex error';
      // Codex also emits recoverable network retries as top-level errors.
      return { failure: row.type === 'turn.failed' ? failure : undefined,
        events: [event(now, 'error', 'Codex error', failure, 'error')] };
    }
    case 'item.started':
    case 'item.completed':
      break;
    default:
      return { events: [] };
  }
  switch (item.type) {
    case 'agent_message':
      if (!started && string(item.text)) {
        // Codex marks progress text itself. Older versions send no phase.
        return { turnComplete: item.phase === 'final_answer', finalMessage: item.phase === 'commentary' ? undefined : string(item.text),
          events: [event(now, 'message', 'Codex', item.text)] };
      }
      break;
    case 'reasoning':
      if (item.text) return { events: [event(now, 'thinking', 'Reasoning', item.text)] };
      break;
    case 'command_execution':
    case 'file_change':
    case 'collab_tool_call':
    case 'mcp_tool_call': {
      const name = string(item.tool) || item.type;
      const failed = item.status === 'failed' || Boolean(item.error) || Boolean(item.exit_code);
      const body = started ? item.command ?? item.arguments ?? item.changes
        : item.error ?? item.aggregated_output ?? item.result ?? item.changes;
      const result = event(now, started ? 'tool_call' : 'tool_result', string(item.command) || (started ? nativeToolTitle(name, body) : name),
        body, started ? 'running' : failed ? 'error' : 'ok');
      return { toolIds: [string(item.id)], events: [{ ...result, toolName: name }] };
    }
    case 'sleep': {
      const durationMs = finiteNumber(item.duration_ms, item.durationMs);
      const duration = durationMs === undefined ? '' : durationMs >= 1000
        ? `${Math.round(durationMs / 100) / 10}s`
        : `${Math.round(durationMs)}ms`;
      const body = duration ? `Sleeping for ${duration}` : 'Sleeping';
      return {
        events: [{
          ...event(now, started ? 'tool_call' : 'tool_result', started ? (duration ? `sleep: ${duration}` : 'sleep') : 'sleep',
            body, started ? 'running' : 'ok'),
          toolName: 'sleep',
        }],
      };
    }
    case 'error': {
      const msg = text(item.message ?? item.text);
      // Codex reports only problems that do not stop the turn this way, mostly about the user's own configuration.
      return { events: [event(now, 'system', 'Codex notice', msg, 'ok')] };
    }
  }
  return { events: [] };
}

const stepKinds = new Map<string, Event['kind']>([
  ['user_input', 'user'], ['agent_response', 'message'], ['planner_response', 'message'],
  ['thinking', 'thinking'], ['reasoning', 'thinking'], ['tool_call', 'tool_call'],
  ['tool_result', 'tool_result'], ['error', 'error'],
]);

export function parseAgyStreamLine(line: string, now = new Date().toISOString()): Frame {
  const row = decode(line);
  const data = object(row[string(row.event)]);
  const sessionId = string(row.conversation_id ?? data.conversation_id) || undefined;
  if (isAgyCompaction(row.event)) {
    const complete = data.state === undefined || data.state === 'DONE';
    return { sessionId, events: complete ? [compactionEvent(now, 'agy')] : [] };
  }
  switch (row.event) {
    case 'init':
      return { sessionId, model: string(data.model) || undefined, events: [event(now, 'system', 'Antigravity', data.model)] };
    case 'step_update': {
      if (typeof data.step_index !== 'number') break;
      const done = data.state === 'DONE';
      const type = string(data.step_type);
      const checkpointText = string(data.text || data.text_delta);
      if (isAgyCompaction(type) || (type === 'checkpoint' && done && /^\s*#\s*Resuming from a compaction\b/i.test(checkpointText))) {
        return { sessionId, events: done ? [compactionEvent(now, 'agy')] : [] };
      }
      const toolInfo = object(data.tool_info);
      const name = string(data.tool_name ?? toolInfo.name ?? object(data.tool_call).name);
      const stepUsage = agyUsage(data, row);
      const contextTokens = stepUsage?.inputTokens && stepUsage.inputTokens > 0 ? stepUsage.inputTokens : undefined;
      if (type === 'tool') {
        const exitCode = finiteNumber(toolInfo.exit_code, data.exit_code);
        const error = toolInfo.error ?? data.error;
        const failed = data.state === 'ERROR' || Boolean(error) || (done && exitCode !== undefined && exitCode !== 0);
        const ended = done || data.state === 'ERROR';
        const kind: Event['kind'] = ended ? 'tool_result' : 'tool_call';
        const body = data.state === 'ERROR' ? object(error).message ?? error
          : ended ? (toolInfo.output ?? toolInfo.result ?? (error ? object(error).message ?? error : undefined) ?? toolInfo.parameters)
          : (toolInfo.parameters ?? data.tool_call);
        const e = event(now, kind, ended ? name || 'tool' : nativeToolTitle(name, body), body, failed ? 'error' : done ? 'ok' : 'running');
        if (name) e.toolName = name;
        return { sessionId, toolIds: [data.step_index], usage: stepUsage, ...(contextTokens !== undefined ? { contextTokens } : {}), events: [e] };
      }
      const kind = stepKinds.get(type) ?? 'system';
      const body = data.text_delta || data.text || data.tool_call || data.tool_result;
      const e = event(now, kind, name || (kind === 'message' ? 'Antigravity' : type), body, kind === 'error' ? 'error' : done ? 'ok' : 'running');
      if (name) e.toolName = name;
      return { sessionId, step: { index: data.step_index, done }, usage: stepUsage,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        events: body || kind === 'tool_call' || kind === 'tool_result' ? [e] : [] };
    }
    case 'error':
    case 'result': {
      const finishedReason = string(data.finished_reason ?? row.finished_reason);
      const earlyFailure = finishedReason === 'print_timeout' || finishedReason === 'interrupted' || finishedReason === 'error';
      if (row.event === 'error' || data.status === 'ERROR' || earlyFailure) {
        const failure = text(object(data.error).message ?? data.error ?? data.response ?? row.message ?? row.error)
          || (earlyFailure ? `Antigravity finished early (${finishedReason})` : 'Antigravity error');
        return { sessionId, usage: agyUsage(data, row), failure, events: [event(now, 'error', 'Antigravity error', failure, 'error')] };
      }
      const finalMessage = string(data.response);
      const turnComplete = data.status === 'SUCCESS' || (data.status === undefined && typeof data.response === 'string');
      return { sessionId, finalMessage, turnComplete, usage: agyUsage(data, row),
        events: finalMessage ? [event(now, 'message', 'Antigravity', finalMessage, 'ok')] : [] };
    }
  }
  return { events: [] };
}

function claudeMessageContextTokens(raw: unknown): number | undefined {
  const step = usage({ usage: raw });
  if (!step || step.inputTokens === undefined) return undefined;
  const total = step.inputTokens + (step.cachedInputTokens ?? 0) + (step.cacheWriteTokens ?? 0);
  return total > 0 ? total : undefined;
}

/** Where a session file ended when a run started, to tell the run's own rows from earlier ones. */
export interface SessionPrefix { path: string; bytes: number; digest: string }

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
function readSession(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return readFileSync(fd); } finally { closeSync(fd); }
}

export function sessionPrefix(path: string): SessionPrefix | undefined {
  if (!path.endsWith('.jsonl')) return;
  try {
    const data = readSession(path);
    return { path, bytes: data.length, digest: sha256(data) };
  } catch { /* Unknown: earlier usage must not be counted again. */ }
}

/** The rows after the prefix. Throws when the file no longer starts with it. */
function rowsAfter(path: string, prefix?: SessionPrefix): Row[] {
  const data = readSession(path);
  if (prefix && sha256(data.subarray(0, prefix.bytes)) !== prefix.digest) throw new Error('Session history changed');
  return data.subarray(prefix?.bytes ?? 0).toString('utf8').split('\n').map(decode);
}

const tokenKeys = ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens'] as const;
type TokenCounts = Pick<RunUsage, typeof tokenKeys[number]>;

function codexTotal(row: Row): TokenCounts | undefined {
  const payload = object(row.payload);
  const info = object(payload.info);
  if (row.type === 'event_msg' && payload.type === 'token_count' && 'total_token_usage' in info) {
    return usage({ usage: info.total_token_usage }) ?? {};
  }
}

// Codex records session totals: subtract the total from before the run, counter by counter.
function codexUsageSince(path: string, before: SessionPrefix | undefined, resolveBase: (id: string) => string | null) {
  const sameFile = before?.path === path;
  const total = rowsAfter(path, sameFile ? before : undefined).map(codexTotal).findLast(Boolean);
  if (!total || !before) return total;
  let prior: TokenCounts | undefined;
  let startedEmpty: boolean | undefined;
  for (const row of checkedRows(codexRolloutLines(before.path, resolveBase, { maxBytes: before.bytes }))) {
    if (row.type === 'session_meta') startedEmpty = startedEmpty !== false && object(row.payload).forked_from_id == null;
    prior = codexTotal(row) ?? prior;
  }
  // Without any record the total was zero, unless a fork inherited one.
  if (!prior && !startedEmpty) return;
  const own: TokenCounts = {};
  for (const key of tokenKeys) {
    const value = total[key], earlier = prior ? prior[key] : 0;
    if (value !== undefined && earlier !== undefined && value >= earlier) own[key] = value - earlier;
  }
  // A fork can start with a copy of the parent's last record.
  return sameFile || tokenKeys.some(key => own[key]) ? own : undefined;
}

// Claude repeats a message's usage on each content block, and a resumed transcript keeps earlier messages.
function claudeUsageSince(path: string, since: string) {
  const messages = new Map<string, Row>();
  for (const row of rowsAfter(path)) {
    if (row.type !== 'assistant' || !(Date.parse(string(row.timestamp)) >= Date.parse(since))) continue;
    const message = claudeMessage(row);
    if (!message || message.model === '<synthetic>' || row.is_api_error_message || row.parent_tool_use_id) continue;
    const id = string(message.id);
    messages.set(id, { ...messages.get(id), ...object(message.usage) });
  }
  return stepUsage(messages.values());
}

// Claude and AGY both report uncached input separately from cache reads and writes.
function stepUsage(steps: Iterable<Row>) {
  const acc: AgyUsageAccumulator = {};
  for (const step of steps) accumulateAgyRow(acc, step);
  return acc.summed;
}

/**
 * Usage of a stopped or timed-out run: its CLI never printed the final counts, but the session file has them up to
 * the last request. A lower bound. A counter that may include earlier runs stays unknown.
 */
export function cutShortUsage(
  run: Pick<Run, 'harness' | 'mode' | 'startedAt'>, reported: RunUsage | undefined, path: string | null,
  before: SessionPrefix | undefined, resolveBase: (id: string) => string | null, perTurnUsage = false,
): RunUsage | undefined {
  const { costUsd, ...counts }: RunUsage = reported ?? {}; // The cost covers only the turns the CLI reported.
  const cumulative = !perTurnUsage && (run.harness === 'codex' || run.harness === 'agy');
  const inherited = cumulative && run.mode === 'resume';
  // The CLI can report totals of the whole session here.
  if (inherited) for (const key of tokenKeys) delete counts[key];
  let own: TokenCounts | undefined;
  try {
    if (path && run.harness === 'claude') own = claudeUsageSince(path, run.startedAt);
    else if (path && cumulative && (before || !inherited)) {
      own = run.harness === 'codex' ? codexUsageSince(path, before, resolveBase) : stepUsage(rowsAfter(path, before));
    }
  } catch (error) {
    console.warn('Cannot read native usage of a cut-short run', error);
  }
  for (const key of tokenKeys) {
    // Both are lower bounds: the CLI misses the last turn, the session file misses Claude subagents.
    if (own?.[key] !== undefined) counts[key] = Math.max(own[key], counts[key] ?? 0);
  }
  if (tokenKeys.some(key => counts[key] !== undefined)) counts.partial = true;
  return Object.keys(counts).length ? counts : undefined;
}

function claudeContextWindows(row: Row): Record<string, number> | undefined {
  const windows: Record<string, number> = {};
  for (const map of [object(row.modelUsage), object(row.model_usage_since_last_result)]) {
    for (const [name, entry] of Object.entries(map)) {
      const win = positiveNumber(object(entry).contextWindow, object(entry).context_window);
      if (win !== undefined && windows[name] === undefined) windows[name] = Math.round(win);
    }
  }
  return Object.keys(windows).length ? windows : undefined;
}

function claudeUsage(row: Row): { usage?: RunUsage; contextWindows?: Record<string, number> } {
  const counts = usage(row);
  const contextWindows = claudeContextWindows(row);
  if (!counts) return contextWindows ? { contextWindows } : {};
  // total_cost_usd covers the whole session, including the turns before a resume or fork.
  delete counts.costUsd;
  if (row.model_usage_since_last_result) {
    // Unlike usage, this includes subagents. It is empty when an earlier result already counted the turn.
    for (const key of ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens'] as const) delete counts[key];
    const models = Object.values(object(row.model_usage_since_last_result)).map(object);
    for (const model of models) {
      const { ttftMs, durationMs, contextTokens, contextWindow, partial, ...own } = usage({ usage: model, cost_usd: model.costUSD }) ?? {};
      for (const key of Object.keys(own) as (keyof typeof own)[]) counts[key] = (counts[key] ?? 0) + own[key]!;
    }
    // A partial cost would look like the full price.
    if (models.some(model => finiteNumber(model.costUSD) === undefined)) delete counts.costUsd;
  }
  // Input excludes cache reads and writes here, unlike the other harnesses.
  if (counts.inputTokens !== undefined) {
    counts.inputTokens += (counts.cachedInputTokens ?? 0) + (counts.cacheWriteTokens ?? 0);
  }
  if (counts.contextWindow === undefined && contextWindows) {
    const unique = new Set(Object.values(contextWindows));
    if (unique.size === 1) counts.contextWindow = [...unique][0];
  }
  return { usage: counts, ...(contextWindows ? { contextWindows } : {}) };
}

function nativeId(value: unknown): string | undefined {
  return typeof value === 'string' && /^\w[\w-]*$/.test(value) ? value : undefined;
}

function claudeAnchor(row: Row): string | undefined {
  if (row.type !== 'assistant' || row.parent_tool_use_id || row.is_api_error_message) return;
  const message = claudeMessage(row);
  if (!message || (message.stop_reason != null && !['end_turn', 'stop_sequence'].includes(string(message.stop_reason)))) return;
  const content = message.content;
  if (Array.isArray(content)) {
    if (content.some(b => b?.type === 'tool_use') || !content.some(b => b?.type === 'text' && string(b.text).trim())) return;
  } else if (!string(content).trim()) return;
  return nativeId(row.uuid);
}

export function hasClaudeMainThreadMessage(filePath: string, uuid: string): boolean {
  if (!nativeId(uuid)) return false;
  try {
    return !hasNativeCompactionBefore('claude', jsonlLines(filePath), uuid);
  } catch { return false; }
}

export function parseClaudeStreamLine(line: string, now = new Date().toISOString()): Frame {
  const row = decode(line);
  const blocks = object(row.message).content;
  switch (row.type) {
    case 'system':
      if (isCompactBoundary(row)) return { events: [compactionEvent(now, 'claude')] };
      // User hooks also emit system rows. Only init describes the session.
      if (row.subtype !== 'init') break;
      return {
        sessionId: string(row.session_id) || undefined,
        model: string(row.model) || undefined,
        ...(Array.isArray(row.mcp_servers) && { mcpServers: row.mcp_servers.map(s => ({
          name: string(object(s).name), status: string(object(s).status),
        })) }),
        events: [event(now, 'system', 'Claude Code', row.model)],
      };
    case 'assistant': {
      // The result row reports API errors. Do not also record them as an answer.
      if (row.is_api_error_message || !Array.isArray(blocks)) break;
      const subagent = Boolean(row.parent_tool_use_id || row.isSidechain);
      const contextTokens = !subagent
        ? claudeMessageContextTokens(object(row.message).usage)
        : undefined;
      return {
        ...(!row.parent_tool_use_id && claudeMessage(row) && { anchorId: claudeAnchor(row) ?? null }),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(subagent ? { subagent } : {}),
        toolIds: blocks.map(object).filter(block => block.type === 'tool_use').map(block => string(block.id)),
        events: blocks.map(object).flatMap((block): Event[] => {
          const name = string(block.name);
          switch (block.type) {
            // A subagent's text is not this Point's answer.
            case 'text': return string(block.text) && !subagent
              ? [event(now, 'message', 'Claude Code', block.text)] : [];
            case 'thinking': return string(block.thinking) ? [event(now, 'thinking', 'Thinking', block.thinking)] : [];
            case 'tool_use': return [{ ...event(now, 'tool_call', nativeToolTitle(name, block.input), block.input, 'running'), toolName: name }];
          }
          return [];
        }),
      };
    }
    case 'stream_event': {
      const { type, delta } = object(row.event);
      if (type !== 'content_block_delta' || row.parent_tool_use_id || row.isSidechain) break;
      return { events: [], delta: string(object(delta).text) };
    }
    case 'user': {
      if (!Array.isArray(blocks)) break;
      const results = blocks.map(object).filter(block => block.type === 'tool_result');
      return {
        ...(row.parent_tool_use_id || row.isSidechain ? { subagent: true } : {}),
        toolIds: results.map(block => string(block.tool_use_id)),
        events: results.map(block => event(now, 'tool_result', 'Tool output', block.content, block.is_error ? 'error' : 'ok')),
      };
    }
    case 'result': {
      const { usage: counts, contextWindows } = claudeUsage(row);
      if (row.is_error) {
        const failure = string(row.result) || text(row.errors) || 'Claude Code error';
        return { usage: counts, contextWindows, failure, events: [event(now, 'error', 'Claude Code error', failure, 'error')] };
      }
      const finalMessage = string(row.result);
      const turnComplete = row.subtype === 'success' || (row.subtype === undefined && typeof row.result === 'string');
      return { finalMessage, turnComplete, usage: counts, contextWindows, events: [
        ...(finalMessage ? [event(now, 'message', 'Claude Code', finalMessage, 'ok')] : []),
        event(now, 'usage', 'Turn completed', row.usage, 'ok'),
      ] };
    }
  }
  return { events: [] };
}

export function parseCursorStreamLine(line: string, now = new Date().toISOString()): Frame {
  const row = decode(line);
  const sessionId = string(row.session_id);
  switch (row.type) {
    case 'system':
      if (row.subtype === 'init') return { sessionId, model: string(row.model) || undefined, events: [event(now, 'system', 'Cursor', row.model)] };
      if (isCompactBoundary(row)) return { events: [compactionEvent(now, 'cursor')] };
      break;
    case 'assistant': {
      const blocks = object(row.message).content;
      const body = Array.isArray(blocks) ? blocks.map(object).filter(b => b.type === 'text').map(b => string(b.text)).join('') : '';
      if (body) return { events: [event(now, 'message', 'Cursor', body)] };
      break;
    }
    case 'thinking':
      if (row.text) return { events: [event(now, 'thinking', 'Cursor', row.text)] };
      break;
    case 'tool_call': {
      const done = row.subtype === 'completed';
      const tool = object(row.tool_call);
      const [key, value] = Object.entries(tool).find(([k]) => k.endsWith('ToolCall')) ?? ['tool', tool];
      const name = key.replace(/ToolCall$/, '');
      const body = done ? object(value).result : object(value).args;
      const failed = object(body).failure || object(body).error || object(body).rejected;
      return { toolIds: [string(row.call_id)], events: [{ ...event(now, done ? 'tool_result' : 'tool_call', done ? name : nativeToolTitle(name, body),
        body ?? value, done ? failed ? 'error' : 'ok' : 'running'), toolName: name }] };
    }
    case 'error':
    case 'result': {
      if (row.type === 'error' || row.is_error || row.subtype !== 'success') {
        const failure = string(row.result) || string(row.message) || text(row.error) || 'Cursor Agent error';
        return { failure, events: [event(now, 'error', 'Cursor', failure, 'error')] };
      }
      const finalMessage = string(row.result);
      const counts = row.usage ? uncachedInputUsage(row.usage) : undefined;
      return { sessionId, finalMessage, usage: counts, events: [
        ...(finalMessage ? [event(now, 'message', 'Cursor', finalMessage, 'ok')] : []),
        ...(counts ? [event(now, 'usage', 'Cursor', counts, 'ok')] : []),
      ] };
    }
  }
  return { events: [] };
}

// Cursor and DSH report uncached input separately from cache reads and writes.
function uncachedInputUsage(value: unknown): RunUsage {
  const u = object(value);
  const input = finiteNumber(u.inputTokens), output = finiteNumber(u.outputTokens);
  const total = finiteNumber(u.totalTokens);
  const read = finiteNumber(u.cacheReadTokens), write = finiteNumber(u.cacheWriteTokens);
  const counts: RunUsage = {};
  if (input !== undefined) {
    counts.inputTokens = total !== undefined && output !== undefined && total >= input + output
      ? total - output : input + (read ?? 0) + (write ?? 0);
  }
  if (read !== undefined) counts.cachedInputTokens = read;
  if (write !== undefined) counts.cacheWriteTokens = write;
  if (output !== undefined) counts.outputTokens = output;
  return counts;
}

// An absent sample (including an entire missing step) makes that total unknown.
export function addDshUsage(previous: RunUsage | undefined, next: RunUsage): RunUsage {
  const contextTokens = next.inputTokens !== undefined && next.inputTokens > 0 ? next.inputTokens : undefined;
  if (!previous) return { ...next, ...(contextTokens !== undefined ? { contextTokens } : {}) };
  const total: RunUsage = {};
  for (const key of ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens'] as const) {
    if (previous[key] !== undefined && next[key] !== undefined) total[key] = previous[key] + next[key];
  }
  if (contextTokens !== undefined) total.contextTokens = contextTokens;
  return total;
}

export function parseDshStreamLine(line: string, now = new Date().toISOString()): Frame {
  const row = decode(line);
  const body = string(row.text);
  const sessionId = string(row.sessionId);
  const truncated = row.truncated === true ? { truncated: true } : {};
  switch (row.type) {
    case 'session':
      return { events: [], sessionId };
    case 'status':
      return row.phase === 'step_end' ? { events: [], usage: uncachedInputUsage(row.usage) } : { events: [] };
    case 'thinking':
    case 'text':
      return { events: body ? [{ ...event(now, row.type === 'thinking' ? 'thinking' : 'message', 'DSH', body), ...truncated }] : [] };
    case 'tool_call': {
      const name = string(row.tool);
      return { toolIds: [string(row.callId)], events: [{ ...event(now, 'tool_call', nativeToolTitle(name, row.input), row.input),
        toolName: name, raw: row, ...truncated }] };
    }
    case 'tool_result':
      return { toolIds: [string(row.callId)], events: [{ ...event(now, 'tool_result', 'Tool output', row.result || row.error,
        row.status === 'error' ? 'error' : 'ok'), raw: row, ...truncated }] };
    case 'final': {
      const reason = object(row.reason);
      if (reason.kind !== 'completed' || typeof row.text !== 'string') {
        const err = object(reason.error);
        const code = string(err.code), message = string(err.message);
        const detail = message && code && !message.startsWith(code + ':') ? `${code}: ${message}` : (message || code);
        const failure = code && !detail.startsWith('dsh: ') ? `dsh: ${detail}`
          : detail || 'DSH incomplete final: ' + (string(reason.kind) || 'unknown');
        return { events: [], failure };
      }
      return { sessionId, finalMessage: body, events: body ? [event(now, 'message', 'DSH', body, 'ok')] : [] };
    }
    case 'error': {
      const failure = string(row.message) || 'DSH driver error';
      return { failure, events: [event(now, 'error', 'DSH', failure, 'error')] };
    }
    default: return { events: [] };
  }
}

export function decodeZstdTranscript(input: Buffer, maxOutputLength: number): string {
  const decoder = new StringDecoder('utf8');
  let text = '';
  // Some supported Node versions stop at the first frame. bytesWritten counts
  // compressed input consumed; UTF-8 characters and the output budget span frames.
  do {
    const { buffer, engine } = zstdDecompressSync(input, { info: true, maxOutputLength }) as unknown as
      { buffer: Buffer; engine: { bytesWritten: number } };
    if (!engine.bytesWritten) throw new Error('No Zstd input consumed');
    text += decoder.write(buffer);
    maxOutputLength -= buffer.length;
    input = input.subarray(engine.bytesWritten);
  } while (input.length);
  return text + decoder.end();
}

export function openSession(path: string): number | null {
  try {
    return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const CODEX_TRANSCRIPT_LIMIT = 128 * 1024 * 1024;

// The planner is synchronous. Hand off one decoded chunk at a time with backpressure.
// The shared length is zero while empty, positive for data, -1 for EOF or lower for an error.
async function streamZstd(path: string, shared: SharedArrayBuffer) {
  const length = new Int32Array(shared, 0, 1);
  const bytes = Buffer.from(shared, 4);
  function publish(size: number) {
    Atomics.store(length, 0, size);
    Atomics.notify(length, 0);
  }
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const size = fstatSync(fd).size;
      let start = 0;
      do {
        const decoder = createZstdDecompress({ chunkSize: bytes.length });
        const input = createReadStream(path, { fd, autoClose: false, start });
        input.on('error', error => decoder.destroy(error));
        decoder.on('data', (chunk: Buffer) => {
          bytes.set(chunk);
          publish(chunk.length);
          Atomics.wait(length, 0, chunk.length);
        });
        input.pipe(decoder);
        await once(decoder, 'end');
        // Older Node versions can stop at the first frame.
        if (!decoder.bytesWritten) throw new Error('No Zstd input consumed');
        start += decoder.bytesWritten;
      } while (start < size);
    } finally {
      closeSync(fd);
    }
    publish(-1);
  } catch (error) {
    publish(-1 - bytes.write(error instanceof Error ? error.message : String(error)));
  }
}

if (workerData?.trifoldZstd) void streamZstd(workerData.trifoldZstd, workerData.shared);

function* zstdLines(path: string, prefix?: number, limit = Infinity) {
  const shared = new SharedArrayBuffer(4 + 64 * 1024);
  const length = new Int32Array(shared, 0, 1);
  const bytes = Buffer.from(shared, 4);
  const worker = new Worker(new URL(import.meta.url), { workerData: { trifoldZstd: path, shared }, execArgv: [] });
  worker.on('error', error => console.warn('Zstd decoder worker failed', error));
  const decoder = new TextDecoder();
  let pending = '';
  let total = 0;
  try {
    for (;;) {
      if (Atomics.wait(length, 0, 0, 30000) === 'timed-out') throw new Error('Zstd decoder timed out');
      const size = Atomics.load(length, 0);
      if (size === -1) break;
      if (size < 0) throw new Error('Cannot decode Zstd rollout: ' + bytes.toString('utf8', 0, -1 - size));
      const take = prefix === undefined ? size : Math.min(size, prefix - total);
      total += take;
      if (total > limit) throw new Error('Codex rollout exceeds 128 MiB');
      const atBoundary = total === 0 || bytes[take - 1] === 0x0a;
      if (take < size && !atBoundary) throw new Error('JSONL prefix does not end at a line boundary');
      const lines = decoder.decode(bytes.subarray(0, take), { stream: true }).split(/\n+/);
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      // A missing newline must not turn a streamed scan into a whole-file allocation.
      if (pending.length > 64 * 1024 * 1024 && limit === Infinity) throw new Error('Codex JSONL record exceeds 64 Mi characters');
      yield* lines;
      if (total === prefix && atBoundary) break;
      Atomics.store(length, 0, 0);
      Atomics.notify(length, 0);
    }
    if (prefix !== undefined && total < prefix) throw new Error('JSONL prefix exceeds file size');
    yield pending + decoder.decode();
  } finally {
    void worker.terminate();
  }
}

export function* jsonlLines(path: string, maxBytes?: number): Generator<string> {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new Error('Invalid JSONL prefix byte limit');
  }
  if (path.endsWith('.zst')) {
    yield* zstdLines(path, maxBytes);
    return;
  }
  const fd = openSession(path);
  if (fd === null) {
    if (maxBytes !== undefined) throw new Error('Missing JSONL prefix file');
    return;
  }
  try {
    let remaining = maxBytes;
    if (remaining !== undefined) {
      const size = fstatSync(fd).size;
      if (remaining > size) throw new Error('JSONL prefix exceeds file size');
    }
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new TextDecoder();
    let pending = '';
    let lastByte = -1;
    for (;;) {
      const toRead = remaining === undefined ? buffer.length : Math.min(buffer.length, remaining);
      if (toRead <= 0) break;
      const bytes = readSync(fd, buffer, 0, toRead, null);
      if (!bytes) break;
      lastByte = buffer[bytes - 1];
      if (remaining !== undefined) remaining -= bytes;
      const lines = decoder.decode(buffer.subarray(0, bytes), { stream: true }).split('\n');
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      yield* lines;
    }
    if (maxBytes !== undefined) {
      const size = fstatSync(fd).size;
      if (maxBytes > 0 && maxBytes < size && lastByte !== 0x0a) {
        throw new Error('JSONL prefix does not end at a line boundary');
      }
    }
    yield pending + decoder.decode();
  } finally {
    closeSync(fd);
  }
}

export function* codexRolloutLines(
  path: string,
  resolveBase?: (threadId: string) => string | null,
  opts: {
    expectedId?: string;
    maxBytes?: number;
    strictBase?: boolean;
    seen?: Set<string>;
    depth?: number;
  } = {},
): Generator<string> {
  const depth = opts.depth ?? 0;
  if (depth > 32) throw new Error('Codex history_base chain too deep');
  const seen = opts.seen ?? new Set<string>();
  let canonical = path;
  try { canonical = realpathSync(path); } catch { /* Missing file is handled below. */ }
  if (seen.has(canonical)) throw new Error('Cycle in Codex history_base');
  seen.add(canonical);
  const iter = path.endsWith('.zst') && opts.strictBase === false
    ? zstdLines(path, opts.maxBytes, CODEX_TRANSCRIPT_LIMIT)
    : jsonlLines(path, opts.maxBytes);
  try {
    let firstLine: string | undefined;
    for (;;) {
      const step = iter.next();
      if (step.done) break;
      if (step.value.trim()) {
        firstLine = step.value;
        break;
      }
    }
    if (firstLine === undefined) {
      if (opts.expectedId) throw new Error('Mismatched Codex fork rollout');
      return;
    }
    const firstRow = decode(firstLine);
    const payload = object(firstRow.payload);
    if (opts.expectedId && (firstRow.type !== 'session_meta' || string(payload.id) !== opts.expectedId)) {
      throw new Error('Mismatched Codex fork rollout');
    }
    const base = firstRow.type === 'session_meta' ? object(payload.history_base) : {};
    if (Object.keys(base).length > 0) {
      const baseId = string(base.thread_id);
      const endByteOffset = base.end_byte_offset;
      const endOrdinalExclusive = base.end_ordinal_exclusive;
      const validBase = Boolean(baseId)
        && typeof endByteOffset === 'number' && Number.isSafeInteger(endByteOffset) && endByteOffset > 0
        && (endOrdinalExclusive === undefined
          || (typeof endOrdinalExclusive === 'number' && Number.isSafeInteger(endOrdinalExclusive) && endOrdinalExclusive > 0));
      const basePath = validBase ? resolveBase?.(baseId) ?? null : null;
      if (!validBase || !basePath) {
        if (opts.strictBase !== false) throw new Error('Cannot resolve Codex history_base');
      } else {
        for (const inheritedLine of codexRolloutLines(basePath, resolveBase, {
          expectedId: baseId,
          maxBytes: endByteOffset,
          strictBase: opts.strictBase,
          seen,
          depth: depth + 1,
        })) {
          if (endOrdinalExclusive !== undefined && inheritedLine.trim()) {
            const ord = decode(inheritedLine).ordinal;
            if (typeof ord === 'number' && ord >= endOrdinalExclusive) {
              if (opts.strictBase !== false) throw new Error('Codex history_base exceeds end_ordinal_exclusive');
              continue;
            }
          }
          yield inheritedLine;
        }
      }
    } else {
      yield firstLine;
    }
    yield* iter;
  } finally {
    iter.return(undefined);
    seen.delete(canonical);
  }
}

function readTranscriptText(filePath: string): string {
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const raw = readFileSync(fd);
    if (filePath.endsWith('.zstd')) return decodeZstdTranscript(raw, 64 * 1024 * 1024);
    return filePath.endsWith('.zst')
      ? decodeZstdTranscript(raw, CODEX_TRANSCRIPT_LIMIT)
      : raw.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function nativeEvents(harness: HarnessKind, transcript: string, parse: (row: Row, timestamp: string) => Event[]) {
  const events: SessionEvent[] = [];
  const detect = nativeCompactionDetector(harness);
  for (const line of transcript.split('\n')) {
    const row = decode(line);
    const timestamp = harness === 'dsh' && typeof row.time === 'number' && Number.isFinite(new Date(row.time).getTime())
      ? new Date(row.time).toISOString() : string(row.timestamp ?? row.created_at) || new Date().toISOString();
    if (detect(row)) {
      // A Codex rollout can mirror the boundary as both compacted and event_msg.
      if (!events.at(-1)?.contextCompacted) {
        events.push({ ...compactionEvent(timestamp, harness), index: events.length });
      }
      continue;
    }
    for (const e of parse(row, timestamp)) {
      // A later Codex completion can supply the native ID of an earlier query.
      events.push(Object.assign(e, { index: events.length }));
    }
  }
  return events;
}

export function isCodexContext(body: string): boolean {
  return /^\s*(<environment_context>|# AGENTS\.md instructions)/.test(body);
}

/** True when the rows written to `path` after `before` (or the whole file when fresh) contain a native compaction. */
export function hasNativeCompactionSince(harness: HarnessKind, filePath: string, before?: SessionPrefix): boolean {
  if (!filePath.endsWith('.jsonl')) return false;
  try {
    const sameFile = before?.path === filePath;
    const rows = rowsAfter(filePath, sameFile ? before : undefined);
    const detect = nativeCompactionDetector(harness);
    return rows.some(row => detect(row));
  } catch {
    return false;
  }
}

export function nativeToolTitle(name: string, payload: unknown): string {
  const clean = (value: string) => value.trim().replace(/\s+/g, ' ').slice(0, 120);
  const label = name || 'tool';
  let obj: Row | null = null;
  if (payload && typeof payload === 'object') {
    obj = payload as Row;
  } else if (typeof payload === 'string' && payload.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object') obj = parsed as Row;
    } catch { /* Non-JSON tool input (e.g., Codex desktop exec JS snippets). */ }
  }
  if (obj) {
    const cmd = string(obj.cmd ?? obj.command ?? obj.CommandLine ?? obj.task_name ?? obj.agent_type
      ?? obj.path ?? obj.file_path ?? obj.Path ?? obj.pattern ?? obj.query ?? obj.url);
    if (cmd) return `${label}: ${clean(cmd)}`;
  }
  if (typeof payload === 'string' && payload.trim()) {
    const execCmd = /^\s*(?:text\s*\(\s*)?(?:await\s+)?(?:tools\.)?exec_command\s*\(\s*\{\s*cmd\s*:\s*([`'"])([\s\S]*?)\1\s*[,}]/.exec(payload)?.[2];
    if (execCmd) return `${label}: ${clean(execCmd)}`;
    const firstLine = payload.split('\n').map(l => l.trim()).find(Boolean);
    if (firstLine) return `${label}: ${clean(firstLine)}`;
  }
  return label;
}

export function messageText(value: unknown): string {
  if (Array.isArray(value)) return value.map(part => typeof part === 'string' ? part : part?.text)
    .filter(part => typeof part === 'string').join('\n');
  return typeof value === 'string' ? value : '';
}

function codexNative(row: Row, now: string, trackTurns: boolean): Event[] {
  const p = object(row.payload);
  switch (row.type) {
    case 'session_meta':
      return [event(now, 'system', 'Codex session', p.cwd ?? p.id)];
    case 'token_usage_record':
      // Per-step token records are coalesced into one final Turn completed usage event below.
      return [];
    case 'event_msg':
      if (p.type === 'user_message') {
        const body = trackTurns ? messageText(p.message).trim() : text(p.message);
        return [event(now, isCodexContext(body) ? 'system' : 'user', 'User', body)];
      }
      if (p.type === 'agent_message') return [event(now, 'message', 'Codex', p.message)];
      if (p.type === 'agent_reasoning') return [event(now, 'thinking', 'Reasoning', p.text)];
      if (p.type === 'error') return [event(now, 'error', 'Error', p.message, 'error')];
      break;
    case 'response_item':
      switch (p.type) {
        case 'message': {
          const body = trackTurns && p.role === 'user' ? messageText(p.content).trim() : text(p.content);
          const kind = p.role === 'assistant' ? 'message' : p.role === 'user' && !isCodexContext(body) ? 'user' : 'system';
          return [event(now, kind, string(p.role), body)];
        }
        case 'reasoning': {
          const summary = text(p.summary) || text(p.content);
          return summary ? [event(now, 'thinking', 'Reasoning', summary)] : [];
        }
        case 'function_call':
        case 'custom_tool_call': {
          const name = string(p.name);
          const body = p.arguments ?? p.input;
          return [{ ...event(now, 'tool_call', nativeToolTitle(name, body), body), toolName: name }];
        }
        case 'function_call_output':
        case 'custom_tool_call_output':
          return [event(now, 'tool_result', 'Tool output', p.output)];
      }
  }
  return [];
}

export function parseCodexNativeRollout(filePath: string): SessionEvent[] {
  return parseCodexText(readTranscriptText(filePath));
}

export function parseNativeTranscript(harness: HarnessKind, transcript: string): SessionEvent[] {
  if (harness === 'cursor') return parseCursorText(transcript);
  if (harness === 'dsh') return parseDshText(transcript);
  if (harness === 'codex') return parseCodexText(transcript);
  if (harness === 'claude') return parseClaudeText(transcript);
  return parseAgyText(transcript);
}

export interface ParsedNativeTurn {
  prompt: string;
  summary: string;
  events: SessionEvent[];
  nativeAnchorId: string | null;
  usage?: RunUsage;
  compactedInTurn: boolean;
}

function nativeQuery(harness: HarnessKind, raw: string): string {
  let body = raw.trim();
  if (harness === 'agy') {
    body = body.replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, '');
    body = (/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(body)?.[1] ?? body).trim();
    if (body === '/compact') return '';
  }
  if (harness === 'claude') {
    body = body.replace(/<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>[\s\S]*?<\/\1>/gi, '').trim();
    if (/^\/(?:compact|clear|exit|help|status|context|cost|usage|resume)$/.test(body)) return '';
  }
  return body;
}

/** Also accepts already normalized, read-only snapshots without native IDs. */
export function splitNativeEventsIntoTurns(harness: HarnessKind, events: SessionEvent[]): ParsedNativeTurn[] {
  const turns: ParsedNativeTurn[] = [];
  let prompt = '';
  let slice: SessionEvent[] = [];
  let nativeAnchorId: string | null = null;
  function flush() {
    if (!slice.length) return;
    const summary = slice.findLast(e => e.kind === 'message' && e.text.trim())?.text ?? prompt;
    const usage = extractUsageFromEvents(slice);
    turns.push({ prompt, summary, events: slice, nativeAnchorId, compactedInTurn: slice.some(e => e.contextCompacted),
      ...(usage && { usage }) });
    slice = [];
    nativeAnchorId = null;
  }
  for (const e of events) {
    let text = e.text;
    if (e.kind === 'user') {
      text = nativeQuery(harness, text);
      if (!text) continue;
      // Keep the preamble with the first query and unanswered queries with their own evidence.
      if (prompt) flush();
      prompt = text;
      if (harness === 'codex') nativeAnchorId = e.nativeId ?? null;
    }
    if ((harness === 'claude' || harness === 'agy') && (e.kind === 'message' || e.kind === 'tool_call')) {
      nativeAnchorId = e.nativeId ?? null;
    }
    slice.push({ ...e, text, index: slice.length });
  }
  flush();
  return turns;
}

export function splitNativeTranscriptIntoTurns(harness: HarnessKind, transcript: string): ParsedNativeTurn[] {
  // Normalize the whole session once: its coalesced usage event belongs only to the tail.
  const events = harness === 'codex' ? parseCodexText(transcript, true)
    : harness === 'claude' ? parseClaudeText(transcript, true)
    : harness === 'agy' ? parseAgyText(transcript, true)
    : parseNativeTranscript(harness, transcript);
  return splitNativeEventsIntoTurns(harness, events);
}

const AGY_FULL_TRANSCRIPT_MAX_BYTES = 32 * 1024 * 1024;

function resolveAgyReadableTranscript(filePath: string): string {
  if (basename(filePath) !== 'transcript.jsonl') return filePath;
  const full = join(dirname(filePath), 'transcript_full.jsonl');
  try {
    const stat = lstatSync(full);
    if (stat.isFile() && stat.size > 0 && stat.size <= AGY_FULL_TRANSCRIPT_MAX_BYTES) return full;
  } catch { /* No sibling full transcript; read the compact transcript.jsonl. */ }
  return filePath;
}

export function parseNativeSessionTurns(
  harness: HarnessKind,
  filePath: string,
  resolveCodexBase?: (threadId: string) => string | null,
): ParsedNativeTurn[] {
  const sourcePath = harness === 'agy' ? resolveAgyReadableTranscript(filePath) : filePath;
  const text = harness === 'codex' && resolveCodexBase
    ? [...codexRolloutLines(sourcePath, resolveCodexBase, { strictBase: false })].join('\n')
    : readTranscriptText(sourcePath);
  return splitNativeTranscriptIntoTurns(harness, text);
}

function parseDshText(transcript: string): SessionEvent[] {
  let counts: RunUsage | undefined;
  const events = nativeEvents('dsh', transcript, (row, now) => {
    const data = object(row.data);
    const message = row.type === 'user/message' ? data : object(data.message);
    const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
    const body = blocks.filter(b => b.type === 'text').map(b => string(b.text)).join('\n');
    switch (row.type) {
      case 'user/message':
        return body && object(data.source).kind === 'user' && row.surfaceOp === 'append'
          ? [event(now, 'user', 'User', body)] : [];
      case 'assistant/attempt':
      case 'assistant/message': {
        const sample = data.usage ?? (Array.isArray(data.stream)
          ? data.stream.map(object).findLast(chunk => chunk.type === 'usage')?.usage : undefined);
        counts = addDshUsage(counts, uncachedInputUsage(sample));
        if (row.type === 'assistant/attempt') return [];
        const result = blocks.filter(b => b.type === 'reasoning').map(b => event(now, 'thinking', 'DSH', b.text));
        if (body) result.push(event(now, 'message', 'DSH', body));
        return result;
      }
      case 'tool/call': {
        const name = string(data.name);
        return [{ ...event(now, 'tool_call', nativeToolTitle(name, data.arguments), data.arguments), toolName: name }];
      }
      case 'tool/result':
        return row.surfaceOp === 'append'
          ? [event(now, 'tool_result', 'Tool output', body, message.isError ? 'error' : 'ok')] : [];
      default: return [];
    }
  });
  if (counts && Object.keys(counts).length && events.length) {
    events.push({ index: events.length, ...event(events.at(-1)!.timestamp, 'usage', 'DSH', counts) });
  }
  return events;
}

// A turn ID can first appear at start, in the context, or only at completion.
// Older rollouts omit task_complete: only a subsequent turn can close a historical reply.
function codexCompletions() {
  let id: string | undefined;
  let query: Event | undefined;
  let answered = false;
  let failed = false;
  function finish(closed: boolean) {
    const completed = closed && !failed && id ? id : null;
    if (completed && query) query.nativeId = completed;
    id = undefined;
    query = undefined;
    answered = failed = false;
    return completed;
  }
  return (row: Row, e?: Event) => {
    const p = object(row.payload);
    const type = row.type === 'event_msg' ? p.type : undefined;
    const next = nativeId(p.turn_id);
    if (type === 'task_complete') {
      if ((id && next && id !== next) || (p.turn_id != null && !next) || p.error ||
          (p.status != null && p.status !== 'completed' && p.status !== 'success')) failed = true;
      id ??= next;
      return finish(true);
    }
    if (type === 'task_started' || row.type === 'turn_context') {
      const changed = next && next !== id;
      const boundary = (id && changed) || ((answered || failed) && (changed || (type === 'task_started' && !next)));
      const completed = boundary ? finish(answered) : undefined;
      id ??= next;
      return completed;
    }
    if (e?.kind === 'user' && e.text.trim()) {
      // A follow-up can steer an open turn. The query alone does not prove a native boundary.
      if (query) finish(false);
      query = e;
      return;
    }
    if (type === 'turn_aborted' || type === 'task_failed' || type === 'error' || row.type === 'turn.failed') failed = true;
    if (e?.kind === 'message' && e.text.trim()) answered = p.phase !== 'commentary';
    if (e?.kind === 'tool_call') answered = false;
  };
}

function codexRecords(trackTurns: boolean) {
  // Some versions mirror the same message in both response_item and event_msg.
  let previous: Event | undefined;
  let previousType: unknown;
  const complete = trackTurns ? codexCompletions() : undefined;
  return (row: Row, now: string) => {
    const items = codexNative(row, now, trackTurns);
    const e = items[0];
    if (e && ['user', 'thinking', 'message'].includes(e.kind)) {
      if (previousType !== row.type && previous?.kind === e.kind && previous.text === e.text) {
        previous = undefined;
        return { items: [], completed: undefined };
      }
      previous = e;
      previousType = row.type;
    }
    const completed = complete?.(row, e);
    // Even a failed or unanchored turn ends the mirror pair.
    if (completed !== undefined) previous = e;
    return { items, completed };
  };
}

function parseCodexText(transcript: string, trackTurns = false): SessionEvent[] {
  const records = codexRecords(trackTurns);
  let totalUsage: RunUsage | undefined;
  let summedUsage: RunUsage | undefined;
  let turnUsage: RunUsage | undefined;
  let lastContextTokens: number | undefined;
  let contextWindow: number | undefined;
  let usageTimestamp = '';
  const events = nativeEvents('codex', transcript, (row, now) => {
    const p = object(row.payload);
    if (row.type === 'event_msg' && p.type === 'token_count') {
      const info = object(p.info);
      const parsed = usage({ usage: info.total_token_usage });
      if (parsed) {
        totalUsage = parsed;
        usageTimestamp = now;
      }
      const last = usage({ usage: info.last_token_usage });
      if (last?.inputTokens && last.inputTokens > 0) lastContextTokens = last.inputTokens;
      const win = positiveNumber(info.model_context_window);
      if (win !== undefined) contextWindow = Math.round(win);
    } else if (row.type === 'token_usage_record') {
      const step = usage({ usage: p.usage });
      if (step) {
        summedUsage = {
          ...(summedUsage?.inputTokens !== undefined || step.inputTokens !== undefined
            ? { inputTokens: (summedUsage?.inputTokens ?? 0) + (step.inputTokens ?? 0) } : {}),
          ...(summedUsage?.cachedInputTokens !== undefined || step.cachedInputTokens !== undefined
            ? { cachedInputTokens: (summedUsage?.cachedInputTokens ?? 0) + (step.cachedInputTokens ?? 0) } : {}),
          ...(summedUsage?.cacheWriteTokens !== undefined || step.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: (summedUsage?.cacheWriteTokens ?? 0) + (step.cacheWriteTokens ?? 0) } : {}),
          ...(summedUsage?.outputTokens !== undefined || step.outputTokens !== undefined
            ? { outputTokens: (summedUsage?.outputTokens ?? 0) + (step.outputTokens ?? 0) } : {}),
        };
        if (step.inputTokens && step.inputTokens > 0) lastContextTokens = step.inputTokens;
        usageTimestamp = now;
      } else {
        const turn = usage({ usage: p.turn_token_usage });
        if (turn) {
          turnUsage = turn;
          usageTimestamp = now;
        }
      }
    }
    return records(row, now).items;
  });
  const baseUsage = totalUsage ?? summedUsage ?? turnUsage;
  const finalUsage = baseUsage || lastContextTokens !== undefined || contextWindow !== undefined
    ? {
      ...baseUsage,
      ...(lastContextTokens !== undefined ? { contextTokens: lastContextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    }
    : undefined;
  if (finalUsage) {
    events.push({ ...event(usageTimestamp || new Date().toISOString(), 'usage', 'Turn completed', finalUsage, 'ok'), index: events.length });
  }
  return events;
}

export function extractUsageFromEvents(events: SessionEvent[]): RunUsage | undefined {
  const last = events.findLast(e => e.kind === 'usage' && e.text.trim());
  if (!last) return undefined;
  const parsed = decode(last.text);
  return usage(parsed) ?? usage({ usage: parsed });
}

export function parseAgyNativeTranscript(filePath: string): SessionEvent[] {
  return parseAgyText(readTranscriptText(resolveAgyReadableTranscript(filePath)));
}

function agyUserText(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const stripped = raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, '');
  return (/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(stripped)?.[1] ?? stripped).trim();
}

function parseAgyText(transcript: string, trackTurns = false): SessionEvent[] {
  const acc: AgyUsageAccumulator = {};
  let usageTimestamp = '';
  const events = nativeEvents('agy', transcript, (row, now) => {
    if (accumulateAgyRow(acc, row)) usageTimestamp = now;
    const events: Event[] = [];
    if (row.thinking) events.push(event(now, 'thinking', 'Thinking', row.thinking));
    if (row.type === 'ERROR_MESSAGE' || row.type === 'ERROR') {
      const errBody = row.error ?? row.content;
      if (errBody) events.push(event(now, 'error', string(row.type), errBody, 'error'));
    } else if (row.content) {
      const isAssistant = row.type === 'PLANNER_RESPONSE' || row.type === 'AGENT_RESPONSE';
      const kind = isAssistant ? 'message'
        : row.type === 'USER_INPUT' ? 'user'
        : row.type === 'GENERIC' ? 'tool_result' : 'system';
      const cleaned = row.type === 'USER_INPUT' ? agyUserText(row.content) : row.content;
      const body = row.type === 'USER_INPUT' && !text(cleaned) ? row.content : cleaned;
      const exitCode = finiteNumber(row.exit_code);
      const failedTool = row.type === 'GENERIC'
        && (row.status === 'ERROR' || Boolean(row.error) || (exitCode !== undefined && exitCode !== 0));
      const anchor = trackTurns && isAssistant ? agyAnchor(row) : undefined;
      events.push({
        ...event(now, kind, string(row.type), body, failedTool ? 'error' : undefined),
        ...(anchor && { nativeId: anchor }),
      });
    }
    if (Array.isArray(row.tool_calls)) {
      for (const tool of row.tool_calls.map(object)) {
        const name = string(tool.name);
        const body = tool.args ?? tool.arguments;
        events.push({ ...event(now, 'tool_call', nativeToolTitle(name, body), body), toolName: name });
      }
    }
    return events;
  });
  const finalUsage = acc.summed || acc.contextTokens !== undefined || acc.contextWindow !== undefined
    ? {
      ...acc.summed,
      ...(acc.contextTokens !== undefined ? { contextTokens: acc.contextTokens } : {}),
      ...(acc.contextWindow !== undefined ? { contextWindow: acc.contextWindow } : {}),
    }
    : undefined;
  if (finalUsage) {
    events.push({ ...event(usageTimestamp || new Date().toISOString(), 'usage', 'Antigravity', finalUsage, 'ok'), index: events.length });
  }
  return events;
}

/** Claude Code transcripts also hold account, request and hook records. Read only the conversation itself. */
export function claudeMessage(row: Row): Row | null {
  if ((row.type !== 'user' && row.type !== 'assistant') || row.isMeta || row.isSidechain || row.isApiErrorMessage) return null;
  return object(row.message);
}

export function parseClaudeNativeTranscript(filePath: string): SessionEvent[] {
  return parseClaudeText(readTranscriptText(filePath));
}

function parseClaudeText(transcript: string, trackTurns = false): SessionEvent[] {
  let lastContextTokens: number | undefined;
  let usageTimestamp = '';
  const events = nativeEvents('claude', transcript, (row, now) => {
    const message = claudeMessage(row);
    if (!message || (trackTurns && (row.parent_tool_use_id || row.is_api_error_message || row.isCompactSummary))) return [];
    const anchor = trackTurns && claudeAnchor(row);
    if (row.type === 'assistant' && !row.parent_tool_use_id) {
      const ctx = claudeMessageContextTokens(message.usage);
      if (ctx !== undefined) {
        lastContextTokens = ctx;
        usageTimestamp = now;
      }
    }
    const blocks = Array.isArray(message.content) ? message.content.map(object) : [{ type: 'text', text: message.content }];
    // One message can hold several text blocks. Keep them together, because a Point takes its brief from one event.
    const texts = blocks.filter(block => block.type === 'text');
    let body = texts.map(block => string(block.text)).filter(Boolean).join('\n\n');
    // The CLI adds its own reminders to user turns.
    if (row.type === 'user') body = body.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    return blocks.flatMap((block): Event[] => {
      const name = string(block.name);
      switch (block.type) {
        case 'text': return body && block === texts[0]
          ? [row.type === 'user' ? event(now, 'user', 'User', body)
            : { ...event(now, 'message', 'Claude Code', body), ...(anchor && { nativeId: anchor }) }] : [];
        case 'thinking': return string(block.thinking) ? [event(now, 'thinking', 'Thinking', block.thinking)] : [];
        case 'tool_use': return [{ ...event(now, 'tool_call', nativeToolTitle(name, block.input), block.input), toolName: name }];
        case 'tool_result': return [event(now, 'tool_result', 'Tool output', block.content, block.is_error ? 'error' : 'ok')];
      }
      return [];
    });
  });
  if (lastContextTokens !== undefined && events.length) {
    events.push({ ...event(usageTimestamp || new Date().toISOString(), 'usage', 'Claude Code', { contextTokens: lastContextTokens }, 'ok'), index: events.length });
  }
  return events;
}

export function cursorUserText(raw: string): string {
  const query = /<user_query>([\s\S]*?)<\/user_query>/i.exec(raw)?.[1];
  const body = query ?? raw
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
  return body.trim();
}

export function parseCursorNativeTranscript(filePath: string): SessionEvent[] {
  return parseCursorText(readTranscriptText(filePath));
}

function parseCursorText(transcript: string): SessionEvent[] {
  return nativeEvents('cursor', transcript, (row, now) => {
    if (row.type === 'turn_ended') {
      const failure = row.status === 'error' ? string(row.error) : '';
      return failure ? [event(now, 'error', 'Cursor', failure, 'error')] : [];
    }
    if (row.role !== 'user' && row.role !== 'assistant') return [];
    const message = object(row.message);
    const blocks = Array.isArray(message.content) ? message.content.map(object) : [{ type: 'text', text: message.content }];
    const texts = blocks.filter(block => block.type === 'text');
    let body = texts.map(block => string(block.text)).filter(Boolean).join('\n\n');
    if (row.role === 'user') body = cursorUserText(body);
    return blocks.flatMap((block): Event[] => {
      const name = string(block.name);
      switch (block.type) {
        case 'text': return body && block === texts[0]
          ? [row.role === 'user' ? event(now, 'user', 'User', body) : event(now, 'message', 'Cursor', body)] : [];
        case 'thinking':
        case 'reasoning': {
          const thought = string(block.thinking ?? block.text);
          return thought ? [event(now, 'thinking', 'Thinking', thought)] : [];
        }
        case 'tool_use': return [{ ...event(now, 'tool_call', nativeToolTitle(name, block.input), block.input), toolName: name }];
        case 'tool_result': return [event(now, 'tool_result', 'Tool output', block.content, block.is_error ? 'error' : 'ok')];
      }
      return [];
    });
  });
}

export function extractJsonFromText(input: string): unknown {
  // Scan complete outer objects, skipping braces in escaped JSON strings and surrounding prose.
  let start = -1, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"' && depth) quoted = true;
    else if (c === '{') {
      if (depth++ === 0) start = i;
    } else if (c === '}' && depth && --depth === 0) {
      try { return JSON.parse(input.slice(start, i + 1)); }
      catch { /* Ignore non-JSON braces in prose. */ }
    }
  }
  throw new Error('No valid JSON object in planner response');
}

// Limits that reset in hours, and failures the same request would hit again. Checked first: a quota message can carry a 429.
const PERMANENT_FAILURE = new RegExp([
  'hit your .{0,24}limit', 'usage[ _]limit', 'spend[ _]limit', 'cost limit', 'quota', 'budget', 'credit', 'billing',
  'content_(?:filter|policy)', 'context[ _](?:window|length)', 'conversation_too_long', 'prompt is too long', 'max_tokens',
  'authenticat', 'unauthori[sz]ed', 'oauth', 'api key', 'permission', 'ineligible', 'invalid_request', 'certificate',
  'cannot use this model',
  '(?:error|status)\\W{0,4}40[01234]\\b',
  '\\[(?:invalid_argument|not_found|permission_denied|unauthenticated|failed_precondition|out_of_range|unimplemented)\\]',
].join('|'), 'i');
const PERMANENT_CODE = /\b(?:ActionRequiredError|NonRetriableError|CancelledError|ACCOUNT_QUOTA|INVALID_CREDENTIAL|MISSING_CREDENTIAL|CONTEXT_WINDOW_EXCEEDED|MODEL_UNSUPPORTED|UNKNOWN_MODEL|NO_ADAPTER|CLIENT_UPGRADE_REQUIRED)\b|^dsh:\s*(?:AUTH|QUOTA|INVALID_REQUEST|HTTP_40[01234])(?::|$)/m;
// Rate limits, overload and dropped connections. A bare number is not enough: stderr can hold any text.
const TRANSIENT_FAILURE = new RegExp([
  '(?:error|status|rejected|repeated|request failed)\\W{0,4}(?:429|50[0234]|529)\\b', 'too many requests', 'rate.?limit',
  'internal server error', 'bad gateway', 'service unavailable', 'gateway time-?out',
  'overload', 'at capacity', 'capacity_unavailable', 'high demand',
  'stream (?:disconnected|closed|ended)', 'stream failed', 'stream idle timeout', 'transport failed',
  'connection (?:lost|error|failed|reset|closed)', 'went to sleep',
  'unable to connect', 'failed to reach the cursor api', 'no response from', 'request timed out', 'request_timeout', 'error sending request',
  'reading the server response', 'unexpected eof', 'i/o timeout', 'socket hang up', 'fetch failed', 'network error',
  '\\[(?:unavailable|resource_exhausted|deadline_exceeded)\\]',
  '\\bRetriableError:\\s*\\[(?:internal|aborted)\\]',
  '\\bE(?:CONNRESET|CONNREFUSED|TIMEDOUT|AI_AGAIN|NOTFOUND)\\b',
].join('|'), 'i');
const DSH_TRANSIENT_CODE = /^dsh:\s*(?:RATE_LIMIT|SERVER|TRANSPORT|TIMEOUT|STREAM_CLOSED|HTTP_(?:429|50[0234]|529))(?::|$)/m;
const TRANSIENT_GRPC = /\b(?:UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED)\b/;
const MISSING_FINAL = /^Missing completed (?:DSH|Cursor) final(?:\n|$)/;

/** Whether a failed run ended on something that is likely to pass by itself. Unknown errors are not transient. */
export function isTransientFailure(error: string | null | undefined): boolean {
  if (!error) return false;
  if (error === RUN_TIMED_OUT) return true;
  if (PERMANENT_FAILURE.test(error) || PERMANENT_CODE.test(error)) return false;
  // A run without its required terminal frame can carry unrelated warnings in stderr. Only an explicit
  // `dsh: <CODE>:` diagnostic line makes a missing-final failure transient.
  if (MISSING_FINAL.test(error)) return DSH_TRANSIENT_CODE.test(error);
  return TRANSIENT_FAILURE.test(error) || TRANSIENT_GRPC.test(error) || DSH_TRANSIENT_CODE.test(error);
}
