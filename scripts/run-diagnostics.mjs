// Read-only. Reads recorded Runs and the native session files they name. Never starts a harness or calls a model.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sessionEvents } from '../server/src/core/events.ts';
import { compressedRolloutLines, findAgySessionFile } from '../server/src/harnesses/native-sessions.ts';
import { claudeMessage, decodeZstdTranscript, extractUsageFromEvents, uncachedInputUsage } from '../server/src/harnesses/parsers.ts';
import { FRESH_REASONS } from '../shared/types.ts';

const HELP = `Usage: node scripts/run-diagnostics.mjs [--data-dir DIR] [--since TIME] [--until TIME] [--goal ID] [--json]

Measures waste and lost context from recorded Runs, without calling a model. Needs Node >=22.18.

  --data-dir DIR  Trifold data directory (default: $TRIFOLD_DATA_DIR or ~/.trifold). The database is never changed.
  --since TIME    only Runs started at or after this ISO time
  --until TIME    only Runs started at or before this ISO time
  --goal ID       only Runs of this Goal
  --json          print the report with one record per first request and card

First request      Completed Runs. Share of the first request's context read from cache; under 50% is a miss.
                   Model and idle compare it with the last request of the session it continues. Providers drop
                   caches after a while. Another fork of the same session can keep one alive for longer.
Upstream cards     A card is truncated when the upstream conclusion it was made from is not in it in full.
                   textDelivered is the share of the truncated conclusions' characters that reached the card.
                   endLost counts those without their last 200 characters, where agents mostly write what they did
                   not check. Upstreams without a session, which have "decision/inline" cards, are left out.
Read back          Whether the same Run opened that upstream with read-session. Cards include failed and stopped Runs.
Empty conclusions  Completed Runs to check by hand: no reply, a last reply written before the last tool call,
                   or a conclusion under 120 characters. Recorded questions are left out. A repeated reply may be a recap.
Fresh reasons      Why Runs started a new session, unknown if that was not recorded yet. Older Runs that did not record
                   whether they started or continued a session are not in this table.

"unknown" (null in JSON) means there is no record to measure, never zero. Runs in progress and native imports are left out.
The output holds Run IDs, Point titles and excerpts from your own work. Check it before sharing.`;

const fail = message => { console.error(message); process.exit(2); };
let values;
try {
  ({ values } = parseArgs({ options: {
    'data-dir': { type: 'string', default: process.env.TRIFOLD_DATA_DIR || join(homedir(), '.trifold') },
    since: { type: 'string' }, until: { type: 'string' }, goal: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } }));
} catch (error) { fail(error.message + '\n\n' + HELP); }
if (values.help) { console.log(HELP); process.exit(); }

const time = value => typeof value === 'number' ? value : value ? Date.parse(value) : NaN;
for (const name of ['since', 'until']) {
  if (values[name] !== undefined && Number.isNaN(time(values[name]))) fail(`--${name} is not a valid time: ${values[name]}`);
}
const file = resolve(values['data-dir'], 'trifold.sqlite');
if (!existsSync(file)) fail('No trifold.sqlite in ' + resolve(values['data-dir']));

// A read-only connection still creates a missing -shm file. Without a -wal file nothing has the database open and the
// file is complete, so read it as immutable. With a -wal but no -shm, as after a crash, read a temporary copy.
let db, points, allRuns, copy, goalFound, problem;
try {
  let path = file;
  if (existsSync(file + '-wal') && !existsSync(file + '-shm')) {
    copy = mkdtempSync(join(tmpdir(), 'trifold-diagnostics-'));
    path = join(copy, 'trifold.sqlite');
    for (const end of ['', '-wal']) copyFileSync(file + end, path + end);
  }
  db = new DatabaseSync(existsSync(path + '-wal') ? path : new URL(pathToFileURL(path).href + '?immutable=1'), { readOnly: true });
  db.exec('BEGIN');
  goalFound = !values.goal || !!db.prepare('SELECT 1 FROM goals WHERE id = ?').get(values.goal);
  points = new Map(db.prepare('SELECT * FROM points').all().map(p => [p.id, p]));
  allRuns = db.prepare('SELECT * FROM runs ORDER BY startedAt').all();
} catch (error) {
  problem = `Cannot read ${file}: ${error.message}.`;
  if (/no such (?:table|column)/.test(error.message)) problem += ' Open it with Trifold once if it is from an old version.';
} finally {
  db?.close();
  if (copy) rmSync(copy, { recursive: true, force: true });
}
if (problem) fail(problem);
if (!goalFound) fail('Goal not found: ' + values.goal);

function stored(value, column) {
  if (value == null) return null;
  let parsed;
  try { parsed = JSON.parse(value); } catch { fail('Invalid JSON in ' + column); }
  if (parsed != null && (typeof parsed !== 'object' || Array.isArray(parsed) !== (column === 'decisions'))) fail('Invalid record in ' + column);
  return parsed;
}

const inRange = allRuns.filter(r => r.model !== 'native' && (!values.goal || r.goalId === values.goal) &&
  !(time(r.startedAt) < time(values.since)) && !(time(r.startedAt) > time(values.until)));
const runs = inRange.filter(r => r.status !== 'running');
const runsOf = Map.groupBy(allRuns, r => r.pointId), runsIn = Map.groupBy(allRuns.filter(r => r.nativeSessionId), r => r.nativeSessionId);

const flat = text => text.replace(/\s+/g, ' ').trim();
const memo = fn => {
  const seen = new Map();
  return key => { if (!seen.has(key)) seen.set(key, fn(key)); return seen.get(key); };
};

/** What a Run's event log says about its result and its reads. null: the log is gone, empty or unreadable. */
const facts = memo(run => {
  // Resolve both log layouts inside the selected snapshot, even when the original still exists.
  const dir = join(dirname(file), 'runs');
  const name = basename(dirname(run.eventsPath));
  const path = basename(run.eventsPath) === 'events.jsonl' && /^[\w-]+$/.test(name)
    ? join(dir, name, 'events.jsonl') : join(dir, basename(run.eventsPath));
  let events;
  try { events = sessionEvents(path, true).toArray(); } catch { return null; }
  if (!events.length) return null;
  const point = points.get(run.pointId);
  const asked = stored(point?.pendingQuestion, 'pendingQuestion')?.runId === run.id ||
    !!stored(point?.decisions, 'decisions')?.some(d => d?.runId === run.id);
  const result = { conclusions: [], finals: [], reply: null, beforeTool: () => false, committed: null, asked, active: false, inheritedFrom: null, reads: new Set() };
  const turn = [];
  const firstSaid = new Map();
  let lastTool = -1, lastSaid = -1, answered = false;
  for (const e of events) {
    // Before its first request a Run logs nothing but its launch and an error. A turn that started may have sent one.
    if (e.kind !== 'error' && !(e.kind === 'system' && e.targetPointId)) result.active = true;
    if (e.kind === 'tool_call' || e.kind === 'tool_result') turn.length = 0;
    if (e.kind === 'tool_call') lastTool = e.index;
    if (e.kind === 'usage') answered = true;
    if (e.kind === 'cross_read' && time(e.timestamp) >= time(run.startedAt) && time(e.timestamp) <= time(run.endedAt)) result.reads.add(e.targetPointId);
    // The runner writes this when it launches a Run in an upstream's session or a fork of it.
    if (e.kind === 'system' && e.targetPointId) result.inheritedFrom ??= e.targetPointId;
    if (e.kind === 'message' && e.text.trim()) {
      // Claude Code logs its usage after each answer. It answers again when a background task ends.
      if (answered) turn.length = 0;
      answered = false;
      lastSaid = e.index;
      turn.push(e.text);
      result.reply = { at: e.timestamp, text: flat(e.text) };
      if (!firstSaid.has(result.reply.text)) firstSaid.set(result.reply.text, e.index);
    }
    // The log marks these two only by their title.
    if (e.kind === 'graph_op' && e.title.endsWith('(ask-human)')) result.asked = true;
    if (e.kind === 'graph_op' && e.title.endsWith('(commit)')) {
      result.committed = { at: e.timestamp, text: flat(e.text) };
      result.conclusions.push(result.committed);
    }
  }
  // What the server may have stored as the conclusion. Codex keeps its last message. The others can keep the last one or
  // all of the last turn, which the log does not tell apart, unless the Point still has what this Run stored.
  if (result.committed) result.finals = [result.committed.text];
  else if (result.reply) {
    const kept = stored(point?.conclusion, 'conclusion');
    result.finals = run.harness === 'codex' || turn.length < 2 ? [result.reply.text] : [...new Set([...turn, turn.join(''), turn.join(' ')].map(flat))];
    if (kept?.updatedAt === run.endedAt && typeof kept.summary === 'string' &&
      (point.version === run.pointVersion + 1 || result.finals.includes(flat(kept.summary)))) result.finals = [flat(kept.summary)];
    // The server stores a reply only when the Run ended well and had not committed or asked.
    if (run.status === 'done' && !result.asked && run.model !== 'native') result.conclusions.push(...result.finals.map(text => ({ at: result.reply.at, text })));
    // Some harnesses repeat the last text as the final reply, so compare the first time it was said.
    result.beforeTool = text => (firstSaid.get(text) ?? lastSaid) < lastTool;
  }
  return result;
});

const sessionLines = path => (path.endsWith('.zst') ? compressedRolloutLines(path).toArray()
  : (path.endsWith('.zstd') ? decodeZstdTranscript(readFileSync(path), 256 * 1024 * 1024) : readFileSync(path, 'utf8')).split('\n'))
  .filter(line => /"(?:usage|turn_context|request\/header|assistant|assistant\/attempt|assistant\/message|(?:PLANNER|AGENT)_RESPONSE|\w*(?:tokens|token_?count))"/i.test(line) ||
    (line && !line.trimEnd().endsWith('}')));
const isCount = value => Number.isSafeInteger(value) && value >= 0;
/** The counts of an AGY request under any name the server's own reader knows. null: the row is not a request. */
function agyCounts(row) {
  const named = Object.entries(row).filter(([key]) => /(?:tokens|token_?count|tokens_?details)$/i.test(key) && !/^(?:context|total)/i.test(key));
  if (!named.length && row.type !== 'PLANNER_RESPONSE' && row.type !== 'AGENT_RESPONSE') return null;
  // That reader skips a value it cannot use. Here such a value makes the request unknown.
  if (!named.every(([, value]) => value && typeof value === 'object' ? Object.values(value).every(isCount) : isCount(value))) return {};
  return extractUsageFromEvents([{ kind: 'usage', text: JSON.stringify({ usage: row }) }]) ?? {};
}

const sessionPath = run => run.harness === 'agy' ? findAgySessionFile(run.nativeSessionId ?? '')
  : ['claude', 'codex', 'dsh'].includes(run.harness) ? run.nativeSessionPath : null;

/**
 * Main-session requests in a session file, in file order. `context` is null when the counts cannot be used, or when a torn
 * line could have been a request. `at` is NaN without a readable time. null: the file keeps no record we can read.
 */
const readRequests = memo(key => {
  const [harness, path] = JSON.parse(key), found = [], known = new Map();
  let model = null, lines;
  // One missing, damaged or oversized session must not stop the report.
  try { lines = sessionLines(path); } catch { return null; }
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line) ?? {}; } catch {
      found.push({ at: time(/^\s*\{\s*"(?:timestamp|created_at|time)"\s*:\s*"([^"]+)"/.exec(line)?.[1]), context: null });
      continue;
    }
    // `id` marks records of one request.
    let input, cached, written = 0, context, id = null, by = null;
    if (harness === 'claude') {
      const message = row.type === 'assistant' ? claudeMessage(row) : null;
      if (!message || row.parent_tool_use_id) continue;
      ({ input_tokens: input, cache_read_input_tokens: cached, cache_creation_input_tokens: written = 0 } = message.usage ?? {});
      context = input + cached + written;
      id = message.id ?? null;
      by = message.model;
    } else if (harness === 'codex') {
      if (row.type === 'turn_context') model = row.payload?.model ?? null;
      const record = row.type === 'token_usage_record', info = row.payload?.type === 'token_count' ? row.payload.info : null;
      if (!record && !info) continue;
      const total = record ? row.payload?.thread_token_usage : info.total_token_usage;
      // Codex counts cached tokens as part of the input.
      ({ input_tokens: input, cached_input_tokens: cached } = (record ? row.payload?.usage : info.last_token_usage) ?? {});
      context = input;
      // The running total changes with every request. Codex can write both kinds of record, and repeats a count when only
      // rate limits changed.
      id = total ? JSON.stringify([total.input_tokens, total.cached_input_tokens, total.output_tokens]) : null;
      by = (record && row.payload?.model) || model;
    } else if (harness === 'dsh') {
      if (row.type === 'request/header') model = row.data?.header?.config?.model ?? row.data?.model ?? null;
      if (row.type !== 'assistant/message' && row.type !== 'assistant/attempt') continue;
      const stream = row.data?.stream;
      const usage = row.data?.usage ?? (Array.isArray(stream) ? stream.findLast(chunk => chunk?.type === 'usage')?.usage : null) ?? {};
      ({ inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: written = 0 } = usage);
      const { outputTokens = 0, totalTokens = 0 } = usage;
      context = [outputTokens, totalTokens].every(isCount) ? uncachedInputUsage(usage).inputTokens : null;
      by = model;
    } else {
      const usage = agyCounts(row);
      if (!usage) continue;
      // AGY counts cached tokens apart from the input, as Claude Code does.
      ({ inputTokens: input, cachedInputTokens: cached, cacheWriteTokens: written = 0 } = usage);
      context = input + cached + written;
      by = row.model ?? null;
    }
    const valid = [input, cached, written, context].every(isCount) && cached <= context;
    if (valid && context === 0) continue;
    const request = { at: time(row.timestamp ?? row.created_at ?? row.time), context: valid ? context : null, cached, model: by, id };
    const same = id && known.get(id);
    if (!same) {
      found.push(request);
      if (id) known.set(id, request);
    } else if (same.context === null && valid) Object.assign(same, request, { at: same.at });
  }
  return found;
});
const sessionRequests = run => {
  const path = sessionPath(run);
  return path && !path.endsWith('.db') ? readRequests(JSON.stringify([run.harness, path])) : null;
};

const inherits = run => run.sessionStrategy === 'append_upstream' || run.sessionStrategy === 'fork_upstream';
/** The upstream whose session a Run continues or forks. null: it does not, or its log does not say. */
const inheritedPoint = run => (inherits(run) && facts(run)?.inheritedFrom) || null;
// AGY stamps whole seconds.
const begins = run => run.harness === 'agy' ? Math.floor(time(run.startedAt) / 1000) * 1000 : time(run.startedAt);

const earlierThan = (run, list) => (list ?? []).filter(r => r !== run && r.harness === run.harness && r.nativeSessionId &&
  time(r.startedAt) <= time(run.startedAt) && !(time(r.endedAt) > time(run.startedAt)))
  .sort((a, b) => time(a.endedAt ?? a.startedAt) - time(b.endedAt ?? b.startedAt));
/** The Run of the upstream that a fork started from. */
const forkedRun = memo(run => run.sessionStrategy === 'fork_upstream' ? earlierThan(run, runsOf.get(inheritedPoint(run))).at(-1) : undefined);
/** Other Runs, of any Point, in the session this Run continues or forks that started before it, by the time they ended. */
const earlierInSession = memo(run => earlierThan(run, runsIn.get(run.sessionStrategy === 'fork_upstream' ? forkedRun(run)?.nativeSessionId : run.nativeSessionId)));

/**
 * The requests of a session itself. A Codex fork can copy the counts of the session it came from, under new times. A copy is
 * known by its running total: without totals, none of the counts is certain. null: the source cannot be read.
 */
const ownRequests = memo(run => {
  const list = sessionRequests(run);
  const fork = run.harness === 'codex' && [run, ...(runsIn.get(run.nativeSessionId) ?? [])].find(r => r.harness === 'codex' && r.sessionStrategy === 'fork_upstream');
  if (!list || !fork) return list;
  const source = earlierInSession(fork).findLast(sessionPath), copied = source && sessionRequests(source)?.filter(r => r.at <= time(fork.startedAt));
  if (!copied) return null;
  const ids = new Set(copied.map(r => r.id).filter(Boolean)), nameless = copied.some(r => !r.id && r.context !== null);
  return list.filter(r => !ids.has(r.id)).map(r => (nameless && !r.id ? { ...r, context: null } : r));
});

/** The first request of a Run, or null when it cannot be told. */
function firstRequest(run) {
  const list = run.sessionStrategy === 'fork_upstream' ? ownRequests(run) : sessionRequests(run);
  if (!list || !Number.isFinite(time(run.endedAt))) return null;
  const from = begins(run), i = list.findIndex(r => r.at >= from && r.at <= time(run.endedAt));
  // An undated line right before it could have been the first one.
  if (i < 0 || list[i].context === null || Number.isNaN(list[i - 1]?.at)) return null;
  // Two AGY Runs that share a second: the request could belong to either.
  if (run.harness === 'agy' && run.sessionStrategy !== 'fresh' && list[i].at === from && earlierInSession(run).some(r => time(r.endedAt) >= from)) return null;
  return list[i];
}

/**
 * Whether a Run is known to have sent no request: an import, or one whose log holds only its launch and an
 * error. DSH does not log that a turn started. */
const silent = run => run.model === 'native' || (run.status !== 'done' && run.harness !== 'dsh' && facts(run)?.active === false);

/** The last request in the session before a Run continued or forked it, or null when it cannot be told. */
function requestBefore(run) {
  const forked = run.sessionStrategy === 'fork_upstream', earlier = earlierInSession(run);
  const source = forked ? earlier.findLast(sessionPath) : run, list = source && ownRequests(source);
  if (!list) return null;
  const i = list.findLastIndex(r => forked ? r.at <= time(run.startedAt) : r.at < begins(run));
  // An undated line right after it could have been the last one.
  if (i < 0 || list[i].context === null || Number.isNaN(list[i + 1]?.at)) return null;
  // With a recorded turn (`nativeAnchorId`) a fork starts there, not at the end of a session that went on after it. Imported
  // turns are all dated when they were imported.
  const origin = forkedRun(run);
  if (origin?.nativeAnchorId && (list[i].at > time(origin.endedAt) ||
    earlier.some(r => r.model === 'native' && r.nativeAnchorId !== origin.nativeAnchorId && begins(r) >= begins(origin)))) return null;
  // A later Run can have sent a request that left no record, and so can one that was cut off after this request.
  return earlier.some(r => !silent(r) && (begins(r) > list[i].at || (r.status !== 'done' && !(time(r.endedAt) < list[i].at)))) ? null : list[i];
}

const HOUR = 3_600_000;
const strategyOf = run => run.sessionStrategy ?? 'unknown';
const firstRequests = runs.filter(r => r.status === 'done').map(run => {
  // Without a recorded strategy nobody can tell what the first request should have found in the cache.
  const first = run.sessionStrategy ? firstRequest(run) : null;
  const fresh = run.sessionStrategy === 'fresh';
  const before = first && !fresh ? requestBefore(run) : null;
  return {
    runId: run.id, harness: run.harness, strategy: strategyOf(run),
    model: fresh ? 'new session' : before?.model && first.model ? (before.model === first.model ? 'same' : 'different') : null,
    idle: fresh ? 'new session' : before ? (first.at - before.at > HOUR ? 'over 1 hour' : 'up to 1 hour') : null,
    idleMinutes: before ? Math.round((first.at - before.at) / 60000) : null,
    context: first?.context ?? null, cached: first?.cached ?? null, hitRate: first ? first.cached / first.context : null,
  };
});

// Agents mostly write what they did not check near the end, so a card without the end has usually lost it.
const END = 200;

/**
 * How much of a conclusion is on a card, or null when the card was not made from it. After the title a card holds either
 * the whole text, or its start, a "…" and sometimes its end. Then " | " and more fields can follow.
 */
function held(card, text) {
  const body = card.slice(card.indexOf(' | ')), start = body.indexOf(' | ' + text.slice(0, END));
  if (start < 0) return null;
  const rest = body.slice(start + 3), closes = tail => !tail || tail.startsWith(' | ');
  if (rest.startsWith(text) && closes(rest.slice(text.length))) return { delivered: text.length, end: text.length };
  // A plain cut ends before metadata. Only a spaced separator can introduce a retained tail. The text can have a "…" of its
  // own before the cut, so start from the last one.
  for (let cut = rest.lastIndexOf('…'); cut >= 0; cut = cut ? rest.lastIndexOf('…', cut - 1) : -1) {
    const after = rest.slice(cut + 1);
    if (cut < text.length && closes(after) && text.startsWith(rest.slice(0, cut))) return { delivered: cut, end: 0 };
    if (rest[cut - 1] !== ' ' || !after.startsWith(' ')) continue;
    const head = cut - 1;
    if (!text.startsWith(rest.slice(0, head))) continue;
    let end = Math.min(text.length - head, after.length - 1);
    while (end > 0 && !(after.startsWith(text.slice(-end), 1) && closes(after.slice(end + 1)))) end--;
    if (end > 0) return { delivered: head + end, end };
  }
  return null;
}

/**
 * The upstream conclusion a card was made from. The opening alone does not settle that: two versions can start alike. It is
 * the conclusion that made the version the Run was given, or the current one if nothing has changed since. Any other text
 * counts only when the card holds all of it. null: none of them, or more than one.
 */
function originalOf(pointId, card, run, version) {
  const point = points.get(pointId), current = stored(point?.conclusion, 'conclusion');
  const texts = (runsOf.get(pointId) ?? []).flatMap(r => (facts(r)?.conclusions ?? [])
    .map(c => ({ ...c, made: r.pointVersion > 0 && r.pointVersion + 1 === version }))).filter(c => c.text && time(c.at) <= time(run.startedAt));
  const kept = typeof current?.summary === 'string' ? flat(current.summary) : '';
  // The caller of the API can set the time of an edit, so a Run that made this very version outweighs it.
  const sure = kept && point.version === version ? [kept] : texts.some(c => c.made) ? texts.filter(c => c.made).map(c => c.text)
    : kept && time(current.updatedAt) <= time(run.startedAt) ? [kept] : [];
  const fits = list => [...new Set(list)].map(text => ({ ...held(card, text), length: text.length })).filter(c => c.delivered !== undefined);
  const found = fits(sure);
  if (found.length) return found.length === 1 ? found[0] : null;
  return fits([...texts.map(c => c.text), kept]).find(c => c.delivered === c.length) ?? null;
}

// "decision/inline" cards are left out: those upstreams have no session, so nothing could be read back.
const cards = runs.flatMap(run => {
  const upstreams = stored(run.upstreamVersions, 'upstreamVersions') ?? {}, known = Object.keys(upstreams).length > 0, inherited = inheritedPoint(run);
  // Only Runs from before strategies were recorded can have cards without upstream versions.
  if (!known && run.sessionStrategy) return [];
  // Cards have their own heading after the brief. The brief, a card or an error in the recovery note can quote another one.
  // The real recovery note comes after the cards and names a failed Run of this Point.
  const heading = run.sessionStrategy === 'resume_self' ? /^(?:Updated\/new upstream points .*L0 cards \(evidence|Additional upstream points \()/gm
    : /^(?:(?:Upstream|Direct|Updated)[^|\n]*L0 cards \(evidence|Additional upstream points \()/gm;
  const headings = [...run.compiledPrompt.matchAll(heading)].map(match => match.index);
  const failed = new Set(runsOf.get(run.pointId).filter(r => r.status === 'failed' || r.status === 'interrupted').map(r => r.id));
  const recovery = [...run.compiledPrompt.matchAll(/\n\nRecovery: run (r_\w+) /g)].find(match => match.index > headings[0] && failed.has(match[1]))?.index ?? Infinity;
  const start = headings.findLast(index => index < recovery);
  if (start === undefined) return [];
  const prompt = run.compiledPrompt.slice(0, recovery);
  const lines = new Map([...prompt.slice(start).matchAll(/^upstream \| (p_\w+) \| (.*)$/gm)].map(match => [match[1], match[2]]));
  // Resume only sends versions that changed since this Point last finished in the same session.
  const previous = run.sessionStrategy === 'resume_self' && run.nativeSessionId
    ? runsOf.get(run.pointId).findLast(r => r.status === 'done' && r.nativeSessionId === run.nativeSessionId && time(r.startedAt) < time(run.startedAt))
    : null;
  const sent = stored(previous?.upstreamVersions, 'upstreamVersions');
  return [...lines].filter(([id]) => id !== inherited && (!known || (Object.hasOwn(upstreams, id) && sent?.[id] !== upstreams[id]))).map(([upstream, card]) => {
    // An inherited upstream has no card, only a quote at most. Without knowing which one it is, no card is certain.
    const original = inherits(run) && !inherited ? null : originalOf(upstream, card, run, upstreams[upstream]);
    return {
      runId: run.id, upstreamPointId: upstream, strategy: strategyOf(run),
      truncated: original && original.delivered < original.length, originalLength: original?.length ?? null,
      delivered: original?.delivered ?? null, endDelivered: original && original.end >= Math.min(END, original.length),
      readBack: facts(run)?.reads.has(upstream) ?? null,
    };
  });
});

const count = (rows, test) => rows.filter(test).length;
function quantile(numbers, q) {
  if (!numbers.length) return null;
  const sorted = numbers.toSorted((a, b) => a - b), middle = sorted.length / 2;
  if (q === 0.5 && Number.isInteger(middle)) return (sorted[middle - 1] + sorted[middle]) / 2;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}
const groups = (rows, keys) => [...Map.groupBy(rows, row => JSON.stringify(keys.map(k => row[k])))]
  .sort(([a], [b]) => a < b ? -1 : 1).map(([, group]) => [Object.fromEntries(keys.map(k => [k, group[0][k]])), group]);
const byStrategy = summary => [...groups(cards, ['strategy']), [{ strategy: 'all' }, cards]].map(([key, rows]) => ({ ...key, ...summary(rows) }));
const cut = cards.filter(c => c.truncated), whole = cards.filter(c => c.truncated === false);

const finished = runs.filter(r => r.status === 'done');
/** Why a person should check the result of a completed Run. `reason` is null when nothing is wrong. null: it cannot be told. */
const checked = finished.map(run => {
  const log = facts(run);
  if (!log) return null;
  const texts = log.finals.length ? log.finals : [''], text = texts.length === 1 ? texts[0] : log.reply.text;
  const reasons = new Set(log.asked ? [null] : texts.map(t => !t ? 'no reply'
    : !log.committed && log.beforeTool(t) ? 'written before last tool call' : t.length < 120 ? 'short' : null));
  return reasons.size > 1 ? null : { runId: run.id, harness: run.harness, reason: [...reasons][0], length: texts.length === 1 ? text.length : null,
    point: points.get(run.pointId)?.title ?? run.pointId, text: text.slice(0, 120) };
});
const freshRuns = runs.filter(r => r.sessionStrategy === 'fresh');
const report = {
  filter: { since: values.since ?? null, until: values.until ?? null, goal: values.goal ?? null },
  runs: runs.length, stillRunning: inRange.length - runs.length,
  firstRequest: groups(firstRequests, ['harness', 'strategy', 'model', 'idle']).map(([key, rows]) => {
    const rates = rows.map(r => r.hitRate).filter(r => r !== null);
    return { ...key, runs: rows.length, measured: rates.length, medianHitRate: quantile(rates, 0.5),
      // A new session has no earlier context to miss.
      ...(key.strategy !== 'fresh' && { missed: rates.length ? count(rates, r => r < 0.5) : null }) };
  }),
  cards: {
    byStrategy: byStrategy(rows => {
      const short = rows.filter(c => c.truncated), sum = key => short.reduce((total, c) => total + c[key], 0);
      return { cards: rows.length, truncated: short.length, unknown: count(rows, c => c.truncated === null),
        textDelivered: short.length ? sum('delivered') / sum('originalLength') : null,
        endLost: count(short, c => !c.endDelivered) };
    }),
    originalLength: [['truncated', cut], ['complete', whole]].map(([card, rows]) => {
      const lengths = rows.map(c => c.originalLength);
      return { card, cards: rows.length, p50: quantile(lengths, 0.5), p75: quantile(lengths, 0.75), p90: quantile(lengths, 0.9), max: quantile(lengths, 1) };
    }),
  },
  readBack: byStrategy(rows => {
    const known = rows.filter(c => c.truncated !== null && c.readBack !== null);
    const some = known.filter(c => c.truncated), all = known.filter(c => !c.truncated);
    return { truncated: some.length, truncatedRead: count(some, c => c.readBack),
      complete: all.length, completeRead: count(all, c => c.readBack), unknown: rows.length - known.length };
  }),
  emptyConclusions: {
    completedRuns: finished.length, unknown: count(checked, c => c === null), candidates: checked.filter(c => c?.reason),
  },
  freshReasons: { freshRuns: freshRuns.length, ...Object.fromEntries([...FRESH_REASONS, null].map(reason =>
    [reason ?? 'unknown', count(freshRuns, r => (FRESH_REASONS.includes(r.freshReason) ? r.freshReason : null) === reason)])) },
};

if (values.json) {
  console.log(JSON.stringify({ ...report, details: { firstRequests, cards } }, null, 2));
} else {
  const table = (title, rows) => {
    console.log('\n' + title);
    if (!rows.length) return console.log('none');
    console.table(rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v ?? 'unknown']))));
  };
  const percent = rate => rate === null ? null : Math.round(rate * 100) + '%';
  console.log(`${report.runs} runs` + (report.stillRunning ? `, ${report.stillRunning} still running and left out` : ''));
  table('First request: cache misses (completed runs)', report.firstRequest.map(({ medianHitRate, ...row }) => ({ ...row, medianHitRate: percent(medianHitRate) })));
  table('Upstream cards', report.cards.byStrategy.map(({ textDelivered, ...row }) => ({ ...row, textDelivered: row.truncated ? percent(textDelivered) : '' })));
  table('Length of the upstream conclusion, in characters', report.cards.originalLength);
  table('Read back in the same run', report.readBack);
  const { candidates, completedRuns, unknown } = report.emptyConclusions;
  console.log(`\nPossibly empty conclusions, to check by hand (${completedRuns} completed runs, ${unknown} unknown)`);
  for (const c of candidates) console.log(`  ${c.runId} ${c.harness}, ${c.reason}, ${c.length === null ? 'unknown length' : c.length + ' characters'} | ${c.point} | ${c.text}`);
  if (!candidates.length) console.log('none');
  table('Why sessions started fresh', [report.freshReasons]);
}
