// Trifold canonical shared contract — Occam's Razor V0.2:
// Four primitives (Goal, Task, Point, Edge), one edge relation, one unified Point brief + human lock.

export const HARNESSES = ['agy', 'claude', 'codex', 'cursor', 'dsh'] as const;
export type HarnessKind = (typeof HARNESSES)[number];

export const HARNESS_NAMES: Record<HarnessKind, string> = { agy: 'Antigravity', claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', dsh: 'DSH' };

export function isHarness(value: unknown): value is HarnessKind {
  return (HARNESSES as readonly unknown[]).includes(value);
}

export function supportsSeparateEffort(harness: HarnessKind): boolean {
  return harness !== 'cursor' && harness !== 'dsh';
}

/** Every level a model may offer, lowest first. `off`, `none` and `minimal` are real levels, not "no setting". */
export const EFFORT_LEVELS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent'] as const;
export type ReasoningEffort = (typeof EFFORT_LEVELS)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (EFFORT_LEVELS as readonly unknown[]).includes(value);
}

/** The levels that can be set for all harnesses at once. */
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly ReasoningEffort[];
export type BulkEffort = (typeof REASONING_EFFORTS)[number];

export function isBulkEffort(value: unknown): value is BulkEffort {
  return (REASONING_EFFORTS as readonly unknown[]).includes(value);
}

/** Valid model identifier: non-empty trimmed string without leading dash or control characters. */
export function isValidModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !/^-|[\0\r\n]/.test(trimmed);
}

/** Cursor picks the model itself. A real choice, unlike `default`, which stands for whatever the CLI is set to. */
export const CURSOR_AUTO = 'auto';

export const PERMISSION_MODES = ['workspace-write', 'full-access'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const MCP_HARNESSES = ['claude', 'codex', 'dsh'] as const;
export type McpHarness = (typeof MCP_HARNESSES)[number];

export function isMcpHarness(value: unknown): value is McpHarness {
  return (MCP_HARNESSES as readonly unknown[]).includes(value);
}

export type McpSelection = 'all' | 'none' | string[];
export interface McpService {
  id: string;
  name: string;
  type: 'server' | 'plugin' | 'connector';
  connected: boolean;
}
export interface McpCatalog {
  servers: McpService[];
  checkedAt: string | null;
  error?: string;
}

export function validMcpSelection(value: unknown): value is McpSelection {
  return value === 'all' || value === 'none' || (Array.isArray(value) &&
    value.every(id => typeof id === 'string' && /^[\w:%.-]+$/.test(id)));
}

export function validMcpSettings(value: unknown): value is NonNullable<TrifoldSettings['mcpSelection']> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(
    ([key, choice]) => isMcpHarness(key) && validMcpSelection(choice));
}

export interface TrifoldSettings {
  mcpSelection?: Partial<Record<McpHarness, McpSelection>>;
  defaultHarness: HarnessKind;
  /** The last level set for all harnesses at once. Older versions read it; what a run uses is in `defaultEfforts`. */
  defaultEffort: BulkEffort;
  defaultModels: Partial<Record<HarnessKind, string>>;
  /** Only the harnesses whose effort was set. The others follow their CLI. */
  defaultEfforts: Partial<Record<HarnessKind, ReasoningEffort>>;
  /** From older settings whose AGY model name holds its own effort: the effort of every other AGY model. */
  agyOtherEffort?: ReasoningEffort;
  permissionMode: PermissionMode;
  /** Copied into new Goals unless explicitly overridden. */
  maxAutoSpawns: number;
  /** Copied into new Goals unless explicitly overridden. */
  maxConcurrency: number;
}

export const POINT_STATUSES = [
  'pending',
  'running',
  'needs_human',
  'done',
  'stale',
  'failed',
] as const;

export type PointStatus = (typeof POINT_STATUSES)[number];

export const STALE_CODES = [
  'goal_description_changed',
  'goal_cwd_changed',
  'goal_remote_changed',
  'task_description_changed',
] as const;

export type StaleCode = (typeof STALE_CODES)[number];

export function isStaleCode(value: unknown): value is StaleCode {
  return (STALE_CODES as readonly unknown[]).includes(value);
}

export type RunStatus = 'running' | 'done' | 'failed' | 'stopped' | 'interrupted';

export interface GoalRemoteConfig {
  sshTarget: string;
  remoteCwd: string;
}

export interface SshHostEntry {
  alias: string;
  hostName?: string;
  user?: string;
}

export interface SshDirectoryListing {
  path: string;
  directories: string[];
  truncated: boolean;
}

export interface SshTestResult {
  ok: boolean;
  sshTarget: string;
  remoteCwd: string;
  resolvedRemoteCwd?: string;
  error?: string;
  latencyMs: number;
  reuse?: 'available' | 'configured' | 'disabled' | 'unknown';
}

export const AUTO_SPAWNS = { min: 0, default: 20, max: 200 } as const;

export function isAutoSpawnLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= AUTO_SPAWNS.min && value <= AUTO_SPAWNS.max;
}

export function parseAutoSpawnLimit(text: string | undefined): number | undefined {
  if (!text || !/^\d+$/.test(text)) return undefined;
  const limit = Number(text);
  return isAutoSpawnLimit(limit) ? limit : undefined;
}

/** How many Points of one Goal run at once while it auto-advances. */
export const CONCURRENCY = { min: 1, default: 3, max: 16 } as const;

export function isConcurrencyLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= CONCURRENCY.min && value <= CONCURRENCY.max;
}

export function parseConcurrencyLimit(text: string | undefined): number | undefined {
  if (!text || !/^\d+$/.test(text)) return undefined;
  const limit = Number(text);
  return isConcurrencyLimit(limit) ? limit : undefined;
}

export interface Goal {
  id: string;
  title: string;
  description: string;
  cwd: string;
  remote: GoalRemoteConfig | null;
  autoAdvance: boolean;
  maxAutoSpawns: number;
  maxConcurrency: number;
  pinned: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export function archivedTaskIds(tasks: readonly Task[]): Set<string> {
  return new Set(tasks.filter(task => task.archived).map(task => task.id));
}

export function isArchivedConclusion(point: Point, archived: ReadonlySet<string>): boolean {
  return point.status === 'done' && !point.activeRunId && archived.has(point.taskId);
}

export interface Task {
  archived: boolean;
  id: string;
  goalId: string;
  title: string;
  description: string;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface PointQuestion {
  question: string;
  options: string[];
  askedAt: string;
  /** A candidate result awaiting acceptance. The two options mean accept and continue, in that order. */
  unconfirmedReply?: string;
  /** Manual questions have no asking Run. */
  runId?: string | null;
  /** Both are set once a person decides on a Point that no worker ran. The question is kept so it can be asked again. */
  answeredAt?: string;
  answer?: string;
}

/** A question a person answered on a Point. Kept apart from the brief and the result, which the answer leaves as they were. */
export interface PointDecision {
  /** Empty when the Point was decided without a recorded question. */
  question: string;
  options: string[];
  answer: string;
  /** The Run that asked, or null when a person set the question. */
  runId: string | null;
  askedAt: string;
  answeredAt: string;
}

export interface PointConclusion {
  summary: string;
  artifacts: string[];
  highlights: string[];
  updatedAt: string;
  source: 'agent_commit' | 'stream_extract' | 'human_edit' | 'native_import';
}

export interface Point {
  id: string;
  goalId: string;
  taskId: string;
  title: string;
  prompt: string;
  lockedByHuman: boolean;
  /** Explicitly pinned by a person for ongoing follow-up in Overview past the recent window. */
  pinned?: boolean;
  harness: HarnessKind;
  model: string | null;
  effort: ReasoningEffort | null;
  status: PointStatus;
  conclusion: PointConclusion | null;
  pendingQuestion: PointQuestion | null;
  /** Oldest first. */
  decisions: PointDecision[];
  /** Derived for gates in graph snapshots, never stored. */
  questionId?: string;
  staleReason: string | null;
  staleCodes: StaleCode[];
  version: number;
  activeRunId: string | null;
  lastRunId: string | null;
  spawnedByRunId: string | null;
  nativeSessionId: string | null;
  /** Completed native turn/message, or null for a session-tail binding. */
  nativeAnchorId: string | null;
  nativeSessionPath: string | null;
  /** Point version reflected in the native session, or null if unknown. */
  sessionVersion: number | null;
  /** Derived on demand for inheritance candidates from the current native session's Run events. */
  readonly sessionCompacted?: boolean;
  createdAt: string;
  updatedAt: string;
}

// Single directed relation: fromPointId -> toPointId ("toPoint builds on fromPoint")
export interface Edge {
  id: string;
  goalId: string;
  fromPointId: string;
  toPointId: string;
  createdAt: string;
}

export interface RunUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  /** Input tokens sent in the latest single main-thread model request (current context size). */
  contextTokens?: number;
  /** Model context window limit, only when explicitly reported by the harness. */
  contextWindow?: number;
  /** Reported separately; may already be included in outputTokens. */
  reasoningTokens?: number;
  /** 1 for a fresh launch caused by compaction, 0 for a known other cause; absent if not recorded. */
  compactionFallbacks?: number;
  ttftMs?: number;
  durationMs?: number;
  costUsd?: number;
  /** The run was stopped or timed out, so its token counts are a lower bound. */
  partial?: true;
}

type UsageMetric = 'inputTokens' | 'cachedInputTokens' | 'uncachedInputTokens' | 'outputTokens'
  | 'reasoningTokens' | 'costUsd' | 'hitRate' | 'compactionFallbacks';

export const FRESH_REASONS = [
  'explicit_fresh',
  'no_upstream',
  'no_inheritable_session',
  'cross_harness',
  'compaction_fallback',
  'compaction_unverifiable',
  'session_conflict',
  'fork_unsupported',
  'anchor_fork_unsupported',
] as const;

export type FreshReason = (typeof FRESH_REASONS)[number];

/** Sums over observed Runs, null without evidence. hitRate is a token-weighted fraction. */
export type UsageSummary = Record<UsageMetric, number | null> & {
  runCount: number;
  observed: Record<UsageMetric, number>;
  /** compactionFallbacks is a subset of fresh, never an additional strategy. */
  strategies: Record<SessionStrategy | 'unknown', number>;
  /** Breakdown of fresh launches by recorded cause; legacy fresh runs count under unknown. */
  freshReasons: Record<FreshReason | 'unknown', number>;
};

export interface GoalUsageSummary {
  goalId: string;
  title: string;
  usage: UsageSummary;
}

export interface GoalUsageLedger extends GoalUsageSummary {
  byTask: Record<string, UsageSummary>;
  byPoint: Record<string, UsageSummary>;
}

export interface Run {
  id: string;
  pointId: string;
  /** Version at run start; 0 denotes a legacy run without a snapshot. */
  pointVersion: number;
  upstreamVersions: Record<string, number>;
  goalId: string;
  harness: HarnessKind;
  /** `default` and `native` are older records and imports whose model is not known. */
  model: string;
  /** Effort the run was started with. Null when the model has none or it was not recorded. */
  effort?: ReasoningEffort | null;
  mode: 'fresh' | 'resume';
  /** Strategy used at launch; unknown for legacy runs and native imports. */
  sessionStrategy?: SessionStrategy | null;
  /** Absent on legacy sessions, which keep all services. */
  mcpSelection?: McpSelection | null;
  /** Structured cause when sessionStrategy is fresh; null for non-fresh runs or legacy records. */
  freshReason?: FreshReason | null;
  status: RunStatus;
  pid: number | null;
  nativeSessionId: string | null;
  nativeAnchorId: string | null;
  nativeSessionPath: string | null;
  eventsPath: string;
  compiledPrompt: string;
  /** Only present when answering a gate launched this Run. */
  answer?: { text: string; runId?: string | null } | null;
  error: string | null;
  usage: RunUsage | null;
  startedAt: string;
  endedAt: string | null;
}

/** Projected Run included in graph snapshots; omits `compiledPrompt` to keep snapshots small. */
export type RunSummary = Omit<Run, 'compiledPrompt'> & { compiledPrompt?: string };

export interface InboxRunSummary {
  id: string;
  status: RunStatus;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface InboxItemSummary {
  point: Point;
  task: Task;
  live: boolean;
  doneAt: string | null;
  pinnedFollow?: boolean;
  latestRun: InboxRunSummary | null;
  inputs?: Point[];
  downstreamCount?: number;
}

export interface GoalInboxSummary {
  goal: Goal;
  items: InboxItemSummary[];
}

export interface GlobalInboxResponse {
  goals: GoalInboxSummary[];
}

export const SESSION_EVENT_KINDS = [
  'system',
  'user',
  'thinking',
  'message',
  'tool_call',
  'tool_result',
  'cross_read',
  'graph_op',
  'error',
  'usage',
] as const;

export type SessionEventKind = (typeof SESSION_EVENT_KINDS)[number];

/** Canonical graph_op title emitted by POST /api/points/:id/agent/commit. */
export const COMMIT_GRAPH_OP_TITLE = 'Agent 提交节点结论 (commit)';

/** Canonical Run.error recorded when an unattended run hits TRIFOLD_RUN_TIMEOUT_MS. */
export const RUN_TIMED_OUT = 'Run timed out';

export interface SessionEvent {
  index: number;
  nativeId?: string;
  timestamp: string;
  kind: SessionEventKind;
  title: string;
  text: string;
  /** A completed, lossy native context compaction, not a request or progress update. */
  contextCompacted?: true;
  /** Derived for previews before truncation, never written to the log. */
  promptEcho?: true;
  truncated?: boolean;
  originalLength?: number;
  toolName?: string;
  targetPointId?: string;
  status?: 'running' | 'ok' | 'error';
  raw?: unknown;
}

export interface CrossReadRecord {
  id: string;
  callerPointId: string;
  targetPointId: string;
  targetTitle?: string;
  level: 'card' | 'index' | 'slice';
  query?: string | null;
  createdAt: string;
}

export interface SessionCard {
  pointId: string;
  title: string;
  status: PointStatus;
  harness: HarnessKind;
  version: number;
  lockedByHuman: boolean;
  conclusion: PointConclusion | null;
  pendingQuestion: PointQuestion | null;
  staleReason: string | null;
  staleCodes: StaleCode[];
  nativeSessionId: string | null;
  crossReads: CrossReadRecord[];
}

export interface SessionView {
  level: 'card' | 'index' | 'slice';
  pointId: string;
  runId: string | null;
  harness: HarnessKind;
  nativeSessionId: string | null;
  nativeSessionPath: string | null;
  card: SessionCard;
  totalEvents: number;
  from: number;
  limit: number;
  maxChars?: number;
  truncated?: boolean;
  events: SessionEvent[];
}

export interface HarnessStatus {
  kind: HarnessKind;
  available: boolean;
  /** Ready for read-only planning (defaults to `available` when omitted). */
  plannerAvailable?: boolean;
  binaryPath: string | null;
  version: string | null;
  defaultModel: string;
  /** Effort a run with the default model really uses; `none` when the model has no effort setting. */
  defaultEffort: ReasoningEffort | 'none';
  /** Efforts the default model supports. Empty when it has no effort setting. */
  efforts: ReasoningEffort[];
  models: string[];
  /** Names to show instead of the IDs, when the CLI gives them. */
  modelLabels?: Record<string, string>;
  /** Efforts of each model. An empty list means it has no effort setting; a missing model means not known. */
  modelEfforts?: Record<string, ReasoningEffort[]>;
  /** Effort each model uses when none is set, where the CLI says so. */
  modelDefaultEfforts?: Record<string, ReasoningEffort>;
  /** Model and effort the CLI itself is set to now, whatever Trifold's settings say. Absent when not known. */
  currentModel?: string;
  currentEffort?: ReasoningEffort;
  detail?: string;
}

/** Older AGY model names end in the effort, for example `model-low`. */
export function agyModelEffort(model: string): ReasoningEffort | null {
  return (/-(none|low|medium|high|xhigh|max)$/i.exec(model)?.[1].toLowerCase() as ReasoningEffort) ?? null;
}

/** The wanted level, or the next lower one the model has, or its lowest. */
export function fitEffort(wanted: ReasoningEffort, levels: readonly ReasoningEffort[]): ReasoningEffort | null {
  const rank = (effort: ReasoningEffort) => EFFORT_LEVELS.indexOf(effort);
  const sorted = [...levels].sort((a, b) => rank(a) - rank(b));
  return sorted.findLast(effort => rank(effort) <= rank(wanted)) ?? sorted[0] ?? null;
}

export interface ModelChoice {
  /** Null when neither Trifold nor the CLI says which model it is. */
  model: string | null;
  /** Null when the model has no effort setting, or when it is not known. */
  effort: ReasoningEffort | null;
  /** Levels to offer. Empty when the model has no effort setting, null when not known. */
  efforts: ReasoningEffort[] | null;
}

/**
 * The model and effort a run uses, each taken from the first that names one: this run, the Point (only on its own
 * harness), the settings, the CLI. For display and launch only: storing the result would turn it into an override.
 */
export function resolveModelChoice(
  harness: HarnessKind,
  status: HarnessStatus | undefined,
  settings: Pick<TrifoldSettings, 'defaultModels' | 'defaultEfforts' | 'agyOtherEffort'> | undefined,
  point?: Pick<Point, 'harness' | 'model' | 'effort'> | null,
  run?: { model?: string | null; effort?: ReasoningEffort | null },
): ModelChoice {
  const split = (name: string | null | undefined): { model?: string; effort?: ReasoningEffort } => {
    if (!name) return {};
    const effort = harness === 'agy' ? agyModelEffort(name) : null;
    if (!effort || status?.modelEfforts?.[name]) return { model: name };
    const base = name.slice(0, name.lastIndexOf('-'));
    // Without the CLI's list to confirm the shorter name, keep the one that was chosen.
    return { model: status?.modelEfforts?.[base]?.includes(effort) ? base : name, effort };
  };
  const layers = [run, point?.harness === harness ? point : null,
    { model: settings?.defaultModels[harness], effort: settings?.defaultEfforts[harness] }]
    .map(layer => ({ ...split(layer?.model), set: layer?.effort }));
  const current = split(status?.currentModel);
  const source = layers.find(layer => layer.model);
  const chosen = source?.model;
  // An older `default` asks for the CLI's own model, past Trifold's settings.
  const model = (chosen === 'default' ? undefined : chosen) ?? current.model ?? null;
  const efforts = (model && status?.modelEfforts?.[model]) || null;
  // Cursor's effort is part of the model's name, and DSH takes one only with a model: without them there is nothing to set.
  if (efforts ? !efforts.length : harness === 'cursor' || (harness === 'dsh' && !model)) return { model, effort: null, efforts };
  // Cursor and Claude Code keep an effort per model; the other CLIs have one for all.
  const cliEffort = (harness !== 'cursor' && harness !== 'claude') || model === current.model ? status?.currentEffort ?? current.effort : undefined;
  // An effort in a model's name belongs to that model, not to another one chosen over it.
  const levelOf = (layer: typeof layers[number]) => layer.set ?? (layer === source ? layer.effort : undefined);
  const wanted = layers.map(levelOf).find(Boolean) ?? (harness === 'agy' ? settings?.agyOtherEffort : undefined) ?? cliEffort
    ?? (model ? status?.modelDefaultEfforts?.[model] : undefined) ?? 'high';
  // Only ask for `persistent` (and `max` on Codex/AGY) when the model is known to have it.
  const levels = efforts ?? EFFORT_LEVELS.filter(level =>
    level !== 'persistent' && !(level === 'max' && (harness === 'codex' || harness === 'agy')),
  );
  return { model, effort: fitEffort(wanted, levels), efforts };
}

/** What each harness would use now with one level set for all, to compare with. Those whose model has no effort setting are left out. */
export function effortForAll(
  level: BulkEffort, statuses: readonly HarnessStatus[], settings: Pick<TrifoldSettings, 'defaultModels'>,
): Partial<Record<HarnessKind, ReasoningEffort>> {
  return Object.fromEntries(HARNESSES.flatMap(harness => {
    const { effort } = resolveModelChoice(harness, statuses.find(s => s.kind === harness),
      { defaultModels: settings.defaultModels, defaultEfforts: { [harness]: level } });
    return effort ? [[harness, effort]] : [];
  }));
}

export interface OrganizeSessionItem {
  harness: HarnessKind;
  sessionId: string;
  path: string;
  title?: string;
  cwd?: string;
}

export interface NativeSessionSummary extends OrganizeSessionItem {
  title: string;
  turnCount?: number;
  updatedAt: string;
  sizeBytes?: number;
  startedAt?: string;
  importable?: boolean;
  firstPrompt?: string;
  lastSummary?: string;
  alreadyImported?: boolean;
  importedGoalIds?: string[];
  importedGoalTitles?: string[];
}

export const REMOTE_SESSION_MAX_BYTES = 32 * 1024 * 1024;

export interface RemoteSessionSummary {
  key: string;
  harness: HarnessKind;
  sessionId: string;
  title: string;
  updatedAt: string;
  sizeBytes: number;
  importable: boolean;
}

export interface RemoteSessionPage {
  session: RemoteSessionSummary;
  events: SessionEvent[];
  before: number;
  skippedLongLine: boolean;
}

export interface OrganizedTaskDraft {
  title: string;
  description?: string;
  sessionIds: string[];
  edges?: Array<{ from: string; to: string }>;
  followUps?: Array<{ title: string; prompt: string; dependsOn?: string[] }>;
}

export interface OrganizedGoalDraft {
  title: string;
  description?: string;
  cwd: string;
  targetGoalId?: string;
  tasks: OrganizedTaskDraft[];
}

export interface OrganizeSessionsPlan {
  mode: 'deterministic' | 'ai';
  goals: OrganizedGoalDraft[];
  warnings: string[];
}

export interface CommitOrganizedGoalsResult {
  goals: Array<{
    goal: Goal;
    created: boolean;
    createdTaskIds: string[];
    createdPointIds: string[];
    skippedSessionIds: string[];
    createdEdgeCount: number;
  }>;
  totalImportedPoints: number;
  totalFollowUpPoints: number;
}

export interface GoalGraphSnapshot {
  goal: Goal;
  tasks: Task[];
  points: Point[];
  edges: Edge[];
  runsByPoint: Record<string, RunSummary[]>;
  crossReads: CrossReadRecord[];
  liveRunIds: string[];
  /** Failed Points with an automatic resume scheduled. Server memory, like `liveRunIds`; only the graph endpoint adds it. */
  resumingPointIds?: string[];
}

export type GraphPatchOp =
  | { op: 'create_task'; tempId?: string; title: string; description?: string }
  | {
      op: 'create_point';
      tempId?: string;
      taskId: string;
      title: string;
      prompt: string;
      harness?: HarnessKind;
      model?: string;
      effort?: ReasoningEffort | null;
      /** Why the planner suggests this effort, for the preview only. Never stored. An effort without one was set by a person. */
      effortReason?: string;
      dependsOn?: string[];
    }
  | {
      op: 'update_point';
      pointId: string;
      title?: string;
      prompt?: string;
      harness?: HarnessKind;
      model?: string;
      effort?: ReasoningEffort | null;
    }
  | {
      op: 'add_edge';
      fromPointId: string;
      toPointId: string;
    }
  | { op: 'remove_edge'; fromPointId: string; toPointId: string }
  /** Removes the Point with its edges and Run history. Refused for a human-locked or running Point. */
  | { op: 'delete_point'; pointId: string }
  /** Moves the Point to another Task of the same Goal, keeping its edges. Refused for a running Point. */
  | { op: 'move_point'; pointId: string; taskId: string }
  /** A new description outdates the Task's finished Points, as a manual edit does. */
  | { op: 'update_task'; taskId: string; title?: string; description?: string }
  | { op: 'archive_task'; taskId: string }
  /** Removes the Task with its Points, their edges and Run history. Refused if one of them is human-locked or running. */
  | { op: 'delete_task'; taskId: string };

/** A plan not yet applied, sent back with a follow-up instruction so the planner revises it instead of starting over. */
export interface PreviousPlan {
  /** Every instruction behind the plan, oldest first. */
  instructions: string[];
  summary: string;
  ops: GraphPatchOp[];
}

export interface PlanResult {
  summary: string;
  ops: GraphPatchOp[];
  plannerHarness: HarnessKind;
  /** This planning call only; fields the harness did not report are absent. Not stored. */
  usage?: RunUsage;
  applied: boolean;
  /** Without `apply`, what applying the plan now would outdate. */
  staledPointIds: string[];
  /** Without `apply`: Points the plan deletes, Points left with one input fewer, and Run records deleted with them. */
  deletedPointIds?: string[];
  inputLostPointIds?: string[];
  deletedRunCount?: number;
  createdPointIds: string[];
  snapshot?: GoalGraphSnapshot;
  /** Send it when applying: the server refuses if the previewed change no longer has the same effect. */
  previewId?: string;
  /** Why the plan cannot be applied as it is. */
  problem?: string;
}

export type ContextDelivery = 'inherited_prefix' | 'inline_text' | 'card_and_read';

export type SessionStrategy =
  | 'fresh'
  | 'fork_upstream'
  | 'append_upstream'
  | 'resume_self';

export interface UpstreamContextItem {
  pointId: string;
  title: string;
  taskId: string;
  sameTask: boolean;
  harness: HarnessKind;
  status: PointStatus;
  version: number;
  hasNativeSession: boolean;
  delivery: ContextDelivery;
  reason: string;
  hasSyncDelta?: boolean;
  syncDeltaReason?: string;
  summaryPreview: string;
}

export interface PointContextPlan {
  pointId: string;
  harness: HarnessKind;
  requestedMode: 'auto' | 'fresh' | 'resume';
  sessionStrategy: SessionStrategy;
  mcpSelection?: McpSelection;
  mcpSelectionChanged?: boolean;
  freshReason: FreshReason | null;
  fallbackReason: string | null;
  inheritFromPointId: string | null;
  inheritFromTitle: string | null;
  inheritNativeSessionId: string | null;
  inheritNativeAnchorId?: string | null;
  kvCacheAttempted?: boolean;
  hasSelfSyncDelta?: boolean;
  strategySummary: string;
  upstreams: UpstreamContextItem[];
  compiledPrompt: string;
  lastRunPrompt: string | null;
}

export interface TrifoldSseEvent {
  type:
    | 'goals.changed'
    | 'graph.changed'
    | 'run.started'
    | 'run.event'
    | 'run.delta'
    | 'run.completed'
    | 'session.cross_read'
    | 'heartbeat';
  goalId?: string;
  pointId?: string;
  runId?: string;
  timestamp: string;
  payload?: unknown;
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_FORMATS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as const;
export const ATTACHMENT_NAME = /^[a-f0-9]{64}\.(?:png|jpg|gif|webp)$/;
export const ATTACHMENT_URL = /\/api\/attachments\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)(?![\w.-])/g;
