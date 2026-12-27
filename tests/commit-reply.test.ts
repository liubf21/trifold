import assert from 'node:assert/strict';
import test from 'node:test';
import type { Point, Run, SessionEvent, SessionView } from '../shared/types.ts';
import {
  COMMIT_GRAPH_OP_TITLE,
  COMMIT_REPLY_SCAN_LIMIT,
  findCommitRun,
  loadPostCommitReply,
  normalizePostCommitReply,
  selectPostCommitMessage,
  type SessionFetcher,
} from '../web/src/lib/commit-reply.ts';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'r_1',
    pointId: 'p_1',
    pointVersion: 1,
    upstreamVersions: {},
    goalId: 'g_1',
    harness: 'agy',
    model: 'default',
    mode: 'fresh',
    status: 'done',
    pid: null,
    nativeSessionId: null,
    nativeSessionPath: null,
    nativeAnchorId: null,
    eventsPath: '/tmp/events.jsonl',
    compiledPrompt: 'Prompt',
    error: null,
    usage: null,
    startedAt: '2026-12-26T10:00:00.000Z',
    endedAt: '2026-12-26T10:05:00.000Z',
    ...overrides,
  };
}

function makeEvent(overrides: Partial<SessionEvent> & Pick<SessionEvent, 'index' | 'kind'>): SessionEvent {
  return {
    timestamp: '2026-12-26T10:01:00.000Z',
    title: overrides.kind === 'message' ? 'Antigravity' : COMMIT_GRAPH_OP_TITLE,
    text: '',
    ...overrides,
  };
}

function makeView(runId: string, events: SessionEvent[], totalEvents = events.length): SessionView {
  return {
    level: 'slice',
    pointId: 'p_1',
    runId,
    harness: 'agy',
    nativeSessionId: null,
    nativeSessionPath: null,
    card: {
      pointId: 'p_1',
      title: 'Test',
      status: 'done',
      harness: 'agy',
      version: 2,
      lockedByHuman: false,
      conclusion: null,
      pendingQuestion: null,
      staleReason: null,
      staleCodes: [],
      nativeSessionId: null,
      crossReads: [],
    },
    totalEvents,
    from: 0,
    limit: COMMIT_REPLY_SCAN_LIMIT,
    events,
  };
}

test('findCommitRun matches only finished runs covering an agent_commit timestamp', () => {
  const r1 = makeRun({
    id: 'r_1',
    startedAt: '2026-12-26T10:00:00.000Z',
    endedAt: '2026-12-26T10:05:00.000Z',
    status: 'done',
  });
  const r2Failed = makeRun({
    id: 'r_2',
    startedAt: '2026-12-26T10:10:00.000Z',
    endedAt: '2026-12-26T10:11:00.000Z',
    status: 'failed',
  });
  const r3Running = makeRun({
    id: 'r_3',
    startedAt: '2026-12-26T10:20:00.000Z',
    endedAt: null,
    status: 'running',
  });

  const point: Pick<Point, 'conclusion'> = {
    conclusion: {
      summary: 'Compact summary',
      artifacts: ['src/app.ts'],
      highlights: [],
      updatedAt: '2026-12-26T10:04:30.000Z',
      source: 'agent_commit',
    },
  };

  // Matches the original committing run even when a newer failed run exists first in runsByPoint.
  assert.equal(findCommitRun(point, [r2Failed, r1])?.id, 'r_1');
  // Skips a run that is still live in liveRunIds.
  assert.equal(findCommitRun(point, [r2Failed, r1], ['r_1']), undefined);
  // Skips a still-running run.
  assert.equal(
    findCommitRun({
      conclusion: { ...point.conclusion!, updatedAt: '2026-12-26T10:20:30.000Z' },
    }, [r3Running]),
    undefined,
  );
  // Ignores stream_extract, human_edit, native_import, and manual out-of-window patches.
  assert.equal(
    findCommitRun({ conclusion: { ...point.conclusion!, source: 'stream_extract' } }, [r1]),
    undefined,
  );
  assert.equal(
    findCommitRun({ conclusion: { ...point.conclusion!, source: 'human_edit' } }, [r1]),
    undefined,
  );
  assert.equal(
    findCommitRun({ conclusion: { ...point.conclusion!, updatedAt: '2026-12-26T10:09:00.000Z' } }, [r2Failed, r1]),
    undefined,
  );
});

test('selectPostCommitMessage picks only the final non-blank message after a commit graph_op', () => {
  const preCommit = makeEvent({ index: 2, kind: 'message', text: 'Pre-commit progress update' });
  const otherOp = makeEvent({ index: 3, kind: 'graph_op', title: 'Agent 派生新节点 (spawn-point)', text: 'Child' });
  const commitOp = makeEvent({ index: 5, kind: 'graph_op', title: COMMIT_GRAPH_OP_TITLE, text: 'Compact summary' });
  const postReply = makeEvent({ index: 7, kind: 'message', text: 'Full final reply after commit' });
  const blankAfter = makeEvent({ index: 8, kind: 'message', text: '   \n  ' });

  // No commit graph_op -> null (never leaks pre-commit chatter).
  assert.equal(selectPostCommitMessage([preCommit, otherOp]), null);
  // Commit with no message afterwards -> null.
  assert.equal(selectPostCommitMessage([preCommit, commitOp]), null);
  // Commit followed by blank message -> null.
  assert.equal(selectPostCommitMessage([preCommit, commitOp, blankAfter]), null);
  // Commit followed by message and trailing blank message -> picks non-blank post-commit message.
  assert.equal(selectPostCommitMessage([preCommit, commitOp, postReply, blankAfter])?.index, 7);
});

test('normalizePostCommitReply suppresses blank or duplicate replies', () => {
  assert.equal(
    normalizePostCommitReply(makeEvent({ index: 7, kind: 'message', text: '  Same text  ' }), 'Same text'),
    null,
  );
  assert.equal(
    normalizePostCommitReply(makeEvent({ index: 7, kind: 'message', text: '   ' }), 'Summary'),
    null,
  );
  assert.deepEqual(
    normalizePostCommitReply(makeEvent({ index: 7, kind: 'message', text: 'Detailed report' }), 'Summary'),
    { index: 7, text: 'Detailed report' },
  );
});

test('loadPostCommitReply returns untruncated short replies in one call and fetches full text for truncated replies', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const shortFetcher: SessionFetcher = async (_pointId, params) => {
    calls.push({ ...params });
    return makeView('r_1', [
      makeEvent({ index: 4, kind: 'graph_op', title: COMMIT_GRAPH_OP_TITLE, text: 'Short summary' }),
      makeEvent({ index: 6, kind: 'message', text: 'Complete short final reply.' }),
    ]);
  };
  const shortResult = await loadPostCommitReply(shortFetcher, 'p_1', 'r_1', 'Short summary');
  assert.deepEqual(shortResult, { index: 6, text: 'Complete short final reply.' });
  assert.equal(calls.length, 1);

  const longText = 'Opening section\n\n' + 'detail-line '.repeat(500) + '\n\nEND_MARKER';
  const longCalls: Array<Record<string, unknown>> = [];
  const longFetcher: SessionFetcher = async (_pointId, params) => {
    longCalls.push({ ...params });
    if (params?.eventIndex === 109) {
      return makeView('r_1', [makeEvent({ index: 109, kind: 'message', text: longText })], 1);
    }
    return makeView('r_1', [
      makeEvent({ index: 103, kind: 'message', text: 'Pre-commit progress' }),
      makeEvent({ index: 107, kind: 'graph_op', title: COMMIT_GRAPH_OP_TITLE, text: 'Compact summary' }),
      makeEvent({
        index: 109,
        kind: 'message',
        text: longText.slice(0, 240),
        truncated: true,
        originalLength: longText.length,
      }),
    ]);
  };
  const longResult = await loadPostCommitReply(longFetcher, 'p_1', 'r_1', 'Compact summary');
  assert.deepEqual(longResult, { index: 109, text: longText });
  assert.equal(longCalls.length, 2);
  assert.equal(longCalls[1].eventIndex, 109);
  assert.equal('maxChars' in longCalls[1], false);
});

test('loadPostCommitReply scans the tail page on long runs and fails closed on runId mismatch', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const pagedFetcher: SessionFetcher = async (_pointId, params) => {
    calls.push({ ...params });
    if (params?.from === 0) {
      return makeView(
        'r_long',
        Array.from({ length: COMMIT_REPLY_SCAN_LIMIT }, (_, i) => makeEvent({ index: i, kind: 'message', text: `m${i}` })),
        250,
      );
    }
    assert.equal(params?.from, 50);
    return makeView(
      'r_long',
      [
        makeEvent({ index: 248, kind: 'graph_op', title: COMMIT_GRAPH_OP_TITLE, text: 'Summary' }),
        makeEvent({ index: 249, kind: 'message', text: 'Tail page final reply' }),
      ],
      250,
    );
  };
  const paged = await loadPostCommitReply(pagedFetcher, 'p_1', 'r_long', 'Summary');
  assert.deepEqual(paged, { index: 249, text: 'Tail page final reply' });
  assert.equal(calls.length, 2);

  const mismatchedFetcher: SessionFetcher = async () => makeView('r_other', [
    makeEvent({ index: 1, kind: 'graph_op', title: COMMIT_GRAPH_OP_TITLE, text: 'Summary' }),
    makeEvent({ index: 2, kind: 'message', text: 'Wrong run reply' }),
  ]);
  assert.equal(await loadPostCommitReply(mismatchedFetcher, 'p_1', 'r_expected', 'Summary'), null);
});

test('loadPostCommitReply walks backwards across pages when more than 200 filtered events follow an early commit', async () => {
  const total = 450;
  const allEvents: SessionEvent[] = Array.from({ length: total }, (_, i) => {
    if (i === 5) return makeEvent({ index: i, kind: 'graph_op', title: COMMIT_GRAPH_OP_TITLE, text: 'Early summary' });
    if (i === 449) return makeEvent({ index: i, kind: 'message', text: 'Final reply after 444 messages' });
    return makeEvent({ index: i, kind: 'message', text: `msg-${i}` });
  });
  const calls: Array<{ from?: number; limit?: number }> = [];
  const fetcher: SessionFetcher = async (_pointId, params) => {
    calls.push({ from: params?.from, limit: params?.limit });
    const from = params?.from ?? 0;
    const limit = params?.limit ?? COMMIT_REPLY_SCAN_LIMIT;
    return makeView('r_early', allEvents.slice(from, from + limit), total);
  };

  const reply = await loadPostCommitReply(fetcher, 'p_1', 'r_early', 'Early summary');
  assert.deepEqual(reply, { index: 449, text: 'Final reply after 444 messages' });
  // Initial page [0, 200), tail [250, 450), middle [50, 250); [0, 50) reuses firstPage without refetching.
  assert.deepEqual(calls, [
    { from: 0, limit: 200 },
    { from: 250, limit: 200 },
    { from: 50, limit: 200 },
  ]);
});
