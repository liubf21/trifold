import type { Point, Run, SessionEvent, SessionEventKind, SessionView } from '../../../shared/types.ts';

export const COMMIT_GRAPH_OP_TITLE = 'Agent 提交节点结论 (commit)';
export const COMMIT_REPLY_SCAN_LIMIT = 200;
export const COMMIT_REPLY_PREVIEW_CHARS = 240;

export interface PostCommitReply {
  index: number;
  text: string;
}

export type SessionFetcher = (
  pointId: string,
  params?: {
    level?: 'card' | 'index' | 'slice';
    from?: number;
    limit?: number;
    previewChars?: number;
    eventIndex?: number;
    kinds?: SessionEventKind[];
    runId?: string;
    signal?: AbortSignal;
  },
) => Promise<SessionView>;

const COMMIT_REPLY_KINDS: SessionEventKind[] = ['graph_op', 'message'];

/** Find the finished Run whose execution window produced an explicit agent_commit conclusion. */
export function findCommitRun(
  point: Pick<Point, 'conclusion'>,
  runs: readonly Run[],
  liveRunIds: readonly string[] = [],
): Run | undefined {
  if (point.conclusion?.source !== 'agent_commit') return undefined;
  const commitMs = Date.parse(point.conclusion.updatedAt);
  if (!Number.isFinite(commitMs)) return undefined;
  const live = new Set(liveRunIds);
  return runs.find((run) => {
    if (run.status === 'running' || live.has(run.id)) return false;
    const startMs = Date.parse(run.startedAt);
    const endMs = run.endedAt ? Date.parse(run.endedAt) : Number.POSITIVE_INFINITY;
    return Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= commitMs && commitMs <= endMs;
  });
}

/** Pick the last non-blank assistant message emitted after the commit graph_op. */
export function selectPostCommitMessage(events: readonly SessionEvent[]): SessionEvent | null {
  let commitPos = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.kind === 'graph_op' && ev.title === COMMIT_GRAPH_OP_TITLE) {
      commitPos = i;
      break;
    }
  }
  if (commitPos < 0) return null;
  for (let i = events.length - 1; i > commitPos; i--) {
    const ev = events[i];
    if (ev.kind === 'message' && ev.text.trim().length > 0) return ev;
  }
  return null;
}

/** Keep the post-commit reply only when it adds text beyond the committed summary. */
export function normalizePostCommitReply(
  event: SessionEvent | null | undefined,
  committedSummary: string,
): PostCommitReply | null {
  if (!event || event.kind !== 'message') return null;
  const trimmed = event.text.trim();
  if (!trimmed || trimmed === committedSummary.trim()) return null;
  return { index: event.index, text: event.text };
}

/** Load the full untruncated assistant reply emitted after an agent_commit in the same Run. */
export async function loadPostCommitReply(
  fetchSession: SessionFetcher,
  pointId: string,
  runId: string,
  committedSummary: string,
  signal?: AbortSignal,
): Promise<PostCommitReply | null> {
  const firstPage = await fetchSession(pointId, {
    level: 'slice',
    kinds: COMMIT_REPLY_KINDS,
    runId,
    from: 0,
    limit: COMMIT_REPLY_SCAN_LIMIT,
    previewChars: COMMIT_REPLY_PREVIEW_CHARS,
    signal,
  });
  if (firstPage.runId !== runId) return null;

  let events = firstPage.events;
  if (firstPage.totalEvents > firstPage.events.length) {
    const tailFrom = Math.max(0, firstPage.totalEvents - COMMIT_REPLY_SCAN_LIMIT);
    const tailPage = await fetchSession(pointId, {
      level: 'slice',
      kinds: COMMIT_REPLY_KINDS,
      runId,
      from: tailFrom,
      limit: COMMIT_REPLY_SCAN_LIMIT,
      previewChars: COMMIT_REPLY_PREVIEW_CHARS,
      signal,
    });
    if (tailPage.runId !== runId) return null;
    events = tailPage.events;
  }

  const candidate = selectPostCommitMessage(events);
  if (!candidate) return null;
  if (!candidate.truncated) return normalizePostCommitReply(candidate, committedSummary);

  const fullPage = await fetchSession(pointId, {
    level: 'slice',
    runId,
    eventIndex: candidate.index,
    signal,
  });
  if (fullPage.runId !== runId) return null;
  const full = fullPage.events[0];
  if (!full || full.index !== candidate.index) return null;
  return normalizePostCommitReply(full, committedSummary);
}
