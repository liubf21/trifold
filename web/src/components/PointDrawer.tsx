import { ATTACHMENT_URL, RUN_TIMED_OUT } from '../../../shared/types.ts';
import { PointFile } from './PointFile.tsx';
import { usePastedImages } from './PastedImages.tsx';
import { hideImageLinks } from '../lib/attachments.ts';
import { draftText, isDirty, madeAt, openDraft, reduceDraft, type Draft, type DraftEvent } from '../lib/draft.ts';
import type { Navigation } from '../lib/navigation.ts';
import { HarnessIcon } from './HarnessIcon.tsx';
import { EffortSelect, ModelSelect, type ModelOverride } from './ModelEffort.tsx';
import { decisionKey, DecisionForm, type AnswerPoint } from './DecisionForm.tsx';
import { Clamped, PointDecisions } from './PointDecisions.tsx';
import { diagnostic, EVENT_KIND_LABEL, SOURCE_LABEL, terminalResumeCommand } from '../lib/diagnostics.ts';
import { isDoneFrontierPoint } from '../../../shared/global-inbox.ts';
import { recentDoneWindowHours, recentWindowLabel, subscribeRecentDoneWindow } from '../lib/overview-window.ts';
import { findCommitRun, loadPostCommitReply, type PostCommitReply } from '../lib/commit-reply.ts';
import { filterIndexedLinkCandidates, indexLinkCandidates } from '../lib/point-search.ts';
import { displayTasks, goalLabel } from '../lib/starter.ts';
import { language, tr, type Message } from '../lib/i18n.ts';
import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  Copy,
  CornerDownRight,
  FolderInput,
  GitFork,
  History,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  RefreshCw,
  Search,
  Square,
  Terminal,
  Trash2,
  X,
  LockKeyhole,
  ArrowUp,
} from 'lucide-react';
import { archivedTaskIds, HARNESSES, isMcpHarness } from '../../../shared/types.ts';
import type {
  CrossReadRecord,
  Edge,
  Goal,
  GoalGraphSnapshot,
  UsageSummary,
  HarnessKind,
  HarnessStatus,
  Point,
  PointConclusion,
  PointContextPlan,
  McpCatalog,
  McpHarness,
  ReasoningEffort,
  TrifoldSettings,
  RunSummary,
  SessionEvent,
  SessionEventKind,
  SessionView,
  Task,
} from '../../../shared/types.ts';
import {
  fetchGoalGraph,
  fetchMcpCatalog,
  fetchPointContext,
  fetchPointSession,
  fetchRun,
  formatDuration,
  formatRelativeTime,
  getErrorMessage,
} from '../lib/api.ts';
import { mcpSummary } from '../lib/mcp.ts';
import { COST_NOTE, formatCompactTokens, formatCost, FRESH_REASON_DETAIL, FRESH_REASON_LABEL, SESSION_STRATEGY_LABEL, UsagePanel, zeroOutput } from './UsagePanel.tsx';
import { markdownPreview, MarkdownView, MessagePreview } from './MarkdownView.tsx';
import { ConclusionContent, ReviewInputs } from './ReviewInputs.tsx';
import { RunProgress } from './RunProgress.tsx';
import { ResizeHandle } from './ResizeHandle.tsx';
import { StatusLabel } from './StatusIcon.tsx';
import {
  computeStaleBlastRadius,
  directInputs,
  getHarnessDisplayName,
  getHarnessShortName,
  runModelText,
  getStatusPresentation,
  isFutureHumanGate,
  isPointLive,
  runningRunId,
} from '../lib/layout.ts';

export interface LiveStream {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => { runId: string; text: string; pending?: Pick<SessionEvent, 'index' | 'text'> } | null;
}

interface PointDrawerProps {
  usage?: UsageSummary | null;
  original?: Point;
  point: Point;
  goals: Goal[];
  tasks: Task[];
  allPoints: Point[];
  edges: Edge[];
  runsByPoint: GoalGraphSnapshot['runsByPoint'];
  crossReads: CrossReadRecord[];
  liveRunIds: string[];
  canStop: boolean;
  /** An automatic resume of this Point is scheduled. */
  resuming: boolean;
  /** The Point, its Task, or its Goal is being deleted. */
  deleting?: boolean;
  harnesses: HarnessStatus[];
  settings?: TrifoldSettings;
  tab: Navigation['tab'];
  setTab: (tab: Navigation['tab']) => void;
  timelineScope: TimelineScope;
  setTimelineScope: (scope: TimelineScope) => void;
  liveEventTick: number;
  liveStream: LiveStream;
  jumpBackPoint: { id: string; title: string } | null;
  onJumpBack: () => void;
  onNavigatePoint: (
    pointId: string,
    tab?: 'overview' | 'session',
    recordBack?: boolean,
  ) => void;
  onClose: () => void;
  onMovePoint: (pointId: string, goal: Goal, task?: Task) => Promise<void>;
  onUpdatePoint: (
    pointId: string,
    body: {
      title?: string;
      prompt?: string;
      images?: File[];
      lockedByHuman?: boolean;
      pinned?: boolean;
      harness?: HarnessKind;
      model?: string | null;
      effort?: ReasoningEffort | null;
      conclusion?: PointConclusion | null;
      baseUpdatedAt?: string;
    },
  ) => Promise<Point | undefined>;
  onDeletePoint: (pointId: string) => Promise<void>;
  onAnswerPoint: AnswerPoint;
  onRunPoint: (
    pointId: string,
    body?: {
      mode?: 'auto' | 'fresh' | 'resume';
      harness?: HarnessKind;
      model?: string;
      inheritFromPointId?: string | null;
    },
    savePrompt?: () => Promise<boolean>,
  ) => Promise<void>;
  onStopPoint: (pointId: string) => Promise<void>;
  onContinuePoint: (point: Point) => void;
  onForkPoint: (pointId: string) => Promise<void>;
  onCreateEdge: (body: {
    fromPointId: string;
    toPointId: string;
  }) => Promise<void>;
  onDeleteEdge: (edgeId: string) => Promise<void>;
}

const SESSION_PAGE_LIMIT = 200;
const FOLLOW_DISTANCE = 48;
const REPLY_PREVIEW_CHARS = 4000;
const REPLY_KINDS: SessionEventKind[] = ['user', 'message'];
type TimelineScope = Navigation['scope'];
const TIMELINE_SCOPES: ReadonlyArray<{ id: TimelineScope; label: Message }> = [
  { id: 'replies', label: '只看回复' },
  { id: 'index', label: '关键步骤' },
  { id: 'slice', label: '全部轨迹' },
];
export function PointDrawer({
  point,
  original = point,
  usage,
  goals,
  tasks,
  allPoints,
  edges,
  runsByPoint,
  crossReads,
  liveRunIds,
  canStop,
  resuming,
  deleting = false,
  harnesses,
  settings,
  tab, setTab, timelineScope, setTimelineScope,
  liveEventTick,
  liveStream,
  jumpBackPoint,
  onJumpBack,
  onNavigatePoint,
  onClose,
  onMovePoint,
  onUpdatePoint,
  onDeletePoint,
  onAnswerPoint,
  onRunPoint,
  onStopPoint,
  onContinuePoint,
  onForkPoint,
  onCreateEdge,
  onDeleteEdge,
}: PointDrawerProps) {
  const panel = useRef<HTMLElement>(null);
  // Opening a card from the graph or sidebar hands the keyboard to its panel. App gives it back on close.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body || active.closest('.tf-canvas-viewport, .tf-sidebar')) {
      panel.current?.focus({ preventScroll: true });
    }
  }, [point.id]);
  const live = isPointLive(point, liveRunIds);
  const runningId = runningRunId(point, liveRunIds);
  const gated = point.status === 'needs_human';
  const moveBlocked = live || point.status === 'running' || !!point.activeRunId;
  const task = tasks.find((t) => t.id === point.taskId);
  const runs = runsByPoint[point.id] ?? [];
  const latestRun = runs[0];
  const currentGoal = goals.find((g) => g.id === point.goalId);
  const recentHours = useSyncExternalStore(subscribeRecentDoneWindow, recentDoneWindowHours);
  const pinned = Boolean(point.pinned);
  const canTogglePin = !currentGoal?.archived && !task?.archived
    && (pinned || point.status !== 'done' || isDoneFrontierPoint(point, { points: allPoints, tasks, edges, liveRunIds }));

  const spawnParent = useMemo(
    () => point.spawnedByRunId
      ? allPoints.find((p) => runsByPoint[p.id]?.some((run) => run.id === point.spawnedByRunId))
      : undefined,
    [point.spawnedByRunId, allPoints, runsByPoint],
  );

  const pointsById = useMemo(
    () => new Map(allPoints.map((p) => [p.id, p])),
    [allPoints],
  );

  const notDue = isFutureHumanGate(point, pointsById, edges);
  const needsDecision = gated && !notDue;
  // The question scrolls away with the details; offer a way back while it is out of view.
  const detailsBody = useRef<HTMLDivElement>(null);
  const [questionHidden, setQuestionHidden] = useState(false);
  const questionKey = needsDecision && tab === 'overview' ? decisionKey(point) : null;
  useEffect(() => {
    setQuestionHidden(false);
    const form = questionKey && detailsBody.current?.querySelector('.tf-point-decision');
    if (!form) return;
    const observer = new IntersectionObserver(([entry]) => setQuestionHidden(!entry.isIntersecting),
      { root: detailsBody.current });
    observer.observe(form);
    return () => observer.disconnect();
  }, [questionKey]);
  const backToQuestion = () => {
    const form = detailsBody.current?.querySelector<HTMLElement>('.tf-point-decision');
    const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    form?.scrollIntoView({ block: 'start', behavior: smooth ? 'smooth' : 'auto' });
    form?.querySelector<HTMLElement>('textarea, .tf-decision-footer button')?.focus({ preventScroll: true });
  };
  const statusMeta = getStatusPresentation(point.status, live, notDue);

  // Downstream stale blast radius
  const blastIds = useMemo(
    () => computeStaleBlastRadius(point.id, edges),
    [point.id, edges],
  );
  const blastPoints = useMemo(
    () =>
      [...blastIds]
        .map((id) => pointsById.get(id))
        .filter((p): p is Point => Boolean(p)),
    [blastIds, pointsById],
  );

  // Inline title editing
  const [editingTitle, setEditingTitle] = useState(false);
  const [title, sendTitle, saveTitle] = useDraft(original.title, original.updatedAt);
  /**
   * A save of one of the Point's texts, for its draft to run. It names the saved Point the draft was made on, and the
   * server refuses it if the Point changed since: a save answered late, after the drawer was closed and opened again or
   * from another tab, cannot write over a newer text.
   */
  const update = (body: Parameters<typeof onUpdatePoint>[1], text: (saved: Point) => string) => async (baseUpdatedAt: string) => {
    const saved = await onUpdatePoint(point.id, { ...body, baseUpdatedAt });
    return saved && { text: text(saved), at: saved.updatedAt };
  };

  // After a save that failed, only Enter or a choice on the newer title sends the title again. Leaving the box does
  // not: closing the notice of a refused save would otherwise send it once more, over the title saved elsewhere.
  const [titleFailed, setTitleFailed] = useState(false);
  const dropTitle = () => {
    sendTitle({ type: 'reset' });
    setEditingTitle(false);
    setTitleFailed(false);
  };
  const commitTitle = async (over = false) => {
    const trimmed = title.draft.trim();
    if (!trimmed || trimmed === title.base) return dropTitle();
    setEditingTitle(false);
    // A title that could not be saved is shown again, not kept out of sight.
    const failed = await saveTitle(update({ title: trimmed }, saved => saved.title), over) === false;
    setTitleFailed(failed);
    if (failed) setEditingTitle(true);
  };

  // Unified intent/brief editing + human lock toggle
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  // The box shows `[图片 1]` where the saved text holds an image link.
  const [prompt, sendPrompt, savePrompt] = useDraft(original.prompt, original.updatedAt, hideImageLinks);
  const savingPrompt = !!prompt.saving;
  const [togglingLock, setTogglingLock] = useState(false);
  // The thumbnails are the draft's images, the ones a save writes: not the saved text's, which can change under an edit.
  const draftImages = useMemo(() => new Set(draftText(prompt).match(ATTACHMENT_URL)), [prompt.draft, prompt.images]);
  const images = usePastedImages([], gated ? tr('请在拍板答复框中粘贴图片。') : '',
    [prompt.staged, staged => sendPrompt({ type: 'stage', images: staged })]);
  const promptDirty = useMemo(() => isDirty(prompt, hideImageLinks), [prompt]);
  const runLabel = latestRun ? tr('重跑') : tr('运行');
  const savingLabel = language() === 'en' ? tr('保存…') : '保存中…';
  const actionLabel = savingPrompt ? savingLabel : !promptDirty ? runLabel
    : language() === 'en' ? `Save & ${runLabel.toLowerCase()}` : `保存并${runLabel}`;
  const promptEditor = (
    <textarea
      id="drawer-prompt"
      className="tf-textarea tf-quiet"
      rows={2}
      placeholder={tr('描述这个探索点的目标、边界要求与期望产出…')}
      value={prompt.draft}
      onPaste={images.onPaste}
      disabled={savingPrompt || actionBusy === 'run'}
      onChange={(e) => sendPrompt({ type: 'edit', text: e.target.value })}
    />
  );

  // Context composition & KV-cache inheritance preview
  const [nextMode, setNextMode] = useState<PointContextPlan['requestedMode'] | null>(null);
  const [rerunPreviewOpen, setRerunPreviewOpen] = useState<boolean | null>(null);
  const runContextMode = nextMode === 'resume' && !point.nativeSessionId ? 'auto' : nextMode ?? 'auto';
  const [preview, setPreview] = useState<PointContextPlan | null>(null);
  const contextPlan = !live && preview?.pointId === point.id && preview.requestedMode === runContextMode &&
    preview.harness === point.harness ? preview : null;

  useLayoutEffect(() => {
    setNextMode(null);
    setRerunPreviewOpen(null);
  }, [point.id, latestRun?.id]);

  useEffect(() => {
    if (deleting || live) return;
    const controller = new AbortController();
    void fetchPointContext(point.id, {
      mode: runContextMode,
      harness: point.harness,
      signal: controller.signal,
    })
      .then((plan) => {
        if (!controller.signal.aborted) setPreview(plan);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview(null);
      });
    return () => {
      controller.abort();
    };
  }, [point.id, point.harness, allPoints, edges, runs.length, runContextMode, deleting, live, settings?.mcpSelection]);

  // The preview's session keeps its MCP choice after the setting changes.
  const mcpHarness = contextPlan?.mcpSelectionChanged && isMcpHarness(contextPlan.harness) ? contextPlan.harness : null;
  const [mcpCatalog, setMcpCatalog] = useState<{ harness: McpHarness; catalog: McpCatalog } | null>(null);
  useEffect(() => {
    if (!mcpHarness) return;
    let current = true;
    // Names and totals only; the choice still shows without them.
    fetchMcpCatalog(mcpHarness, false).then(catalog => { if (current) setMcpCatalog({ harness: mcpHarness, catalog }); }, () => {});
    return () => { current = false; };
  }, [mcpHarness]);
  const mcpNote = mcpHarness && [contextPlan?.mcpSelection, settings?.mcpSelection?.[mcpHarness]].map(selection =>
    mcpSummary(mcpHarness, selection ?? 'all', mcpCatalog?.harness === mcpHarness ? mcpCatalog.catalog : { servers: [], checkedAt: null }));

  // Conclusion editing
  const [editingConclusion, setEditingConclusion] = useState(false);
  const [conclusion, sendConclusion, saveConclusion] = useDraft(original.conclusion?.summary ?? '', original.updatedAt);
  const savingConclusion = !!conclusion.saving;

  // An explicit agent_commit records a compact summary and artifacts mid-turn before the worker's
  // full final reply arrives. Derive that post-commit reply from the committing Run's session log.
  const commitRun = useMemo(
    () => findCommitRun(point, runs, liveRunIds),
    [point, runs, liveRunIds],
  );
  const commitReplyKey = commitRun && point.conclusion?.source === 'agent_commit'
    ? `${point.id}:${commitRun.id}:${point.conclusion.updatedAt}:${point.conclusion.summary}`
    : '';
  const [commitReplyState, setCommitReplyState] = useState<{
    key: string;
    reply: PostCommitReply | null;
  }>({ key: '', reply: null });

  useEffect(() => {
    if (tab !== 'overview' || !commitReplyKey || !commitRun || !point.conclusion || deleting) return;
    if (commitReplyState.key === commitReplyKey) return;
    const controller = new AbortController();
    const committedSummary = point.conclusion.summary;
    void loadPostCommitReply(
      fetchPointSession,
      point.id,
      commitRun.id,
      committedSummary,
      controller.signal,
    ).then((reply) => {
      if (!controller.signal.aborted) setCommitReplyState({ key: commitReplyKey, reply });
    }).catch(() => {
      // Keep the committed summary and artifacts visible and avoid retrying on every SSE snapshot.
      if (!controller.signal.aborted) setCommitReplyState({ key: commitReplyKey, reply: null });
    });
    return () => {
      controller.abort();
    };
  }, [tab, commitReplyKey, commitRun, point.id, point.conclusion, deleting, commitReplyState.key]);

  const commitReply = commitReplyState.key === commitReplyKey ? commitReplyState.reply : null;

  // Upstream / downstream link picker
  const [linkDirection, setLinkDirection] = useState<'upstream' | 'downstream' | null>(null);
  const [selectedPeerId, setSelectedPeerId] = useState('');
  const [linkQuery, setLinkQuery] = useState('');
  const [addingEdge, setAddingEdge] = useState(false);
  const linkSearchRef = useRef<HTMLInputElement>(null);
  const linkOptionsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setLinkDirection(null);
    setSelectedPeerId('');
    setLinkQuery('');
  }, [point.id]);

  // Header action states
  const answeringRef = useRef(false);
  const [headerPanel, setHeaderPanel] = useState<'move' | 'delete' | null>(null);
  useEffect(() => {
    setHeaderPanel(null);
  }, [point.id, moveBlocked]);

  const upstreamEdges = useMemo(
    () => edges.filter((e) => e.toPointId === point.id),
    [edges, point.id],
  );
  const downstreamEdges = useMemo(
    () => edges.filter((e) => e.fromPointId === point.id),
    [edges, point.id],
  );
  const { availableUpstreamPoints, availableDownstreamPoints } = useMemo(() => {
    const parents = new Map<string, string[]>();
    const children = new Map<string, string[]>();
    for (const edge of edges) {
      const pList = parents.get(edge.toPointId);
      if (pList) pList.push(edge.fromPointId);
      else parents.set(edge.toPointId, [edge.fromPointId]);
      const cList = children.get(edge.fromPointId);
      if (cList) cList.push(edge.toPointId);
      else children.set(edge.fromPointId, [edge.toPointId]);
    }
    const walk = (adj: Map<string, string[]>) => {
      const seen = new Set<string>([point.id]);
      const queue = [point.id];
      for (let i = 0; i < queue.length; i++) {
        for (const next of adj.get(queue[i]) ?? []) {
          if (seen.has(next)) continue;
          seen.add(next);
          queue.push(next);
        }
      }
      return seen;
    };
    const descendants = walk(children);
    const ancestors = walk(parents);
    const directUpstream = new Set(upstreamEdges.map((e) => e.fromPointId));
    const directDownstream = new Set(downstreamEdges.map((e) => e.toPointId));
    const archivedTasks = archivedTaskIds(tasks);
    return {
      availableUpstreamPoints: allPoints.filter(
        (p) => !archivedTasks.has(p.taskId) && !descendants.has(p.id) && !directUpstream.has(p.id),
      ),
      availableDownstreamPoints: allPoints.filter(
        (p) => !archivedTasks.has(p.taskId) && !ancestors.has(p.id) && !directDownstream.has(p.id),
      ),
    };
  }, [allPoints, tasks, edges, upstreamEdges, downstreamEdges, point.id]);
  const tasksById = useMemo(
    () => new Map(tasks.map((t) => [t.id, t])),
    [tasks],
  );
  const linkCandidates =
    linkDirection === 'upstream' ? availableUpstreamPoints : availableDownstreamPoints;
  const indexedLinkCandidates = useMemo(
    () => (linkDirection ? indexLinkCandidates(linkCandidates, tasksById) : []),
    [linkDirection, linkCandidates, tasksById],
  );
  const filteredLinkCandidates = useMemo(
    () => filterIndexedLinkCandidates(indexedLinkCandidates, linkQuery, { preferredTaskId: point.taskId }),
    [indexedLinkCandidates, linkQuery, point.taskId],
  );
  const effectivePeerId = linkCandidates.some((p) => p.id === selectedPeerId) ? selectedPeerId : '';
  const effectivePeer = effectivePeerId ? pointsById.get(effectivePeerId) ?? null : null;

  const modelProps = {
    harness: point.harness, info: harnesses.find((h) => h.kind === point.harness), settings, value: point, disabled: live,
    onChange: (change: Partial<ModelOverride>) => void onUpdatePoint(point.id, change),
  };

  const handleToggleLock = async () => {
    if (togglingLock) return;
    setTogglingLock(true);
    try {
      await onUpdatePoint(point.id, { lockedByHuman: !point.lockedByHuman });
    } finally {
      setTogglingLock(false);
    }
  };

  const handleSavePrompt = async (over = false) => {
    if (savingPrompt) return false;
    if (!promptDirty) return true;
    // App reports a save error. The draft keeps its text and images, and any dependent run is cancelled.
    return !!await savePrompt(update({ prompt: draftText(prompt), images: prompt.staged, lockedByHuman: true }, saved => saved.prompt), over);
  };

  const handleRun = async (mode: PointContextPlan['requestedMode']) => {
    if (gated || actionBusy || savingPrompt || live || conflicted(prompt)) return;
    setActionBusy('run');
    try {
      await onRunPoint(point.id, { mode }, promptDirty ? () => handleSavePrompt() : undefined);
    } finally {
      setActionBusy(null);
    }
  };

  const handleSaveConclusion = async (over = false) => {
    if (savingConclusion) return;
    const nextSummary = conclusion.draft.trim();
    const nextConclusion: PointConclusion | null = nextSummary
      ? {
          summary: nextSummary,
          artifacts: original.conclusion?.artifacts ?? [],
          highlights: original.conclusion?.highlights ?? [],
          updatedAt: new Date().toISOString(),
          source: 'human_edit',
        }
      : null;
    const saved = await saveConclusion(update({ conclusion: nextConclusion }, point => point.conclusion?.summary ?? ''), over);
    // Text typed while it saved is still to be saved: the editor stays open on it.
    if (saved && !saved.typed) setEditingConclusion(false);
  };

  const closeLinkForm = () => {
    setLinkDirection(null);
    setSelectedPeerId('');
    setLinkQuery('');
  };

  const submitAddEdge = async (peerId: string) => {
    if (!peerId || addingEdge || !linkDirection) return;
    if (!linkCandidates.some((p) => p.id === peerId)) return;
    setAddingEdge(true);
    try {
      await onCreateEdge(
        linkDirection === 'upstream'
          ? { fromPointId: peerId, toPointId: point.id }
          : { fromPointId: point.id, toPointId: peerId },
      );
      closeLinkForm();
    } finally {
      setAddingEdge(false);
    }
  };

  const handleAddEdge = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitAddEdge(effectivePeerId);
  };

  const [selectedRunId, setSelectedRunId] = useState('');
  useEffect(() => {
    if (tab === 'overview') setSelectedRunId('');
  }, [tab]);
  const [savedDecision, setSavedDecision] = useState<{
    runId: string | null; prompt: string; updatedAt?: string; question?: string; answer: string; images?: string[];
  } | null>(null);
  const runId = point.activeRunId ?? point.lastRunId;
  const currentDecision = savedDecision && !gated && savedDecision.runId === runId &&
    savedDecision.prompt === original.prompt && (savedDecision.updatedAt === point.conclusion?.updatedAt ||
      (point.conclusion && point.conclusion.source !== 'human_edit'));
  useEffect(() => {
    if (!currentDecision) setSavedDecision(null);
  }, [currentDecision]);
  // Keep the submitted pair in the form's place even after the worker replaces the conclusion.
  const decision = needsDecision ? (
    <DecisionForm
      key={decisionKey(point)}
      point={point}
      downstreamCount={blastPoints.length}
      autoAdvance={goals.find((g) => g.id === point.goalId)?.autoAdvance}
      disabled={promptDirty || actionBusy !== null || savingPrompt}
      onAnswer={async (id, body) => {
        answeringRef.current = true;
        setActionBusy('answer');
        try {
          const saved = await onAnswerPoint(id, body);
          if (saved && !point.pendingQuestion?.unconfirmedReply) setSavedDecision({
            runId: saved.activeRunId ?? saved.lastRunId,
            prompt: saved.prompt,
            updatedAt: saved.conclusion?.updatedAt,
            question: point.pendingQuestion?.question,
            answer: body.answer,
            images: body.images?.length ? saved.prompt.match(ATTACHMENT_URL)?.slice(-body.images.length) : undefined,
          });
          return saved;
        } finally {
          answeringRef.current = false;
          setActionBusy(cur => (cur === 'answer' ? null : cur));
        }
      }}
    >
      {promptDirty && <div className="tf-decision-note">{tr('请先撤销或保存意图与要求修改再拍板。保存修改后请重新核对问题。')}</div>}
    </DecisionForm>
  ) : currentDecision && (!selectedRunId || selectedRunId === runId) && (
    <div
      className="tf-point-decision tf-saved-decision"
      role="status"
      ref={tab === 'overview' ? revealSavedDecision : undefined}
    >
      {/* A record of what was just saved, so it reads apart from the current result and run. */}
      <div style={{ fontWeight: 600, fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
        {tr('你刚保存的决定')}
      </div>
      {savedDecision.question && (
        <div style={{ color: 'var(--color-muted)' }}>{tr('原问题：{0}', savedDecision.question)}</div>
      )}
      <div>{savedDecision.answer}</div>
      {savedDecision.images?.map((path, i) => <PointFile key={path + i} pointId={point.id} path={path} />)}
    </div>
  );

  return (
    <aside
      ref={panel}
      tabIndex={-1}
      className="tf-drawer"
      aria-label={tr('探索点详情：{0}', point.title)}
      onWheel={scrollPanel}
    >
      {/* Jump-Back Breadcrumb — Only appears after jumping from another point */}
      {jumpBackPoint && (
        <div
          style={{
            padding: '6px 16px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-canvas)',
            display: 'flex',
            alignItems: 'center',
          }}
        >
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-ghost"
            style={{ height: 24, padding: '0 6px', maxWidth: '100%' }}
            onClick={onJumpBack}
          >
            <ArrowLeft size={13} />
            <span className="tf-clamp-1">{tr('返回')} {jumpBackPoint.title}</span>
          </button>
        </div>
      )}

      {/* Drawer Header */}
      <div className="tf-drawer-header">
        {task && <div className="tf-drawer-task tf-clamp-1" title={task.title}>{tr('任务')} · {task.title}</div>}
        <div className="tf-drawer-heading">
          {editingTitle ? (
            <input
              className="tf-input"
              value={title.draft}
              onChange={(e) => sendTitle({ type: 'edit', text: e.target.value })}
              onBlur={() => { if (!titleFailed && !title.from) void commitTitle(); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void commitTitle();
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  dropTitle();
                }
              }}
              autoFocus
              aria-label={tr('编辑探索点标题')}
            />
          ) : (
            // One save at a time, as for the brief: a title is not edited again while it saves.
            <button type="button" className="tf-drawer-title" disabled={!!title.saving} onClick={() => setEditingTitle(true)}
              title={`${point.title}\n${tr('点击编辑标题')}`}>
              <span className="tf-clamp-1">{point.title}</span>
              <Pencil size={14} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="tf-icon-btn"
            disabled={moveBlocked || actionBusy !== null}
            aria-expanded={headerPanel === 'move'}
            aria-label={tr('移动')}
            title={moveBlocked ? tr('运行中无法移动') : tr('移动到其他目标或任务')}
            onClick={() => setHeaderPanel(headerPanel === 'move' ? null : 'move')}
          >
            <FolderInput size={16} />
          </button>
          <button
            type="button"
            className="tf-icon-btn"
            disabled={live || actionBusy !== null}
            aria-expanded={headerPanel === 'delete'}
            onClick={() => setHeaderPanel(headerPanel === 'delete' ? null : 'delete')}
            aria-label={tr('删除探索点')}
            title={live ? tr('运行中无法删除') : tr('删除探索点')}
          >
            <Trash2 size={16} />
          </button>
          <button type="button" className="tf-btn tf-btn-ghost" onClick={onClose}
            aria-label={tr('关闭探索点面板')} title={tr('关闭 (Esc)')}>
            <X size={16} />
            <span>{tr('关闭')}</span>
          </button>
        </div>
        <DraftConflict draft={title} theirs={title.base} onDiscard={dropTitle} onOverwrite={() => void commitTitle(true)} />
        {runningId && <RunProgress runId={runningId} />}
        <div className="tf-tabs tf-drawer-tabs" role="tablist" aria-label={tr('探索点视角切换')}>
          <button type="button" role="tab" aria-selected={tab === 'overview'} data-active={tab === 'overview'} onClick={() => setTab('overview')}>
            {tr('详情')}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'session'} data-active={tab === 'session'} onClick={() => setTab('session')}>
            <span>{tr('轨迹')}</span>
            {runningId && <span className="tf-dot tf-dot-running-live" />}
          </button>
        </div>
      </div>

      {headerPanel === 'delete' && !live && (
        <div className="tf-point-panel tf-point-panel-row" role="group" aria-label={tr('确认删除探索点')}>
          <span className="tf-clamp-1" title={point.title}>
            {tr('确定删除探索点「')}{point.title}{tr('」？此操作不可恢复。')}
          </span>
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-ghost"
            disabled={actionBusy !== null}
            onClick={() => setHeaderPanel(null)}
          >
            {tr('取消')}
          </button>
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-danger"
            disabled={actionBusy !== null}
            onClick={async () => {
              setActionBusy('delete');
              try {
                await onDeletePoint(point.id);
              } finally {
                setActionBusy(null);
              }
            }}
          >
            {tr('确认删除')}
          </button>
        </div>
      )}

      {headerPanel === 'move' && !moveBlocked && (
        <MovePointBar
          point={point}
          goals={goals}
          tasks={tasks}
          edgeCount={upstreamEdges.length + downstreamEdges.length}
          busy={actionBusy !== null}
          onCancel={() => setHeaderPanel(null)}
          onConfirm={async (goal, task) => {
            setActionBusy('move');
            try {
              await onMovePoint(point.id, goal, task);
              setHeaderPanel(null);
            } finally {
              setActionBusy(null);
            }
          }}
        />
      )}

      {/* Contextual State Banners (Shown ONLY when applicable) */}
      {notDue && (
        <div className="tf-notice" style={{ display: 'block' }}>
          <div style={{ fontWeight: 600, fontSize: 'var(--text-caption)' }}>
            {tr('尚未轮到拍板')}
          </div>
          {point.pendingQuestion?.question && (
            <div style={{ lineHeight: 'var(--leading-prose)', whiteSpace: 'pre-wrap' }}>
              {point.pendingQuestion.question}
            </div>
          )}
          <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
            {tr('等待上游完成：{0}', upstreamEdges
              .map((e) => pointsById.get(e.fromPointId))
              .filter((p) => p?.status !== 'done')
              .map((p) => p?.title)
              .join(tr('，')))}
          </div>
        </div>
      )}

      {/* The form lives in the details. Beside the session, one line says a decision is waiting and leads there. */}
      {tab !== 'overview' && (needsDecision ? (
        <button type="button" className="tf-decision-bar" onClick={() => setTab('overview')}>
          <span className="tf-decision-kicker">{tr('待拍板')}</span>
          <span className="tf-clamp-1">{point.pendingQuestion?.question}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      ) : decision)}

      {point.status === 'failed' && (() => {
        const interrupted = latestRun?.status === 'interrupted';
        const canResumeInterrupted = interrupted && Boolean(point.nativeSessionId);
        return (
          <div
            className="tf-notice"
            data-tone="danger"
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, minWidth: 0 }}>
              <AlertCircle
                size={15}
                style={{ color: 'var(--color-danger)', flexShrink: 0, marginTop: 2 }}
              />
              <div
                style={{
                  fontSize: 'var(--text-caption)',
                  color: 'var(--color-danger)',
                  lineHeight: 1.45,
                  wordBreak: 'break-word',
                }}
              >
                {interrupted ? (
                  <>
                    <strong>{tr('上次执行被意外中断（如服务重启）：')}</strong>
                    {canResumeInterrupted
                      ? tr('中断前的上下文与文件进度已保留，点「从断点续跑」可接着做。')
                      : tr('中断时尚未生成原生会话，可直接重跑。')}
                  </>
                ) : (
                  <>
                    <span className="tf-mono">
                      {latestRun?.error || tr('上次运行失败，请打开轨迹查看详细错误。')}
                    </span>
                    {latestRun?.error === RUN_TIMED_OUT && (
                      <div style={{ marginTop: 4 }}>
                        {tr('已达到自动推进的单次运行超时上限（默认 2 小时，可通过 TRIFOLD_RUN_TIMEOUT_MS 调整）。')}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
            {resuming && !live && (
              <button
                type="button"
                className="tf-btn tf-btn-sm"
                style={{ flexShrink: 0 }}
                disabled={actionBusy !== null}
                title={tr('稍后会自动续跑；取消后不会再自动启动')}
                onClick={async () => {
                  setActionBusy('stop');
                  try {
                    await onStopPoint(point.id);
                  } finally {
                    setActionBusy(null);
                  }
                }}
              >
                {actionBusy === 'stop' ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Square size={12} />
                )}
                <span>{tr('取消自动续跑')}</span>
              </button>
            )}
            {canResumeInterrupted && !live && !gated && (
              <button
                type="button"
                className="tf-btn tf-btn-sm tf-btn-primary"
                style={{ flexShrink: 0 }}
                disabled={actionBusy !== null || savingPrompt || conflicted(prompt)}
                onClick={() => void handleRun('resume')}
                title={conflicted(prompt) ? tr('意图与要求已在别处更新，请先放弃草稿或用草稿覆盖。') : undefined}
              >
                {actionBusy === 'run' ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Play size={12} />
                )}
                <span>{tr('从断点续跑')}</span>
              </button>
            )}
          </div>
        );
      })()}

      {/* Tab 1: Details */}
      {tab === 'overview' && (
        <div className="tf-drawer-body" key={point.id} ref={detailsBody}>
          {needsDecision && (
            <ReviewInputs inputs={directInputs(point.id, upstreamEdges, pointsById)}
              onOpen={input => onNavigatePoint(input.id, 'overview', true)} />
          )}
          {decision}
          <div className="tf-point-status">
            {/* The question above already says this. */}
            {!needsDecision && <StatusLabel meta={statusMeta} />}
            <span className="tf-point-attributes">
              <span>{tr('版本 {0}', point.version)}</span>
              {canTogglePin && (
                <button
                  type="button"
                  className="tf-btn tf-btn-sm tf-btn-ghost tf-point-pin"
                  aria-pressed={pinned}
                  disabled={actionBusy !== null}
                  onClick={async () => {
                    setActionBusy('pin');
                    try {
                      await onUpdatePoint(point.id, { pinned: !pinned });
                    } finally {
                      setActionBusy(null);
                    }
                  }}
                  title={pinned
                    ? tr('取消持续关注：恢复由总览按最近 {0} 窗口自动管理', recentWindowLabel(recentHours))
                    : tr('持续关注：固定在总览中，超过 {0} 也不会自动隐藏', recentWindowLabel(recentHours))}
                >
                  {actionBusy === 'pin' ? (
                    <Loader2 size={13} className="animate-spin" />
                  ) : pinned ? (
                    <PinOff size={13} />
                  ) : (
                    <Pin size={13} />
                  )}
                  <span>{pinned ? tr('取消关注') : tr('持续关注')}</span>
                </button>
              )}
            </span>
          </div>
          {point.status === 'stale' && !runningId && (
            <p className="tf-point-reason">
              {point.staleReason ? diagnostic(point.staleReason) : tr('上游探索点已更新，建议重跑以同步最新内容。')}
            </p>
          )}
          {point.spawnedByRunId && (
            <div className="tf-spawn-lineage">
              <GitFork size={13} aria-hidden="true" />
              {spawnParent ? (
                <>
                  {tr('派生自')}
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-ghost"
                    title={spawnParent.title}
                    onClick={() => onNavigatePoint(spawnParent.id, 'overview', true)}
                  >
                    <span className="tf-clamp-1">{spawnParent.title}</span>
                  </button>
                </>
              ) : tr('由 Agent 运行自动派生')}
            </div>
          )}
          {/* Unified Intent & Requirements + Quiet Human Lock */}
          <section className="tf-section">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <label
                  htmlFor="drawer-prompt"
                  className="tf-section-title"
                >
                  {tr('意图与要求')}
                </label>
              </div>
              <button type="button" className="tf-switch tf-lock-toggle" aria-pressed={point.lockedByHuman}
                title={tr('AI 规划不会静默改写此探索点的标题和意图与要求，不影响编辑和运行。')}
                disabled={togglingLock || savingPrompt} onClick={() => void handleToggleLock()}>
                <LockKeyhole size={14} aria-hidden="true" />
                <span>{tr('人工锁定')}</span>
                <span className="tf-switch-track" aria-hidden="true" />
              </button>
              {promptDirty && !conflicted(prompt) && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-ghost"
                    disabled={savingPrompt}
                    onClick={() => sendPrompt({ type: 'reset' })}
                  >
                    {tr('撤销')}
                  </button>
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-primary"
                    disabled={savingPrompt}
                    onClick={() => void handleSavePrompt()}
                  >
                    {savingPrompt ? savingLabel : tr('保存')}
                  </button>
                </div>
              )}
            </div>
            {original.prompt === point.prompt ? promptEditor : (
              <>
                <div>{point.prompt}</div>
                <details>
                  <summary>{tr('查看或编辑原始 Prompt')}</summary>
                  {promptEditor}
                </details>
              </>
            )}
            {draftImages.size > 0 && <div className="tf-pasted-images">
              {Array.from(draftImages, path => <PointFile key={path} pointId={point.id} path={path}
                alt={Array.from(prompt.images).find(([, image]) => image.endsWith(`(${path})`))?.[0].slice(1, -1)} />)}
            </div>}
            {images.preview(savingPrompt || actionBusy === 'run')}
            <DraftConflict draft={prompt} theirs={hideImageLinks(prompt.base).shown}
              images={[...new Set(prompt.base.match(ATTACHMENT_URL))].map(path => <PointFile key={path} pointId={point.id} path={path} />)}
              onDiscard={() => sendPrompt({ type: 'reset' })} onOverwrite={() => void handleSavePrompt(true)} />
            {promptDirty && blastPoints.length > 0 && (
              <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-stale)' }}>
                {tr('保存后会影响 {0} 个下游探索点，已完成的结果需重新检查。', blastPoints.length)}
              </div>
            )}
          </section>

          <PointDecisions key={point.id} decisions={point.decisions} />

          {/* Conclusion & Artifacts */}
          <section className="tf-section">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <span className="tf-section-title">
                {tr('当前结论')}
                {/* Only a settled done Point's result is known to be for its current version. */}
                {point.conclusion && point.status === 'done' && !runningId && <span className="tf-meta tf-version">v{point.version}</span>}
              </span>
              {point.conclusion && !editingConclusion && (
                <span className="tf-mono tf-result-meta">
                  {tr(SOURCE_LABEL[point.conclusion.source])} · {formatRelativeTime(point.conclusion.updatedAt)}
                </span>
              )}
              <button
                type="button"
                className="tf-btn tf-btn-sm tf-btn-ghost"
                disabled={savingConclusion}
                onClick={() => { sendConclusion({ type: 'reset' }); setEditingConclusion((v) => !v); }}
              >
                <Pencil size={12} />
                <span>{editingConclusion ? tr('取消') : tr('编辑结论')}</span>
              </button>
            </div>

            {editingConclusion ? (
              <form
                onSubmit={(e) => { e.preventDefault(); void handleSaveConclusion(); }}
                style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
              >
                <textarea
                  className="tf-textarea"
                  rows={4}
                  value={conclusion.draft}
                  onChange={(e) => sendConclusion({ type: 'edit', text: e.target.value })}
                  placeholder={tr('填写或修改结论…')}
                />
                <DraftConflict draft={conclusion} theirs={conclusion.base}
                  onDiscard={() => { sendConclusion({ type: 'reset' }); setEditingConclusion(false); }}
                  onOverwrite={() => void handleSaveConclusion(true)} />
                {!conflicted(conclusion) && <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm tf-btn-ghost"
                    disabled={savingConclusion}
                    onClick={() => { sendConclusion({ type: 'reset' }); setEditingConclusion(false); }}
                  >
                    {tr('取消')}
                  </button>
                  <button
                    type="submit"
                    className="tf-btn tf-btn-sm tf-btn-primary"
                    disabled={savingConclusion}
                  >
                    {savingConclusion ? tr('保存…') : tr('保存结论')}
                  </button>
                </div>}
              </form>
            ) : point.conclusion?.summary || point.conclusion?.artifacts.length ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <ConclusionContent pointId={point.id} conclusion={point.conclusion} />
                {runningId && point.conclusion?.source === 'agent_commit' && (
                  <p className="tf-point-reason" style={{ margin: 0 }}>
                    {tr('回复仍在生成中，完成后将显示完整内容。')}
                  </p>
                )}
                {commitReply && (
                  <div className="tf-commit-reply">
                    <div className="tf-commit-reply-head">
                      <span>{tr('最后一次回复')}</span>
                      <span className="tf-meta">#{commitReply.index}</span>
                    </div>
                    <MarkdownView pointId={point.id} text={commitReply.text} />
                  </div>
                )}
              </div>
            ) : (
              <div
                style={{
                  fontSize: 'var(--text-caption)',
                  color: 'var(--color-muted)',
                }}
              >
                {notDue
                  ? tr('上游完成后即可拍板。')
                  : needsDecision
                  ? tr('请在上方回答问题，确认后记入「你的决定」。')
                  : live ? tr('正在运行，完成后在这里显示结果。')
                  : point.decisions.length ? tr('已拍板，见上方「你的决定」。')
                  : tr('点击下方「运行」，完成后在这里查看结果。')}
              </div>
            )}
          </section>

          {latestRun && (
            <button type="button" className="tf-btn tf-open-session" onClick={() => setTab('session')}>
              <History size={16} aria-hidden="true" />
              <span>{tr('查看轨迹')}</span>
            </button>
          )}

          <section className="tf-section">
            <span className="tf-section-title">{tr('运行设置')}</span>
            <div className="tf-point-config">
              <div className="tf-field">
                <span>{tr('执行器')}</span>
                <HarnessIcon kind={point.harness} />
                <select
                  className="tf-select tf-mono"
                  value={point.harness}
                  disabled={live}
                  onChange={(e) =>
                    void onUpdatePoint(point.id, {
                      harness: e.target.value as HarnessKind,
                      model: null,
                    })
                  }
                  aria-label={tr('切换执行器')}
                >
                  {HARNESSES.map((kind) => (
                    <option key={kind} value={kind}>{getHarnessDisplayName(kind)}</option>
                  ))}
                </select>
              </div>
              <div className="tf-field">
                <span>{tr('模型')}</span>
                <ModelSelect {...modelProps} label={tr('选择模型')} className="tf-point-model" />
              </div>
              <div className="tf-field">
                <span>{tr('思考强度')}</span>
                <EffortSelect {...modelProps} label={tr('探索点思考强度')} className="tf-point-effort" />
              </div>
              {latestRun && (
                <div className="tf-field tf-point-used">
                  <span>{latestRun.id === runningId ? tr('本次使用') : tr('上次使用')}</span>
                  <span>
                    {latestRun.harness !== point.harness && getHarnessShortName(latestRun.harness) + ' · '}
                    {runModelText(latestRun, harnesses.find(h => h.kind === latestRun.harness))}
                  </span>
                </div>
              )}
              {(point.model || point.effort) && (
                <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost tf-model-reset" disabled={live}
                  onClick={() => void onUpdatePoint(point.id, { model: null, effort: null })}>
                  {tr('恢复默认')}
                </button>
              )}
              {!live && (
                <div className="tf-field">
                  <span>{tr('下次运行模式')}</span>
                  <select
                    className="tf-select"
                    aria-label={tr('下次运行模式')}
                    title={tr('仅影响下次手动运行')}
                    value={runContextMode}
                    disabled={gated || actionBusy !== null || savingPrompt}
                    onChange={(e) => {
                      setNextMode(e.target.value as PointContextPlan['requestedMode']);
                      setRerunPreviewOpen(null);
                    }}
                  >
                    <option value="auto">{tr('自动')}</option>
                    <option value="fresh">{tr('洁净新建')}</option>
                    <option value="resume" disabled={!point.nativeSessionId}>{tr('续跑探索点')}</option>
                  </select>
                </div>
              )}
            </div>
          </section>

          {(latestRun || contextPlan) && (
            <section className="tf-section">
              <span className="tf-section-title">{tr('上下文构成')}</span>

              {latestRun && (() => {
                const runInputLabel = latestRun.id === runningId ? tr('本次运行实际输入') : tr('上次运行实际输入');
                return (
                  <div className="tf-context" role="group" aria-label={runInputLabel}>
                    <div className="tf-context-head">
                      <span>{runInputLabel}</span>
                      <strong>
                        {tr(SESSION_STRATEGY_LABEL[latestRun.sessionStrategy ?? 'unknown'])}
                        {latestRun.sessionStrategy === 'fresh' && latestRun.freshReason &&
                          ` · ${tr(FRESH_REASON_LABEL[latestRun.freshReason])}`}
                      </strong>
                    </div>
                    {latestRun.sessionStrategy === 'fresh' && latestRun.freshReason && FRESH_REASON_DETAIL[latestRun.freshReason] && (
                      <p className="tf-context-reason" data-tone="warning">
                        {tr(FRESH_REASON_DETAIL[latestRun.freshReason]!)}
                      </p>
                    )}
                    {latestRun.usage && <RunTelemetry run={latestRun} />}
                    <PromptText key={`last-${latestRun.id}`} label={tr('查看实际发送的 Prompt')} run={latestRun} />
                    <UsagePanel key={point.id} usage={usage} runs={runs} point />
                  </div>
                );
              })()}

              {contextPlan && (() => {
                const collapsibleRerun = Boolean(latestRun);
                const previewLabel = collapsibleRerun ? tr('若再次运行') : tr('即将运行上下文');
                const strategyLabel = tr(SESSION_STRATEGY_LABEL[contextPlan.sessionStrategy]);
                const rerunExpanded = !collapsibleRerun
                  ? true
                  : (rerunPreviewOpen ?? (
                      point.status !== 'done' ||
                      nextMode !== null ||
                      promptDirty ||
                      contextPlan.hasSelfSyncDelta
                    ));
                const rerunFromOwnAppend = Boolean(
                  contextPlan.inheritNativeAnchorId &&
                  latestRun?.nativeSessionId &&
                  latestRun.nativeSessionId === contextPlan.inheritNativeSessionId,
                );
                return (
                  <div
                    className="tf-context"
                    data-collapsed={collapsibleRerun && !rerunExpanded ? 'true' : undefined}
                    role="group"
                    aria-label={previewLabel}
                  >
                    {collapsibleRerun ? (
                      <button
                        type="button"
                        className="tf-context-head tf-context-toggle"
                        aria-expanded={rerunExpanded}
                        onClick={() => setRerunPreviewOpen(!rerunExpanded)}
                      >
                        <span className="tf-context-toggle-label">
                          <ChevronRight size={14} aria-hidden="true" />
                          {previewLabel}
                        </span>
                        <strong>{strategyLabel}</strong>
                      </button>
                    ) : (
                      <div className="tf-context-head">
                        <span>{previewLabel}</span>
                        <strong>{strategyLabel}</strong>
                      </div>
                    )}
                    {rerunExpanded && (
                      <>
                        {contextPlan.inheritNativeAnchorId && (
                          <div className="tf-context-anchor" role="note">
                            <p className="tf-context-reason" data-tone="accent">
                              <strong>{tr('从上游历史锚点切出')}</strong>
                              {' · '}
                              <span className="tf-mono" title={contextPlan.inheritNativeAnchorId}>
                                {contextPlan.inheritNativeAnchorId.slice(0, 12)}
                              </span>
                            </p>
                            {rerunFromOwnAppend && (
                              <p className="tf-context-reason">
                                {tr('本节点上次已写入该会话，按自动模式重跑将从上游历史锚点切出干净分支。')}
                              </p>
                            )}
                            <p className="tf-context-reason">
                              {tr('原会话后续回合可能已改动工作区文件，运行时将自动注入工作区核对提示（[BRANCH NOTICE]）。')}
                            </p>
                          </div>
                        )}
                        {/* Each input below gives its own reason, and a clean session needs none. */}
                        {!contextPlan.upstreams.length && contextPlan.sessionStrategy !== 'fresh' && (
                          <p className="tf-context-reason">{diagnostic(contextPlan.strategySummary)}</p>
                        )}
                        {contextPlan.fallbackReason && (
                          <p className="tf-context-reason" data-tone="warning">
                            <strong>
                              {tr('下次降级为洁净新会话')}
                              {contextPlan.freshReason === 'anchor_fork_unsupported' && ` · ${tr(FRESH_REASON_LABEL.anchor_fork_unsupported)}`}
                            </strong>{' '}
                            {diagnostic(contextPlan.fallbackReason)}{tr('。将重新注入目标和任务要求，使用上游 L0 卡片并按需跨读。')}
                          </p>
                        )}
                        {mcpNote && (
                          <p className="tf-context-reason" data-tone="warning">
                            <strong>{tr('MCP 沿用原会话：{0}', mcpNote[0])}</strong>{' '}
                            {tr('当前设置是「{0}」，新建会话时才生效。', mcpNote[1])}
                          </p>
                        )}
                        {contextPlan.hasSelfSyncDelta && (
                          <p className="tf-context-reason" data-tone="accent">{tr('下次将注入人工修订增量（Sync Delta）')} {tr('· 当前探索点')}</p>
                        )}
                        {contextPlan.upstreams.length > 0 && (
                          <ul className="tf-context-list">
                            {contextPlan.upstreams.map((up) => {
                              const title = pointsById.get(up.pointId)?.title ?? up.title;
                              return (
                                <li key={up.pointId}>
                                  <div>
                                    <button type="button" className="tf-clamp-1" title={tr('跳转到 {0}', title)}
                                      onClick={() => onNavigatePoint(up.pointId, 'overview', true)}>
                                      {title}
                                    </button>
                                    <span>
                                      {up.delivery === 'inherited_prefix'
                                        ? strategyLabel
                                        : up.delivery === 'inline_text' ? tr('直接内联文本') : tr('摘要 + 按需跨读')}
                                    </span>
                                  </div>
                                  <p className="tf-context-reason">{diagnostic(up.reason)}</p>
                                  {up.hasSyncDelta && (
                                    <p className="tf-context-reason" data-tone="accent">
                                      Sync Delta · {up.syncDeltaReason ? diagnostic(up.syncDeltaReason) : tr('已同步上游修订')}
                                    </p>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                        <PromptText key={`next-${point.id}-${latestRun?.id}`} label={tr('查看将要发送的 Prompt')} text={contextPlan.compiledPrompt} />
                      </>
                    )}
                  </div>
                );
              })()}
            </section>
          )}

          <section className="tf-section">
            <span className="tf-section-title">{tr('上下游关联')}</span>
            {(['upstream', 'downstream'] as const).map((direction) => {
              const up = direction === 'upstream';
              const links = up ? upstreamEdges : downstreamEdges;
              const candidates = up ? availableUpstreamPoints : availableDownstreamPoints;
              const adding = linkDirection === direction;
              return (
                <div key={direction} className="tf-links" role="group" aria-label={up ? tr('上游') : tr('下游')}>
                  <div className="tf-links-head">
                    <span>{up ? tr('上游') : tr('下游')}</span>
                    <span className="tf-tabular">{links.length}</span>
                    {candidates.length > 0 && !adding && (
                      <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost"
                        aria-label={up ? tr('添加上游探索点') : tr('添加下游探索点')}
                        onClick={() => { setLinkDirection(direction); setSelectedPeerId(''); setLinkQuery(''); }}>
                        <Plus size={14} />
                        <span>{tr('添加')}</span>
                      </button>
                    )}
                  </div>
                  {links.map((edge) => {
                    const peerId = up ? edge.fromPointId : edge.toPointId;
                    const peer = pointsById.get(peerId);
                    const title = peer?.title ?? peerId;
                    return (
                      <div key={edge.id} className="tf-link-row">
                        <button type="button" title={tr('跳转到 {0}', title)} onClick={() => onNavigatePoint(peerId, 'overview', true)}>
                          <span className="tf-clamp-1">{title}</span>
                          {peer && (
                            <StatusLabel meta={getStatusPresentation(
                              peer.status, isPointLive(peer, liveRunIds), isFutureHumanGate(peer, pointsById, edges),
                            )} />
                          )}
                        </button>
                        <button type="button" className="tf-icon-btn" onClick={() => void onDeleteEdge(edge.id)}
                          aria-label={tr('移除与 {0} 的关联', title)} title={tr('移除关联（两个探索点都会保留）')}>
                          <X size={14} />
                        </button>
                      </div>
                    );
                  })}
                  {adding && (
                    <form
                      key={direction}
                      className="tf-link-form"
                      onSubmit={handleAddEdge}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          if (linkQuery) {
                            setLinkQuery('');
                            linkSearchRef.current?.focus();
                          } else {
                            closeLinkForm();
                          }
                        }
                      }}
                    >
                      <div className="tf-link-search">
                        <Search size={14} aria-hidden="true" />
                        <input
                          ref={linkSearchRef}
                          type="text"
                          className="tf-input"
                          autoFocus
                          role="combobox"
                          aria-expanded="true"
                          aria-autocomplete="list"
                          aria-controls={`tf-link-listbox-${direction}`}
                          aria-activedescendant={effectivePeerId && filteredLinkCandidates.some((p) => p.id === effectivePeerId)
                            ? `tf-link-opt-${direction}-${effectivePeerId}`
                            : undefined}
                          aria-label={up ? tr('搜索上游探索点') : tr('搜索下游探索点')}
                          placeholder={up ? tr('搜索上游探索点…') : tr('搜索下游探索点…')}
                          value={linkQuery}
                          onChange={(e) => setLinkQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                              if (filteredLinkCandidates.length === 0) return;
                              e.preventDefault();
                              const curIndex = filteredLinkCandidates.findIndex((p) => p.id === effectivePeerId);
                              const nextIndex = e.key === 'ArrowDown'
                                ? (curIndex < 0 ? 0 : (curIndex + 1) % filteredLinkCandidates.length)
                                : (curIndex <= 0 ? filteredLinkCandidates.length - 1 : curIndex - 1);
                              const nextId = filteredLinkCandidates[nextIndex].id;
                              setSelectedPeerId(nextId);
                              linkOptionsRef.current
                                ?.querySelector<HTMLElement>(`[data-point-id="${CSS.escape(nextId)}"]`)
                                ?.scrollIntoView({ block: 'nearest' });
                              return;
                            }
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              const selectedVisible = Boolean(effectivePeerId)
                                && filteredLinkCandidates.some((p) => p.id === effectivePeerId);
                              if (selectedVisible || (effectivePeerId && !linkQuery.trim())) {
                                void submitAddEdge(effectivePeerId);
                              } else if (filteredLinkCandidates.length > 0) {
                                const topId = filteredLinkCandidates[0].id;
                                setSelectedPeerId(topId);
                                linkOptionsRef.current
                                  ?.querySelector<HTMLElement>(`[data-point-id="${CSS.escape(topId)}"]`)
                                  ?.scrollIntoView({ block: 'nearest' });
                              }
                            }
                          }}
                        />
                        {linkQuery && (
                          <button
                            type="button"
                            className="tf-icon-btn tf-link-search-clear"
                            aria-label={tr('清空搜索')}
                            onClick={() => {
                              setLinkQuery('');
                              linkSearchRef.current?.focus();
                            }}
                          >
                            <X size={13} />
                          </button>
                        )}
                      </div>
                      <div
                        ref={linkOptionsRef}
                        id={`tf-link-listbox-${direction}`}
                        className="tf-link-options"
                        role="listbox"
                        aria-label={up ? tr('选择上游探索点') : tr('选择下游探索点')}
                      >
                        {filteredLinkCandidates.length === 0 ? (
                          <div className="tf-link-empty">{tr('没有匹配的探索点')}</div>
                        ) : (
                          filteredLinkCandidates.map((p) => {
                            const selected = p.id === effectivePeerId;
                            const taskTitle = tasksById.get(p.taskId)?.title ?? '';
                            return (
                              <button
                                key={p.id}
                                id={`tf-link-opt-${direction}-${p.id}`}
                                type="button"
                                role="option"
                                aria-selected={selected}
                                data-point-id={p.id}
                                data-selected={selected ? 'true' : undefined}
                                className="tf-link-option"
                                title={taskTitle ? `${p.title} · ${taskTitle}` : p.title}
                                onClick={() => setSelectedPeerId(p.id)}
                                onDoubleClick={() => void submitAddEdge(p.id)}
                              >
                                <span className="tf-link-option-check" aria-hidden="true">
                                  {selected ? <Check size={13} /> : null}
                                </span>
                                <span className="tf-link-option-title tf-clamp-1">{p.title}</span>
                                {taskTitle ? (
                                  <span className="tf-link-option-task tf-clamp-1">{taskTitle}</span>
                                ) : null}
                              </button>
                            );
                          })
                        )}
                      </div>
                      <div className="tf-link-form-footer">
                        {effectivePeer ? (
                          <span className="tf-link-selected tf-clamp-1" title={effectivePeer.title}>
                            {tr('已选：{0}', effectivePeer.title)}
                          </span>
                        ) : (
                          <span className="tf-link-count tf-tabular">
                            {linkQuery.trim()
                              ? tr('匹配 {0} / {1}', filteredLinkCandidates.length, candidates.length)
                              : tr('共 {0} 个可选', candidates.length)}
                          </span>
                        )}
                        <div className="tf-link-form-actions">
                          <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost" onClick={closeLinkForm}>
                            {tr('取消')}
                          </button>
                          <button type="submit" className="tf-btn tf-btn-sm tf-btn-primary" disabled={!effectivePeerId || addingEdge}>
                            {addingEdge ? tr('关联…') : tr('关联')}
                          </button>
                        </div>
                      </div>
                    </form>
                  )}
                </div>
              );
            })}
          </section>
        </div>
      )}

      {tab === 'session' && (
        <SessionPanel
          key={point.id}
          point={point}
          // While an answer is being sent, the run that asked is about to become an earlier turn. Read nothing until the new run is known.
          paused={deleting || actionBusy === 'answer'}
          runs={runs}
          selectedRunId={selectedRunId}
          setSelectedRunId={setSelectedRunId}
          runningId={runningId}
          liveEventTick={liveEventTick}
          liveStream={liveStream}
          crossReads={crossReads}
          pointsById={pointsById}
          scope={timelineScope}
          onScopeChange={setTimelineScope}
          onNavigatePoint={onNavigatePoint}
        />
      )}
      {(tab === 'overview' || live) && (
        <div className="tf-point-actions">
          {questionHidden && (
            <button type="button" className="tf-btn tf-btn-ghost tf-back-to-question" onClick={backToQuestion}>
              <ArrowUp size={16} />
              <span>{tr('回到问题')}</span>
            </button>
          )}
          {canStop ? (
            <button
              type="button"
              className="tf-btn tf-btn-danger"
              disabled={actionBusy !== null && actionBusy !== 'answer'}
              onClick={async () => {
                setActionBusy('stop');
                try {
                  await onStopPoint(point.id);
                } finally {
                  setActionBusy(cur => (cur === 'stop' ? (answeringRef.current ? 'answer' : null) : cur));
                }
              }}
            >
              {actionBusy === 'stop' ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Square size={16} />
              )}
              <span>{tr('停止')}</span>
            </button>
          ) : !gated && (
            <button
              type="button"
              className={point.status === 'done' && !promptDirty ? 'tf-btn' : 'tf-btn tf-btn-primary'}
              disabled={live || actionBusy !== null || savingPrompt || conflicted(prompt)}
              onClick={() => void handleRun(runContextMode)}
              aria-label={actionLabel}
              title={live ? tr('请等当前运行结束后再继续执行。')
                : conflicted(prompt) ? tr('意图与要求已在别处更新，请先放弃草稿或用草稿覆盖。') : contextPlan ? diagnostic(contextPlan.strategySummary) : undefined}
            >
              {actionBusy === 'run' || savingPrompt ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Play size={16} />
              )}
              <span>{actionLabel}</span>
            </button>
          )}

          <button
            type="button"
            className="tf-btn"
            disabled={actionBusy !== null}
            onClick={async () => {
              setActionBusy('fork');
              try {
                await onForkPoint(point.id);
              } finally {
                setActionBusy(null);
              }
            }}
            title={tr('分叉为并行探索点，沿用相同的上游和意图与要求，用于对比不同方案')}
          >
            {actionBusy === 'fork' ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <GitFork size={16} />
            )}
            <span>{tr('分叉')}</span>
          </button>

          <button
            type="button"
            className={point.status === 'done' && !live && !promptDirty ? 'tf-btn tf-btn-primary' : 'tf-btn'}
            disabled={actionBusy !== null}
            onClick={() => onContinuePoint(point)}
            title={tr('在此探索点后续接新探索点，并以当前结论作为输入')}
          >
            <CornerDownRight size={16} />
            <span>{tr('续接')}</span>
          </button>
        </div>
      )}
      <ResizeHandle name="drawer" edge="left" min={380} max={900} label={tr('调整详情面板宽度')} />
    </aside>
  );
}

function MovePointBar({
  point, goals, tasks, edgeCount, busy, onCancel, onConfirm,
}: Pick<PointDrawerProps, 'point' | 'goals' | 'tasks'> & {
  edgeCount: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (goal: Goal, task?: Task) => Promise<void>;
}) {
  const [goalId, setGoalId] = useState(point.goalId);
  const [taskId, setTaskId] = useState(point.taskId);
  const [remoteTasks, setRemoteTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const crossGoal = goalId !== point.goalId;
  const destinations = goals.filter((g) => !g.archived || g.id === point.goalId);
  const goal = destinations.find((g) => g.id === goalId);
  const options = (crossGoal ? goal && remoteTasks && displayTasks(goal, remoteTasks) : tasks)
    ?.filter((t) => !t.archived);
  const task = options?.find((t) => t.id === taskId) ?? options?.[0];

  useEffect(() => {
    if (!crossGoal) return;
    let cancelled = false;
    void fetchGoalGraph(goalId).then(
      (graph) => { if (!cancelled) setRemoteTasks(graph.tasks); },
      (err) => { if (!cancelled) setError(tr('加载任务失败：{0}', getErrorMessage(err))); },
    );
    return () => { cancelled = true; };
  }, [goalId, crossGoal]);

  return (
    <div className="tf-point-panel" role="group" aria-label={tr('移动探索点')}>
      <div className="tf-point-panel-row">
        <select
          className="tf-select"
          aria-label={tr('移入目标')}
          value={goalId}
          disabled={busy}
          onChange={(e) => {
            setGoalId(e.target.value);
            setTaskId(point.taskId);
            setRemoteTasks(null);
            setError(null);
          }}
        >
          {destinations.map((g) => (
            <option key={g.id} value={g.id}>{goalLabel(g)}{g.archived ? tr('（已归档）') : ''}</option>
          ))}
        </select>
        <select
          className="tf-select"
          aria-label={tr('移入任务')}
          value={task?.id ?? ''}
          disabled={busy || !options?.length}
          onChange={(e) => { setTaskId(e.target.value); setError(null); }}
        >
          {!options ? (
            <option value="">{error ? tr('加载失败') : tr('加载任务中…')}</option>
          ) : options.length === 0 ? (
            <option value="">{tr('主线任务（自动创建）')}</option>
          ) : options.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
        </select>
        <div style={{ display: 'flex', gap: 4, marginLeft: 'auto' }}>
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-primary"
            disabled={busy || !goal || !options || (!crossGoal && task?.id === point.taskId)}
            onClick={async () => {
              if (!goal) return;
              setError(null);
              try {
                await onConfirm(goal, task);
              } catch (err) {
                setError(tr('移动失败：{0}', getErrorMessage(err)));
              }
            }}
          >
            {tr('确认移动')}
          </button>
          <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost" disabled={busy} onClick={onCancel}>
            {tr('取消')}
          </button>
        </div>
      </div>
      {crossGoal && edgeCount > 0 && (
        <div style={{ marginTop: 6, color: 'var(--color-muted)' }}>
          {tr('跨目标移动将断开本目标内的 {0} 条依赖连线', edgeCount)}
        </div>
      )}
      {error && <div role="alert" style={{ marginTop: 6, color: 'var(--color-danger)' }}>{error}</div>}
    </div>
  );
}

// Replacing a long form can leave the details pane scrolled past the confirmation.
let saves = 0;

/** A draft of one saved text of the Point, kept by `reduceDraft`. `hide` is how the saved text reads in its box. */
function useDraft(text: string, at: string, hide?: typeof hideImageLinks) {
  const [draft, send] = useReducer((state: Draft<File>, event: DraftEvent<File>) => reduceDraft(state, event, hide),
    null, () => openDraft<File>(text, at, hide));
  // A saved text reaches the draft in the render that shows it: an effect, a moment later, would let typing slip in between.
  const [seen, setSeen] = useState({ text, at });
  if (seen.text !== text || seen.at !== at) {
    setSeen({ text, at });
    send({ type: 'server', text, at });
  }
  const latest = useRef(draft);
  latest.current = draft;
  const busy = useRef(false);
  /**
   * Runs a save and tells the draft how it went. False if it failed, else whether the text was typed in meanwhile.
   * `over`: the person chose to write over the newer saved text shown to them.
   * While one save waits no other is sent, and nothing is returned: two could be answered in either order.
   */
  const save = async (request: (at: string) => Promise<{ text: string; at: string } | undefined>, over = false) => {
    if (busy.current) return;
    busy.current = true;
    const id = ++saves;
    send({ type: 'save', id, over });
    // The save names the saved text the edit was made on. It names a newer one only when the person chose to write over it.
    const on = over ? latest.current.at : madeAt(latest.current);
    const saved = await request(on).catch(() => undefined).finally(() => { busy.current = false; });
    if (!saved) {
      send({ type: 'failed', id });
      return false;
    }
    const typed = !!latest.current.saving?.typed;
    send({ type: 'saved', id, ...saved });
    return { typed };
  };
  return [draft, send, save] as const;
}

/** Whether the saved text changed elsewhere under an edit, so that the person has to choose which of the two stays. */
const conflicted = (draft: Draft) => !draft.saving && !!draft.from;

/** The text saved elsewhere under an edit, and the choice: drop the edit for it, or write the edit over it. */
function DraftConflict({ draft, theirs, images, onDiscard, onOverwrite }: {
  draft: Draft; theirs: string; images?: React.ReactNode[]; onDiscard: () => void; onOverwrite: () => void;
}) {
  if (!conflicted(draft)) return null;
  return (
    <div className="tf-notice tf-draft-conflict" data-tone="warning" role="status">
      <strong>{tr('内容已在别处更新，你的草稿还没有保存。')}</strong>
      {theirs ? <Clamped text={theirs} quoted /> : <span>{tr('别处已清空这段内容。')}</span>}
      {/* The other text's images, so one swapped under the same label can be told apart before choosing. */}
      {!!images?.length && <div className="tf-pasted-images">{images}</div>}
      <div>
        <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost" onClick={onDiscard}>{tr('放弃我的草稿')}</button>
        <button type="button" className="tf-btn tf-btn-sm tf-btn-primary" onClick={onOverwrite}>{tr('用我的草稿覆盖')}</button>
      </div>
    </div>
  );
}

function revealSavedDecision(element: HTMLDivElement | null) {
  element?.parentElement?.scrollTo(0, 0);
}

/** The title, notices and buttons stay put, but a wheel over them still means "scroll this panel". */
function scrollPanel(e: React.WheelEvent<HTMLElement>) {
  const target = e.target as HTMLElement;
  if (target.closest('.tf-drawer-body, .tf-session')) return;
  const own = target.closest('textarea, .tf-point-decision, .tf-decisions-text');
  if (own && own.scrollHeight > own.clientHeight) return;
  e.currentTarget.querySelector('.tf-drawer-body, .tf-session')?.scrollBy(0, e.deltaY);
}

const RUN_PROMPT_CACHE_LIMIT = 128;
const runPromptCache = new Map<string, string>();
const inFlightRunPrompts = new Map<string, Promise<string>>();

function getCachedRunPrompt(runId: string): string | undefined {
  const value = runPromptCache.get(runId);
  if (value === undefined) return undefined;
  runPromptCache.delete(runId);
  runPromptCache.set(runId, value);
  return value;
}

function setCachedRunPrompt(runId: string, prompt: string): void {
  if (runPromptCache.has(runId)) runPromptCache.delete(runId);
  runPromptCache.set(runId, prompt);
  while (runPromptCache.size > RUN_PROMPT_CACHE_LIMIT) {
    const oldest = runPromptCache.keys().next().value;
    if (oldest === undefined) break;
    runPromptCache.delete(oldest);
  }
}

function loadRunCompiledPrompt(runId: string): Promise<string> {
  const cached = getCachedRunPrompt(runId);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = inFlightRunPrompts.get(runId);
  if (existing) return existing;
  const req = fetchRun(runId)
    .then(({ run }) => {
      setCachedRunPrompt(runId, run.compiledPrompt);
      return run.compiledPrompt;
    })
    .finally(() => {
      inFlightRunPrompts.delete(runId);
    });
  inFlightRunPrompts.set(runId, req);
  return req;
}

function useRunCompiledPrompt(run: RunSummary | undefined, enabled: boolean) {
  const inline = run?.compiledPrompt;
  const runId = run?.id;
  if (runId && inline !== undefined && !runPromptCache.has(runId)) {
    setCachedRunPrompt(runId, inline);
  }
  const cached = inline !== undefined ? inline : (runId ? getCachedRunPrompt(runId) : undefined);
  const [loaded, setLoaded] = useState<{ runId: string; text: string } | null>(null);
  const [error, setError] = useState<{ runId: string; message: string } | null>(null);
  const [loading, setLoading] = useState(false);

  const text = cached !== undefined ? cached : (loaded && loaded.runId === runId ? loaded.text : undefined);
  const activeError = error && error.runId === runId ? error.message : null;

  useEffect(() => {
    if (!enabled || !runId || cached !== undefined) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void loadRunCompiledPrompt(runId).then(
      value => {
        if (cancelled) return;
        setLoaded({ runId, text: value });
        setLoading(false);
      },
      err => {
        if (cancelled) return;
        setError({ runId, message: getErrorMessage(err) });
        setLoading(false);
      },
    );
    return () => { cancelled = true; };
  }, [enabled, runId, cached]);

  return { text, loading: loading && text === undefined, error: activeError };
}

function PromptText({ label, text, run }: { label: string; text?: string; run?: RunSummary }) {
  const [open, setOpen] = useState(false);
  const lazy = useRunCompiledPrompt(run, open && text === undefined);
  const content = text ?? lazy.text;
  return (
    <details className="tf-context-prompt" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary><ChevronRight size={14} aria-hidden="true" />{label}</summary>
      {content !== undefined ? (
        <pre className="tf-mono">{content}</pre>
      ) : lazy.error ? (
        <div role="alert">{tr('加载失败')}：{lazy.error}</div>
      ) : (
        <span role="status">{tr('正在加载 Prompt…')}</span>
      )}
    </details>
  );
}

function isErrorEvent(event: SessionEvent) {
  return event.kind === 'error' || event.status === 'error';
}

function RunTelemetry({ run, sessionEvents }: {
  run: RunSummary;
  sessionEvents?: SessionEvent[];
}) {
  const { inputTokens, outputTokens, cachedInputTokens, contextTokens, contextWindow, ttftMs, durationMs, costUsd } = run.usage ?? {};
  const comparable = cachedInputTokens != null && inputTokens != null &&
    cachedInputTokens >= 0 && cachedInputTokens <= inputTokens;
  const rate = comparable && inputTokens > 0
    ? ((cachedInputTokens / inputTokens) * 100).toFixed(1) + '%'
    : null;
  const contextText = contextTokens !== undefined
    ? contextWindow !== undefined && contextWindow > 0
      ? `${formatCompactTokens(contextTokens)} / ${formatCompactTokens(contextWindow)} (${((contextTokens / contextWindow) * 100).toFixed(1)}%)`
      : contextTokens.toLocaleString()
    : null;
  const contextTitle = contextTokens !== undefined
    ? contextWindow !== undefined && contextWindow > 0
      ? tr('{0} / {1} Token', contextTokens.toLocaleString(), contextWindow.toLocaleString())
      : tr('{0} Token', contextTokens.toLocaleString())
    : undefined;
  const { calls, errors } = useMemo(() => {
    let calls = 0, errors = 0;
    for (const event of sessionEvents ?? []) {
      if (event.kind === 'tool_call') calls++;
      if (isErrorEvent(event)) errors++;
    }
    return { calls, errors };
  }, [sessionEvents]);
  return (
    <div className="tf-run-telemetry tf-tabular">
      <dl>
        <div><dt>{tr('输入 / 输出')}</dt><dd>{inputTokens?.toLocaleString() ?? '—'} / {outputTokens?.toLocaleString() ?? '—'}</dd></div>
        <div><dt title={rate ? tr('缓存命中率 = 缓存输入 Token / 总输入 Token') : tr('仅当缓存读取量是输入量的一部分时计算命中率')}>
          {rate ? tr('缓存命中') : tr('缓存读取')}</dt><dd>{cachedInputTokens?.toLocaleString() ?? '—'}{rate && ` (${rate})`}</dd></div>
        {comparable && (
          <div><dt title={tr('总输入 Token − 缓存命中 Token')}>{tr('新增未命中')}</dt><dd>{(inputTokens - cachedInputTokens).toLocaleString()}</dd></div>
        )}
        <div><dt title={tr('首个 Token 延迟')}>TTFT</dt><dd>{formatDuration(ttftMs)}</dd></div>
        <div><dt>{tr('耗时')}</dt><dd>{formatDuration(durationMs)}</dd></div>
        {contextText !== null && (
          <div>
            <dt title={tr('最近一次主线程模型请求的输入 Token（当前上下文水位）')}>{tr('上下文')}</dt>
            <dd title={contextTitle}>{contextText}</dd>
          </div>
        )}
        {run.usage?.reasoningTokens !== undefined && <div><dt>{tr('推理')}</dt><dd>{run.usage.reasoningTokens.toLocaleString()}</dd></div>}
        {costUsd !== undefined && <div><dt title={tr(COST_NOTE)}>{tr('费用')}</dt><dd>{formatCost(costUsd)}</dd></div>}
      </dl>
      {run.usage?.partial && <span>{tr('用量不完整')}</span>}
      {zeroOutput(run) && <strong className="tf-zero-output">{tr('有输入但输出为零')}</strong>}
      {calls > 0 && (
        <span title={tr('仅统计当前已加载的时间线事件')}>{tr('工具')} <b>{calls}</b> {tr('次')}</span>
      )}
      {errors > 0 && (
        <span title={tr('仅统计当前已加载的时间线事件')}>{tr('报错')} <b>{errors}</b> {tr('次')}</span>
      )}
    </div>
  );
}

function SessionPanel({
  point, paused, runs, selectedRunId, setSelectedRunId, runningId, liveEventTick, liveStream,
  crossReads, pointsById, scope, onScopeChange, onNavigatePoint,
}: Pick<PointDrawerProps, 'point' | 'liveEventTick' | 'liveStream' | 'crossReads' | 'onNavigatePoint'> & {
  paused: boolean;
  runs: RunSummary[];
  selectedRunId: string;
  setSelectedRunId: (id: string) => void;
  runningId: string | null;
  pointsById: Map<string, Point>;
  scope: TimelineScope;
  onScopeChange: (scope: TimelineScope) => void;
}) {
  const replies = scope === 'replies';
  const runIndex = !replies && selectedRunId ? runs.findIndex(r => r.id === selectedRunId) : 0;
  const run = runs[runIndex];
  const isSelfResume = run && (run.sessionStrategy === 'resume_self' ||
    (run.sessionStrategy == null && run.mode === 'resume'));
  const priorRun = isSelfResume && run.nativeSessionId
    ? runs.find((candidate, index) => index > runIndex && candidate.nativeSessionId === run.nativeSessionId)
    : undefined;
  const resumeLabel = priorRun && run.nativeSessionId
    ? tr('延续自{0} {1} · 同一会话 {2}…', priorRun.status === 'interrupted' ? tr('中断运行') : tr('前序运行'), priorRun.id, run.nativeSessionId.slice(0, 8))
    : undefined;
  const [searchQuery, setSearchQuery] = useState('');
  const [query, setQuery] = useState('');
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [follow, setFollow] = useState(true);
  const viewport = useRef<HTMLDivElement>(null);
  const lastScrollTop = useRef(0);
  // Replies always open at the latest turn's start; other scopes keep their place.
  const positionedRun = useRef(scope === 'replies' ? undefined : run?.id);
  const live = run?.id === runningId;
  const [openTurns, setOpenTurns] = useState<ReadonlySet<string>>(() => new Set());
  const toggleTurn = (id: string, open: boolean) => setOpenTurns(prev => {
    const next = new Set(prev);
    if (open) next.add(id); else next.delete(id);
    return next;
  });
  // Turns start folded. A running turn opens once, so folding it by hand sticks.
  // Decided while rendering: a folded first paint would be positioned as a short page.
  const [autoOpened, setAutoOpened] = useState<string | null>(null);
  if (runningId && runningId !== autoOpened) {
    setAutoOpened(runningId);
    toggleTurn(runningId, true);
  }
  // When a new turn starts, the one before it folds, or its replies could load late and push the new turn out of view.
  const [latestId, setLatestId] = useState(runs[0]?.id);
  if (runs[0]?.id !== latestId) {
    setLatestId(runs[0]?.id);
    if (latestId) toggleTurn(latestId, false);
  }
  // A folded turn reads nothing until it is opened, as earlier turns do.
  const timeline = useSessionTimeline(
    point.id, run?.id, scope, query, refresh + (run?.id === runs[0]?.id ? liveEventTick : 0),
    paused || (replies && !!run && !openTurns.has(run.id)),
  );

  function selectRun(id: string) {
    positionedRun.current = id || runs[0]?.id;
    setFollow(false);
    if (viewport.current) viewport.current.scrollTop = 0;
    setSelectedRunId(id);
  }

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(searchQuery.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    setCopiedCmd(false);
  }, [run?.id]);

  // A search with every turn folded would find nothing, so it opens the latest turn and shows it from its start.
  useEffect(() => {
    if (!query || !replies || !runs[0] || runs.some(r => openTurns.has(r.id))) return;
    toggleTurn(runs[0].id, true);
    positionedRun.current = undefined;
  }, [query, replies]);

  const stream = useSyncExternalStore(liveStream.subscribe, liveStream.getSnapshot);
  const current = stream?.runId === run?.id && run === runs[0] ? stream : null;
  const pending = current?.pending;
  const savedText = pending && (live || timeline.view) &&
    pending.index > (timeline.view?.events.at(-1)?.index ?? -1) ? pending.text : '';
  const liveText = savedText + (live && current ? current.text : '');
  const showLiveText = !query && !!liveText;
  const count = timeline.view?.events.length ?? 0;
  const importedRun = run?.model === 'native' && run.sessionStrategy == null;
  const latestPrompt = useRunCompiledPrompt(run, Boolean(replies && run && !importedRun && !run.answer && !query));
  const hasLatestPrompt = Boolean(run && !importedRun && (run.answer?.text || latestPrompt.text));
  useLayoutEffect(() => {
    const panel = viewport.current;
    if (!panel) return;
    // SessionPanel remounts per Point. Align the next Run's first turn below the sticky tools once it loads.
    if (positionedRun.current !== run?.id) {
      // A finished search is placed whatever it found: replies, only the prompt, or nothing.
      if (!count && !showLiveText && !(replies && hasLatestPrompt && !query) && !(query && !timeline.loading)) return;
      const list = panel.querySelector(replies ? '.tf-turn[data-latest]' : '.tf-timeline');
      const tools = panel.querySelector('.tf-timeline-tools');
      if (!list || !tools) return;
      const top = panel.scrollTop + list.getBoundingClientRect().top
        - panel.getBoundingClientRect().top - tools.clientHeight;
      // A short first page can still be at the bottom until the reply arrives.
      if (!live || panel.scrollHeight - top - panel.clientHeight >= FOLLOW_DISTANCE) {
        positionedRun.current = run?.id;
        setFollow(false);
      }
      panel.scrollTop = top;
    } else if (live && follow && !query) {
      panel.scrollTop = panel.scrollHeight;
    }
  }, [run?.id, count, live, follow, query, showLiveText, liveText, replies, timeline.loading, hasLatestPrompt]);

  // Separate outgoing reads (this point read another) and incoming reads (another read this point)
  const { outgoingCrossReads, incomingCrossReads } = useMemo(() => {
    const outMap = new Map<string, CrossReadRecord>();
    const inMap = new Map<string, CrossReadRecord>();

    for (const cr of crossReads) {
      if (cr.callerPointId === point.id && cr.targetPointId !== point.id) {
        const prev = outMap.get(cr.targetPointId);
        if (!prev || cr.createdAt > prev.createdAt) {
          outMap.set(cr.targetPointId, cr);
        }
      } else if (cr.targetPointId === point.id && cr.callerPointId !== point.id) {
        const prev = inMap.get(cr.callerPointId);
        if (!prev || cr.createdAt > prev.createdAt) {
          inMap.set(cr.callerPointId, cr);
        }
      }
    }
    return {
      outgoingCrossReads: [...outMap.values()],
      incomingCrossReads: [...inMap.values()],
    };
  }, [crossReads, point.id]);

  const answered = useMemo(() => new Set(runs.map(r => r.answer?.runId)), [runs]);
  const resumeCliCmd = terminalResumeCommand(run);

  const handleCopyCmd = async () => {
    if (!resumeCliCmd) return;
    try {
      await navigator.clipboard.writeText(resumeCliCmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  const content = (
    <>
      <SessionTimeline
        timeline={timeline}
        pointId={point.id}
        scope={scope}
        query={query}
        live={live}
        streaming={showLiveText}
        run={run}
        pointsById={pointsById}
        onSwitchToIndex={() => { selectRun(''); onScopeChange('index'); }}
        onNavigatePoint={onNavigatePoint}
      />
      {showLiveText && (
        <div className="tf-live-text" aria-label={tr('正在输出')}>{liveText}</div>
      )}
    </>
  );

  return (
    <div
      className="tf-session"
      ref={viewport}
      onScroll={({ currentTarget: el }) => {
        const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_DISTANCE;
        if (!nearBottom) positionedRun.current = run?.id;
        // A shorter page can clamp scrollTop upward to the bottom without the reader scrolling down.
        if (!nearBottom || el.scrollTop <= 0) setFollow(false);
        else if (el.scrollTop > lastScrollTop.current) setFollow(true);
        lastScrollTop.current = el.scrollTop;
      }}
    >
      <details className="tf-session-card">
        <summary>
          {tr('L0 · 当前结论')} {point.status === 'done' && !live && <span className="tf-mono">v{point.version}</span>}
          <span className="tf-clamp-1">
            {point.conclusion ? markdownPreview(point.conclusion.summary) : tr('暂无已提交的结论')}
          </span>
        </summary>
        {point.conclusion && (
          <div className="tf-session-conclusion">
            <ConclusionContent pointId={point.id} conclusion={point.conclusion} />
          </div>
        )}
      </details>
      <div className="tf-session-heading">
        {/* Run History Switcher */}
        {!replies && runs.length > 0 && (
          <select
            className="tf-select tf-run-select"
            value={selectedRunId}
            onChange={(e) => selectRun(e.target.value)}
            aria-label={tr('选择运行记录')}
          >
            <option value="">{tr('最新运行 ({0} 次记录)', runs.length)}</option>
            {runs.map((r, idx) => (
              <option key={r.id} value={r.id}>
                #{runs.length - idx} · {getHarnessShortName(r.harness)} ·{' '}
                {r.status}
                {r.usage?.durationMs !== undefined
                  ? ` (${formatDuration(r.usage.durationMs)})`
                  : ''}
              </option>
            ))}
          </select>
        )}
        {!replies && priorRun && (
          <div className="tf-resume-anchor">
            <span className="tf-clamp-1" title={resumeLabel}>{resumeLabel}</span>
            <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost" onClick={() => selectRun(priorRun.id)}>
              <History size={16} aria-hidden="true" />
              {tr('查看前序轨迹')}
            </button>
          </div>
        )}
        {run && (
          <RunTelemetry
            run={run}
            sessionEvents={scope === 'replies' ? undefined : timeline.view?.events}
          />
        )}
      </div>
      {/* Cross-Session Read Jump Pills */}
      {(outgoingCrossReads.length > 0 || incomingCrossReads.length > 0) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <span
            style={{
              fontSize: 'var(--text-caption)',
              color: 'var(--color-muted)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <BookOpen size={12} />
            <span>{tr('跨读：')}</span>
          </span>
          {outgoingCrossReads.map((cr) => {
            const target = pointsById.get(cr.targetPointId);
            const targetTitle = cr.targetTitle || target?.title || cr.targetPointId;
            const lvlTag =
              cr.level === 'card'
                ? 'L0'
                : cr.level === 'index'
                  ? 'L1'
                  : 'L2';
            return (
              <button
                key={`out-${cr.id}`}
                type="button"
                className="tf-badge tf-badge-xread"
                style={{ cursor: 'pointer', maxWidth: '100%' }}
                onClick={() =>
                  onNavigatePoint(cr.targetPointId, 'session', true)
                }
                title={tr('查看 {0} 的 Session', targetTitle)}
              >
                <span>{target ? getHarnessShortName(target.harness) : tr('读')}</span>
                <span className="tf-clamp-1" style={{ maxWidth: 240 }}>
                  {targetTitle}
                </span>
                <span className="tf-mono">{lvlTag}</span>
                <ArrowRight size={11} />
              </button>
            );
          })}
          {incomingCrossReads.map((cr) => {
            const callerTitle =
              pointsById.get(cr.callerPointId)?.title || cr.callerPointId;
            return (
              <button
                key={`in-${cr.id}`}
                type="button"
                className="tf-badge"
                style={{ cursor: 'pointer' }}
                onClick={() =>
                  onNavigatePoint(cr.callerPointId, 'session', true)
                }
                title={tr('被 {0} 跨 Session 读取，点击跳转', callerTitle)}
              >
                <span>{tr('被读')}</span>
                <span className="tf-clamp-1" style={{ maxWidth: 160 }}>
                  {callerTitle}
                </span>
                <ArrowRight size={11} />
              </button>
            );
          })}
        </div>
      )}

      {/* Native CLI Resume Command Copy Bar */}
      {run && resumeCliCmd && (
        <div className="tf-resume-command">
          <span className="tf-resume-command-label">
            <span className="tf-resume-command-icon"><Terminal size={16} aria-hidden="true" /></span>
            <strong>{tr('终端续接')}</strong>
            <span>{getHarnessShortName(run.harness)} #{runs.length - runIndex}</span>
          </span>
          <code>{resumeCliCmd}</code>
          <button type="button" className="tf-btn" onClick={() => void handleCopyCmd()}>
            {copiedCmd ? <Check size={16} /> : <Copy size={16} />}
            <span>{copiedCmd ? tr('已复制') : tr('复制')}</span>
          </button>
        </div>
      )}

      <div className="tf-timeline-tools">
        <div className="tf-tabs tf-scope" role="group" aria-label={tr('时间线范围')}>
          {TIMELINE_SCOPES.map(item => (
            <button
              key={item.id}
              type="button"
              aria-pressed={scope === item.id}
              data-active={scope === item.id}
              onClick={() => {
                if (item.id !== scope && item.id === 'replies') {
                  // Position at the latest turn instead of jumping to the top.
                  positionedRun.current = undefined;
                  setSelectedRunId('');
                } else if (item.id !== scope && replies) selectRun('');
                onScopeChange(item.id);
              }}
            >
              {tr(item.label)}
            </button>
          ))}
        </div>
        <label className="tf-timeline-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            className="tf-input"
            placeholder={replies ? tr('搜已展开轮次') : tr('搜索文字、工具或路径')}
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            aria-label={replies ? tr('搜已展开轮次') : tr('搜索 Session 事件')}
          />
        </label>
        <button type="button" className="tf-btn" onClick={() => setRefresh(n => n + 1)} aria-label={tr('刷新轨迹')}>
          <RefreshCw size={16} />
          <span>{tr('刷新')}</span>
        </button>
        {live && !query && !follow && (
          <button
            type="button" className="tf-btn tf-btn-sm"
            // A turn folded by hand has to open again to be followed.
            onClick={() => { if (run) toggleTurn(run.id, true); setFollow(true); }}
          >
            <ArrowDown size={11} />{tr('跟随最新')}
          </button>
        )}
      </div>
      {replies && runs.slice(1).reverse().map((past, index) => (
        <PastTurn
          key={past.id} run={past} number={index + 1} answered={answered.has(past.id)}
          query={query} refresh={refresh} deleting={paused}
          pointsById={pointsById} onNavigatePoint={onNavigatePoint}
          open={openTurns.has(past.id)}
          onToggle={open => {
            if (open) setFollow(false);
            toggleTurn(past.id, open);
          }}
          onSwitchToIndex={() => { selectRun(past.id); onScopeChange('index'); }}
        />
      ))}
      {replies && run ? (
        <section key={run.id} className="tf-turn" data-latest="">
          <button
            type="button" className="tf-turn-head" aria-expanded={openTurns.has(run.id)}
            onClick={() => {
              // An opened turn is shown from its start, as a search places it.
              if (!openTurns.has(run.id)) positionedRun.current = undefined;
              toggleTurn(run.id, !openTurns.has(run.id));
            }}
          >
            <ChevronRight size={14} aria-hidden="true" />
            <TurnHeading run={run} number={runs.length} waiting={point.pendingQuestion?.runId === run.id} />
          </button>
          {openTurns.has(run.id) && content}
        </section>
      ) : content}
    </div>
  );
}

function eventHeading(event: SessionEvent) {
  const key = event.contextCompacted ? '压缩' : EVENT_KIND_LABEL[event.kind];
  const label = tr(key);
  const title = event.kind === 'cross_read' || event.kind === 'graph_op'
    ? diagnostic(event.title) : event.title;
  return { label, title: [title, event.toolName].find(text => text && text !== label && text !== key) };
}

function useSessionTimeline(
  pointId: string, runId: string | undefined, scope: TimelineScope, query: string, refresh: number, paused = false,
) {
  const key = JSON.stringify([pointId, runId, scope, query]);
  const [view, setView] = useState<SessionView | null>(null);
  const [pageStart, setPageStart] = useState({ key, from: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  if (pageStart.key !== key) {
    setPageStart({ key, from: 0 });
    setView(null);
    setLoading(true);
    setError(null);
  }

  useEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    const { from } = pageStart;
    setLoading(true);
    setError(null);
    const level = scope === 'index' ? 'index' : 'slice';
    const kinds = scope === 'replies' ? REPLY_KINDS : undefined;
    const previewChars = scope === 'replies' ? REPLY_PREVIEW_CHARS : 240;
    void fetchPointSession(pointId, {
      level, kinds, runId, query, from, limit: SESSION_PAGE_LIMIT, previewChars,
      signal: controller.signal,
    }).then(page => {
      if (controller.signal.aborted) return;
      // Logs are append-only. Refresh the current page without dropping earlier pages.
      setView(prev => from && prev
        ? { ...page, events: [...prev.events.slice(0, from), ...page.events] }
        : page);
    }).catch(err => {
      if (!controller.signal.aborted) setError(getErrorMessage(err));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => { controller.abort(); };
  }, [pointId, runId, scope, query, pageStart, refresh, paused]);

  return { view, loading, error, loadMore: () => setPageStart({ key, from: view?.events.length ?? 0 }) };
}

async function fetchFullSessionEvent(
  pointId: string, runId: string | null, event: SessionEvent, includeRaw: boolean,
): Promise<SessionEvent> {
  const page = await fetchPointSession(pointId, {
    level: 'slice', runId: runId ?? undefined, eventIndex: event.index, includeRaw,
    maxChars: Math.max(200_000, event.originalLength ?? event.text.length),
  });
  const full = page.events[0];
  if (page.runId !== runId || full?.index !== event.index || full.truncated) {
    throw new Error(tr('未能读取该事件的完整内容'));
  }
  return full;
}

const TurnTime = memo(function TurnTime({ iso }: { iso: string }) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  const today = date.toDateString() === new Date().toDateString();
  return (
    <time dateTime={iso} title={date.toLocaleString()}>
      {!today && date.toLocaleDateString() + ' '}{date.toTimeString().slice(0, 5)}
    </time>
  );
});

const runLabels: Record<RunSummary['status'], Message> = {
  running: '运行中', done: '已完成', failed: '失败', stopped: '已停止', interrupted: '已中断',
};

function TurnHeading({ run, number, answered, waiting }: {
  run: RunSummary; number: number; answered?: boolean; waiting?: boolean;
}) {
  return (
    <>
      <strong>{tr('第 {0} 轮', number)}</strong>
      {(waiting || (run.status !== 'done' && !answered)) && (
        <span data-status={waiting ? 'waiting' : run.status}>{tr(waiting ? '等你回答' : runLabels[run.status])}</span>
      )}
      <span className="tf-meta">
        {run.usage?.durationMs != null && formatDuration(run.usage.durationMs) + ' · '}<TurnTime iso={run.startedAt} />
      </span>
    </>
  );
}

function PastTurn({ run, number, answered, query, refresh, deleting, open, onToggle, ...props }: {
  run: RunSummary; number: number; answered: boolean; refresh: number; deleting: boolean;
  open: boolean; onToggle: (open: boolean) => void;
} & Pick<React.ComponentProps<typeof SessionTimeline>, 'query' | 'pointsById' | 'onNavigatePoint' | 'onSwitchToIndex'>) {
  const timeline = useSessionTimeline(run.pointId, run.id, 'replies', query, refresh, deleting || !open);
  return (
    <section className="tf-turn">
      <button type="button" className="tf-turn-head" aria-expanded={open} onClick={() => onToggle(!open)}>
        <ChevronRight size={14} aria-hidden="true" />
        <TurnHeading run={run} number={number} answered={answered} />
      </button>
      {open && (
        <SessionTimeline {...props} timeline={timeline} pointId={run.pointId} scope="replies"
          run={run} live={false} query={query} />
      )}
    </section>
  );
}

function TurnPrompt({ run, compiledPrompt }: { run: RunSummary; compiledPrompt?: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const preview = useRef<HTMLDivElement>(null);
  const lazy = useRunCompiledPrompt(run, Boolean(run.answer && detailsOpen && compiledPrompt === undefined));
  const fullPrompt = compiledPrompt ?? lazy.text;
  const text = run.answer?.text ?? fullPrompt ?? '';
  useLayoutEffect(() => {
    const el = preview.current;
    if (!el || expanded) return;
    const observer = new ResizeObserver(() => setOverflows(el.scrollHeight > el.clientHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, text]);
  return (
    <article className="tf-reply-card" data-role="user">
      <header className="tf-reply-header">
        <strong>{tr(run.answer ? '你' : '提示')}</strong>
        <span className="tf-meta"><TurnTime iso={run.startedAt} /></span>
      </header>
      <div className="tf-reply-body">
        <div ref={preview} className="tf-reply-user-text" data-clamped={!expanded}>
          {run.answer && text.match(ATTACHMENT_URL) ? <MarkdownView pointId={run.pointId} text={text} /> : text}
        </div>
        {overflows && (
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {tr(expanded ? '收起' : '展开全文')}
          </button>
        )}
        {run.answer && (
          <details onToggle={(e) => setDetailsOpen(e.currentTarget.open)}>
            <summary>{tr('查看发送的完整提示')}</summary>
            {fullPrompt !== undefined ? (
              <div className="tf-reply-user-text">{fullPrompt}</div>
            ) : lazy.error ? (
              <div role="alert">{tr('加载失败')}：{lazy.error}</div>
            ) : (
              <span role="status">{tr('正在加载 Prompt…')}</span>
            )}
          </details>
        )}
      </div>
    </article>
  );
}

function SessionTimeline({
  timeline, pointId, scope, query, live, streaming, run, pointsById, onSwitchToIndex, onNavigatePoint,
}: {
  timeline: ReturnType<typeof useSessionTimeline>;
  pointId: string;
  scope: TimelineScope;
  query: string;
  live: boolean;
  /** Live text is already showing below, so the timeline is not empty. */
  streaming?: boolean;
  run?: RunSummary;
  pointsById: Map<string, Point>;
  onSwitchToIndex: () => void;
  onNavigatePoint: PointDrawerProps['onNavigatePoint'];
}) {
  const { view, loading, error, loadMore } = timeline;
  const count = view?.events.length ?? 0;
  const remaining = (view?.totalEvents ?? 0) - count;
  const repliesMode = scope === 'replies';
  // Native imports already contain the original conversation, including its first user message.
  const imported = run?.model === 'native' && run.sessionStrategy == null;
  const needsPrompt = Boolean(repliesMode && run && !imported && (!run.answer || !!query));
  const promptState = useRunCompiledPrompt(run, needsPrompt);
  const compiledPrompt = promptState.text;
  const hasPromptContent = Boolean(run?.answer?.text || compiledPrompt);
  const showPrompt = repliesMode && run && !imported && hasPromptContent &&
    (!query || [run.answer?.text, compiledPrompt].some(t => t?.toLowerCase().includes(query.toLowerCase())));
  const events = view?.events ?? [];
  const echo = showPrompt && events[0]?.promptEcho;

  return (
    <div className="tf-timeline" aria-busy={loading}>
      {showPrompt && <TurnPrompt run={run} compiledPrompt={compiledPrompt} />}
      {error && <div role="alert">{tr('读取时间线失败：')}{error}</div>}
      {!view && loading && <span role="status">{tr('正在加载时间线…')}</span>}
      {view && count === (echo ? 1 : 0) && !error && !streaming && !(showPrompt && query) && (
        repliesMode ? (
          <div className="tf-reply-empty">
            <span>
              {query
                ? tr('未找到匹配「{0}」的回复。', query)
                : live
                  ? tr('正在执行中，尚未输出文本回复…')
                  : run?.status === 'failed'
                    ? tr('本次运行失败，未产生文本回复。')
                    : tr('本次运行暂无文本回复。')}
            </span>
            {!query && (
              <button type="button" className="tf-btn tf-btn-sm" onClick={onSwitchToIndex}>
                {tr('查看关键步骤')}
              </button>
            )}
          </div>
        ) : (
          <div className="tf-reply-empty">
            <span>{query ? tr('未找到匹配「{0}」的事件。', query) : tr('暂无运行事件。')}</span>
          </div>
        )
      )}
      {view && count > 0 && (
        <>
          {!repliesMode && <div className="tf-tabular">{tr('已展示')} {count} / {view.totalEvents} {tr('条事件')}</div>}
          {events.map((event, index) => echo && !index ? null : (
            repliesMode ? (
              <SessionReplyCard
                agent={run && getHarnessShortName(run.harness)}
                key={event.index}
                event={event}
                pointId={pointId}
                runId={view.runId}
              />
            ) : (
              <SessionEventRow
                key={event.index}
                event={event}
                pointId={pointId}
                runId={view.runId}
                targetPointTitle={event.targetPointId ? pointsById.get(event.targetPointId)?.title : undefined}
                onJumpTarget={id => onNavigatePoint(id, event.kind === 'graph_op' ? 'overview' : 'session', true)}
              />
            )
          ))}
          {remaining > 0 && (
            <button
              type="button"
              className="tf-btn"
              disabled={loading}
              onClick={loadMore}
            >
              {loading && <Loader2 size={14} className="animate-spin" />}
              {remaining <= SESSION_PAGE_LIMIT ? tr('加载全部') : tr('加载更多')}{tr('（剩余 {0} 条）', remaining)}
            </button>
          )}
        </>
      )}
    </div>
  );
}

function SessionReplyCard({
  event, pointId, runId, agent,
}: {
  agent?: string;
  event: SessionEvent;
  pointId: string;
  runId: string | null;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [detail, setDetail] = useState<SessionEvent | null>(null);
  const [rawRequested, setRawRequested] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = detail ?? event;
  const isUser = event.kind === 'user';

  const loadDetail = async (includeRaw: boolean) => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const full = await fetchFullSessionEvent(pointId, runId, event, includeRaw);
      setDetail(full);
      setRawRequested(includeRaw);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className="tf-reply-card" data-role={isUser ? 'user' : 'assistant'}>
      <header className="tf-reply-header">
        <strong>{isUser ? tr('你') : agent ?? tr('回复')}</strong>
        <span className="tf-meta">#{event.index} · <TurnTime iso={event.timestamp} /></span>
        <div className="tf-reply-meta">
          <button
            type="button"
            className="tf-btn tf-btn-sm tf-btn-ghost"
            aria-pressed={showRaw}
            disabled={loading}
            onClick={() => {
              setShowRaw(!showRaw);
              setError(null);
              if (!showRaw && current.raw === undefined && !rawRequested) void loadDetail(true);
            }}
          >
            {showRaw ? tr('返回正文') : tr('原始 JSON')}
          </button>
        </div>
      </header>
      <div className="tf-reply-body">
        {loading && <span role="status">{tr('正在读取完整内容…')}</span>}
        {error && (
          <div role="alert">
            {error}{' '}
            <button type="button" className="tf-btn tf-btn-sm" onClick={() => void loadDetail(showRaw)}>
              {tr('重试')}
            </button>
          </div>
        )}
        {showRaw ? (
          !loading && !error && <pre className="tf-raw">{JSON.stringify(current, null, 2)}</pre>
        ) : isUser ? (
          <div className="tf-reply-user-text">{current.text}</div>
        ) : (
          <MarkdownView pointId={pointId} text={current.text} />
        )}
        {!showRaw && current.truncated && !loading && (
          <div className="tf-reply-more">
            <button
              type="button"
              className="tf-btn tf-btn-sm"
              onClick={() => void loadDetail(false)}
            >
              {tr('展开全文')}{current.originalLength ? tr('（共 {0} 字）', current.originalLength.toLocaleString()) : ''}
            </button>
          </div>
        )}
      </div>
    </article>
  );
}

function SessionEventRow({
  event, pointId, runId, targetPointTitle, onJumpTarget,
}: {
  event: SessionEvent;
  pointId: string;
  runId: string | null;
  targetPointTitle?: string;
  onJumpTarget: (pointId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [detail, setDetail] = useState<SessionEvent | null>(null);
  const [rawRequested, setRawRequested] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = detail ?? event;
  const isError = isErrorEvent(event);
  const isCrossRead = event.kind === 'cross_read';
  const badgeClass = event.contextCompacted ? 'tf-badge-needs_human'
    : isError ? 'tf-badge-failed' : isCrossRead ? 'tf-badge-xread' : '';
  const preview = event.text;
  const { label, title } = eventHeading(event);

  const loadDetail = async (includeRaw: boolean) => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const full = await fetchFullSessionEvent(pointId, runId, event, includeRaw);
      setDetail(full);
      setRawRequested(includeRaw);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const toggle = (open: boolean) => {
    setExpanded(open);
    if (!open) {
      setShowRaw(false);
      setError(null);
    } else if (current.truncated) {
      void loadDetail(false);
    }
  };

  return (
    <details
      className="tf-event"
      data-tone={isError ? 'error' : isCrossRead ? 'cross-read' : undefined}
      onToggle={e => toggle(e.currentTarget.open)}
    >
      <summary className="tf-event-row">
        <ChevronRight size={14} aria-hidden="true" />
        <span className="tf-tabular">#{event.index}</span>
        <span className={`tf-badge ${badgeClass}`}>{label}</span>
        <span className="tf-clamp-1" title={title}>
          {title && <strong>{title}</strong>}
          {!expanded && preview && preview !== title && (
            <> {event.kind === 'message' ? <MessagePreview text={preview} truncated={event.truncated} /> : preview}</>
          )}
        </span>
        <time dateTime={event.timestamp}>{formatRelativeTime(event.timestamp)}</time>
      </summary>
      {expanded && (
        <div className="tf-event-body">
          <div className="tf-event-actions">
            {event.targetPointId && targetPointTitle && (
              <button
                type="button"
                className="tf-badge tf-badge-xread"
                title={targetPointTitle}
                onClick={() => onJumpTarget(event.targetPointId!)}
              >
                {event.kind === 'graph_op' ? <GitFork size={11} /> : <BookOpen size={11} />}
                <span className="tf-clamp-1">{tr('跳转到')} {targetPointTitle}</span>
                <ArrowRight size={11} />
              </button>
            )}
            <button
              type="button"
              className="tf-btn tf-btn-sm"
              aria-pressed={showRaw}
              disabled={loading}
              onClick={() => {
                setShowRaw(!showRaw);
                setError(null);
                if (!showRaw && current.raw === undefined && !rawRequested) void loadDetail(true);
              }}
            >
              {showRaw ? tr('返回正文') : tr('原始 JSON')}
            </button>
          </div>
          {loading && <span role="status">{tr('正在读取完整事件…')}</span>}
          {error && (
            <div role="alert">
              {error} <button type="button" className="tf-btn tf-btn-sm" onClick={() => void loadDetail(showRaw)}>{tr('重试')}</button>
            </div>
          )}
          {showRaw ? (
            !loading && !error && <pre className="tf-raw">{JSON.stringify(current, null, 2)}</pre>
          ) : event.kind === 'message' && !isError ? (
            <MarkdownView pointId={pointId} text={current.text} />
          ) : (
            <pre>{current.text}</pre>
          )}
        </div>
      )}
    </details>
  );
}
