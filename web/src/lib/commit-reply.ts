import {
  COMMIT_GRAPH_OP_TITLE,
  type Point,
  type RunSummary,
  type SessionEvent,
  type SessionEventKind,
  type SessionView,
} from '../../../shared/types.ts';

export { COMMIT_GRAPH_OP_TITLE };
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
export function findCommitRun<R extends RunSummary = RunSummary>(
  point: Pick<Point, 'conclusion'>,
  runs: readonly R[],
  liveRunIds: readonly string[] = [],
): R | undefined {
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

function findLastCommitIndex(events: readonly SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.kind === 'graph_op' && ev.title === COMMIT_GRAPH_OP_TITLE) return i;
  }
  return -1;
}

function findLastNonBlankMessage(events: readonly SessionEvent[], afterIndex = -1): SessionEvent | null {
  for (let i = events.length - 1; i > afterIndex; i--) {
    const ev = events[i];
    if (ev.kind === 'message' && ev.text.trim().length > 0) return ev;
  }
  return null;
}

/** Pick the last non-blank assistant message emitted after the commit graph_op. */
export function selectPostCommitMessage(events: readonly SessionEvent[]): SessionEvent | null {
  const commitPos = findLastCommitIndex(events);
  if (commitPos < 0) return null;
  return findLastNonBlankMessage(events, commitPos);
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

  let candidate: SessionEvent | null = null;
  if (firstPage.totalEvents <= firstPage.events.length) {
    candidate = selectPostCommitMessage(firstPage.events);
  } else {
    // Walk backwards from the tail so even an early commit followed by >200 filtered events is found.
    let laterMessage: SessionEvent | null = null;
    let cursor = firstPage.totalEvents;
    while (cursor > 0) {
      const from = Math.max(0, cursor - COMMIT_REPLY_SCAN_LIMIT);
      let pageEvents: readonly SessionEvent[];
      if (from === 0 && cursor <= firstPage.events.length) {
        pageEvents = firstPage.events.slice(0, cursor);
      } else {
        const page = await fetchSession(pointId, {
          level: 'slice',
          kinds: COMMIT_REPLY_KINDS,
          runId,
          from,
          limit: Math.min(COMMIT_REPLY_SCAN_LIMIT, cursor - from),
          previewChars: COMMIT_REPLY_PREVIEW_CHARS,
          signal,
        });
        if (page.runId !== runId) return null;
        pageEvents = page.events;
      }
      const commitPos = findLastCommitIndex(pageEvents);
      if (commitPos >= 0) {
        candidate = laterMessage ?? findLastNonBlankMessage(pageEvents, commitPos);
        break;
      }
      if (!laterMessage) laterMessage = findLastNonBlankMessage(pageEvents);
      cursor = from;
    }
  }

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
