import { nextImageNumber } from './attachments.ts';
import { tr } from './i18n.ts';
import { useEffect, useRef, useState } from 'react';
import type { ImportGranularity, MovePointInput, MovePointResult, MoveTaskInput, MoveTaskResult, NativeImportResult, RunReadyResult, UpdateGoalInput, UpdateSettingsInput, UpdateTaskInput } from '../../../shared/interfaces.ts';
import type {
  CommitOrganizedGoalsResult,
  Edge,
  GlobalInboxResponse,
  Goal,
  GoalGraphSnapshot,
  GoalUsageLedger,
  GoalRemoteConfig,
  GraphPatchOp,
  HarnessKind,
  HarnessStatus,
  McpCatalog,
  McpHarness,
  NativeSessionSummary,
  OrganizedGoalDraft,
  OrganizeSessionItem,
  OrganizeSessionsPlan,
  PermissionMode,
  PlanResult,
  PreviousPlan,
  Point,
  PointConclusion,
  PointContextPlan,
  PointStatus,
  ReasoningEffort,
  RemoteSessionPage,
  RemoteSessionSummary,
  Run,
  SessionEventKind,
  SessionView,
  SshDirectoryListing,
  SshHostEntry,
  SshTestResult,
  Task,
  TrifoldSettings,
  TrifoldSseEvent,
} from '../../../shared/types.ts';

export interface HealthResponse {
  ok: boolean;
  harnesses: HarnessStatus[];
  settings?: TrifoldSettings;
  dataDir: string;
  activeRunCount?: number;
  activeRunGoalIds?: string[];
  activePlannerCount?: number;
  launchingCount?: number;
  reloadable?: boolean;
  reloading?: boolean;
  generation?: number;
  lastReloadError?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly detail?: unknown;

  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    ...init,
    headers,
  });

  const contentType = res.headers.get('content-type') ?? '';
  let payload: unknown = null;
  if (contentType.includes('application/json')) {
    payload = await res.json().catch(() => null);
  } else {
    const text = await res.text().catch(() => '');
    payload = text || null;
  }

  if (!res.ok) {
    const errObj =
      payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>)
        : null;
    const message =
      (typeof errObj?.error === 'string' && errObj.error) ||
      (typeof errObj?.message === 'string' && errObj.message) ||
      (typeof payload === 'string' && payload.trim()) ||
      tr('请求失败 ({0})', res.status);
    throw new ApiError(message, res.status, payload);
  }

  return payload as T;
}

export function fetchHealth(opts?: { refresh?: boolean }): Promise<HealthResponse> {
  return requestJson<HealthResponse>(opts?.refresh ? '/api/health?refresh=true' : '/api/health');
}

/** The last known inventory. A refresh makes the CLI connect to its services, so it can take a while. */
export function fetchMcpCatalog(harness: McpHarness, refresh: boolean): Promise<McpCatalog> {
  return requestJson<McpCatalog>('/api/mcp-servers?harness=' + harness + (refresh ? '&refresh=true' : ''));
}

export type SettingsPatch = UpdateSettingsInput & { maxAutoSpawns?: number; maxConcurrency?: number };

export function updateSettings(body: SettingsPatch): Promise<{ settings: TrifoldSettings; harnesses: HarnessStatus[] }> {
  return requestJson<{ settings: TrifoldSettings; harnesses: HarnessStatus[] }>(
    '/api/settings',
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    },
  );
}

export function pickDirectory(
  initialPath?: string,
): Promise<{ path: string | null; cancelled: boolean }> {
  return requestJson<{ path: string | null; cancelled: boolean }>(
    '/api/system/pick-directory',
    {
      method: 'POST',
      body: JSON.stringify(initialPath ? { initialPath } : {}),
    },
  );
}

export function revealPointFile(
  pointId: string,
  filePath: string,
): Promise<{ ok: true; path: string }> {
  return requestJson<{ ok: true; path: string }>(
    `/api/points/${encodeURIComponent(pointId)}/reveal-file`,
    {
      method: 'POST',
      body: JSON.stringify({ path: filePath }),
    },
  );
}

export function fetchSshHosts(): Promise<{ hosts: SshHostEntry[] }> {
  return requestJson<{ hosts: SshHostEntry[] }>('/api/system/ssh-hosts');
}

export function fetchSshDirectories(body: GoalRemoteConfig): Promise<SshDirectoryListing> {
  return requestJson<SshDirectoryListing>('/api/system/ssh-directories', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function testSshConnection(body: GoalRemoteConfig): Promise<SshTestResult> {
  return requestJson<SshTestResult>('/api/system/test-ssh', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function fetchGoals(): Promise<{ goals: Goal[] }> {
  return requestJson<{ goals: Goal[] }>('/api/goals');
}

export function createGoal(body: {
  title: string;
  description?: string;
  cwd?: string;
  remote?: GoalRemoteConfig | null;
}): Promise<{ goal: Goal }> {
  return requestJson<{ goal: Goal }>('/api/goals', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function updateGoal(
  goalId: string,
  body: UpdateGoalInput,
): Promise<{ goal: Goal; staledPointIds?: string[] }> {
  return requestJson<{ goal: Goal; staledPointIds?: string[] }>(
    `/api/goals/${encodeURIComponent(goalId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    },
  );
}

export function deleteGoal(goalId: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(`/api/goals/${encodeURIComponent(goalId)}`, {
    method: 'DELETE',
  });
}

export function fetchGoalGraph(goalId: string, signal?: AbortSignal): Promise<GoalGraphSnapshot> {
  return requestJson<GoalGraphSnapshot>(
    `/api/goals/${encodeURIComponent(goalId)}/graph`, { signal },
  );
}

export function fetchInbox(signal?: AbortSignal, recentHours?: number): Promise<GlobalInboxResponse> {
  const query = recentHours !== undefined ? `?recentHours=${encodeURIComponent(String(recentHours))}` : '';
  return requestJson<GlobalInboxResponse>(`/api/inbox${query}`, { signal });
}

export function fetchRun(runId: string, signal?: AbortSignal): Promise<{ run: Run }> {
  return requestJson<{ run: Run }>(`/api/runs/${encodeURIComponent(runId)}`, { signal });
}

export function fetchGoalUsage(goalId: string, signal: AbortSignal): Promise<GoalUsageLedger> {
  return requestJson(`/api/goals/${encodeURIComponent(goalId)}/usage`, { signal });
}

export function createTask(
  goalId: string,
  body: { title: string; description?: string },
): Promise<{ task: Task }> {
  return requestJson<{ task: Task }>(
    `/api/goals/${encodeURIComponent(goalId)}/tasks`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
}

export function updateTask(
  taskId: string,
  body: UpdateTaskInput,
): Promise<{ task: Task; staledPointIds: string[] }> {
  return requestJson<{ task: Task; staledPointIds: string[] }>(
    `/api/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    },
  );
}

export function deleteTask(taskId: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'DELETE',
  });
}

export function moveTask(taskId: string, body: MoveTaskInput): Promise<MoveTaskResult> {
  return requestJson<MoveTaskResult>(`/api/tasks/${encodeURIComponent(taskId)}/move`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function createPoint(
  goalId: string,
  body: {
    images?: File[];
    taskId: string;
    title: string;
    prompt: string;
    lockedByHuman?: boolean;
    harness?: HarnessKind;
    model?: string | null;
    effort?: ReasoningEffort | null;
    dependsOn?: string[];
    insertBefore?: string[];
  },
): Promise<{ point: Point; edges: Edge[] }> {
  return submitWithImages<{ point: Point; edges: Edge[] }>(
    `/api/goals/${encodeURIComponent(goalId)}/points`,
    'POST', body,
  );
}

export function updatePoint(
  pointId: string,
  body: {
    images?: File[];
    title?: string;
    prompt?: string;
    lockedByHuman?: boolean;
    pinned?: boolean;
    harness?: HarnessKind;
    model?: string | null;
    effort?: ReasoningEffort | null;
    status?: PointStatus;
    conclusion?: PointConclusion | null;
    taskId?: string;
    /** The `updatedAt` of the Point the edit was made on. The server refuses the save if the Point changed since. */
    baseUpdatedAt?: string;
  },
): Promise<{ point: Point; staledPointIds: string[] }> {
  return submitWithImages<{ point: Point; staledPointIds: string[] }>(
    `/api/points/${encodeURIComponent(pointId)}`,
    'PATCH', body,
  );
}

export function movePoint(pointId: string, body: MovePointInput): Promise<MovePointResult> {
  return requestJson<MovePointResult>(`/api/points/${encodeURIComponent(pointId)}/move`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function deletePoint(pointId: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(
    `/api/points/${encodeURIComponent(pointId)}`,
    {
      method: 'DELETE',
    },
  );
}

export function answerPoint(
  pointId: string,
  body: {
    images?: File[];
    /** An answer is appended to the Point's text, so its images are numbered after the ones already there. */
    firstImage?: number;
    answer: string;
    questionId: string;
    rerunPoint?: boolean;
  },
): Promise<{ point: Point; staledPointIds: string[]; run?: Run; replyOutdated?: boolean }> {
  return submitWithImages<{ point: Point; staledPointIds: string[]; run?: Run; replyOutdated?: boolean }>(
    `/api/points/${encodeURIComponent(pointId)}/answer`,
    'POST', body,
  );
}

export function forkPoint(
  pointId: string,
  body?: {
    title?: string;
    prompt?: string;
    harness?: HarnessKind;
    model?: string | null;
    effort?: ReasoningEffort | null;
  },
): Promise<{ point: Point; edges: Edge[] }> {
  return requestJson<{ point: Point; edges: Edge[] }>(
    `/api/points/${encodeURIComponent(pointId)}/fork`,
    {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    },
  );
}

export function createEdge(
  goalId: string,
  body: {
    fromPointId: string;
    toPointId: string;
  },
): Promise<{ edge: Edge }> {
  return requestJson<{ edge: Edge }>(
    `/api/goals/${encodeURIComponent(goalId)}/edges`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
}

export function deleteEdge(edgeId: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(`/api/edges/${encodeURIComponent(edgeId)}`, {
    method: 'DELETE',
  });
}

export function runPoint(
  pointId: string,
  body?: {
    mode?: 'auto' | 'fresh' | 'resume';
    harness?: HarnessKind;
    model?: string;
    effort?: ReasoningEffort;
    inheritFromPointId?: string | null;
    extraInstruction?: string;
  },
): Promise<{ run: Run; point: Point }> {
  return requestJson<{ run: Run; point: Point }>(
    `/api/points/${encodeURIComponent(pointId)}/run`,
    {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    },
  );
}

export function fetchPointContext(
  pointId: string,
  params?: {
    mode?: 'auto' | 'fresh' | 'resume';
    harness?: HarnessKind;
    inheritFromPointId?: string | null;
    signal?: AbortSignal;
  },
): Promise<PointContextPlan> {
  const sp = new URLSearchParams();
  if (params?.mode) sp.set('mode', params.mode);
  if (params?.harness) sp.set('harness', params.harness);
  if (params?.inheritFromPointId) sp.set('inheritFromPointId', params.inheritFromPointId);
  const qs = sp.toString();
  return requestJson<PointContextPlan>(
    `/api/points/${encodeURIComponent(pointId)}/context${qs ? `?${qs}` : ''}`,
    params?.signal ? { signal: params.signal } : undefined,
  );
}

export function stopPoint(
  pointId: string,
): Promise<{ ok: true; point: Point }> {
  return requestJson<{ ok: true; point: Point }>(
    `/api/points/${encodeURIComponent(pointId)}/stop`,
    {
      method: 'POST',
    },
  );
}

export function runReadyPoints(
  goalId: string,
  body?: { includeStale?: boolean },
): Promise<RunReadyResult> {
  return requestJson<RunReadyResult>(
    `/api/goals/${encodeURIComponent(goalId)}/run-ready`,
    {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    },
  );
}

export function fetchPointSession(
  pointId: string,
  params?: {
    level?: 'card' | 'index' | 'slice';
    from?: number;
    limit?: number;
    maxChars?: number;
    previewChars?: number;
    eventIndex?: number;
    includeRaw?: boolean;
    query?: string;
    kinds?: SessionEventKind[];
    runId?: string;
    signal?: AbortSignal;
  },
): Promise<SessionView> {
  const sp = new URLSearchParams();
  if (params?.level) sp.set('level', params.level);
  if (params?.from !== undefined) sp.set('from', String(params.from));
  if (params?.limit !== undefined) sp.set('limit', String(params.limit));
  if (params?.maxChars !== undefined) sp.set('maxChars', String(params.maxChars));
  if (params?.previewChars !== undefined) sp.set('previewChars', String(params.previewChars));
  if (params?.eventIndex !== undefined) sp.set('eventIndex', String(params.eventIndex));
  if (params?.includeRaw) sp.set('includeRaw', 'true');
  if (params?.query) sp.set('query', params.query);
  if (params?.kinds?.length) sp.set('kinds', params.kinds.join(','));
  if (params?.runId) sp.set('runId', params.runId);
  const qs = sp.toString();
  return requestJson<SessionView>(
    `/api/points/${encodeURIComponent(pointId)}/session${qs ? `?${qs}` : ''}`,
    params?.signal ? { signal: params.signal } : undefined,
  );
}

export function applyGoalPatch(
  goalId: string,
  body: { ops: GraphPatchOp[]; reason?: string; previewId?: string },
): Promise<{
  createdTaskIds: string[];
  createdPointIds: string[];
  staledPointIds: string[];
  snapshot?: GoalGraphSnapshot;
}> {
  return requestJson(`/api/goals/${encodeURIComponent(goalId)}/apply-patch`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function previewGoalPatch(
  goalId: string, ops: GraphPatchOp[],
): Promise<Pick<PlanResult, 'staledPointIds' | 'previewId' | 'deletedPointIds' | 'inputLostPointIds' | 'deletedRunCount'>> {
  return requestJson(`/api/goals/${encodeURIComponent(goalId)}/preview-patch`, {
    method: 'POST',
    body: JSON.stringify({ ops }),
  });
}

export function planGoal(
  goalId: string,
  body: { instruction: string; harness?: HarnessKind; apply?: boolean; previous?: PreviousPlan },
  /** Aborting it also stops the planner on the server. */
  signal?: AbortSignal,
): Promise<PlanResult> {
  return requestJson<PlanResult>(
    `/api/goals/${encodeURIComponent(goalId)}/plan`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    },
  );
}

export function fetchNativeSessions(params?: {
  harness?: 'all' | HarnessKind;
  limit?: number;
}): Promise<{ sessions: NativeSessionSummary[] }> {
  const sp = new URLSearchParams();
  if (params?.harness) sp.set('harness', params.harness);
  if (params?.limit !== undefined) sp.set('limit', String(params.limit));
  const qs = sp.toString();
  return requestJson<{ sessions: NativeSessionSummary[] }>(
    `/api/native-sessions${qs ? `?${qs}` : ''}`,
  );
}

function remoteSessionsUrl(goalId: string) {
  return `/api/goals/${encodeURIComponent(goalId)}/remote-sessions`;
}

export function fetchRemoteSessions(goalId: string): Promise<{ sessions: RemoteSessionSummary[] }> {
  return requestJson(remoteSessionsUrl(goalId));
}

export function previewRemoteSession(goalId: string, key: string, before?: number): Promise<RemoteSessionPage> {
  return requestJson(`${remoteSessionsUrl(goalId)}/${encodeURIComponent(key)}${before ? '?before=' + before : ''}`);
}

export function importRemoteSession(
  goalId: string,
  key: string,
  target: { taskId?: string; newTaskTitle?: string; granularity?: ImportGranularity },
): Promise<NativeImportResult> {
  return requestJson<NativeImportResult>(`${remoteSessionsUrl(goalId)}/${encodeURIComponent(key)}/import`, {
    method: 'POST', body: JSON.stringify(target),
  });
}

export function organizeNativeSessions(body: {
  sessions: OrganizeSessionItem[];
  mode?: OrganizeSessionsPlan['mode'];
  harness?: HarnessKind;
  model?: string;
}): Promise<{ plan: OrganizeSessionsPlan; digests: NativeSessionSummary[] }> {
  return requestJson('/api/native-sessions/organize', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function commitOrganizedGoals(body: {
  goals: OrganizedGoalDraft[];
  sessions: OrganizeSessionItem[];
  granularity?: ImportGranularity;
}): Promise<CommitOrganizedGoalsResult> {
  return requestJson('/api/native-sessions/commit-goals', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function importNativeSession(
  goalId: string,
  body: {
    taskId?: string;
    newTaskTitle?: string;
    harness: HarnessKind;
    sessionId: string;
    path: string;
    title?: string;
    granularity?: ImportGranularity;
  },
): Promise<NativeImportResult> {
  return requestJson<NativeImportResult>(
    `/api/goals/${encodeURIComponent(goalId)}/import-native-session`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
}

export interface SseConnectionState {
  connected: boolean;
  reconnecting: boolean;
}

const NAMED_SSE_EVENTS: TrifoldSseEvent['type'][] = [
  'goals.changed',
  'graph.changed',
  'run.started',
  'run.event',
  'run.delta',
  'run.completed',
  'session.cross_read',
  'heartbeat',
];

// One unfiltered stream for the whole page. A stream only delivers what happens after it is registered, so reopening
// it for each Goal would lose whatever changed in between.
export function useTrifoldEvents(onEvent: (event: TrifoldSseEvent) => void): SseConnectionState {
  const [state, setState] = useState<SseConnectionState>({
    connected: false,
    reconnecting: false,
  });
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    let closed = false;
    let source: EventSource | null = null;
    let retryTimer: number | null = null;
    let backoffMs = 1000;

    const dispatchRaw = (rawData: string, fallbackType?: TrifoldSseEvent['type']) => {
      if (!rawData) return;
      try {
        const parsed = JSON.parse(rawData) as Partial<TrifoldSseEvent>;
        const type = parsed.type ?? fallbackType;
        if (!type) return;
        onEventRef.current({
          type,
          goalId: parsed.goalId,
          pointId: parsed.pointId,
          runId: parsed.runId,
          timestamp: parsed.timestamp ?? new Date().toISOString(),
          payload: parsed.payload,
        });
      } catch {
        // Ignore malformed SSE frames without crashing the stream
      }
    };

    const connect = () => {
      if (closed) return;
      if (source) {
        source.close();
        source = null;
      }

      const es = new EventSource('/api/events');
      source = es;

      es.onopen = () => {
        if (closed) return;
        backoffMs = 1000;
        setState({ connected: true, reconnecting: false });
      };

      es.onmessage = (ev) => {
        dispatchRaw(ev.data);
      };

      for (const evtName of NAMED_SSE_EVENTS) {
        es.addEventListener(evtName, (ev) => {
          const messageEvent = ev as MessageEvent<string>;
          dispatchRaw(messageEvent.data, evtName);
        });
      }

      es.onerror = () => {
        if (closed) return;
        es.close();
        source = null;
        setState({ connected: false, reconnecting: true });
        const delay = backoffMs;
        backoffMs = Math.min(backoffMs * 2, 10000);
        retryTimer = window.setTimeout(connect, delay);
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      if (source) {
        source.close();
      }
    };
  }, []);

  return state;
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '—';
  const diffSec = Math.round((Date.now() - time) / 1000);
  if (diffSec < 15) return tr('刚刚');
  if (diffSec < 60) return tr('{0} 秒前', diffSec);
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return tr('{0} 分钟前', diffMin);
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return tr('{0} 小时前', diffHr);
  const d = new Date(time);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

async function submitWithImages<T>(path: string, method: string, body: { images?: File[]; firstImage?: number; answer?: string; prompt?: string }) {
  const { images, firstImage, ...input } = body;
  const headers = new Headers();
  if (images?.length) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    headers.set('X-Trifold-Upload', id);
    const field = 'answer' in input ? 'answer' : 'prompt';
    const lines = [input[field]];
    const first = firstImage ?? nextImageNumber(input[field] ?? '');
    for (const [index, file] of images.entries()) {
      const { url } = await requestJson<{ url: string }>('/api/attachments', {
        method: 'POST', headers: { 'Content-Type': file.type, 'X-Trifold-Upload': id }, body: file,
      });
      lines.push(`![${tr('图片 {0}', first + index)}](${url})`);
    }
    input[field] = lines.filter(Boolean).join('\n\n');
  }
  return requestJson<T>(path, { method, headers, body: JSON.stringify(input) });
}
