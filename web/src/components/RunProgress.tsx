import {
  createContext, useContext, useEffect, useImperativeHandle, useMemo, useState,
  type ReactNode, type Ref,
} from 'react';
import type { GoalGraphSnapshot, SessionEvent, TrifoldSseEvent } from '../../../shared/types.ts';
import { EVENT_KIND_LABEL } from '../lib/diagnostics.ts';
import { tr, type Message } from '../lib/i18n.ts';
import { runningRunId } from '../lib/layout.ts';

const QUIET_MS = 60_000;

interface Activity {
  at: number;
  phase: Message;
  tool?: string;
}

function summarize(event: TrifoldSseEvent): Activity {
  const at = Date.now();
  if (event.type === 'run.delta') return { at, phase: '正在输出' };
  const row = event.payload as SessionEvent | undefined;
  if (!row || !Object.hasOwn(EVENT_KIND_LABEL, row.kind)) return { at, phase: '等待新事件' };
  const phase = row.contextCompacted ? '压缩' : row.status === 'error' ? '错误' : EVENT_KIND_LABEL[row.kind];
  // Keep just a short label, not the event text or raw payload.
  const tool = row.kind === 'tool_call' || row.kind === 'tool_result'
    ? (row.toolName || row.title)?.slice(0, 80) : undefined;
  return { at, phase, tool };
}

type ProgressByRun = Map<string, Activity & { elapsed: number; quiet: number }>;
const Progress = createContext<ProgressByRun>(new Map());

export function RunProgressProvider({ snapshot, connected, ref, children }: {
  snapshot: GoalGraphSnapshot | null;
  connected: boolean;
  ref: Ref<(event: TrifoldSseEvent) => void>;
  children: ReactNode;
}) {
  const [activity, setActivity] = useState(new Map<string, Activity>());
  const [now, setNow] = useState(Date.now);
  const running = useMemo(() => {
    if (!snapshot?.liveRunIds.length) return [];
    const runs = [];
    for (const point of snapshot.points) {
      const id = runningRunId(point, snapshot.liveRunIds);
      if (!id) continue;
      const run = snapshot.runsByPoint[point.id]?.find(r => r.id === id);
      if (run?.status === 'running') runs.push(run);
    }
    return runs;
  }, [snapshot]);

  // Events can precede the debounced graph refresh. Buffer only the latest phase per Run.
  useImperativeHandle(ref, () => event => {
    const { runId } = event;
    if (!runId || (event.type !== 'run.event' && event.type !== 'run.delta')) return;
    const next = summarize(event);
    setActivity(prev => new Map(prev).set(runId, next));
  }, []);

  useEffect(() => {
    // SSE has no replay. Count silence only while we could have observed events.
    const at = Date.now();
    setActivity(prev => connected
      ? new Map(running.map(run => [run.id, prev.get(run.id) ?? { at, phase: '等待新事件' }]))
      : new Map());
  }, [running, connected]);

  const ticking = running.length > 0;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  const progress: ProgressByRun = new Map();
  for (const run of running) {
    const last = activity.get(run.id) ?? { at: now, phase: connected ? '等待新事件' : '实时事件流重连中…' };
    progress.set(run.id, {
      ...last,
      elapsed: now - Date.parse(run.startedAt),
      quiet: connected ? now - last.at : 0,
    });
  }
  return <Progress value={progress}>{children}</Progress>;
}

function clock(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  return (hours ? hours + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}

export function RunProgress({ runId }: { runId: string }) {
  const progress = useContext(Progress).get(runId);
  if (!progress) return null;
  const { elapsed, quiet, phase, tool } = progress;
  const summary = tool ? tr(phase) + ' · ' + tool : tr(phase);
  return (
    <div className="tf-run-progress">
      <span className="tf-clamp-1" title={summary}>{summary}</span>
      <span className="tf-tabular">
        {tr('已运行 {0}', clock(elapsed))}
        {quiet >= QUIET_MS && <span className="tf-run-quiet"> · {tr('{0} 无新输出', clock(quiet))}</span>}
      </span>
    </div>
  );
}
