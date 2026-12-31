// Internal module boundaries — Trifold V0.2 (single edge, unified brief + human lock).
import type {
  CommitOrganizedGoalsResult,
  CrossReadRecord,
  Edge,
  GlobalInboxResponse,
  Goal,
  GoalGraphSnapshot,
  GoalRemoteConfig,
  GraphPatchOp,
  PreviousPlan,
  HarnessKind,
  HarnessStatus,
  McpHarness,
  McpCatalog,
  NativeSessionSummary,
  OrganizeSessionItem,
  OrganizeSessionsPlan,
  PermissionMode,
  Point,
  PointConclusion,
  PointDecision,
  PointQuestion,
  PointStatus,
  BulkEffort,
  ReasoningEffort,
  Run,
  RunStatus,
  RunSummary,
  RunUsage,
  SessionEvent,
  SessionEventKind,
  SessionView,
  StaleCode,
  Task,
  TrifoldSettings,
  TrifoldSseEvent,
} from './types.ts';

export interface CreateGoalInput {
  title: string;
  description?: string;
  cwd?: string;
  remote?: GoalRemoteConfig | null;
  maxAutoSpawns?: number;
  maxConcurrency?: number;
}

export interface UpdateGoalInput {
  title?: string;
  description?: string;
  cwd?: string;
  remote?: GoalRemoteConfig | null;
  autoAdvance?: boolean;
  maxAutoSpawns?: number;
  maxConcurrency?: number;
  pinned?: boolean;
  archived?: boolean;
}

export interface RunReadyResult {
  startedRuns: Run[];
  skippedPointIds: string[];
  /** The limit this request ran under; null when it had none. */
  maxConcurrency: number | null;
  /** Points of the Goal with a live worker before this request started any. */
  runningCount: number;
  /** Ready Points left over that auto-advance starts by itself as slots free up. */
  queuedCount: number;
}

export interface CreateTaskInput {
  goalId: string;
  title: string;
  description?: string;
}

export interface CreatePointInput {
  goalId: string;
  taskId: string;
  title: string;
  prompt: string;
  lockedByHuman?: boolean;
  harness?: HarnessKind;
  model?: string | null;
  effort?: ReasoningEffort | null;
  dependsOn?: string[];
  insertBefore?: string[];
  spawnedByRunId?: string | null;
  decisions?: PointDecision[];
}

export interface UpdatePointInput {
  title?: string;
  prompt?: string;
  lockedByHuman?: boolean;
  pinned?: boolean;
  harness?: HarnessKind;
  model?: string | null;
  effort?: ReasoningEffort | null;
  status?: PointStatus;
  conclusion?: PointConclusion | null;
  pendingQuestion?: PointQuestion | null;
  decisions?: PointDecision[];
  staleReason?: string | null;
  staleCodes?: StaleCode[];
  taskId?: string;
  bumpVersion?: boolean;
}

export interface MovePointInput {
  targetGoalId?: string;
  targetTaskId?: string;
}

export interface MovePointResult {
  point: Point;
  sourceGoalId: string;
  targetGoalId: string;
  removedEdgeCount: number;
  staledPointIds: string[];
}

export interface MoveTaskInput {
  targetGoalId: string;
}

export interface MoveTaskResult {
  task: Task;
  sourceGoalId: string;
  targetGoalId: string;
  movedPointIds: string[];
  preservedEdgeCount: number;
  removedEdgeCount: number;
  staledPointIds: string[];
}

export type UpdatePointRuntimeInput = Pick<UpdatePointInput,
  'status' | 'conclusion' | 'pendingQuestion' | 'staleReason' | 'staleCodes' | 'bumpVersion'
> & Partial<Pick<Point, 'activeRunId' | 'lastRunId' | 'nativeSessionId' | 'nativeAnchorId' | 'nativeSessionPath' | 'sessionVersion'>>;

export interface CreateRunInput {
  pointId: string;
  pointVersion?: number;
  upstreamVersions?: Run['upstreamVersions'];
  goalId: string;
  harness: HarnessKind;
  model: string;
  effort?: ReasoningEffort | null;
  mode: 'fresh' | 'resume';
  sessionStrategy?: Run['sessionStrategy'];
  mcpSelection?: Run['mcpSelection'];
  freshReason?: Run['freshReason'];
  eventsPath: string;
  compiledPrompt: string;
  answer?: Run['answer'];
  nativeSessionId?: string | null;
  nativeAnchorId?: string | null;
  nativeSessionPath?: string | null;
}

export interface UpdateRunInput {
  /** What the CLI reports it used, when that was not known at launch. */
  model?: string;
  effort?: ReasoningEffort | null;
  status?: RunStatus;
  pid?: number | null;
  nativeSessionId?: string | null;
  nativeAnchorId?: string | null;
  nativeSessionPath?: string | null;
  error?: string | null;
  usage?: RunUsage | null;
  endedAt?: string | null;
}

export interface EventBusLike {
  publish(event: Omit<TrifoldSseEvent, 'timestamp'> & { timestamp?: string }): void;
  appendSessionEvent(eventsPath: string, event: Omit<SessionEvent, 'index'>): SessionEvent;
  readSessionEvents(eventsPath: string): SessionEvent[];
  buildSessionView(args: {
    point: Point;
    run: Run | null;
    crossReads: CrossReadRecord[];
    level: 'card' | 'index' | 'slice';
    from?: number;
    limit?: number;
    maxChars?: number;
    eventIndex?: number;
    query?: string;
    kinds?: SessionEventKind[];
  }): SessionView;
}

export interface UpdateSettingsInput {
  mcpSelection?: TrifoldSettings['mcpSelection'];
  defaultHarness?: HarnessKind;
  /** Sets the harnesses that older versions gave this level. The API sets every harness. */
  defaultEffort?: BulkEffort;
  defaultModels?: Partial<Record<HarnessKind, string | null>>;
  /** Null goes back to what the CLI uses. */
  defaultEfforts?: Partial<Record<HarnessKind, ReasoningEffort | null>>;
  permissionMode?: PermissionMode;
}

export type UpdateTaskInput = Partial<Pick<Task, 'title' | 'description' | 'archived'>>;

export interface StoreLike {
  readonly dataDir: string;
  readonly runsDir: string;
  close(): void;
  reconcileOrphanedRuns(): string[];
  getSettings(): TrifoldSettings;
  getMcpCatalog(harness: McpHarness): McpCatalog;
  updateSettings(input: UpdateSettingsInput): TrifoldSettings;

  listGoals(): Goal[];
  getGoal(id: string): Goal | null;
  createGoal(input: CreateGoalInput): Goal;
  updateGoal(id: string, input: UpdateGoalInput): Goal | null;
  deleteGoal(id: string): boolean;

  listTasks(goalId: string): Task[];
  getTask(id: string): Task | null;
  createTask(input: CreateTaskInput): Task;
  updateTask(id: string, input: UpdateTaskInput): Task | null;
  moveTask(taskId: string, input: MoveTaskInput): MoveTaskResult | null;
  deleteTask(id: string): boolean;

  listPoints(goalId: string): Point[];
  countAutoSpawnedPoints(goalId: string): number;
  getPoint(id: string): Point | null;
  createPoint(input: CreatePointInput): { point: Point; edges: Edge[] };
  updatePoint(id: string, input: UpdatePointInput): Point | null;
  movePoint(pointId: string, input: MovePointInput): MovePointResult | null;
  updatePointRuntime?(id: string, input: UpdatePointRuntimeInput): Point | null;
  deletePoint(id: string): boolean;

  listEdges(goalId: string): Edge[];
  getEdge(id: string): Edge | null;
  createEdge(input: {
    goalId: string;
    fromPointId: string;
    toPointId: string;
    invalidate?: boolean;
  }): Edge;
  deleteEdge(id: string): boolean;

  listRunsForPoint(pointId: string): Run[];
  listRunsForGoal(goalId: string): Run[];
  listRunSummariesForGoal(goalId: string): RunSummary[];
  getRun(id: string): Run | null;
  createRun(input: CreateRunInput): Run;
  updateRun(id: string, input: UpdateRunInput): Run | null;

  recordCrossRead(input: {
    callerPointId: string;
    targetPointId: string;
    level: 'card' | 'index' | 'slice';
    query?: string | null;
  }): CrossReadRecord;
  listCrossReadsForGoal(goalId: string): CrossReadRecord[];
  listCrossReadsForPoint(pointId: string): CrossReadRecord[];

  getGoalGraphSnapshot(goalId: string, liveRunIds: string[]): GoalGraphSnapshot | null;
  getInboxSummary(liveRunIds: string[], nowMs?: number, windowMs?: number): GlobalInboxResponse;
}

export type InheritStrategy = 'auto' | 'append' | 'fork';
export type ImportGranularity = 'turns' | 'single';
export type HarnessDetectionOptions = { forceRefresh?: boolean };

export interface NativeImportResult {
  /** Tail of the imported chain, including single-session snapshots. */
  point: Point;
  run: Run;
  points: Point[];
  runs: Run[];
  edges: Edge[];
}

export interface HarnessRunnerLike {
  detectHarnesses(settings?: TrifoldSettings, opts?: HarnessDetectionOptions): Promise<HarnessStatus[]>;
  getLiveRunIds(): string[];
  getResumingPointIds(goalId: string): string[];
  startPointRun(args: {
    pointId: string;
    mode?: 'auto' | 'fresh' | 'resume';
    harness?: HarnessKind;
    model?: string;
    effort?: ReasoningEffort;
    inheritFromPointId?: string | null;
    inheritStrategy?: InheritStrategy;
    extraInstruction?: string;
  }): Promise<{ run: Run; point: Point }>;
  stopPointRun(pointId: string): Promise<Point | null>;
  runReadyPoints(args: {
    goalId: string;
    includeStale?: boolean;
    /** Omitted: the Goal's own limit while it auto-advances, and no limit otherwise. */
    maxConcurrency?: number;
  }): Promise<RunReadyResult>;
  maybeAutoAdvance(goalId: string): Promise<{ startedRuns: Run[]; pausedReason?: string }>;
  withoutAutoAdvance?<T>(goalId: string, work: () => Promise<T>): Promise<T>;
  planGraph(args: {
    goalId: string;
    instruction: string;
    harness?: HarnessKind;
    previous?: PreviousPlan;
    /** Aborting it kills the planner process. */
    signal?: AbortSignal;
  }): Promise<{ summary: string; ops: GraphPatchOp[]; plannerHarness: HarnessKind; usage?: RunUsage }>;
  listNativeSessions(args?: {
    harness?: 'all' | HarnessKind;
    limit?: number;
  }): Promise<NativeSessionSummary[]>;
  organizeNativeSessions(args: {
    sessions: OrganizeSessionItem[];
    mode?: OrganizeSessionsPlan['mode'];
    harness?: HarnessKind;
  }): Promise<OrganizeSessionsPlan>;
  commitOrganizedGoals(args: {
    sessions: OrganizeSessionItem[];
    plan: OrganizeSessionsPlan;
    granularity?: ImportGranularity;
  }): Promise<CommitOrganizedGoalsResult>;
  importRemoteSession(args: {
    goalId: string;
    remote: GoalRemoteConfig;
    key: string;
    taskId?: string;
    newTaskTitle?: string;
    granularity?: ImportGranularity;
  }): Promise<NativeImportResult>;
  importNativeSession(args: {
    goalId: string;
    taskId?: string;
    newTaskTitle?: string;
    harness: HarnessKind;
    sessionId: string;
    path: string;
    title?: string;
    granularity?: ImportGranularity;
  }): Promise<NativeImportResult>;
}
