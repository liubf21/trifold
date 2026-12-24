import {
  appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmdirSync, statSync, unlinkSync,
} from 'node:fs';
import type { ServerResponse } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { EventBusLike } from '../../../shared/interfaces.ts';
import { SESSION_EVENT_KINDS } from '../../../shared/types.ts';
import type { Point, Run, SessionEvent, SessionEventKind, SessionView, TrifoldSseEvent } from '../../../shared/types.ts';
import { compressedRolloutLines } from '../harnesses/native-sessions.ts';
import { compactionEvent, hasNativeCompaction } from '../harnesses/parsers.ts';

const eventFile = 'events.jsonl';
const eventLock = '.events-lock.sqlite';
const MAX_LOCK_HANDLES = 32;
const MAX_TAIL_CACHE = 128;

// Base SQLite error codes (low 8 bits of extended errcode) that indicate a missing/unlinked/unusable handle.
const STALE_SQLITE_CODES = new Set([8 /* SQLITE_READONLY */, 10 /* SQLITE_IOERR */, 14 /* SQLITE_CANTOPEN */]);

function isStaleHandleError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as NodeJS.ErrnoException & { errcode?: number; errstr?: string };
  if (err.code === 'ENOENT') return true;
  if (typeof err.errcode === 'number' && STALE_SQLITE_CODES.has(err.errcode & 0xff)) return true;
  const text = `${err.errstr ?? ''} ${err.message ?? ''}`;
  return /SQLITE_(?:CANTOPEN|IOERR|READONLY)|unable to open database file/i.test(text);
}

export function newEventsPath(runsDir: string): string {
  return join(runsDir, crypto.randomUUID(), eventFile);
}

export function removeRunEvents(runsDir: string, eventsPath: string): void {
  // Stored paths can predate this layout. Never recursively remove a directory or follow a redirect.
  const dir = dirname(eventsPath);
  const name = basename(dir);
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(name) ||
      eventsPath !== join(runsDir, name, eventFile)) return;
  try {
    if (!lstatSync(runsDir).isDirectory() || !lstatSync(dir).isDirectory()) return;
    for (const path of [eventsPath, join(dir, eventLock)]) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) unlinkSync(path);
    }
    rmdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') console.warn('Failed to remove run events', error);
  }
}

const signals = new Set<SessionEventKind>(['tool_call', 'cross_read', 'graph_op', 'message', 'error', 'usage']);
const validKinds = new Set<string>(SESSION_EVENT_KINDS);
type SessionViewArgs = Parameters<EventBusLike['buildSessionView']>[0] & {
  includeRaw?: boolean;
  previewChars?: number;
};
type SessionViewResult = SessionView & { card: { totalEvents?: number } };

function truncateText(event: SessionEvent, length: number): void {
  if (event.text.length <= length) return;
  event.originalLength = event.text.length;
  event.truncated = true;
  // A UTF-16 budget can end between the two halves of a surrogate pair.
  event.text = event.text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
}

function parseEvent(line: string): SessionEvent | null {
  if (!line) return null;
  try {
    const event = JSON.parse(line);
    if (Number.isSafeInteger(event?.index) && event.index >= 0 &&
        typeof event.kind === 'string' && typeof event.timestamp === 'string' &&
        typeof event.title === 'string' && typeof event.text === 'string' &&
        (event.toolName == null || typeof event.toolName === 'string')) return event;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return null;
}

function openSession(path: string): number | null {
  try {
    return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function* jsonlLines(path: string): Generator<string> {
  const fd = openSession(path);
  if (fd === null) return;
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new TextDecoder();
    let pending = '';
    for (;;) {
      const bytes = readSync(fd, buffer);
      if (!bytes) break;
      const lines = decoder.decode(buffer.subarray(0, bytes), { stream: true }).split('\n');
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      yield* lines;
    }
    yield pending + decoder.decode();
  } finally {
    closeSync(fd);
  }
}

function* sessionEvents(path: string): Generator<SessionEvent> {
  for (const line of jsonlLines(path)) {
    const event = parseEvent(line);
    if (event) yield event;
  }
}

export function hasCompactionEvent(path: string): boolean {
  for (const line of jsonlLines(path)) {
    if (!line.includes('"contextCompacted"')) continue;
    const event = parseEvent(line);
    if (event?.kind === 'system' && event.contextCompacted === true) return true;
  }
  return false;
}

export function nativeSessionCompacted({ harness, nativeSessionPath }: Pick<Point, 'harness' | 'nativeSessionPath'>): boolean {
  if (harness === 'codex' && nativeSessionPath?.endsWith('.jsonl.zst')) {
    return hasNativeCompaction(harness, compressedRolloutLines(nativeSessionPath));
  }
  return !!nativeSessionPath?.endsWith('.jsonl') && hasNativeCompaction(harness, jsonlLines(nativeSessionPath));
}

// Scan only the tail in the normal case. A torn record must not consume an index
// or become the prefix of the next valid JSON line.
function sessionTail(path: string): { next: number; separator: string; size: number } {
  const fd = openSession(path);
  if (fd === null) return { next: 0, separator: '', size: 0 };
  try {
    const size = fstatSync(fd).size;
    for (let length = 4096; ; length *= 2) {
      const start = Math.max(0, size - length);
      const buffer = Buffer.alloc(size - start);
      const bytes = readSync(fd, buffer, 0, buffer.length, start);
      const tail = buffer.toString('utf8', 0, bytes);
      const separator = tail && !tail.endsWith('\n') ? '\n' : '';
      const lines = tail.split('\n');
      for (let i = lines.length - 1; i >= (start ? 1 : 0); i--) {
        const event = parseEvent(lines[i]);
        if (event) return { next: event.index + 1, separator, size };
      }
      if (!start) return { next: 0, separator, size };
    }
  } finally {
    closeSync(fd);
  }
}

type PooledLock = {
  db: DatabaseSync;
  begin: ReturnType<DatabaseSync['prepare']>;
  rollback: ReturnType<DatabaseSync['prepare']>;
};

export class TrifoldEventBus implements EventBusLike {
  private readonly subscribers = new Set<{
    goalId: string | null; res: ServerResponse; unsubscribe: () => void;
  }>();
  private readonly locks = new Map<string, PooledLock>();
  private readonly tailCache = new Map<string, { nextIndex: number; expectedSize: number }>();
  private heartbeat?: NodeJS.Timeout;

  subscribe(goalId: string | null, res: ServerResponse): () => void {
    const unsubscribe = () => {
      this.subscribers.delete(subscriber);
      res.off('close', unsubscribe);
      res.off('error', unsubscribe);
      res.off('finish', unsubscribe);
      if (!this.subscribers.size) {
        clearInterval(this.heartbeat);
        this.heartbeat = undefined;
      }
    };
    const subscriber = { goalId, res, unsubscribe };
    this.subscribers.add(subscriber);
    res.once('close', unsubscribe);
    res.once('error', unsubscribe);
    res.once('finish', unsubscribe);
    this.heartbeat ??= setInterval(() => this.publish({ type: 'heartbeat' }), 15000).unref();
    return unsubscribe;
  }

  endStreams() {
    for (const { res } of this.subscribers) {
      res.shouldKeepAlive = false;
      res.end();
    }
  }

  publish(event: Omit<TrifoldSseEvent, 'timestamp'> & { timestamp?: string }): void {
    if (event.type === 'run.completed' && event.payload) {
      this.checkCodexRollout(event.payload as Run);
    }
    const frame = 'data: ' + JSON.stringify({ ...event, timestamp: event.timestamp ?? new Date().toISOString() }) + '\n\n';
    for (const { goalId, res, unsubscribe } of this.subscribers) {
      if (event.type !== 'goals.changed' && goalId && event.goalId && event.goalId !== goalId) continue;
      if (res.destroyed || res.writableEnded) {
        unsubscribe();
        continue;
      }
      try {
        res.write(frame);
      } catch {
        unsubscribe();
      }
    }
  }

  // Some versions of codex exec --json omit compaction items. Check the finalized
  // rollout before notifying clients, without materializing the conversation.
  private checkCodexRollout(run: Run) {
    if (run.harness !== 'codex' || !run.endedAt) return;
    try {
      if (!nativeSessionCompacted(run) || hasCompactionEvent(run.eventsPath)) return;
      const payload = this.appendSessionEvent(run.eventsPath, compactionEvent(run.endedAt, run.harness));
      this.publish({ type: 'run.event', goalId: run.goalId, pointId: run.pointId, runId: run.id, payload });
    } catch (error) {
      console.warn('Failed to check Codex compaction for run', run.id, error);
    }
  }

  private acquireLock(dir: string): PooledLock {
    const existing = this.locks.get(dir);
    if (existing) {
      // Refresh LRU order so the most recently active run directories stay pooled.
      this.locks.delete(dir);
      this.locks.set(dir, existing);
      return existing;
    }
    mkdirSync(dir, { recursive: true });
    if (this.locks.size >= MAX_LOCK_HANDLES) {
      const oldest = this.locks.keys().next().value;
      if (oldest !== undefined) this.evictLock(oldest);
    }
    const db = new DatabaseSync(join(dir, eventLock), { timeout: 5000 });
    try {
      // Lock DB holds no tables or rows; disabling rollback journaling avoids per-event journal stat checks
      // while preserving OS-level RESERVED file locking across processes.
      db.exec('PRAGMA journal_mode = OFF');
      const lock: PooledLock = {
        db,
        begin: db.prepare('BEGIN IMMEDIATE'),
        rollback: db.prepare('ROLLBACK'),
      };
      this.locks.set(dir, lock);
      return lock;
    } catch (error) {
      try { db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  private evictLock(dir: string): void {
    const lock = this.locks.get(dir);
    if (!lock) return;
    this.locks.delete(dir);
    try {
      lock.db.close();
    } catch {
      // Handle may already be closed or invalidated.
    }
  }

  private setTailCache(eventsPath: string, entry: { nextIndex: number; expectedSize: number }): void {
    if (this.tailCache.has(eventsPath)) {
      this.tailCache.delete(eventsPath);
    } else if (this.tailCache.size >= MAX_TAIL_CACHE) {
      const oldest = this.tailCache.keys().next().value;
      if (oldest !== undefined) this.tailCache.delete(oldest);
    }
    this.tailCache.set(eventsPath, entry);
  }

  close(): void {
    for (const lock of this.locks.values()) {
      try {
        lock.db.close();
      } catch {
        // Ignore errors when closing handles during teardown.
      }
    }
    this.locks.clear();
    this.tailCache.clear();
  }

  appendSessionEvent(eventsPath: string, event: Omit<SessionEvent, 'index'>): SessionEvent {
    const dir = dirname(eventsPath);
    // O_APPEND alone doesn't serialize index allocation across workers. SQLite's
    // file lock is released even on process death; the JSONL remains authoritative.
    for (let attempt = 0; attempt < 2; attempt++) {
      const lock = this.acquireLock(dir);
      let inTx = false;
      try {
        lock.begin.run();
        inTx = true;
        const cached = this.tailCache.get(eventsPath);
        const stat = statSync(eventsPath, { throwIfNoEntry: false });
        if (cached && !stat && attempt === 0) {
          // The file we previously wrote vanished (e.g. run directory deleted/recreated);
          // evict the possibly unlinked lock handle and re-open cleanly.
          try { lock.rollback.run(); } catch { /* evicted below */ }
          inTx = false;
          this.evictLock(dir);
          this.tailCache.delete(eventsPath);
          continue;
        }
        let next: number;
        let separator: string;
        let currentSize: number;
        if (cached && stat && stat.size === cached.expectedSize) {
          next = cached.nextIndex;
          separator = '';
          currentSize = stat.size;
        } else {
          const tail = sessionTail(eventsPath);
          next = tail.next;
          separator = tail.separator;
          currentSize = tail.size;
        }
        const record = { ...event, index: next };
        const payload = Buffer.from(separator + JSON.stringify(record) + '\n', 'utf8');
        appendFileSync(eventsPath, payload);
        this.setTailCache(eventsPath, { nextIndex: next + 1, expectedSize: currentSize + payload.length });
        return record;
      } catch (error) {
        this.tailCache.delete(eventsPath);
        if (attempt === 0 && isStaleHandleError(error)) {
          if (inTx) {
            try { lock.rollback.run(); } catch { /* evicted below */ }
            inTx = false;
          }
          this.evictLock(dir);
          continue;
        }
        throw error;
      } finally {
        if (inTx) {
          try {
            lock.rollback.run();
          } catch {
            this.evictLock(dir);
          }
        }
      }
    }
    throw new Error('Failed to append session event after retry');
  }

  readSessionEvents(eventsPath: string): SessionEvent[] {
    return [...sessionEvents(eventsPath)];
  }

  buildSessionView(args: SessionViewArgs): SessionViewResult {
    const { point, run, crossReads, eventIndex } = args;
    if (args.maxChars !== undefined && (!Number.isSafeInteger(args.maxChars) || args.maxChars < 1)) {
      throw new RangeError('maxChars must be a positive integer');
    }
    if (args.previewChars !== undefined && (!Number.isSafeInteger(args.previewChars) || args.previewChars < 1)) {
      throw new RangeError('previewChars must be a positive integer');
    }
    if (eventIndex !== undefined && (!Number.isSafeInteger(eventIndex) || eventIndex < 0)) {
      throw new RangeError('eventIndex must be a non-negative integer');
    }
    if (args.kinds?.some(kind => !validKinds.has(kind))) {
      throw new RangeError('kinds must contain valid session event kinds');
    }
    const exact = eventIndex !== undefined;
    const level = exact ? 'slice' : args.level;
    const { id: pointId, title, status, harness, version, lockedByHuman, conclusion, pendingQuestion, staleReason, staleCodes } = point;
    const from = exact ? 0 : Math.max(0, Math.trunc(args.from ?? 0));
    const limit = exact ? 1 : Math.max(0, Math.trunc(args.limit ?? 30));
    const totalEvents = level === 'card' && run ? sessionTail(run.eventsPath).next : 0;
    const view: SessionViewResult = {
      level, pointId, runId: run?.id ?? null, harness: run?.harness ?? harness,
      nativeSessionId: run?.nativeSessionId ?? point.nativeSessionId,
      nativeSessionPath: run?.nativeSessionPath ?? point.nativeSessionPath,
      card: { pointId, title, status, harness, version, lockedByHuman, conclusion, pendingQuestion, staleReason, staleCodes,
        nativeSessionId: point.nativeSessionId, crossReads, ...(level === 'card' && { totalEvents }) },
      totalEvents, from, limit, events: [],
    };
    if (level === 'card') return view;
    // Preview pages budget each row instead of the whole page. Exact lookups only honor explicit maxChars.
    const previewChars = exact ? undefined : args.previewChars;
    if (previewChars === undefined) {
      view.maxChars = args.maxChars ?? (exact ? undefined : level === 'index' ? 4000 : 8000);
    }
    const rowLimit = previewChars ?? (level === 'index' ? 220 : Infinity);
    let remaining = view.maxChars ?? Infinity;
    if (!run) return view;
    const query = exact ? undefined : args.query?.toLowerCase();
    const kinds = exact || !args.kinds?.length ? undefined : new Set<SessionEventKind>(args.kinds);
    for (const event of sessionEvents(run.eventsPath)) {
      if (exact && event.index !== eventIndex) continue;
      if (level === 'index' && !signals.has(event.kind) && !event.contextCompacted) continue;
      if (kinds && !kinds.has(event.kind)) continue;
      if (query && ![event.title, event.text, event.toolName].some(field => field?.toLowerCase().includes(query))) continue;
      const position = view.totalEvents++;
      if (view.truncated || position < from || position >= from + limit) continue;
      if (args.includeRaw !== true) delete event.raw;
      const length = Math.min(event.text.length, rowLimit);
      if (length > remaining) {
        view.truncated = true;
        // Keep complete events for paging, but always make progress on an oversized first event.
        if (view.events.length) continue;
      }
      // A truncated preview cannot distinguish prompts with identical prefixes.
      if (previewChars && event.kind === 'user' && event.text === run.compiledPrompt) event.promptEcho = true;
      truncateText(event, Math.min(length, remaining));
      remaining -= event.text.length;
      view.events.push(event);
      if (exact) break;
    }
    return view;
  }
}
