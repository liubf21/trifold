import { isActiveHumanGate } from '../../shared/human-gate.ts';
import { displayTasks, goalDescription, goalLabel, showEnglishStarter, starterPoint } from './lib/starter.ts';
import { useNavigation } from './lib/navigation.ts';
import { language, languagePreference, subscribeLanguage, tr } from './lib/i18n.ts';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, useLayoutEffect } from 'react';
import {
  AlertCircle,
  ChartNoAxesColumn,
  Inbox,
  List,
  Loader2,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  SlidersHorizontal,
  Workflow,
  X,
} from 'lucide-react';
import type { UpdateGoalInput, UpdateTaskInput } from '../../shared/interfaces.ts';
import {
  type Goal,
  type GoalGraphSnapshot,
  type GoalRemoteConfig,
  type HarnessKind,
  type GraphPatchOp,
  type PlanResult,
  type Point,
  type PointConclusion,
  type ReasoningEffort,
  type SessionEvent,
  type Task,
  type TrifoldSseEvent,
} from '../../shared/types.ts';
import {
  answerPoint,
  ApiError,
  applyGoalPatch,
  previewGoalPatch,
  commitOrganizedGoals,
  createEdge,
  createGoal,
  createPoint,
  createTask,
  deleteEdge,
  deleteGoal,
  deletePoint,
  deleteTask,
  fetchGoalGraph,
  fetchGoals,
  fetchHealth,
  forkPoint,
  getErrorMessage,
  importNativeSession,
  importRemoteSession,
  movePoint,
  moveTask,
  pickDirectory,
  planGoal,
  runPoint,
  runReadyPoints,
  stopPoint,
  updateGoal,
  updatePoint,
  updateSettings,
  updateTask,
  useTrifoldEvents,
  type HealthResponse,
  type SettingsPatch,
} from './lib/api.ts';
import { TaskArchive } from './components/TaskArchive.tsx';
import { getReadyPoints, stoppedByPerson } from '../../shared/ready-points.ts';
import { confirmAction } from './lib/confirm.ts';
import { directInputs, projectTasks, getHarnessShortName, harnessStatusLabel, isPointLive } from './lib/layout.ts';
import {
  autoExpandForPoint,
  expandNodeForChild,
  getDefaultGraphFold,
  loadGoalFoldState,
  resolveGraphFold,
  saveGoalFoldState,
  subscribeDefaultGraphFold,
  toggleTaskFold,
  type GoalFoldState,
} from './lib/graph-fold.ts';
import { GoalModal } from './components/GoalModal.tsx';
import { MoveTaskModal } from './components/MoveTaskModal.tsx';
import { PathField } from './components/PathField.tsx';
import { Sidebar, TrifoldLogo } from './components/Sidebar.tsx';
import { shortPath } from './lib/path.ts';
import { CommandBar, RunActions, createPlanDrafts, runLimit } from './components/CommandBar.tsx';
import type { AnswerPoint } from './components/DecisionForm.tsx';
import { GraphCanvas, type SavedViewport } from './components/GraphCanvas.tsx';
import { GlobalInbox, type DecisionScope } from './components/GlobalInbox.tsx';
import { InboxView } from './components/InboxView.tsx';
import { ListView } from './components/ListView.tsx';
import { UsagePanel, useUsageLedger } from './components/UsagePanel.tsx';
import { PointDrawer, type LiveStream } from './components/PointDrawer.tsx';
import { RemoteFiles } from './components/PointFile.tsx';
import { RunProgressProvider } from './components/RunProgress.tsx';
import { ImportSessionModal, type ImportMode, type ImportSelection } from './components/ImportSessionModal.tsx';
import {
  CreatePointModal,
  createInitialPointDraft,
  hasUnsavedCreateDraft,
  type CreatePointDraft,
} from './components/CreatePointModal.tsx';
import { SettingsModal, type SettingsTab } from './components/SettingsModal.tsx';
import { keptOps, previewGraph, withTempIds, type RemovedItems } from './lib/plan-preview.ts';
import { PlanReview } from './components/PlanReview.tsx';

interface ToastItem {
  id: number;
  tone: 'info' | 'warning' | 'error';
  message: string;
}

const STORAGE_THEME_KEY = 'trifold-theme';

const compactDesktop = matchMedia('(1200px <= width < 1440px)');

function subscribeCompactDesktop(notify: () => void) {
  compactDesktop.addEventListener('change', notify);
  return () => compactDesktop.removeEventListener('change', notify);
}

export function App() {
  const locale = useSyncExternalStore(subscribeLanguage, language);
  // "Follow the browser" and the language it resolves to look the same above; the selectors still differ.
  useSyncExternalStore(subscribeLanguage, languagePreference);
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem(STORAGE_THEME_KEY) === 'dark'
        ? 'dark'
        : 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    if (theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    try {
      localStorage.setItem(STORAGE_THEME_KEY, theme);
    } catch {
      // Ignore storage failures
    }
  }, [theme]);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [refreshingHealth, setRefreshingHealth] = useState(true);
  const healthQueueRef = useRef<Promise<void>>(Promise.resolve());
  const healthRefreshSeqRef = useRef(0);

  const [goals, setGoals] = useState<Goal[]>([]);
  const [goalsStatus, setGoalsStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const { route, navigate } = useNavigation();
  const selectedGoal = goals.find(g => g.id === route.goal) ?? goals.find(g => !g.archived) ?? goals.at(0);
  const selectedGoalId = selectedGoal?.id ?? null;
  const activeView = route.view;
  const selectedPointId = route.goal === selectedGoalId && activeView !== 'global' ? route.point : null;
  const currentGoalId = useRef(selectedGoalId);
  currentGoalId.current = selectedGoalId;
  const goalsRequestSeqRef = useRef(0);
  const goalsRefreshTimerRef = useRef<number | null>(null);

  const [graph, setSnapshot] = useState<GoalGraphSnapshot | null>(null);
  const snapshot = graph?.goal.id === selectedGoalId ? graph : null;
  const graphRequestSeqRef = useRef(0);
  const [loadingGraph, setLoadingGraph] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);

  const refreshInbox = useRef<((id?: string) => void) | null>(null);
  // Kept here because the composer goes away while another Goal loads.
  const [planDrafts] = useState(createPlanDrafts);
  const viewports = useRef(new Map<string, SavedViewport>());
  const [jumpBackStack, setJumpBackStack] = useState<
    { id: string; title: string }[]
  >([]);
  // A browser history jump leaves the drawer's own chain of linked points.
  useEffect(() => {
    const reset = () => setJumpBackStack(stack => stack.length ? [] : stack);
    window.addEventListener('popstate', reset);
    window.addEventListener('hashchange', reset);
    return () => {
      window.removeEventListener('popstate', reset);
      window.removeEventListener('hashchange', reset);
    };
  }, []);
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const defaultGraphFold = useSyncExternalStore(subscribeDefaultGraphFold, getDefaultGraphFold);
  const [goalFoldEntry, setGoalFoldEntry] = useState<{ goalId: string; state: GoalFoldState } | null>(null);
  const foldState = useMemo<GoalFoldState>(
    () => (selectedGoalId
      ? (goalFoldEntry?.goalId === selectedGoalId ? goalFoldEntry.state : loadGoalFoldState(selectedGoalId))
      : { expandedPointIds: [], collapsedPointIds: [], collapsedTaskIds: [] }),
    [selectedGoalId, goalFoldEntry],
  );
  const updateFoldState = useCallback(
    (goalId: string, updater: (prev: GoalFoldState) => GoalFoldState) => {
      setGoalFoldEntry((prev) => {
        const base = prev?.goalId === goalId ? prev.state : loadGoalFoldState(goalId);
        const next = updater(base);
        return next === base ? prev : { goalId, state: next };
      });
    },
    [],
  );
  useEffect(() => {
    if (goalFoldEntry) saveGoalFoldState(goalFoldEntry.goalId, goalFoldEntry.state);
  }, [goalFoldEntry]);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [sidebarPeek, setSidebarPeek] = useState<string | null>(null);
  const compact = useSyncExternalStore(subscribeCompactDesktop, () => compactDesktop.matches);
  // Closed until asked for, except where an empty Goal needs somewhere to start.
  const [goalModal, setGoalModal] = useState<{ goal?: Goal; focusBackground?: boolean } | null>(null);
  const createFocusSeqRef = useRef(0);
  const createConfirmingRef = useRef(false);
  const [createPointDraft, setCreatePointDraft] = useState<CreatePointDraft | null>(null);
  const [importMode, setImportMode] = useState<ImportMode | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [movingTaskId, setMovingTaskId] = useState<string | null>(null);

  // One planner call per goal can be stopped.
  const planAborts = useRef(new Map<string, AbortController>());
  const [runningReady, setRunningReady] = useState(false);

  const [liveEventTick, setLiveEventTick] = useState(0);
  const recordProgress = useRef<(event: TrifoldSseEvent) => void>(null);
  type Stream = ReturnType<LiveStream['getSnapshot']>;
  const streamRef = useRef<Stream>(null);
  const streamListeners = useRef(new Set<() => void>());
  const setStream = useCallback((update: (prev: Stream) => Stream) => {
    const next = update(streamRef.current);
    if (next === streamRef.current) return;
    streamRef.current = next;
    for (const listener of streamListeners.current) listener();
  }, []);
  const liveStream = useMemo<LiveStream>(() => ({
    subscribe: (listener) => {
      streamListeners.current.add(listener);
      return () => streamListeners.current.delete(listener);
    },
    getSnapshot: () => streamRef.current,
  }), []);
  useEffect(() => setStream(() => null), [selectedPointId, setStream]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextToastId = useRef(1);

  const pushToast = useCallback(
    (message: string, tone: ToastItem['tone'] = 'info') => {
      const id = nextToastId.current++;
      // Saying it again replaces the first one.
      setToasts((prev) => [...prev.filter((t) => t.message !== message).slice(-3), { id, tone, message }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, tone === 'error' ? 6500 : 4200);
    },
    [],
  );

  const enqueueHealth = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = healthQueueRef.current.then(task, task);
    healthQueueRef.current = run.then(() => undefined, () => undefined);
    return run;
  }, []);

  const handleRefreshHealth = useCallback(async (refresh = true) => {
    const seq = ++healthRefreshSeqRef.current;
    setRefreshingHealth(true);
    await enqueueHealth(async () => {
      if (seq !== healthRefreshSeqRef.current) return;
      try {
        const next = await fetchHealth({ refresh });
        if (seq !== healthRefreshSeqRef.current) return;
        setHealth(next);
        setHealthError(null);
        if (refresh) {
          const summary = next.harnesses.map(h =>
            `${getHarnessShortName(h.kind)} ${harnessStatusLabel(h)}`,
          );
          pushToast(summary.join(' · '));
        }
      } catch (err) {
        if (seq !== healthRefreshSeqRef.current) return;
        const message = getErrorMessage(err);
        setHealthError(message);
        if (refresh) pushToast(tr('重新检测失败：{0}', message), 'error');
      } finally {
        if (seq === healthRefreshSeqRef.current) setRefreshingHealth(false);
      }
    });
  }, [enqueueHealth, pushToast]);

  // Initial health & goals load
  useEffect(() => {
    void handleRefreshHealth(false);

    void (async () => {
      const seq = ++goalsRequestSeqRef.current;
      try {
        const { goals } = await fetchGoals();
        if (seq !== goalsRequestSeqRef.current) return;
        setGoals(goals);
        setGoalsStatus('ready');
      } catch (err) {
        if (seq === goalsRequestSeqRef.current) {
          setGoalsStatus('error');
          pushToast(tr('加载目标列表失败：{0}', getErrorMessage(err)), 'error');
        }
      }
    })();
  }, [handleRefreshHealth, pushToast]);

  // Coalesced SSE refresh so bursty updates never jitter or drop scroll state
  const refreshTimerRef = useRef<number | null>(null);
  const deletingGoalIdRef = useRef<string | null>(null);
  const deletingPointIdsRef = useRef<Set<string>>(new Set());
  const [deletingTarget, setDeletingTarget] = useState<{ goalId?: string; taskId?: string; pointId?: string } | null>(null);
  const clearScheduledRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  // Load graph snapshot for selected goal
  const refreshGraph = useCallback(
    async (goalId: string, opts?: { silent?: boolean }) => {
      if (goalId !== currentGoalId.current) return;
      clearScheduledRefresh();
      const seq = ++graphRequestSeqRef.current;
      if (!opts?.silent) setLoadingGraph(true);
      try {
        const data = await fetchGoalGraph(goalId);
        if (seq !== graphRequestSeqRef.current || goalId !== currentGoalId.current) return;
        setSnapshot(data);
        setGraphError(null);
        // Keep the goal list in sync with the graph.
        setGoals((prev) =>
          prev.map((g) => (g.id === data.goal.id ? data.goal : g)),
        );
      } catch (err) {
        if (seq === graphRequestSeqRef.current && goalId === currentGoalId.current) setGraphError(getErrorMessage(err));
      } finally {
        if (seq === graphRequestSeqRef.current && goalId === currentGoalId.current) setLoadingGraph(false);
      }
    },
    [clearScheduledRefresh],
  );

  useEffect(() => {
    setJumpBackStack([]);
    setFocusedTaskId(null);
    setCreatePointDraft(null);
    setSnapshot(null);
    setGraphError(null);
    if (selectedGoalId) void refreshGraph(selectedGoalId);
  }, [selectedGoalId, refreshGraph]);

  const scheduleSilentRefresh = useCallback(
    (goalId: string) => {
      if (deletingGoalIdRef.current === goalId) return;
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        if (deletingGoalIdRef.current === goalId) return;
        void refreshGraph(goalId, { silent: true });
      }, 180);
    },
    [refreshGraph],
  );

  useEffect(() => clearScheduledRefresh, [selectedGoalId, clearScheduledRefresh]);

  const refreshGoals = useCallback(async () => {
    const seq = ++goalsRequestSeqRef.current;
    try {
      const { goals: nextGoals } = await fetchGoals();
      if (seq !== goalsRequestSeqRef.current) return;
      setGoals(nextGoals);
      planDrafts.prune(nextGoals);
      setGoalsStatus('ready');
      const current = currentGoalId.current;
      if (
        current &&
        deletingGoalIdRef.current !== current &&
        !nextGoals.some((g) => g.id === current)
      ) {
        clearScheduledRefresh();
        viewports.current.delete(current);
      }
    } catch {
      // Ignore transient background goal-list sync errors.
    }
  }, [clearScheduledRefresh, planDrafts]);

  const scheduleGoalsRefresh = useCallback(() => {
    if (goalsRefreshTimerRef.current !== null) return;
    goalsRefreshTimerRef.current = window.setTimeout(() => {
      goalsRefreshTimerRef.current = null;
      void refreshGoals();
    }, 180);
  }, [refreshGoals]);

  useEffect(() => () => {
    if (goalsRefreshTimerRef.current !== null) {
      window.clearTimeout(goalsRefreshTimerRef.current);
      goalsRefreshTimerRef.current = null;
    }
  }, []);

  const handleSseEvent = useCallback(
    (ev: TrifoldSseEvent) => {
      if (ev.type === 'goals.changed') {
        scheduleGoalsRefresh();
        return;
      }
      if (ev.type === 'graph.changed' || ev.type === 'run.started' || ev.type === 'run.completed') {
        refreshInbox.current?.(ev.goalId);
      }
      if (!selectedGoalId) return;
      if (ev.goalId && ev.goalId !== selectedGoalId) return;

      const pointDeleting = Boolean(
        ev.pointId && (
          deletingGoalIdRef.current === selectedGoalId ||
          deletingPointIdsRef.current.has(ev.pointId)
        ),
      );

      recordProgress.current?.(ev);
      if (ev.type === 'run.delta') {
        const { runId } = ev;
        if (runId && ev.pointId === selectedPointId && !pointDeleting) {
          setStream(prev => prev?.runId === runId
            ? { ...prev, text: prev.text + String(ev.payload) }
            : { runId, text: String(ev.payload) });
        }
        return;
      }

      if (ev.type === 'run.event') {
        if (ev.pointId && ev.pointId === selectedPointId && !pointDeleting) {
          const event = ev.payload as SessionEvent | undefined;
          // Keep the streamed block until the timeline catches up, even if the worker exits first.
          if (event?.kind === 'message') {
            setStream(prev => prev?.runId === ev.runId && prev?.text
              ? { runId: prev.runId, text: '', pending: { index: event.index, text: prev.text } }
              : prev);
          }
          setLiveEventTick((n) => n + 1);
        }
        return;
      }

      if (ev.type === 'run.completed' && ev.runId) {
        // An older graph must not resurrect the completed run during the debounce window.
        const { runId } = ev;
        setStream(prev => prev?.runId === runId && !prev.pending ? null : prev);
        ++graphRequestSeqRef.current;
        setSnapshot(prev => prev?.liveRunIds.includes(runId)
          ? { ...prev, liveRunIds: prev.liveRunIds.filter(id => id !== runId) }
          : prev);
      }

      if (
        ev.type === 'graph.changed' ||
        ev.type === 'run.started' ||
        ev.type === 'run.completed' ||
        ev.type === 'session.cross_read'
      ) {
        scheduleSilentRefresh(selectedGoalId);
        if (ev.pointId && ev.pointId === selectedPointId && !pointDeleting) {
          setLiveEventTick((n) => n + 1);
        }
      }
    },
    [selectedGoalId, selectedPointId, scheduleGoalsRefresh, scheduleSilentRefresh, setStream],
  );

  const sseState = useTrifoldEvents(handleSseEvent);
  const caughtUp = useRef(sseState);
  useEffect(() => {
    // SSE has no replay, and every open is a new state object. What was read before the stream opened may have changed
    // since: on page load, and after a backend reload, which can hide a whole auto-advance wave. Read it once more.
    if (sseState.connected && caughtUp.current !== sseState) {
      scheduleGoalsRefresh();
      refreshInbox.current?.();
      setLiveEventTick(n => n + 1);
      if (selectedGoalId) scheduleSilentRefresh(selectedGoalId);
    }
    caughtUp.current = sseState;
  }, [sseState, selectedGoalId, scheduleGoalsRefresh, scheduleSilentRefresh]);


  const lastSelected = useRef<string | null>(null);
  useEffect(() => {
    // Closing the panel drops focus to the body. Put it back on the card or row that opened it.
    if (!selectedPointId && lastSelected.current && document.activeElement === document.body) {
      document.querySelector<HTMLElement>(`[data-point-id="${CSS.escape(lastSelected.current)}"]`)?.focus({ preventScroll: true });
    }
    lastSelected.current = selectedPointId;
  }, [selectedPointId]);

  // Keyboard Escape handler (closes modals first, then drawer, then preview)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector(':popover-open')) return;
      // Escape while rewriting an item, composing a Point, or picking a link must not close the drawer or plan underneath.
      if (e.target instanceof Element && e.target.closest('.tf-plan-review, .tf-create-dock, .tf-link-form')) return;
      if (importMode || goalModal) return; // The native dialog handles Escape and guards in-flight writes.
      if (settingsTab) {
        setSettingsTab(null);
        return;
      }
      if (selectedPointId) {
        navigate({ point: null });
        setJumpBackStack([]);
        return;
      }
      if (selectedGoalId) {
        const draft = planDrafts.get(selectedGoalId);
        if (draft.preview && draft.busy !== 'applying') planDrafts.dismiss(selectedGoalId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [importMode, goalModal, settingsTab, selectedPointId, selectedGoalId, planDrafts, navigate]);

  // Derived graph collections
  const starter = showEnglishStarter(snapshot?.goal);
  const tasks = useMemo(() => snapshot ? displayTasks(snapshot.goal, snapshot.tasks) : [], [snapshot, locale]);
  const points = useMemo(() => (starter ? snapshot?.points.map(starterPoint) : snapshot?.points) ?? [], [snapshot, starter]);
  const edges = snapshot?.edges ?? [];
  const crossReads = snapshot?.crossReads ?? [];
  const liveRunIds = snapshot?.liveRunIds ?? [];
  const runsByPoint = snapshot?.runsByPoint ?? {};
  const { ledger, cancel: cancelUsage } = useUsageLedger(snapshot?.goal.id === selectedGoalId ? snapshot : null);
  const goalRuns = useMemo(() => Object.values(runsByPoint).flat(), [runsByPoint]);

  const pointsById = useMemo(
    () => new Map(points.map((p) => [p.id, p])),
    [points],
  );

  const selectedPoint = selectedPointId
    ? (pointsById.get(selectedPointId) ?? null)
    : null;

  // Keep deep links intact until the matching graph can confirm a missing point.
  const validPointId = snapshot && !selectedPoint ? null : selectedPointId;
  useLayoutEffect(() => {
    if (goalsStatus !== 'ready') return;
    navigate({ goal: selectedGoalId, point: validPointId }, true);
    const missingGoal = route.goal && route.goal !== selectedGoalId && route.goal !== deletingGoalIdRef.current;
    const missingPoint = selectedPointId && !validPointId && !deletingPointIdsRef.current.has(selectedPointId);
    if (missingGoal || missingPoint) pushToast(tr('链接指向的目标或点已不存在'), 'warning');
  }, [goalsStatus, selectedGoalId, selectedPointId, validPointId, route, navigate, pushToast]);

  const { activeTasks, activePoints, archivedTasks, archivedInputs } = useMemo(
    () => projectTasks(tasks, points, edges),
    [tasks, points, edges],
  );
  // Only the preview, not the words being typed, so App does not render on each keystroke.
  const planPreview = useSyncExternalStore(planDrafts.subscribe,
    () => (selectedGoalId ? planDrafts.get(selectedGoalId).preview : undefined));
  const previewPlan = planPreview?.plan ?? null;
  const planGraph = useMemo(
    () => previewPlan && snapshot?.goal.id === selectedGoalId
      ? previewGraph(snapshot.goal.id, activeTasks, activePoints, edges, previewPlan, health?.settings?.defaultHarness ?? 'codex')
      : null,
    [previewPlan, snapshot, selectedGoalId, activeTasks, activePoints, health?.settings?.defaultHarness],
  );
  const planPoints = useMemo(() => planGraph && new Map(planGraph.points.map(p => [p.id, p])), [planGraph]);
  // Which change the panel has open and the graph keeps in view. A new plan starts with its panel closed, so the
  // graph has the whole width; the bar or a click on a card opens it.
  // A reload drops a plan that is not applied: the browser asks first.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (planDrafts.unsaved()) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [planDrafts]);
  const [planFocus, setPlanFocus] = useState<string | null>(null);
  const [planOpen, setPlanOpen] = useState(false);
  // Only a new plan resets the panel. Adjusting one keeps it as it is.
  // A layout effect, so that a click right after it cannot meet the unfinished effects of closing the panel.
  useLayoutEffect(() => { setPlanFocus(null); setPlanOpen(false); }, [planPreview?.createdAt, selectedGoalId]);
  // Opened or closed with a button, the panel takes or returns the keyboard focus. On a narrow screen it covers the bar.
  const movePlanFocus = useRef(false);
  const togglePlan = (open: boolean) => { movePlanFocus.current = true; setPlanOpen(open); };
  useEffect(() => {
    if (!movePlanFocus.current) return;
    movePlanFocus.current = false;
    document.querySelector<HTMLElement>(planOpen ? '.tf-plan-review button' : '.tf-plan-bar-actions button')?.focus();
  }, [planOpen]);
  useEffect(() => {
    if (focusedTaskId && archivedTasks.some(g => g.task.id === focusedTaskId)) setFocusedTaskId(null);
  }, [focusedTaskId, archivedTasks]);

  // Auto-expand the minimal ancestor chain and containing lane whenever a hidden point is selected
  // (from Sidebar, Inbox, Overview, List, cross-task badge, drawer jump, or deep link).
  useEffect(() => {
    if (!selectedGoalId || !selectedPointId || planGraph || snapshot?.goal.id !== selectedGoalId) return;
    updateFoldState(selectedGoalId, (prev) =>
      autoExpandForPoint(prev, selectedPointId, activePoints, edges, defaultGraphFold),
    );
  }, [selectedGoalId, selectedPointId, planGraph, snapshot, activePoints, edges, defaultGraphFold, updateFoldState]);

  const attentionCount = useMemo(
    () =>
      activePoints.filter(
        (p) =>
          isActiveHumanGate(p, pointsById, edges) ||
          p.status === 'stale' ||
          p.status === 'failed',
      ).length,
    [activePoints, pointsById, edges],
  );

  const staleCount = useMemo(
    () => activePoints.filter((p) => p.status === 'stale').length,
    [activePoints],
  );

  const autoSpawnedCount = useMemo(
    () => points.filter((p) => Boolean(p.spawnedByRunId)).length,
    [points],
  );

  const livePointCount = useMemo(
    () => points.filter((p) => isPointLive(p, liveRunIds)).length,
    [points, liveRunIds],
  );

  const [readyPointIds, readyWithStaleCount, refillable] = useMemo(
    () => {
      const active = new Set(activePoints);
      const ready = (includeStale: boolean) => getReadyPoints(points, edges, includeStale).filter(p => active.has(p));
      // Auto-advance leaves a Point a person stopped to that person, so it is not waiting for a slot.
      return [ready(false).map(p => p.id), ready(true).length, ready(false).some(p => !stoppedByPerson(runsByPoint[p.id]?.[0]))] as const;
    },
    [points, edges, activePoints, runsByPoint],
  );

  // Action Handlers
  const handleSelectPoint = (
    pointId: string,
    tab?: 'overview' | 'session',
    recordBack = false,
    view = activeView === 'global' ? 'graph' : activeView,
  ) => {
    if (recordBack && selectedPoint && selectedPoint.id !== pointId) {
      setJumpBackStack((prev) => [
        ...prev.slice(-6),
        { id: selectedPoint.id, title: selectedPoint.title },
      ]);
    } else if (!recordBack) {
      setJumpBackStack([]);
    }
    navigate({ point: pointId, view, ...(tab && { tab }) });
  };

  const handleJumpBack = () => {
    const last = jumpBackStack.at(-1);
    if (!last) return;
    navigate({ point: last.id });
    setJumpBackStack(prev => prev.slice(0, -1));
  };

  const handleCreateGoal = async (data: {
    title: string;
    description?: string;
    cwd?: string;
    remote?: GoalRemoteConfig | null;
  }) => {
    try {
      const { goal } = await createGoal(data);
      setGoals((prev) => [goal, ...prev.filter((g) => g.id !== goal.id)]);
      navigate({ goal: goal.id, view: 'graph' });
      setSidebarOpen(false);
      pushToast(tr('已创建目标「{0}」', goal.title));
    } catch (err) {
      pushToast(tr('创建目标失败：{0}', getErrorMessage(err)), 'error');
      throw err;
    }
  };

  const handleUpdateGoal = async (goalId: string, data: UpdateGoalInput) => {
    try {
      const { goal, staledPointIds } = await updateGoal(goalId, data);
      if (data.pinned !== undefined || data.archived !== undefined) {
        let ordered: Goal[];
        try {
          ordered = (await fetchGoals()).goals;
        } catch (err) {
          ordered = goals.map((g) => g.id === goalId ? goal : g);
          pushToast(tr('刷新目标列表失败：{0}', getErrorMessage(err)), 'error');
        }
        setGoals(ordered);
        if (data.archived) {
          const next = ordered.find((g) => !g.archived);
          if (next && currentGoalId.current === goalId) navigate({ goal: next.id }, true);
        }
        if (data.archived !== undefined) pushToast(goal.archived ? tr('目标已归档') : tr('已取消归档'));
        else pushToast(goal.pinned ? tr('目标已置顶') : tr('已取消置顶'));
        return;
      }
      setGoals((prev) => prev.map((g) => (g.id === goalId ? goal : g)));
      await refreshGraph(goalId, { silent: true });
      if (staledPointIds && staledPointIds.length > 0) {
        pushToast(tr('目标设置已保存，{0} 个探索点需要重跑', staledPointIds.length), 'warning');
      } else {
        pushToast(tr('目标设置已保存'));
      }
    } catch (err) {
      pushToast(tr('更新目标失败：{0}', getErrorMessage(err)), 'error');
      throw err;
    }
  };

  const handleDeleteGoal = async (goalId: string) => {
    deletingGoalIdRef.current = goalId;
    setDeletingTarget({ goalId });
    if (currentGoalId.current === goalId) {
      clearScheduledRefresh();
      // A late graph response would start a fresh ledger request during deletion.
      ++graphRequestSeqRef.current;
      cancelUsage();
    }
    try {
      await deleteGoal(goalId);
      viewports.current.delete(goalId);
      planDrafts.delete(goalId);
      if (currentGoalId.current === goalId) {
        clearScheduledRefresh();
        currentGoalId.current = null;
        navigate({ goal: null }, true);
      }
      setGoals(prev => prev.filter(g => g.id !== goalId));
      pushToast(tr('目标已删除'));
    } catch (err) {
      if (currentGoalId.current === goalId) void refreshGraph(goalId, { silent: true });
      pushToast(tr('删除目标失败：{0}', getErrorMessage(err)), 'error');
    } finally {
      if (deletingGoalIdRef.current === goalId) deletingGoalIdRef.current = null;
      setDeletingTarget((cur) => (cur?.goalId === goalId ? null : cur));
    }
  };

  const handleCreateTask = async (data: {
    title: string;
    description?: string;
  }) => {
    if (!selectedGoalId) return;
    try {
      await createTask(selectedGoalId, data);
      await refreshGraph(selectedGoalId, { silent: true });
    } catch (err) {
      pushToast(tr('创建任务失败：{0}', getErrorMessage(err)), 'error');
      throw err;
    }
  };

  const handleUpdateTask = async (
    taskId: string,
    data: UpdateTaskInput,
  ) => {
    if (!selectedGoalId) return;
    try {
      const res = await updateTask(taskId, data);
      await refreshGraph(selectedGoalId, { silent: true });
      if (res.staledPointIds.length > 0) {
        pushToast(tr('任务已保存，{0} 个探索点需要重跑', res.staledPointIds.length), 'warning');
      } else {
        pushToast(tr('任务已保存'));
      }
    } catch (err) {
      pushToast(tr('更新任务失败：{0}', getErrorMessage(err)), 'error');
      throw err;
    }
  };

  const handleArchiveTask = async (taskId: string, archived = true) => {
    const task = tasks.find(t => t.id === taskId);
    if (!task) return;
    if (archived && points.some(p => p.taskId === taskId && (p.status !== 'done' || p.activeRunId)) &&
      !await confirmAction(tr('归档「{0}」？', task.title), tr('归档'), tr('还有未完成的探索点。归档后不再自动推进，运行中的探索点不会停止。'))) return;
    // handleUpdateTask reports failures via toast.
    void handleUpdateTask(taskId, { archived }).catch(() => {});
  };

  const closeRemovedPoint = (ids: string[]) => {
    if (lastSelected.current && ids.includes(lastSelected.current)) {
      navigate({ point: null }, true);
      setJumpBackStack([]);
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    if (!selectedGoalId) return;
    const taskPointIds = points.filter((p) => p.taskId === taskId).map((p) => p.id);
    for (const id of taskPointIds) deletingPointIdsRef.current.add(id);
    setDeletingTarget({ taskId });
    clearScheduledRefresh();
    ++graphRequestSeqRef.current;
    try {
      await deleteTask(taskId);
      closeRemovedPoint(taskPointIds);
      setFocusedTaskId((cur) => (cur === taskId ? null : cur));
      await refreshGraph(selectedGoalId, { silent: true });
      pushToast(tr('任务已删除'));
    } catch (err) {
      void refreshGraph(selectedGoalId, { silent: true });
      pushToast(tr('删除任务失败：{0}', getErrorMessage(err)), 'error');
    } finally {
      for (const id of taskPointIds) deletingPointIdsRef.current.delete(id);
      setDeletingTarget((cur) => (cur?.taskId === taskId ? null : cur));
    }
  };

  const activeCreateDraft =
    createPointDraft && createPointDraft.goalId === selectedGoalId ? createPointDraft : null;

  const revealCreateTarget = (goalId: string, taskId: string | null, parents: string[]) => {
    if (!taskId && !parents.length) return;
    updateFoldState(goalId, prev => {
      let next = taskId && prev.collapsedTaskIds.includes(taskId) ? toggleTaskFold(prev, taskId) : prev;
      if (!parents.length) return next;
      const projection = resolveGraphFold(activeTasks, activePoints, edges, liveRunIds, next, defaultGraphFold, { pointsById });
      for (const id of parents) next = expandNodeForChild(next, id, projection);
      return next;
    });
  };

  const openCreatePoint = async (
    opts: { taskId?: string | null; continueFromPointId?: string | null } = {},
  ) => {
    const goalId = selectedGoalId;
    if (!goalId || createConfirmingRef.current) return;
    if (activeView === 'global') navigate({ view: 'graph' });
    const nextContinueId = opts.continueFromPointId ?? null;
    const nextContinuePoint = nextContinueId
      ? (points.find((p) => p.id === nextContinueId) ?? null)
      : null;
    const nextTaskId = opts.taskId ?? nextContinuePoint?.taskId ?? null;
    const current = createPointDraft && createPointDraft.goalId === goalId ? createPointDraft : null;

    if (current) {
      const sameTarget =
        current.continueFromPointId === nextContinueId &&
        (nextContinueId !== null || nextTaskId === null || current.taskId === nextTaskId);
      if (sameTarget) {
        const focusToken = ++createFocusSeqRef.current;
        setCreatePointDraft((prev) =>
          prev && prev.goalId === goalId ? { ...prev, minimized: false, focusToken } : prev,
        );
        return;
      }
      if (hasUnsavedCreateDraft(current)) {
        createConfirmingRef.current = true;
        try {
          const ok = await confirmAction(
            tr('替换当前未保存草稿？'),
            tr('替换草稿'),
            nextContinuePoint
              ? tr('当前窗口有未保存内容，切换到续接「{0}」会清空现有草稿。', nextContinuePoint.title)
              : tr('当前窗口有未保存内容，打开新的创建表单会清空现有草稿。'),
          );
          if (!ok) return;
        } finally {
          createConfirmingRef.current = false;
        }
        if (currentGoalId.current !== goalId) return;
      }
    }

    revealCreateTarget(goalId, nextTaskId, nextContinueId ? [nextContinueId] : []);
    const focusToken = ++createFocusSeqRef.current;
    setCreatePointDraft(
      createInitialPointDraft({
        goalId,
        tasks: activeTasks,
        defaultTaskId: nextTaskId,
        continueFromPoint: nextContinuePoint,
        focusToken,
      }),
    );
  };

  const handleCreatePoint = async (data: {
    taskId?: string;
    newTaskTitle?: string;
    title: string;
    prompt: string;
    harness?: HarnessKind;
    model?: string | null;
    effort?: ReasoningEffort | null;
    dependsOn: string[];
    insertBefore: string[];
    autoRun?: boolean;
    images: File[];
  }) => {
    const goalId = selectedGoalId;
    if (!goalId) return;
    try {
      let targetTaskId = data.taskId;
      if (!targetTaskId) {
        const { task } = await createTask(goalId, {
          title: data.newTaskTitle || tr('默认任务'),
        });
        targetTaskId = task.id;
      }
      const res = await createPoint(goalId, {
        taskId: targetTaskId,
        title: data.title,
        prompt: data.prompt,
        images: data.images,
        lockedByHuman: true,
        harness: data.harness,
        model: data.model ?? undefined,
        effort: data.effort,
        dependsOn: data.dependsOn,
        insertBefore: data.insertBefore,
      });
      let started = false;
      if (data.autoRun) {
        try {
          await runPoint(res.point.id, { mode: 'auto' });
          started = true;
        } catch (runErr) {
          pushToast(tr('探索点已创建，但启动运行失败：{0}', getErrorMessage(runErr)), 'error');
        }
      }
      revealCreateTarget(goalId, targetTaskId, data.dependsOn);
      await refreshGraph(goalId, { silent: true });
      if (currentGoalId.current === goalId) {
        handleSelectPoint(res.point.id, started ? 'session' : 'overview');
      }
    } catch (err) {
      pushToast(tr('创建探索点失败：{0}', getErrorMessage(err)), 'error');
      throw err;
    }
  };

  const handleUpdatePoint = async (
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
  ) => {
    if (!selectedGoalId) return;
    try {
      const res = await updatePoint(pointId, body);
      await refreshGraph(selectedGoalId, { silent: true });
      if (res.staledPointIds.length > 0) {
        pushToast(
          tr('已保存，{0} 个下游探索点需要重跑', res.staledPointIds.length),
          'warning',
        );
      } else if (body.pinned !== undefined) {
        pushToast(body.pinned ? tr('已加入持续关注') : tr('已取消持续关注'));
      }
      // The saved Point itself: an overlapping refresh can leave the graph showing an older one.
      return res.point;
    } catch (err) {
      // The Point changed after this edit began, in another tab, by a worker or by an older save: nothing was
      // written. The page reads the newer Point, and the draft stays to be checked against it and saved again.
      const changed = err instanceof ApiError && err.status === 409 && !!(err.detail as { point?: Point } | null)?.point;
      if (changed) void refreshGraph(selectedGoalId, { silent: true });
      pushToast(changed ? tr('保存失败：内容已在别处更新，核对后再保存一次') : tr('保存失败：{0}', getErrorMessage(err)), 'error');
      throw err;
    }
  };

  const handleMovePoint = async (pointId: string, goal: Goal, task?: Task) => {
    const { sourceGoalId, targetGoalId } = await movePoint(pointId, {
      targetGoalId: goal.id,
      targetTaskId: task?.id,
    });
    if (sourceGoalId !== targetGoalId) closeRemovedPoint([pointId]);
    await refreshGraph(sourceGoalId, { silent: true });
    pushToast(tr('已移入「{0}」·「{1}」', goalLabel(goal), task?.title ?? tr('主线任务')));
  };

  const handleMoveTask = async (taskId: string, targetGoal: Goal) => {
    const task = tasks.find((t) => t.id === taskId);
    const res = await moveTask(taskId, { targetGoalId: targetGoal.id });
    if (res.sourceGoalId !== res.targetGoalId) {
      closeRemovedPoint(res.movedPointIds);
      setFocusedTaskId((cur) => (cur === taskId ? null : cur));
    }
    setMovingTaskId(null);
    await refreshGraph(res.sourceGoalId, { silent: true });
    const title = task?.title ?? res.task.title;
    if (res.staledPointIds.length > 0) {
      pushToast(
        tr('已将任务「{0}」移入「{1}」，本目标 {2} 个下游探索点需要重跑', title, goalLabel(targetGoal), res.staledPointIds.length),
        'warning',
      );
    } else {
      pushToast(tr('已将任务「{0}」移入「{1}」', title, goalLabel(targetGoal)));
    }
  };

  const handleDeletePoint = async (pointId: string) => {
    if (!selectedGoalId) return;
    deletingPointIdsRef.current.add(pointId);
    setDeletingTarget({ pointId });
    clearScheduledRefresh();
    ++graphRequestSeqRef.current;
    try {
      await deletePoint(pointId);
      closeRemovedPoint([pointId]);
      await refreshGraph(selectedGoalId, { silent: true });
      pushToast(tr('探索点已删除'));
    } catch (err) {
      void refreshGraph(selectedGoalId, { silent: true });
      pushToast(tr('删除探索点失败：{0}', getErrorMessage(err)), 'error');
    } finally {
      deletingPointIdsRef.current.delete(pointId);
      setDeletingTarget((cur) => (cur?.pointId === pointId ? null : cur));
    }
  };

  const unfinishedInputTitles = (pointId: string, inputs = directInputs(pointId, edges, pointsById)) =>
    inputs.filter(p => p.status !== 'done').map(p => p.title);

  const confirmRun = async (unfinished: string[]) => unfinished.length === 0 ||
    confirmAction(tr('上游尚未完成'), tr('仍要运行'),
      tr('{0}\n\n现在运行会消耗额度，结果会标为过期。', unfinished.map((title) => `· ${title}`).join('\n')));

  const handleAnswerPoint = async (
    pointId: string,
    body: Parameters<AnswerPoint>[1],
    scope?: DecisionScope,
  ): ReturnType<AnswerPoint> => {
    const goal = scope?.goal ?? snapshot?.goal;
    if (!goal || (body.rerunPoint && !await confirmRun(unfinishedInputTitles(pointId, scope?.inputs)))) return false;
    try {
      const res = await answerPoint(pointId, body);
      const { run } = res;
      // Show the answered Point and its new run now. Until the graph comes back, the run that asked would still look current.
      setSnapshot(prev => prev?.goal.id === goal.id ? {
        ...prev,
        // A slow answer can come back after the graph has already moved on. The newer Point stays.
        points: prev.points.map(p => p.id === pointId && res.point.updatedAt > p.updatedAt ? res.point : p),
        ...(run && !prev.runsByPoint[pointId]?.some(r => r.id === run.id) && {
          runsByPoint: { ...prev.runsByPoint, [pointId]: [run, ...prev.runsByPoint[pointId] ?? []] },
          liveRunIds: [...prev.liveRunIds, run.id],
        }),
      } : prev);
      refreshInbox.current?.(goal.id);
      void refreshGraph(goal.id, { silent: true });
      if (res.replyOutdated) {
        pushToast(tr('这段文字已过时，未采用。较新的修改已保留，请检查后重跑此探索点。'), 'warning');
      } else if (res.point.status === 'stale') {
        pushToast(tr('决定已保存，但上游内容已变更，下游不会继续。请检查后重跑此探索点。'), 'warning');
      } else if (res.staledPointIds.length > 0) {
        pushToast(
          tr('已确认决定，{0} 个下游探索点需要重跑', res.staledPointIds.length),
          'warning',
        );
      } else if (body.rerunPoint) {
        pushToast(tr('已确认决定并继续执行'));
      } else if (scope ? !scope.downstreamCount : !edges.some(e => e.fromPointId === pointId)) {
        pushToast(tr('已保存决定，本分支已结束'));
      } else {
        pushToast(goal.autoAdvance
          ? tr('探索点已完成。自动推进已开启，将检查就绪的探索点。')
          : tr('探索点已完成。自动推进已关闭，请手动运行就绪点。'));
      }
      return res.point;
    } catch (err) {
      pushToast(tr('提交决定失败：{0}', getErrorMessage(err)), 'error');
      return false;
    }
  };

  const handleRunPoint = async (
    pointId: string,
    body: Parameters<typeof runPoint>[1] = { mode: 'auto' },
    savePrompt?: () => Promise<boolean>,
  ) => {
    if (!selectedGoalId) return;
    const point = pointsById.get(pointId);
    if (point && isPointLive(point, liveRunIds)) {
      pushToast(tr('请等当前运行结束后再继续执行。'), 'warning');
      return;
    }
    if (point?.status === 'needs_human') return;
    if (!await confirmRun(unfinishedInputTitles(pointId))) return;
    if (savePrompt && !(await savePrompt())) return;
    try {
      await runPoint(pointId, body);
      await refreshGraph(selectedGoalId, { silent: true });
    } catch (err) {
      pushToast(tr('启动运行失败：{0}', getErrorMessage(err)), 'error');
    }
  };

  const handleStopPoint = async (pointId: string) => {
    if (!selectedGoalId) return;
    try {
      await stopPoint(pointId);
      await refreshGraph(selectedGoalId, { silent: true });
      pushToast(tr('已发送停止信号'));
    } catch (err) {
      pushToast(tr('停止运行失败：{0}', getErrorMessage(err)), 'error');
    }
  };

  const handleForkPoint = async (pointId: string) => {
    if (!selectedGoalId) return;
    try {
      const res = await forkPoint(pointId);
      await refreshGraph(selectedGoalId, { silent: true });
      handleSelectPoint(res.point.id, 'overview');
      pushToast(tr('已分叉出新探索点「{0}」', res.point.title));
    } catch (err) {
      pushToast(tr('分叉失败：{0}', getErrorMessage(err)), 'error');
    }
  };

  const handleCreateEdge = async (body: {
    fromPointId: string;
    toPointId: string;
  }) => {
    if (!selectedGoalId) return;
    try {
      await createEdge(selectedGoalId, body);
      await refreshGraph(selectedGoalId, { silent: true });
    } catch (err) {
      pushToast(tr('添加关联失败：{0}', getErrorMessage(err)), 'error');
      throw err;
    }
  };

  const handleDeleteEdge = async (edgeId: string) => {
    if (!selectedGoalId) return;
    try {
      await deleteEdge(edgeId);
      await refreshGraph(selectedGoalId, { silent: true });
    } catch (err) {
      pushToast(tr('删除连线失败：{0}', getErrorMessage(err)), 'error');
    }
  };

  const handleRunReady = async (includeStale: boolean) => {
    if (!selectedGoalId || runningReady) return;
    setRunningReady(true);
    try {
      const res = await runReadyPoints(selectedGoalId, { includeStale });
      await refreshGraph(selectedGoalId, { silent: true });
      const started = res.startedRuns.length;
      const full = res.maxConcurrency !== null && res.runningCount >= res.maxConcurrency;
      // Only Points auto-advance will start by itself count as queued: it skips stale ones and waits on a failure.
      pushToast(started
        ? res.queuedCount
          ? tr('已启动 {0} 个，{1} 个在排队，跑完一个会自动补上', started, res.queuedCount)
          : tr('已启动 {0} 个就绪点', started)
        : !full ? tr('当前没有可立即启动的就绪探索点')
        // Over the limit, one finishing frees no slot yet.
        : res.queuedCount && res.runningCount === res.maxConcurrency
          ? tr('已有 {0} 个在运行，达到上限 {1}。跑完一个会自动补上，可在目标设置中调整上限', res.runningCount, res.maxConcurrency!)
          : tr('已有 {0} 个在运行，达到上限 {1}，可在目标设置中调整上限', res.runningCount, res.maxConcurrency!));
    } catch (err) {
      pushToast(tr('运行就绪点失败：{0}', getErrorMessage(err)), 'error');
    } finally {
      setRunningReady(false);
    }
  };

  const handlePlan = async (instruction: string, harness: HarnessKind) => {
    if (!selectedGoalId || planDrafts.get(selectedGoalId).busy) return;
    const goalId = selectedGoalId;
    const goalTitle = goals.find((g) => g.id === goalId)?.title;
    // With a preview on screen, the words revise that plan instead of starting a new one.
    const { preview } = planDrafts.get(goalId);
    const previous = preview && {
      instructions: [...preview.earlier ?? [], preview.instruction.trim()], summary: preview.plan.summary, ops: preview.plan.ops,
    };
    planDrafts.update(goalId, { busy: 'planning' });
    const abort = new AbortController();
    planAborts.current.set(goalId, abort);
    try {
      const result = await planGoal(goalId, {
        instruction: instruction.trim(),
        harness,
        apply: false,
        previous,
      }, abort.signal);
      const current = planDrafts.get(goalId);
      if (current.busy !== 'planning') return;
      // A revision of a preview that was dismissed meanwhile is not wanted.
      if (preview && current.preview !== preview) return planDrafts.update(goalId, { busy: undefined });
      // The words are now in the plan. The box is free for the next sentence, unless something else was typed.
      const items = withTempIds(result.ops);
      planDrafts.update(goalId, {
        preview: { plan: { ...result, ops: items }, instruction, earlier: previous?.instructions, items, removed: {}, createdAt: Date.now() }, busy: undefined,
        instruction: current.instruction === instruction ? '' : current.instruction,
      });
      if (goalId !== currentGoalId.current) {
        pushToast(tr('「{0}」的改动预览已生成，切回该目标查看', goalTitle ?? goalId));
      }
    } catch (err) {
      if (planDrafts.get(goalId).busy !== 'planning') return;
      planDrafts.update(goalId, { busy: undefined });
      if (!abort.signal.aborted) pushToast(tr('规划失败：{0}', getErrorMessage(err)), 'error');
    }
  };

  // Taking out, restoring or editing an item checks the rest again at no model cost, for a new preview ID.
  // The change works on the stored items, not on what was last drawn, so quick changes in a row all count.
  type Adjust = (items: GraphPatchOp[], removed: RemovedItems) => { items: GraphPatchOp[]; removed: RemovedItems };
  const handleAdjustPreview = async (change: Adjust) => {
    const goalId = selectedGoalId;
    const current = goalId ? planDrafts.get(goalId) : undefined;
    if (!goalId || !current?.preview || current.busy) return;
    const { items, removed } = change(current.preview.items, current.preview.removed);
    const ops = keptOps(items, removed);
    const next = {
      ...current.preview, items, removed, checking: true, adjusted: true,
      plan: { ...current.preview.plan, ops, previewId: undefined, problem: undefined },
    };
    planDrafts.update(goalId, { preview: next });
    const checked = ops.length === 0
      ? { staledPointIds: [], inputLostPointIds: [], deletedPointIds: [], deletedRunCount: 0 }
      : await previewGoalPatch(goalId, ops).catch(error => ({
        staledPointIds: [], inputLostPointIds: [], deletedRunCount: 0, problem: getErrorMessage(error),
      }));
    if (planDrafts.get(goalId).preview === next) {
      planDrafts.update(goalId, { preview: { ...next, checking: false, plan: { ...next.plan, ...checked } } });
    }
  };

  // Apply the exact reviewed GraphPatchOp list atomically via the lock-sovereign server owner
  const handleApplyPreview = async (plan: PlanResult) => {
    const goalId = selectedGoalId;
    if (!goalId || goalId !== currentGoalId.current) return;
    const { preview, busy } = planDrafts.get(goalId);
    if (busy || preview?.plan !== plan) return;
    const seq = graphRequestSeqRef.current;
    // The plan is already paid for: show what it would do to the graph as it is now, at no model cost.
    const recheck = async () => {
      await refreshGraph(goalId, { silent: true });
      const checked = await previewGoalPatch(goalId, plan.ops).catch(error => {
        // Any other failure says nothing about the plan.
        if (!(error instanceof ApiError) || ![400, 409].includes(error.status)) throw error;
        return { staledPointIds: [], inputLostPointIds: [], deletedRunCount: 0, previewId: undefined, problem: getErrorMessage(error) };
      });
      if (planDrafts.get(goalId).preview === preview) {
        planDrafts.update(goalId, { preview: { ...preview, plan: { ...plan, problem: undefined, ...checked } } });
      }
    };
    planDrafts.update(goalId, { busy: 'applying' });
    try {
      if (plan.problem) {
        await recheck();
        return;
      }
      const res = await applyGoalPatch(goalId, {
        ops: plan.ops,
        reason: plan.summary ? tr('应用规划预览: {0}', plan.summary.slice(0, 60)) : tr('应用图谱改动预览'),
        previewId: plan.previewId,
      });
      const current = planDrafts.get(goalId);
      if (current.preview === preview) {
        planDrafts.update(goalId, {
          preview: undefined,
          instruction: current.instruction === preview.instruction ? '' : current.instruction,
        });
      }
      if (goalId === currentGoalId.current && res.snapshot && seq === graphRequestSeqRef.current) {
        ++graphRequestSeqRef.current;
        setSnapshot(res.snapshot);
      } else {
        await refreshGraph(goalId, { silent: true });
      }
      pushToast(
        res.staledPointIds.length > 0
          ? tr('已应用 {0} 项改动，{1} 个下游点标记为过期', plan.ops.length, res.staledPointIds.length)
          : tr('已应用 {0} 项图谱改动', plan.ops.length),
        res.staledPointIds.length > 0 ? 'warning' : 'info',
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !plan.problem) {
        pushToast(tr('图已变化，没有应用。请重新核对预览。'), 'warning');
        await recheck().catch(error => pushToast(tr('应用预览失败：{0}', getErrorMessage(error)), 'error'));
      } else pushToast(tr('应用预览失败：{0}', getErrorMessage(err)), 'error');
    } finally {
      if (planDrafts.get(goalId).busy === 'applying') planDrafts.update(goalId, { busy: undefined });
    }
  };

  const handleCommitGoals = async (body: Parameters<typeof commitOrganizedGoals>[0], omittedDuplicates: number) => {
    const result = await commitOrganizedGoals(body);
    const first = result.goals[0].goal;
    const firstId = first.id;
    const created = result.goals.filter(entry => entry.created).length;
    const skipped = result.goals.reduce((sum, entry) => sum + entry.skippedSessionIds.length, omittedDuplicates);
    // A failed list refresh must not offer to repeat a successful, non-idempotent commit.
    try {
      setGoals((await fetchGoals()).goals);
    } catch (err) {
      const affected = [...new Map(result.goals.map(({ goal }) => [goal.id, goal])).values()];
      setGoals(prev => [...affected, ...prev.filter(g => !affected.some(a => a.id === g.id))]);
      pushToast(tr('刷新目标列表失败：{0}', getErrorMessage(err)), 'warning');
    }
    setImportMode(null);
    navigate({ goal: firstId, view: 'graph', point: null });
    if (firstId === selectedGoalId) {
      setFocusedTaskId(null);
      void refreshGraph(firstId);
    }
    pushToast([
      created ? tr('已新建 {0} 个目标', created) : tr('已追加到「{0}」', goalLabel(first)),
      tr('导入 {0} 个探索点 · 新增 {1} 个待办', result.totalImportedPoints, result.totalFollowUpPoints),
      skipped && tr('跳过重复会话 {0} 条', skipped),
    ].filter(Boolean).join(' · '));
  };

  const handleImportNativeSession = async (data: ImportSelection) => {
    if (!selectedGoalId) return;
    const { taskId, newTaskTitle, granularity } = data;
    const res = 'remoteKey' in data
      ? await importRemoteSession(selectedGoalId, data.remoteKey, { taskId, newTaskTitle, granularity })
      : await importNativeSession(selectedGoalId, {
          taskId, newTaskTitle,
          harness: data.harness, sessionId: data.sessionId, path: data.path, title: data.title, granularity,
        });
    if (currentGoalId.current !== selectedGoalId) return res;
    await refreshGraph(selectedGoalId, { silent: true });
    handleSelectPoint(res.point.id, 'session');
    const importedCount = res.points.length;
    const label = ('remoteKey' in data ? undefined : data.title?.trim()) || res.points[0]?.title || res.point.title;
    pushToast(importedCount > 1
      ? tr('已导入「{0}」（共 {1} 个探索点）', label, importedCount)
      : tr('已导入原生 Session「{0}」', res.point.title));
    return res;
  };

  const handleUpdateSettings = useCallback(
    (body: SettingsPatch) =>
      enqueueHealth(async () => {
        try {
          const res = await updateSettings(body);
          setHealthError(null);
          setHealth((prev) =>
            prev
              ? { ...prev, settings: res.settings, harnesses: res.harnesses }
              : { ok: true, settings: res.settings, harnesses: res.harnesses, dataDir: '' },
          );
          const modeLabel = res.settings.permissionMode === 'full-access' ? tr('完全权限') : tr('工作区沙盒');
          pushToast(
            body.permissionMode !== undefined
              ? tr('已切换执行权限为「{0}」', modeLabel)
              : tr('已更新默认配置'),
          );
          return true;
        } catch (err) {
          pushToast(tr('更新配置失败：{0}', getErrorMessage(err)), 'error');
          return false;
        }
      }),
    [enqueueHealth, pushToast],
  );

  // A peek belongs to one open panel. It never changes the browsing preference.
  const compactPointId = compact && selectedPoint ? selectedPoint.id : null;
  if (sidebarPeek && sidebarPeek !== compactPointId) setSidebarPeek(null);
  const sidebarCollapsed = compactPointId ? sidebarPeek !== compactPointId : sidebarHidden;
  const sidebarAction = sidebarCollapsed ? tr('展开侧边栏') : tr('收起侧边栏');
  const remoteInfo = selectedGoal?.remote ? tr('查看 SSH 会话 · {0}:{1}\n本地暂存目录：{2}',
    selectedGoal.remote.sshTarget, selectedGoal.remote.remoteCwd, selectedGoal.cwd) : undefined;

  return (
    <div className="tf-shell" data-sidebar-collapsed={sidebarCollapsed}>
      <Sidebar
        open={sidebarOpen}
        onCloseMobile={() => setSidebarOpen(false)}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        health={health}
        healthError={healthError}
        sseState={sseState}
        goals={goals}
        selectedGoalId={selectedGoalId}
        onSelectGoal={id => navigate({ goal: id, view: activeView === 'global' ? 'graph' : activeView })}
        globalOpen={activeView === 'global'}
        onOpenGlobal={() => { setSidebarOpen(false); navigate({ view: 'global' }); }}
        onNewGoal={() => setGoalModal({})}
        onEditGoal={(goal) => setGoalModal({ goal })}
        onUpdateGoal={handleUpdateGoal}
        onDeleteGoal={handleDeleteGoal}
        tasks={activeTasks}
        points={activePoints}
        edges={edges}
        pointsById={pointsById}
        liveRunIds={liveRunIds}
        selectedPointId={selectedPointId}
        onSelectPoint={(id) => { setSidebarOpen(false); handleSelectPoint(id); }}
        focusedTaskId={focusedTaskId}
        onFocusTask={(id) => {
          if (activeView === 'global') navigate({ view: 'graph' });
          if (id && selectedGoalId) {
            updateFoldState(selectedGoalId, (prev) =>
              prev.collapsedTaskIds.includes(id) ? toggleTaskFold(prev, id) : prev,
            );
          }
          setFocusedTaskId(id);
        }}
        onCreateTask={handleCreateTask}
        onUpdateTask={handleUpdateTask}
        onMoveTask={(taskId) => {
          setSidebarOpen(false);
          setMovingTaskId(taskId);
        }}
        onDeleteTask={handleDeleteTask}
        onOpenCreatePoint={(taskId) => {
          setSidebarOpen(false);
          void openCreatePoint({ taskId });
        }}
        onOpenImportSession={() => {
          setSidebarOpen(false);
          setImportMode('organize');
        }}
        onOpenSettings={(tab) => {
          setSidebarOpen(false);
          setSettingsTab(tab);
        }}
      />

      <main className="tf-main">
        {/* Top Navigation Bar */}
        <header className="tf-topbar">
          <div className="tf-topbar-heading">
            <button
              type="button"
              className="tf-icon-btn tf-sidebar-toggle"
              aria-controls="tf-sidebar"
              aria-expanded={!sidebarCollapsed}
              aria-label={sidebarAction}
              title={sidebarAction}
              onClick={() => {
                if (compactPointId) setSidebarPeek(sidebarCollapsed ? compactPointId : null);
                else setSidebarHidden(hidden => !hidden);
              }}
            >
              {sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
            </button>
            <button
              type="button"
              className="tf-icon-btn tf-mobile-only"
              aria-controls="tf-sidebar"
              aria-expanded={sidebarOpen}
              onClick={() => setSidebarOpen(true)}
              aria-label={tr('打开导航侧边栏')}
            >
              <Menu size={18} />
            </button>

            {activeView === 'global' ? (
              <h1 className="tf-goal-title">{tr('总览')}</h1>
            ) : selectedGoal ? (
              <>
                <h1
                  className="tf-clamp-1"
                  style={{
                    margin: 0,
                    fontSize: 'var(--text-lead)',
                    fontWeight: 600,
                    letterSpacing: '-0.02em',
                  }}
                >
                  <span className="tf-goal-title" title={[goalLabel(selectedGoal), goalDescription(selectedGoal)].filter(Boolean).join('\n')}>
                    <span className="tf-clamp-1">{goalLabel(selectedGoal)}</span>
                  </span>
                </h1>
                {selectedGoal.archived && <span className="tf-badge">{tr('已归档')}</span>}
                {selectedGoal.remote ? (
                  <button
                    type="button"
                    className="tf-badge tf-mono tf-goal-cwd"
                    onClick={() => setImportMode('remote')}
                    aria-label={tr('查看 SSH 会话')}
                    title={remoteInfo}
                    style={{ maxWidth: 280, flexShrink: 1, minWidth: 0, cursor: 'pointer' }}
                  >
                    <span className="tf-clamp-1">
                      SSH · {selectedGoal.remote.sshTarget}:{selectedGoal.remote.remoteCwd}
                    </span>
                  </button>
                ) : selectedGoal.cwd ? (
                  <span className="tf-clamp-1 tf-goal-cwd" title={selectedGoal.cwd}>
                    {shortPath(selectedGoal.cwd)}
                  </span>
                ) : null}
                {livePointCount > 0 && (
                  <span className="tf-badge tf-badge-running tf-tabular">
                    <span className="tf-dot tf-dot-running-live" />
                    <span>{livePointCount} {tr('运行中')}</span>
                  </span>
                )}
                <div className="tf-goal-tools">
                  <button type="button" className="tf-btn tf-btn-ghost" popoverTarget="tf-usage-info"
                    aria-label={tr('用量')} title={tr('用量')}>
                    <ChartNoAxesColumn size={16} aria-hidden="true" />
                    <span>{tr('用量')}</span>
                  </button>
                  <button type="button" className="tf-btn tf-btn-ghost" aria-haspopup="dialog"
                    aria-label={tr('目标设置')} title={tr('目标的名称、背景和工作目录')}
                    onClick={() => setGoalModal({ goal: selectedGoal, focusBackground: true })}>
                    <SlidersHorizontal size={16} aria-hidden="true" />
                    <span>{tr('目标设置')}</span>
                  </button>
                </div>
                <div id="tf-usage-info" className="tf-popover" popover="auto" key={selectedGoal.id}>
                  <strong>{tr('用量')}</strong>
                  {(selectedGoal.archived || livePointCount > 0) && (
                    <p>{[selectedGoal.archived && tr('已归档'), livePointCount > 0 && `${livePointCount} ${tr('运行中')}`].filter(Boolean).join(' · ')}</p>
                  )}
                  <p>{tr('「{0}」全部探索点的累计用量，共 {1} 次运行。', goalLabel(selectedGoal), goalRuns.length)}</p>
                  <UsagePanel usage={ledger && ledger.usage} runs={goalRuns} />
                  {selectedGoal.remote && (
                    <>
                      <PathField label={`SSH · ${selectedGoal.remote.sshTarget}`} path={selectedGoal.remote.remoteCwd} />
                      <button type="button" className="tf-btn" popoverTarget="tf-usage-info" popoverTargetAction="hide"
                        onClick={() => setImportMode('remote')}>
                        {tr('查看 SSH 会话')}
                      </button>
                    </>
                  )}
                  {selectedGoal.cwd && (
                    <PathField label={selectedGoal.remote ? tr('本地暂存目录') : tr('工作目录')} path={selectedGoal.cwd} />
                  )}
                </div>
              </>
            ) : (
              <span
                style={{
                  fontWeight: 600,
                  fontSize: 'var(--text-lead)',
                  color: 'var(--color-muted)',
                }}
              >
                Trifold
              </span>
            )}
          </div>
        </header>

        {/* Main Workspace Body */}
        <div className="tf-workspace-body" data-view={activeView}>
          {goalsStatus === 'loading' ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: 'var(--color-muted)',
              }}
            >
              <Loader2 size={16} className="animate-spin" />
              <span>{tr('正在连接 Trifold 控制面…')}</span>
            </div>
          ) : !selectedGoal ? (
            <EmptyGoalWorkspace onCreateGoal={handleCreateGoal} />
          ) : activeView === 'global' ? (
            <GlobalInbox goals={goals} current={snapshot?.goal.id === selectedGoalId ? snapshot : null}
              refreshRef={refreshInbox}
              onAnswer={(scope, id, body) => handleAnswerPoint(id, body, scope)}
              onPointUpdated={point => {
                setSnapshot(prev => prev && prev.goal.id === point.goalId
                  ? { ...prev, points: prev.points.map(p => p.id === point.id ? point : p) }
                  : prev);
              }}
              onError={message => pushToast(message, 'error')}
              onOpen={point => {
                // Re-fit onto the jumped node instead of restoring a stale cached viewport.
                viewports.current.delete(point.goalId);
                setFocusedTaskId(null);
                navigate({ goal: point.goalId, view: 'graph', point: point.id });
              }} />
          ) : graphError && !snapshot ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 12,
                padding: 24,
              }}
            >
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  color: 'var(--color-danger)',
                }}
              >
                <AlertCircle size={18} />
                <span>{tr('加载图谱失败：')}{graphError}</span>
              </div>
              <button
                type="button"
                className="tf-btn"
                onClick={() => selectedGoalId && void refreshGraph(selectedGoalId)}
              >
                {tr('重试')}
              </button>
            </div>
          ) : loadingGraph && !snapshot ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: 'var(--color-muted)',
              }}
            >
              <Loader2 size={16} className="animate-spin" />
              <span>{tr('加载目标图谱…')}</span>
            </div>
          ) : (
            <RemoteFiles.Provider value={!!selectedGoal.remote}>
            <RunProgressProvider key={selectedGoalId} ref={recordProgress} snapshot={snapshot} connected={sseState.connected}>
              <div className="tf-view">
              <div className="tf-viewbar">
                <div className="tf-viewtabs" role="tablist" aria-label={tr('视图切换')}>
                  {([
                    ['graph', Workflow, '图谱'],
                    ['list', List, '列表'],
                    ['inbox', Inbox, '待处理'],
                  ] as const).map(([view, Icon, label]) => (
                    <button key={view} type="button" role="tab" className="tf-viewtab" data-view={view}
                      aria-selected={activeView === view} onClick={() => navigate({ view })}>
                      <Icon size={16} aria-hidden="true" />
                      <span>{tr(label)}</span>
                      {view === 'inbox' && attentionCount > 0 && <b className="tf-tabular">{attentionCount}</b>}
                    </button>
                  ))}
                </div>
                <RunActions
                  disabled={snapshot?.goal.id !== selectedGoalId}
                  goal={selectedGoal}
                  onToggleAutoAdvance={(autoAdvance) => handleUpdateGoal(selectedGoal.id, { autoAdvance })}
                  harnesses={healthError ? [] : health?.harnesses}
                  readyPointIds={readyPointIds}
                  staleCount={staleCount}
                  readyWithStaleCount={readyWithStaleCount}
                  runningCount={livePointCount}
                  paused={selectedGoal.autoAdvance && activePoints.some(p => p.status === 'failed')}
                  refillable={refillable}
                  runningReady={runningReady}
                  onRunReady={handleRunReady}
                >
                  <button type="button" className="tf-btn tf-btn-primary"
                    disabled={snapshot?.goal.id !== selectedGoalId}
                    onClick={() => void openCreatePoint({ taskId: focusedTaskId })}>
                    <Plus size={16} />
                    <span>{tr('新建点')}</span>
                  </button>
                </RunActions>
              </div>
              <TaskArchive key={`archive ${selectedGoal.id}`} groups={archivedTasks}
                onRestore={id => handleArchiveTask(id, false)} onSelect={handleSelectPoint} />
              {activeView === 'graph' && snapshot?.goal.id === selectedGoal.id && (
                <GraphCanvas
                  key={snapshot.goal.id}
                  goalId={snapshot.goal.id}
                  harnesses={health?.harnesses}
                  settings={health?.settings}
                  viewports={viewports}
                  pointsById={planPoints ?? pointsById}
                  archivedInputs={archivedInputs}
                  onArchiveTask={handleArchiveTask}
                  runsByPoint={runsByPoint}
                  tasks={planGraph?.tasks ?? activeTasks}
                  points={planGraph?.points ?? activePoints}
                  edges={planGraph?.edges ?? edges}
                  preview={planGraph}
                  previewKey={planGraph ? planPreview?.createdAt : undefined}
                  crossReads={crossReads}
                  liveRunIds={liveRunIds}
                  selectedPointId={planGraph ? planFocus : selectedPointId}
                  focusedTaskId={focusedTaskId}
                  foldState={foldState}
                  defaultGraphFold={defaultGraphFold}
                  onUpdateFoldState={(updater) => updateFoldState(snapshot.goal.id, updater)}
                  onSelectPoint={(id, tab) => planGraph ? (setPlanFocus(id), setPlanOpen(true)) : handleSelectPoint(id, tab)}
                  onClearSelection={() => planGraph ? setPlanFocus(null) : (navigate({ point: null }), setJumpBackStack([]))}
                  onOpenCreatePoint={(taskId) => void openCreatePoint({ taskId })}
                  onContinuePoint={(point) =>
                    void openCreatePoint({
                      taskId: point.taskId,
                      continueFromPointId: point.id,
                    })
                  }
                />
              )}

              {activeView === 'inbox' && (
                <InboxView
                  pointsById={pointsById}
                  autoAdvance={selectedGoal.autoAdvance}
                  runLimit={runLimit(selectedGoal)}
                  runningCount={livePointCount}
                  readyWithStaleCount={readyWithStaleCount}
                  tasks={activeTasks}
                  points={activePoints}
                  edges={edges}
                  runsByPoint={runsByPoint}
                  onAnswerPoint={handleAnswerPoint}
                  unfinishedInputTitles={unfinishedInputTitles}
                  selectedPointId={selectedPointId}
                  onRunPoint={handleRunPoint}
                  onRunAllStale={() => handleRunReady(true)}
                  onSelectPoint={(id, tab) => handleSelectPoint(id, tab)}
                  onReturnToGraph={() => navigate({ view: 'graph' })}
                />
              )}

              {activeView === 'list' && (
                <ListView
                  usageByPoint={ledger?.byPoint}
                  pointsById={pointsById}
                  archivedInputs={archivedInputs}
                  onArchiveTask={handleArchiveTask}
                  tasks={activeTasks}
                  points={activePoints}
                  edges={edges}
                  runsByPoint={runsByPoint}
                  crossReads={crossReads}
                  liveRunIds={liveRunIds}
                  selectedPointId={selectedPointId}
                  focusedTaskId={focusedTaskId}
                  onSelectPoint={(id, tab) => handleSelectPoint(id, tab)}
                  onRunPoint={handleRunPoint}
                  onStopPoint={handleStopPoint}
                />
              )}

              <CommandBar
                key={`command ${selectedGoal.id}`}
                drafts={planDrafts}
                disabled={snapshot?.goal.id !== selectedGoalId}
                goal={selectedGoal}
                harnesses={healthError ? [] : health?.harnesses}
                readyPointIds={readyPointIds}
                onOpenPoint={handleSelectPoint}
                onOpenHarnesses={() => setSettingsTab('harnesses')}
                pointsById={pointsById}
                edges={edges}
                reviewOpen={planOpen}
                onToggleReview={() => togglePlan(!planOpen)}
                onPlan={handlePlan}
                onCancelPlan={() => selectedGoalId && planAborts.current.get(selectedGoalId)?.abort()}
                onApplyPreview={handleApplyPreview}
                defaultHarness={health?.settings?.defaultHarness}
                activePoints={activePoints}
                onOpenInbox={activeView === 'inbox' ? undefined : () => {
                  const blocker = activePoints.find(p => p.status === 'failed');
                  if (blocker) handleSelectPoint(blocker.id, 'overview', false, 'inbox');
                  else navigate({ view: 'inbox' });
                }}
              />
              </div>

              {/* Right Point Microscope Drawer — Opens cleanly on selection */}
              {planGraph && planPoints && previewPlan && planOpen && planPreview!.items.length > 0 && (
                <PlanReview plan={previewPlan} instructions={[...planPreview!.earlier ?? [], planPreview!.instruction]} adjusted={!!planPreview!.adjusted} items={planPreview!.items} removed={planPreview!.removed} checking={!!planPreview!.checking}
                  onAdjust={handleAdjustPreview} before={pointsById} after={planPoints} tasksBefore={activeTasks} tasks={planGraph.tasks} edges={edges} runsByPoint={runsByPoint}
                  defaultHarness={health?.settings?.defaultHarness ?? 'codex'} harnesses={health?.harnesses ?? []} settings={health?.settings}
                  focus={planFocus} onFocus={setPlanFocus} onClose={() => togglePlan(false)} />
              )}
              {!planGraph && selectedPoint && (
                <PointDrawer
                  key={selectedPoint.id}
                  usage={ledger && ledger.byPoint[selectedPoint.id]}
                  point={selectedPoint}
                  deleting={Boolean(
                    deletingTarget && (
                      deletingTarget.pointId === selectedPoint.id ||
                      deletingTarget.taskId === selectedPoint.taskId ||
                      deletingTarget.goalId === selectedPoint.goalId
                    ),
                  )}
                  canStop={isPointLive(selectedPoint, liveRunIds)}
                  original={starter ? snapshot?.points.find(p => p.id === selectedPoint.id) : undefined}
                  goals={goals}
                  tasks={tasks}
                  allPoints={points}
                  edges={edges}
                  runsByPoint={runsByPoint}
                  crossReads={crossReads}
                  liveRunIds={liveRunIds}
                  resuming={snapshot?.resumingPointIds?.includes(selectedPoint.id) ?? false}
                  harnesses={health?.harnesses ?? []}
                  settings={health?.settings}
                  tab={route.tab}
                  setTab={tab => navigate({ tab })}
                  timelineScope={route.scope}
                  setTimelineScope={scope => navigate({ scope })}
                  liveEventTick={liveEventTick}
                  liveStream={liveStream}
                  jumpBackPoint={
                    jumpBackStack[jumpBackStack.length - 1] ?? null
                  }
                  onJumpBack={handleJumpBack}
                  onNavigatePoint={(id, tab, recordBack) =>
                    handleSelectPoint(id, tab, recordBack)
                  }
                  onClose={() => {
                    navigate({ point: null });
                    setJumpBackStack([]);
                  }}
                  onUpdatePoint={handleUpdatePoint}
                  onMovePoint={handleMovePoint}
                  onDeletePoint={handleDeletePoint}
                  onAnswerPoint={handleAnswerPoint}
                  onRunPoint={handleRunPoint}
                  onStopPoint={handleStopPoint}
                  onContinuePoint={(point) =>
                    void openCreatePoint({
                      taskId: point.taskId,
                      continueFromPointId: point.id,
                    })
                  }
                  onForkPoint={handleForkPoint}
                  onCreateEdge={handleCreateEdge}
                  onDeleteEdge={handleDeleteEdge}
                />
              )}
            </RunProgressProvider>
            </RemoteFiles.Provider>
          )}
        </div>
      </main>

      {/* Modals & Floating Composer */}
      {activeCreateDraft && activeView !== 'global' && (
        <CreatePointModal
          draft={activeCreateDraft}
          checking={refreshingHealth}
          checkFailed={Boolean(healthError)}
          onOpenHarnesses={() => setSettingsTab('harnesses')}
          tasks={activeTasks}
          points={activePoints}
          harnesses={health?.harnesses ?? []}
          settings={health?.settings}
          continueFromPoint={
            activeCreateDraft.continueFromPointId
              ? points.find((p) => p.id === activeCreateDraft.continueFromPointId) ?? null
              : null
          }
          onUpdateDraft={(updater) =>
            setCreatePointDraft((prev) => (prev && prev.goalId === selectedGoalId ? updater(prev) : prev))
          }
          onToggleMinimize={(minimized) => {
            const focusToken = minimized ? activeCreateDraft.focusToken : ++createFocusSeqRef.current;
            setCreatePointDraft((prev) =>
              prev && prev.goalId === selectedGoalId ? { ...prev, minimized, focusToken } : prev,
            );
          }}
          onClose={() => setCreatePointDraft(null)}
          onCreate={handleCreatePoint}
        />
      )}

      {goalModal && (
        <GoalModal
          key={goalModal.goal?.id ?? 'new'}
          {...goalModal}
          goals={goals}
          autoSpawnedCount={autoSpawnedCount}
          fullAccess={health?.settings?.permissionMode === 'full-access'}
          onClose={() => setGoalModal(null)}
          onCreate={handleCreateGoal}
          onUpdate={handleUpdateGoal}
        />
      )}

      {movingTaskId && (() => {
        const task = tasks.find((t) => t.id === movingTaskId);
        return task ? (
          <MoveTaskModal
            key={task.id}
            task={task}
            goals={goals}
            points={points}
            edges={edges}
            liveRunIds={liveRunIds}
            onClose={() => setMovingTaskId(null)}
            onConfirm={handleMoveTask}
          />
        ) : null;
      })()}

      {importMode && (
        <ImportSessionModal
          mode={importMode}
          onModeChange={setImportMode}
          key={JSON.stringify([selectedGoalId, selectedGoal?.remote])}
          goal={selectedGoal}
          tasks={activeTasks}
          harnesses={healthError ? [] : health?.harnesses ?? []}
          defaultHarness={health?.settings?.defaultHarness}
          defaultTaskId={focusedTaskId}
          onClose={() => setImportMode(null)}
          onImport={handleImportNativeSession}
          onCommit={handleCommitGoals}
        />
      )}

      <SettingsModal
        tab={settingsTab}
        connected={sseState.connected}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onTabChange={setSettingsTab}
        onClose={() => setSettingsTab(null)}
        health={health}
        healthError={healthError}
        refreshingHealth={refreshingHealth}
        onRefreshHealth={handleRefreshHealth}
        onUpdateSettings={handleUpdateSettings}
      />

      {/* Non-intrusive Hairline Toast Stack */}
      {toasts.length > 0 && (
        <div className="tf-toast-stack" role="status" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className="tf-toast" data-tone={t.tone}>
              <span>{t.message}</span>
              {/* A passing message goes by itself. Its button would only catch a second click meant for what is below. */}
              {t.tone === 'error' && (
              <button
                type="button"
                className="tf-icon-btn"
                style={{ width: 20, height: 20, flexShrink: 0 }}
                onClick={() =>
                  setToasts((prev) => prev.filter((item) => item.id !== t.id))
                }
                aria-label={tr('关闭通知')}
              >
                <X size={13} />
              </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyGoalWorkspace({
  onCreateGoal,
}: {
  onCreateGoal: (data: {
    title: string;
    description?: string;
    cwd?: string;
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [cwd, setCwd] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);

  const handlePick = async () => {
    setPickError(null);
    try {
      const { path } = await pickDirectory(cwd.trim() || undefined);
      if (path) setCwd(path);
    } catch (err) {
      setPickError(getErrorMessage(err));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !cwd.trim() || submitting) return;
    setSubmitting(true);
    try {
      await onCreateGoal({
        title: title.trim(),
        cwd: cwd.trim(),
        description: description.trim() || undefined,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        flex: 1,
        overflowY: 'auto',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <form
        onSubmit={handleSubmit}
        style={{
          width: '100%',
          maxWidth: 480,
          padding: 24,
          borderRadius: 'var(--radius-card)',
          border: '1px solid var(--color-border)',
          background: 'var(--color-surface)',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <TrifoldLogo size={22} />
          <h2
            style={{
              margin: 0,
              fontSize: 'var(--text-heading)',
              fontWeight: 600,
              letterSpacing: '-0.02em',
            }}
          >
            {tr('创建第一个目标')}
          </h2>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label
            htmlFor="empty-goal-title"
            style={{
              fontSize: 'var(--text-caption)',
              fontWeight: 500,
              color: 'var(--color-body)',
            }}
          >
            {tr('目标名称')}
          </label>
          <input
            id="empty-goal-title"
            className="tf-input"
            placeholder={tr('例如：给新同事写一份项目上手指南')}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            autoFocus
            required
          />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label
            htmlFor="empty-goal-cwd"
            style={{
              fontSize: 'var(--text-caption)',
              fontWeight: 500,
              color: 'var(--color-body)',
            }}
          >
            {tr('工作目录（Agent 会在这里读写文件）')}
          </label>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              id="empty-goal-cwd"
              className="tf-input tf-mono"
              style={{ fontSize: 'var(--text-caption)', flex: 1, minWidth: 0 }}
              placeholder="/path/to/workspace"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              required
            />
            <button type="button" className="tf-btn" onClick={() => void handlePick()}>
              {tr('选择文件夹')}
            </button>
          </div>
          {pickError && (
            <div role="alert" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-danger)' }}>
              {pickError}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label
            htmlFor="empty-goal-desc"
            style={{
              fontSize: 'var(--text-caption)',
              fontWeight: 500,
              color: 'var(--color-body)',
            }}
          >
            {tr('背景说明（可选）')}
          </label>
          <textarea
            id="empty-goal-desc"
            className="tf-textarea"
            rows={2}
            placeholder={tr('例如：面向第一次接触项目的人，只写步骤，不改代码。')}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
          <button
            type="submit"
            className="tf-btn tf-btn-primary"
            disabled={!title.trim() || !cwd.trim() || submitting}
          >
            {submitting ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Plus size={14} />
            )}
            <span>{tr('创建目标')}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
