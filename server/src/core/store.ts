import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import {
  buildOutgoingAdjacency, directInputPoints, downstreamPointIds, inboxEffectiveStatus,
  RECENT_DONE_WINDOW_MS, selectGlobalInboxCandidates, selectGlobalInboxPoints,
} from '../../../shared/global-inbox.ts';
import type {
  CreateGoalInput, CreatePointInput, CreateRunInput, CreateTaskInput, MovePointInput, MovePointResult,
  MoveTaskInput, MoveTaskResult, StoreLike,
  UpdateGoalInput, UpdatePointInput, UpdatePointRuntimeInput, UpdateRunInput, UpdateSettingsInput,
} from '../../../shared/interfaces.ts';
import {
  agyModelEffort, AUTO_SPAWNS, CONCURRENCY, FRESH_REASONS, HARNESSES, isAutoSpawnLimit, isBulkEffort, isConcurrencyLimit, isHarness, isReasoningEffort, parseAutoSpawnLimit,
  parseConcurrencyLimit, PERMISSION_MODES, REASONING_EFFORTS, supportsSeparateEffort,
  MCP_HARNESSES, validMcpSettings, type McpCatalog, type McpHarness,
  type BulkEffort, type CrossReadRecord, type Edge, type FreshReason, type GlobalInboxResponse, type Goal, type GoalGraphSnapshot, type GoalInboxSummary, type GoalUsageLedger, type GoalUsageSummary,
  type HarnessKind, type InboxItemSummary, type InboxRunSummary, type PermissionMode, type Point, type ReasoningEffort, type Run, type RunSummary, type StaleCode, type Task, type TrifoldSettings, type UsageSummary,
} from '../../../shared/types.ts';
import type { ClaudeRules } from '../harnesses/mcp-selection.ts';
import { InvalidRemoteConfigError, normalizeGoalRemote } from '../harnesses/ssh.ts';
import { hasCompactionEvent, removeRunEvents } from './events.ts';
import { EdgeConflictError, invalidateAddedPrerequisite, propagateStale, propagateStaleOutside, questionId, wouldCreateCycle } from './graph.ts';

export { InvalidRemoteConfigError };

export class TargetGoalNotFoundError extends Error {}
export class InvalidTargetTaskError extends Error {}
export class InvalidEdgeEndpointError extends Error {}
export class InvalidPointEffortError extends Error {}

function pointEffort(harness: HarnessKind, effort?: ReasoningEffort | null) {
  if (effort == null) return null;
  if (!isReasoningEffort(effort)) {
    throw new InvalidPointEffortError('Invalid effort for ' + harness);
  }
  return effort;
}

export class PointRunConflictError extends Error {}

export interface ImportedNativeSessionRef {
  goalId: string;
  goalTitle: string;
  harness: HarnessKind;
  nativeSessionId: string | null;
  nativeSessionPath: string | null;
}

const id = (prefix: string) => prefix + '_' + randomBytes(4).toString('hex');
const now = () => new Date().toISOString();
const jsonColumns = new Set(['conclusion', 'pendingQuestion', 'decisions', 'answer', 'usage', 'upstreamVersions', 'remote', 'staleCodes', 'mcpSelection']);

function normalizeStalePatch<T extends { staleReason?: string | null; staleCodes?: StaleCode[] }>(input: T): T {
  if (input.staleCodes !== undefined) {
    return { ...input, staleCodes: [...new Set(input.staleCodes)] };
  }
  if (input.staleReason === null) {
    return { ...input, staleCodes: [] };
  }
  return input;
}
const goalFlags = ['autoAdvance', 'pinned', 'archived'] as const;
const anchorColumn = 'nativeAnchorId TEXT CHECK(nativeAnchorId IS NULL OR nativeSessionId IS NOT NULL)';
const harnessCheck = `CHECK(harness IN (${HARNESSES.map(kind => `'${kind}'`).join(',')}))`;
const spawnLimitColumn = `maxAutoSpawns INTEGER NOT NULL DEFAULT ${AUTO_SPAWNS.default}
  CHECK(maxAutoSpawns BETWEEN ${AUTO_SPAWNS.min} AND ${AUTO_SPAWNS.max})`;
const concurrencyColumn = `maxConcurrency INTEGER NOT NULL DEFAULT ${CONCURRENCY.default}
  CHECK(maxConcurrency BETWEEN ${CONCURRENCY.min} AND ${CONCURRENCY.max})`;
const permissionModeSet = new Set<string>(PERMISSION_MODES);

function parseEffort(value: unknown): BulkEffort | null {
  return isBulkEffort(value) ? value : null;
}

/** The harnesses that followed the one effort setting of older versions. */
function legacyEfforts(effort: BulkEffort, agyModel?: string): TrifoldSettings['defaultEfforts'] {
  // An AGY model name with an effort in it won over that setting.
  return Object.fromEntries(HARNESSES
    .filter(harness => supportsSeparateEffort(harness) && !(harness === 'agy' && agyModel && agyModelEffort(agyModel)))
    .map(harness => [harness, effort]));
}

function parsePermissionMode(value: unknown): PermissionMode | null {
  return typeof value === 'string' && permissionModeSet.has(value) ? (value as PermissionMode) : null;
}

function defaultEnvPermissionMode(): PermissionMode {
  return parsePermissionMode(process.env.TRIFOLD_PERMISSION_MODE?.trim()) ?? 'workspace-write';
}

function hydrate<T>(row: Record<string, SQLOutputValue>): T {
  const { locked_by_human, pins_json, constraints_json, effortIgnored, ...data }: Record<string, unknown> = row;
  if (effortIgnored) data.effort = null;
  if (locked_by_human !== undefined) data.lockedByHuman = Boolean(locked_by_human);
  for (const key of goalFlags) {
    if (data[key] !== undefined) data[key] = Boolean(data[key]);
  }
  for (const key of jsonColumns) {
    if (typeof row[key] === 'string') data[key] = JSON.parse(row[key]);
  }
  return data as T;
}

const edgeFields = 'id, goal_id AS goalId, from_point_id AS fromPointId, to_point_id AS toPointId, created_at AS createdAt';
const runSummaryFields = 'id, pointId, pointVersion, upstreamVersions, goalId, harness, model, effort, mode, sessionStrategy, mcpSelection, freshReason, status, pid, nativeSessionId, nativeAnchorId, nativeSessionPath, eventsPath, answer, error, usage, startedAt, endedAt';

const crossReadQuery = `
  SELECT cr.*, target.title AS targetTitle FROM cross_reads cr
  JOIN points target ON target.id = cr.targetPointId
`;

export function ensureActiveTask(store: StoreLike, goalId: string, title = '主线任务'): Task {
  return store.listTasks(goalId).find(task => !task.archived) ?? store.createTask({ goalId, title });
}

function isUsageValue(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function emptyFreshReasons(): Record<FreshReason | 'unknown', number> {
  const counts = { unknown: 0 } as Record<FreshReason | 'unknown', number>;
  for (const reason of FRESH_REASONS) counts[reason] = 0;
  return counts;
}

class UsageTotals {
  readonly summary: UsageSummary = {
    runCount: 0, inputTokens: null, cachedInputTokens: null, uncachedInputTokens: null,
    outputTokens: null, reasoningTokens: null, costUsd: null, hitRate: null, compactionFallbacks: null,
    observed: { inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0,
      reasoningTokens: 0, costUsd: 0, hitRate: 0, compactionFallbacks: 0 },
    strategies: { fresh: 0, append_upstream: 0, fork_upstream: 0, resume_self: 0, unknown: 0 },
    freshReasons: emptyFreshReasons(),
  };
  private comparableInput = 0;
  private hits = 0;

  private add(key: keyof UsageSummary['observed'], value: number) {
    this.summary[key] = (this.summary[key] ?? 0) + value;
    this.summary.observed[key]++;
  }

  record({ usage, sessionStrategy, freshReason }: Pick<Run, 'usage' | 'sessionStrategy' | 'freshReason'>) {
    const { strategies, freshReasons, observed } = this.summary;
    this.summary.runCount++;
    const strategy = sessionStrategy && Object.hasOwn(strategies, sessionStrategy) ? sessionStrategy : 'unknown';
    strategies[strategy]++;
    if (strategy === 'fresh') {
      const reason = freshReason && Object.hasOwn(freshReasons, freshReason) ? freshReason : 'unknown';
      freshReasons[reason]++;
      if (usage && (usage.compactionFallbacks === 0 || usage.compactionFallbacks === 1)) {
        this.add('compactionFallbacks', usage.compactionFallbacks);
      } else if (reason !== 'unknown' && reason !== 'compaction_unverifiable') {
        this.add('compactionFallbacks', reason === 'compaction_fallback' ? 1 : 0);
      }
    }
    if (!usage) return;
    for (const key of ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens', 'costUsd'] as const) {
      const value = usage[key];
      if (isUsageValue(value)) this.add(key, value);
    }
    // Cache reads can span turns. Never subtract unmatched counters or average per-Run ratios.
    const { inputTokens: input, cachedInputTokens: cached } = usage;
    if (!isUsageValue(input) || !isUsageValue(cached) || cached > input) return;
    this.add('uncachedInputTokens', input - cached);
    if (input > 0) {
      this.comparableInput += input;
      this.hits += cached;
      this.summary.hitRate = this.hits / this.comparableInput;
      observed.hitRate++;
    }
  }
}

export class TrifoldStore implements StoreLike {
  readonly dataDir: string;
  readonly runsDir: string;
  private readonly db: DatabaseSync;
  private readonly pendingLogDeletes = new Set<string>();

  constructor(dataDir = process.env.TRIFOLD_DATA_DIR || join(homedir(), '.trifold')) {
    this.dataDir = dataDir;
    this.runsDir = join(dataDir, 'runs');
    mkdirSync(this.runsDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, 'trifold.sqlite'), { timeout: 5000 });
    try {
      // Rebuilding a parent table must not cascade. SQLite ignores this pragma inside a transaction.
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF;');
      this.transaction(() => this.initializeSchema());
      this.db.exec('PRAGMA foreign_keys=ON;');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private initializeSchema(): void {
    // The shipped store uses camelCase. Normalize the alternate V0.1 layout before creating indexes.
    const timestamps = ['created_at', 'updated_at'];
    const native = ['native_session_id', 'native_session_path'];
    this.renameLegacyColumns('goals', timestamps);
    this.renameLegacyColumns('tasks', ['goal_id', ...timestamps]);
    this.renameLegacyColumns('points', [
      'goal_id', 'task_id', 'conclusion_json', 'pending_question_json', 'stale_reason',
      'active_run_id', 'last_run_id', ...native, ...timestamps,
    ]);
    this.renameLegacyColumns('runs', [
      'point_id', 'goal_id', 'events_path', 'compiled_prompt', 'usage_json', 'started_at', 'ended_at', ...native,
    ]);
    this.renameLegacyColumns('cross_reads', ['caller_point_id', 'target_point_id', 'created_at']);
    const oldEdges = this.columns('edges');
    const rebuildEdges = oldEdges.has('kind') || oldEdges.has('note') || oldEdges.has('goalId');
    if (rebuildEdges) this.db.exec('ALTER TABLE edges RENAME TO edges_v01');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
        cwd TEXT NOT NULL, remote TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
        autoAdvance INTEGER NOT NULL DEFAULT 0,
        ${spawnLimitColumn},
        pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, goalId TEXT NOT NULL REFERENCES goals ON DELETE CASCADE,
        title TEXT NOT NULL, description TEXT NOT NULL, position INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, UNIQUE(goalId, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS points (
        id TEXT PRIMARY KEY, goalId TEXT NOT NULL, taskId TEXT NOT NULL,
        title TEXT NOT NULL, prompt TEXT NOT NULL, harness TEXT NOT NULL ${harnessCheck},
        model TEXT, status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','running','needs_human','done','stale','failed')),
        locked_by_human INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, conclusion TEXT, pendingQuestion TEXT, staleReason TEXT,
        staleCodes TEXT NOT NULL DEFAULT '[]', decisions TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1, activeRunId TEXT, lastRunId TEXT, spawnedByRunId TEXT,
        nativeSessionId TEXT, nativeSessionPath TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
        UNIQUE(goalId, id), FOREIGN KEY(goalId, taskId) REFERENCES tasks(goalId, id) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS edges (
        id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, from_point_id TEXT NOT NULL, to_point_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(goal_id, from_point_id) REFERENCES points(goalId, id) ON DELETE CASCADE,
        FOREIGN KEY(goal_id, to_point_id) REFERENCES points(goalId, id) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, pointId TEXT NOT NULL, goalId TEXT NOT NULL,
        harness TEXT NOT NULL ${harnessCheck}, model TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('fresh','resume')),
        status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','failed','stopped','interrupted')),
        pid INTEGER, nativeSessionId TEXT, nativeSessionPath TEXT, eventsPath TEXT NOT NULL,
        compiledPrompt TEXT NOT NULL, answer TEXT, error TEXT, usage TEXT, startedAt TEXT NOT NULL, endedAt TEXT,
        FOREIGN KEY(goalId, pointId) REFERENCES points(goalId, id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS runs_by_point ON runs(pointId, startedAt);
      CREATE INDEX IF NOT EXISTS runs_by_goal ON runs(goalId, startedAt);
      CREATE INDEX IF NOT EXISTS runs_by_events_path ON runs(eventsPath);
      CREATE INDEX IF NOT EXISTS idx_runs_harness_native_session ON runs(harness, nativeSessionId);
      CREATE INDEX IF NOT EXISTS idx_points_native_sessions ON points(goalId, harness, nativeSessionId, nativeSessionPath)
        WHERE nativeSessionId IS NOT NULL OR nativeSessionPath IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_runs_native_sessions ON runs(goalId, harness, nativeSessionId, nativeSessionPath)
        WHERE nativeSessionId IS NOT NULL OR nativeSessionPath IS NOT NULL;
      CREATE TABLE IF NOT EXISTS cross_reads (
        id TEXT PRIMARY KEY, callerPointId TEXT NOT NULL REFERENCES points ON DELETE CASCADE,
        targetPointId TEXT NOT NULL REFERENCES points ON DELETE CASCADE,
        level TEXT NOT NULL CHECK(level IN ('card','index','slice')), query TEXT, createdAt TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS reads_by_caller ON cross_reads(callerPointId);
      CREATE TABLE IF NOT EXISTS mcp_catalog (
        harness TEXT PRIMARY KEY, catalog TEXT NOT NULL, rules TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, updatedAt TEXT NOT NULL
      ) STRICT;
    `);

    if (!this.columns('mcp_catalog').has('rules')) this.db.exec('ALTER TABLE mcp_catalog ADD COLUMN rules TEXT');
    if (!this.columns('tasks').has('archived')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
    }
    const goalColumns = this.columns('goals');
    for (const key of goalFlags) {
      if (!goalColumns.has(key)) this.db.exec(`ALTER TABLE goals ADD COLUMN ${key} INTEGER NOT NULL DEFAULT 0`);
    }
    const quota = goalColumns.get('maxAutoSpawns');
    if (!quota) {
      // Pre-quota Goals keep the historical migration default, not the new-Goal budget.
      this.db.exec(`ALTER TABLE goals ADD COLUMN ${spawnLimitColumn}; UPDATE goals SET maxAutoSpawns = 4;`);
    } else if (quota.dflt_value === '4') {
      // V0.8 paired DEFAULT 4 with CHECK 0..20. Replace just this column to avoid cascading deletes.
      this.db.exec(`
        ALTER TABLE goals RENAME COLUMN maxAutoSpawns TO oldMaxAutoSpawns;
        ALTER TABLE goals ADD COLUMN ${spawnLimitColumn};
        UPDATE goals SET maxAutoSpawns = oldMaxAutoSpawns;
        ALTER TABLE goals DROP COLUMN oldMaxAutoSpawns;
      `);
    }
    // Goals from before the setting keep the three slots they always had.
    if (!goalColumns.has('maxConcurrency')) this.db.exec(`ALTER TABLE goals ADD COLUMN ${concurrencyColumn}`);
    if (!goalColumns.has('remote')) this.db.exec('ALTER TABLE goals ADD COLUMN remote TEXT');
    if (goalColumns.has('version')) this.db.exec('ALTER TABLE goals DROP COLUMN version');
    // Legacy databases stored pinned as a bare 1 flag; assign distinct pin ranks preserving current order.
    if (this.db.prepare('SELECT 1 FROM goals WHERE pinned > 0 GROUP BY pinned HAVING COUNT(*) > 1 LIMIT 1').get()) {
      this.db.exec(`
        WITH ranked AS (
          SELECT id, ROW_NUMBER() OVER (ORDER BY pinned ASC, updatedAt DESC, rowid DESC) AS rank
          FROM goals WHERE pinned > 0
        )
        UPDATE goals SET pinned = (SELECT rank FROM ranked WHERE ranked.id = goals.id)
        WHERE pinned > 0
      `);
    }
    const pointColumns = this.columns('points');
    if (!pointColumns.has('effort')) this.db.exec('ALTER TABLE points ADD COLUMN effort TEXT');
    if (!pointColumns.has('effortIgnored')) {
      // An effort in the AGY model name, the Point's own or the one it took from the settings, used to win over the
      // Point's effort, which therefore never took effect. Mark those Points instead of changing them, so an effort set
      // from now on does.
      const inSettings = agyModelEffort(this.getSettings().defaultModels.agy ?? '');
      this.db.exec(`ALTER TABLE points ADD COLUMN effortIgnored INTEGER NOT NULL DEFAULT 0;
        UPDATE points SET effortIgnored = 1 WHERE harness = 'agy' AND effort IS NOT NULL AND (
          ${inSettings ? "coalesce(model, '') = '' OR " : ''}${['none', ...REASONING_EFFORTS].map(effort => `lower(model) LIKE '%_-${effort}'`).join(' OR ')})`);
    }
    if (!pointColumns.has('spawnedByRunId')) this.db.exec('ALTER TABLE points ADD COLUMN spawnedByRunId TEXT');
    if (!pointColumns.has('locked_by_human')) {
      this.db.exec('ALTER TABLE points ADD COLUMN locked_by_human INTEGER NOT NULL DEFAULT 0');
    }
    if (!pointColumns.has('pinned')) {
      this.db.exec('ALTER TABLE points ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
    }
    if (!pointColumns.has('sessionVersion')) {
      this.db.exec('ALTER TABLE points ADD COLUMN sessionVersion INTEGER');
    }
    if (!pointColumns.has('nativeAnchorId')) this.db.exec(`ALTER TABLE points ADD COLUMN ${anchorColumn}`);
    if (!pointColumns.has('staleCodes')) {
      this.db.exec("ALTER TABLE points ADD COLUMN staleCodes TEXT NOT NULL DEFAULT '[]'");
      this.backfillLegacyStaleCodes();
    }
    if (!pointColumns.has('decisions')) {
      this.db.exec("ALTER TABLE points ADD COLUMN decisions TEXT NOT NULL DEFAULT '[]'");
    }
    if (pointColumns.has('sessionGoalVersion')) this.db.exec('ALTER TABLE points DROP COLUMN sessionGoalVersion');
    const runColumns = this.columns('runs');
    if (!runColumns.has('nativeAnchorId')) this.db.exec(`ALTER TABLE runs ADD COLUMN ${anchorColumn}`);
    if (!runColumns.has('pointVersion')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN pointVersion INTEGER NOT NULL DEFAULT 0');
    }
    if (runColumns.has('goalVersion')) this.db.exec('ALTER TABLE runs DROP COLUMN goalVersion');
    if (!runColumns.has('effort')) this.db.exec('ALTER TABLE runs ADD COLUMN effort TEXT');
    if (!runColumns.has('mcpSelection')) this.db.exec('ALTER TABLE runs ADD COLUMN mcpSelection TEXT');
    if (!runColumns.has('answer')) this.db.exec('ALTER TABLE runs ADD COLUMN answer TEXT');
    if (!runColumns.has('sessionStrategy')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN sessionStrategy TEXT');
    }
    if (!runColumns.has('freshReason')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN freshReason TEXT');
    }
    if (!runColumns.has('upstreamVersions')) {
      this.db.exec("ALTER TABLE runs ADD COLUMN upstreamVersions TEXT NOT NULL DEFAULT '{}'");
    }
    this.updateHarnessCheck('points');
    this.updateHarnessCheck('runs');
    // Older ask-human questions predate runId, including runs already recovered after a crash.
    this.db.exec(`
      UPDATE points AS p SET pendingQuestion = json_set(p.pendingQuestion, '$.runId', r.id)
      FROM runs AS r WHERE p.id = r.pointId AND p.status = 'needs_human'
        AND json_type(p.pendingQuestion, '$.runId') IS NULL
        AND p.pendingQuestion ->> '$.askedAt' BETWEEN r.startedAt AND coalesce(r.endedAt, p.updatedAt)
    `);
    // A failed resume can echo the requested ID. Prefer the last successful owner of this session.
    this.db.exec(`
      UPDATE points SET nativeSessionId = NULL, nativeAnchorId = NULL, nativeSessionPath = NULL, sessionVersion = NULL
      WHERE activeRunId IS NULL AND nativeSessionId IS NOT NULL AND harness <> (
        SELECT r.harness FROM runs r
        WHERE r.pointId = points.id AND r.nativeSessionId = points.nativeSessionId
        ORDER BY (r.status = 'done') DESC, r.startedAt DESC, r.rowid DESC LIMIT 1
      )
    `);
    this.foldBrief('goals', 'constraints', 'description', '核心原则');
    this.foldBrief('points', 'pins', 'prompt', '要求');

    // Rebuild only edges: the old NOT NULL kind and four-column UNIQUE prevent V0.2 inserts.
    if (rebuildEdges) {
      const fields = oldEdges.has('goalId')
        ? 'id, goalId, fromPointId, toPointId, createdAt'
        : 'id, goal_id, from_point_id, to_point_id, created_at';
      this.db.exec(`
        INSERT INTO edges SELECT ${fields} FROM edges_v01 ORDER BY rowid;
        DROP TABLE edges_v01;
      `);
    }
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_edges_unique_pair'").get()) {
      this.db.exec(`
        DELETE FROM edges WHERE rowid NOT IN (
          SELECT min(rowid) FROM edges GROUP BY goal_id, from_point_id, to_point_id
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_unique_pair ON edges(goal_id, from_point_id, to_point_id);
      `);
    }
  }

  /** SQLite cannot alter a CHECK, so copy the table when its harness list is out of date. */
  private updateHarnessCheck(table: 'points' | 'runs') {
    const schema = this.db.prepare('SELECT type, sql FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL').all(table);
    const current = String(schema.find(entry => entry.type === 'table')!.sql);
    const next = current.replace(/CHECK\s*\(\s*harness\s+IN\s*\([^)]*\)\s*\)/i, harnessCheck);
    if (next === current) return;
    this.db.exec(next.replace(/^CREATE TABLE\s+"?\w+"?/i, `CREATE TABLE ${table}_new`));
    this.db.exec(`
      INSERT INTO ${table}_new SELECT * FROM ${table} ORDER BY rowid;
      DROP TABLE ${table};
      ALTER TABLE ${table}_new RENAME TO ${table};
    `);
    for (const entry of schema) if (entry.type === 'index') this.db.exec(String(entry.sql));
  }

  private columns(table: string) {
    const info = this.db.prepare(`PRAGMA table_info(${table})`).all();
    return new Map(info.map(col => [String(col.name), col]));
  }

  /** One-time upgrade for pre-staleCodes rows whose context-refresh markers lived only in Chinese prose. */
  private backfillLegacyStaleCodes(): void {
    const legacyMarkers: readonly [string, StaleCode][] = [
      ['目标描述已变更', 'goal_description_changed'],
      ['目标工作目录已变更', 'goal_cwd_changed'],
      ['目标远端 SSH 配置已变更', 'goal_remote_changed'],
      ['任务描述已变更', 'task_description_changed'],
    ];
    const rows = this.db.prepare('SELECT id, staleReason FROM points WHERE staleReason IS NOT NULL').all();
    const update = this.db.prepare('UPDATE points SET staleCodes = ? WHERE id = ?');
    for (const row of rows) {
      const reason = String(row.staleReason ?? '');
      const codes: StaleCode[] = [];
      for (const part of reason.split('；')) {
        const normalized = part.replace(/^运行期间/, '');
        for (const [token, code] of legacyMarkers) {
          if ((normalized === token || normalized.startsWith(token + ' ')) && !codes.includes(code)) {
            codes.push(code);
          }
        }
      }
      if (codes.length) update.run(JSON.stringify(codes), row.id);
    }
  }

  private renameLegacyColumns(table: string, names: string[]) {
    const columns = this.columns(table);
    for (const name of names) {
      if (!columns.has(name)) continue;
      const field = name.replace(/_json$/, '').replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      this.db.exec(`ALTER TABLE ${table} RENAME COLUMN ${name} TO ${field}`);
    }
    if (table === 'points' && columns.has('goal_id')) {
      // Composite edge foreign keys require this exact parent key, even when id is unique.
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_points_goal_id ON points(goalId, id)');
    }
  }

  private foldBrief(table: 'goals' | 'points', legacy: string, field: string, heading: string) {
    const columns = this.columns(table);
    for (const column of [legacy, legacy + '_json']) {
      const info = columns.get(column);
      if (!info) continue;
      const rows = this.db.prepare(`
        SELECT id, ${field} AS brief, ${column} AS items FROM ${table} WHERE ${column} <> '[]'
      `).all();
      const lock = table === 'points' ? ', locked_by_human = 1' : '';
      const update = this.db.prepare(`UPDATE ${table} SET ${field} = ?, ${column} = '[]'${lock} WHERE id = ?`);
      for (const row of rows) {
        const items: unknown = JSON.parse(String(row.items));
        if (!Array.isArray(items) || !items.every(item => typeof item === 'string')) {
          throw new Error(`Invalid ${table}.${column} for ${row.id}`);
        }
        if (!items.length) continue;
        const brief = String(row.brief ?? '');
        const section = `${heading}：\n- ${items.join('\n- ')}`;
        const folded = ('\n' + brief + '\n').includes('\n' + section + '\n');
        update.run(folded ? brief : [brief, section].filter(Boolean).join('\n\n'), row.id);
      }
      // Bare V0.1 fields are NOT NULL without defaults. Retain only the cleared JSON
      // columns in the alternate layout, with a default for future inserts.
      if (column === legacy || (info.notnull && info.dflt_value === null)) {
        this.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
        if (column !== legacy) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT NOT NULL DEFAULT '[]'`);
      }
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  transaction<T>(work: () => T, mode: 'read' | 'write' = 'write'): T {
    if (this.db.isTransaction) return work();
    this.db.exec(mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = work();
      // Nested deletes share this transaction. Retain logs still referenced at commit.
      if (this.pendingLogDeletes.size) {
        const referenced = this.db.prepare('SELECT 1 FROM runs WHERE eventsPath = ?');
        for (const path of this.pendingLogDeletes) {
          if (referenced.get(path)) this.pendingLogDeletes.delete(path);
        }
      }
      this.db.exec('COMMIT');
      for (const path of this.pendingLogDeletes) removeRunEvents(this.runsDir, path);
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.pendingLogDeletes.clear();
    }
  }

  private one<T>(sql: string, ...values: SQLInputValue[]): T | null {
    const row = this.db.prepare(sql).get(...values);
    return row ? hydrate<T>(row) : null;
  }

  private all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...values).map(hydrate<T>);
  }

  // Only internal column lists enter SQL. Omitted fields and explicit nulls have different meanings.
  private update<T extends Goal | Task | Point | Run>(
    table: 'goals' | 'tasks' | 'points' | 'runs',
    key: string,
    input: Partial<T>,
    columns: (keyof T & string)[],
    bumpVersion = false,
  ): T | null {
    const fields: string[] = [];
    const values: SQLInputValue[] = [];
    for (const name of columns) {
      const value = input[name];
      if (value === undefined) continue;
      if (table === 'goals' && name === 'pinned' && value) {
        fields.push('pinned = CASE WHEN pinned > 0 THEN pinned ELSE COALESCE((SELECT MAX(pinned) FROM goals WHERE pinned > 0), 0) + 1 END');
        continue;
      }
      if (name === 'lockedByHuman' || goalFlags.some(key => key === name)) {
        fields.push(name === 'lockedByHuman' ? 'locked_by_human = ?' : name + ' = ?');
        values.push(Number(value));
        continue;
      }
      // Neither synchronization nor transcript evidence belongs to a replacement session.
      if (name === 'nativeSessionId') {
        const dependent = table === 'points'
          ? ['sessionVersion', 'nativeSessionPath', 'nativeAnchorId'] as const : ['nativeAnchorId'] as const;
        for (const field of dependent) {
          if ((input as Partial<Point>)[field] !== undefined) continue;
          fields.push(`${field} = CASE WHEN nativeSessionId IS ? THEN ${field} END`);
          values.push(value as SQLInputValue);
        }
      }
      fields.push(name + ' = ?');
      values.push(value !== null && jsonColumns.has(name) ? JSON.stringify(value) : value as SQLInputValue);
    }
    if (table !== 'runs') {
      // A write never leaves a Point its time, not even the second of two in one millisecond: `baseUpdatedAt` tells
      // the Point an edit was made on from a later one by it.
      fields.push(table === 'points'
        ? "updatedAt = MAX(?, COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', updatedAt, '+0.001 seconds'), ''))" : 'updatedAt = ?');
      values.push(now());
    }
    if (bumpVersion) fields.push('version = version + 1');
    if (!fields.length) return this.one<T>(`SELECT * FROM ${table} WHERE id = ?`, key);
    return this.one<T>(`UPDATE ${table} SET ${fields.join(', ')} WHERE id = ? RETURNING *`, ...values, key);
  }

  getMcpCatalog(harness: McpHarness): McpCatalog {
    const row = this.db.prepare('SELECT catalog FROM mcp_catalog WHERE harness = ?').get(harness);
    return row ? JSON.parse(String(row.catalog)) : { servers: [], checkedAt: null };
  }

  getClaudeMcpRules(): ClaudeRules {
    const row = this.db.prepare("SELECT rules FROM mcp_catalog WHERE harness = 'claude'").get();
    return row?.rules ? JSON.parse(String(row.rules)) : {};
  }

  saveMcpCatalog(harness: McpHarness, catalog: McpCatalog, rules?: ClaudeRules) {
    if (rules) {
      // Old sessions can still select a removed ID. Never reuse its address for a different account.
      for (const [id, { name }] of Object.entries(this.getClaudeMcpRules())) {
        rules[id] ??= { name, match: null };
      }
    }
    this.db.prepare(`INSERT INTO mcp_catalog (harness, catalog, rules) VALUES (?, ?, ?)
      ON CONFLICT(harness) DO UPDATE SET catalog = excluded.catalog, rules = COALESCE(excluded.rules, mcp_catalog.rules)`)
      .run(harness, JSON.stringify(catalog), rules ? JSON.stringify(rules) : null);
  }

  getSettings(): TrifoldSettings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const map = new Map(rows.map(row => [row.key, row.value]));
    const harness = map.get('defaultHarness');
    const defaultHarness = isHarness(harness) ? harness : 'codex';
    const setEffort = parseEffort(map.get('defaultEffort')) ?? parseEffort(process.env.TRIFOLD_DEFAULT_EFFORT?.trim());
    const permissionMode = parsePermissionMode(map.get('permissionMode')) ?? defaultEnvPermissionMode();
    const maxAutoSpawns = parseAutoSpawnLimit(map.get('maxAutoSpawns')) ?? AUTO_SPAWNS.default;
    const maxConcurrency = parseConcurrencyLimit(map.get('maxConcurrency')) ?? CONCURRENCY.default;
    const defaultModels: Partial<Record<HarnessKind, string>> = {};
    const rawModels = map.get('defaultModels');
    if (rawModels) {
      try {
        const parsed = JSON.parse(rawModels) as Record<string, unknown>;
        for (const harness of HARNESSES) {
          const model = parsed?.[harness];
          if (typeof model === 'string' && model.trim()) defaultModels[harness] = model.trim();
        }
      } catch { /* Ignore corrupted setting JSON and fall back cleanly. */ }
    }
    let defaultEfforts: TrifoldSettings['defaultEfforts'] = {};
    const rawEfforts = map.get('defaultEfforts');
    if (rawEfforts) {
      try {
        const parsed = JSON.parse(rawEfforts) as Record<string, unknown>;
        for (const harness of HARNESSES) {
          const effort = parsed?.[harness];
          if (isReasoningEffort(effort)) defaultEfforts[harness] = effort;
        }
      } catch { /* Ignore corrupted setting JSON and fall back cleanly. */ }
    } else if (setEffort) {
      // Settings from before each harness had its own. A level nobody set is not carried over.
      defaultEfforts = legacyEfforts(setEffort, defaultModels.agy);
    }
    const agyOtherEffort = setEffort && !defaultEfforts.agy && agyModelEffort(defaultModels.agy ?? '') ? setEffort : undefined;
    let mcpSelection: TrifoldSettings['mcpSelection'];
    if (map.has('mcpSelection')) {
      try { mcpSelection = JSON.parse(map.get('mcpSelection')!); } catch { /* Reject below. */ }
      if (!validMcpSettings(mcpSelection)) throw new Error('Invalid stored mcpSelection');
    }
    return {
      defaultHarness, defaultEffort: setEffort ?? 'high', defaultModels, defaultEfforts, ...(agyOtherEffort && { agyOtherEffort }),
      ...(mcpSelection && { mcpSelection }), permissionMode, maxAutoSpawns, maxConcurrency,
    };
  }

  updateSettings(input: UpdateSettingsInput & { maxAutoSpawns?: number; maxConcurrency?: number }): TrifoldSettings {
    return this.transaction(() => {
      const current = this.getSettings();
      const timestamp = now();
      const upsert = this.db.prepare(`
        INSERT INTO settings (key, value, updatedAt) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt
      `);
      if (input.mcpSelection !== undefined) {
        if (!validMcpSettings(input.mcpSelection)) throw new Error('Invalid mcpSelection');
        const next = { ...current.mcpSelection, ...input.mcpSelection };
        for (const key of MCP_HARNESSES) {
          const choice = next[key];
          if (Array.isArray(choice)) next[key] = choice.length ? [...new Set(choice)] : 'none';
        }
        upsert.run('mcpSelection', JSON.stringify(next), timestamp);
      }
      if (input.defaultHarness !== undefined) {
        if (!isHarness(input.defaultHarness)) throw new Error('Invalid defaultHarness');
        upsert.run('defaultHarness', input.defaultHarness, timestamp);
      }
      if (input.defaultEffort !== undefined) {
        const effort = parseEffort(input.defaultEffort);
        if (!effort) throw new Error('Invalid defaultEffort');
        upsert.run('defaultEffort', effort, timestamp);
      }
      if (input.defaultEffort !== undefined || input.defaultEfforts !== undefined) {
        const next = { ...current.defaultEfforts, ...(input.defaultEffort && legacyEfforts(input.defaultEffort)) };
        for (const [harness, effort] of Object.entries(input.defaultEfforts ?? {})) {
          if (!isHarness(harness)) throw new Error('Invalid harness in defaultEfforts');
          if (effort === undefined) continue;
          if (effort === null) delete next[harness];
          else if (isReasoningEffort(effort)) next[harness] = effort;
          else throw new Error('Invalid effort in defaultEfforts');
        }
        upsert.run('defaultEfforts', JSON.stringify(next), timestamp);
      }
      if (input.permissionMode !== undefined) {
        const mode = parsePermissionMode(input.permissionMode);
        if (!mode) throw new Error('Invalid permissionMode');
        upsert.run('permissionMode', mode, timestamp);
      }
      if (input.maxAutoSpawns !== undefined) {
        if (!isAutoSpawnLimit(input.maxAutoSpawns)) throw new Error('Invalid maxAutoSpawns');
        upsert.run('maxAutoSpawns', String(input.maxAutoSpawns), timestamp);
      }
      if (input.maxConcurrency !== undefined) {
        if (!isConcurrencyLimit(input.maxConcurrency)) throw new Error('Invalid maxConcurrency');
        upsert.run('maxConcurrency', String(input.maxConcurrency), timestamp);
      }
      if (input.defaultModels !== undefined) {
        const next: Partial<Record<HarnessKind, string>> = { ...current.defaultModels };
        for (const harness of HARNESSES) {
          if (!(harness in input.defaultModels)) continue;
          const val = input.defaultModels[harness];
          if (typeof val === 'string' && val.trim()) next[harness] = val.trim();
          else delete next[harness];
        }
        upsert.run('defaultModels', JSON.stringify(next), timestamp);
      }
      return this.getSettings();
    });
  }

  reconcileOrphanedRuns(): string[] {
    return this.transaction(() => {
      const timestamp = now();
      const orphaned = this.all<Pick<Run, 'id' | 'pointId'>>(`
        UPDATE runs SET status = 'interrupted', endedAt = ?,
          error = 'Process terminated before completion (recovered on startup)'
        WHERE status = 'running' RETURNING id, pointId`, timestamp);
      const reset = this.db.prepare(`
        UPDATE points SET activeRunId = NULL, updatedAt = ?,
          status = CASE WHEN status = 'running' THEN 'failed' ELSE status END
        WHERE id = ?`);
      for (const run of orphaned) reset.run(timestamp, run.pointId);
      return orphaned.map(run => run.id);
    });
  }

  listGoals(): Goal[] {
    return this.all('SELECT * FROM goals ORDER BY archived ASC, (pinned > 0) DESC, pinned ASC, updatedAt DESC, rowid DESC');
  }

  getGoal(key: string): Goal | null {
    return this.one('SELECT * FROM goals WHERE id = ?', key);
  }

  private remoteScratch(goalId: string): string {
    const cwd = join(this.dataDir, 'remote-workspaces', goalId);
    mkdirSync(cwd, { recursive: true });
    return cwd;
  }

  createGoal(input: CreateGoalInput): Goal {
    const timestamp = now();
    const goalId = id('g');
    const remote = normalizeGoalRemote(input.remote);
    const cwd = input.cwd?.trim() || (remote ? this.remoteScratch(goalId) : process.cwd());
    const settings = this.getSettings();
    return this.one<Goal>(`
      INSERT INTO goals (id, title, description, cwd, remote, createdAt, updatedAt, maxAutoSpawns, maxConcurrency)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`, goalId, input.title, input.description ?? '',
      cwd, remote ? JSON.stringify(remote) : null, timestamp, timestamp,
      input.maxAutoSpawns ?? settings.maxAutoSpawns, input.maxConcurrency ?? settings.maxConcurrency)!;
  }

  updateGoal(key: string, input: UpdateGoalInput): Goal | null {
    const patch: UpdateGoalInput = { ...input };
    if (input.remote !== undefined) {
      patch.remote = normalizeGoalRemote(input.remote);
    }
    const cwd = patch.cwd?.trim();
    if (patch.remote && !cwd && (patch.cwd !== undefined || this.getGoal(key)?.remote === null)) {
      patch.cwd = this.remoteScratch(key);
    } else {
      patch.cwd = cwd || undefined;
    }
    return this.update<Goal>('goals', key, patch, ['title', 'description', 'cwd', 'remote', 'maxAutoSpawns', 'maxConcurrency', ...goalFlags]);
  }

  private deleteWithRuns(table: 'goals' | 'tasks' | 'points', key: string): boolean {
    const column = { goals: 'goalId', tasks: 'taskId', points: 'id' }[table];
    return this.transaction(() => {
      const logs = this.db.prepare(`
        SELECT eventsPath FROM runs
        WHERE pointId IN (SELECT id FROM points WHERE ${column} = ?) AND eventsPath IS NOT nativeSessionPath
      `).all(key);
      if (!this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(key).changes) return false;
      for (const row of logs) this.pendingLogDeletes.add(String(row.eventsPath));
      return true;
    });
  }

  deleteGoal(key: string): boolean {
    return this.deleteWithRuns('goals', key);
  }

  listTasks(goalId: string): Task[] {
    return this.all('SELECT * FROM tasks WHERE goalId = ? ORDER BY position, rowid', goalId);
  }

  getTask(key: string): Task | null {
    return this.one('SELECT * FROM tasks WHERE id = ?', key);
  }

  createTask(input: CreateTaskInput): Task {
    const timestamp = now();
    return this.one<Task>(`
      INSERT INTO tasks (id, goalId, title, description, position, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, (SELECT coalesce(max(position) + 1, 0) FROM tasks WHERE goalId = ?), ?, ?)
      RETURNING *`, id('t'), input.goalId, input.title, input.description ?? '', input.goalId, timestamp, timestamp)!;
  }

  updateTask(key: string, input: Parameters<StoreLike['updateTask']>[1]): Task | null {
    return this.update<Task>('tasks', key, input, ['title', 'description', 'archived']);
  }

  moveTask(taskId: string, input: MoveTaskInput): MoveTaskResult | null {
    return this.transaction(() => {
      const task = this.getTask(taskId);
      if (!task) return null;
      const sourceGoalId = task.goalId;
      const targetGoalId = input.targetGoalId;
      if (!this.getGoal(targetGoalId)) {
        throw new TargetGoalNotFoundError(`Target goal not found: ${targetGoalId}`);
      }
      if (targetGoalId === sourceGoalId) {
        return {
          task, sourceGoalId, targetGoalId,
          movedPointIds: [], preservedEdgeCount: 0, removedEdgeCount: 0, staledPointIds: [],
        };
      }

      const movedPoints = this.all<Point>('SELECT * FROM points WHERE taskId = ? ORDER BY rowid', taskId);
      const movedIds = new Set(movedPoints.map(p => p.id));
      const staledPointIds = propagateStaleOutside(
        this, sourceGoalId, movedIds, `任务「${task.title}」已移出当前目标`,
      );

      this.db.exec('PRAGMA defer_foreign_keys = ON');
      const timestamp = now();
      const movedTask = this.one<Task>(`
        UPDATE tasks
        SET goalId = ?, position = (SELECT coalesce(max(position) + 1, 0) FROM tasks WHERE goalId = ?), updatedAt = ?
        WHERE id = ? RETURNING *`,
        targetGoalId, targetGoalId, timestamp, taskId,
      )!;

      let preservedEdgeCount = 0;
      let removedEdgeCount = 0;
      if (movedPoints.length > 0) {
        const removedEdges = this.db.prepare(`
          DELETE FROM edges
          WHERE goal_id = ?
            AND ((from_point_id IN (SELECT id FROM points WHERE taskId = ?)
                  AND to_point_id NOT IN (SELECT id FROM points WHERE taskId = ?))
              OR (from_point_id NOT IN (SELECT id FROM points WHERE taskId = ?)
                  AND to_point_id IN (SELECT id FROM points WHERE taskId = ?)))
        `).run(sourceGoalId, taskId, taskId, taskId, taskId);
        removedEdgeCount = Number(removedEdges.changes);

        this.db.prepare(`
          DELETE FROM cross_reads
          WHERE (callerPointId IN (SELECT id FROM points WHERE taskId = ?)
                 AND targetPointId NOT IN (SELECT id FROM points WHERE taskId = ?))
             OR (callerPointId NOT IN (SELECT id FROM points WHERE taskId = ?)
                 AND targetPointId IN (SELECT id FROM points WHERE taskId = ?))
        `).run(taskId, taskId, taskId, taskId);

        // Cross-goal moves detach inheritable native session pointers so the new Goal never
        // silently inherits the old Goal's brief/cwd, while Run history stays intact for read-session.
        this.db.prepare(`
          UPDATE points
          SET goalId = ?, nativeSessionId = NULL, nativeAnchorId = NULL, nativeSessionPath = NULL, sessionVersion = NULL,
              updatedAt = MAX(?, COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', updatedAt, '+0.001 seconds'), ''))
          WHERE taskId = ?
        `).run(targetGoalId, timestamp, taskId);

        const preserved = this.db.prepare(`
          UPDATE edges
          SET goal_id = ?
          WHERE goal_id = ?
            AND from_point_id IN (SELECT id FROM points WHERE taskId = ?)
            AND to_point_id IN (SELECT id FROM points WHERE taskId = ?)
        `).run(targetGoalId, sourceGoalId, taskId, taskId);
        preservedEdgeCount = Number(preserved.changes);

        this.db.prepare(`
          UPDATE runs
          SET goalId = ?
          WHERE pointId IN (SELECT id FROM points WHERE taskId = ?)
        `).run(targetGoalId, taskId);
      }

      return {
        task: movedTask,
        sourceGoalId,
        targetGoalId,
        movedPointIds: movedPoints.map(p => p.id),
        preservedEdgeCount,
        removedEdgeCount,
        staledPointIds,
      };
    });
  }

  deleteTask(key: string): boolean {
    return this.deleteWithRuns('tasks', key);
  }

  listPoints(goalId: string): Point[] {
    const points = this.all<Point>('SELECT * FROM points WHERE goalId = ? ORDER BY rowid', goalId);
    // Only the selected candidate needs a history lookup. Keep it off the wire
    // so serializing a graph never scans every Point's JSONL files.
    for (const point of points) {
      const { harness, nativeSessionId } = point;
      if (!nativeSessionId) continue;
      Object.defineProperty(point, 'sessionCompacted', {
        get: () => this.db.prepare('SELECT eventsPath FROM runs WHERE harness = ? AND nativeSessionId = ?')
          .all(harness, nativeSessionId).some(row => hasCompactionEvent(String(row.eventsPath))),
      });
    }
    return points;
  }

  countAutoSpawnedPoints(goalId: string): number {
    return this.one<{ count: number }>(
      'SELECT count(*) AS count FROM points WHERE goalId = ? AND spawnedByRunId IS NOT NULL', goalId,
    )!.count;
  }

  getPoint(key: string): Point | null {
    return this.one('SELECT * FROM points WHERE id = ?', key);
  }

  createPoint(input: CreatePointInput): { point: Point; edges: Edge[] } {
    return this.transaction(() => {
      if (this.getTask(input.taskId)?.goalId !== input.goalId) {
        throw new InvalidTargetTaskError(`Task not found in target goal: ${input.taskId}`);
      }
      const timestamp = now();
      const harness = input.harness ?? this.getSettings().defaultHarness;
      const model = typeof input.model === 'string' ? input.model.trim() || null : (input.model ?? null);
      const point = this.one<Point>(`
        INSERT INTO points (id, goalId, taskId, title, prompt, harness, model, effort, locked_by_human, createdAt, updatedAt,
          spawnedByRunId, decisions)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`, id('p'), input.goalId, input.taskId,
        input.title, input.prompt, harness, model, pointEffort(harness, input.effort),
        Number(input.lockedByHuman ?? false), timestamp, timestamp, input.spawnedByRunId ?? null,
        JSON.stringify(input.decisions ?? []))!;
      const edges: Edge[] = [];
      for (const fromPointId of input.dependsOn ?? []) {
        edges.push(this.createEdge({ goalId: point.goalId, fromPointId, toPointId: point.id }));
      }
      for (const toPointId of input.insertBefore ?? []) {
        edges.push(this.createEdge({ goalId: point.goalId, fromPointId: point.id, toPointId }));
      }
      return { point, edges };
    });
  }

  updatePoint(key: string, rawInput: UpdatePointInput): Point | null {
    const normalized = normalizeStalePatch(rawInput);
    const input: UpdatePointInput = typeof normalized.model === 'string'
      ? { ...normalized, model: normalized.model.trim() || null }
      : normalized;
    const fields: (keyof Point)[] = [
      'title', 'prompt', 'harness', 'model', 'effort', 'lockedByHuman', 'pinned', 'taskId',
      'status', 'conclusion', 'pendingQuestion', 'decisions', 'staleReason', 'staleCodes',
    ];
    return this.transaction(() => {
      if (input.harness !== undefined || input.model !== undefined || input.effort !== undefined) {
        this.db.prepare('UPDATE points SET effort = NULL, effortIgnored = 0 WHERE id = ? AND effortIgnored = 1').run(key);
      }
      const needsCurrent = input.harness !== undefined || input.effort !== undefined || input.taskId !== undefined;
      const current = needsCurrent ? this.getPoint(key) : null;
      if (current) pointEffort(input.harness ?? current.harness, input.effort);
      if (current && input.harness !== undefined && current.harness !== input.harness) {
        // A live worker can still bind its session after an early commit.
        if (current.activeRunId || current.status === 'running') {
          throw new PointRunConflictError('Cannot change harness while a run is active');
        }
        return this.update<Point>('points', key, {
          ...input, model: input.model ?? null, effort: input.effort ?? null,
          nativeSessionId: null, nativeAnchorId: null, nativeSessionPath: null, sessionVersion: null,
        }, [...fields, 'nativeSessionId', 'nativeAnchorId', 'nativeSessionPath', 'sessionVersion'], input.bumpVersion);
      }
      const next = current && input.taskId !== undefined && input.taskId !== current.taskId && current.nativeSessionId
        ? {
            ...input,
            staleCodes: [...new Set([...(input.staleCodes ?? current.staleCodes), 'task_description_changed' as const])],
          }
        : input;
      return this.update<Point>('points', key, next, fields, input.bumpVersion);
    });
  }

  movePoint(pointId: string, input: MovePointInput): MovePointResult | null {
    return this.transaction(() => {
      const point = this.getPoint(pointId);
      if (!point) return null;
      const sourceGoalId = point.goalId;
      const targetGoalId = input.targetGoalId ?? sourceGoalId;
      if (!this.getGoal(targetGoalId)) {
        throw new TargetGoalNotFoundError(`Target goal not found: ${targetGoalId}`);
      }
      let taskId = input.targetTaskId;
      if (taskId === undefined) {
        taskId = ensureActiveTask(this, targetGoalId).id;
      } else if (this.getTask(taskId)?.goalId !== targetGoalId) {
        throw new InvalidTargetTaskError(`Task not found in target goal: ${taskId}`);
      }

      if (targetGoalId === sourceGoalId) {
        return {
          point: this.updatePoint(pointId, { taskId })!, sourceGoalId, targetGoalId,
          removedEdgeCount: 0, staledPointIds: [],
        };
      }

      const staledPointIds = propagateStale(this, pointId, `上游节点「${point.title}」已移出当前目标`);
      const removed = this.db.prepare(`
        DELETE FROM edges WHERE goal_id = ? AND (from_point_id = ? OR to_point_id = ?)
      `).run(sourceGoalId, pointId, pointId);
      this.db.prepare('DELETE FROM cross_reads WHERE callerPointId = ? OR targetPointId = ?').run(pointId, pointId);

      // Cross-goal moves detach inheritable native session pointers so the new Goal never
      // silently inherits the old Goal's brief/cwd, while Run history stays intact for read-session.
      this.db.exec('PRAGMA defer_foreign_keys = ON');
      const moved = this.update<Point>('points', pointId, {
        goalId: targetGoalId, taskId,
        nativeSessionId: null, nativeAnchorId: null, nativeSessionPath: null, sessionVersion: null,
      }, ['goalId', 'taskId', 'nativeSessionId', 'nativeAnchorId', 'nativeSessionPath', 'sessionVersion'])!;
      this.db.prepare('UPDATE runs SET goalId = ? WHERE pointId = ?').run(targetGoalId, pointId);
      return { point: moved, sourceGoalId, targetGoalId, removedEdgeCount: Number(removed.changes), staledPointIds };
    });
  }

  updatePointRuntime(key: string, rawPatch: UpdatePointRuntimeInput): Point | null {
    const patch = normalizeStalePatch(rawPatch);
    return this.update<Point>('points', key, patch, [
      'activeRunId', 'lastRunId', 'nativeSessionId', 'nativeAnchorId', 'nativeSessionPath', 'sessionVersion',
      'status', 'conclusion', 'pendingQuestion', 'staleReason', 'staleCodes',
    ], patch.bumpVersion);
  }

  deletePoint(key: string): boolean {
    return this.deleteWithRuns('points', key);
  }

  listEdges(goalId: string): Edge[] {
    return this.all(`SELECT ${edgeFields} FROM edges WHERE goal_id = ? ORDER BY rowid`, goalId);
  }

  getEdge(key: string): Edge | null {
    return this.one(`SELECT ${edgeFields} FROM edges WHERE id = ?`, key);
  }

  createEdge(input: Parameters<StoreLike['createEdge']>[0]): Edge {
    const { goalId, fromPointId, toPointId, invalidate = true } = input;
    return this.transaction(() => {
      const edgesBefore = this.listEdges(goalId);
      if (wouldCreateCycle(edgesBefore, fromPointId, toPointId)) {
        throw new EdgeConflictError('Dependency would create a cycle');
      }
      const endpoints = this.db.prepare('SELECT id FROM points WHERE goalId = ? AND id IN (?, ?)')
        .all(goalId, fromPointId, toPointId);
      if (endpoints.length !== 2) throw new InvalidEdgeEndpointError('Both points must belong to this goal');
      const edge = this.one<Edge>(`
        INSERT INTO edges (id, goal_id, from_point_id, to_point_id, created_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(goal_id, from_point_id, to_point_id) DO NOTHING
        RETURNING ${edgeFields}`, id('e'), goalId, fromPointId, toPointId, now());
      if (!edge) throw new EdgeConflictError('Duplicate edge');
      if (invalidate) invalidateAddedPrerequisite(this, fromPointId, toPointId, edgesBefore);
      return edge;
    });
  }

  deleteEdge(key: string): boolean {
    return this.db.prepare('DELETE FROM edges WHERE id = ?').run(key).changes > 0;
  }

  listRunsForPoint(pointId: string): Run[] {
    return this.all('SELECT * FROM runs WHERE pointId = ? ORDER BY startedAt DESC, rowid DESC', pointId);
  }

  listRunsForGoal(goalId: string): Run[] {
    return this.all('SELECT * FROM runs WHERE goalId = ? ORDER BY startedAt DESC, rowid DESC', goalId);
  }

  listRunSummariesForGoal(goalId: string): RunSummary[] {
    return this.all(`SELECT ${runSummaryFields} FROM runs WHERE goalId = ? ORDER BY startedAt DESC, rowid DESC`, goalId);
  }

  listImportedNativeSessionRefs(): ImportedNativeSessionRef[] {
    return this.db.prepare(`
      SELECT g.id AS goalId, g.title AS goalTitle, ref.harness, ref.nativeSessionId, ref.nativeSessionPath
      FROM (
        SELECT goalId, harness, nativeSessionId, nativeSessionPath
        FROM points
        WHERE nativeSessionId IS NOT NULL OR nativeSessionPath IS NOT NULL
        UNION
        SELECT goalId, harness, nativeSessionId, nativeSessionPath
        FROM runs
        WHERE nativeSessionId IS NOT NULL OR nativeSessionPath IS NOT NULL
      ) ref
      JOIN goals g ON g.id = ref.goalId
      ORDER BY g.archived ASC, (g.pinned > 0) DESC, g.pinned ASC, g.updatedAt DESC, g.rowid DESC
    `).all() as unknown as ImportedNativeSessionRef[];
  }

  getRun(key: string): Run | null {
    return this.one('SELECT * FROM runs WHERE id = ?', key);
  }

  createRun(input: CreateRunInput): Run {
    // Prefer versions used to compile the prompt; otherwise snapshot atomically with the insert.
    return this.one<Run>(`
      INSERT INTO runs (id, pointId, goalId, harness, model, effort, mode, sessionStrategy, freshReason, eventsPath, compiledPrompt, answer,
                        nativeSessionId, nativeAnchorId, nativeSessionPath, startedAt, mcpSelection, pointVersion, upstreamVersions)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        coalesce(?, (SELECT version FROM points WHERE id = ?)),
        coalesce(?, (SELECT json_group_object(p.id, p.version)
          FROM edges e JOIN points p ON p.id = e.from_point_id
          WHERE e.goal_id = ? AND e.to_point_id = ?))
      ) RETURNING *`, id('r'), input.pointId, input.goalId,
      input.harness, input.model, input.effort ?? null, input.mode, input.sessionStrategy ?? null, input.freshReason ?? null, input.eventsPath, input.compiledPrompt,
      JSON.stringify(input.answer) ?? null,
      input.nativeSessionId ?? null, input.nativeAnchorId ?? null, input.nativeSessionPath ?? null, now(), JSON.stringify(input.mcpSelection) ?? null,
      input.pointVersion ?? null, input.pointId,
      JSON.stringify(input.upstreamVersions) ?? null, input.goalId, input.pointId)!;
  }

  updateRun(key: string, input: UpdateRunInput): Run | null {
    return this.update<Run>('runs', key, input, [
      'model', 'effort', 'status', 'pid', 'nativeSessionId', 'nativeAnchorId', 'nativeSessionPath', 'error', 'usage', 'endedAt',
    ]);
  }

  recordCrossRead(input: Parameters<StoreLike['recordCrossRead']>[0]): CrossReadRecord {
    return this.one<CrossReadRecord>(`
      INSERT INTO cross_reads (id, callerPointId, targetPointId, level, query, createdAt)
      VALUES (?, ?, ?, ?, ?, ?) RETURNING *`, id('cr'), input.callerPointId, input.targetPointId,
      input.level, input.query ?? null, now())!;
  }

  listCrossReadsForGoal(goalId: string): CrossReadRecord[] {
    return this.all(crossReadQuery + `
      JOIN points caller ON caller.id = cr.callerPointId WHERE caller.goalId = ?
      ORDER BY cr.rowid DESC`, goalId);
  }

  listCrossReadsForPoint(pointId: string): CrossReadRecord[] {
    return this.all(crossReadQuery + ' WHERE cr.callerPointId = ? ORDER BY cr.rowid DESC', pointId);
  }

  getGoalUsage(goalId: string, summaryOnly = false): GoalUsageLedger | GoalUsageSummary | null {
    return this.transaction(() => {
      const goal = this.getGoal(goalId);
      if (!goal) return null;
      const total = new UsageTotals();
      const tasks = new Map<string, UsageTotals>();
      const points = new Map<string, { point: UsageTotals; task: UsageTotals }>();
      if (!summaryOnly) {
        for (const { id } of this.all<Pick<Task, 'id'>>('SELECT id FROM tasks WHERE goalId = ?', goalId)) {
          tasks.set(id, new UsageTotals());
        }
        const members = this.all<Pick<Point, 'id' | 'taskId'>>('SELECT id, taskId FROM points WHERE goalId = ?', goalId);
        for (const { id, taskId } of members) {
          points.set(id, { point: new UsageTotals(), task: tasks.get(taskId)! });
        }
      }
      // Stream only accounting fields, not prompts, raw events or cumulative native transcripts.
      const rows = this.db.prepare('SELECT pointId, sessionStrategy, freshReason, usage FROM runs WHERE goalId = ?');
      for (const row of rows.iterate(goalId)) {
        const run = hydrate<Pick<Run, 'pointId' | 'sessionStrategy' | 'freshReason' | 'usage'>>(row);
        total.record(run);
        const group = points.get(run.pointId);
        if (group) {
          group.task.record(run);
          group.point.record(run);
        }
      }
      const summary = { goalId, title: goal.title, usage: total.summary };
      if (summaryOnly) return summary;
      return {
        ...summary,
        byTask: Object.fromEntries(Array.from(tasks, ([id, task]) => [id, task.summary])),
        byPoint: Object.fromEntries(Array.from(points, ([id, group]) => [id, group.point.summary])),
      };
    }, 'read');
  }

  getGoalGraphSnapshot(goalId: string, liveRunIds: string[]): GoalGraphSnapshot | null {
    return this.transaction(() => {
      const goal = this.getGoal(goalId);
      if (!goal) return null;
      const points = this.listPoints(goalId);
      const edges = this.listEdges(goalId);
      const byId = new Map(points.map(p => [p.id, p]));
      const tasks = this.listTasks(goalId);
      const descriptions = new Map(tasks.map(t => [t.id, t.description]));
      for (const p of points) {
        if (p.status === 'needs_human') p.questionId = questionId(p, goal, descriptions.get(p.taskId)!, edges, byId);
      }
      const runsByPoint: Record<string, RunSummary[]> = {};
      for (const point of points) runsByPoint[point.id] = [];
      const live = new Set(liveRunIds);
      const active: string[] = [];
      for (const run of this.listRunSummariesForGoal(goalId)) {
        runsByPoint[run.pointId].push(run);
        if (live.has(run.id)) active.push(run.id);
      }
      return {
        goal, tasks, points, edges,
        runsByPoint, crossReads: this.listCrossReadsForGoal(goalId), liveRunIds: active,
      };
    }, 'read');
  }

  getInboxSummary(liveRunIds: string[], nowMs = Date.now(), windowMs = RECENT_DONE_WINDOW_MS): GlobalInboxResponse {
    return this.transaction(() => {
      const goals = this.all<Goal>(
        'SELECT * FROM goals WHERE archived = 0 ORDER BY (pinned > 0) DESC, pinned ASC, updatedAt DESC, rowid DESC',
      );
      if (!goals.length) return { goals: [] };

      const tasksByGoal = new Map<string, Task[]>();
      const pointsByGoal = new Map<string, Point[]>();
      const edgesByGoal = new Map<string, Edge[]>();
      for (const goal of goals) {
        tasksByGoal.set(goal.id, []);
        pointsByGoal.set(goal.id, []);
        edgesByGoal.set(goal.id, []);
      }

      for (const task of this.all<Task>(
        'SELECT t.* FROM tasks t JOIN goals g ON g.id = t.goalId WHERE g.archived = 0 ORDER BY t.position, t.rowid',
      )) {
        tasksByGoal.get(task.goalId)?.push(task);
      }
      for (const point of this.all<Point>(
        'SELECT p.* FROM points p JOIN goals g ON g.id = p.goalId WHERE g.archived = 0 ORDER BY p.rowid',
      )) {
        pointsByGoal.get(point.goalId)?.push(point);
      }
      for (const edge of this.all<Edge>(`
        SELECT e.id, e.goal_id AS goalId, e.from_point_id AS fromPointId, e.to_point_id AS toPointId, e.created_at AS createdAt
        FROM edges e JOIN goals g ON g.id = e.goal_id WHERE g.archived = 0 ORDER BY e.rowid
      `)) {
        edgesByGoal.get(edge.goalId)?.push(edge);
      }

      const live = new Set(liveRunIds);
      const runLookupPointIds: string[] = [];
      for (const goal of goals) {
        const candidates = selectGlobalInboxCandidates({
          points: pointsByGoal.get(goal.id)!,
          tasks: tasksByGoal.get(goal.id)!,
          edges: edgesByGoal.get(goal.id)!,
          liveRunIds,
        });
        for (const point of candidates) {
          const status = inboxEffectiveStatus(point, live);
          if (status === 'failed' || status === 'done') {
            runLookupPointIds.push(point.id);
          }
        }
      }

      type ProjectedInboxRun = InboxRunSummary & {
        pointId: string;
        model: string;
        sessionStrategy: Run['sessionStrategy'];
      };
      const runsByPoint: Record<string, ProjectedInboxRun[]> = {};
      for (let i = 0; i < runLookupPointIds.length; i += 500) {
        const chunk = runLookupPointIds.slice(i, i + 500);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = this.all<ProjectedInboxRun>(
          `SELECT id, pointId, status, model, sessionStrategy, error, startedAt, endedAt
           FROM runs WHERE pointId IN (${placeholders}) ORDER BY startedAt DESC, rowid DESC`,
          ...chunk,
        );
        for (const run of rows) {
          const list = runsByPoint[run.pointId];
          if (!list) {
            runsByPoint[run.pointId] = [run];
          } else if (run.status === 'done' && !list.some(r => r.status === 'done')) {
            list.push(run);
          }
        }
      }

      const result: GoalInboxSummary[] = [];
      for (const goal of goals) {
        const tasks = tasksByGoal.get(goal.id)!;
        const points = pointsByGoal.get(goal.id)!;
        const edges = edgesByGoal.get(goal.id)!;
        const entries = selectGlobalInboxPoints({ points, tasks, edges, runsByPoint, liveRunIds }, nowMs, windowMs);
        const tasksById = new Map(tasks.map(t => [t.id, t]));
        const pointsById = new Map(points.map(p => [p.id, p]));
        let adj: Map<string, string[]> | null = null;

        const items: InboxItemSummary[] = [];
        for (const { point, doneAt, pinnedFollow } of entries) {
          const task = tasksById.get(point.taskId);
          if (!task) continue;

          let inputs: Point[] | undefined;
          let downstreamCount: number | undefined;
          if (point.status === 'needs_human' && !pinnedFollow) {
            point.questionId = questionId(point, goal, task.description, edges, pointsById);
            inputs = directInputPoints(point.id, edges, pointsById);
            adj ??= buildOutgoingAdjacency(edges);
            downstreamCount = downstreamPointIds(point.id, edges, adj).size;
          }

          const latest = point.status === 'failed' ? runsByPoint[point.id]?.[0] : undefined;
          const latestRun: InboxRunSummary | null = latest ? {
            id: latest.id,
            status: latest.status,
            error: latest.error,
            startedAt: latest.startedAt,
            endedAt: latest.endedAt,
          } : null;

          items.push({
            point,
            task,
            live: Boolean(point.activeRunId && live.has(point.activeRunId)),
            doneAt,
            pinnedFollow,
            latestRun,
            ...(inputs !== undefined && { inputs }),
            ...(downstreamCount !== undefined && { downstreamCount }),
          });
        }

        result.push({ goal, items });
      }

      return { goals: result };
    }, 'read');
  }
}
