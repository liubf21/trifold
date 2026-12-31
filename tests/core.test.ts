import './clean-env.ts';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, ServerResponse, IncomingMessage } from 'node:http';
import { createConnection, Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { zstdCompressSync } from 'node:zlib';
import { isActiveHumanGate } from '../shared/human-gate.ts';
import { CURSOR_AUTO, effortForAll, HARNESSES, resolveModelChoice } from '../shared/types.ts';
import type {
  GoalRemoteConfig, HarnessKind, HarnessStatus, NativeSessionSummary, Point, PointConclusion, PointDecision, ReasoningEffort, Run, SessionEvent, SshTestResult,
} from '../shared/types.ts';
import { createRequestHandler, FileManagerUnavailableError, PickerUnavailableError, type PickDirectoryResult } from '../server/src/api/router.ts';
import { ensureStarterGoal } from '../server/src/api/seed.ts';
import { HarnessRunner, nativeSessionKey, nativeSessionPoints } from '../server/src/harnesses/runner.ts';
import { extractNativeSessionDigest, readDshSession } from '../server/src/harnesses/native-sessions.ts';
import {
  hasAgySubagentInvocation, hasClaudeMainThreadMessage, hasNativeCompactionBefore, inspectNativeAnchor,
  parseClaudeStreamLine, parseNativeSessionTurns, parseNativeTranscript, readAgyLastCompletedAnchor,
  readCodexLastCompletedTurnId, splitNativeTranscriptIntoTurns,
} from '../server/src/harnesses/parsers.ts';
import { listSshHosts } from '../server/src/harnesses/ssh.ts';
import { InvalidEdgeEndpointError, TrifoldStore } from '../server/src/core/store.ts';
import {
  applyGraphPatch, EdgeConflictError, previewGraphPatch, forkPoint, getDownstreamPointIds, getReadyPoints, GOAL_DESCRIPTION_CHANGED,
  graphPatchProblem, propagateGoalStale, propagateStale, wouldCreateCycle,
} from '../server/src/core/graph.ts';
import { compilePointPrompt, isTrifoldSkillInstalled, planPointContext } from '../server/src/core/context-compiler.ts';
import { nativeSessionCompacted, TrifoldEventBus } from '../server/src/core/events.ts';
import { buildDeterministicOrganizePlan, validateOrganizePlan } from '../server/src/core/session-organizer.ts';
import { computeGraphLayout, projectTasks } from '../web/src/lib/layout.ts';
import { dropItem, keptOps, restoreItem, withTempIds } from '../web/src/lib/plan-preview.ts';
import {
  DEFAULT_RECENT_DONE_HOURS, isDoneFrontierPoint, isRecentDone, parseRecentDoneHours,
  RECENT_DONE_PREVIEW_LIMIT, RECENT_DONE_WINDOW_HOURS_OPTIONS, RECENT_DONE_WINDOW_MS,
  selectGlobalInboxPoints, sortGlobalInboxSections,
} from '../shared/global-inbox.ts';

const conclusion: PointConclusion = {
  summary: 'Validated the data', artifacts: ['report.csv'], highlights: ['OK'],
  updatedAt: new Date().toISOString(), source: 'agent_commit',
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-core-'));
  const store = new TrifoldStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const goal = store.createGoal({ title: 'Market study', description: 'No network', cwd: dir });
  const goalId = goal.id;
  const task = store.createTask({ goalId, title: 'Analysis' });
  const point = (title: string, ...parents: Point[]) => store.createPoint({
    goalId, taskId: task.id, title, prompt: 'Study ' + title, dependsOn: parents.map(p => p.id),
  }).point;
  const run = (p: Point, sessionStrategy?: Run['sessionStrategy']) => store.createRun({
    goalId: p.goalId, pointId: p.id, model: 'test', harness: p.harness, sessionStrategy,
    mode: sessionStrategy && sessionStrategy !== 'fresh' ? 'resume' : 'fresh',
    eventsPath: join(store.runsDir, p.id, 'events.jsonl'), compiledPrompt: 'Analyze',
  });
  return { store, goal, goalId, task, point, run };
}

function nativeSummary(sessionId: string, cwd?: string): NativeSessionSummary {
  return { harness: 'codex', sessionId, cwd, path: sessionId + '.jsonl', title: sessionId, updatedAt: '2026-01-02T00:00:00Z' };
}

test('deterministic organization groups normalized directories, not chronology-based dependencies', () => {
  const { mode, goals } = buildDeterministicOrganizePlan([
    nativeSummary('later', '/workspace/alpha/'),
    { ...nativeSummary('earlier', '/workspace/./alpha'), harness: 'agy', startedAt: '2026-01-01T00:00:00Z' },
    nativeSummary('other', '/workspace/beta'),
    nativeSummary('unknown'),
    { ...nativeSummary('metadata'), importable: false },
  ], '/workspace/alpha');
  assert.equal(mode, 'deterministic');
  // A real workspace equal to the fallback path must not absorb unknown sessions.
  assert.deepEqual(goals.map(g => [g.title, g.cwd, g.tasks.map(t => t.sessionIds)]), [
    ['alpha', '/workspace/alpha', [['earlier', 'later']]],
    ['beta', '/workspace/beta', [['other']]],
    ['未分组历史会话', '/workspace/alpha', [['unknown']]],
  ]);
  for (const task of goals.flatMap(g => g.tasks)) assert.deepEqual(task.edges, []);
});

test('organization repairs omissions, accepts only selected IDs once and validates links across tasks', () => {
  const sessions = [
    ...['first', 'second', 'third', 'omitted'].map(id => nativeSummary(id, '/workspace/alpha')),
    nativeSummary('outside', '/workspace/beta'), nativeSummary('unplaced'),
  ];
  const raw = { goals: [
    { title: 'Work', description: 'Hidden AI goal instructions', cwd: '/invented', targetGoalId: 'unauthorized', tasks: [
      { title: 'Start', description: 'Hidden AI task instructions', sessionIds: ['first', 'fiction', 'second'], edges: [
        { from: 'first', to: 'second' }, { from: 'second', to: 'third' },
        { from: 'first', to: 'first' }, { from: 'first', to: 'outside' }, { from: 'fiction', to: 'first' },
      ] },
      { title: 'End', sessionIds: ['third', 'first'], edges: [
        { from: 'third', to: 'first' }, { from: 'first', to: 'second' },
      ], followUps: [
        { title: ' ', prompt: 'Discard' }, { title: 'Discard', prompt: ' ' },
        { title: ' Check ', prompt: ' Run tests ', dependsOn: ['third', 'outside', 'omitted', 'third', 'fiction'] },
        { title: 'Review', prompt: 'Review changes' }, { title: 'Excess', prompt: 'Beyond the AI limit' },
      ] },
    ] },
    { cwd: 123, tasks: [{ sessionIds: ['outside', 'second'] }] },
    { tasks: [{ sessionIds: ['fiction'] }] },
  ] };
  const { goals, warnings } = validateOrganizePlan(raw, sessions, 'ai', '/fallback');
  assert.deepEqual(goals.map(g => g.cwd), ['/workspace/alpha', '/workspace/beta', '/fallback']);
  assert.equal(goals[0].targetGoalId, undefined);
  assert.equal(goals[0].description, undefined);
  assert.equal(goals[0].tasks[0].description, undefined);
  const explicit = validateOrganizePlan(raw, sessions, 'deterministic', '/fallback');
  assert.equal(explicit.goals[0].description, 'Hidden AI goal instructions');
  assert.equal(explicit.goals[0].tasks[0].description, 'Hidden AI task instructions');
  assert.deepEqual(goals[0].tasks.map(t => t.sessionIds), [['first', 'second'], ['third'], ['omitted']]);
  const tasks = goals.flatMap(g => g.tasks);
  assert.deepEqual(tasks.flatMap(t => t.sessionIds).sort(), sessions.map(s => s.sessionId).sort());
  assert.deepEqual(tasks.flatMap(t => t.edges ?? []), [
    { from: 'first', to: 'second' }, { from: 'second', to: 'third' },
  ]);
  assert.deepEqual(tasks.flatMap(t => t.followUps ?? []), [
    { title: 'Check', prompt: 'Run tests', dependsOn: ['third', 'omitted'] },
    { title: 'Review', prompt: 'Review changes', dependsOn: [] },
  ]);
  for (const id of ['fiction', 'omitted', 'unplaced']) assert.ok(warnings.some(w => w.includes(id)));
  assert.ok(warnings.some(w => w.includes('重复会话')));
  assert.ok(warnings.some(w => w.includes('循环依赖')));
});

test('CRUD round-trips structured data, hydrates snapshots and cascades deletions', t => {
  const { store, goalId, task, point, run } = fixture(t);
  assert.ok(existsSync(store.runsDir));
  assert.match(goalId, /^g_[a-f0-9]{8}$/);
  assert.deepEqual(store.listGoals(), [store.getGoal(goalId)]);
  const goal = store.updateGoal(goalId, { description: 'Details' })!;
  assert.ok(!('constraints' in goal));
  assert.equal(store.getGoal(goalId)?.description, 'Details');
  const updated = store.updateTask(task.id, { title: 'Changed' })!;
  assert.equal(updated.title, 'Changed');
  assert.deepEqual(store.listTasks(goalId), [updated]);
  const a = point('A');
  const b = point('B', a);
  const edge = store.listEdges(goalId)[0];
  assert.equal(a.lockedByHuman, false);
  assert.deepEqual(Object.keys(edge).sort(), ['createdAt', 'fromPointId', 'goalId', 'id', 'toPointId']);
  assert.equal(edge.fromPointId, a.id);
  assert.equal(edge.toPointId, b.id);
  assert.equal(store.deleteEdge(edge.id), true);
  assert.equal(store.deleteEdge(edge.id), false);
  const r1 = run(a);
  const finished = store.updateRun(r1.id, { status: 'done', usage: { inputTokens: 12 }, pid: 35 })!;
  assert.deepEqual(store.getRun(r1.id)?.usage, { inputTokens: 12 });
  const r2 = run(a);
  const active = store.updatePointRuntime(a.id, {
    status: 'running', activeRunId: r2.id, lastRunId: r1.id, nativeSessionId: 'session',
    nativeSessionPath: 'session.jsonl', conclusion, bumpVersion: true,
  })!;
  assert.equal(active.version, a.version + 1);
  assert.equal(active.activeRunId, r2.id);
  assert.equal(active.nativeSessionPath, 'session.jsonl');
  assert.deepEqual(store.getPoint(a.id)?.conclusion, conclusion);
  const read = store.recordCrossRead({ callerPointId: b.id, targetPointId: a.id, level: 'slice', query: 'why' });
  store.updatePoint(a.id, { title: 'Renamed' });
  const snapshot = store.getGoalGraphSnapshot(goalId, [r2.id])!;
  assert.deepEqual(snapshot.goal, goal);
  assert.deepEqual(snapshot.tasks, [updated]);
  assert.equal(snapshot.points.length, 2);
  assert.deepEqual(
    snapshot.runsByPoint[a.id],
    [r2, finished].map(({ compiledPrompt: _, ...summary }) => summary),
  );
  assert.equal('compiledPrompt' in snapshot.runsByPoint[a.id][0], false);
  assert.deepEqual(snapshot.liveRunIds, [r2.id]);
  assert.deepEqual(store.listRunsForPoint(a.id), [r2, finished]);
  assert.deepEqual(snapshot.crossReads, [{ ...read, targetTitle: 'Renamed' }]);
  assert.deepEqual(store.listCrossReadsForPoint(b.id), snapshot.crossReads);
  assert.ok(store.deletePoint(a.id));
  assert.equal(store.getRun(r2.id), null);
  assert.deepEqual(store.listCrossReadsForGoal(goalId), []);
  assert.ok(store.deleteTask(task.id));
  assert.equal(store.getPoint(b.id), null);
  assert.ok(store.deleteGoal(goalId));
  assert.equal(store.getGoalGraphSnapshot(goalId, []), null);
});

test('edges are unique and acyclic; invalid dependencies roll back', t => {
  const { store, goalId, point } = fixture(t);
  const a = point('A'), b = point('B', a), c = point('C', b);
  const reverse = { goalId, fromPointId: c.id, toPointId: a.id };
  const edges = store.listEdges(goalId);
  assert.ok(wouldCreateCycle(edges, a.id, a.id));
  assert.ok(wouldCreateCycle(edges, c.id, a.id));
  assert.throws(() => store.createEdge(reverse), /cycle/i);
  assert.throws(() => store.createEdge({ goalId, fromPointId: a.id, toPointId: b.id }), /unique|duplicate/i);
  assert.ok(!wouldCreateCycle(store.listEdges(goalId), a.id, c.id));
  assert.deepEqual(getDownstreamPointIds(store.listEdges(goalId), a.id), [b.id, c.id]);
  assert.throws(() => point('Invalid', a, { ...b, id: 'missing' }));
  assert.equal(store.listPoints(goalId).length, 3);
  const other = store.createGoal({ title: 'Other' });
  assert.throws(() => store.createEdge({ ...reverse, goalId: other.id }));
});

test('insertBefore adds both directions without replacing existing edges and rolls back the entire spawn', t => {
  const { store, goalId, task, point, run } = fixture(t);
  const review = point('Review'), gate = point('Gate', review), other = point('Other');
  const parent = run(review);
  const input = {
    goalId, taskId: task.id, title: 'Fix', prompt: 'Repair', spawnedByRunId: parent.id, dependsOn: [review.id],
  };
  const { point: fix, edges } = store.createPoint({ ...input, insertBefore: [gate.id, other.id] });
  assert.equal(store.getPoint(fix.id)?.spawnedByRunId, parent.id);
  assert.equal(store.countAutoSpawnedPoints(goalId), 1);
  assert.deepEqual(edges.map(e => [e.fromPointId, e.toPointId]), [
    [review.id, fix.id], [fix.id, gate.id], [fix.id, other.id],
  ]);
  assert.deepEqual(store.listEdges(goalId).map(e => [e.fromPointId, e.toPointId]), [
    [review.id, gate.id], [review.id, fix.id], [fix.id, gate.id], [fix.id, other.id],
  ]);

  const foreign = store.createGoal({ title: 'Different goal' });
  const foreignTask = store.createTask({ goalId: foreign.id, title: 'Test' });
  const target = store.createPoint({ goalId: foreign.id, taskId: foreignTask.id, title: 'Target', prompt: 'Test' });
  const before = store.getGoalGraphSnapshot(goalId, []);
  for (const [id, error] of [
    [review.id, EdgeConflictError], [other.id, EdgeConflictError],
    ['missing', InvalidEdgeEndpointError], [target.point.id, InvalidEdgeEndpointError],
  ] as const) {
    // Fail after a valid incoming edge and first outgoing edge have been inserted.
    assert.throws(() => store.createPoint({ ...input, dependsOn: [fix.id], insertBefore: [other.id, id] }), error);
    assert.deepEqual(store.getGoalGraphSnapshot(goalId, []), before);
  }
});

test('a human gate waits for all direct prerequisites unless a worker asked', t => {
  const { store, goalId, point } = fixture(t);
  const a = point('A'), b = point('B');
  const gate = store.updatePoint(point('Approve', a, b).id, { status: 'needs_human' })!;
  const edges = store.listEdges(goalId);
  const points = new Map(store.listPoints(goalId).map(p => [p.id, p]));
  const active = (p: Point) => isActiveHumanGate(p, points, edges);
  assert.equal(active(a), false);
  assert.equal(isActiveHumanGate(gate, points, []), true);
  assert.equal(active(gate), false);
  points.set(a.id, { ...a, status: 'done' });
  assert.equal(active(gate), false);
  const edited = store.updatePoint(gate.id, { prompt: 'Check the release version', bumpVersion: true })!;
  assert.equal(active(edited), false);
  for (const change of [{ lastRunId: 'previous' }, { activeRunId: 'running' }, { conclusion }]) {
    assert.equal(active({ ...gate, ...change }), false);
  }
  points.set(b.id, { ...b, status: 'done' });
  assert.equal(active(gate), true);
  assert.equal(active(edited), true);
});

test('staleness crosses pending nodes; goal changes cover all branches', t => {
  const { store, goalId, point } = fixture(t);
  const a = point('A'), b = point('B', a), c = point('C', b), d = point('D'), e = point('E');
  store.createEdge({ goalId, fromPointId: c.id, toPointId: d.id });
  for (const p of [a, c, e]) store.updatePoint(p.id, { status: 'done', conclusion });
  const gate = store.updatePoint(d.id, { status: 'needs_human', lockedByHuman: true, pendingQuestion: {
    question: 'Proceed?', options: [], askedAt: 'today',
  } });
  assert.deepEqual(propagateStale(store, a.id, 'Changed input'), [c.id]);
  assert.equal(store.getPoint(a.id)?.status, 'done');
  assert.equal(store.getPoint(b.id)?.status, 'pending');
  assert.equal(store.getPoint(c.id)?.status, 'stale');
  assert.deepEqual(store.getPoint(c.id)?.conclusion, conclusion);
  assert.deepEqual(store.getPoint(d.id), gate);
  assert.equal(store.getPoint(e.id)?.status, 'done');
  assert.deepEqual(propagateStale(store, a.id, 'Again'), []);
  assert.deepEqual(propagateGoalStale(store, goalId, GOAL_DESCRIPTION_CHANGED, 'Policy'), [a.id, e.id]);
  assert.deepEqual(store.getPoint(d.id), gate);
});

test('invalidation preserves a manual gate even if the Point ran before', t => {
  const { store, point } = fixture(t);
  const a = point('A'), b = point('B'), gate = point('Gate', a, b);
  store.updatePoint(a.id, { status: 'done' });
  const waiting = store.updatePoint(gate.id, { status: 'needs_human', conclusion, bumpVersion: true });
  assert.deepEqual(propagateStale(store, a.id, 'First input'), []);
  assert.deepEqual(store.getPoint(gate.id), waiting);
  store.updatePoint(b.id, { status: 'done' });
  assert.deepEqual(propagateStale(store, b.id, 'Edited gate'), [], 'an edited gate keeps its question');
  store.updatePointRuntime(gate.id, { lastRunId: 'previous' });
  assert.deepEqual(propagateStale(store, b.id, 'Second input'), []);
  assert.equal(store.getPoint(gate.id)?.status, 'needs_human');
});

test('readiness requires every dependency done; stale is opt-in', t => {
  const { store, goalId, point } = fixture(t);
  const a = point('A'), b = point('B'), c = point('C', a, b), d = point('D');
  store.createEdge({ goalId, fromPointId: d.id, toPointId: c.id });
  const ready = (includeStale?: boolean) =>
    getReadyPoints(store.listPoints(goalId), store.listEdges(goalId), includeStale).map(p => p.id);
  store.updatePoint(a.id, { status: 'done' });
  store.updatePoint(d.id, { status: 'failed' });
  assert.deepEqual(ready(), [b.id]);
  store.updatePoint(b.id, { status: 'done' });
  assert.deepEqual(ready(), []);
  store.updatePoint(d.id, { status: 'done' });
  assert.deepEqual(ready(), [c.id]);
  store.updatePoint(c.id, { status: 'stale' });
  assert.deepEqual(ready(), []);
  assert.deepEqual(ready(true), [c.id]);
});

test('nothing starts on a decision while earlier work is being redone', t => {
  const { store, goalId, point } = fixture(t);
  const code = point('Code'), review = point('Review', code), gate = point('Gate', review);
  const publish = point('Publish', gate), docs = point('Docs');
  for (const p of [code, review, gate]) store.updatePoint(p.id, { status: 'done', conclusion });
  const ready = () => getReadyPoints(store.listPoints(goalId), store.listEdges(goalId)).map(p => p.id);
  assert.deepEqual(ready(), [publish.id, docs.id]);
  for (const redone of [review, code]) {
    store.updatePoint(redone.id, { status: 'running' });
    assert.deepEqual(ready(), [docs.id], 'only unrelated work may start');
    store.updatePoint(redone.id, { status: 'done' });
  }
});

test('fork copies the locked brief and incoming edges but not descendants or runtime state', t => {
  const { store, point } = fixture(t);
  const a = point('A'), b = point('B'), c = point('C', a, b);
  point('D', c);
  const source = store.updatePoint(c.id, { lockedByHuman: true, status: 'done', conclusion, model: 'x' })!;
  const { point: fork, edges } = forkPoint(store, c.id, { harness: 'agy', model: null });
  assert.equal(fork.taskId, c.taskId);
  assert.equal(fork.prompt, c.prompt);
  assert.equal(fork.harness, 'agy');
  assert.equal(fork.model, null);
  assert.equal(fork.status, 'pending');
  assert.equal(fork.conclusion, null);
  assert.equal(fork.lockedByHuman, true);
  assert.deepEqual(edges.map(e => [e.fromPointId, e.toPointId]), [[a.id, fork.id], [b.id, fork.id]]);
  store.updatePoint(fork.id, { lockedByHuman: false });
  assert.deepEqual(store.getPoint(c.id), source);
});

test('patch resolves temp IDs and propagates edits across both ways of linking points', t => {
  const { store, goalId } = fixture(t);
  const result = applyGraphPatch(store, goalId, [
    { op: 'create_task', tempId: 'T', title: 'Trial' },
    { op: 'create_point', taskId: 'T', tempId: 'A', title: 'A', prompt: 'First' },
    { op: 'create_point', taskId: 'T', tempId: 'B', title: 'B', prompt: 'Second', dependsOn: ['A'] },
    { op: 'create_point', taskId: 'T', tempId: 'C', title: 'C', prompt: 'Third' },
    { op: 'add_edge', fromPointId: 'B', toPointId: 'C' },
  ]);
  const [a, b, c] = result.createdPointIds;
  assert.equal(store.getPoint(a)?.taskId, result.createdTaskIds[0]);
  assert.deepEqual(store.listEdges(goalId).map(e => [e.fromPointId, e.toPointId]), [[a, b], [b, c]]);
  for (const id of [b, c]) store.updatePoint(id, { status: 'done' });
  const before = store.getPoint(a)!;
  const patch = applyGraphPatch(store, goalId, [{ op: 'update_point', pointId: a, prompt: 'New' }], 'Revised');
  assert.deepEqual(patch.staledPointIds, [b, c]);
  assert.equal(store.getPoint(b)?.staleReason, 'Revised');
  assert.equal(store.getPoint(a)?.version, before.version + 1);
  assert.equal(store.getPoint(a)?.prompt, 'New');
});

test('a bad patch cannot leak changes across goals or leave partial writes', t => {
  const { store, goalId, point } = fixture(t);
  const a = point('A');
  const other = store.createGoal({ title: 'Other' });
  assert.throws(() => applyGraphPatch(store, other.id, [
    { op: 'create_task', title: 'Should roll back' },
    { op: 'update_point', pointId: a.id, title: 'Wrong goal' },
  ]));
  assert.deepEqual(store.listTasks(other.id), []);
  assert.equal(store.getPoint(a.id)?.title, a.title);
});

test('planner skips locked title and prompt without invalidating work or blocking other ops', t => {
  const { store, goalId, point } = fixture(t);
  const a = point('A'), b = point('B', a);
  const locked = store.updatePoint(a.id, { lockedByHuman: true, status: 'done' })!;
  store.updatePoint(b.id, { status: 'done' });
  const patch = applyGraphPatch(store, goalId, [
    { op: 'update_point', pointId: a.id, prompt: 'Overwrite', title: 'Rename' },
    { op: 'update_point', pointId: b.id, title: 'Valid edit' },
  ]);
  assert.deepEqual(patch.staledPointIds, []);
  assert.deepEqual(store.getPoint(a.id), locked);
  assert.equal(store.getPoint(b.id)?.title, 'Valid edit');
  const runtime = { status: 'done' as const, lockedByHuman: false, prompt: 'Replace', conclusion };
  store.updatePointRuntime(a.id, runtime);
  assert.equal(store.getPoint(a.id)?.lockedByHuman, true);
  assert.equal(store.getPoint(a.id)?.prompt, a.prompt);
  applyGraphPatch(store, goalId, [{ op: 'update_point', pointId: a.id, model: 'new', title: 'Wrong' }]);
  assert.equal(store.getPoint(a.id)?.model, 'new');
  assert.equal(store.getPoint(a.id)?.title, a.title);
});

test('a plan removes edges and Points, but never a locked or running Point', t => {
  const { store, goalId, point } = fixture(t);
  const a = point('A'), b = point('B', a), c = point('C', b);
  const patch = applyGraphPatch(store, goalId, [
    { op: 'remove_edge', fromPointId: a.id, toPointId: b.id },
    { op: 'delete_point', pointId: c.id },
  ]);
  assert.deepEqual(patch.deletedPointIds, [c.id]);
  assert.equal(store.getPoint(c.id), null);
  assert.deepEqual(store.listEdges(goalId), []);

  assert.throws(() => applyGraphPatch(store, goalId, [{ op: 'remove_edge', fromPointId: a.id, toPointId: b.id }]), /Edge not found/);
  store.updatePoint(a.id, { lockedByHuman: true });
  store.updatePoint(b.id, { status: 'running' });
  // The edit before the refused delete is rolled back with it.
  for (const [target, reason] of [[a, /locked by a person/], [b, /is running/]] as const) {
    assert.throws(() => applyGraphPatch(store, goalId, [
      { op: 'update_point', pointId: b.id, title: 'Lost' }, { op: 'delete_point', pointId: target.id },
    ]), reason);
  }
  assert.equal(store.getPoint(b.id)?.title, 'B');
  assert.ok(store.getPoint(a.id));
  assert.match(graphPatchProblem([{ op: 'delete_point', pointId: a.id, force: 'yes' }]) ?? '', /no field force/);
});

test('startup recovery persists interruptions, preserves finished runs and is idempotent', t => {
  const { store, point, run } = fixture(t);
  const a = point('A'), b = point('B');
  const completed = run(a);
  store.updateRun(completed.id, { status: 'done' });
  const first = run(a), second = run(b);
  store.updatePointRuntime(a.id, { activeRunId: first.id, status: 'running' });
  store.updatePointRuntime(b.id, { activeRunId: second.id, status: 'needs_human' });
  store.close();
  const reopened = new TrifoldStore(store.dataDir);
  t.after(() => reopened.close());
  assert.deepEqual(new Set(reopened.reconcileOrphanedRuns()), new Set([first.id, second.id]));
  assert.equal(reopened.getRun(completed.id)?.status, 'done');
  assert.equal(reopened.getRun(first.id)?.status, 'interrupted');
  assert.equal(reopened.getRun(first.id)?.error, 'Process terminated before completion (recovered on startup)');
  assert.ok(reopened.getRun(first.id)?.endedAt);
  assert.equal(reopened.getPoint(a.id)?.status, 'failed');
  assert.equal(reopened.getPoint(a.id)?.activeRunId, null);
  assert.equal(reopened.getPoint(b.id)?.status, 'needs_human');
  assert.equal(reopened.getPoint(b.id)?.activeRunId, null);
  assert.deepEqual(reopened.reconcileOrphanedRuns(), []);
});

test('fresh prompt includes the locked brief, compact direct cards, recovery and optional tools', t => {
  const { store, goal, goalId, task, point, run } = fixture(t);
  const a = point('Collect', point('Indirect')), b = point('Analyze', a);
  point('Downstream', b);
  point('Unrelated');
  const nativeSessionId = '00000000-0000-4000-8000-000000000001';
  store.updatePointRuntime(a.id, { conclusion, status: 'done', nativeSessionId });
  const current = store.updatePoint(b.id, { prompt: b.prompt + ' Use UTC', lockedByHuman: true })!;
  const failed = store.updateRun(run(b).id, { status: 'failed', error: 'CSV missing' })!;
  const prompt = compilePointPrompt({
    goal, task, point: current, allPoints: store.listPoints(goalId), edges: store.listEdges(goalId),
    previousRuns: [failed], cliPath: '/tmp/trifold.mjs', apiUrl: 'http://localhost:6123',
    extraInstruction: 'Check prices', skillInstalled: false,
  });
  for (const token of [goal.title, goal.cwd, 'No network', task.title, b.id, b.prompt, 'Use UTC',
    '[Human-locked]', failed.id, 'CSV missing', 'Check prices',
    'read-session <upstream pointId> --level card|index|slice', '--event-index', '--max-chars']) {
    assert.ok(prompt.includes(token), token);
  }
  assert.ok(prompt.split('\n').includes(`upstream | ${a.id} | ${a.title} | ${conclusion.summary} | artifacts: report.csv`));
  assert.ok(!prompt.includes(nativeSessionId));
  assert.doesNotMatch(prompt, /Unrelated|Indirect|Downstream|nativeSessionId|Finish by calling|spawn-point|\bgraph\b|\blink\b|localhost:6123|trifold\.mjs/);
});

test('skill discovery checks only the three supported files under the supplied home and workspace', t => {
  const { goal } = fixture(t);
  const home = join(goal.cwd, 'home'), cwd = join(goal.cwd, 'project');
  const installed = () => isTrifoldSkillInstalled(cwd, home);
  assert.equal(installed(), false);
  for (const root of [join(home, '.agents'), join(cwd, '.agents'), cwd]) {
    const dir = join(root, 'skills', 'trifold');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'SKILL.md');
    appendFileSync(file, '# Trifold');
    assert.equal(installed(), true, root);
    rmSync(file);
    assert.equal(installed(), false, root);
  }
  const claude = join(home, '.claude/skills/trifold');
  mkdirSync(claude, { recursive: true });
  appendFileSync(join(claude, 'SKILL.md'), '# Trifold');
  assert.equal(installed(), false);
  assert.equal(isTrifoldSkillInstalled(cwd, home, 'claude'), true);
  assert.equal(isTrifoldSkillInstalled(cwd, null, 'claude'), false);

  for (const agyRoot of [
    join(home, '.gemini', 'config'),
    join(home, '.gemini', 'antigravity-cli'),
    join(cwd, '.gemini'),
  ]) {
    const dir = join(agyRoot, 'skills', 'trifold');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'SKILL.md');
    appendFileSync(file, '# Trifold');
    assert.equal(isTrifoldSkillInstalled(cwd, home, 'agy'), true, agyRoot);
    assert.equal(installed(), false, agyRoot);
    rmSync(file);
    assert.equal(isTrifoldSkillInstalled(cwd, home, 'agy'), false, agyRoot);
  }
});

test('AGY BypassSandbox hint is emitted in workspace-write mode', t => {
  const { goal, task, point, store } = fixture(t);
  const a = point('Upstream'), b = point('Follow-up', a);
  store.updatePoint(b.id, { harness: 'agy' });
  store.updatePointRuntime(a.id, { status: 'done', conclusion, nativeSessionId: 'other-thread' });
  const compile = (permissionMode: 'workspace-write' | 'full-access', skillInstalled: boolean) => planPointContext({
    goal, task, point: store.getPoint(b.id)!, mode: 'fresh', harness: 'agy', skillInstalled, permissionMode,
    previousRuns: [], allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id), apiUrl: '', cliPath: '',
  }).compiledPrompt;
  assert.match(compile('workspace-write', true), /BypassSandbox/);
  assert.match(compile('workspace-write', false), /BypassSandbox/);
  assert.doesNotMatch(compile('full-access', true), /BypassSandbox/);
  assert.doesNotMatch(compile('full-access', false), /BypassSandbox/);
});

test('fresh tools depend on skill availability and whether an upstream session can be read', t => {
  const { goal, task, point, store } = fixture(t);
  const a = point('Decision'), b = point('Apply', a);
  const prompt = (skillInstalled: boolean) => planPointContext({
    goal, task, point: b, mode: 'fresh', skillInstalled, previousRuns: [],
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id), apiUrl: '', cliPath: '',
  }).compiledPrompt;
  store.updatePointRuntime(a.id, { status: 'done', conclusion });
  for (const hasSession of [false, true]) {
    if (hasSession) store.updatePointRuntime(a.id, { nativeSessionId: 'thread' });
    const withSkill = prompt(true);
    assert.ok(withSkill.includes(conclusion.summary));
    assert.doesNotMatch(withSkill, /TRIFOLD_CLI|read-session|ask-human|commit|stream_extract/);
    assert.equal(/trifold skill/i.test(withSkill), hasSession);

    const fallback = prompt(false);
    assert.match(fallback, /stream_extract.*\$TRIFOLD_CLI.*ask-human.*optional commit/);
    assert.doesNotMatch(fallback, /Finish by calling|trifold skill/i);
    assert.equal(fallback.includes('read-session'), hasSession);
    assert.equal(fallback.split('\n').filter(line => /TRIFOLD_CLI|read-session|ask-human|commit/.test(line)).length, 1);
  }
});

test('resume keeps dependency snapshots but sends only new instructions for unchanged inputs', t => {
  const { goal, task, point, store, run } = fixture(t);
  const a = point('Decision'), b = point('Apply', a);
  store.updatePointRuntime(a.id, { status: 'done', conclusion, nativeSessionId: 'parent' });
  const current = store.updatePointRuntime(b.id, { nativeSessionId: 'self', sessionVersion: b.version })!;
  const plan = planPointContext({
    goal, task, point: current, mode: 'resume', extraInstruction: 'Continue validation', skillInstalled: false,
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id), apiUrl: '', cliPath: '',
    previousRuns: [{ ...run(b), status: 'done', nativeSessionId: 'self' }],
  });
  assert.equal(plan.sessionStrategy, 'resume_self');
  assert.deepEqual(plan.upstreams.map(u => [u.pointId, u.version]), [[a.id, a.version]]);
  assert.match(plan.compiledPrompt, /Continue validation/);
  for (const token of [goal.description, b.prompt, a.id, conclusion.summary, 'SYNC DELTA', 'TRIFOLD_CLI']) {
    assert.ok(!plan.compiledPrompt.includes(token), token);
  }
});

test('resume omits Recovery when a successful run follows a failure', t => {
  const { goal, task, point, store, run } = fixture(t);
  const p = point('Analyze');
  const current = store.updatePointRuntime(p.id, { nativeSessionId: 'self', sessionVersion: p.version })!;
  const plan = planPointContext({
    goal, task, point: current, mode: 'resume', allPoints: [current], edges: [], apiUrl: '', cliPath: '',
    previousRuns: [
      { ...run(p), status: 'failed', nativeSessionId: 'self', startedAt: '2026-01-01', error: 'CSV missing' },
      { ...run(p), status: 'done', nativeSessionId: 'self', startedAt: '2026-01-02' },
    ],
  });
  assert.equal(plan.sessionStrategy, 'resume_self');
  assert.doesNotMatch(plan.compiledPrompt, /^Recovery:/m);
});

test('resume reports the latest interrupted run in Recovery instead of an older failure', t => {
  const { goal, task, point, store, run } = fixture(t);
  const p = point('Analyze');
  const current = store.updatePointRuntime(p.id, { nativeSessionId: 'self', sessionVersion: p.version })!;
  const interrupted = run(p);
  const plan = planPointContext({
    goal, task, point: current, mode: 'resume', allPoints: [current], edges: [], apiUrl: '', cliPath: '',
    previousRuns: [
      { ...run(p), status: 'failed', nativeSessionId: 'self', startedAt: '2026-01-01', error: 'CSV missing' },
      { ...interrupted, status: 'interrupted', nativeSessionId: 'self', startedAt: '2026-01-02', error: 'Server restart' },
    ],
  });
  assert.equal(plan.sessionStrategy, 'resume_self');
  assert.ok(plan.compiledPrompt.includes(`Recovery: run ${interrupted.id} interrupted (Server restart)`));
  assert.doesNotMatch(plan.compiledPrompt, /CSV missing/);
});

test('resume compares direct inputs to the latest run of this session and replays all without a match', t => {
  const { goal, task, point, store, run } = fixture(t);
  const stable = point('Stable'), changed = point('Changed'), added = point('Added');
  const b = point('Apply', stable, changed);
  store.updatePoint(stable.id, { status: 'done', conclusion });
  store.updatePoint(changed.id, { status: 'done', conclusion });
  const current = store.updatePointRuntime(b.id, { nativeSessionId: 'self', sessionVersion: b.version })!;
  const prior = { ...run(b), status: 'done' as const, nativeSessionId: 'self', startedAt: '2026-01-02' };
  const older = { ...prior, upstreamVersions: {}, startedAt: '2026-01-01' };
  store.updatePoint(changed.id, { conclusion: { ...conclusion, summary: 'Use UTC' }, bumpVersion: true });
  store.updatePointRuntime(added.id, { status: 'done', nativeSessionId: 'new', conclusion });
  store.createEdge({ goalId: goal.id, fromPointId: added.id, toPointId: b.id });
  const failedLater = { ...run(b), status: 'failed' as const, nativeSessionId: 'self', startedAt: '2026-01-04', error: 'crashed before stdin' };
  const other = { ...run(b), status: 'done' as const, nativeSessionId: 'other', startedAt: '2026-01-03' };
  const resume = (previousRuns: Run[]) => planPointContext({
    goal, task, point: current, mode: 'resume', previousRuns, apiUrl: '', cliPath: '',
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
  }).compiledPrompt;
  const delta = resume([older, other, prior, failedLater]);
  assert.ok(delta.includes('Updated/new upstream points (since prior session)'));
  assert.ok(delta.includes(`decision/inline | ${changed.id} | Changed | Use UTC`));
  assert.ok(delta.includes(`upstream | ${added.id} | Added | ${conclusion.summary}`));
  assert.ok(!delta.includes(stable.id));
  assert.ok(delta.includes('crashed before stdin'));
  const unknown = resume([other]);
  for (const input of [stable, changed, added]) assert.ok(unknown.includes(input.id));
});

test('resume and inheritance refresh only the Goal when the target or source carries the Goal edit reason', async t => {
  const { goal, point, store, run, request } = apiFixture(t);
  const input = point('Input'), source = point('Apply', input), child = point('Publish', source);
  store.updatePoint(input.id, { status: 'done', conclusion });
  store.updatePointRuntime(source.id, { status: 'done', nativeSessionId: 'self', sessionVersion: source.version });
  store.updateRun(run(source).id, { nativeSessionId: 'self', status: 'done' });

  const description = 'Only use audited data';
  await request('PATCH', 'goals/' + goal.id, { description });
  assert.equal(store.getPoint(source.id)?.staleReason, '目标描述已变更');
  assert.deepEqual(store.getPoint(source.id)?.staleCodes, ['goal_description_changed']);
  assert.equal(store.getPoint(child.id)?.staleReason, null);
  assert.deepEqual(store.getPoint(child.id)?.staleCodes, []);
  for (const [target, query, strategy] of [
    [source, 'mode=resume', 'resume_self'],
    [child, 'inheritStrategy=append', 'append_upstream'],
    [child, 'inheritStrategy=fork', 'fork_upstream'],
  ] as const) {
    const plan = await request('GET', `points/${target.id}/context?${query}`);
    assert.equal(plan.sessionStrategy, strategy);
    assert.ok(plan.compiledPrompt.includes(description));
    assert.ok(!plan.compiledPrompt.includes(input.id));
    assert.doesNotMatch(plan.compiledPrompt, /No network|Workspace cwd:|Task:|TRIFOLD_CLI/);
  }

  // Context refresh depends on structured staleCodes, not Chinese display prose.
  store.updatePoint(source.id, { staleReason: 'Goal brief updated in English' });
  const englishReason = await request('GET', `points/${source.id}/context?mode=resume`);
  assert.ok(englishReason.compiledPrompt.includes(description));

  store.updatePoint(source.id, { staleReason: '目标描述已变更', staleCodes: [] });
  const proseOnly = await request('GET', `points/${source.id}/context?mode=resume`);
  assert.ok(!proseOnly.compiledPrompt.includes(description));

  store.updatePoint(source.id, { staleCodes: ['goal_description_changed'] });
  store.updatePoint(source.id, { staleReason: null });
  assert.deepEqual(store.getPoint(source.id)?.staleCodes, []);
  await request('PATCH', 'points/' + source.id, { staleCodes: ['not_a_code'] }, 400);
});

test('imported sessions receive the missing Trifold context on resume and inheritance', t => {
  const { goal, task, point, store } = fixture(t);
  const a = point('Imported'), other = point('Evidence'), b = point('Apply', a, other);
  const imported = store.updatePointRuntime(a.id, {
    status: 'done', nativeSessionId: 'external', sessionVersion: a.version,
    conclusion: { ...conclusion, source: 'native_import' },
  })!;
  const resume = planPointContext({
    goal, task, point: imported, mode: 'resume', previousRuns: [], apiUrl: '', cliPath: '',
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
  });
  assert.equal(resume.sessionStrategy, 'resume_self');
  assert.ok(resume.compiledPrompt.includes(goal.description));
  store.updatePointRuntime(other.id, { status: 'done', nativeSessionId: 'other', conclusion });
  for (const inheritStrategy of ['append', 'fork'] as const) {
    const skillInstalled = inheritStrategy === 'fork';
    const plan = planPointContext({
      goal, task: { ...task, description: 'Task instructions' }, point: b, inheritFromPointId: a.id,
      inheritStrategy, skillInstalled, previousRuns: [], apiUrl: '', cliPath: '',
      allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
    });
    assert.equal(plan.sessionStrategy, inheritStrategy + '_upstream');
    assert.equal(plan.kvCacheAttempted, true);
    for (const token of [goal.title, goal.description, goal.cwd, task.title, 'Task instructions', b.prompt,
      skillInstalled ? 'trifold skill' : 'TRIFOLD_CLI']) assert.ok(plan.compiledPrompt.includes(token), token);
    assert.ok(!plan.compiledPrompt.includes('upstream | ' + a.id));
  }

  // After a human answers an imported point without rerunning it, conclusion.source becomes human_edit
  // while sessionVersion stays 0 — downstream append/fork must still include Goal, Task, and the Sync Delta.
  store.updatePointRuntime(a.id, {
    status: 'done', nativeSessionId: 'external', sessionVersion: 0,
    conclusion: { ...conclusion, summary: 'Human override on imported session', source: 'human_edit' },
  });
  const afterAnswer = planPointContext({
    goal, task: { ...task, description: 'Task instructions' }, point: b, inheritFromPointId: a.id,
    inheritStrategy: 'append', skillInstalled: false, previousRuns: [], apiUrl: '', cliPath: '',
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
  });
  for (const token of [goal.title, task.title, 'Task instructions', 'SYNC DELTA', 'Human override on imported session']) {
    assert.ok(afterAnswer.compiledPrompt.includes(token), token);
  }

  // Editing an imported point's prompt (sessionVersion=0, conclusion.source still native_import) bumps version > 1:
  // both resume_self and downstream inheritance must inject SYNC DELTA with the human-locked prompt.
  const c = point('ImportedPromptEdit');
  store.updatePointRuntime(c.id, {
    status: 'done', nativeSessionId: 'external-edit', sessionVersion: 0,
    conclusion: { ...conclusion, source: 'native_import' },
  });
  const untouchedResume = planPointContext({
    goal, task, point: store.getPoint(c.id)!, mode: 'resume', previousRuns: [], apiUrl: '', cliPath: '',
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
  });
  assert.equal(untouchedResume.hasSelfSyncDelta, false);
  const edited = store.updatePoint(c.id, {
    prompt: 'Human-locked new directive on imported point',
    lockedByHuman: true,
    bumpVersion: true,
  })!;
  assert.equal(edited.version, 2);
  assert.equal(edited.conclusion?.source, 'native_import');
  const editedResume = planPointContext({
    goal, task, point: edited, mode: 'resume', previousRuns: [], apiUrl: '', cliPath: '',
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
  });
  assert.equal(editedResume.hasSelfSyncDelta, true);
  assert.ok(editedResume.compiledPrompt.includes('SYNC DELTA'));
  assert.ok(editedResume.compiledPrompt.includes('Human-locked new directive on imported point'));

  const childOfEdited = point('ChildOfImportedEdit', edited);
  const editedInherit = planPointContext({
    goal, task, point: childOfEdited, inheritFromPointId: edited.id,
    inheritStrategy: 'append', previousRuns: [], apiUrl: '', cliPath: '',
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
  });
  assert.equal(editedInherit.upstreams[0].hasSyncDelta, true);
  assert.ok(editedInherit.compiledPrompt.includes('Human-locked new directive on imported point'));
});

test('Markdown math delimiters preserve code and prices; previews are one clean line', () => {
  const code = [
    '`\\(inline\\)`', '``a ` \\[b\\]``', '```ts\r\nconst q = "\\(literal\\)";\r\n```',
    '~~~~\n\\[literal\\]\n~~~~', '> ```\n> \\(literal\\)\n> ```',
    '>     \\(quoted-indented\\)', '-     console.log("\\(list-indented\\)")',
  ].join('\n\n');
  const displayWithInlineCode = '\\[x\\] `test`\n\nNext paragraph\n\n```ts\nconst a = "\\(literal\\)";\n```';
  const multilineWithInlineCode = '\\[\nx\n\\] `test`\n\nAfter multiline\n\n```ts\nconst b = "\\(kept\\)";\n```';
  const cases: Array<[string, string, string, boolean?]> = [
    ['normalizeMathDelimiters', 'Price $100, \\(q\\) and \\[q+B\\le Q\\]', 'Price $100, $q$ and $$q+B\\le Q$$'],
    ['normalizeMathDelimiters', `\\(a\\)\n\n${code}\n\n\\[b\\]`, `$a$\n\n${code}\n\n$$b$$`],
    ['normalizeMathDelimiters', '>     \\(quoted-only\\)', '>     \\(quoted-only\\)', true],
    ['normalizeMathDelimiters', '-     console.log("\\(list-only\\)")', '-     console.log("\\(list-only\\)")', true],
    ['normalizeMathDelimiters', displayWithInlineCode, '$$x$$ `test`\n\nNext paragraph\n\n```ts\nconst a = "\\(literal\\)";\n```', true],
    ['normalizeMathDelimiters', multilineWithInlineCode, '$$x$$ `test`\n\nAfter multiline\n\n```ts\nconst b = "\\(kept\\)";\n```', true],
    ['normalizeMathDelimiters', '\\(unclosed and $x^2$', '\\(unclosed and $x^2$'],
    ['markdownPreview', '## **Risk** [risk.rs](./src/risk.rs) \\(q\\) $x^2$\nmore', 'Risk risk.rs q x^2'],
    ['markdownPreview', '| `symbol` | ~~old~~ |\n|---|---:|\n| ABC | 1 |', 'symbol old'],
    ['markdownPreview', '$$\na+b=c\n$$', 'a+b=c'],
  ];
  // Node's type stripper cannot load TSX or CSS. Load the actual exports in the web toolchain.
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import { createServer } from 'vite';
    import { createElement } from 'react';
    import { renderToStaticMarkup } from 'react-dom/server';
    import { readFileSync } from 'node:fs';
    const vite = await createServer({
      configFile: false, esbuild: { jsx: 'automatic' }, optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, hmr: false, watch: null },
    });
    try {
      const helpers = await vite.ssrLoadModule('/src/components/MarkdownView.tsx');
      const { cases: items, ssrInput } = JSON.parse(readFileSync(0, 'utf8'));
      const values = items.map(([name, text, , displayBlocks]) =>
        displayBlocks === undefined ? helpers[name](text) : helpers[name](text, displayBlocks),
      );
      const html = renderToStaticMarkup(createElement(helpers.MarkdownView, { text: ssrInput }));
      const { PointFile, RemoteFiles } = await vite.ssrLoadModule('/src/components/PointFile.tsx');
      const remote = renderToStaticMarkup(createElement(RemoteFiles.Provider, { value: true },
        createElement(helpers.MarkdownView, { pointId: 'remote', text: '![Plot](plot.png) [Results](result.csv)' })));
      const localFiles = renderToStaticMarkup(createElement('div', null,
        createElement(PointFile, { pointId: 'p_local', path: '/tmp/outside-archive.tar.gz' }),
        createElement(PointFile, { pointId: 'p_local', path: 'file://evil.example/share/secret.txt' }),
        createElement(helpers.MarkdownView, { pointId: 'p_local', text: '[risk.rs](./src/risk.rs) [Web](https://example.org)' }),
      ));
      process.stdout.write(JSON.stringify({ values, html, remote, localFiles }));
    } finally {
      await vite.close();
    }
  `], {
    cwd: new URL('../web/', import.meta.url),
    input: JSON.stringify({
      cases,
      ssrInput: [displayWithInlineCode, multilineWithInlineCode, '>     \\(foo\\)', '-     console.log("\\(x\\)")'].join('\n\n'),
    }),
    encoding: 'utf8',
  });
  const parsed = JSON.parse(output) as { values: string[]; html: string; remote: string; localFiles: string };
  assert.match(parsed.remote, /tf-remote-file/);
  assert.doesNotMatch(parsed.remote, /<img|\/api\/points/);
  assert.match(parsed.localFiles, /button[^>]*class="tf-file-card"[^>]*data-file-path="\/tmp\/outside-archive\.tar\.gz"/);
  assert.match(parsed.localFiles, /button[^>]*class="tf-md-link tf-local-file-btn"[^>]*data-file-path="\.\/src\/risk\.rs"/);
  assert.match(parsed.localFiles, /<a href="https:\/\/example\.org"/);
  assert.doesNotMatch(parsed.localFiles, /\/api\/points\/p_local\/file/);
  assert.doesNotMatch(parsed.localFiles, /data-file-path="file:\/\/evil\.example/);
  assert.deepEqual(parsed.values, cases.map(([, , expected]) => expected));
  assert.ok(!parsed.html.includes('katex-error'), parsed.html);
  assert.ok(parsed.html.includes('Next paragraph'), parsed.html);
  assert.ok(parsed.html.includes('After multiline'), parsed.html);
  assert.ok(parsed.html.includes('\\(literal\\)'), parsed.html);
  assert.ok(parsed.html.includes('\\(kept\\)'), parsed.html);
  assert.ok(parsed.html.includes('\\(foo\\)'), parsed.html);
  assert.ok(parsed.html.includes('\\(x\\)'), parsed.html);
});

function event(kind: SessionEvent['kind'], text: string): Omit<SessionEvent, 'index'> {
  return { kind, text, title: kind, timestamp: new Date().toISOString() };
}

const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n');
const codexEvent = (type: string, fields = {}) => ({ type: 'event_msg', payload: { type, ...fields } });
const codexUser = (message: string) => codexEvent('user_message', { message });
const codexAnswer = (message: string) => codexEvent('agent_message', { message });
const codexContext = (turn_id: string) => ({ type: 'turn_context', payload: { turn_id } });
const claudeAnswer = (uuid: string, text: string, extra = {}) =>
  ({ type: 'assistant', uuid, message: { content: [{ type: 'text', text }] }, ...extra });

test('Codex native turns deduplicate mirrored messages, preserve preamble and charge cumulative usage once', t => {
  const { store } = fixture(t);
  const mirror = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text }] } });
  const count = (input_tokens: number) => codexEvent('token_count', { info: { total_token_usage: { input_tokens } } });
  const transcript = jsonl(
    { type: 'session_meta', payload: { id: 'thread' } },
    mirror('# AGENTS.md instructions'), codexUser('<environment_context>metadata</environment_context>'),
    codexEvent('task_started', { turn_id: 'turn-1' }), mirror('First'), codexUser('First'),
    codexAnswer('Draft'), codexAnswer('Final'), count(10), codexEvent('task_complete'),
    codexContext('turn-2'), codexUser('Second'), mirror('Second'), { type: 'compacted' },
    codexAnswer('Second answer'), count(25), codexEvent('task_complete'),
    codexUser('Third'), codexAnswer('Last'), codexEvent('task_complete', { turn_id: 'turn-3' }),
  );
  const turns = splitNativeTranscriptIntoTurns('codex', transcript);
  assert.deepEqual(turns.map(x => [x.prompt, x.summary, x.nativeAnchorId, x.compactedInTurn, x.usage?.inputTokens]), [
    ['First', 'Final', 'turn-1', false, undefined],
    ['Second', 'Second answer', 'turn-2', true, undefined],
    ['Third', 'Last', 'turn-3', false, 25],
  ]);
  assert.equal(turns[0].events[0].title, 'Codex session');
  assert.equal(turns.flatMap(x => x.events).filter(e => e.kind === 'usage').length, 1);
  for (const turn of turns) {
    assert.deepEqual(turn.events.map(e => e.index), turn.events.map((_, i) => i));
    assert.deepEqual(turn.events.filter(e => e.kind === 'user').map(e => e.nativeId), [turn.nativeAnchorId]);
  }
  const file = join(store.dataDir, 'rollout.jsonl');
  writeFileSync(file, transcript + '\n{"torn":');
  assert.equal(readCodexLastCompletedTurnId(file), 'turn-3');
  writeFileSync(file + '.zst', zstdCompressSync(Buffer.from(transcript)));
  assert.deepEqual(parseNativeSessionTurns('codex', file + '.zst').map(x => x.prompt), ['First', 'Second', 'Third']);
});

test('Codex native turns never anchor aborted, errored, mismatched or unfinished work', t => {
  const { store } = fixture(t);
  const transcript = jsonl(
    codexContext('history'), codexUser('A'), codexAnswer('Done'),
    codexContext('abort'), codexUser('B'), codexAnswer('Partial'), codexEvent('turn_aborted'),
    codexContext('error'), codexUser('C'), codexEvent('error', { message: 'Stopped' }),
    codexContext('wrong'), codexUser('D'), codexAnswer('Reply'), codexEvent('task_complete', { turn_id: 'other' }),
    codexContext('pending'), codexUser('E'), codexAnswer('Working'),
  );
  const turns = splitNativeTranscriptIntoTurns('codex', transcript);
  assert.deepEqual(turns.map(x => x.nativeAnchorId), ['history', null, null, null, null]);
  const file = join(store.dataDir, 'rollout.jsonl');
  writeFileSync(file, jsonl(codexContext('current'), codexUser('Incomplete')));
  assert.equal(readCodexLastCompletedTurnId(file), null);
  appendFileSync(file, '\n' + jsonl(codexAnswer('Done'), codexEvent('task_complete')));
  assert.equal(readCodexLastCompletedTurnId(file), 'current');
});

test('Codex native turns distinguish a retry from a mirror and reject invalid completion evidence', () => {
  const transcript = jsonl(
    codexContext('abort'), codexUser('Retry'), codexEvent('turn_aborted'),
    codexContext('retry'), { type: 'response_item', payload: { type: 'message', role: 'user', content: 'Retry' } },
    codexAnswer('Done'), codexEvent('task_complete'),
    codexContext('cancelled'), codexUser('C'), codexEvent('task_complete', { status: 'aborted' }),
    codexUser('D'), codexEvent('task_complete', { turn_id: 'invalid id' }),
  );
  const turns = splitNativeTranscriptIntoTurns('codex', transcript);
  assert.deepEqual(turns.map(x => [x.prompt, x.nativeAnchorId]), [
    ['Retry', null], ['Retry', 'retry'], ['C', null], ['D', null],
  ]);
});

test('Codex native turns do not fork an earlier steering query at a later reply', () => {
  const transcript = jsonl(
    codexEvent('task_started', { turn_id: 'shared' }), codexUser('First'), codexAnswer('Draft'),
    codexUser('Correction'), { type: 'compacted' }, codexAnswer('Final'), codexEvent('task_complete', { turn_id: 'shared' }),
  );
  const turns = splitNativeTranscriptIntoTurns('codex', transcript);
  assert.deepEqual(turns.map(x => [x.prompt, x.nativeAnchorId]), [['First', null], ['Correction', 'shared']]);
  assert.equal(hasNativeCompactionBefore('codex', transcript.split('\n'), 'shared'), true);
});

test('single native turns retain the full query and ignore empty text blocks and scaffolding', () => {
  const query = 'Review\nall changes';
  const samples: [HarnessKind, string][] = [
    ['codex', jsonl({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '' }] } },
      codexUser(query), codexAnswer('Done'))],
    ['claude', jsonl({ type: 'user', message: { content: query } }, claudeAnswer('not valid', 'Done'))],
    ['agy', jsonl({ type: 'USER_INPUT', content: '<USER_REQUEST>' + query + '</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', content: 'Done' })],
    ['cursor', jsonl({ role: 'user', message: { content: '<timestamp>now</timestamp>' + query } },
      { role: 'assistant', message: { content: 'Done' } })],
    ['dsh', jsonl({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: query }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done' }] } } })],
  ];
  for (const [harness, transcript] of samples) {
    const turns = splitNativeTranscriptIntoTurns(harness, transcript);
    assert.deepEqual(turns.map(x => [x.prompt, x.summary, x.nativeAnchorId]), [[query, 'Done', null]], harness);
  }
});

test('Claude native turns and stream use only closed main-thread answers as anchors', t => {
  const { store } = fixture(t);
  const user = (content: unknown, extra = {}) => ({ type: 'user', message: { content }, ...extra });
  const final = claudeAnswer('first-end', 'Answer');
  const tool = { type: 'assistant', uuid: 'open', message: { content: [
    { type: 'text', text: 'Checking' }, { type: 'tool_use', name: 'Read', input: {} },
  ] } };
  const excluded = [
    claudeAnswer('sub', 'Nested', { parent_tool_use_id: 'call' }), claudeAnswer('side', 'Side', { isSidechain: true }),
    claudeAnswer('meta', 'Meta', { isMeta: true }), claudeAnswer('error', 'Error', { isApiErrorMessage: true }),
    claudeAnswer('api', 'Error', { is_api_error_message: true }), tool,
  ];
  const transcript = jsonl(
    user('Ignore', { isMeta: true }), user('Ignore', { isSidechain: true }), user('<system-reminder>Hidden</system-reminder>'),
    user('First<system-reminder>Hidden</system-reminder>'), claudeAnswer('early', 'Draft'),
    user([{ type: 'tool_result', content: 'Result' }]), final, ...excluded.slice(0, -1),
    user('/compact'), user('<command-name>/compact</command-name>'), { type: 'system', subtype: 'compact_boundary' },
    user('Second'), tool,
  );
  const turns = splitNativeTranscriptIntoTurns('claude', transcript);
  assert.deepEqual(turns.map(x => [x.prompt, x.summary, x.nativeAnchorId, x.compactedInTurn]), [
    ['First', 'Answer', 'first-end', true], ['Second', 'Checking', null, false],
  ]);
  assert.ok(turns[0].events.some(e => e.kind === 'tool_result'));
  assert.equal(turns[0].events.find(e => e.text === 'Answer')?.nativeId, 'first-end');
  assert.equal(parseClaudeStreamLine(jsonl(final)).anchorId, 'first-end');
  const file = join(store.dataDir, 'session.jsonl');
  writeFileSync(file, transcript);
  assert.equal(hasClaudeMainThreadMessage(file, 'first-end'), true);
  for (const row of excluded) {
    assert.equal(parseClaudeStreamLine(jsonl(row)).anchorId, row === tool ? null : undefined);
    assert.equal(hasClaudeMainThreadMessage(file, row.uuid), false);
  }
  assert.equal(hasClaudeMainThreadMessage(file, 'absent'), false);
});

test('Claude incomplete stops cannot authorize a historical fork', t => {
  const { store } = fixture(t);
  const path = join(store.dataDir, 'claude.jsonl');
  for (const stop_reason of ['max_tokens', 'pause_turn', 'tool_use']) {
    const row = jsonl({ type: 'assistant', uuid: 'unfinished', message: {
      stop_reason, content: [{ type: 'text', text: 'Partial' }],
    } });
    writeFileSync(path, row);
    assert.equal(hasClaudeMainThreadMessage(path, 'unfinished'), false, stop_reason);
    assert.equal(parseClaudeStreamLine(row).anchorId, null);
    assert.throws(() => hasNativeCompactionBefore('claude', [row], 'unfinished'), /anchor/i);
  }
});

test('AGY native turns strip metadata and control commands without losing checkpoints or multiplying usage', () => {
  const input = (content: string) => ({ type: 'USER_INPUT', content });
  const metadata = '<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>';
  const transcript = jsonl(input(metadata), input('<USER_REQUEST> First </USER_REQUEST>' + metadata),
    { type: 'PLANNER_RESPONSE', content: 'First answer', input_tokens: 5 }, input('/compact'), { type: 'CHECKPOINT' },
    input('Second'), { type: 'AGENT_RESPONSE', content: 'Done', input_tokens: 7 });
  const turns = splitNativeTranscriptIntoTurns('agy', transcript);
  assert.deepEqual(turns.map(x => [x.prompt, x.summary, x.nativeAnchorId, x.compactedInTurn, x.usage?.inputTokens]), [
    ['First', 'First answer', null, true, undefined], ['Second', 'Done', null, false, 12],
  ]);
  assert.equal(parseNativeTranscript('agy', transcript).filter(e => e.kind === 'user').length, 4);
});

test('Cursor native turns keep unanswered prompts separate, and degrade to a single slice without a query', () => {
  const user = (content: string) => ({ role: 'user', message: { content } });
  const answer = { role: 'assistant', message: { content: 'Answer' } };
  const turns = splitNativeTranscriptIntoTurns('cursor', jsonl(user('<timestamp>now</timestamp>'),
    user('First'), user('<system-reminder>Ignore</system-reminder>'), user('<user_query>Second</user_query>'), answer));
  assert.deepEqual(turns.map(x => [x.prompt, x.summary, x.nativeAnchorId]), [
    ['First', 'First', null], ['Second', 'Answer', null],
  ]);
  assert.deepEqual(splitNativeTranscriptIntoTurns('cursor', jsonl(answer)).map(x => x.summary), ['Answer']);
});

test('DSH native turns require user append text and keep one aggregate usage sample', t => {
  const { store } = fixture(t);
  const content = (text: string) => [{ type: 'text', text }];
  const user = (text: string, kind = 'user', surfaceOp = 'append') =>
    ({ type: 'user/message', surfaceOp, data: { source: { kind }, content: content(text) } });
  const answer = (text: string) => ({ type: 'assistant/message',
    data: { message: { content: content(text) }, usage: { inputTokens: 5, outputTokens: 3 } } });
  const transcript = jsonl(user('First'), user('Hidden', 'system'), answer('A'), user('  '),
    user('Hidden', 'user', 'replace'), user('Second'), answer('B'));
  assert.deepEqual(splitNativeTranscriptIntoTurns('dsh', transcript).map(x =>
    [x.prompt, x.summary, x.nativeAnchorId, x.usage?.inputTokens]), [['First', 'A', null, undefined], ['Second', 'B', null, 10]]);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = store.dataDir;
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
  const dir = join(store.dataDir, 'sessions', 'project', 'test');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'session.v4.jsonl.zstd');
  const header = { type: 'session', id: 'test', cwd: store.dataDir, version: 4, createdAt: 1, delegationDepth: 0, isSeeded: false };
  writeFileSync(path, zstdCompressSync(Buffer.from(jsonl(header) + '\n' + transcript)));
  assert.equal(readDshSession(path, 'test').digest.turnCount, 2);
  assert.deepEqual(parseNativeSessionTurns('dsh', path).map(x => x.prompt), ['First', 'Second']);
});

test('anchor compaction scans stop at completion, not start, and fail closed even after compaction', t => {
  const { store } = fixture(t);
  const file = join(store.dataDir, 'session.jsonl');
  const clean = jsonl(codexContext('start'), codexUser('First'), codexAnswer('Reply'), codexEvent('task_complete'));
  const lines = (clean + '\n' + jsonl(codexContext('end'), { type: 'compacted' }, codexEvent('task_complete'))).split('\n');
  function* prefix() {
    yield* clean.split('\n');
    assert.fail('scanned beyond the anchor');
  }
  assert.equal(hasNativeCompactionBefore('codex', prefix(), 'start'), false);
  assert.equal(hasNativeCompactionBefore('codex', lines, 'end'), true);
  assert.equal(hasNativeCompactionBefore('codex', lines), true);
  assert.throws(() => hasNativeCompactionBefore('codex', lines, 'absent'), /anchor/i);
  assert.throws(() => hasNativeCompactionBefore('codex', ['{"torn":', ...lines], 'start'));
  assert.throws(() => hasNativeCompactionBefore('codex', [jsonl(codexContext('pending'))], 'pending'), /anchor/i);
  const point = { harness: 'codex', nativeSessionPath: file } as const;
  assert.throws(() => nativeSessionCompacted(point, 'start'), /anchor/i);
  writeFileSync(file, lines.join('\n'));
  assert.equal(nativeSessionCompacted(point, 'start'), false);
  assert.equal(nativeSessionCompacted(point), true);
  writeFileSync(file + '.zst', zstdCompressSync(Buffer.from(lines.join('\n'))));
  assert.equal(nativeSessionCompacted({ ...point, nativeSessionPath: file + '.zst' }, 'start'), false);
  const claude = jsonl(claudeAnswer('a', 'First'), { type: 'system', subtype: 'compact_boundary' },
    claudeAnswer('side', 'Hidden', { isSidechain: true }), claudeAnswer('b', 'Last')).split('\n');
  assert.equal(hasNativeCompactionBefore('claude', claude, 'a'), false);
  assert.equal(hasNativeCompactionBefore('claude', claude, 'b'), true);
  assert.throws(() => hasNativeCompactionBefore('claude', claude, 'side'), /anchor/i);
});

test('turn counts are exact for small sessions and omitted for incomplete scan windows', t => {
  const { store } = fixture(t);
  const path = join(store.dataDir, 'transcript.jsonl');
  const summary = { ...nativeSummary('small'), path };
  const rows = jsonl(codexUser('A'), codexAnswer('One'), codexUser('B'), codexAnswer('Two'));
  writeFileSync(path, rows);
  assert.equal(extractNativeSessionDigest(summary).turnCount, 2);
  appendFileSync(path, '\n' + jsonl(codexAnswer('x'.repeat(300_000)), codexUser('C')));
  assert.equal(extractNativeSessionDigest(summary).turnCount, undefined);
});

test('session index includes the actual user query at its original event index', t => {
  const { point, run } = fixture(t);
  const p = point('Index'), r = run(p);
  const bus = new TrifoldEventBus();
  bus.appendSessionEvent(r.eventsPath, event('thinking', 'hidden'));
  const query = bus.appendSessionEvent(r.eventsPath, event('user', 'Check the query'));
  const view = bus.buildSessionView({ point: p, run: r, crossReads: [], level: 'index', query: 'QUERY' });
  assert.deepEqual(view.events, [query]);
});

test('session previews distinguish a prompt echo from a message with the same prefix and length', t => {
  const { point, run } = fixture(t);
  const p = point('A'), r = run(p);
  const bus = new TrifoldEventBus();
  bus.appendSessionEvent(r.eventsPath, event('user', r.compiledPrompt));
  bus.appendSessionEvent(r.eventsPath, event('user', r.compiledPrompt.slice(0, -1) + '!'));
  const view = bus.buildSessionView({ point: p, run: r, crossReads: [], level: 'slice', previewChars: 3 });
  assert.deepEqual(view.events.map(e => e.promptEcho), [true, undefined]);
});

test('views keep cards small, index only signals, slice full matches and recover torn JSONL', t => {
  const { point, run } = fixture(t);
  const p = point('A'), r = run(p);
  const bus = new TrifoldEventBus();
  const args = { point: p, run: r, crossReads: [] };
  assert.deepEqual(bus.readSessionEvents(r.eventsPath), []);
  const first = bus.appendSessionEvent(r.eventsPath, event('thinking', 'internal'));
  assert.equal(first.index, 0);
  const tool = bus.appendSessionEvent(r.eventsPath, {
    ...event('tool_call', 'x'.repeat(500)), toolName: 'ReadFile', raw: { full: 'payload' },
  });
  appendFileSync(r.eventsPath, '{"index":2,"text":');
  assert.deepEqual(bus.readSessionEvents(r.eventsPath), [first, tool]);
  const next = new TrifoldEventBus().appendSessionEvent(r.eventsPath, event('message', 'ReadFile done'));
  assert.equal(next.index, 2);
  assert.deepEqual(bus.readSessionEvents(r.eventsPath), [first, tool, next]);
  const card = bus.buildSessionView({ ...args, level: 'card' });
  assert.deepEqual(card.events, []);
  assert.equal(card.totalEvents, 3);
  assert.equal(card.card.totalEvents, 3);
  assert.equal(card.card.title, p.title);
  assert.equal(card.card.pointId, p.id);
  assert.equal(card.card.lockedByHuman, false);
  const index = bus.buildSessionView({ ...args, level: 'index' });
  assert.deepEqual(index.events.map(e => e.index), [1, 2]);
  assert.ok(index.events[0].text.length <= 220);
  assert.equal(index.maxChars, 4000);
  assert.equal(index.events[0].truncated, true);
  assert.equal(index.events[0].originalLength, 500);
  assert.equal(index.events[0].raw, undefined);
  const slice = bus.buildSessionView({ ...args, level: 'slice', from: 0, limit: 1, query: 'readFILE' });
  assert.equal(slice.maxChars, 8000);
  assert.equal(slice.events.length, 1);
  assert.equal(slice.events[0].raw, undefined);
  assert.equal(slice.events[0].text, tool.text);
  assert.deepEqual(bus.buildSessionView({ ...args, level: 'slice', from: 1, limit: 1, includeRaw: true }).events, [tool]);
  assert.deepEqual(bus.buildSessionView({ ...args, run: null, level: 'slice' }).events, []);
});

test('large UTF-8 records survive chunk boundaries; preview search uses full text and paginates matches', t => {
  const { point, run } = fixture(t);
  const p = point('A'), r = run(p);
  const bus = new TrifoldEventBus();
  const large = bus.appendSessionEvent(r.eventsPath, event('message', '测'.repeat(50000) + ' end'));
  const titleMatch = bus.appendSessionEvent(r.eventsPath, { ...event('usage', 'small'), title: 'END' });
  appendFileSync(r.eventsPath, '\nnull\n{}\n{invalid}\n');
  assert.deepEqual(bus.readSessionEvents(r.eventsPath), [large, titleMatch]);
  const args = { point: p, run: r, crossReads: [], level: 'index' as const, query: 'end', limit: 1 };
  const first = bus.buildSessionView(args);
  assert.equal(first.totalEvents, 2);
  assert.equal(first.events[0].text, '测'.repeat(220));
  assert.deepEqual(bus.buildSessionView({ ...args, from: 1 }).events, [titleMatch]);
});

test('concurrent writers allocate unique contiguous session indices', async t => {
  const { point, run } = fixture(t);
  const { eventsPath } = run(point('A'));
  const moduleUrl = new URL('../server/src/core/events.ts', import.meta.url);
  const code = `
    import { TrifoldEventBus } from '${moduleUrl}';
    import { workerData } from 'node:worker_threads';
    const bus = new TrifoldEventBus();
    for (let i = 0; i < 30; i++) bus.appendSessionEvent(workerData.path, workerData.event);
  `;
  await Promise.all([1, 2, 3].map(n => new Promise<void>((resolve, reject) => {
    const worker = new Worker(code, { eval: true, workerData: { path: eventsPath, event: event('message', String(n)) } });
    worker.once('error', reject);
    worker.once('exit', code => code === 0 ? resolve() : reject(new Error('Worker exited ' + code)));
  })));
  const events = new TrifoldEventBus().readSessionEvents(eventsPath);
  assert.deepEqual(events.map(e => e.index), Array.from({ length: 90 }, (_, i) => i));
});

test('SSE routes by goal, supports global subscribers and cleans up on close/error', () => {
  const bus = new TrifoldEventBus();
  function listen(goalId: string | null) {
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    const frames: string[] = [];
    res.write = (chunk: string) => { frames.push(chunk); return true; };
    const unsubscribe = bus.subscribe(goalId, res);
    return { res, frames, unsubscribe };
  }
  const a = listen('a'), b = listen('b'), all = listen(null);
  const publish = () => bus.publish({ type: 'graph.changed', goalId: 'a' });
  publish();
  assert.match(a.frames.join(''), /graph.changed/);
  assert.doesNotMatch(b.frames.join(''), /graph.changed/);
  assert.match(all.frames.join(''), /graph.changed/);
  bus.publish({ type: 'goals.changed' });
  assert.match(a.frames.join(''), /goals.changed/);
  assert.match(b.frames.join(''), /goals.changed/);
  assert.match(all.frames.join(''), /goals.changed/);
  const bBefore = b.frames.length;
  bus.publish({ type: 'goals.changed', goalId: 'a' });
  assert.equal(b.frames.length, bBefore + 1);
  a.res.emit('close');
  all.res.emit('error', new Error('closed'));
  b.unsubscribe();
  const lengths = [a.frames.length, all.frames.length];
  publish();
  assert.deepEqual([a.frames.length, all.frames.length], lengths);
});

test('goal CRUD API broadcasts goals.changed globally without leaking other goal graph events', async t => {
  const { goalId: existingGoalId, request, eventBus } = apiFixture(t);
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  const events: Array<{ type: string; goalId?: string }> = [];
  res.write = (chunk: string) => {
    const match = String(chunk).match(/^data: (.+)\n\n$/);
    if (match) events.push(JSON.parse(match[1]));
    return true;
  };
  const unsubscribe = eventBus.subscribe(existingGoalId, res);
  t.after(unsubscribe);

  const created = await request('POST', 'goals', { title: 'External goal' }, 201);
  assert.deepEqual(events.map(e => e.type), ['goals.changed']);

  events.length = 0;
  await request('PATCH', `goals/${created.goal.id}`, { title: 'Renamed external goal', pinned: true }, 200);
  assert.deepEqual(events.map(e => e.type), ['goals.changed']);

  events.length = 0;
  await request('DELETE', `goals/${created.goal.id}`, {}, 200);
  assert.deepEqual(events.map(e => e.type), ['goals.changed']);
});

function legacyDatabase(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-legacy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'trifold.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE goals (id TEXT PRIMARY KEY, title TEXT, description TEXT, cwd TEXT,
      constraints_json TEXT NOT NULL, created_at TEXT, updated_at TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, goal_id TEXT REFERENCES goals, title TEXT, description TEXT,
      position INTEGER, created_at TEXT, updated_at TEXT, UNIQUE(goal_id, id));
    CREATE TABLE points (id TEXT PRIMARY KEY, goal_id TEXT, task_id TEXT REFERENCES tasks, title TEXT, prompt TEXT,
      harness TEXT, model TEXT, pins_json TEXT NOT NULL, status TEXT DEFAULT 'pending', conclusion_json TEXT,
      pending_question_json TEXT, stale_reason TEXT, version INTEGER DEFAULT 1, active_run_id TEXT, last_run_id TEXT,
      native_session_id TEXT, native_session_path TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE edges (id TEXT PRIMARY KEY, goal_id TEXT, from_point_id TEXT REFERENCES points,
      to_point_id TEXT REFERENCES points, kind TEXT NOT NULL, note TEXT, created_at TEXT,
      UNIQUE(goal_id, from_point_id, to_point_id, kind));
    CREATE TABLE runs (id TEXT PRIMARY KEY, point_id TEXT REFERENCES points ON DELETE CASCADE, goal_id TEXT,
      harness TEXT, model TEXT, mode TEXT, status TEXT, pid INTEGER, native_session_id TEXT, native_session_path TEXT,
      events_path TEXT, compiled_prompt TEXT, error TEXT, usage_json TEXT, started_at TEXT, ended_at TEXT);
    CREATE TABLE cross_reads (id TEXT PRIMARY KEY, caller_point_id TEXT REFERENCES points ON DELETE CASCADE,
      target_point_id TEXT REFERENCES points ON DELETE CASCADE, level TEXT, query TEXT, created_at TEXT);
    INSERT INTO goals VALUES ('g','Study','Plan','/tmp','["No network"]','1','2');
    INSERT INTO tasks VALUES ('t','g','Test','',0,'1','2');
    INSERT INTO points (id, goal_id, task_id, title, prompt, pins_json, harness, last_run_id) VALUES
      ('a','g','t','A','Read','["UTC","No writes"]','codex','r1'),
      ('b','g','t','B','Analyze\n\n要求：\n- Evidence','["Evidence"]','agy','r2'),
      ('c','g','t','C','Publish','[]','codex',NULL);
    INSERT INTO edges VALUES ('e1','g','a','b','depends_on',NULL,'1'), ('e2','g','a','b','informs','old','2');
    INSERT INTO runs (id, point_id, goal_id, harness, status, native_session_id, events_path, usage_json, started_at)
      VALUES ('r1','a','g','codex','done','sid1','a.jsonl','{"inputTokens":12}','1'),
             ('r2','b','g','agy','done','sid2','b.jsonl',NULL,'2');
    INSERT INTO cross_reads VALUES ('cr','b','a','slice','why','2');
  `);
  db.close();
  return { dir, path };
}

test('native anchors migrate as null, persist across reopen and detach on startup repair', t => {
  const { store, point, run } = fixture(t);
  const p = point('Legacy'), r = run(p);
  const binding = { nativeSessionId: 'thread', nativeAnchorId: 'turn-a' };
  store.updateRun(r.id, { status: 'done', nativeSessionId: binding.nativeSessionId });
  store.updatePointRuntime(p.id, { nativeSessionId: binding.nativeSessionId });
  store.close();
  const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
  db.exec('ALTER TABLE points DROP COLUMN nativeAnchorId; ALTER TABLE runs DROP COLUMN nativeAnchorId');
  db.close();
  const migrated = new TrifoldStore(store.dataDir);
  assert.equal(migrated.getPoint(p.id)?.nativeAnchorId, null);
  assert.equal(migrated.getRun(r.id)?.nativeAnchorId, null);
  migrated.updatePointRuntime(p.id, binding);
  migrated.updateRun(r.id, binding);
  migrated.close();
  const reopened = new TrifoldStore(store.dataDir);
  assert.equal(reopened.getPoint(p.id)?.nativeAnchorId, binding.nativeAnchorId);
  assert.equal(reopened.getRun(r.id)?.nativeAnchorId, binding.nativeAnchorId);
  reopened.close();
  const legacy = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
  legacy.prepare("UPDATE points SET harness = 'claude' WHERE id = ?").run(p.id);
  legacy.close();
  const repaired = new TrifoldStore(store.dataDir);
  try {
    assert.equal(repaired.getPoint(p.id)?.nativeAnchorId, null);
    assert.equal(repaired.getRun(r.id)?.nativeAnchorId, binding.nativeAnchorId);
  } finally {
    repaired.close();
  }
});

test('native anchors follow session identity, not Point edits, harness switches or cross-Goal moves', t => {
  const { store, goalId, task, point } = fixture(t);
  const p = point('Bound');
  assert.throws(() => store.updatePointRuntime(p.id, { nativeAnchorId: 'unbound' }), /CHECK/);
  const binding = { nativeSessionId: 'thread', nativeAnchorId: 'turn-a' };
  const r = store.createRun({ goalId, pointId: p.id, model: 'default', harness: p.harness, mode: 'fresh',
    eventsPath: join(store.runsDir, 'events.jsonl'), compiledPrompt: p.prompt, ...binding });
  assert.equal(r.nativeAnchorId, 'turn-a');
  store.updatePointRuntime(p.id, binding);
  assert.equal(store.updatePointRuntime(p.id, { nativeSessionId: 'thread' })?.nativeAnchorId, 'turn-a');
  assert.equal(store.updateRun(r.id, { status: 'done' })?.nativeAnchorId, 'turn-a');
  for (const nativeSessionId of ['other', null]) {
    assert.equal(store.updatePointRuntime(p.id, { nativeSessionId })?.nativeAnchorId, null);
    assert.equal(store.updateRun(r.id, { nativeSessionId })?.nativeAnchorId, null);
    store.updatePointRuntime(p.id, binding);
    store.updateRun(r.id, binding);
  }
  assert.equal(store.updatePoint(p.id, { harness: 'claude' })?.nativeAnchorId, null);
  const other = point('Task move');
  store.updatePointRuntime(other.id, binding);
  const targetGoalId = store.createGoal({ title: 'Target' }).id;
  store.updatePointRuntime(p.id, binding);
  assert.equal(store.movePoint(p.id, { targetGoalId })?.point.nativeAnchorId, null);
  store.moveTask(task.id, { targetGoalId });
  assert.equal(store.getPoint(other.id)?.nativeAnchorId, null);
  assert.equal(store.getRun(r.id)?.nativeAnchorId, 'turn-a');
});

test('V0.1 migration folds briefs once, deduplicates edges and preserves runs and cross-reads', t => {
  const { dir, path } = legacyDatabase(t);
  const store = new TrifoldStore(dir);
  const snapshot = store.getGoalGraphSnapshot('g', [])!;
  store.close();
  assert.equal(snapshot.goal.autoAdvance, false);
  assert.equal(snapshot.goal.maxAutoSpawns, 4);
  assert.ok(snapshot.points.every(p => p.spawnedByRunId === null));
  assert.equal(snapshot.goal.pinned, false);
  assert.equal(snapshot.goal.archived, false);
  assert.equal(snapshot.goal.description, 'Plan\n\n核心原则：\n- No network');
  assert.ok(!('constraints_json' in snapshot.goal));
  const [a, b, c] = snapshot.points;
  assert.equal(a.prompt, 'Read\n\n要求：\n- UTC\n- No writes');
  assert.equal(b.prompt, 'Analyze\n\n要求：\n- Evidence');
  assert.ok(!('pins_json' in a));
  assert.deepEqual([a.lockedByHuman, b.lockedByHuman, c.lockedByHuman], [true, true, false]);
  assert.deepEqual(snapshot.edges, [{ id: 'e1', goalId: 'g', fromPointId: 'a', toPointId: 'b', createdAt: '1' }]);
  assert.equal(snapshot.runsByPoint.a[0].nativeSessionId, 'sid1');
  assert.equal(snapshot.runsByPoint.a[0].sessionStrategy, null);
  assert.equal(snapshot.runsByPoint.a[0].usage?.inputTokens, 12);
  assert.equal(a.sessionVersion, null);
  assert.equal(snapshot.runsByPoint.a[0].pointVersion, 0);
  assert.deepEqual(snapshot.runsByPoint.b[0].upstreamVersions, {});
  assert.equal(snapshot.runsByPoint.b[0].eventsPath, 'b.jsonl');
  assert.equal(snapshot.runsByPoint.b[0].id, b.lastRunId);
  assert.deepEqual(snapshot.crossReads, [{
    id: 'cr', callerPointId: 'b', targetPointId: 'a', targetTitle: 'A', level: 'slice', query: 'why', createdAt: '2',
  }]);

  const db = new DatabaseSync(path);
  assert.equal(db.prepare("SELECT count(*) AS n FROM points WHERE pins_json <> '[]'").get()!.n, 0);
  assert.equal(db.prepare('SELECT constraints_json FROM goals').get()!.constraints_json, '[]');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.throws(() => db.exec("INSERT INTO edges VALUES ('dup','g','a','b','3')"), /unique/i);
  db.close();

  const reopened = new TrifoldStore(dir);
  try {
    assert.deepEqual(reopened.getGoalGraphSnapshot('g', []), snapshot);
    reopened.createGoal({ title: 'New' });
    const { point } = reopened.createPoint({ goalId: 'g', taskId: 't', title: 'New', prompt: 'Go', dependsOn: ['b'] });
    assert.equal(point.lockedByHuman, false);
    assert.equal(reopened.listEdges('g').length, 2);
  } finally {
    reopened.close();
  }
});

test('harness constraint migration keeps every row, index and foreign key while allowing a new harness', t => {
  const { store, point, run, goal } = fixture(t);
  const a = point('A'), b = point('B', a);
  run(a);
  store.recordCrossRead({ callerPointId: b.id, targetPointId: a.id, level: 'card' });
  const before = store.getGoalGraphSnapshot(goal.id, []);
  const dir = store.dataDir;
  store.close();

  // Recreate the database as released before Cursor support.
  const path = join(dir, 'trifold.sqlite');
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  const indexes = () => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' ORDER BY name").all();
  const originalIndexes = indexes();
  for (const table of ['points', 'runs']) {
    const entries = db.prepare('SELECT type, sql FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL').all(table);
    const sql = String(entries.find(e => e.type === 'table')!.sql);
    assert.ok(sql.includes(",'cursor'"));
    db.exec(sql.replace(",'cursor'", '').replace(/^CREATE TABLE "?\w+"?/, 'CREATE TABLE old'));
    db.exec(`INSERT INTO old SELECT * FROM ${table}; DROP TABLE ${table}; ALTER TABLE old RENAME TO ${table}`);
    for (const e of entries) if (e.type === 'index') db.exec(String(e.sql));
  }
  assert.throws(() => db.exec("UPDATE points SET harness = 'cursor'"), /CHECK/);

  const migrated = new TrifoldStore(dir);
  t.after(() => migrated.close());
  assert.deepEqual(migrated.getGoalGraphSnapshot(goal.id, []), before);
  assert.deepEqual(indexes(), originalIndexes);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
  assert.equal(migrated.updatePoint(a.id, { harness: 'cursor' })?.harness, 'cursor');
  const cursorRun = migrated.createRun({ goalId: goal.id, pointId: a.id, harness: 'cursor', model: 'default', mode: 'fresh',
    eventsPath: join(dir, 'cursor.jsonl'), compiledPrompt: 'Test' });
  assert.equal(migrated.getRun(cursorRun.id)?.harness, 'cursor');
  migrated.deleteGoal(goal.id);
  assert.equal(migrated.getPoint(a.id), null);
  assert.deepEqual(migrated.listRunsForGoal(goal.id), []);
});

for (const failedResume of [false, true]) {
  test(`reopening detaches only cross-harness bindings (failed resume: ${failedResume})`, t => {
    const { store, point, run } = fixture(t);
    const switched = point('Switched'), unchanged = point('Unchanged');
    for (const p of [switched, unchanged]) {
      let last = store.updateRun(run(p).id, { status: 'done', nativeSessionId: p.id })!;
      if (failedResume) {
        // A failed resume retains the requested ID even if the CLI never confirmed it.
        const retry = store.createRun({
          goalId: p.goalId, pointId: p.id, harness: p === switched ? 'claude' : 'codex', model: 'default',
          mode: 'resume', sessionStrategy: 'resume_self', nativeSessionId: p.id,
          eventsPath: join(store.runsDir, p.id, 'retry.jsonl'), compiledPrompt: 'Continue',
        });
        last = store.updateRun(retry.id, { status: 'failed' })!;
      }
      store.updatePointRuntime(p.id, {
        status: failedResume ? 'failed' : 'done', lastRunId: last.id,
        nativeSessionId: p.id, nativeSessionPath: p.id + '.jsonl', sessionVersion: 1,
      });
    }
    const before = store.getPoint(switched.id)!, control = store.getPoint(unchanged.id);
    const history = store.listRunsForPoint(switched.id);
    store.close();
    const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
    db.prepare("UPDATE points SET harness = 'claude' WHERE id = ?").run(switched.id);
    db.close();
    const reopened = new TrifoldStore(store.dataDir);
    t.after(() => reopened.close());
    assert.deepEqual(reopened.getPoint(switched.id), {
      ...before, harness: 'claude', nativeSessionId: null, nativeSessionPath: null, sessionVersion: null,
    });
    assert.deepEqual(reopened.getPoint(unchanged.id), control);
    assert.deepEqual(reopened.listRunsForPoint(switched.id), history);
  });
}

test('migration rolls back schema and data changes on malformed legacy input', t => {
  const { dir, path } = legacyDatabase(t);
  const db = new DatabaseSync(path);
  try {
    db.exec("UPDATE points SET pins_json = 'invalid' WHERE id = 'b'");
    assert.throws(() => new TrifoldStore(dir));
    assert.ok(!db.prepare('PRAGMA table_info(points)').all().some(col => col.name === 'locked_by_human'));
    assert.equal(db.prepare("SELECT prompt FROM points WHERE id = 'a'").get()!.prompt, 'Read');
    assert.equal(db.prepare('SELECT constraints_json FROM goals').get()!.constraints_json, '["No network"]');
    assert.equal(db.prepare('SELECT count(*) AS n FROM edges').get()!.n, 2);
  } finally {
    db.close();
  }
});

test('starter turns a to-do feature choice into parallel design and test inputs for a development ticket', async t => {
  const { store, goalId, request } = apiFixture(t);
  store.deleteGoal(goalId);
  const bus = new TrifoldEventBus();
  ensureStarterGoal(store, bus, store.dataDir, kind => kind === 'dsh' ? process.execPath : null);
  const [goal] = store.listGoals();
  assert.equal(goal.autoAdvance, false);
  const points = store.listPoints(goal.id);
  const edges = store.listEdges(goal.id);
  assert.ok(points.every(p => p.lockedByHuman && p.harness === 'dsh' && !p.conclusion));
  assert.deepEqual(getReadyPoints(points, edges), []);
  const choice = points.find(p => p.status === 'needs_human');
  assert.ok(choice?.pendingQuestion?.options.length);
  const answer = '批量完成';
  assert.ok(choice.pendingQuestion.options.includes(answer));
  await request('POST', 'points/' + choice.id + '/answer', { answer, rerunPoint: false });
  assert.equal(store.listRunsForGoal(goal.id).length, 0);
  const ready = () => getReadyPoints(store.listPoints(goal.id), edges);
  const parallel = ready();
  assert.deepEqual(parallel.map(p => p.title).sort(), ['设计操作流程', '列出测试用例'].sort());
  for (const point of parallel) {
    const prompt = compilePointPrompt({
      goal, point, task: store.getTask(point.taskId)!, allPoints: store.listPoints(goal.id), edges,
      previousRuns: [], cliPath: 'trifold', apiUrl: 'http://localhost', skillInstalled: false,
    });
    assert.ok(prompt.includes(answer));
  }
  store.updatePoint(parallel[0].id, { status: 'done' });
  assert.deepEqual(ready(), [parallel[1]]);
  store.updatePoint(parallel[1].id, { status: 'done' });
  const last = ready();
  assert.deepEqual(last.map(p => p.title), ['写开发任务单']);
  assert.deepEqual(new Set(edges.filter(e => e.toPointId === last[0].id).map(e => e.fromPointId)),
    new Set(parallel.map(p => p.id)));
});

test('starter is browsable without a CLI and never replaces existing work', t => {
  const { store, goalId } = fixture(t);
  store.deleteGoal(goalId);
  const bus = new TrifoldEventBus();
  ensureStarterGoal(store, bus, store.dataDir, () => null);
  const [goal] = store.listGoals();
  const points = store.listPoints(goal.id);
  assert.ok(points.length && points.every(p => p.harness === HARNESSES[0]));
  ensureStarterGoal(store, bus, store.dataDir, () => assert.fail('should not probe again'));
  assert.deepEqual(store.listGoals(), [goal]);
  assert.deepEqual(store.listPoints(goal.id), points);
});

function apiFixture(
  t: TestContext,
  overrides?: {
    pickDirectory?: (initialPath?: string) => Promise<PickDirectoryResult>;
    revealFile?: (resolvedPath: string, info: { isDirectory: boolean }) => Promise<void>;
    testSsh?: (remote: GoalRemoteConfig) => Promise<SshTestResult>;
  },
) {
  const setup = fixture(t);
  const { store } = setup;
  const eventBus = new TrifoldEventBus();
  const runner = new HarnessRunner({ store, eventBus, cliPath: 'trifold', apiUrl: 'http://localhost' });
  const handle = createRequestHandler({
    store, eventBus, runner, staticDir: store.dataDir,
    pickDirectory: overrides?.pickDirectory,
    revealFile: overrides?.revealFile,
    testSsh: overrides?.testSsh,
  });
  async function request(method: string, path: string, body: object = {}, status = 200) {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.url = '/api/' + path;
    req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    const res = new ServerResponse(req);
    const end = t.mock.method(res, 'end', () => res);
    await handle(req, res);
    const json = JSON.parse(String(end.mock.calls[0].arguments[0]));
    assert.equal(res.statusCode, status, JSON.stringify(json));
    return json;
  }
  return { ...setup, request, runner, eventBus, handle };
}

test('usage ledger weights comparable inputs and counts every persisted Run in its current Task and Goal', async t => {
  const { store, goalId, task, point, request, run } = apiFixture(t);
  const a = point('Research'), b = point('Delivery'), empty = point('Waiting');
  const history = store.createTask({ goalId, title: 'History' });
  const record = (p: Point, sessionStrategy: Run['sessionStrategy'], usage: Run['usage'], status: Run['status'] = 'done') => {
    store.updateRun(run(p, sessionStrategy).id, { status, usage });
  };
  record(a, 'append_upstream', { inputTokens: 100, cachedInputTokens: 90, outputTokens: 12, reasoningTokens: 5, costUsd: 0.25 });
  record(a, 'fork_upstream', { inputTokens: 900, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 }, 'failed');
  record(a, 'resume_self', { inputTokens: 300, outputTokens: 4 }, 'stopped');
  record(b, 'fresh', { inputTokens: 5, cachedInputTokens: 10, compactionFallbacks: 1 });
  record(b, 'fresh', { cachedInputTokens: 7, compactionFallbacks: 0 });
  record(b, null, null, 'interrupted');
  store.movePoint(a.id, { targetTaskId: history.id });
  store.updateTask(history.id, { archived: true });
  const foreign = store.createGoal({ title: 'Other' });
  const other = store.createTask({ goalId: foreign.id, title: 'Other' });
  const unrelated = store.createPoint({ goalId: foreign.id, taskId: other.id, title: 'Other', prompt: 'Test' }).point;
  store.updateRun(run(unrelated).id, { usage: { inputTokens: 9999 } });

  const path = 'goals/' + goalId + '/usage';
  const ledger = await request('GET', path);
  assert.equal(ledger.goalId, goalId);
  assert.deepEqual(ledger.usage, {
    runCount: 6, inputTokens: 1305, cachedInputTokens: 107, uncachedInputTokens: 910,
    outputTokens: 16, reasoningTokens: 5, costUsd: 0.25, hitRate: 0.09, compactionFallbacks: 1,
    strategies: { append_upstream: 1, fork_upstream: 1, resume_self: 1, fresh: 2, unknown: 1 },
    freshReasons: {
      explicit_fresh: 0, no_upstream: 0, no_inheritable_session: 0, cross_harness: 0,
      compaction_fallback: 0, compaction_unverifiable: 0, session_conflict: 0, fork_unsupported: 0,
      anchor_fork_unsupported: 0,
      unknown: 2,
    },
    observed: { inputTokens: 4, cachedInputTokens: 4, uncachedInputTokens: 2, outputTokens: 3,
      reasoningTokens: 1, costUsd: 2, hitRate: 2, compactionFallbacks: 2 },
  });
  assert.deepEqual(ledger.byTask[history.id], ledger.byPoint[a.id]);
  assert.deepEqual(ledger.byTask[task.id], ledger.byPoint[b.id]);
  assert.equal(ledger.byPoint[a.id].inputTokens, 1300);
  assert.equal(ledger.byPoint[b.id].hitRate, null);
  assert.equal(ledger.byPoint[b.id].uncachedInputTokens, null);
  assert.equal(ledger.byPoint[empty.id].runCount, 0);
  assert.equal(ledger.byPoint[unrelated.id], undefined);
  assert.doesNotMatch(JSON.stringify(ledger), /compiledPrompt|eventsPath/);
  await request('GET', 'goals/missing/usage', {}, 404);
});

test('usage ledger distinguishes missing counters, zero and unknown launch history', async t => {
  const { store, goalId, task, point, run, request } = apiFixture(t);
  const path = 'goals/' + goalId + '/usage';
  const initial = await request('GET', path);
  assert.equal(initial.byTask[task.id].runCount, 0);
  assert.equal(initial.usage.inputTokens, null);
  const p = point('Missing');
  const r = run(p);
  const missing = (await request('GET', path)).byPoint[p.id];
  assert.equal(missing.runCount, 1);
  assert.equal(missing.strategies.unknown, 1);
  assert.equal(missing.strategies.fresh, 0);
  for (const key of Object.keys(missing.observed)) {
    assert.equal(missing[key], null, key);
    assert.equal(missing.observed[key], 0, key);
  }
  store.updateRun(r.id, { status: 'done', usage: {
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0,
  } });
  const { usage } = await request('GET', path);
  for (const key of ['inputTokens', 'cachedInputTokens', 'uncachedInputTokens', 'outputTokens', 'reasoningTokens', 'costUsd']) {
    assert.equal(usage[key], 0, key);
    assert.equal(usage.observed[key], 1, key);
  }
  assert.equal(usage.hitRate, null);
  assert.equal(usage.observed.hitRate, 0);
  assert.equal(usage.compactionFallbacks, null);

  store.updateRun(run(p, 'fresh').id, { status: 'done', usage: { inputTokens: 10, cachedInputTokens: 0 } });
  const retry = (await request('GET', path)).usage;
  assert.equal(retry.hitRate, 0);
  assert.equal(retry.uncachedInputTokens, 10);
  assert.equal(retry.strategies.fresh, 1);
  assert.equal(retry.compactionFallbacks, null, 'fresh alone does not establish why the session was new');
  assert.equal(retry.observed.compactionFallbacks, 0);
  assert.equal(retry.freshReasons.unknown, 1);
});

test('usage ledger derives compactionFallbacks and freshReasons from persisted Run.freshReason', async t => {
  const { store, goalId, point, request } = apiFixture(t);
  const p = point('Fresh reasons');
  const addFresh = (freshReason: Run['freshReason'], usage: Run['usage'] = null) => {
    const r = store.createRun({
      goalId, pointId: p.id, harness: 'agy', model: 'm', mode: 'fresh',
      sessionStrategy: 'fresh', freshReason, eventsPath: 'r.jsonl', compiledPrompt: 'p',
    });
    if (usage !== null) store.updateRun(r.id, { status: 'done', usage });
  };
  addFresh('compaction_fallback');
  addFresh('no_upstream', { inputTokens: 10, cachedInputTokens: 0 });
  addFresh('cross_harness');
  addFresh('compaction_unverifiable');
  addFresh(null);

  const { usage } = await request('GET', `goals/${goalId}/usage`);
  assert.equal(usage.strategies.fresh, 5);
  assert.equal(usage.compactionFallbacks, 1);
  assert.equal(usage.observed.compactionFallbacks, 3, 'unverifiable and legacy null remain unobserved');
  assert.equal(usage.freshReasons.compaction_fallback, 1);
  assert.equal(usage.freshReasons.no_upstream, 1);
  assert.equal(usage.freshReasons.cross_harness, 1);
  assert.equal(usage.freshReasons.compaction_unverifiable, 1);
  assert.equal(usage.freshReasons.unknown, 1);
});

async function serveApi(t: TestContext, handle: ReturnType<typeof createRequestHandler>) {
  const server = createServer(handle).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

test('status CLI returns only the selected Goal summary with the measured cache ratio', async t => {
  const { store, goalId, goal, point, run, handle, request } = apiFixture(t);
  const p = point('Read');
  store.updateRun(run(p).id, { status: 'done', usage: { inputTokens: 20, cachedInputTokens: 15 } });
  const apiUrl = await serveApi(t, handle);
  const { stdout } = await promisify(execFile)(process.execPath, ['bin/trifold.mjs', 'status', '--goal', goalId, '--json'], {
    env: { TRIFOLD_API_URL: apiUrl, TRIFOLD_GOAL_ID: 'wrong' },
  });
  const { usage } = await request('GET', 'goals/' + goalId + '/usage');
  assert.equal(usage.hitRate, 0.75);
  assert.equal(usage.reasoningTokens, null);
  const status = JSON.parse(stdout);
  assert.equal(status.goal.id, goalId);
  assert.equal(status.goal.title, goal.title);
  assert.deepEqual(status.usage, usage);
  assert.equal(status.phase, 'idle');
});

test('API rejects cross-origin and DNS-rebinding requests but keeps local clients working', async t => {
  const { store } = fixture(t);
  const eventBus = new TrifoldEventBus();
  const call = async (headers: Record<string, string>, method = 'GET', apiUrl = 'http://127.0.0.1:4319') => {
    const runner = new HarnessRunner({ store, eventBus, cliPath: 'trifold', apiUrl });
    const req = new IncomingMessage(new Socket());
    Object.assign(req, { method, url: '/api/goals', headers });
    req.push(method === 'POST' ? '{"title":"Probe"}' : null);
    if (method === 'POST') req.push(null);
    const res = new ServerResponse(req);
    t.mock.method(res, 'end', () => res);
    await createRequestHandler({ store, eventBus, runner, staticDir: store.dataDir, apiUrl })(req, res);
    assert.equal(res.getHeader('access-control-allow-origin'), undefined);
    return res.statusCode;
  };
  const host = '127.0.0.1:4319';
  const goalCount = store.listGoals().length;

  for (const origin of ['https://example.com', 'null', 'http://127.0.0.1.example.com', 'http://localhost.example.com', 'http://192.168.1.5:4319',
    // Unrelated local apps, and same host with another scheme, name or port.
    'http://localhost:3000', 'http://127.0.0.1:5179', 'http://localhost:4319', 'https://127.0.0.1:4319', 'http://127.0.0.1']) {
    assert.equal(await call({ host, origin }), 403, origin);
    // text/plain is a CORS "simple" request: browsers send it without a preflight.
    assert.equal(await call({ host, origin, 'content-type': 'text/plain' }, 'POST'), 403, origin);
    assert.equal(await call({ host, origin }, 'OPTIONS'), 403, origin);
  }
  for (const bad of ['evil.example:4319', '127.0.0.1.evil.example', 'bad host']) {
    assert.equal(await call({ host: bad }), 403, bad);
    assert.equal(await call({ host: bad, origin: `http://${bad}` }, 'POST'), 403, bad);
  }
  assert.equal(store.listGoals().length, goalCount, 'rejected writes have no effect');

  assert.equal(await call({ host }), 200, 'CLI/MCP send no Origin');
  assert.equal(await call({ host, origin: `http://${host}` }, 'POST'), 201, 'same origin');
  assert.equal(await call({ host }, 'POST'), 201, 'CLI/MCP and the Vite proxy write without Origin');
  assert.equal(await call({ host: 'localhost:4319', origin: 'http://localhost:4319' }), 200, 'opened as localhost');
  assert.equal(await call({ host: '[::1]:4319', origin: 'http://[::1]:4319' }), 200, 'IPv6 loopback');
  // TRIFOLD_HOST=0.0.0.0 reached by address, and TRIFOLD_HOST set to a name.
  assert.equal(await call({ host: '192.168.1.5:80', origin: 'http://192.168.1.5' }, 'GET', 'http://0.0.0.0:80'), 200);
  assert.equal(await call({ host: 'devbox:9000', origin: 'http://devbox:9000' }, 'GET', 'http://DevBox:9000'), 200);
  assert.equal(await call({ host: '[::1]:4319' }, 'GET', 'http://:::4319'), 200, 'unparseable apiUrl (TRIFOLD_HOST=::)');
});

test('GET /api/health counts live runs globally and lists sorted, distinct Goal IDs', async t => {
  const { store, goalId, point, run, runner, request } = apiFixture(t);
  t.mock.method(runner, 'detectHarnesses', async () => []);
  const { goal } = await request('POST', 'goals', { title: 'Other' }, 201);
  const { point: other } = await request('POST', `goals/${goal.id}/points`, { title: 'C' }, 201);
  const runs = [run(point('A')), run(point('B')), run(other)];

  const idle = await request('GET', 'health');
  assert.equal(idle.activeRunCount, 0);
  assert.deepEqual(idle.activeRunGoalIds, []);
  assert.equal(idle.activePlannerCount, 0);
  assert.equal(idle.launchingCount, 0);

  runs.sort((a, b) => b.goalId.localeCompare(a.goalId));
  t.mock.method(runner, 'getLiveRunIds', () => runs.map(r => r.id));
  t.mock.method(runner, 'getActivePlannerCount', () => 2);
  t.mock.method(runner, 'getLaunchingCount', () => 1);
  const active = await request('GET', 'health');
  assert.equal(active.activeRunCount, 3);
  assert.deepEqual(active.activeRunGoalIds, [goalId, goal.id].sort());
  assert.equal(active.activePlannerCount, 2);
  assert.equal(active.launchingCount, 1);

  store.deleteGoal(goal.id);
  const exiting = await request('GET', 'health');
  assert.equal(exiting.activeRunCount, 3);
  assert.deepEqual(exiting.activeRunGoalIds, [goalId]);
});

test('system pick-directory validates initialPath, returns chosen or cancelled result, and maps unavailable to 501', async t => {
  const seen: Array<string | undefined> = [];
  let mode: 'ok' | 'cancel' | 'unavailable' = 'ok';
  const { request } = apiFixture(t, {
    pickDirectory: async (initialPath) => {
      seen.push(initialPath);
      if (mode === 'unavailable') throw new PickerUnavailableError('unavailable');
      if (mode === 'cancel') return { path: null, cancelled: true };
      return { path: '/workspace/demo', cancelled: false };
    },
  });
  await request('POST', 'system/pick-directory', { initialPath: 123 }, 400);
  const picked = await request('POST', 'system/pick-directory', { initialPath: '  /tmp  ' });
  assert.deepEqual(picked, { path: '/workspace/demo', cancelled: false });
  assert.deepEqual(seen, ['/tmp']);

  mode = 'cancel';
  const cancelled = await request('POST', 'system/pick-directory', {});
  assert.deepEqual(cancelled, { path: null, cancelled: true });

  mode = 'unavailable';
  const unavailable = await request('POST', 'system/pick-directory', {}, 501);
  assert.match(unavailable.error, /unavailable/i);
});

test('V0.8 quota migration preserves existing limits and graph data while widening the SQLite check', t => {
  const { store, goalId, point, run } = fixture(t);
  const a = point('Input');
  run(point('Output', a));
  const limits = [0, 7, 20].map(limit => store.createGoal({ title: String(limit), maxAutoSpawns: limit }));
  const snapshot = store.getGoalGraphSnapshot(goalId, [])!;
  store.close();

  const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
  try {
    db.exec(`
      ALTER TABLE goals DROP COLUMN maxAutoSpawns;
      ALTER TABLE goals ADD COLUMN maxAutoSpawns INTEGER NOT NULL DEFAULT 4 CHECK(maxAutoSpawns BETWEEN 0 AND 20);
    `);
    const set = db.prepare('UPDATE goals SET maxAutoSpawns = ? WHERE id = ?');
    for (const goal of limits) set.run(goal.maxAutoSpawns, goal.id);
  } finally {
    db.close();
  }

  const migrated = new TrifoldStore(store.dataDir);
  try {
    snapshot.goal.maxAutoSpawns = 4;
    assert.deepEqual(migrated.getGoalGraphSnapshot(goalId, []), snapshot);
    for (const goal of limits) assert.deepEqual(migrated.getGoal(goal.id), goal);
    assert.equal(migrated.updateGoal(goalId, { maxAutoSpawns: 200 })?.maxAutoSpawns, 200);
    assert.throws(() => migrated.updateGoal(goalId, { maxAutoSpawns: 201 }), /CHECK/);
    assert.equal(migrated.createGoal({ title: 'New' }).maxAutoSpawns, 20);
  } finally {
    migrated.close();
  }
  const reopened = new TrifoldStore(store.dataDir);
  try {
    assert.equal(reopened.getGoal(goalId)?.maxAutoSpawns, 200);
    for (const goal of limits) assert.deepEqual(reopened.getGoal(goal.id), goal);
  } finally {
    reopened.close();
  }
});

test('maxAutoSpawns defaults to 20, persists 0..200 and rejects invalid POST and PATCH without partial writes', async t => {
  const { goal, store, request } = apiFixture(t);
  assert.equal(goal.maxAutoSpawns, 20);
  const path = 'goals/' + goal.id;
  for (const maxAutoSpawns of [-1, 201, 1.5, Number.MAX_SAFE_INTEGER + 1, '4', true, null, [], {}]) {
    const invalid = { title: 'Invalid', maxAutoSpawns };
    await request('POST', 'goals', invalid, 400);
    await request('PATCH', path, invalid, 400);
    assert.deepEqual(store.listGoals(), [goal]);
  }
  const large = await request('POST', 'goals', { title: 'Long project', maxAutoSpawns: 200 }, 201);
  assert.equal(large.goal.maxAutoSpawns, 200);
  assert.equal(large.goal.autoAdvance, false);
  const created = await request('POST', 'goals', { title: 'Manual only', maxAutoSpawns: 0 }, 201);
  assert.equal(created.goal.maxAutoSpawns, 0);
  for (const maxAutoSpawns of [0, 7, 20, 21, 200]) {
    const result = await request('PATCH', path, { maxAutoSpawns });
    assert.equal(result.goal.maxAutoSpawns, maxAutoSpawns);
    assert.equal((await request('GET', path + '/graph')).goal.maxAutoSpawns, maxAutoSpawns);
  }
  const reopened = new TrifoldStore(store.dataDir);
  try {
    assert.equal(reopened.getGoal(goal.id)?.maxAutoSpawns, 200);
    assert.equal(reopened.getGoal(created.goal.id)?.maxAutoSpawns, 0);
  } finally {
    reopened.close();
  }
});

test('settings persist maxAutoSpawns as a creation default, not a live Goal override', async t => {
  const { store, goal, request, runner } = apiFixture(t);
  t.mock.method(runner, 'detectHarnesses', async () => []);
  assert.equal((await request('GET', 'settings')).settings.maxAutoSpawns, 20);
  const updated = await request('PATCH', 'settings', { maxAutoSpawns: 0 });
  assert.equal(updated.settings.maxAutoSpawns, 0);
  const inherited = await request('POST', 'goals', { title: 'Manual' }, 201);
  assert.equal(inherited.goal.maxAutoSpawns, 0);
  await request('PATCH', 'settings', { maxAutoSpawns: 200 });
  const explicit = await request('POST', 'goals', { title: 'Override', maxAutoSpawns: 0 }, 201);
  assert.equal(explicit.goal.maxAutoSpawns, 0);
  await request('PATCH', 'settings', { defaultHarness: 'agy' });
  assert.equal((await request('GET', 'settings')).settings.maxAutoSpawns, 200);

  const reopened = new TrifoldStore(store.dataDir);
  try {
    assert.equal(reopened.createGoal({ title: 'New' }).maxAutoSpawns, 200);
    assert.equal(reopened.getGoal(inherited.goal.id)?.maxAutoSpawns, 0);
    assert.deepEqual(reopened.getGoal(goal.id), goal);
  } finally {
    reopened.close();
  }
});

test('invalid maxAutoSpawns rejects the entire settings patch', async t => {
  const { store, request, runner } = apiFixture(t);
  t.mock.method(runner, 'detectHarnesses', async () => []);
  const before = store.updateSettings({ maxAutoSpawns: 7 });
  for (const maxAutoSpawns of [-1, 201, 1.5, '4', true, null, [], {}]) {
    await request('PATCH', 'settings', { defaultHarness: 'agy', maxAutoSpawns }, 400);
  }
  assert.throws(() => store.updateSettings({ defaultHarness: 'agy', maxAutoSpawns: 201 }), /maxAutoSpawns/);
  assert.deepEqual(store.getSettings(), before);
});

test('settings CLI reads and updates the global spawn limit', async t => {
  const { handle, runner, store } = apiFixture(t);
  t.mock.method(runner, 'detectHarnesses', async () => []);
  const apiUrl = await serveApi(t, handle);
  const settings = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['bin/trifold.mjs', 'settings', '--json', ...args], {
      env: { TRIFOLD_API_URL: apiUrl },
    });
    return JSON.parse(stdout).settings;
  };
  assert.equal((await settings()).maxAutoSpawns, 20);
  assert.equal((await settings('--max-auto-spawns', '0')).maxAutoSpawns, 0);
  assert.equal((await settings()).maxAutoSpawns, 0);
  for (const invalid of ['', '1.5', '201']) {
    await assert.rejects(settings('--max-auto-spawns', invalid), /trifold: /);
  }
  assert.equal(store.getSettings().maxAutoSpawns, 0);
});

test('maxConcurrency migrates to 3, follows the settings default and rejects invalid values without partial writes', async t => {
  const { goal, store, request, runner, handle } = apiFixture(t);
  t.mock.method(runner, 'detectHarnesses', async () => []);
  assert.deepEqual([goal.maxConcurrency, store.getSettings().maxConcurrency], [3, 3]);
  const path = 'goals/' + goal.id;
  for (const maxConcurrency of [0, 17, 1.5, '4', true, null, [], {}]) {
    await request('POST', 'goals', { title: 'Invalid', maxConcurrency }, 400);
    await request('PATCH', path, { title: 'Invalid', maxConcurrency }, 400);
    await request('PATCH', 'settings', { defaultHarness: 'agy', maxConcurrency }, 400);
    await request('POST', path + '/run-ready', { maxConcurrency }, 400);
  }
  assert.deepEqual([store.listGoals(), store.getSettings().defaultHarness], [[goal], 'codex']);
  assert.throws(() => store.updateSettings({ maxConcurrency: 17 }), /maxConcurrency/);
  assert.throws(() => store.updateGoal(goal.id, { maxConcurrency: 17 }), /CHECK/);

  assert.equal((await request('PATCH', path, { maxConcurrency: 16 })).goal.maxConcurrency, 16);
  assert.equal((await request('PATCH', 'settings', { maxConcurrency: 5 })).settings.maxConcurrency, 5);
  const inherited = (await request('POST', 'goals', { title: 'Inherits' }, 201)).goal;
  const explicit = (await request('POST', 'goals', { title: 'Explicit', maxConcurrency: 1 }, 201)).goal;
  assert.deepEqual([inherited.maxConcurrency, explicit.maxConcurrency, store.getGoal(goal.id)?.maxConcurrency], [5, 1, 16]);

  const apiUrl = await serveApi(t, handle);
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(
    process.execPath, ['bin/trifold.mjs', 'settings', '--json', ...args], { env: { TRIFOLD_API_URL: apiUrl } })).stdout).settings;
  assert.equal((await cli('--max-concurrency', '7')).maxConcurrency, 7);
  for (const invalid of ['', '0', '1.5', '17']) await assert.rejects(cli('--max-concurrency', invalid), /from 1 to 16/);
  assert.equal(store.getSettings().maxConcurrency, 7);
  store.close();

  // A database from before the setting: its Goals keep the three slots they always had.
  const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
  try {
    db.exec('ALTER TABLE goals DROP COLUMN maxConcurrency');
  } finally {
    db.close();
  }
  const migrated = new TrifoldStore(store.dataDir);
  try {
    assert.deepEqual(migrated.listGoals().map(g => g.maxConcurrency), [3, 3, 3]);
    assert.equal(migrated.createGoal({ title: 'New' }).maxConcurrency, 7);
  } finally {
    migrated.close();
  }
});

test('point creation rejects malformed insertBefore lists before creating a default task', async t => {
  const { store, goalId, task, request } = apiFixture(t);
  store.deleteTask(task.id);
  for (const insertBefore of [null, 'id', {}, [''], ['  '], [42]]) {
    await request('POST', `goals/${goalId}/points`, { title: 'Invalid', insertBefore }, 400);
  }
  assert.deepEqual(store.listTasks(goalId), []);
  assert.deepEqual(store.listPoints(goalId), []);
});

test('Goal flags default off and PATCH accepts only booleans without partial writes', async t => {
  const { goal, store, request } = apiFixture(t);
  const path = 'goals/' + goal.id;
  for (const flag of ['autoAdvance', 'pinned', 'archived'] as const) {
    assert.equal(goal[flag], false);
    const before = store.getGoal(goal.id);
    for (const value of ['true', 1, null, [], {}]) {
      await request('PATCH', path, { [flag]: value, title: 'invalid' }, 400);
      assert.deepEqual(store.getGoal(goal.id), before);
    }
    for (const value of [true, false]) {
      const result = await request('PATCH', path, { [flag]: value });
      assert.equal(result.goal[flag], value);
      assert.equal(store.getGoal(goal.id)?.[flag], value);
    }
  }
});

test('listGoals puts pinned Goals first in fixed pin order and archived Goals last, then sorts by recency', t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { store, goalId } = fixture(t);
  const pinnedA = store.createGoal({ title: 'Backlog A' });
  const pinnedB = store.createGoal({ title: 'Backlog B' });
  const older = store.createGoal({ title: 'Older' });
  const archived = store.createGoal({ title: 'Previous release' });

  // Pinning within the same millisecond still preserves pin order, not creation order.
  store.updateGoal(pinnedB.id, { pinned: true });
  store.updateGoal(pinnedA.id, { pinned: true });
  t.mock.timers.tick(1000);
  // Editing or toggling autoAdvance on a later-pinned Goal must not move it ahead of earlier-pinned Goals.
  store.updateGoal(pinnedA.id, { autoAdvance: true, title: 'Backlog A edited' });
  // Re-sending pinned: true on an already-pinned Goal must keep its existing position.
  store.updateGoal(pinnedB.id, { pinned: true });
  t.mock.timers.tick(1000);
  store.updateGoal(goalId, { title: 'Recently edited' });
  t.mock.timers.tick(1000);
  store.updateGoal(archived.id, { archived: true });
  assert.deepEqual(store.listGoals().map(g => g.id), [pinnedB.id, pinnedA.id, goalId, older.id, archived.id]);
  assert.deepEqual(store.listGoals().slice(0, 2).map(g => g.pinned), [true, true]);

  // Unpinning and re-pinning appends the Goal to the end of the pinned list.
  store.updateGoal(pinnedB.id, { pinned: false });
  store.updateGoal(pinnedB.id, { pinned: true });
  assert.deepEqual(store.listGoals().map(g => g.id), [pinnedA.id, pinnedB.id, goalId, older.id, archived.id]);
});

test('startup migration assigns distinct pin ranks to legacy tied pinned=1 Goals', t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { store, goalId } = fixture(t);
  const second = store.createGoal({ title: 'Second' });
  const third = store.createGoal({ title: 'Third' });
  t.mock.timers.tick(1000);
  store.updateGoal(second.id, { title: 'Second newer' });
  t.mock.timers.tick(1000);
  store.updateGoal(third.id, { title: 'Third newest' });
  // Simulate a legacy database where every pinned Goal stored pinned = 1.
  const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
  db.exec(`UPDATE goals SET pinned = 1 WHERE id IN ('${goalId}', '${second.id}', '${third.id}')`);
  db.close();
  store.close();

  const migrated = new TrifoldStore(store.dataDir);
  try {
    // Existing display order (updatedAt DESC) is preserved on upgrade.
    assert.deepEqual(migrated.listGoals().map(g => g.id), [third.id, second.id, goalId]);
    // Subsequent edits to an older pinned Goal no longer jump it to the top.
    t.mock.timers.tick(1000);
    migrated.updateGoal(goalId, { autoAdvance: true });
    assert.deepEqual(migrated.listGoals().map(g => g.id), [third.id, second.id, goalId]);
    // Newly pinned Goals append after migrated pinned Goals.
    const fourth = migrated.createGoal({ title: 'Fourth' });
    migrated.updateGoal(fourth.id, { pinned: true });
    assert.deepEqual(migrated.listGoals().map(g => g.id), [third.id, second.id, goalId, fourth.id]);
  } finally {
    migrated.close();
  }
});

test('Goal PATCH enforces archive conflicts and pinning restores without enabling autoAdvance', async t => {
  const { store, goal, request } = apiFixture(t);
  const path = 'goals/' + goal.id;
  await request('PATCH', path, { pinned: true, archived: true }, 400);
  await request('PATCH', path, { autoAdvance: true, archived: true }, 400);
  assert.deepEqual(store.getGoal(goal.id), goal);

  const { goal: active } = await request('PATCH', path, { pinned: true, autoAdvance: true });
  assert.deepEqual([active.pinned, active.autoAdvance], [true, true]);
  const { goal: archived } = await request('PATCH', path, { archived: true });
  assert.deepEqual([archived.archived, archived.pinned, archived.autoAdvance], [true, false, false]);
  await request('PATCH', path, { autoAdvance: true }, 400);
  await request('PATCH', path, { archived: false, autoAdvance: true }, 400);
  assert.deepEqual(store.getGoal(goal.id), archived);

  const { goal: restored } = await request('PATCH', path, { pinned: true });
  assert.deepEqual([restored.archived, restored.pinned, restored.autoAdvance], [false, true, false]);
  assert.deepEqual(store.getGoal(goal.id), restored);
});

function moveFixture(t: TestContext) {
  const api = apiFixture(t);
  const { store, point, run, goalId } = api;
  const a = point('Input'), b = point('Work', a), c = point('Output', b);
  const pending = point('Pending', c), end = point('End', pending);
  for (const p of [a, c, end]) store.updatePoint(p.id, { status: 'done', conclusion });
  store.updateRun(run(b).id, { status: 'failed' });
  const last = store.updateRun(run(b).id, { status: 'done', usage: { inputTokens: 12 } })!;
  store.updatePoint(b.id, { lockedByHuman: true });
  const moving = store.updatePointRuntime(b.id, {
    status: 'done', conclusion, lastRunId: last.id, nativeSessionId: 'session', sessionVersion: b.version,
  })!;
  for (const [caller, target] of [[b, a], [c, b], [end, c]]) {
    store.recordCrossRead({ callerPointId: caller.id, targetPointId: target.id, level: 'card' });
  }
  const sourceGraph = () => store.getGoalGraphSnapshot(goalId, [])!;
  return { ...api, moving, pending, end, output: c, sourceGraph, path: `points/${b.id}/move` };
}

test('same-goal move changes only the Task, refresh code and update time, preserving links, reads and history', async t => {
  const { store, goalId, moving, request, path, sourceGraph } = moveFixture(t);
  const task = store.createTask({ goalId, title: 'Review', description: 'REVIEW_RULES' });
  const before = sourceGraph();
  const result = await request('POST', path, { targetTaskId: task.id });
  const expected = {
    ...moving, taskId: task.id, staleCodes: ['task_description_changed'], updatedAt: result.point.updatedAt,
  };
  assert.deepEqual(result, {
    point: expected, sourceGoalId: goalId, targetGoalId: goalId, removedEdgeCount: 0, staledPointIds: [],
  });
  assert.deepEqual(sourceGraph(), {
    ...before, points: before.points.map(p => p.id === moving.id ? expected : p),
  });
  const resumed = await request('GET', `points/${moving.id}/context?mode=resume`);
  assert.ok(resumed.compiledPrompt.includes('REVIEW_RULES'));
});

test('cross-goal move keeps Point identity and Run history, removes incident links and stales descendants', async t => {
  const { store, goalId, request, path, moving, output, pending, end, sourceGraph } = moveFixture(t);
  const before = sourceGraph();
  const targetGoalId = store.createGoal({ title: 'Release' }).id;
  const first = store.createTask({ goalId: targetGoalId, title: 'First' });
  store.createTask({ goalId: targetGoalId, title: 'Second' });
  const result = await request('POST', path, { targetGoalId });
  const expected = {
    ...moving, goalId: targetGoalId, taskId: first.id,
    nativeSessionId: null, nativeSessionPath: null, sessionVersion: null,
    updatedAt: result.point.updatedAt,
  };
  assert.deepEqual(result, {
    point: expected, sourceGoalId: goalId, targetGoalId, removedEdgeCount: 2, staledPointIds: [output.id, end.id],
  });
  const source = sourceGraph();
  const target = store.getGoalGraphSnapshot(targetGoalId, [])!;
  assert.ok(!source.points.some(p => p.id === moving.id));
  assert.deepEqual(target.points, [expected]);
  assert.deepEqual(store.listRunsForGoal(goalId), []);
  const history = before.runsByPoint[moving.id];
  assert.deepEqual(target.runsByPoint[moving.id], history.map(r => ({ ...r, goalId: targetGoalId })));
  assert.throws(() => store.createRun({ ...history[0], compiledPrompt: 'p', goalId }), /foreign key/i);
  assert.deepEqual(source.edges, before.edges.filter(e => e.toPointId !== moving.id && e.fromPointId !== moving.id));
  assert.deepEqual(source.crossReads, before.crossReads.filter(r => r.callerPointId === end.id));
  assert.deepEqual(target.edges, []);
  assert.deepEqual(target.crossReads, []);
  assert.equal(store.getPoint(pending.id)?.status, 'pending');
  for (const p of [output, end]) {
    assert.equal(store.getPoint(p.id)?.status, 'stale');
    assert.equal(store.getPoint(p.id)?.staleReason, `上游节点「${moving.title}」已移出当前目标`);
  }
  const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
  try {
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});

test('cross-goal move forces fresh target context in auto mode while keeping read-session access', async t => {
  const { store, request, moving, path } = moveFixture(t);
  const targetGoal = store.createGoal({ title: 'Target Project', description: 'NEW_GOAL_RULES', cwd: '/workspace/beta' });
  const targetTask = store.createTask({ goalId: targetGoal.id, title: 'Beta Delivery', description: 'NEW_TASK_RULES' });
  const moveRes = await request('POST', path, { targetGoalId: targetGoal.id, targetTaskId: targetTask.id });
  assert.equal(moveRes.point.nativeSessionId, null);
  assert.equal(moveRes.point.sessionVersion, null);
  assert.equal(moveRes.point.lastRunId, moving.lastRunId);

  const downstream = store.createPoint({
    goalId: targetGoal.id, taskId: targetTask.id, title: 'Follow-up', prompt: 'Execute in beta',
    harness: moving.harness, dependsOn: [moving.id],
  }).point;
  const autoPlan = await request('GET', `points/${downstream.id}/context?mode=auto`);
  assert.equal(autoPlan.sessionStrategy, 'fresh');
  assert.equal(autoPlan.inheritFromPointId, null);
  assert.equal(autoPlan.inheritNativeSessionId, null);
  assert.equal(autoPlan.upstreams[0].delivery, 'card_and_read');
  assert.ok(autoPlan.compiledPrompt.includes('NEW_GOAL_RULES'));
  assert.ok(autoPlan.compiledPrompt.includes('NEW_TASK_RULES'));
  assert.ok(autoPlan.compiledPrompt.includes('Workspace cwd: /workspace/beta'));
  assert.ok(autoPlan.compiledPrompt.includes(`upstream | ${moving.id} | ${moving.title}`));
});

test('PATCH task description and goal cwd invalidate completed work and refresh resumed context', async t => {
  const { store, goalId, task, point, run, request } = apiFixture(t);
  const otherTask = store.createTask({ goalId, title: 'Downstream Task' });
  const a = point('InTask');
  const b = store.createPoint({ goalId, taskId: otherTask.id, title: 'CrossTaskChild', prompt: 'Use A', dependsOn: [a.id] }).point;
  store.updatePointRuntime(a.id, { status: 'done', conclusion, nativeSessionId: 'self-a', sessionVersion: a.version });
  store.updateRun(run(a).id, { status: 'done', nativeSessionId: 'self-a' });
  store.updatePointRuntime(b.id, { status: 'done', conclusion });

  const taskPatch = await request('PATCH', 'tasks/' + task.id, { description: 'TASK_LIMIT_FIVE' });
  assert.deepEqual(taskPatch.staledPointIds, [a.id, b.id]);
  assert.equal(store.getPoint(a.id)?.staleReason, '任务描述已变更');
  assert.deepEqual(store.getPoint(a.id)?.staleCodes, ['task_description_changed']);
  assert.deepEqual(store.getPoint(b.id)?.staleCodes, []);
  const resumedTask = await request('GET', `points/${a.id}/context?mode=resume`);
  assert.ok(resumedTask.compiledPrompt.includes('TASK_LIMIT_FIVE'));
  assert.ok(!resumedTask.compiledPrompt.includes('Workspace cwd:'));

  // Moving a cross-Task descendant with a native session into the edited Task refreshes the Task block on resume.
  store.updatePointRuntime(b.id, { nativeSessionId: 'self-b', sessionVersion: b.version });
  await request('POST', `points/${b.id}/move`, { targetTaskId: task.id });
  assert.deepEqual(store.getPoint(b.id)?.staleCodes, ['task_description_changed']);
  const resumedMovedB = await request('GET', `points/${b.id}/context?mode=resume`);
  assert.ok(resumedMovedB.compiledPrompt.includes('TASK_LIMIT_FIVE'));

  const goalCwdPatch = await request('PATCH', 'goals/' + goalId, { cwd: '/workspace/new-root' });
  assert.deepEqual(goalCwdPatch.staledPointIds, []);
  assert.deepEqual(store.getPoint(a.id)?.staleCodes, ['task_description_changed', 'goal_cwd_changed']);
  const resumedCwd = await request('GET', `points/${a.id}/context?mode=resume`);
  assert.ok(resumedCwd.compiledPrompt.includes('TASK_LIMIT_FIVE'));
  assert.ok(resumedCwd.compiledPrompt.includes('Workspace cwd: /workspace/new-root'));
});

test('staleCodes migration backfills legacy Chinese context-change markers once on reopen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'stale-codes-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const initial = new TrifoldStore(dir);
  const goalId = initial.createGoal({ title: 'Legacy', cwd: dir }).id;
  const taskId = initial.createTask({ goalId, title: 'Main' }).id;
  const p1 = initial.createPoint({ goalId, taskId, title: 'One', prompt: '1' }).point.id;
  const p2 = initial.createPoint({ goalId, taskId, title: 'Two', prompt: '2' }).point.id;
  const p3 = initial.createPoint({ goalId, taskId, title: 'Three', prompt: '3' }).point.id;
  const p4 = initial.createPoint({ goalId, taskId, title: 'Four', prompt: '4' }).point.id;
  initial.close();

  const legacy = new DatabaseSync(join(dir, 'trifold.sqlite'));
  legacy.exec('ALTER TABLE points DROP COLUMN staleCodes');
  const setReason = legacy.prepare('UPDATE points SET staleReason = ? WHERE id = ?');
  setReason.run('目标描述已变更', p1);
  setReason.run('运行期间目标描述已变更；任务描述已变更 (v1 → v2)', p2);
  setReason.run('目标远端 SSH 配置已变更；目标工作目录已变更', p3);
  setReason.run('上游目标描述已变更', p4);
  legacy.close();

  const upgraded = new TrifoldStore(dir);
  assert.deepEqual(upgraded.getPoint(p1)?.staleCodes, ['goal_description_changed']);
  assert.deepEqual(upgraded.getPoint(p2)?.staleCodes, ['goal_description_changed', 'task_description_changed']);
  assert.deepEqual(upgraded.getPoint(p3)?.staleCodes, ['goal_remote_changed', 'goal_cwd_changed']);
  assert.deepEqual(upgraded.getPoint(p4)?.staleCodes, []);
  upgraded.close();
});

test('cross-goal move rolls back both graphs if updating Run history fails', t => {
  const { store, moving, sourceGraph } = moveFixture(t);
  const before = sourceGraph();
  const targetGoalId = store.createGoal({ title: 'Empty' }).id;
  const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
  try {
    db.exec(`CREATE TRIGGER reject_move BEFORE UPDATE OF goalId ON runs
      BEGIN SELECT RAISE(ABORT, 'Run update rejected'); END`);
    assert.throws(() => store.movePoint(moving.id, { targetGoalId }), /Run update rejected/);
    assert.deepEqual(sourceGraph(), before);
    assert.deepEqual(store.listTasks(targetGoalId), []);
    db.exec('DROP TRIGGER reject_move');
    const moved = store.movePoint(moving.id, { targetGoalId })!;
    assert.equal(store.getTask(moved.point.taskId)?.title, '主线任务');
  } finally {
    db.close();
  }
});

test('Point move rejects invalid destinations and running or still-active Points without changes', async t => {
  const { store, task, point, run, request } = apiFixture(t);
  const p = point('Work');
  const path = `points/${p.id}/move`;
  const targetGoalId = store.createGoal({ title: 'Other' }).id;
  const otherTask = store.createTask({ goalId: targetGoalId, title: 'Other task' });
  for (const body of [
    {}, { targetGoalId: ' ' }, { targetTaskId: 1 }, { targetTaskId: 'missing' },
    { targetTaskId: otherTask.id }, { targetGoalId, targetTaskId: task.id },
  ]) {
    await request('POST', path, body, 400);
  }
  await request('POST', path, { targetGoalId: 'missing' }, 404);
  await request('POST', 'points/missing/move', { targetGoalId }, 404);
  assert.deepEqual(store.getPoint(p.id), p);
  const sameGoalOtherTask = store.createTask({ goalId: p.goalId, title: 'Same goal task B' });
  const running = store.updatePoint(p.id, { status: 'running' });
  await request('POST', path, { targetGoalId }, 409);
  await request('PATCH', 'points/' + p.id, { taskId: sameGoalOtherTask.id }, 409);
  assert.deepEqual(store.getPoint(p.id), running);
  const committed = store.updatePointRuntime(p.id, { status: 'done', activeRunId: run(p).id });
  await request('POST', path, { targetGoalId }, 409);
  await request('PATCH', 'points/' + p.id, { taskId: sameGoalOtherTask.id }, 409);
  assert.deepEqual(store.getPoint(p.id), committed);
});

test('cross-goal Task move preserves internal DAG and cross-reads, removes boundary links, stales external descendants and detaches sessions', async t => {
  const { store, goalId, task: otherTask, run, request, eventBus } = apiFixture(t);
  const movedTask = store.createTask({ goalId, title: 'Feature lane', description: 'LANE_RULES' });
  const extIn = store.createPoint({ goalId, taskId: otherTask.id, title: 'External input', prompt: 'in' }).point;
  const p1 = store.createPoint({ goalId, taskId: movedTask.id, title: 'Step 1', prompt: 'one', dependsOn: [extIn.id] }).point;
  const extMid = store.createPoint({ goalId, taskId: otherTask.id, title: 'External bridge', prompt: 'mid', dependsOn: [p1.id] }).point;
  const p2 = store.createPoint({ goalId, taskId: movedTask.id, title: 'Step 2', prompt: 'two', dependsOn: [p1.id, extMid.id] }).point;
  const p3 = store.createPoint({ goalId, taskId: movedTask.id, title: 'Step 3', prompt: 'three', dependsOn: [p2.id] }).point;
  const extOut = store.createPoint({ goalId, taskId: otherTask.id, title: 'External consumer', prompt: 'out', dependsOn: [p2.id] }).point;
  const extGate = store.createPoint({ goalId, taskId: otherTask.id, title: 'External gate', prompt: 'decide', dependsOn: [extOut.id] }).point;

  const r1 = run(p1);
  store.updateRun(r1.id, { status: 'done', nativeSessionId: 'sess-p1' });
  store.updatePoint(p1.id, { lockedByHuman: true });
  store.updatePointRuntime(p1.id, {
    status: 'done', conclusion, lastRunId: r1.id, nativeSessionId: 'sess-p1', sessionVersion: p1.version,
  });
  const r2 = run(p2);
  store.updateRun(r2.id, { status: 'done', nativeSessionId: 'sess-p2' });
  store.updatePointRuntime(p2.id, {
    status: 'done', conclusion, lastRunId: r2.id, nativeSessionId: 'sess-p2', sessionVersion: p2.version,
  });
  store.updatePointRuntime(extIn.id, { status: 'done', conclusion });
  store.updatePointRuntime(extMid.id, { status: 'done', conclusion });
  store.updatePointRuntime(extOut.id, { status: 'done', conclusion });
  const ts = new Date().toISOString();
  store.updatePointRuntime(extGate.id, {
    status: 'done',
    conclusion: { summary: 'Ship', artifacts: [], highlights: [], source: 'human_edit', updatedAt: ts },
    pendingQuestion: { question: 'Ship?', options: ['Ship', 'Hold'], askedAt: ts, answeredAt: ts, answer: 'Ship' },
  });

  // Internal cross-read (p2 -> p1) should survive; boundary cross-reads (p1 -> extIn, extOut -> p2) should drop.
  store.recordCrossRead({ callerPointId: p2.id, targetPointId: p1.id, level: 'card' });
  store.recordCrossRead({ callerPointId: p1.id, targetPointId: extIn.id, level: 'card' });
  store.recordCrossRead({ callerPointId: extOut.id, targetPointId: p2.id, level: 'card' });
  store.recordCrossRead({ callerPointId: extGate.id, targetPointId: extOut.id, level: 'card' });

  const targetGoal = store.createGoal({ title: 'Target Project', description: 'TARGET_RULES', cwd: '/workspace/target' });
  const existingTargetTask = store.createTask({ goalId: targetGoal.id, title: 'Existing lane' });

  const published: string[] = [];
  const origPublish = eventBus.publish.bind(eventBus);
  eventBus.publish = ev => {
    if (ev.type === 'graph.changed' && ev.goalId) published.push(ev.goalId);
    return origPublish(ev);
  };

  const result = await request('POST', `tasks/${movedTask.id}/move`, { targetGoalId: targetGoal.id });
  assert.equal(result.sourceGoalId, goalId);
  assert.equal(result.targetGoalId, targetGoal.id);
  assert.equal(result.task.id, movedTask.id);
  assert.equal(result.task.goalId, targetGoal.id);
  assert.equal(result.task.position, existingTargetTask.position + 1);
  assert.deepEqual(result.movedPointIds, [p1.id, p2.id, p3.id]);
  assert.equal(result.preservedEdgeCount, 2);
  assert.equal(result.removedEdgeCount, 4);
  assert.deepEqual(new Set(result.staledPointIds), new Set([extMid.id, extOut.id, extGate.id]));
  assert.deepEqual(published, [goalId, targetGoal.id]);

  // Source Goal keeps only external Points, external edges, and external cross-reads; external descendants are stale/reopened.
  const source = store.getGoalGraphSnapshot(goalId, [])!;
  assert.ok(!source.tasks.some(entry => entry.id === movedTask.id));
  assert.deepEqual(source.points.map(p => p.id), [extIn.id, extMid.id, extOut.id, extGate.id]);
  assert.deepEqual(source.edges.map(e => [e.fromPointId, e.toPointId]), [[extOut.id, extGate.id]]);
  assert.deepEqual(source.crossReads.map(r => [r.callerPointId, r.targetPointId]), [[extGate.id, extOut.id]]);
  assert.equal(store.getPoint(extIn.id)?.status, 'done');
  assert.equal(store.getPoint(extMid.id)?.status, 'stale');
  assert.equal(store.getPoint(extMid.id)?.staleReason, `任务「${movedTask.title}」已移出当前目标`);
  assert.equal(store.getPoint(extOut.id)?.status, 'stale');
  assert.equal(store.getPoint(extGate.id)?.status, 'needs_human');
  assert.equal(store.listRunsForGoal(goalId).length, 0);

  // Target Goal receives the Task, all its Points (statuses preserved, sessions detached), internal edges, internal cross-reads, and Runs.
  const target = store.getGoalGraphSnapshot(targetGoal.id, [])!;
  assert.deepEqual(target.tasks.map(entry => entry.id), [existingTargetTask.id, movedTask.id]);
  assert.deepEqual(target.points.map(p => p.id), [p1.id, p2.id, p3.id]);
  assert.deepEqual(target.edges.map(e => [e.fromPointId, e.toPointId]), [[p1.id, p2.id], [p2.id, p3.id]]);
  assert.deepEqual(target.crossReads.map(r => [r.callerPointId, r.targetPointId]), [[p2.id, p1.id]]);
  for (const id of [p1.id, p2.id]) {
    const movedPoint = store.getPoint(id)!;
    assert.equal(movedPoint.status, 'done');
    assert.equal(movedPoint.goalId, targetGoal.id);
    assert.equal(movedPoint.nativeSessionId, null);
    assert.equal(movedPoint.nativeSessionPath, null);
    assert.equal(movedPoint.sessionVersion, null);
  }
  assert.equal(store.getPoint(p1.id)?.lockedByHuman, true);
  assert.equal(store.getPoint(p1.id)?.lastRunId, r1.id);
  assert.equal(store.getPoint(p3.id)?.status, 'pending');
  assert.deepEqual(target.runsByPoint[p1.id].map(r => [r.id, r.goalId]), [[r1.id, targetGoal.id]]);
  assert.deepEqual(target.runsByPoint[p2.id].map(r => [r.id, r.goalId]), [[r2.id, targetGoal.id]]);

  // Pending downstream Point in target Goal compiles fresh with target Goal context and card_and_read for moved upstream.
  const plan = await request('GET', `points/${p3.id}/context?mode=auto`);
  assert.equal(plan.sessionStrategy, 'fresh');
  assert.equal(plan.inheritFromPointId, null);
  assert.equal(plan.upstreams[0].delivery, 'card_and_read');
  assert.ok(plan.compiledPrompt.includes('TARGET_RULES'));
  assert.ok(plan.compiledPrompt.includes('LANE_RULES'));
  assert.ok(plan.compiledPrompt.includes('Workspace cwd: /workspace/target'));

  const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
  try {
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});

test('Task move handles empty tasks, archived tasks, same-goal no-op, rollback and validation/conflict errors', async t => {
  const { store, goalId, task, point, run, request, runner } = apiFixture(t);
  const targetGoalId = store.createGoal({ title: 'Destination' }).id;

  // Empty archived task moves cleanly and retains archived state.
  const emptyArchived = store.createTask({ goalId, title: 'Archived empty' });
  store.updateTask(emptyArchived.id, { archived: true });
  const movedEmpty = await request('POST', `tasks/${emptyArchived.id}/move`, { targetGoalId });
  assert.equal(movedEmpty.task.goalId, targetGoalId);
  assert.equal(movedEmpty.task.archived, true);
  assert.deepEqual(movedEmpty.movedPointIds, []);
  assert.equal(movedEmpty.preservedEdgeCount, 0);
  assert.equal(movedEmpty.removedEdgeCount, 0);
  assert.deepEqual(movedEmpty.staledPointIds, []);

  // Same-goal move is a no-op that preserves native session bindings.
  const p = point('Stay');
  const r = run(p);
  store.updatePointRuntime(p.id, { status: 'done', conclusion, lastRunId: r.id, nativeSessionId: 'keep-me', sessionVersion: p.version });
  const noop = await request('POST', `tasks/${task.id}/move`, { targetGoalId: goalId });
  assert.deepEqual(noop.movedPointIds, []);
  assert.equal(store.getPoint(p.id)?.nativeSessionId, 'keep-me');

  // Validation and 404 checks.
  for (const body of [{}, { targetGoalId: '' }, { targetGoalId: '   ' }, { targetGoalId: 123 }]) {
    await request('POST', `tasks/${task.id}/move`, body, 400);
  }
  await request('POST', `tasks/${task.id}/move`, { targetGoalId: 'g_missing' }, 404);
  await request('POST', 'tasks/t_missing/move', { targetGoalId }, 404);

  // Active run conflicts refuse the move without mutating anything.
  const running = store.updatePoint(p.id, { status: 'running' })!;
  await request('POST', `tasks/${task.id}/move`, { targetGoalId }, 409);
  assert.equal(store.getTask(task.id)?.goalId, goalId);
  assert.deepEqual(store.getPoint(p.id), running);

  const committedWithActiveRun = store.updatePointRuntime(p.id, { status: 'done', activeRunId: r.id })!;
  await request('POST', `tasks/${task.id}/move`, { targetGoalId }, 409);
  assert.equal(store.getTask(task.id)?.goalId, goalId);
  assert.deepEqual(store.getPoint(p.id), committedWithActiveRun);

  // Clear active run, then verify pending launch (isLaunching) refuses both Task and Point moves.
  const idle = store.updatePointRuntime(p.id, { activeRunId: null })!;
  const launchMock = t.mock.method(runner, 'isLaunching', (pointId: string) => pointId === p.id);
  try {
    await request('POST', `tasks/${task.id}/move`, { targetGoalId }, 409);
    assert.equal(store.getTask(task.id)?.goalId, goalId);
    assert.deepEqual(store.getPoint(p.id), idle);
    await request('POST', `points/${p.id}/move`, { targetGoalId }, 409);
    assert.deepEqual(store.getPoint(p.id), idle);
  } finally {
    launchMock.mock.restore();
  }

  // Verify atomic rollback if updating runs fails.
  const sourceBefore = store.getGoalGraphSnapshot(goalId, [])!;
  const targetBefore = store.getGoalGraphSnapshot(targetGoalId, [])!;
  const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'));
  try {
    db.exec(`CREATE TRIGGER reject_task_move BEFORE UPDATE OF goalId ON runs
      BEGIN SELECT RAISE(ABORT, 'Task run update rejected'); END`);
    assert.throws(() => store.moveTask(task.id, { targetGoalId }), /Task run update rejected/);
    assert.deepEqual(store.getGoalGraphSnapshot(goalId, [])!, sourceBefore);
    assert.deepEqual(store.getGoalGraphSnapshot(targetGoalId, [])!, targetBefore);
    db.exec('DROP TRIGGER reject_task_move');
  } finally {
    db.close();
  }
});

test('Task PATCH notifies destination Goal and Task DELETE refuses with 409 when racing a cross-goal move', async t => {
  const { store, goalId, task, request, runner, eventBus, handle } = apiFixture(t);
  const targetGoalId = store.createGoal({ title: 'Moved Destination' }).id;
  const published: string[] = [];
  const origPublish = eventBus.publish.bind(eventBus);
  eventBus.publish = ev => {
    if (ev.type === 'graph.changed' && ev.goalId) published.push(ev.goalId);
    return origPublish(ev);
  };

  // PATCH reads `existing` before awaiting the body; moving the Task before the body ends must publish to the new Goal.
  const patchReq = new IncomingMessage(new Socket());
  patchReq.method = 'PATCH';
  patchReq.url = `/api/tasks/${task.id}`;
  const patchRes = new ServerResponse(patchReq);
  const patchEnd = t.mock.method(patchRes, 'end', () => patchRes);
  const pendingPatch = handle(patchReq, patchRes);
  store.moveTask(task.id, { targetGoalId });
  patchReq.push(Buffer.from(JSON.stringify({ title: 'Renamed after move' })));
  patchReq.push(null);
  await pendingPatch;
  assert.equal(patchRes.statusCode, 200);
  const patchJson = JSON.parse(String(patchEnd.mock.calls[0].arguments[0]));
  assert.equal(patchJson.task.goalId, targetGoalId);
  assert.equal(patchJson.task.title, 'Renamed after move');
  assert.deepEqual(published, [targetGoalId]);

  // DELETE awaits stopForCascade; if the Task moves to another Goal during that await, refuse with 409 without deleting it.
  published.length = 0;
  const secondTask = store.createTask({ goalId, title: 'Racing delete lane' });
  store.createPoint({ goalId, taskId: secondTask.id, title: 'Step', prompt: 'work' });
  const stopMock = t.mock.method(runner, 'stopPointRun', async () => {
    if (store.getTask(secondTask.id)?.goalId === goalId) {
      store.moveTask(secondTask.id, { targetGoalId });
    }
    return null;
  });
  try {
    await request('DELETE', `tasks/${secondTask.id}`, {}, 409);
    assert.equal(store.getTask(secondTask.id)?.goalId, targetGoalId);
    assert.deepEqual(published, []);
  } finally {
    stopMock.mock.restore();
  }
});

test('session HTTP budget stops between events; exact index expands hidden events and preserves index zero', async t => {
  const { point, run, eventBus, request } = apiFixture(t);
  const p = point('A'), r = run(p);
  const output = eventBus.appendSessionEvent(r.eventsPath, {
    ...event('tool_result', 'ab😀' + 'x'.repeat(9000)), raw: { exit: 0 },
  });
  const message = eventBus.appendSessionEvent(r.eventsPath, event('message', 'done'));
  eventBus.appendSessionEvent(r.eventsPath, event('message', 'more'));
  const path = 'points/' + p.id + '/session?';
  const page = await request('GET', path + 'level=index&maxChars=6');
  assert.deepEqual(page.events, [message]);
  assert.equal(page.totalEvents, 2);
  assert.equal(page.truncated, true);
  const capped = await request('GET', path + 'level=slice&maxChars=3');
  assert.equal(capped.events.length, 1);
  assert.equal(capped.events[0].text, 'ab');
  assert.equal(capped.events[0].originalLength, output.text.length);
  assert.equal(capped.events[0].truncated, true);
  assert.equal(capped.events[0].raw, undefined);
  const exact = await request('GET', path + 'eventIndex=0&from=2&query=missing&includeRaw=true');
  assert.equal(exact.level, 'slice');
  assert.deepEqual(exact.events, [output]);
  assert.deepEqual((await request('GET', path + 'eventIndex=99')).events, []);
  for (const invalid of ['maxChars=0', 'previewChars=0', 'previewChars=1.5', 'eventIndex=-1', 'eventIndex=0.5']) {
    await request('GET', path + invalid, {}, 400);
  }
});

test('session HTTP previews fill a 200-row page and exact lookup expands the full event', async t => {
  const { point, run, eventBus, request } = apiFixture(t);
  const p = point('Trace'), r = run(p);
  const first = eventBus.appendSessionEvent(r.eventsPath, {
    ...event('message', 'x'.repeat(40000) + 'needle'), raw: { result: 'ok' },
  });
  for (let i = 1; i <= 200; i++) {
    eventBus.appendSessionEvent(r.eventsPath, event('message', 'y'.repeat(300)));
  }
  const path = `points/${p.id}/session?runId=${r.id}&limit=200&previewChars=240`;
  for (const query of ['level=index', 'level=slice&maxChars=32000']) {
    const page = await request('GET', path + '&' + query);
    assert.equal(page.totalEvents, 201);
    assert.equal(page.events.length, 200);
    assert.ok(!page.truncated);
    assert.equal(page.events[0].text, first.text.slice(0, 240));
    assert.equal(page.events[0].originalLength, first.text.length);
    assert.equal(page.events[0].truncated, true);
    assert.equal(page.events[0].raw, undefined);
    assert.equal(page.events[199].text.length, 240);
  }
  const last = await request('GET', path + '&level=slice&from=200');
  assert.equal(last.events.length, 1);
  assert.equal(last.events[0].index, 200);
  const match = await request('GET', path + '&query=needle');
  assert.equal(match.totalEvents, 1);
  const exact = await request('GET', path + '&eventIndex=0&includeRaw=true');
  assert.deepEqual(exact.events, [first]);
  const capped = await request('GET', path + '&eventIndex=0&maxChars=500');
  assert.equal(capped.events[0].text.length, 500);
});

for (const via of ['PATCH', 'apply-patch']) {
  test(`${via} detaches native context on a harness switch but preserves read-session history`, async t => {
    const { store, goalId, point, run, request, eventBus } = apiFixture(t);
    const source = point('Source'), child = point('Child', source);
    const binding = { nativeSessionId: 'codex-thread', nativeSessionPath: join(store.dataDir, 'session.jsonl') };
    const last = store.updateRun(run(source).id, { ...binding, status: 'done' })!;
    eventBus.appendSessionEvent(last.eventsPath, { kind: 'message', title: 'Result', text: 'Original', timestamp: last.startedAt });
    store.updatePointRuntime(source.id, {
      ...binding, sessionVersion: 1, lastRunId: last.id, status: 'done', conclusion,
    });
    const path = 'points/' + source.id;
    const change = (harness: string, status = 200) => via === 'PATCH'
      ? request('PATCH', path, { harness }, status)
      : request('POST', `goals/${goalId}/apply-patch`, {
        ops: [{ op: 'update_point', pointId: source.id, harness }],
      }, status);
    await change('codex');
    assert.equal((await request('GET', path + '/context?mode=resume')).sessionStrategy, 'resume_self');
    await change('claude');
    const changed = store.getPoint(source.id)!;
    assert.deepEqual([changed.nativeSessionId, changed.nativeSessionPath, changed.sessionVersion], [null, null, null]);
    assert.equal((await request('GET', path + '/context?mode=resume')).sessionStrategy, 'fresh');
    const plan = await request('GET', `points/${child.id}/context?harness=claude`);
    assert.equal(plan.sessionStrategy, 'fresh');
    assert.equal(plan.upstreams[0].delivery, 'card_and_read');
    assert.deepEqual(store.getRun(last.id), last);
    assert.equal((await request('GET', path + '/session?level=index')).events[0].text, 'Original');

    // An early commit is not an exit: the old worker can still report its session.
    store.updatePointRuntime(source.id, { status: 'done', activeRunId: run(changed).id });
    await change('agy', 409);
    await request('POST', path + '/run', {}, 409);
    assert.equal(store.getPoint(source.id)?.harness, 'claude');
  });
}

test('a patch preview changes nothing, predicts the result and binds the apply to what was seen', async t => {
  const { store, goalId, task, point, request, eventBus } = apiFixture(t);
  const a = point('A'), b = point('B', a), gate = point('Gate', b), other = point('Other');
  const finish = (p: Point) => store.updatePoint(p.id, { status: 'done', conclusion });
  for (const p of [a, b, gate]) finish(p);
  store.updatePoint(gate.id, { pendingQuestion: { question: 'Ship?', options: [], askedAt: a.createdAt, answeredAt: a.createdAt, answer: 'Yes' } });
  const path = `goals/${goalId}/`, graph = () => store.getGoalGraphSnapshot(goalId, []);
  const ops = [
    { op: 'create_task', tempId: 't', title: 'New' }, { op: 'create_point', taskId: 't', title: 'N', prompt: 'N', dependsOn: [a.id] },
    { op: 'update_point', pointId: a.id, prompt: 'Changed' },
  ];
  const before = graph(), publish = t.mock.method(eventBus, 'publish');
  const preview = await request('POST', path + 'preview-patch', { ops });
  assert.deepEqual(preview.staledPointIds.toSorted(), [a.id, b.id, gate.id].toSorted());
  assert.deepEqual(graph(), before);
  assert.equal(publish.mock.callCount(), 0);

  // Anything that changes what the person approved refuses the whole patch.
  const refused = async (change: () => unknown, undo: () => unknown) => {
    change();
    const changed = graph();
    assert.match((await request('POST', path + 'apply-patch', { ops, previewId: preview.previewId }, 409)).error, /changed after this preview/);
    assert.deepEqual(graph(), changed);
    undo();
  };
  await refused(() => store.updatePoint(a.id, { title: 'Renamed' }), () => store.updatePoint(a.id, { title: 'A' }));
  await refused(() => store.updatePoint(a.id, { harness: 'claude' }), () => store.updatePoint(a.id, { harness: a.harness }));
  await refused(() => store.updatePoint(a.id, { lockedByHuman: true }), () => store.updatePoint(a.id, { lockedByHuman: false }));
  await refused(() => store.updatePoint(b.id, { status: 'stale' }), () => finish(b));
  await refused(() => store.updateSettings({ defaultHarness: 'claude' }), () => store.updateSettings({ defaultHarness: 'codex' }));
  const elsewhere = store.createGoal({ title: 'Other', cwd: store.dataDir }), create = [{ op: 'create_task', title: 'Release' }];
  const here = await request('POST', path + 'preview-patch', { ops: create });
  await request('POST', `goals/${elsewhere.id}/apply-patch`, { ops: create, previewId: here.previewId }, 409);
  // A run that started after the preview would be outdated without being in the stale list.
  for (const started of [[{ op: 'update_point', pointId: other.id, prompt: 'X' }], [{ op: 'add_edge', fromPointId: a.id, toPointId: other.id }]]) {
    const { previewId } = await request('POST', path + 'preview-patch', { ops: started });
    store.updatePoint(other.id, { status: 'running' });
    await request('POST', path + 'apply-patch', { ops: started, previewId }, 409);
    store.updatePoint(other.id, { status: 'pending' });
  }
  store.updatePointRuntime(other.id, { activeRunId: 'r_1' });
  const rewrite = [{ op: 'update_point', pointId: other.id, prompt: 'X' }], during = await request('POST', path + 'preview-patch', { ops: rewrite });
  store.updatePointRuntime(other.id, { activeRunId: 'r_2' });
  await request('POST', path + 'apply-patch', { ops: rewrite, previewId: during.previewId }, 409);
  store.updatePointRuntime(other.id, { activeRunId: null });
  const missing = [{ op: 'update_point', pointId: other.id, title: 'X' }];
  const { previewId } = await request('POST', path + 'preview-patch', { ops: missing });
  await request('POST', path + 'apply-patch', { ops, previewId }, 409);
  store.deletePoint(other.id);
  assert.match((await request('POST', path + 'apply-patch', { ops: missing, previewId }, 409)).error, /changed after this preview.*Operation 1/);
  await request('POST', path + 'preview-patch', { ops: missing }, 400);

  // Work elsewhere in the Goal does not get in the way.
  point('Unrelated');
  const applied = await request('POST', path + 'apply-patch', { ops, previewId: preview.previewId });
  assert.deepEqual(applied.staledPointIds.toSorted(), preview.staledPointIds.toSorted());
  assert.deepEqual([a, b, gate].map(p => store.getPoint(p.id)?.status), ['stale', 'stale', 'needs_human']);
  assert.equal(publish.mock.callCount(), 1);

  for (const [bad, status, message] of [
    [[{ op: 'add_edge', fromPointId: a.id, toPointId: a.id }], 409, /^Operation 1 \(add_edge\): .*cycle/],
    [[ops[0], { op: 'add_edge', fromPointId: a.id, toPointId: b.id }], 409, /^Operation 2 \(add_edge\): Duplicate/],
    [[ops[0], { op: 'create_point', taskId: task.id, title: 'N' }], 400, /operation 2: create_point needs prompt/],
    [[{ op: 'update_point', pointId: a.id, why: 'x' }], 400, /operation 1: update_point has no field why/],
    [[{ op: 'delete_goal' }], 400, /operation 1: op must be one of/], ['x', 400, /ops must be an array/],
  ] as [unknown, number, RegExp][]) {
    for (const route of ['preview-patch', 'apply-patch']) assert.match((await request('POST', path + route, { ops: bad }, status)).error, message);
  }
});

test('a plan comes back with its effect, or with the reason it cannot be applied', async t => {
  const { store, goalId, point, request, runner } = apiFixture(t);
  const a = point('A'), b = point('B', a);
  for (const p of [a, b]) store.updatePoint(p.id, { status: 'done', conclusion });
  let ops: Parameters<typeof applyGraphPatch>[2] = [{ op: 'update_point', pointId: a.id, prompt: 'Changed' }];
  t.mock.method(runner, 'planGraph', async () => ({ summary: 'Plan', ops, plannerHarness: 'codex' as const }));
  const path = `goals/${goalId}/`, plan = () => request('POST', path + 'plan', { instruction: 'x' });
  const good = await plan();
  assert.deepEqual([good.applied, good.staledPointIds.toSorted(), good.problem], [false, [a.id, b.id].toSorted(), undefined]);
  assert.equal(store.getPoint(a.id)?.status, 'done');
  await request('POST', path + 'apply-patch', { ops, previewId: good.previewId });
  ops = [{ op: 'add_edge', fromPointId: b.id, toPointId: a.id }];
  const bad = await plan();
  assert.deepEqual([bad.ops, bad.staledPointIds, bad.previewId], [ops, [], undefined]);
  assert.match(bad.problem, /^Operation 1 \(add_edge\): .*cycle/);
});

test('a plan with one item taken out still applies, and taking out a new item takes out what uses it', t => {
  const { store, goalId, task, point } = fixture(t);
  const a = point('A'), b = point('B');
  const ops = withTempIds([
    { op: 'create_task', title: 'Checks' },
    { op: 'create_point', taskId: '~1', title: 'Draft', prompt: 'Write it', dependsOn: [a.id] },
    { op: 'create_point', taskId: task.id, title: 'Review', prompt: 'Read it', dependsOn: ['~2'] },
    { op: 'add_edge', fromPointId: '~2', toPointId: b.id },
    { op: 'update_point', pointId: a.id, prompt: 'Sharper' },
    { op: 'create_point', taskId: task.id, title: 'Notes', prompt: 'Note it' },
    { op: 'add_edge', fromPointId: a.id, toPointId: b.id },
    { op: 'update_point', pointId: b.id, title: 'B2' },
  ]);
  assert.deepEqual(ops.map(op => 'tempId' in op && op.tempId), ['~1', '~2', '~3', false, false, '~6', false, false]);

  // Without the new Point, the step after it and the edge from it go too, or they would fail or start early.
  const withoutDraft = dropItem(ops, {}, 1);
  assert.deepEqual(withoutDraft, { 1: null, 2: 1, 3: 1 });
  assert.deepEqual(dropItem(ops, {}, 0), { 0: null, 1: 0, 2: 1, 3: 1 });
  // Bringing back a step brings back what it needs, and what went only because of that.
  assert.deepEqual(restoreItem(ops, withoutDraft, 2), {});
  assert.deepEqual(restoreItem(ops, { ...withoutDraft, 6: null }, 1), { 6: null });

  // Seven of eight apply at once; an edited brief is what is written, and nothing gets locked.
  const kept = keptOps(ops, dropItem(ops, {}, 5)).map(op => op.op === 'create_point' && op.tempId === '~2' ? { ...op, prompt: 'Edited' } : op);
  assert.equal(kept.length, 7);
  const preview = previewGraphPatch(store, goalId, kept);
  const applied = applyGraphPatch(store, goalId, kept, 'Plan', preview.previewId);
  const draft = store.getPoint(applied.createdPointIds[0]);
  assert.deepEqual([draft?.title, draft?.prompt, draft?.lockedByHuman], ['Draft', 'Edited', false]);
  assert.equal(store.getPoint(a.id)?.lockedByHuman, false);
  assert.equal(applied.createdPointIds.length, 2);
});

test('a follow-up plan passes a valid previous plan to the planner and refuses a broken one', async t => {
  const { goalId, request, runner } = apiFixture(t);
  const planner = t.mock.method(runner, 'planGraph', async () => ({ summary: 'Plan', ops: [], plannerHarness: 'codex' as const }));
  const path = `goals/${goalId}/plan`;
  const previous = { instructions: ['Split it'], summary: 'One task', ops: [{ op: 'create_task', title: 'T' }] };
  await request('POST', path, { instruction: ' Rename it ', previous });
  const { signal, ...sent } = planner.mock.calls[0].arguments[0]!;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(sent, { goalId, instruction: 'Rename it', harness: undefined, previous });
  for (const [bad, message] of [
    [null, /previous needs/], [{ ...previous, instructions: 'Split it' }, /previous needs/], [{ ...previous, summary: 1 }, /previous needs/],
    [{ ...previous, ops: [{ op: 'create_task' }] }, /Invalid previous plan: operation 1: create_task needs title/],
  ] as [unknown, RegExp][]) {
    assert.match((await request('POST', path, { instruction: 'x', previous: bad }, 400)).error, message);
  }
  assert.equal(planner.mock.callCount(), 1);
});

test('a removal preview writes nothing, names lost inputs and run records, and is never applied unseen', async t => {
  const { store, goalId, point, run, request, runner, eventBus } = apiFixture(t);
  const a = point('A'), b = point('B', a), c = point('C', b), idle = point('Idle');
  for (const p of [a, b, c]) store.updatePoint(p.id, { status: 'done', conclusion });
  run(a); run(a);
  const ops: Parameters<typeof applyGraphPatch>[2] = [
    { op: 'delete_point', pointId: a.id }, { op: 'remove_edge', fromPointId: b.id, toPointId: c.id },
  ];
  const path = `goals/${goalId}/`, graph = () => store.getGoalGraphSnapshot(goalId, []);
  const before = graph(), publish = t.mock.method(eventBus, 'publish');
  const preview = await request('POST', path + 'preview-patch', { ops });
  assert.deepEqual([preview.deletedPointIds, preview.inputLostPointIds.toSorted(), preview.deletedRunCount, preview.staledPointIds],
    [[a.id], [b.id, c.id].toSorted(), 2, []]);
  assert.deepEqual(graph(), before);
  assert.equal(store.listRunsForPoint(a.id).length, 2);
  assert.equal(publish.mock.callCount(), 0);

  // Asked to apply, a plan that removes anything only comes back as a preview.
  t.mock.method(runner, 'planGraph', async () => ({ summary: 'Plan', ops, plannerHarness: 'codex' as const }));
  const planned = await request('POST', path + 'plan', { instruction: 'x', apply: true });
  assert.deepEqual([planned.applied, planned.deletedRunCount, planned.inputLostPointIds.length, planned.previewId],
    [false, 2, 2, preview.previewId]);
  assert.deepEqual(graph(), before);

  // A run recorded after the preview would be deleted unseen.
  run(a);
  await request('POST', path + 'apply-patch', { ops, previewId: preview.previewId }, 409);
  const launching = t.mock.method(runner, 'isLaunching', (id: string) => id === idle.id);
  await request('POST', path + 'preview-patch', { ops: [{ op: 'delete_point', pointId: idle.id }] }, 409);
  launching.mock.restore();

  const fresh = await request('POST', path + 'preview-patch', { ops });
  const applied = await request('POST', path + 'apply-patch', { ops, previewId: fresh.previewId });
  assert.deepEqual([applied.deletedPointIds, applied.deletedRunCount, fresh.deletedRunCount], [[a.id], 3, 3]);
  assert.equal(store.getPoint(a.id), null);
  assert.deepEqual([b, c].map(p => store.getPoint(p.id)?.status), ['done', 'done']);
  assert.deepEqual(store.listEdges(goalId), []);
});

test('a plan moves Points within the Goal, into a new Task too, keeping edges and finished work', async t => {
  const { store, goalId, task, point, request } = apiFixture(t);
  const a = point('A'), b = point('B', a), busy = point('Busy');
  for (const p of [a, b]) store.updatePoint(p.id, { status: 'done', conclusion });
  store.updatePoint(busy.id, { status: 'running' });
  const path = `goals/${goalId}/`, graph = () => store.getGoalGraphSnapshot(goalId, []);
  const split = [{ op: 'create_task', tempId: 't', title: 'Verification' }, { op: 'move_point', pointId: b.id, taskId: 't' }];
  const before = graph(), preview = await request('POST', path + 'preview-patch', { ops: split });
  assert.deepEqual([preview.staledPointIds, preview.inputLostPointIds], [[], []]);
  assert.deepEqual(graph(), before);

  // A move is refused, with everything before it, when the Point runs or the Task is elsewhere.
  const elsewhere = store.createTask({ goalId: store.createGoal({ title: 'Other', cwd: store.dataDir }).id, title: 'Far' });
  for (const [move, status, message] of [
    [{ op: 'move_point', pointId: busy.id, taskId: 't' }, 409, /Operation 2 \(move_point\): "Busy" is running/],
    [{ op: 'move_point', pointId: a.id, taskId: elsewhere.id }, 400, /Operation 2 \(move_point\): Task not found in this goal/],
  ] as const) {
    assert.match((await request('POST', path + 'apply-patch', { ops: [split[0], move] }, status)).error, message);
  }
  assert.deepEqual(graph(), before);
  // Moving a Point that started running after the preview is refused too.
  const { previewId } = await request('POST', path + 'preview-patch', { ops: [{ op: 'move_point', pointId: a.id, taskId: task.id }] });
  store.updatePoint(a.id, { status: 'running' });
  await request('POST', path + 'apply-patch', { ops: [{ op: 'move_point', pointId: a.id, taskId: task.id }], previewId }, 409);
  store.updatePoint(a.id, { status: 'done' });

  const applied = await request('POST', path + 'apply-patch', { ops: split, previewId: preview.previewId });
  const moved = store.getPoint(b.id)!;
  assert.equal(moved.taskId, applied.createdTaskIds[0]);
  assert.deepEqual([moved.status, store.listEdges(goalId).map(e => [e.fromPointId, e.toPointId])], ['done', [[a.id, b.id]]]);
});

test('a plan edits and archives Tasks with the rules of a manual edit', async t => {
  const { store, goalId, task, point, request, runner } = apiFixture(t);
  const a = point('A'), b = point('B', a), idle = point('Idle');
  const other = store.createTask({ goalId, title: 'Report' });
  const c = store.createPoint({ goalId, taskId: other.id, title: 'C', prompt: 'C', dependsOn: [b.id] }).point;
  for (const p of [a, b, c]) store.updatePoint(p.id, { status: 'done', conclusion });
  const path = `goals/${goalId}/`, graph = () => store.getGoalGraphSnapshot(goalId, []);

  // A title alone outdates nothing; a description outdates the Task's finished Points and what builds on them.
  const rename = [{ op: 'update_task', taskId: task.id, title: ' Renamed ' }];
  assert.deepEqual((await request('POST', path + 'preview-patch', { ops: rename })).staledPointIds, []);
  const describe = [{ op: 'update_task', taskId: task.id, description: 'Only public data' }];
  const before = graph(), preview = await request('POST', path + 'preview-patch', { ops: describe });
  assert.deepEqual(preview.staledPointIds.toSorted(), [a.id, b.id, c.id].toSorted());
  assert.deepEqual(graph(), before);
  // A run that starts in the Task after the preview would be outdated unseen.
  store.updatePointRuntime(idle.id, { activeRunId: 'r_1' });
  await request('POST', path + 'apply-patch', { ops: describe, previewId: preview.previewId }, 409);
  store.updatePointRuntime(idle.id, { activeRunId: null });
  const applied = await request('POST', path + 'apply-patch', { ops: [...rename, ...describe] });
  assert.deepEqual(applied.staledPointIds.toSorted(), preview.staledPointIds.toSorted());
  assert.deepEqual([store.getTask(task.id)?.title, store.getTask(task.id)?.description], ['Renamed', 'Only public data']);
  assert.equal(store.getPoint(a.id)?.status, 'stale');

  // Archiving is never applied unseen, and keeps the Task's Points.
  const archive = [{ op: 'archive_task', taskId: other.id }];
  t.mock.method(runner, 'planGraph', async () => ({ summary: 'Plan', ops: archive, plannerHarness: 'codex' as const }));
  const planned = await request('POST', path + 'plan', { instruction: 'x', apply: true });
  assert.deepEqual([planned.applied, planned.problem, store.getTask(other.id)?.archived], [false, undefined, false]);
  await request('POST', path + 'apply-patch', { ops: archive, previewId: planned.previewId });
  assert.equal(store.getTask(other.id)?.archived, true);
  assert.ok(store.getPoint(c.id));

  const elsewhere = store.createTask({ goalId: store.createGoal({ title: 'Other', cwd: store.dataDir }).id, title: 'X' });
  assert.match((await request('POST', path + 'preview-patch', { ops: [{ op: 'archive_task', taskId: elsewhere.id }] }, 400)).error,
    /Task not found in this goal/);
  for (const [bad, message] of [[{ op: 'update_task', taskId: task.id, title: ' ' }, /title must be a non-empty string/],
    [{ op: 'archive_task', taskId: task.id, archived: false }, /archive_task has no field archived/]] as const) {
    assert.match((await request('POST', path + 'apply-patch', { ops: [bad] }, 400)).error, message);
  }
});

test('a plan deletes a Task with its Points under the rules of a deleted Point, and never unseen', async t => {
  const { store, goalId, task, point, run, request, runner } = apiFixture(t);
  const a = point('A'), extra = point('Extra');
  const other = store.createTask({ goalId, title: 'Report' }), kept = store.createTask({ goalId, title: 'Kept' });
  const inOther = (title: string, ...dependsOn: string[]) => store.createPoint({ goalId, taskId: other.id, title, prompt: title, dependsOn }).point;
  const c = inOther('C', a.id), d = inOther('D', c.id), e = point('E', d);
  for (const p of [a, c, d, e]) store.updatePoint(p.id, { status: 'done', conclusion });
  run(c); run(c); run(d);
  const path = `goals/${goalId}/`, graph = () => store.getGoalGraphSnapshot(goalId, []);
  const ops = [{ op: 'delete_task', taskId: other.id }];

  // The preview names every Point that goes, the Points left short of an input and the Run records, and writes nothing.
  const before = graph(), preview = await request('POST', path + 'preview-patch', { ops });
  assert.deepEqual([preview.deletedPointIds.toSorted(), preview.inputLostPointIds, preview.deletedRunCount, preview.staledPointIds],
    [[c.id, d.id].toSorted(), [e.id], 3, []]);
  assert.deepEqual(graph(), before);

  // Asked to apply, the plan only comes back as a preview.
  t.mock.method(runner, 'planGraph', async () => ({ summary: 'Plan', ops, plannerHarness: 'codex' as const }));
  const planned = await request('POST', path + 'plan', { instruction: 'x', apply: true });
  assert.deepEqual([planned.applied, planned.previewId, store.getTask(other.id)?.title], [false, preview.previewId, 'Report']);

  // One locked, running or launching Point refuses the whole patch.
  store.updatePoint(c.id, { lockedByHuman: true });
  assert.match((await request('POST', path + 'preview-patch', { ops }, 409)).error, /Operation 1 \(delete_task\): "C" is locked by a person/);
  store.updatePoint(c.id, { lockedByHuman: false });
  store.updatePoint(d.id, { status: 'running' });
  assert.match((await request('POST', path + 'apply-patch', { ops }, 409)).error, /still live or launching/);
  store.updatePoint(d.id, { status: 'done' });
  const launching = t.mock.method(runner, 'isLaunching', (id: string) => id === d.id);
  await request('POST', path + 'preview-patch', { ops }, 409);
  launching.mock.restore();
  assert.deepEqual([graph()?.tasks.length, graph()?.points.length, store.listRunsForPoint(c.id).length],
    [before?.tasks.length, before?.points.length, 2]);

  // A Point added to the Task after the preview would be deleted unseen.
  const late = inOther('Late');
  await request('POST', path + 'apply-patch', { ops, previewId: preview.previewId }, 409);
  assert.ok(store.getPoint(late.id));

  const elsewhere = store.createTask({ goalId: store.createGoal({ title: 'Other', cwd: store.dataDir }).id, title: 'X' });
  assert.match((await request('POST', path + 'preview-patch', { ops: [{ op: 'delete_task', taskId: elsewhere.id }] }, 400)).error,
    /Task not found in this goal/);
  assert.match((await request('POST', path + 'apply-patch', { ops: [{ op: 'delete_task', taskId: other.id, force: true }] }, 400)).error,
    /delete_task has no field force/);

  // A Point moved in by the same patch goes too. Archiving is still its own operation and deletes nothing.
  const all = [{ op: 'move_point', pointId: extra.id, taskId: other.id }, ...ops, { op: 'archive_task', taskId: kept.id },
    { op: 'create_task', tempId: 't', title: 'Temp' }, { op: 'delete_task', taskId: 't' }];
  const fresh = await request('POST', path + 'preview-patch', { ops: all });
  const applied = await request('POST', path + 'apply-patch', { ops: all, previewId: fresh.previewId });
  assert.deepEqual([applied.deletedPointIds.toSorted(), applied.deletedRunCount, applied.inputLostPointIds],
    [[c.id, d.id, late.id, extra.id].toSorted(), 3, [e.id]]);
  assert.deepEqual([other.id, c.id, d.id, late.id, extra.id].map(id => store.getTask(id) ?? store.getPoint(id)), [null, null, null, null, null]);
  assert.deepEqual([store.listRunsForPoint(c.id).length, store.getPoint(e.id)?.status, store.getTask(kept.id)?.archived], [0, 'done', true]);
  assert.deepEqual(store.listTasks(goalId).map(t => t.title).toSorted(), [task.title, 'Kept'].toSorted());
  assert.deepEqual(store.listEdges(goalId), []);
});

test('session kinds filter composes with pagination, search, and rejects invalid values', async t => {
  const { point, run, eventBus, request } = apiFixture(t);
  const p = point('Dialogue'), r = run(p);
  const asked = eventBus.appendSessionEvent(r.eventsPath, event('user', 'Explain the failure'));
  eventBus.appendSessionEvent(r.eventsPath, event('thinking', 'Checking logs'));
  eventBus.appendSessionEvent(r.eventsPath, { ...event('tool_call', 'grep error'), toolName: 'shell' });
  eventBus.appendSessionEvent(r.eventsPath, event('tool_result', 'stack trace'));
  const reply1 = eventBus.appendSessionEvent(r.eventsPath, event('message', 'First reply: found root cause'));
  eventBus.appendSessionEvent(r.eventsPath, event('usage', '{"input_tokens":10}'));
  const reply2 = eventBus.appendSessionEvent(r.eventsPath, event('message', 'Second reply: patch applied'));

  const base = `points/${p.id}/session?runId=${r.id}&level=slice`;
  const dialogue = await request('GET', `${base}&kinds=user,message&limit=2`);
  assert.equal(dialogue.totalEvents, 3);
  assert.deepEqual(dialogue.events.map((e: { index: number }) => e.index), [asked.index, reply1.index]);
  const page2 = await request('GET', `${base}&kinds=user,message&from=2&limit=2`);
  assert.equal(page2.totalEvents, 3);
  assert.deepEqual(page2.events.map((e: { index: number }) => e.index), [reply2.index]);

  const searched = await request('GET', `${base}&kinds=user,message&query=patch`);
  assert.equal(searched.totalEvents, 1);
  assert.deepEqual(searched.events.map((e: { index: number }) => e.index), [reply2.index]);

  // Exact eventIndex lookup ignores kinds filter and fetches hidden event.
  const exact = await request('GET', `${base}&kinds=message&eventIndex=1`);
  assert.equal(exact.events.length, 1);
  assert.equal(exact.events[0].kind, 'thinking');

  // Invalid kinds fail fast with 400.
  for (const bad of ['bogus', 'message,bogus', 'message,']) {
    await request('GET', `${base}&kinds=${encodeURIComponent(bad)}`, undefined, 400);
  }
  assert.throws(
    () => eventBus.buildSessionView({
      point: p, run: r, crossReads: [], level: 'slice',
      kinds: ['bogus' as never],
    }),
    RangeError,
  );
});

test('same-task inheritance and resume send the human decision without replaying the prefix', async t => {
  const { goal, task, store, point, request } = apiFixture(t);
  const updatedTask = store.updateTask(task.id, { description: 'Task instructions' })!;
  const a = point('Review'), b = point('Execute', a);
  store.updatePointRuntime(a.id, { nativeSessionId: 'thread', sessionVersion: a.version, status: 'done', conclusion });
  const context = 'points/' + b.id + '/context?mode=auto';
  const before = await request('GET', context);
  assert.equal(before.sessionStrategy, 'append_upstream');
  assert.equal(before.kvCacheAttempted, true);
  assert.doesNotMatch(before.compiledPrompt, /\[SYNC DELTA/);
  store.updatePoint(a.id, { status: 'needs_human' });
  const { point: answered } = await request('POST', 'points/' + a.id + '/answer', { answer: 'Use UTC only' });
  assert.equal(answered.sessionVersion, a.version);
  assert.equal(answered.version, a.version + 1);
  const append = await request('GET', context);
  assert.equal(append.sessionStrategy, 'append_upstream');
  assert.equal(append.upstreams[0].hasSyncDelta, true);
  const fork = await request('GET', context + '&inheritStrategy=fork');
  assert.equal(fork.sessionStrategy, 'fork_upstream');
  assert.equal(fork.upstreams[0].hasSyncDelta, true);
  const resume = await request('GET', 'points/' + a.id + '/context?mode=resume');
  assert.equal(resume.sessionStrategy, 'resume_self');
  assert.equal(resume.hasSelfSyncDelta, true);
  for (const plan of [append, fork, resume]) {
    assert.match(plan.compiledPrompt, /\[SYNC DELTA[^]*Use UTC only[^]*\[\/SYNC DELTA\]/);
    for (const token of [goal.title, goal.description, goal.cwd, task.title, updatedTask.description, 'TRIFOLD_CLI']) {
      assert.ok(!plan.compiledPrompt.includes(token), token);
    }
    assert.doesNotMatch(plan.compiledPrompt, /Goal:|Task:|Workspace cwd:|Trifold CLI|ask-human|read-session/);
  }
  const fresh = await request('GET', 'points/' + b.id + '/context?mode=fresh');
  assert.equal(fresh.kvCacheAttempted, false);
  assert.doesNotMatch(fresh.compiledPrompt, /\[SYNC DELTA/);
});

test('an answer is kept as a decision record and reaches workers once, in full', async t => {
  const { store, goalId, point, request } = apiFixture(t);
  const gate = point('Gate'), next = point('Next', gate);
  const path = 'points/' + gate.id;
  const count = (text: string, part: string) => text.split(part).length - 1;
  // Longer than any card or preview limit, so a cut would show.
  const question = 'The sample is ready.\n' + 'More context. '.repeat(300) + '\nShip it?';
  const answer = 'Yes, with changes:\n' + '1. Slow down the second half. '.repeat(120) + '\nKeep the theme.';
  store.updatePoint(next.id, { status: 'done', conclusion });
  await request('PATCH', path, { status: 'needs_human', pendingQuestion: { question, options: ['Yes', 'No'] } });
  const before = store.getPoint(gate.id)!;

  const first = await request('POST', path + '/answer', { answer: 'No' });
  assert.deepEqual(first.staledPointIds, [next.id], 'later work is outdated as before');
  assert.deepEqual([first.point.prompt, first.point.conclusion.summary, first.point.version, first.point.status],
    [before.prompt, '', before.version + 1, 'done']);
  assert.deepEqual(first.point.decisions.map((d: PointDecision) => d.answer), ['No']);

  await request('PATCH', path, { prompt: 'Study Gate again' });
  assert.equal(store.getPoint(gate.id)?.status, 'needs_human', 'a Point nobody ran asks its question again');
  const { point: decided } = await request('POST', path + '/answer', { answer });
  assert.equal(decided.prompt, 'Study Gate again');
  assert.equal(decided.decisions.length, 1, 'answering the same question again replaces the record');
  const [record] = decided.decisions;
  assert.deepEqual([record.question, record.options, record.answer, record.runId], [question, ['Yes', 'No'], answer, null]);
  assert.ok(record.askedAt <= record.answeredAt);
  const graph = await request('GET', `goals/${goalId}/graph`);
  assert.deepEqual(graph.points.find((p: Point) => p.id === gate.id).decisions, decided.decisions);

  const fresh = (await request('GET', path + '/context?mode=fresh')).compiledPrompt;
  assert.deepEqual([count(fresh, question), count(fresh, answer), count(fresh, '拍板决定：No')], [1, 1, 0]);
  assert.ok(fresh.indexOf('Study Gate again') < fresh.indexOf(question), 'decisions follow the brief');

  // Only the decision exists: no worker ever wrote a result for this Point.
  const downstream = (await request('GET', `points/${next.id}/context?mode=fresh`)).compiledPrompt;
  assert.ok(downstream.includes(answer.replace(/\s+/g, ' ')), 'later work still reads the whole decision');

  store.updatePointRuntime(gate.id, { nativeSessionId: 'thread', sessionVersion: before.version });
  const resume = await request('GET', path + '/context?mode=resume');
  assert.equal(resume.sessionStrategy, 'resume_self');
  assert.match(resume.compiledPrompt, /\[SYNC DELTA/);
  assert.deepEqual([count(resume.compiledPrompt, question), count(resume.compiledPrompt, answer)], [1, 1]);
  assert.doesNotMatch(resume.compiledPrompt, /拍板决定：No/, 'the replaced decision does not come back as a highlight');
  assert.equal(store.getPoint(gate.id)!.conclusion!.highlights.length, 2, 'stored highlights are untouched');

  const fork = await request('POST', path + '/fork', {}, 201);
  assert.deepEqual(fork.point.decisions, decided.decisions);
  assert.deepEqual(store.getPoint(next.id)?.decisions, [], 'other Points have none');
});

test('a Point decided before decisions were records keeps working', async t => {
  const { store, point, request } = apiFixture(t);
  const old = point('Old gate');
  const path = 'points/' + old.id;
  const line = 'Ship? → 拍板决定：Yes';
  store.updatePoint(old.id, {
    prompt: 'Study Old gate\n\n' + line, status: 'needs_human',
    conclusion: { ...conclusion, summary: line, highlights: [line], source: 'human_edit' },
    pendingQuestion: { question: 'Ship?', options: [], askedAt: '2026-01-01T00:00:00.000Z', answeredAt: '2026-01-02T00:00:00.000Z', answer: 'Yes' },
  });
  assert.deepEqual(store.getPoint(old.id)?.decisions, []);
  const fresh = (await request('GET', path + '/context?mode=fresh')).compiledPrompt;
  assert.ok(fresh.includes(line) && !fresh.includes('Decisions a person made'));

  const { point: decided } = await request('POST', path + '/answer', { answer: 'No' });
  assert.deepEqual([decided.prompt, decided.conclusion.summary], ['Study Old gate\n\n' + line, line], 'old text stays as it was saved');
  assert.deepEqual(decided.decisions.map((d: PointDecision) => d.answer), ['No']);
  const next = (await request('GET', path + '/context?mode=fresh')).compiledPrompt;
  assert.ok(next.indexOf(line) < next.indexOf('overrides an earlier answer') && next.indexOf('overrides') < next.indexOf('拍板决定：No'),
    'the record after the brief says which answer stands');
});

test('answering again never edits what a person wrote in the brief or the result', async t => {
  const { point, request } = apiFixture(t);
  const gate = point('Gate');
  const path = 'points/' + gate.id;
  // The text ends like a decision an old version would have added, but a person wrote it.
  const prompt = 'Example: OK? → 拍板决定：Yes';
  const summary = 'As agreed. OK? → 拍板决定：Yes';
  await request('PATCH', path, { prompt, conclusion: { ...conclusion, summary } });
  await request('PATCH', path, { status: 'needs_human', pendingQuestion: { question: 'OK?', options: [] } });
  await request('POST', path + '/answer', { answer: 'Yes' });
  await request('PATCH', path, { status: 'needs_human' });
  const { point: decided } = await request('POST', path + '/answer', { answer: 'No' });
  assert.deepEqual([decided.prompt, decided.conclusion.summary], [prompt, summary]);
  assert.deepEqual(decided.decisions.map((d: PointDecision) => d.answer), ['No'], 'only the record is replaced');
});

test('later work reads the latest answer to every question, once, and a plan made before a new answer is refused', async t => {
  const { store, goalId, task, point, request } = apiFixture(t);
  const gate = point('Gate'), next = point('Next', gate);
  const path = 'points/' + gate.id;
  const count = (text: string, part: string) => text.split(part).length - 1;
  const ask = (question: string) => request('PATCH', path, { status: 'needs_human', pendingQuestion: { question, options: [] } });
  const answer = (text: string) => request('POST', path + '/answer', { answer: text });
  const card = async () => (await request('GET', `points/${next.id}/context?mode=fresh`)).compiledPrompt.split('Upstream L0').at(-1);
  const own = async () => (await request('GET', path + '/context?mode=fresh')).compiledPrompt;
  await ask('Where?'); await answer('Europe only');
  await ask('When?'); await answer('Monday');
  assert.deepEqual([count(await card(), 'Where? → 拍板决定：Europe only'), count(await card(), 'When? → 拍板决定：Monday')], [1, 1],
    'an earlier answer to another question is not lost');

  // A plan that builds on the decision is previewed, then the decision changes while the brief does not.
  const ops = [{ op: 'create_point', taskId: task.id, title: 'Publish', prompt: 'Publish it', dependsOn: [gate.id] }];
  const { previewId } = await request('POST', `goals/${goalId}/preview-patch`, { ops });
  // The result is edited, so the question no longer holds its last answer, and the Point asks again.
  await request('PATCH', path, { conclusion: { ...store.getPoint(gate.id)!.conclusion, summary: 'A summary' } });
  await request('PATCH', path, { status: 'needs_human' });
  const { point: decided } = await answer('Tuesday');
  assert.deepEqual(decided.decisions.map((d: PointDecision) => d.answer), ['Europe only', 'Tuesday'],
    'one question keeps one answer after the result was edited');
  assert.match((await request('POST', `goals/${goalId}/apply-patch`, { ops, previewId }, 409)).error, /changed after this preview/);
  assert.equal(store.listPoints(goalId).length, 2);

  // Asked a third time by another route: both records stay as history, only the latest is read.
  store.updatePoint(gate.id, { decisions: [...decided.decisions, { ...decided.decisions[1], answer: 'Friday' }] });
  for (const text of [await card(), await own()]) {
    assert.deepEqual([count(text, 'Europe only'), count(text, 'Friday'), count(text, 'Tuesday'), count(text, 'Monday')], [1, 1, 0, 0]);
  }
});

test('later work reads decisions from their records, whatever the result says and whoever wrote it last', async t => {
  const { store, point, request } = apiFixture(t);
  const card = async (p: Point) => (await request('GET', `points/${p.id}/context?mode=fresh`)).compiledPrompt.split('Upstream L0').at(-1);

  // An old version wrote the first answer into the result. The new answer is a prefix of it.
  const old = point('Old gate'), afterOld = point('After old', old);
  const line = 'Limit? → 拍板决定：100';
  store.updatePoint(old.id, {
    status: 'needs_human', conclusion: { ...conclusion, summary: line, highlights: [line], source: 'human_edit' },
    pendingQuestion: { question: 'Limit?', options: [], askedAt: '2026-01-01T00:00:00.000Z', answeredAt: '2026-01-02T00:00:00.000Z', answer: '100' },
  });
  await request('POST', `points/${old.id}/answer`, { answer: '10' });
  assert.match(await card(afterOld), /\[1\] Limit\? → 拍板决定：10(?!0)/, 'the new answer is passed on although the old text contains it');

  // A person answers, then the worker writes its result.
  const gate = point('Gate'), afterGate = point('After gate', gate);
  await request('PATCH', `points/${gate.id}`, { status: 'needs_human', pendingQuestion: { question: 'Where?', options: [] } });
  await request('POST', `points/${gate.id}/answer`, { answer: 'Europe only' });
  store.updatePointRuntime(gate.id, { status: 'done', conclusion: { ...conclusion, summary: 'Delivery complete', source: 'stream_extract' } });
  const text = await card(afterGate);
  assert.ok(text.includes('Delivery complete') && text.includes('[1] Where? → 拍板决定：Europe only'), 'a worker result does not hide the decision');
});

for (const harness of HARNESSES) {
  test(`${harness} inherits the tip of an append chain and isolates a subsequent split`, async t => {
    const { store, point, request } = apiFixture(t);
    store.updateSettings({ defaultHarness: harness });
    const context = (p: Point, query = '') => request('GET', `points/${p.id}/context${query}`);
    let tip = point('Seed');
    for (let i = 1; i <= 5; i++) {
      store.updatePointRuntime(tip.id, {
        status: 'done', nativeSessionId: 'thread', sessionVersion: tip.version, conclusion,
      });
      const next = point('Step ' + i, tip);
      const plan = await context(next);
      assert.equal(plan.sessionStrategy, 'append_upstream', next.title);
      assert.equal(plan.inheritFromPointId, tip.id);
      assert.equal(plan.inheritNativeSessionId, 'thread');
      assert.equal(plan.kvCacheAttempted, true);
      assert.equal(plan.fallbackReason, null);
      assert.equal(plan.upstreams[0].delivery, 'inherited_prefix');
      assert.doesNotMatch(plan.compiledPrompt, /Goal:|Task:|Upstream L0 cards/);
      tip = next;
    }
    store.updatePointRuntime(tip.id, { status: 'done', nativeSessionId: 'thread', conclusion });
    const left = point('Left', tip), right = point('Right', tip);
    const canFork = harness === 'codex' || harness === 'claude' || harness === 'agy';
    for (const branch of [left, right]) {
      const plan = await context(branch);
      assert.equal(plan.sessionStrategy, canFork ? 'fork_upstream' : 'fresh');
      assert.equal(plan.inheritNativeSessionId, canFork ? 'thread' : null);
      assert.equal(plan.freshReason, canFork ? null : 'fork_unsupported');
      if (!canFork) assert.match(plan.fallbackReason, /不支持分叉/);
    }
    assert.equal((await context(left, '?inheritStrategy=append')).sessionStrategy, 'append_upstream');
    assert.equal((await context(left, '?mode=fresh')).sessionStrategy, 'fresh');
    assert.equal((await context(left, '?mode=fresh')).freshReason, 'explicit_fresh');
    assert.equal((await context(tip, '?mode=resume')).sessionStrategy, 'resume_self');
    assert.equal((await context(tip, '?mode=resume')).freshReason, null);
  });
}

test('a shared session stays isolated from live or unfinished ancestors and other branches', async t => {
  const { store, point, request, run } = apiFixture(t);
  const a = point('Seed'), b = point('Tip', a), c = point('Next', b);
  const binding = { status: 'done', nativeSessionId: 'thread', conclusion } as const;
  store.updatePointRuntime(a.id, { ...binding, activeRunId: run(a).id });
  store.updatePointRuntime(b.id, binding);
  const blocked = async (reason: RegExp, target = c) => {
    for (const strategy of ['auto', 'append', 'fork']) {
      const plan = await request('GET', `points/${target.id}/context?inheritStrategy=${strategy}`);
      assert.equal(plan.sessionStrategy, 'fresh');
      assert.match(plan.fallbackReason, reason);
      assert.equal(plan.kvCacheAttempted, false);
      assert.equal(plan.inheritNativeSessionId, null);
      assert.equal(plan.upstreams[0].delivery, 'card_and_read');
      assert.match(plan.compiledPrompt, /Goal:[^]*Task:[^]*Validated the data/);
    }
  };
  await blocked(/Seed.*运行/); // Early commit: done does not imply the writer has exited.
  store.updatePointRuntime(a.id, { status: 'failed', activeRunId: null });
  await blocked(/Seed.*未完成/);
  store.updatePointRuntime(a.id, binding);
  // A resumed ancestor can write after the old tip and invalidate it.
  store.updatePointRuntime(b.id, { status: 'stale' });
  await blocked(/Tip.*过期/);
  store.updatePointRuntime(b.id, binding);
  const sibling = point('Sibling', a);
  store.updatePointRuntime(sibling.id, binding);
  await blocked(/Sibling/);
  store.createEdge({ goalId: c.goalId, fromPointId: sibling.id, toPointId: c.id });
  store.updatePointRuntime(c.id, binding);
  await blocked(/多个/, point('After merge', c)); // Both writers are ancestors, but not one chain.
});

test('a session cannot be inherited from an earlier branch point or across a break in its chain', async t => {
  const { store, point, request } = apiFixture(t);
  const seed = point('Seed'), tip = point('Tip', seed), branch = point('Branch', seed);
  const binding = { status: 'done', nativeSessionId: 'thread', conclusion } as const;
  store.updatePointRuntime(seed.id, binding);
  store.updatePointRuntime(tip.id, binding);
  const fork = await request('GET', `points/${branch.id}/context?inheritStrategy=fork`);
  assert.equal(fork.sessionStrategy, 'fresh');
  assert.match(fork.fallbackReason, /Tip/);

  const later = point('Later', tip), next = point('Next', later);
  store.updatePointRuntime(tip.id, { nativeSessionId: 'different' });
  store.updatePointRuntime(later.id, binding);
  const plan = await request('GET', `points/${next.id}/context`);
  assert.equal(plan.sessionStrategy, 'fresh');
  assert.match(plan.fallbackReason, /Seed/);
});

for (const harness of ['codex', 'agy', 'dsh', 'cursor'] as const) {
  test(`${harness} context isolates fan-out, cross-task dependencies and claimed sessions`, async t => {
    const { store, goalId, task, point, request } = apiFixture(t);
    const other = store.createTask({ goalId, title: 'Other' });
    const base = { goalId, taskId: task.id, harness, prompt: 'Review' };
    const a = store.createPoint({ ...base, title: 'A' }).point;
    const b = store.createPoint({ ...base, title: 'B', dependsOn: [a.id] }).point;
    store.updatePointRuntime(a.id, { status: 'done', nativeSessionId: 'parent', conclusion });
    const context = (strategy = 'auto') => request('GET', 'points/' + b.id + '/context?inheritStrategy=' + strategy);
    const isolated = harness === 'codex' || harness === 'agy' ? 'fork_upstream' : 'fresh';
    assert.equal((await context()).sessionStrategy, 'append_upstream');
    assert.equal((await context('fork')).sessionStrategy, isolated);

    store.updatePoint(b.id, { taskId: other.id });
    assert.equal((await context()).sessionStrategy, isolated);
    assert.equal((await context('append')).sessionStrategy, 'append_upstream');
    store.updatePoint(b.id, { taskId: task.id });
    const sibling = point('Sibling', a);
    assert.equal((await context()).sessionStrategy, isolated);
    assert.equal((await context('append')).sessionStrategy, 'append_upstream');

    store.updatePointRuntime(sibling.id, { nativeSessionId: 'parent' });
    for (const strategy of ['auto', 'fork', 'append']) {
      const plan = await context(strategy);
      assert.equal(plan.sessionStrategy, 'fresh');
      assert.equal(plan.inheritFromPointId, null);
      assert.equal(plan.inheritNativeSessionId, null);
      assert.equal(plan.kvCacheAttempted, false);
      assert.equal(plan.upstreams[0].delivery, 'card_and_read');
      assert.match(plan.compiledPrompt, /Validated the data/);
    }
  });
}

test('context and run reject invalid inheritStrategy before dispatch; run forwards valid overrides', async t => {
  const { point, request, runner } = apiFixture(t);
  const p = point('Run');
  const path = 'points/' + p.id;
  const start = t.mock.method(runner, 'startPointRun', async (_args: Parameters<HarnessRunner['startPointRun']>[0]) =>
    ({ point: p, run: null }));
  for (const value of ['', 'resume', 'FORK']) {
    await request('GET', path + '/context?inheritStrategy=' + value, {}, 400);
  }
  for (const value of ['', 'resume', null, 1, ['fork']]) {
    await request('POST', path + '/run', { inheritStrategy: value }, 400);
  }
  assert.equal(start.mock.callCount(), 0);
  for (const inheritStrategy of ['auto', 'fork', 'append']) {
    await request('POST', path + '/run', { inheritStrategy });
    assert.equal(start.mock.calls.at(-1)!.arguments[0].inheritStrategy, inheritStrategy);
  }
});

test('API locks prompt edits and decisions, supports explicit unlock and stales on brief changes', async t => {
  const { store, goalId, point, request, runner } = apiFixture(t);
  const a = point('A'), b = point('B');
  const path = 'points/' + a.id;
  const goalPath = 'goals/' + goalId;
  const edge = { fromPointId: a.id, toPointId: b.id };
  await request('POST', goalPath + '/edges', edge, 201);
  await request('POST', goalPath + '/edges', edge, 409);
  await request('POST', goalPath + '/edges', { fromPointId: b.id, toPointId: a.id }, 409);
  for (const p of [a, b]) store.updatePoint(p.id, { status: 'done', conclusion });
  const edit = await request('PATCH', path, { prompt: 'New' });
  assert.equal(edit.point.lockedByHuman, true);
  assert.equal(edit.point.status, 'stale');
  assert.deepEqual(edit.staledPointIds, [b.id]);
  const unlock = await request('PATCH', path, { prompt: 'Revised', lockedByHuman: false });
  assert.equal(unlock.point.lockedByHuman, false);
  await request('POST', path + '/agent/ask-human', { question: 'No runId?' }, 400);
  await request('POST', path + '/agent/commit', { summary: 'No runId?' }, 400);
  const askRun = store.createRun({
    goalId, pointId: a.id, harness: 'codex', model: 'm', mode: 'fresh',
    eventsPath: join(store.runsDir, 'ask.jsonl'), compiledPrompt: 'p',
  });
  store.updatePointRuntime(a.id, { status: 'running', activeRunId: askRun.id });
  await request('POST', path + '/agent/ask-human', { question: 'Which zone?', runId: askRun.id });
  store.updateRun(askRun.id, { status: 'done' });
  store.updatePointRuntime(a.id, { activeRunId: null, lastRunId: askRun.id });
  const gate = store.getPoint(a.id)!;
  await request('POST', path + '/answer', { answer: 'UTC', questionId: 'v1' }, 409);
  await request('POST', path + '/answer', { answer: 'UTC', questionId: 1 }, 400);
  assert.deepEqual(store.getPoint(a.id), gate);
  const { point: answered } = await request('POST', path + '/answer', { answer: 'UTC', questionId: store.getGoalGraphSnapshot(gate.goalId, [])!.points.find(p => p.id === gate.id)!.questionId });
  assert.equal(answered.lockedByHuman, true);
  assert.deepEqual([answered.prompt, answered.conclusion.summary], ['Revised', conclusion.summary],
    'an answer leaves the brief and the result as written');
  assert.deepEqual(answered.decisions.map((d: PointDecision) => [d.question, d.answer, d.runId]), [['Which zone?', 'UTC', askRun.id]]);
  assert.deepEqual(answered.conclusion.artifacts, conclusion.artifacts);
  assert.equal(answered.pendingQuestion, null);
  const ops = [{ op: 'update_point', pointId: a.id, title: 'AI', prompt: 'AI' }];
  await request('POST', goalPath + '/apply-patch', { ops });
  assert.deepEqual(store.getPoint(a.id), answered);
  await request('POST', goalPath + '/apply-patch', { ops: [{ ...ops[0], lockedByHuman: false }] }, 400);
  assert.deepEqual((await request('PATCH', goalPath, { description: 'No network' })).staledPointIds, []);
  assert.deepEqual((await request('PATCH', goalPath, { description: '' })).staledPointIds, [a.id]);
  await request('PATCH', path, { lockedByHuman: false });
  const startMock = t.mock.method(runner, 'startPointRun', async (...[_, applyAnswer]: Parameters<HarnessRunner['startPointRun']>) =>
    ({ point: applyAnswer!().point, run: null }));
  await request('POST', path + '/answer', { answer: 'No weekends', rerunPoint: true }, 409);
  assert.equal(startMock.mock.calls.length, 0, 'a settled Point does not start');
  store.updatePoint(a.id, { status: 'needs_human' });
  const rerun = await request('POST', path + '/answer', { answer: 'No weekends', rerunPoint: true });
  assert.equal(rerun.point.lockedByHuman, true);
  assert.deepEqual([rerun.point.prompt, rerun.point.conclusion.summary], ['Revised', conclusion.summary]);
  assert.deepEqual(rerun.point.decisions.map((d: PointDecision) => d.answer), ['UTC', 'No weekends']);
  assert.equal(startMock.mock.calls.length, 1);
  assert.equal(startMock.mock.calls[0]?.arguments[0]?.extraInstruction, undefined);
  store.updatePoint(a.id, { status: 'needs_human' });
  const both = await Promise.allSettled(['First', 'Second'].map(answer => request('POST', path + '/answer', { answer })));
  assert.deepEqual(both.map(r => r.status).sort(), ['fulfilled', 'rejected'], 'only one of two answers wins');
  await request('POST', 'points/missing/answer', { answer: 'A' }, 404);
});

test('a gate is answered only when due, but a question from a worker can be answered at once', async t => {
  const { store, goalId, point, request } = apiFixture(t);
  const review = point('Review'), gate = point('Gate', review);
  store.updatePoint(gate.id, { status: 'needs_human' });
  const before = store.getPoint(gate.id);
  const answer = (id: string, status?: number) => request('POST', `points/${id}/answer`, { answer: 'Ship' }, status);
  const { error } = await answer(gate.id, 409);
  assert.match(error, /not due yet.*Review/);
  assert.deepEqual(store.getPoint(gate.id), before);
  await request('PATCH', 'points/' + gate.id, { prompt: 'Check the numbers first' });
  await request('PATCH', 'points/' + gate.id, { conclusion });
  const edited = store.getPoint(gate.id);
  await answer(gate.id, 409);
  assert.deepEqual(store.getPoint(gate.id), edited, 'preparing a gate does not open it');
  store.updatePoint(review.id, { status: 'done', conclusion });
  assert.equal((await answer(gate.id)).point.status, 'done');

  const input = point('Input');
  const ask = async (title: string) => {
    const asking = point(title, input);
    const run = store.createRun({
      goalId, pointId: asking.id, harness: 'codex', model: 'm', mode: 'fresh',
      eventsPath: join(store.runsDir, asking.id + '.jsonl'), compiledPrompt: 'p',
    });
    store.updatePointRuntime(asking.id, { status: 'running', activeRunId: run.id });
    await request('POST', `points/${asking.id}/agent/ask-human`, { question: 'Which zone?', runId: run.id });
    return asking.id;
  };
  // Answered at once, but the work still lacks its input, so nothing after it may start.
  assert.equal((await answer(await ask('Live worker'))).point.status, 'stale');
  const crashed = await ask('Crashed worker');
  store.reconcileOrphanedRuns();
  assert.equal((await answer(crashed)).point.status, 'stale', 'a restart keeps the question open');
  assert.equal(store.getPoint(input.id)?.status, 'pending');
});

test('a decision is asked again after earlier work changes, and is never left to a worker', async t => {
  const { store, goalId, point, request, runner } = apiFixture(t);
  const review = point('Review'), gate = point('Gate', review), publish = point('Publish', gate);
  const path = 'points/' + gate.id;
  const get = () => store.getPoint(gate.id)!;
  const ready = (includeStale?: boolean) =>
    getReadyPoints(store.listPoints(goalId), store.listEdges(goalId), includeStale).map(p => p.id);
  const due = () => isActiveHumanGate(get(), new Map(store.listPoints(goalId).map(p => [p.id, p])), store.listEdges(goalId));
  const revise = (summary: string) => request('PATCH', 'points/' + review.id, { conclusion: { ...conclusion, summary } });
  store.updatePoint(review.id, { status: 'done', conclusion });
  await request('PATCH', path, { status: 'needs_human', pendingQuestion: {
    question: 'Ship?', options: ['Yes', 'No'], askedAt: '2026-01-01T00:00:00.000Z', answer: 'Yes', answeredAt: 'forged',
  } });
  assert.equal(get().pendingQuestion?.answeredAt, undefined, 'only an answer marks a decision');
  const currentId = () => store.getGoalGraphSnapshot(goalId, [])!.points.find(p => p.id === gate.id)!.questionId;
  const first = currentId();
  await request('POST', path + '/answer', { answer: 'Yes', questionId: first });
  assert.deepEqual([get().status, ready()], ['done', [publish.id]]);

  assert.deepEqual((await revise('Two problems found')).staledPointIds, [gate.id]);
  const asked = get();
  const beforeRevision = currentId();
  assert.equal(asked.status, 'needs_human');
  assert.match(asked.staleReason!, /Review/);
  assert.deepEqual([asked.pendingQuestion?.question, asked.pendingQuestion?.options, asked.pendingQuestion?.answer],
    ['Ship?', ['Yes', 'No'], 'Yes'], 'the question comes back with the previous decision');
  assert.deepEqual([ready(), ready(true)], [[], []], 'rerunning stale work does not decide');
  await request('POST', path + '/answer', { answer: 'Yes', questionId: first }, 409);
  await new Promise(resolve => setTimeout(resolve, 2));
  await revise('Three problems found');
  await request('POST', path + '/answer', { answer: 'Yes', questionId: beforeRevision }, 409); // Read before the last change.
  const latest = currentId();

  store.updatePoint(review.id, { status: 'pending' });
  assert.deepEqual([due(), ready()], [false, [review.id]], 'earlier work runs before the decision is due');
  await request('POST', path + '/answer', { answer: 'No' }, 409);
  store.updatePoint(review.id, { status: 'done' });
  assert.equal(due(), true);

  const { point: decided } = await request('POST', path + '/answer', { answer: 'No', questionId: latest });
  assert.deepEqual([decided.status, decided.staleReason, ready()], ['done', null, [publish.id]]);
  assert.deepEqual(decided.decisions.map((d: PointDecision) => [d.question, d.answer]), [['Ship?', 'No']],
    'later steps must not read two opposite decisions');
  assert.deepEqual([decided.prompt, decided.conclusion.summary], ['Study Gate', '']);
  assert.equal(decided.conclusion.highlights.length, 2, 'the earlier decision stays in the record');

  await request('PATCH', path, { prompt: 'Check the licence too' });
  assert.equal(get().status, 'needs_human', 'a new brief asks again');
  await request('POST', path + '/answer', { answer: 'Yes' });
  await request('PATCH', path, { conclusion: { ...get().conclusion, summary: 'Not before Monday' } });
  const added = await request('POST', `goals/${goalId}/edges`, { fromPointId: point('Legal').id, toPointId: gate.id }, 201);
  assert.deepEqual([added.staledPointIds, get().status], [[gate.id], 'needs_human']);
  assert.equal(get().pendingQuestion?.answer, undefined, 'a decision edited by hand is not offered in its old wording');

  await request('PATCH', path, { pendingQuestion: { ...get().pendingQuestion!, question: 'Ship?', answer: 'x' } });
  store.updatePoint(store.listPoints(goalId).find(p => p.title === 'Legal')!.id, { status: 'done' });
  await request('POST', path + '/answer', { answer: 'Yes' });
  await request('PATCH', path, { prompt: 'Once more' });
  assert.equal(get().pendingQuestion?.answer, 'Yes');
  await request('PATCH', path, { pendingQuestion: { ...get().pendingQuestion!, question: 'Cancel the shipment?' } });
  assert.equal(get().pendingQuestion?.answer, undefined, 'an answer is not offered for a different question');

  const brief = point('No question');
  store.updatePoint(brief.id, { status: 'needs_human' });
  await request('POST', `points/${brief.id}/answer`, { answer: 'Fine' });
  await request('PATCH', 'goals/' + goalId, { description: 'New goal' });
  const inBrief = store.getGoalGraphSnapshot(goalId, [])!.points.find(p => p.id === brief.id)!;
  assert.equal(inBrief.status, 'needs_human', 'a gate with its question in the brief is asked again too');
  await request('PATCH', 'points/' + brief.id, { prompt: 'A different question' });
  await request('POST', `points/${brief.id}/answer`, { answer: 'Fine', questionId: inBrief.questionId }, 409);
  assert.equal(runner.getLiveRunIds().length, 0);
});

test('a past run does not open a manual gate or let a PATCH claim a worker question', async t => {
  const { store, point, run, request } = apiFixture(t);
  const gate = point('Gate', point('Input'));
  const previous = run(gate);
  store.updateRun(previous.id, { status: 'done' });
  store.updatePointRuntime(gate.id, { lastRunId: previous.id, status: 'done' });
  const path = 'points/' + gate.id;
  await request('PATCH', path, { status: 'needs_human' });
  await request('POST', path + '/answer', { answer: 'Early' }, 409);
  await request('PATCH', path, { pendingQuestion: {
    question: 'Ready?', options: [], askedAt: previous.startedAt, runId: previous.id,
  } });
  await request('POST', path + '/answer', { answer: 'Early' }, 409);
  await request('DELETE', 'edges/' + store.listEdges(gate.goalId)[0].id);
  assert.equal((await request('POST', path + '/answer', { answer: 'Yes' })).point.status, 'done');
});

for (const order of [['commit', 'ask-human'], ['ask-human', 'commit']] as const) {
  test(`same active Run explains conflict and preserves first action: ${order.join(' then ')}`, async t => {
    const { store, point, run, request } = apiFixture(t);
    const worker = point('Worker');
    const { id: runId } = run(worker);
    store.updatePointRuntime(worker.id, { status: 'running', activeRunId: runId });
    const post = (action: typeof order[number], status: number) =>
      request('POST', `points/${worker.id}/agent/${action}`,
        action === 'commit' ? { runId, summary: 'Ready' } : { runId, question: 'Ship?' }, status);
    await post(order[0], 200);
    const saved = store.getPoint(worker.id)!;
    assert.equal(saved.activeRunId, runId);
    assert.equal(store.getRun(runId)?.status, 'running');
    const { error } = await post(order[1], 409);
    assert.equal(error, order[1] === 'ask-human'
      ? 'The question was not saved: this Run already committed a conclusion. A Run can use commit or ask-human, once. Write the question in your final reply and end your turn.'
      : 'The conclusion was not saved: this Run already asked a question. A Run can use commit or ask-human, once. End your turn.');
    assert.deepEqual(store.getPoint(worker.id), saved);
  });
}

test('an unanswered worker question survives the last input completing after restart', async t => {
  const { store, point, run, request } = apiFixture(t);
  const input = point('Input'), gate = point('Worker', input);
  const asking = run(gate);
  store.updatePointRuntime(gate.id, { status: 'running', activeRunId: asking.id });
  await request('POST', `points/${gate.id}/agent/ask-human`, { question: 'Ship?', runId: asking.id });
  store.reconcileOrphanedRuns();
  const upstream = run(input);
  store.updatePointRuntime(input.id, { status: 'running', activeRunId: upstream.id });
  const result = await request('POST', `points/${input.id}/agent/commit`, { summary: 'OK', runId: upstream.id });
  assert.deepEqual(result.staledPointIds, []);
  assert.equal(store.getPoint(gate.id)?.status, 'needs_human');
  assert.equal((await request('POST', `points/${gate.id}/answer`, { answer: 'Yes' })).point.status, 'stale', 'it was asked without that input');
});

test('a legacy worker question recovered by an older server is still due', t => {
  const { store, point, run, goalId } = fixture(t);
  const gate = point('Worker', point('Input'));
  const previous = run(gate);
  store.updateRun(previous.id, { status: 'interrupted', endedAt: new Date().toISOString() });
  store.updatePoint(gate.id, { status: 'needs_human', pendingQuestion: {
    question: 'Ready?', options: [], askedAt: previous.startedAt,
  } });
  const reopened = new TrifoldStore(store.dataDir);
  try {
    assert.deepEqual(reopened.reconcileOrphanedRuns(), []);
    const points = new Map(reopened.listPoints(goalId).map(p => [p.id, p]));
    assert.equal(isActiveHumanGate(points.get(gate.id)!, points, reopened.listEdges(goalId)), true);
  } finally {
    reopened.close();
  }
});

test('an answer cannot release later work after the inputs of the question changed', async t => {
  const { store, goalId, point, request } = apiFixture(t);
  const a = point('A'), b = point('B', a), c = point('C', b);
  store.updatePoint(a.id, { status: 'done', conclusion });
  const ask = async () => {
    const asking = store.createRun({
      goalId, pointId: b.id, harness: 'codex', model: 'm', mode: 'fresh', compiledPrompt: 'p',
      eventsPath: join(store.runsDir, 'ask.jsonl'), upstreamVersions: { [a.id]: store.getPoint(a.id)!.version },
    });
    store.updatePointRuntime(b.id, { status: 'running', activeRunId: asking.id });
    await request('POST', `points/${b.id}/agent/ask-human`, { question: 'Ship?', runId: asking.id });
    store.updateRun(asking.id, { status: 'done' });
    store.updatePointRuntime(b.id, { activeRunId: null, lastRunId: asking.id });
    return store.getGoalGraphSnapshot(goalId, [])!.points.find(p => p.id === b.id)!.questionId!;
  };
  const ready = () => getReadyPoints(store.listPoints(goalId), store.listEdges(goalId)).map(p => p.id);
  const answer = async (id: string) =>
    (await request('POST', `points/${b.id}/answer`, { answer: 'Yes', questionId: id, rerunPoint: false })).point;

  const old = await ask();
  await request('PATCH', 'points/' + a.id, { conclusion: { ...conclusion, summary: 'Revised' } });
  assert.equal(store.getPoint(a.id)?.status, 'done');
  await request('POST', `points/${b.id}/answer`, { answer: 'Yes', questionId: old }, 409);
  const latest = store.getGoalGraphSnapshot(goalId, [])!.points.find(p => p.id === b.id)!.questionId!;
  const outdated = await answer(latest);
  assert.equal(outdated.status, 'stale');
  assert.match(outdated.staleReason, /「A」版本已变更/);
  assert.equal(outdated.decisions.at(-1).answer, 'Yes', 'the decision is kept');
  assert.deepEqual(ready(), []);

  assert.equal((await answer(await ask())).status, 'done', 'a question about the current inputs completes the step');
  assert.deepEqual(ready(), [c.id]);
});

test('a decision stays with the Goal where its question was read', async t => {
  const { store, goalId, task, point, request } = apiFixture(t);
  const other = store.createGoal({ title: 'Other' });
  store.createTask({ goalId: other.id, title: 'Task' });
  for (const pendingQuestion of [null, { question: 'Ship?', options: [], askedAt: '2026-01-01T00:00:00.000Z' }]) {
    const gate = store.updatePoint(point('Ship?').id, { status: 'needs_human', pendingQuestion })!;
    const old = store.getGoalGraphSnapshot(gate.goalId, [])!.points.find(p => p.id === gate.id)!.questionId;
    await request('POST', `points/${gate.id}/move`, { targetGoalId: other.id });
    const moved = store.getPoint(gate.id)!;
    assert.deepEqual([moved.goalId, moved.status], [other.id, 'needs_human']);
    await request('POST', `points/${gate.id}/answer`, { answer: 'Yes', questionId: old }, 409);
    assert.deepEqual(store.getPoint(gate.id), moved);
    assert.deepEqual(store.listRunsForPoint(gate.id), []);
    assert.equal((await request('POST', `points/${gate.id}/answer`, { answer: 'Yes', questionId: store.getGoalGraphSnapshot(moved.goalId, [])!.points.find(p => p.id === moved.id)!.questionId })).point.status, 'done');
  }
  assert.ok(store.getTask(task.id)?.goalId === goalId);
});

test('a planned gate must be due when its answer is saved, but a worker question is due at once', async t => {
  const { store, goalId, point, request, runner } = apiFixture(t);
  const review = point('Review'), gate = point('Gate', review);
  store.updatePoint(review.id, { status: 'done', conclusion });
  const open = store.updatePoint(gate.id, { status: 'needs_human' })!;
  const path = `points/${gate.id}/answer`;
  const body = { answer: 'Ship', questionId: store.getGoalGraphSnapshot(open.goalId, [])!.points.find(p => p.id === open.id)!.questionId };

  store.updatePoint(review.id, { status: 'stale' });
  assert.match((await request('POST', path, body, 409)).error, /not due yet.*Review/);

  // The input changes while the SSH check runs.
  store.updatePoint(review.id, { status: 'done' });
  store.updateGoal(goalId, { remote: { sshTarget: 'host', remoteCwd: '/work' } });
  body.questionId = store.getGoalGraphSnapshot(goalId, [])!.points.find(p => p.id === gate.id)!.questionId;
  const preflight = t.mock.method(runner as unknown as { preflight: (remote: unknown, points: Point[]) => Promise<Point[]> },
    'preflight', async (_remote: unknown, points: Point[]) => {
      store.updatePoint(review.id, { status: 'stale' });
      return points;
    });
  assert.match((await request('POST', path, { ...body, rerunPoint: true }, 409)).error, /not due yet/);
  assert.equal(preflight.mock.callCount(), 1);
  assert.deepEqual(store.getPoint(gate.id), open, 'the question stays open and no decision is recorded');
  assert.deepEqual(store.listRunsForGoal(goalId), []);

  const worker = point('Worker', review);
  const asking = store.createRun({
    goalId, pointId: worker.id, harness: 'codex', model: 'm', mode: 'fresh',
    eventsPath: join(store.runsDir, 'ask.jsonl'), compiledPrompt: 'p',
  });
  store.updatePointRuntime(worker.id, { status: 'running', activeRunId: asking.id });
  await request('POST', `points/${worker.id}/agent/ask-human`, { question: 'Which zone?', runId: asking.id });
  await request('PATCH', `points/${gate.id}`, { pendingQuestion: { question: 'Ready?', options: [], askedAt: '', runId: asking.id } });
  await request('POST', path, { answer: 'Ship' }, 409); // An edit cannot pass a planned gate off as a worker question.
  assert.equal((await request('POST', `points/${worker.id}/answer`, { answer: 'UTC' })).point.status, 'stale', 'its input is still unfinished');
});

test('planPointContext distinguishes KV-cache fork/append, inline human decision, and cross-harness read', t => {
  const { store, goalId, task } = fixture(t);
  const taskId = task.id;
  const task2 = store.createTask({ goalId, title: 'Ship', description: 'Delivery instructions' });
  const uCodex = store.createPoint({ goalId, taskId, title: 'Codex Arch', prompt: 'Audit', harness: 'codex' }).point;
  store.updatePointRuntime(uCodex.id, { status: 'done', nativeSessionId: 'thread-codex-1', conclusion });
  const uAgy = store.createPoint({ goalId, taskId, title: 'AGY Protocol', prompt: 'Check', harness: 'agy' }).point;
  store.updatePointRuntime(uAgy.id, { status: 'done', nativeSessionId: 'conv-agy-1', conclusion });
  const uGate = store.createPoint({ goalId, taskId: task2.id, title: 'Human Gate', prompt: 'Choose', harness: 'codex' }).point;
  store.updatePoint(uGate.id, { status: 'done', conclusion: { ...conclusion, summary: 'Option A', source: 'human_edit' } });
  const synth = store.createPoint({
    goalId, taskId: task2.id, title: 'Synthesize', prompt: 'Merge', harness: 'codex',
    dependsOn: [uCodex.id, uAgy.id, uGate.id],
  }).point;

  const autoPlan = planPointContext({
    goal: store.getGoal(goalId)!, task: task2, point: synth,
    allPoints: store.listPoints(goalId), edges: store.listEdges(goalId),
    previousRuns: [], apiUrl: 'http://127.0.0.1:4319', cliPath: '/bin/trifold.mjs', mode: 'auto', skillInstalled: false,
  });
  assert.equal(autoPlan.sessionStrategy, 'fork_upstream');
  assert.equal(autoPlan.inheritFromPointId, uCodex.id);
  assert.equal(autoPlan.kvCacheAttempted, true);
  assert.equal(autoPlan.upstreams.find(u => u.pointId === uCodex.id)?.delivery, 'inherited_prefix');
  assert.equal(autoPlan.upstreams.find(u => u.pointId === uGate.id)?.delivery, 'inline_text');
  assert.equal(autoPlan.upstreams.find(u => u.pointId === uAgy.id)?.delivery, 'card_and_read');
  assert.match(autoPlan.compiledPrompt, /Continuing from upstream session "Codex Arch"/);
  assert.match(autoPlan.compiledPrompt, /Task: Ship[^]*Delivery instructions/);
  assert.match(autoPlan.compiledPrompt, /AGY Protocol/);
  assert.doesNotMatch(autoPlan.compiledPrompt, /Goal:|Workspace cwd:|TRIFOLD_CLI|read-session/);

  const freshPlan = planPointContext({
    goal: store.getGoal(goalId)!, task: task2, point: synth,
    allPoints: store.listPoints(goalId), edges: store.listEdges(goalId),
    previousRuns: [], apiUrl: 'http://127.0.0.1:4319', cliPath: '/bin/trifold.mjs', mode: 'fresh',
  });
  assert.equal(freshPlan.sessionStrategy, 'fresh');
  assert.equal(freshPlan.kvCacheAttempted, false);
  assert.equal(freshPlan.upstreams.find(u => u.pointId === uCodex.id)?.delivery, 'card_and_read');

  // AGY already feeds the synthesis point; only an explicit append can reuse this branch.
  const agySameTask = store.createPoint({
    goalId, taskId, title: 'AGY Followup', prompt: 'Continue', harness: 'agy', dependsOn: [uAgy.id],
  }).point;
  const agySamePlan = planPointContext({
    goal: store.getGoal(goalId)!, task: store.getTask(taskId)!, point: agySameTask,
    allPoints: store.listPoints(goalId), edges: store.listEdges(goalId), inheritStrategy: 'append',
    previousRuns: [], apiUrl: 'http://localhost', cliPath: 'trifold', mode: 'auto',
  });
  assert.equal(agySamePlan.sessionStrategy, 'append_upstream');
  assert.equal(agySamePlan.kvCacheAttempted, true);
  assert.equal(agySamePlan.upstreams[0].hasSyncDelta, true, 'unknown session version requires synchronization');
  assert.match(agySamePlan.compiledPrompt, /\[SYNC DELTA[^]*Validated the data/);
});

test('default harness persists and applies only to new Points without an explicit binding', async t => {
  const { store, goalId, task, point, request, runner } = apiFixture(t);
  t.mock.method(runner, 'detectHarnesses', async () => []);
  const path = 'goals/' + goalId + '/points';
  const existing = point('Before');
  assert.equal((await request('GET', 'settings')).settings.defaultHarness, 'codex');
  await request('PATCH', 'settings', { defaultHarness: 'cursor' });
  await request('PATCH', 'settings', { defaultHarness: 'unknown' }, 400);
  await request('POST', path, { title: 'Invalid', harness: 'unknown' }, 400);
  assert.equal((await request('GET', 'health')).settings.defaultHarness, 'cursor');
  assert.equal((await request('POST', path, { title: 'Implicit' }, 201)).point.harness, 'cursor');
  assert.equal((await request('POST', path, { title: 'Explicit', harness: 'agy' }, 201)).point.harness, 'agy');
  assert.equal(store.getPoint(existing.id)?.harness, 'codex');
  assert.equal(forkPoint(store, existing.id).point.harness, 'codex');

  const reopened = new TrifoldStore(store.dataDir);
  try {
    assert.equal(reopened.createPoint({ goalId, taskId: task.id, title: 'Direct', prompt: 'Test' }).point.harness, 'cursor');
  } finally {
    reopened.close();
  }
});

test('settings default to high effort, persist updates, and validate API inputs', async t => {
  const { store } = fixture(t);
  const eventBus = new TrifoldEventBus();
  const runner = new HarnessRunner({ store, eventBus, cliPath: 'trifold', apiUrl: 'http://localhost' });
  const handle = createRequestHandler({ store, eventBus, runner, staticDir: store.dataDir });
  async function request(method: string, path: string, body?: object, status = 200) {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.url = '/api/' + path;
    if (body !== undefined) req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    const res = new ServerResponse(req);
    const end = t.mock.method(res, 'end', () => res);
    await handle(req, res);
    const json = JSON.parse(String(end.mock.calls[0].arguments[0]));
    assert.equal(res.statusCode, status, JSON.stringify(json));
    return json;
  }

  const initial = await request('GET', 'settings');
  assert.equal(initial.settings.defaultEffort, 'high');
  assert.equal(initial.settings.permissionMode, 'workspace-write');
  assert.deepEqual(initial.settings.defaultModels, {});

  const health = await request('GET', 'health');
  assert.equal(health.settings.defaultEffort, 'high');
  assert.equal(health.settings.permissionMode, 'workspace-write');

  const updated = await request('PATCH', 'settings', {
    defaultEffort: 'xhigh',
    permissionMode: 'full-access',
    defaultModels: { codex: 'custom-codex', agy: 'custom-agy' },
  });
  assert.equal(updated.settings.defaultEffort, 'xhigh');
  assert.equal(updated.settings.permissionMode, 'full-access');
  assert.deepEqual(updated.settings.defaultModels, { codex: 'custom-codex', agy: 'custom-agy' });

  const cleared = await request('PATCH', 'settings', {
    defaultEffort: 'medium',
    permissionMode: 'workspace-write',
    defaultModels: { agy: null },
  });
  assert.equal(cleared.settings.defaultEffort, 'medium');
  assert.equal(cleared.settings.permissionMode, 'workspace-write');
  assert.deepEqual(cleared.settings.defaultModels, { codex: 'custom-codex' });

  await request('PATCH', 'settings', { defaultEffort: 'invalid' }, 400);
  await request('PATCH', 'settings', { permissionMode: 'root' }, 400);
  await request('PATCH', 'settings', { defaultModels: { unknown: 'x' } }, 400);
  assert.equal((await request('GET', 'settings')).settings.permissionMode, 'workspace-write');
});

test('adding a prerequisite to a completed Point invalidates it and blocks downstream readiness across all mutation paths', async t => {
  const { store, goalId, task, point, request } = apiFixture(t);
  const goalPath = 'goals/' + goalId;
  const ready = (includeStale = false) =>
    getReadyPoints(store.listPoints(goalId), store.listEdges(goalId), includeStale).map(p => p.id);

  // 1. POST /edges adding pending X -> done B stales B and done D, and blocks pending C.
  const b = point('Build'), c = point('Consume', b), d = point('Archive', b), x = point('ExtraCheck');
  store.updatePoint(b.id, { status: 'done', conclusion });
  store.updatePoint(d.id, { status: 'done', conclusion });
  assert.ok(ready().includes(c.id));

  const linked = await request('POST', goalPath + '/edges', { fromPointId: x.id, toPointId: b.id }, 201);
  assert.deepEqual(new Set(linked.staledPointIds), new Set([b.id, d.id]));
  assert.equal(store.getPoint(b.id)?.status, 'stale');
  assert.match(store.getPoint(b.id)?.staleReason ?? '', /ExtraCheck/);
  assert.equal(store.getPoint(d.id)?.status, 'stale');
  assert.equal(store.getPoint(c.id)?.status, 'pending');
  assert.deepEqual(ready(false), [x.id]);
  assert.deepEqual(ready(true), [x.id]);

  // 2. Even adding an already-done prerequisite Y -> done B2 marks B2 stale and blocks C2 until B2 recomputes.
  const b2 = point('Build2'), c2 = point('Consume2', b2), y = point('DonePrereq');
  store.updatePoint(b2.id, { status: 'done', conclusion });
  store.updatePoint(y.id, { status: 'done', conclusion });
  const patchRes = applyGraphPatch(store, goalId, [{ op: 'add_edge', fromPointId: y.id, toPointId: b2.id }]);
  assert.deepEqual(patchRes.staledPointIds, [b2.id]);
  assert.equal(store.getPoint(b2.id)?.status, 'stale');
  assert.ok(!ready(false).includes(c2.id));
  assert.ok(!ready(true).includes(c2.id));
  assert.ok(ready(true).includes(b2.id));

  // 3. POST /points with insertBefore on a done Point stales it, blocks its downstream, and rolls back cleanly on error.
  const b3 = point('Build3'), c3 = point('Consume3', b3);
  store.updatePoint(b3.id, { status: 'done', conclusion });
  await request('POST', goalPath + '/points', {
    taskId: task.id, title: 'BrokenInsert', prompt: 'Fail rollback', insertBefore: [b3.id, 'missing'],
  }, 400);
  assert.equal(store.getPoint(b3.id)?.status, 'done');

  const inserted = await request('POST', goalPath + '/points', {
    taskId: task.id, title: 'PreCheck', prompt: 'Run before Build3', insertBefore: [b3.id],
  }, 201);
  assert.equal(store.getPoint(b3.id)?.status, 'stale');
  assert.ok(!ready(false).includes(c3.id));
  assert.ok(!ready(true).includes(c3.id));
  assert.ok(ready(false).includes(inserted.point.id));

  // 4. Even after a prompt edit, adding a prerequisite must preserve the future gate.
  const gate = store.updatePoint(point('FutureGate').id, { status: 'needs_human' })!;
  await request('PATCH', 'points/' + gate.id, { prompt: 'Verify the release notes' });
  const beforeGate = point('BeforeGate');
  await request('POST', goalPath + '/edges', { fromPointId: beforeGate.id, toPointId: gate.id }, 201);
  assert.equal(store.getPoint(gate.id)?.status, 'needs_human');
});

test('long upstream conclusions never truncate the latest human decision in compiled context or previews', async t => {
  const { store, goal, task, point, request } = apiFixture(t);
  const longPrefix = 'Background audit analysis. '.repeat(260); // ~7,000 chars
  assert.ok(longPrefix.length > 6000);

  // 1. Answered gate on a Point with a long pre-existing conclusion & native session (card_and_read).
  const answered = point('GateWithLongReport');
  store.updatePointRuntime(answered.id, {
    status: 'needs_human', nativeSessionId: 'codex-upstream-1', sessionVersion: 1,
    pendingQuestion: { question: 'How many records?', options: ['10', '5'], askedAt: '2026-01-01T00:00:00Z' },
    conclusion: { ...conclusion, summary: longPrefix, source: 'agent_commit' },
  });
  const longDecision = 'FINAL_DECISION_START ' + 'Constraint detail. '.repeat(120) + 'LIMIT-FIVE-TAIL-TOKEN';
  assert.ok(longDecision.length > 2000);
  await request('POST', `points/${answered.id}/answer`, { answer: longDecision, rerunPoint: false });

  // 2. Manually edited long conclusion (human_edit without highlights).
  const manual = point('ManualLongEdit');
  store.updatePointRuntime(manual.id, {
    status: 'done', nativeSessionId: 'codex-upstream-2', sessionVersion: 1,
    conclusion: { ...conclusion, summary: longPrefix + '\n\nMANUAL-EDIT-TAIL-RULE', highlights: [], source: 'human_edit' },
  });

  // 3. Pure inline human Point (no session at all) with a long conclusion.
  const inline = point('InlineSpec');
  store.updatePoint(inline.id, {
    status: 'done',
    conclusion: { ...conclusion, summary: 'Spec start. '.repeat(100) + 'INLINE_SPEC_TAIL_RULE', source: 'human_edit' },
  });

  // 4. Ordinary agent conclusion (non-human_edit, card_and_read) stays compact at <= 400 chars.
  const agent = point('AgentLongReport');
  store.updatePointRuntime(agent.id, {
    status: 'done', nativeSessionId: 'codex-upstream-3', sessionVersion: 1,
    conclusion: { ...conclusion, summary: longPrefix + 'AGENT_TAIL_NOT_IN_L0', source: 'agent_commit' },
  });

  const consumer = point('Consumer', answered, manual, inline, agent);
  const plan = planPointContext({
    goal, task, point: consumer,
    allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
    previousRuns: [], apiUrl: 'http://127.0.0.1:4319', cliPath: '/bin/trifold.mjs', mode: 'fresh',
  });

  assert.ok(plan.compiledPrompt.includes('FINAL_DECISION_START'));
  assert.ok(plan.compiledPrompt.includes('LIMIT-FIVE-TAIL-TOKEN'));
  assert.ok(plan.compiledPrompt.includes('MANUAL-EDIT-TAIL-RULE'));
  assert.ok(plan.compiledPrompt.includes('INLINE_SPEC_TAIL_RULE'));
  assert.ok(!plan.compiledPrompt.includes('AGENT_TAIL_NOT_IN_L0'));

  const answeredPreview = plan.upstreams.find(u => u.pointId === answered.id)?.summaryPreview ?? '';
  const manualPreview = plan.upstreams.find(u => u.pointId === manual.id)?.summaryPreview ?? '';
  assert.ok(answeredPreview.includes('LIMIT-FIVE-TAIL-TOKEN'));
  assert.ok(manualPreview.includes('MANUAL-EDIT-TAIL-RULE'));
});

test('PATCH task validates title and trims fields; DELETE task stops points in that task before cascading', async t => {
  const { store, goalId, task, point, request, runner } = apiFixture(t);
  const a = point('InTask');
  store.updatePoint(a.id, { status: 'done', conclusion });

  await request('PATCH', `tasks/${task.id}`, { title: '   ' }, 400);
  await request('PATCH', `tasks/${task.id}`, { description: 123 }, 400);
  const updated = await request('PATCH', `tasks/${task.id}`, { title: '  Refined Task  ', description: '  New scope  ' });
  assert.equal(updated.task.title, 'Refined Task');
  assert.equal(updated.task.description, 'New scope');
  assert.deepEqual(updated.staledPointIds, [a.id]);

  const stopMock = t.mock.method(runner, 'stopPointRun', async () => null);
  await request('DELETE', `tasks/${task.id}`);
  assert.deepEqual(stopMock.mock.calls.map(c => c.arguments[0]), [a.id]);
  assert.equal(store.getTask(task.id), null);
  assert.equal(store.getPoint(a.id), null);
  assert.deepEqual(store.listTasks(goalId), []);
});

test('DELETE goal stops its runs and keeps the Goal if another run starts meanwhile', async t => {
  const { store, goalId, point, request, runner } = apiFixture(t);
  const ids = [point('A').id, point('B').id];
  const stopMock = t.mock.method(runner, 'stopPointRun', async () => null);
  const liveMock = t.mock.method(runner, 'getLiveRunIds', () => ['late']);
  store.updatePointRuntime(ids[1], { activeRunId: 'late' });
  await request('DELETE', `goals/${goalId}`, undefined, 409);
  assert.ok(store.getGoal(goalId));
  liveMock.mock.mockImplementation(() => []);
  await request('DELETE', `goals/${goalId}`);
  assert.deepEqual(stopMock.mock.calls.map(c => c.arguments[0]), [...ids, ...ids]);
  assert.equal(store.getGoal(goalId), null);
});

test('POST points accepts title-only or prompt-only briefs and rejects when both are blank', async t => {
  const { goalId, task, request } = apiFixture(t);
  await request('POST', `goals/${goalId}/points`, { taskId: task.id, title: '  ', prompt: '  ' }, 400);

  const titleOnly = await request('POST', `goals/${goalId}/points`, { taskId: task.id, title: 'Quick check' }, 201);
  assert.equal(titleOnly.point.title, 'Quick check');
  assert.equal(titleOnly.point.prompt, 'Quick check');

  const promptOnly = await request('POST', `goals/${goalId}/points`, {
    taskId: task.id,
    prompt: 'Investigate latency spike\nCompare p95 before and after.',
  }, 201);
  assert.equal(promptOnly.point.title, 'Investigate latency spike');
  assert.equal(promptOnly.point.prompt, 'Investigate latency spike\nCompare p95 before and after.');
});

function sshApiFixture(t: TestContext, script: string) {
  const setup = apiFixture(t);
  const { store } = setup;
  const bin = join(store.dataDir, 'ssh');
  const previous = process.env.TRIFOLD_SSH_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.TRIFOLD_SSH_BIN;
    else process.env.TRIFOLD_SSH_BIN = previous;
  });
  process.env.TRIFOLD_SSH_BIN = bin;
  writeFileSync(bin, '#!/bin/sh\n' + script, { mode: 0o755 });
  return setup;
}

test('SSH directory browsing lists only direct folders, quotes paths and bounds output', async t => {
  const { store, request } = sshApiFixture(t, `
if [ "$6" = "broken" ]; then printf 'private output'; exit 0; fi
test "$1 $2 $3 $4 $5 $6" = "-o BatchMode=yes -o ConnectTimeout=5 -- devbox" || exit 1
export HOME="$(dirname "$0")"
cd "$HOME" || exit 1
printf 'welcome\\n'
exec /bin/sh -c "$7"
`);
  const dir = "work '$(touch unexpected)";
  const root = join(store.dataDir, dir);
  mkdirSync(root);
  for (const name of ['repo one', "a'b", '.hidden', 'bad\nname']) mkdirSync(join(root, name));
  mkdirSync(join(root, 'repo one', 'nested'));
  writeFileSync(join(root, 'file'), '');
  const browse = (remoteCwd: string, status = 200, sshTarget = 'devbox') =>
    request('POST', 'system/ssh-directories', { sshTarget, remoteCwd }, status);
  await browse('~', 400, '-bad');
  await browse('bad\npath', 400);
  await browse('~/missing', 502);
  assert.doesNotMatch((await browse('~', 502, 'broken')).error, /private output/);
  const result = await browse('~/' + dir);
  assert.equal(result.path, root);
  assert.deepEqual(result.directories.sort(), ["a'b", 'repo one']);
  assert.equal(result.truncated, false);
  assert.equal(existsSync(join(store.dataDir, 'unexpected')), false);
  assert.deepEqual((await browse(join(root, 'repo one', 'nested'))).directories, []);
  for (let i = 0; i < 110; i++) mkdirSync(join(root, 'repo one', 'repo-' + i));
  const large = await browse(join(root, 'repo one'));
  assert.equal(large.directories.length, 100);
  assert.equal(large.truncated, true);
});

test('SSH connection test distinguishes a live master from settings without exposing SSH config', async t => {
  const { request } = sshApiFixture(t, `
case " $* " in
  *" -G "*)
    case "$*" in
      *unsupported*) exit 1 ;;
      *off*) echo "controlmaster false"; echo "controlpersist no" ;;
      *no-path*) echo "controlmaster auto"; echo "controlpersist 300" ;;
      *temporary*) echo "controlmaster auto"; echo "controlpath private-socket"; echo "controlpersist no" ;;
      *) echo "controlmaster auto"; echo "controlpath private-socket"; echo "controlpersist 300" ;;
    esac ;;
  *" -O check "*) case "$*" in *live*) exit 0 ;; *) exit 255 ;; esac ;;
  *unreachable*) echo 'Connection refused' >&2; exit 255 ;;
  *) echo /srv/repo ;;
esac
`);
  const probe = (sshTarget: string) => request('POST', 'system/test-ssh', { sshTarget, remoteCwd: '/srv/repo' });
  for (const [host, expected] of Object.entries({
    live: 'available', idle: 'configured', off: 'disabled', 'no-path': 'disabled',
    temporary: 'disabled', unsupported: 'unknown',
  })) {
    const result = await probe(host);
    assert.equal(result.ok, true);
    assert.equal(result.resolvedRemoteCwd, '/srv/repo');
    assert.equal(result.reuse, expected, host);
    assert.doesNotMatch(JSON.stringify(result), /private-socket/);
  }
  const failed = await probe('unreachable');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Connection refused/);
  assert.equal(failed.reuse, undefined);
});

test('switching a local Goal to SSH isolates the original checkout unless cwd is explicit', async t => {
  const { store, goalId, request } = apiFixture(t);
  const remote = { sshTarget: 'devbox', remoteCwd: '/repo' };
  const path = 'goals/' + goalId;
  const { goal } = await request('PATCH', path, { remote });
  assert.equal(goal.cwd, join(store.dataDir, 'remote-workspaces', goalId));
  assert.ok(existsSync(goal.cwd));
  const custom = join(store.dataDir, 'custom');
  await request('PATCH', path, { remote: null, cwd: store.dataDir });
  await request('PATCH', path, { remote, cwd: custom });
  const edited = await request('PATCH', path, { remote: { ...remote, remoteCwd: '/new' } });
  assert.equal(edited.goal.cwd, custom);
});

test('SSH execution example preserves the exact directory through both shells', async t => {
  const { store, request, point, goalId } = apiFixture(t);
  const remoteCwd = join(store.dataDir, "user's $USER \"project\"");
  mkdirSync(remoteCwd);
  await request('PATCH', 'goals/' + goalId, { remote: { sshTarget: 'devbox', remoteCwd } });
  const { compiledPrompt } = await request('GET', 'points/' + point('Check').id + '/context');
  const command = compiledPrompt.match(/ssh -o BatchMode=yes -- devbox .*?(?=\. Batch independent)/)?.[0];
  assert.ok(command);
  const result = execFileSync('sh', ['-c', 'ssh() { sh -c "$5"; }; ' + command.replace('<cmd>', 'pwd')], { encoding: 'utf8' });
  assert.equal(result.trim(), remoteCwd);
});

test('SSH resume overrides old workspace instructions after failure or a human decision', async t => {
  const { store, goalId, request, point } = apiFixture(t);
  const p = point('Check');
  const path = 'points/' + p.id;
  const remote = { sshTarget: 'devbox', remoteCwd: '/repo' };
  await request('PATCH', 'goals/' + goalId, { remote });
  store.updatePointRuntime(p.id, { status: 'failed', nativeSessionId: 'thread', sessionVersion: p.version });
  await request('PATCH', 'goals/' + goalId, { remote: null, cwd: store.dataDir });
  assert.equal(store.getPoint(p.id)?.status, 'failed');
  const local = await request('GET', path + '/context?mode=resume');
  assert.match(local.compiledPrompt, /Remote SSH target: none/);
  store.updatePointRuntime(p.id, { status: 'needs_human' });
  await request('PATCH', 'goals/' + goalId, { remote });
  await request('POST', path + '/answer', { answer: 'Continue' });
  const resumed = await request('GET', path + '/context?mode=resume');
  assert.match(resumed.compiledPrompt, /Remote SSH target: devbox/);
  assert.match(resumed.compiledPrompt, /Remote working directory: \/repo/);
});

test('remote SSH Goal validates inputs, allocates isolated scratch cwd, propagates staleness, and updates context', async t => {
  const { store, request } = apiFixture(t, {
    testSsh: async (remote) => ({
      ok: true,
      sshTarget: remote.sshTarget,
      remoteCwd: remote.remoteCwd,
      resolvedRemoteCwd: '/srv/app',
      latencyMs: 12,
    }),
  });

  await request('POST', 'system/test-ssh', { sshTarget: '-oProxyCommand=bad', remoteCwd: '/srv/app' }, 400);
  await request('POST', 'system/test-ssh', { sshTarget: 'dev box', remoteCwd: '/srv/app' }, 400);
  await request('POST', 'system/test-ssh', { sshTarget: 'devbox', remoteCwd: '/srv/app\nrm -rf /' }, 400);
  const tested = await request('POST', 'system/test-ssh', { sshTarget: 'devbox', remoteCwd: '~/app' }, 200);
  assert.equal(tested.ok, true);
  assert.equal(tested.resolvedRemoteCwd, '/srv/app');

  await request('POST', 'goals', { title: 'Bad SSH', remote: { sshTarget: '-bad', remoteCwd: '/srv' } }, 400);

  const created = await request('POST', 'goals', {
    title: 'Remote Linux Work',
    remote: { sshTarget: 'devbox', remoteCwd: '~/repo/app' },
  }, 201);
  const remoteGoal = created.goal;
  assert.deepEqual(remoteGoal.remote, { sshTarget: 'devbox', remoteCwd: '~/repo/app' });
  assert.ok(remoteGoal.cwd.startsWith(join(store.dataDir, 'remote-workspaces', remoteGoal.id)));
  assert.ok(existsSync(remoteGoal.cwd));

  const task = store.listTasks(remoteGoal.id)[0];
  const p = store.createPoint({ goalId: remoteGoal.id, taskId: task.id, title: 'Inspect', prompt: 'Check logs' }).point;
  const freshPlan = planPointContext({
    goal: remoteGoal, task, point: p, allPoints: [p], edges: [], previousRuns: [],
    apiUrl: 'http://127.0.0.1:4319', cliPath: '/bin/trifold.mjs', mode: 'fresh',
  });
  assert.ok(freshPlan.compiledPrompt.includes('Remote SSH target: devbox'));
  assert.ok(freshPlan.compiledPrompt.includes('Remote working directory: ~/repo/app'));
  assert.match(freshPlan.compiledPrompt, /cd -- ~\/.*repo\/app.* && <cmd>/);
  assert.match(freshPlan.compiledPrompt, /batch independent read-only/i);

  store.updatePointRuntime(p.id, { status: 'done', conclusion, nativeSessionId: 'native-ssh-1', sessionVersion: 1 });
  const patched = await request('PATCH', `goals/${remoteGoal.id}`, {
    remote: { sshTarget: 'prodbox', remoteCwd: '/opt/app' },
  });
  assert.deepEqual(patched.staledPointIds, [p.id]);
  const updatedPoint = store.getPoint(p.id)!;
  const resumedPlan = planPointContext({
    goal: patched.goal, task, point: updatedPoint, allPoints: [updatedPoint], edges: [], previousRuns: [],
    apiUrl: 'http://127.0.0.1:4319', cliPath: '/bin/trifold.mjs', mode: 'resume',
  });
  assert.ok(resumedPlan.compiledPrompt.includes('Remote SSH target: prodbox'));
  assert.ok(resumedPlan.compiledPrompt.includes('Remote working directory: /opt/app'));

  store.updatePointRuntime(p.id, { status: 'done', conclusion, staleReason: null, nativeSessionId: 'native-ssh-1', sessionVersion: 2 });
  const backToLocal = await request('PATCH', `goals/${remoteGoal.id}`, { remote: null, cwd: store.dataDir });
  assert.equal(backToLocal.goal.remote, null);
  assert.deepEqual(backToLocal.staledPointIds, [p.id]);
  const localPoint = store.getPoint(p.id)!;
  const localResume = planPointContext({
    goal: backToLocal.goal, task, point: localPoint, allPoints: [localPoint], edges: [], previousRuns: [],
    apiUrl: 'http://127.0.0.1:4319', cliPath: '/bin/trifold.mjs', mode: 'resume',
  });
  assert.ok(localResume.compiledPrompt.includes('Remote SSH target: none (local workspace)'));

  // listSshHosts resolves Include files and skips wildcard/Match entries
  const sshHome = mkdtempSync(join(tmpdir(), 'trifold-ssh-cfg-'));
  t.after(() => rmSync(sshHome, { recursive: true, force: true }));
  mkdirSync(join(sshHome, '.ssh', 'config.d'), { recursive: true });
  appendFileSync(join(sshHome, '.ssh', 'config'), [
    'Include config.d/*',
    'Host *',
    '  ServerAliveInterval 30',
    'Host devbox *.internal',
    '  HostName 10.0.0.5',
    '  User ubuntu',
    'Match host prod-*',
    '  User ignored',
  ].join('\n'));
  appendFileSync(join(sshHome, '.ssh', 'config.d', 'gpu.conf'), [
    'Host gpu-01',
    '  HostName 10.0.1.8',
    '  User ml',
  ].join('\n'));
  assert.deepEqual(listSshHosts({ homeDir: sshHome }), [
    { alias: 'gpu-01', hostName: '10.0.1.8', user: 'ml' },
    { alias: 'devbox', hostName: '10.0.0.5', user: 'ubuntu' },
  ]);
});

test('Task archive migrates old rows once and persists a boolean on reopen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'task-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const initial = new TrifoldStore(dir);
  const goalId = initial.createGoal({ title: 'History', cwd: dir }).id;
  const { id } = initial.createTask({ goalId, title: 'Old' });
  initial.close();
  const legacy = new DatabaseSync(join(dir, 'trifold.sqlite'));
  legacy.exec('ALTER TABLE tasks DROP COLUMN archived');
  legacy.close();
  const upgraded = new TrifoldStore(dir);
  assert.equal(upgraded.getTask(id)?.archived, false);
  upgraded.updateTask(id, { archived: true });
  upgraded.close();
  const reopened = new TrifoldStore(dir);
  try {
    assert.equal(reopened.listTasks(goalId)[0].archived, true);
  } finally {
    reopened.close();
  }
});

test('Task archive preserves edges and history on Goal edits, not on explicit input edits', async t => {
  const { store, goalId, task, point, request } = apiFixture(t);
  const source = point('History');
  const active = store.createTask({ goalId, title: 'Active' });
  const { point: consumer } = store.createPoint({
    goalId, taskId: active.id, title: 'Consumer', prompt: 'Read', dependsOn: [source.id],
  });
  for (const p of [source, consumer]) store.updatePoint(p.id, { status: 'done', conclusion });
  const path = 'tasks/' + task.id;
  for (const archived of [null, 1, 'false']) await request('PATCH', path, { archived, title: 'invalid' }, 400);
  assert.deepEqual(store.getTask(task.id), task);
  const result = await request('PATCH', path, { archived: true });
  assert.equal(result.task.archived, true);
  assert.deepEqual(result.staledPointIds, []);
  assert.equal(store.listEdges(goalId).length, 1);
  const edit = await request('PATCH', 'goals/' + goalId, { description: 'New brief' });
  assert.deepEqual(edit.staledPointIds, [consumer.id]);
  assert.equal(store.getPoint(source.id)?.status, 'done');
  store.updatePoint(consumer.id, { status: 'done' });
  await request('PATCH', 'points/' + source.id, { conclusion: { ...conclusion, summary: 'Updated' } });
  assert.equal(store.getPoint(consumer.id)?.status, 'stale');
  await request('PATCH', 'goals/' + goalId, { description: 'Another brief', cwd: tmpdir() });
  assert.equal(store.getPoint(source.id)?.status, 'stale');
  assert.equal((await request('PATCH', path, { archived: false })).task.archived, false);
});

test('Task archive leaves space left of each consumer for archived inputs without hiding active edges', t => {
  const { store, goalId, task, point } = fixture(t);
  const a = point('History A'), b = point('History B');
  store.updateTask(task.id, { archived: true });
  const taskId = store.createTask({ goalId, title: 'Active' }).id;
  const add = (...dependsOn: string[]) => store.createPoint({
    goalId, taskId, title: 'Consumer', prompt: 'Read', dependsOn,
  }).point;
  const first = add(a.id), next = add(first.id, a.id, b.id);
  const edges = store.listEdges(goalId);
  const { activeTasks, activePoints, archivedInputs } = projectTasks(store.listTasks(goalId), store.listPoints(goalId), edges);
  assert.deepEqual(archivedInputs.get(first.id), [a]);
  assert.deepEqual(new Set(archivedInputs.get(next.id)), new Set([a, b]));
  const layout = computeGraphLayout(activeTasks, activePoints, edges, [], archivedInputs);
  const left = layout.nodesById.get(first.id)!, right = layout.nodesById.get(next.id)!;
  assert.equal(layout.edges.length, 1);
  assert.ok(left.x - layout.lanes[0].x >= 120, 'single input badge fits inside the lane');
  assert.ok(right.x - (left.x + left.width) >= 220, 'input selector clears the preceding card');
  assert.ok(right.x + right.width <= layout.lanes[0].x + layout.lanes[0].width);
});

test('an archived Task still surfaces worker questions but not planned gates in status', async t => {
  const { store, goalId, task, point, run, request } = apiFixture(t);
  const worker = point('Working');
  store.updatePoint(point('Planned').id, { status: 'needs_human' });
  const current = run(worker);
  store.updatePointRuntime(worker.id, { activeRunId: current.id, status: 'running' });
  await request('PATCH', 'tasks/' + task.id, { archived: true });
  await request('POST', 'points/' + worker.id + '/agent/ask-human', { question: 'Deploy?', runId: current.id });
  const { questions, state } = await request('GET', 'goals/' + goalId + '/status');
  assert.equal(state, 'needs_human');
  assert.deepEqual(questions.map((p: Point) => p.id), [worker.id]);
});

test('a new Task description invalidates the question ID of a planned gate', async t => {
  const { store, goalId, task, point, request } = apiFixture(t);
  const gate = point('Deploy?');
  store.updatePoint(gate.id, { status: 'needs_human' });
  const status = () => request('GET', 'goals/' + goalId + '/status');
  const old = (await status()).questions[0].questionId;
  await request('PATCH', 'tasks/' + task.id, { description: 'Production instead of staging' });
  const answer = (questionId: string, code: number) =>
    request('POST', 'points/' + gate.id + '/answer', { answer: 'Proceed', questionId }, code);
  await answer(old, 409);
  const latest = (await status()).questions[0].questionId;
  assert.equal(store.getGoalGraphSnapshot(goalId, [])!.points[0].questionId, latest);
  await answer(latest, 200);
});

test('Task archive never stops an active Run or changes its snapshot', async t => {
  const { store, task, point, run, request } = apiFixture(t);
  const p = point('Working');
  const current = run(p);
  store.updatePointRuntime(p.id, { activeRunId: current.id, status: 'running' });
  const before = store.getPoint(p.id);
  await request('PATCH', 'tasks/' + task.id, { archived: true });
  assert.equal(store.getTask(task.id)?.archived, true);
  assert.deepEqual(store.getPoint(p.id), before);
  assert.deepEqual(store.getRun(current.id), current);
  await request('POST', 'points/' + p.id + '/agent/commit', { runId: current.id, summary: 'Ready' });
  assert.equal(store.getPoint(p.id)?.status, 'done');
});

test('Task archive keeps implicit destinations visible without overriding explicit choices', async t => {
  const { store, goalId, task, request } = apiFixture(t);
  store.updateTask(task.id, { archived: true });
  const path = 'goals/' + goalId + '/points';
  const draft = { title: 'Next', prompt: 'Continue' };
  const { point: first } = await request('POST', path, draft, 201);
  assert.equal(store.getTask(first.taskId)?.archived, false);
  const { point: explicit } = await request('POST', path, { ...draft, taskId: task.id }, 201);
  assert.equal(explicit.taskId, task.id);
  const moved = await request('POST', 'points/' + explicit.id + '/move', { targetGoalId: goalId });
  assert.equal(moved.point.taskId, first.taskId);
  assert.equal(store.listTasks(goalId).length, 2);
});

test('archived native inputs pass on a revised Goal brief without reopening the Task', async t => {
  const { store, goalId, task, point, request } = apiFixture(t);
  const a = point('History');
  store.updatePointRuntime(a.id, { status: 'done', conclusion, nativeSessionId: 'fixture-archived', sessionVersion: 1 });
  store.updateTask(task.id, { archived: true });
  const taskId = store.createTask({ goalId, title: 'Active' }).id;
  const b = store.createPoint({ goalId, taskId, title: 'Next', prompt: 'Build', dependsOn: [a.id] }).point;
  await request('PATCH', 'goals/' + goalId, { description: 'Use the revised brief' });
  assert.equal(store.getPoint(a.id)?.status, 'done');
  const plan = await request('GET', 'points/' + b.id + '/context');
  assert.equal(plan.sessionStrategy, 'fork_upstream');
  assert.match(plan.compiledPrompt, /Use the revised brief/);
});

test('operator gates reject early, replayed, moved and outdated decisions', async t => {
  const { store, goalId, point, request, run } = apiFixture(t);
  const input = point('Input'), gate = point('Choice', input);
  const path = 'points/' + gate.id;
  const status = () => request('GET', 'goals/' + goalId + '/status');
  const answer = { answer: 'Yes' };
  await request('POST', path + '/answer', answer, 409);
  store.updatePoint(gate.id, { status: 'needs_human' });
  await request('POST', path + '/answer', answer, 409);
  await request('POST', path + '/run', { refuseNeedsHuman: false }, 409);
  assert.deepEqual((await status()).questions, []);
  store.updatePoint(input.id, { status: 'done' });
  const questionId = (await status()).questions[0].questionId;
  assert.ok(questionId);
  store.updatePoint(input.id, { bumpVersion: true });
  await request('POST', path + '/answer', { ...answer, questionId }, 409);
  const standalone = point('Standalone');
  store.updatePoint(standalone.id, { status: 'needs_human' });
  const beforeMove = (await status()).questions.find((q: Point) => q.id === standalone.id).questionId;
  const movedTask = store.createTask({ goalId, title: 'Other task' });
  store.movePoint(standalone.id, { targetTaskId: movedTask.id });
  await request('POST', 'points/' + standalone.id + '/answer', { ...answer, questionId: beforeMove }, 409);
  const beforeBrief = (await status()).questions.find((q: Point) => q.id === standalone.id).questionId;
  await request('PATCH', 'goals/' + goalId, { description: 'Different instructions' });
  await request('POST', 'points/' + standalone.id + '/answer', { ...answer, questionId: beforeBrief }, 409);
  const other = store.createGoal({ title: 'Other' });
  store.movePoint(standalone.id, { targetGoalId: other.id });
  await request('POST', 'points/' + standalone.id + '/answer', { ...answer, questionId: beforeMove }, 409);
  const second = point('Review', input);
  const r = run(second);
  store.updateRun(r.id, { status: 'done' });
  store.updatePointRuntime(second.id, { lastRunId: r.id, status: 'needs_human',
    pendingQuestion: { askedAt: r.startedAt, question: 'OK?', options: [], runId: r.id } });
  const beforeEdit = (await status()).questions.find((q: Point) => q.id === second.id).questionId;
  store.updatePoint(input.id, { bumpVersion: true, prompt: 'Changed' });
  await request('POST', 'points/' + second.id + '/answer', { ...answer, questionId: beforeEdit }, 409);
  await request('PATCH', 'goals/' + goalId, { description: 'Changed again' });
  assert.equal(store.getPoint(second.id)?.status, 'needs_human');
  const planned = point('Plan');
  store.updatePointRuntime(planned.id, { lastRunId: run(planned).id });
  await request('PATCH', 'points/' + planned.id, { status: 'needs_human', prompt: 'Edited',
    pendingQuestion: { question: 'Plan?', askedAt: '', options: [] } });
  await request('POST', 'points/' + planned.id + '/answer', answer);
});

test('operator CLI covers editing, effort, settings, guarded deletion and worker restrictions', async t => {
  const { store, goalId, task, point, handle, runner, request } = apiFixture(t);
  t.mock.method(runner, 'detectHarnesses', async () => []);
  const env = { TRIFOLD_API_URL: await serveApi(t, handle), TRIFOLD_GOAL_ID: goalId };
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    ['bin/trifold.mjs', ...args, ...(args[0] === 'spawn-point' ? [] : ['--json'])], { env })).stdout);
  const { point: p } = await cli('spawn-point', '--task', task.id, '--title', 'Start', '--prompt', 'Start', '--effort', 'low');
  assert.equal(p.effort, 'low');
  const other = (await cli('create-goal', '--title', 'Other', '--cwd', store.dataDir)).goal;
  const file = join(store.dataDir, 'ops.json');
  writeFileSync(file, JSON.stringify([
    { op: 'create_point', title: 'Next', prompt: 'Next', taskId: task.id, dependsOn: [p.id], effort: 'low' },
  ]));
  const { points: [{ id }] } = await cli('apply', '--goal', goalId, '--file', file);
  assert.equal(store.getPoint(id)?.effort, 'low');
  await cli('edit', id, '--effort', 'medium');
  const { point: fork } = await cli('fork', id);
  assert.equal(fork.effort, 'medium');
  await cli('unlink', p.id, fork.id);
  await cli('move', fork.id, '--goal', other.id);
  assert.equal(store.getPoint(fork.id)?.goalId, other.id);
  await request('PATCH', 'points/' + id, { effort: 'unknown' }, 400);
  assert.equal((await request('PATCH', 'points/' + id, { harness: 'cursor', effort: 'low' })).point.effort, 'low');
  await request('PATCH', 'points/' + id, { harness: 'codex' });
  assert.equal((await cli('edit', id, '--harness', 'cursor')).point.effort, null);
  assert.equal((await cli('settings', '--effort', 'medium')).settings.defaultEffort, 'medium');
  await assert.rejects(cli('delete', task.id), { code: 3 });
  store.updatePointRuntime(p.id, { activeRunId: 'r_busy', status: 'running' });
  for (const target of [p.id, task.id, goalId]) {
    await request('DELETE', (target === p.id ? 'points/' : target === task.id ? 'tasks/' : 'goals/') + target + '?refuseLive=true', {}, 409);
  }
  assert.equal(store.getPoint(p.id)?.activeRunId, 'r_busy');
  await cli('delete', id, '--yes');
  assert.equal(store.getPoint(id), null);
  await assert.rejects(promisify(execFile)(process.execPath, ['bin/trifold.mjs', 'auto', 'on', '--yes'],
    { env: { ...env, TRIFOLD_POINT_ID: p.id } }), /operator/i);
  assert.equal(store.getGoal(goalId)?.autoAdvance, false);
});

test('a Point keeps its own effort through the API, patches, forks and migration', async t => {
  const { store, goalId, task, request } = apiFixture(t);
  const { point } = await request('POST', `goals/${goalId}/points`, { taskId: task.id, title: 'A', effort: 'low' }, 201);
  assert.equal(point.effort, 'low');
  await request('POST', `goals/${goalId}/points`, { taskId: task.id, title: 'B', effort: 'huge' }, 400);
  await request('PATCH', `points/${point.id}`, { effort: 'huge' }, 400);
  assert.equal((await request('PATCH', `points/${point.id}`, { title: 'A2' })).point.effort, 'low');
  assert.equal(forkPoint(store, point.id).point.effort, 'low');
  applyGraphPatch(store, goalId, [{ op: 'update_point', pointId: point.id, effort: 'max' }]);
  assert.deepEqual([store.getPoint(point.id)?.effort, store.getPoint(point.id)?.version], ['max', point.version]);
  assert.equal(graphPatchProblem([{ op: 'update_point', pointId: point.id, effort: null }]), null);
  assert.match(graphPatchProblem([{ op: 'update_point', pointId: point.id, effort: 'huge' }])!, /operation 1: effort must be one of off, none, /);
  assert.equal((await request('PATCH', `points/${point.id}`, { effort: null })).point.effort, null);

  const dir = mkdtempSync(join(tmpdir(), 'trifold-effort-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new TrifoldStore(dir);
  const goal = old.createGoal({ title: 'Old', cwd: dir });
  const id = old.createPoint({ goalId: goal.id, taskId: old.createTask({ goalId: goal.id, title: 'T' }).id, title: 'P', prompt: 'P' }).point.id;
  old.close();
  const db = new DatabaseSync(join(dir, 'trifold.sqlite'));
  db.exec('ALTER TABLE points DROP COLUMN effort');
  db.close();
  const migrated = new TrifoldStore(dir);
  assert.equal(migrated.getPoint(id)?.effort, null);
  assert.equal(migrated.updatePoint(id, { effort: 'high' })?.effort, 'high');
  migrated.close();
});

test('the model and effort of a run come from the run, the Point, the settings, then the CLI', () => {
  const status = (kind: HarnessKind, more: Partial<HarnessStatus>): HarnessStatus => ({
    kind, available: true, binaryPath: null, version: null, defaultModel: '', defaultEffort: 'none', efforts: [], models: [], ...more,
  });
  const none = { defaultModels: {}, defaultEfforts: {} };
  const codex = status('codex', {
    currentModel: 'big', currentEffort: 'medium',
    modelEfforts: { big: ['low', 'medium', 'high'], small: ['high', 'max'], long: ['low', 'medium', 'high', 'max', 'persistent'], plain: [] },
  });
  const pick = (...args: Parameters<typeof resolveModelChoice>) => {
    const { model, effort } = resolveModelChoice(...args);
    return [model, effort];
  };
  const settings = { defaultModels: { codex: 'small' }, defaultEfforts: { codex: 'max' as const } };
  const point = { harness: 'codex' as const, model: null, effort: 'low' as const };
  assert.deepEqual(pick('codex', codex, none), ['big', 'medium']);
  assert.deepEqual(pick('codex', codex, settings), ['small', 'max']);
  assert.deepEqual(pick('codex', codex, settings, point), ['small', 'high'], 'below the lowest level, use the lowest');
  assert.deepEqual(pick('codex', codex, settings, { ...point, model: 'big', effort: 'max' }), ['big', 'high'], 'missing level, next lower');
  assert.deepEqual(pick('codex', codex, settings, point, { model: 'big' }), ['big', 'low'], 'each field on its own');
  assert.deepEqual(pick('codex', codex, settings, { ...point, harness: 'claude' }), ['small', 'max'], 'another harness');
  assert.deepEqual(pick('codex', codex, settings, { ...point, model: 'default' }), ['big', 'low'], 'an older default is the CLI choice');
  assert.deepEqual(resolveModelChoice('codex', codex, none, null, { model: 'plain' }), { model: 'plain', effort: null, efforts: [] });
  assert.deepEqual(resolveModelChoice('codex', codex, none, null, { model: 'unlisted' }), { model: 'unlisted', effort: 'medium', efforts: null });
  assert.deepEqual(pick('codex', codex, { defaultModels: { codex: 'long' }, defaultEfforts: { codex: 'persistent' } }), ['long', 'persistent']);
  assert.deepEqual(pick('codex', codex, { defaultModels: { codex: 'small' }, defaultEfforts: { codex: 'persistent' } }), ['small', 'max'], 'persistent downgrades on models without it');
  assert.deepEqual(pick('codex', codex, { defaultModels: { codex: 'unlisted' }, defaultEfforts: { codex: 'persistent' } }), ['unlisted', 'xhigh'], 'persistent only where it is known');
  assert.deepEqual(pick('claude', undefined, { defaultModels: {}, defaultEfforts: { claude: 'persistent' } }), [null, 'max'], 'unknown harness models never receive persistent');
  assert.deepEqual(pick('codex', { ...codex, currentModel: 'long', currentEffort: 'persistent' }, none), ['long', 'persistent'], 'follows Codex CLI persistent config');
  assert.deepEqual(resolveModelChoice('claude', undefined, none), { model: null, effort: 'high', efforts: null });

  const cursor = status('cursor', {
    currentModel: CURSOR_AUTO, modelEfforts: { [CURSOR_AUTO]: [], one: ['none', 'low', 'high'] }, modelDefaultEfforts: { one: 'low' },
  });
  assert.deepEqual(pick('cursor', cursor, none), [CURSOR_AUTO, null]);
  assert.deepEqual(pick('cursor', cursor, none, null, { model: 'one' }), ['one', 'low']);
  assert.deepEqual(pick('cursor', cursor, none, null, { model: 'one', effort: 'none' }), ['one', 'none'], 'none is a level here');
  assert.deepEqual(pick('cursor', { ...cursor, currentModel: 'two', currentEffort: 'high' }, none, null, { model: 'one' }), ['one', 'low']);
  assert.deepEqual(pick('cursor', { ...cursor, currentModel: 'one' }, { defaultModels: { cursor: CURSOR_AUTO }, defaultEfforts: {} }),
    [CURSOR_AUTO, null], 'Auto is a choice of its own');
  assert.deepEqual(pick('cursor', cursor, none, null, { model: 'one-high-odd', effort: 'low' }), ['one-high-odd', null]);

  const agy = status('agy', { modelEfforts: { base: ['low', 'medium', 'high'], 'solo-max': [] } });
  const old = { defaultModels: { agy: 'base-medium' }, defaultEfforts: {} };
  assert.deepEqual(pick('agy', agy, old), ['base', 'medium']);
  assert.deepEqual(pick('agy', agy, { ...old, defaultEfforts: { agy: 'high' } }), ['base', 'high']);
  assert.deepEqual(pick('agy', agy, old, { harness: 'agy', model: 'base-low', effort: null }), ['base', 'low']);
  assert.deepEqual(pick('agy', agy, old, null, { model: 'solo-max' }), ['solo-max', null], 'a listed name is not split');
  assert.deepEqual(pick('agy', undefined, old), ['base-medium', 'medium'], 'without the list the name stays whole');

  assert.deepEqual(effortForAll('xhigh', [codex, cursor, agy, status('dsh', {
    currentModel: 'deep', modelEfforts: { deep: ['off', 'low', 'high', 'max'] },
  })], none), { agy: 'xhigh', claude: 'xhigh', codex: 'high', dsh: 'high' });
  assert.equal(effortForAll('max', [codex], { defaultModels: { codex: 'long' } }).codex, 'max', 'bulk max never jumps to persistent');
});

test('effort settings are kept per harness and set all at once', async t => {
  const { store, runner, request } = apiFixture(t);
  t.mock.method(runner, 'detectHarnesses', async () => [
    { kind: 'cursor', currentModel: CURSOR_AUTO, modelEfforts: { [CURSOR_AUTO]: [], one: ['low', 'high'] } },
    { kind: 'dsh', currentModel: 'deep', modelEfforts: { deep: ['off', 'low', 'high', 'max'] } },
  ] as unknown as HarnessStatus[]);
  const patch = async (body: object, status?: number) => (await request('PATCH', 'settings', body, status)).settings;
  assert.deepEqual(store.getSettings().defaultEfforts, {}, 'a level nobody set is not a setting');
  assert.deepEqual((await patch({ defaultEfforts: { dsh: 'off' } })).defaultEfforts, { dsh: 'off' });
  const all = { agy: 'medium', claude: 'medium', codex: 'medium', cursor: 'medium', dsh: 'medium' };
  assert.deepEqual((await patch({ defaultEffort: 'medium' })).defaultEfforts, all);
  assert.deepEqual((await patch({ defaultEfforts: { codex: 'max', agy: null } })).defaultEfforts,
    { claude: 'medium', codex: 'max', cursor: 'medium', dsh: 'medium' }, 'a cleared harness does not fall back to the last level for all');
  assert.deepEqual((await patch({ defaultEffort: 'xhigh', defaultEfforts: { dsh: 'off' } })).defaultEfforts,
    { agy: 'xhigh', claude: 'xhigh', codex: 'xhigh', cursor: 'xhigh', dsh: 'off' }, 'one named in the same request wins');
  assert.deepEqual((await patch({ defaultEfforts: { codex: 'persistent' } })).defaultEfforts,
    { agy: 'xhigh', claude: 'xhigh', codex: 'persistent', cursor: 'xhigh', dsh: 'off' });
  const before = store.getSettings();
  await patch({ defaultEffort: 'off' }, 400);
  await patch({ defaultEffort: 'persistent' }, 400);
  for (const defaultEfforts of [[], 'low', { codex: 'huge' }, { unknown: 'low' }]) await patch({ defaultHarness: 'agy', defaultEfforts }, 400);
  assert.throws(() => store.updateSettings({ defaultHarness: 'agy', defaultEfforts: { codex: 'huge' as 'low' } }));
  assert.deepEqual(store.getSettings(), before);
});

test('setting the effort before or after the model gives the same result', async t => {
  const { goalId, task, runner, request } = apiFixture(t);
  const statuses = [
    { kind: 'cursor', currentModel: CURSOR_AUTO, modelEfforts: { [CURSOR_AUTO]: [], one: ['low', 'medium', 'high'] }, modelDefaultEfforts: { one: 'high' } },
    { kind: 'agy', currentModel: 'short', modelEfforts: { short: ['low', 'high'], long: ['low', 'high', 'xhigh'] } },
  ] as unknown as HarnessStatus[];
  t.mock.method(runner, 'detectHarnesses', async () => statuses);
  for (const [kind, start, model, effort] of [['cursor', CURSOR_AUTO, 'one', 'medium'], ['agy', 'short', 'long', 'xhigh']] as const) {
    const status = statuses.find(s => s.kind === kind);
    const setModel = { defaultModels: { [kind]: model } };
    for (const setEffort of [{ defaultEffort: effort }, { defaultEfforts: { [kind]: effort } }]) {
      for (const steps of [[setEffort, setModel], [setModel, setEffort]]) {
        await request('PATCH', 'settings', { defaultModels: { [kind]: start }, defaultEfforts: { [kind]: null } });
        let settings;
        for (const step of steps) ({ settings } = await request('PATCH', 'settings', step));
        assert.deepEqual(resolveModelChoice(kind, status, settings), { model, effort, efforts: status!.modelEfforts![model] }, JSON.stringify(steps));
      }
    }
    for (const steps of [[{ effort }, { model }], [{ model }, { effort }]]) {
      let { point } = await request('POST', `goals/${goalId}/points`, { taskId: task.id, title: kind, harness: kind, model: start }, 201);
      for (const step of steps) ({ point } = await request('PATCH', 'points/' + point.id, step));
      assert.equal(resolveModelChoice(kind, status, undefined, point).effort, effort, JSON.stringify(steps));
    }
  }
});

test('a database from before per-harness effort keeps what its runs really used', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-model-effort-'));
  const old = new TrifoldStore(dir);
  const goal = old.createGoal({ title: 'Old', cwd: dir });
  const taskId = old.createTask({ goalId: goal.id, title: 'T' }).id;
  const point = (model: string | null, effort: ReasoningEffort | null, harness: HarnessKind = 'agy') =>
    old.createPoint({ goalId: goal.id, taskId, title: 'P', prompt: 'P', harness, model, effort }).point.id;
  const [suffixed, plain, codex] = [point('base-low', 'high'), point('base', 'high'), point('base-low', 'high', 'codex')];
  const [inherits, other, neither] = [point(null, 'high'), point('other', null), point(null, null)];
  const run = old.createRun({ pointId: codex, goalId: goal.id, harness: 'codex', model: 'default', mode: 'fresh', eventsPath: 'e', compiledPrompt: '' });
  old.close();
  const edit = (sql: string) => {
    const db = new DatabaseSync(join(dir, 'trifold.sqlite'));
    db.exec(sql);
    db.close();
  };
  edit(`ALTER TABLE points DROP COLUMN effortIgnored; ALTER TABLE runs DROP COLUMN effort;
    INSERT INTO settings VALUES ('defaultEffort', 'xhigh', ''), ('defaultModels', '{"agy":"base-medium"}', '')`);

  let store = new TrifoldStore(dir);
  t.after(() => {
    // Windows cannot remove a database that is still open.
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(store.getSettings().defaultEfforts, { claude: 'xhigh', codex: 'xhigh' }, 'the AGY model name had its own');
  assert.deepEqual([suffixed, plain, codex].map(id => store.getPoint(id)!.effort), [null, 'high', 'high']);
  assert.equal(store.getPoint(suffixed)!.model, 'base-low');
  assert.deepEqual([store.getRun(run.id)!.model, store.getRun(run.id)!.effort], ['default', null]);
  assert.equal(store.updateRun(run.id, { model: 'seen', effort: 'low' })?.effort, 'low');
  assert.equal(store.updatePoint(suffixed, { title: 'Renamed' })!.effort, null);
  assert.equal(store.updatePoint(suffixed, { effort: 'high' })!.effort, 'high', 'an effort set now takes effect');
  store.updateSettings({ defaultEfforts: { claude: 'low' } });
  store.close();
  store = new TrifoldStore(dir);
  assert.equal(store.getPoint(suffixed)!.effort, 'high');
  assert.deepEqual(store.getSettings().defaultEfforts, { claude: 'low', codex: 'xhigh' });
  // AGY as before: its name's effort is for that model only, and won over the Point's own.
  const agy = { kind: 'agy', modelEfforts: { base: ['low', 'medium', 'high', 'xhigh'], other: ['low', 'high', 'xhigh'] } } as unknown as HarnessStatus;
  const used = (id: string) => { const { model, effort } = resolveModelChoice('agy', agy, store.getSettings(), store.getPoint(id)); return [model, effort]; };
  assert.deepEqual([used(inherits), used(other), used(neither)], [['base', 'medium'], ['other', 'xhigh'], ['base', 'medium']]);
  store.updatePoint(inherits, { effort: 'low' });
  store.updateSettings({ defaultEfforts: { agy: 'high' } });
  assert.deepEqual([used(inherits), used(other), used(neither)], [['base', 'low'], ['other', 'high'], ['base', 'high']]);
  store.close();
  edit("DELETE FROM settings WHERE key IN ('defaultEffort', 'defaultEfforts')");
  store = new TrifoldStore(dir);
  assert.deepEqual(store.getSettings().defaultEfforts, {}, 'the built-in high is not a level anyone set');
});

test('POST /api/server/reload returns 501 without supervision, drains synchronously when supervised, and refuses shutdown', async t => {
  const { request, runner, store, eventBus } = apiFixture(t);
  const unsupervised = await request('GET', 'health');
  assert.equal(unsupervised.reloadable, false);
  assert.equal(unsupervised.reloading, false);
  assert.equal(unsupervised.generation, undefined);
  const notSupported = await request('POST', 'server/reload', {}, 501);
  assert.match(notSupported.error, /--supervised/);

  let requested = 0;
  let lastError: string | null = 'previous error';
  const supervisedHandle = createRequestHandler({
    store, eventBus, runner, staticDir: store.dataDir,
    reload: {
      generation: 2,
      request() { requested++; lastError = null; },
      lastError: () => lastError,
    },
  });
  const callSupervised = async (method: string, path: string, status = 200) => {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.url = '/api/' + path;
    req.push(Buffer.from('{}'));
    req.push(null);
    const res = new ServerResponse(req);
    const end = t.mock.method(res, 'end', () => res);
    await supervisedHandle(req, res);
    const json = JSON.parse(String(end.mock.calls[0].arguments[0]));
    assert.equal(res.statusCode, status, JSON.stringify(json));
    return json;
  };
  const before = await callSupervised('GET', 'health');
  assert.equal(before.reloadable, true);
  assert.equal(before.reloading, false);
  assert.equal(before.generation, 2);
  assert.equal(before.lastReloadError, 'previous error');

  const first = await callSupervised('POST', 'server/reload', 202);
  assert.equal(first.status, 'draining');
  assert.equal(first.alreadyDraining, false);
  assert.equal(first.generation, 2);
  assert.equal(requested, 1);
  assert.equal(runner.isReloading(), true);
  const second = await callSupervised('POST', 'server/reload', 202);
  assert.equal(second.alreadyDraining, true);
  assert.equal(requested, 2);

  await runner.shutdown();
  const closing = await callSupervised('POST', 'server/reload', 409);
  assert.match(closing.error, /shutting down/i);
});

test('trifold reload CLI rejects unsupervised servers with exit 4 and validates flags', async t => {
  const { handle } = apiFixture(t);
  const url = await serveApi(t, handle);
  const env = { ...process.env, TRIFOLD_API_URL: url };
  await assert.rejects(
    promisify(execFile)(process.execPath, ['bin/trifold.mjs', 'reload'], { env }),
    (err: { code?: number; stderr?: string }) => err.code === 4 && /--supervised/.test(err.stderr ?? ''),
  );
  await assert.rejects(
    promisify(execFile)(process.execPath, ['bin/trifold.mjs', 'reload', '--timeout', '5'], { env }),
    (err: { code?: number; stderr?: string }) => err.code === 2 && /--timeout requires --wait/.test(err.stderr ?? ''),
  );
});

test('PATCH point repairs legacy questions without invalidating downstream work', async t => {
  const { store, point, request } = apiFixture(t);
  const a = point('Source'), b = point('Downstream', a);
  const pendingQuestion = { question: 'Ship?' };
  store.updatePoint(b.id, { status: 'done', conclusion });
  // Before validation the API stored these minimal requests without filling in missing fields.
  for (const legacy of [pendingQuestion, { ...pendingQuestion, options: [] }, { ...pendingQuestion, options: null }]) {
    store.updatePoint(a.id, { pendingQuestion: legacy as Point['pendingQuestion'] });
    const repaired = await request('PATCH', 'points/' + a.id, { pendingQuestion });
    assert.deepEqual(repaired.point.pendingQuestion.options, []);
    assert.equal(typeof repaired.point.pendingQuestion.askedAt, 'string');
    assert.equal(repaired.point.version, a.version);
    assert.deepEqual(repaired.staledPointIds, []);
    assert.equal(store.getPoint(b.id)?.status, 'done');

    const repeated = await request('PATCH', 'points/' + a.id, { pendingQuestion });
    assert.deepEqual(repeated.point.pendingQuestion, repaired.point.pendingQuestion);
  }
});

test('PATCH point repairs malformed legacy conclusions and invalidates descendants only once', async t => {
  const { store, point, request } = apiFixture(t);
  const a = point('Source'), b = point('Downstream', a);
  for (const legacy of [
    { ...conclusion, artifacts: undefined },
    { ...conclusion, highlights: null },
    { ...conclusion, highlights: 'OK' },
    { ...conclusion, updatedAt: undefined },
    { ...conclusion, updatedAt: 123 },
  ]) {
    const { updatedAt, ...minimal } = conclusion;
    const before = store.updatePoint(a.id, { status: 'done', conclusion: legacy as unknown as PointConclusion })!;
    store.updatePoint(b.id, { status: 'done', conclusion });
    const repaired = await request('PATCH', 'points/' + a.id, { conclusion: minimal });
    assert.equal(typeof repaired.point.conclusion.updatedAt, 'string');
    assert.deepEqual(store.getPoint(a.id)?.conclusion, { ...minimal, updatedAt: repaired.point.conclusion.updatedAt });
    assert.equal(repaired.point.version, before.version + 1);
    assert.deepEqual(repaired.staledPointIds, [b.id]);
    assert.equal(store.getPoint(b.id)?.status, 'stale');

    store.updatePoint(b.id, { status: 'done', conclusion });
    const repeated = await request('PATCH', 'points/' + a.id, { conclusion: minimal });
    assert.deepEqual(repeated.point.conclusion, repaired.point.conclusion);
    assert.equal(repeated.point.version, repaired.point.version);
    assert.deepEqual(repeated.staledPointIds, []);
    assert.equal(store.getPoint(b.id)?.status, 'done');
  }
});

test('PATCH point honors stale code replacement and clearing during prompt invalidation', async t => {
  const { store, goalId, point, request } = apiFixture(t);
  const a = point('Source'), b = point('Downstream', a);
  store.updatePoint(a.id, { status: 'done', conclusion, staleCodes: ['goal_cwd_changed'] });
  store.updatePoint(b.id, { status: 'done', conclusion, staleCodes: ['task_description_changed'] });
  const replaced = await request('PATCH', 'points/' + a.id, {
    prompt: 'Revised', staleCodes: ['goal_description_changed', 'goal_description_changed'],
  });
  assert.equal(replaced.point.status, 'stale');
  assert.deepEqual(replaced.point.staleCodes, ['goal_description_changed']);
  assert.deepEqual(replaced.staledPointIds, [b.id]);
  assert.deepEqual(store.getPoint(b.id)?.staleCodes, ['task_description_changed']);

  store.updatePoint(a.id, { status: 'done' });
  const cleared = await request('PATCH', 'points/' + a.id, { prompt: 'Revised again', staleReason: null });
  assert.equal(cleared.point.status, 'stale');
  assert.deepEqual(cleared.point.staleCodes, []);
  assert.deepEqual(cleared.staledPointIds, []);

  // Moving a completed Point with a native session also records the changed Task context.
  const task = store.createTask({ goalId, title: 'Second Task' });
  store.updatePointRuntime(a.id, { status: 'done', nativeSessionId: 'self', sessionVersion: cleared.point.version });
  const moved = await request('PATCH', 'points/' + a.id, {
    prompt: 'Revised after moving', taskId: task.id, staleCodes: ['goal_remote_changed'],
  });
  assert.equal(moved.point.taskId, task.id);
  assert.equal(moved.point.nativeSessionId, 'self');
  assert.deepEqual(moved.point.staleCodes, ['goal_remote_changed', 'task_description_changed']);
});

test('PATCH point validates inputs without partial writes and commits update + stale propagation atomically', async t => {
  const { store, goalId, point, request } = apiFixture(t);
  const a = point('Source'), b = point('Downstream', a);
  store.updatePoint(a.id, { status: 'done', conclusion });
  store.updatePoint(b.id, { status: 'done', conclusion });
  const beforeA = store.getPoint(a.id)!;
  const beforeB = store.getPoint(b.id)!;

  const otherGoal = store.createGoal({ title: 'Other Goal', cwd: store.dataDir });
  const otherTask = store.createTask({ goalId: otherGoal.id, title: 'Other Task' });
  const sameGoalTask = store.createTask({ goalId, title: 'Second Task' });

  for (const invalid of [
    [],
    { title: '   ' },
    { title: 123 },
    { prompt: 123 },
    { lockedByHuman: 'yes' },
    { harness: 'unknown' },
    { model: 42 },
    { status: 'bogus' },
    { staleReason: 1 },
    { staleCodes: 'goal_description_changed' },
    { staleCodes: ['bogus'] },
    { prompt: 'Do not save', staleCodes: ['bogus'] },
    { taskId: '   ' },
    { taskId: 'missing-task' },
    { taskId: otherTask.id },
    { conclusion: 'not-an-object' },
    { conclusion: [] },
    { conclusion: {} },
    { conclusion: { summary: 123, artifacts: [], highlights: [] } },
    { conclusion: { summary: 's', artifacts: [], highlights: [1] } },
    { conclusion: { summary: 's', artifacts: [1], highlights: [] } },
    { conclusion: { summary: 's', artifacts: [] } },
    { conclusion: { summary: 's', highlights: [] } },
    { conclusion: { summary: 's', artifacts: [], highlights: [], updatedAt: 123 } },
    { conclusion: { summary: 's', artifacts: [], highlights: [], source: 'bogus' } },
    { pendingQuestion: 'not-an-object' },
    { pendingQuestion: [] },
    { pendingQuestion: {} },
    { pendingQuestion: { question: 123 } },
    { pendingQuestion: { question: 'Choose?', options: 'yes' } },
    { pendingQuestion: { question: 'Choose?', options: [1] } },
    { pendingQuestion: { question: 'Choose?', askedAt: 123 } },
  ]) {
    await request('PATCH', 'points/' + a.id, invalid as object, 400);
  }
  assert.deepEqual(store.getPoint(a.id), beforeA);
  assert.deepEqual(store.getPoint(b.id), beforeB);

  // Minimal valid conclusion and pendingQuestion normalize optional fields for downstream readers.
  const normalizedQuestion = await request('PATCH', 'points/' + b.id, {
    pendingQuestion: { question: 'Proceed?' },
  });
  assert.equal(normalizedQuestion.point.pendingQuestion.question, 'Proceed?');
  assert.deepEqual(normalizedQuestion.point.pendingQuestion.options, []);
  assert.equal(typeof normalizedQuestion.point.pendingQuestion.askedAt, 'string');
  const repeatedQuestion = await request('PATCH', 'points/' + b.id, {
    pendingQuestion: { question: 'Proceed?' },
  });
  assert.equal(repeatedQuestion.point.pendingQuestion.askedAt, normalizedQuestion.point.pendingQuestion.askedAt);
  await request('PATCH', 'points/' + b.id, { pendingQuestion: null });

  const minimalConclusion = { summary: 'Revised summary', artifacts: ['out.txt'], highlights: ['Key result'] };
  const normalizedConclusion = await request('PATCH', 'points/' + a.id, { conclusion: minimalConclusion });
  assert.equal(normalizedConclusion.point.conclusion.summary, 'Revised summary');
  assert.deepEqual(normalizedConclusion.point.conclusion.artifacts, ['out.txt']);
  assert.deepEqual(normalizedConclusion.point.conclusion.highlights, ['Key result']);
  assert.equal(normalizedConclusion.point.conclusion.source, 'human_edit');
  assert.equal(typeof normalizedConclusion.point.conclusion.updatedAt, 'string');
  const ctx = await request('GET', 'points/' + b.id + '/context');
  assert.match(ctx.compiledPrompt, /Key result/);

  // Repeating the same minimal conclusion without updatedAt must not bump version or stale descendants.
  store.updatePoint(b.id, { status: 'done', conclusion });
  await new Promise(resolve => setTimeout(resolve, 2));
  const repeatedConclusion = await request('PATCH', 'points/' + a.id, { conclusion: minimalConclusion });
  assert.equal(repeatedConclusion.point.version, normalizedConclusion.point.version);
  assert.equal(repeatedConclusion.point.conclusion.updatedAt, normalizedConclusion.point.conclusion.updatedAt);
  assert.deepEqual(repeatedConclusion.staledPointIds, []);
  assert.equal(store.getPoint(b.id)?.status, 'done');

  // Reordered JSON keys in an existing stored conclusion still compare equal (and do not mask prompt self-invalidation).
  const reordered = {
    source: 'human_edit' as const,
    updatedAt: normalizedConclusion.point.conclusion.updatedAt,
    highlights: ['Key result'],
    artifacts: ['out.txt'],
    summary: 'Revised summary',
  };
  store.updatePoint(a.id, { status: 'done', conclusion: reordered });
  const beforeReordered = store.getPoint(a.id)!;
  const sameReordered = await request('PATCH', 'points/' + a.id, { conclusion: reordered });
  assert.equal(sameReordered.point.version, beforeReordered.version);
  assert.deepEqual(sameReordered.staledPointIds, []);
  const promptWithUnchangedConclusion = await request('PATCH', 'points/' + a.id, {
    prompt: 'Updated prompt with unchanged conclusion',
    conclusion: reordered,
  });
  assert.equal(promptWithUnchangedConclusion.point.status, 'stale');
  assert.deepEqual(promptWithUnchangedConclusion.staledPointIds, [b.id]);

  // Reset versions/status before testing rename and rollback.
  store.updatePoint(a.id, { status: 'done', conclusion });
  store.updatePoint(b.id, { status: 'done', conclusion });
  const beforeRenameA = store.getPoint(a.id)!;

  // Title-only rename trims whitespace, ignores client-supplied bumpVersion, preserves staleCodes, and allows same-goal task moves.
  const renamed = await request('PATCH', 'points/' + a.id, {
    title: '  Renamed Source  ',
    taskId: sameGoalTask.id,
    staleCodes: ['goal_description_changed'],
    bumpVersion: true,
  });
  assert.equal(renamed.point.title, 'Renamed Source');
  assert.equal(renamed.point.taskId, sameGoalTask.id);
  assert.deepEqual(renamed.point.staleCodes, ['goal_description_changed']);
  assert.equal(renamed.point.version, beforeRenameA.version);
  assert.deepEqual(renamed.staledPointIds, []);

  // A failure during downstream stale propagation rolls back the point update in the same transaction.
  const snapshotA = store.getPoint(a.id)!;
  const snapshotB = store.getPoint(b.id)!;
  const originalUpdatePoint = store.updatePoint.bind(store);
  let calls = 0;
  t.mock.method(store, 'updatePoint', (id: string, input: Parameters<TrifoldStore['updatePoint']>[1]) => {
    if (++calls === 2) throw new Error('Simulated propagation failure');
    return originalUpdatePoint(id, input);
  });
  await request('PATCH', 'points/' + a.id, { prompt: 'Broken mid-transaction' }, 500);
  assert.deepEqual(store.getPoint(a.id), snapshotA);
  assert.deepEqual(store.getPoint(b.id), snapshotB);
});

test('PATCH point with baseUpdatedAt refuses an edit made on an older Point and writes nothing', async t => {
  const { store, point, request, handle, eventBus } = apiFixture(t);
  const api = await serveApi(t, handle);
  const a = point('Source'), b = point('Downstream', a);
  store.updatePoint(b.id, { status: 'done', conclusion });
  const patch = async (body: object) => {
    const res = await fetch(api + '/api/points/' + a.id, { method: 'PATCH', body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() as { point: Point; error?: string } };
  };
  const publish = t.mock.method(eventBus, 'publish');

  // Two edits made on the same Point and sent together: one is saved, the other is refused and handed the saved one.
  // A title, a brief and a result are each told apart, though a title does not bump `version`.
  for (const edit of [
    (text: string) => ({ title: text }),
    (text: string) => ({ prompt: text }),
    (text: string) => ({ conclusion: { summary: text, artifacts: [], highlights: [] } }),
  ]) {
    const baseUpdatedAt = store.getPoint(a.id)!.updatedAt;
    publish.mock.resetCalls();
    const answers = await Promise.all(['First', 'Second'].map(text => patch({ ...edit(text), baseUpdatedAt })));
    const saved = answers.filter(answer => answer.status === 200);
    const refused = answers.filter(answer => answer.status === 409);
    assert.deepEqual([saved.length, refused.length], [1, 1], JSON.stringify(answers));
    assert.deepEqual(store.getPoint(a.id), saved[0].json.point);
    assert.deepEqual(refused[0].json.point, saved[0].json.point);
    assert.match(refused[0].json.error!, /baseUpdatedAt/);
    assert.notEqual(saved[0].json.point.updatedAt, baseUpdatedAt);
    assert.equal(publish.mock.callCount(), 1, 'a refused edit changes nothing to announce');

    // The older edit answered late is refused however often it is sent; made again on the saved Point, it is saved.
    await request('PATCH', 'points/' + a.id, { ...edit('Late'), baseUpdatedAt }, 409);
    assert.deepEqual(store.getPoint(a.id), saved[0].json.point);
    await request('PATCH', 'points/' + a.id, { ...edit('Late'), baseUpdatedAt: saved[0].json.point.updatedAt });
  }
  assert.equal(store.getPoint(a.id)!.title, 'Late');
  assert.equal(store.getPoint(a.id)!.prompt, 'Late');
  assert.equal(store.getPoint(a.id)!.conclusion?.summary, 'Late');

  // A refused brief does not mark the Points built on it stale.
  store.updatePoint(b.id, { status: 'done', conclusion });
  const refused = await request('PATCH', 'points/' + a.id, { prompt: 'Refused', baseUpdatedAt: 'not the saved time' }, 409);
  assert.equal(refused.staledPointIds, undefined);
  assert.equal(store.getPoint(b.id)!.status, 'done');

  // Any other change to the Point counts, here its lock: the edit was made on a Point that is no longer the saved one.
  const before = store.getPoint(a.id)!;
  await request('PATCH', 'points/' + a.id, { lockedByHuman: !before.lockedByHuman });
  await request('PATCH', 'points/' + a.id, { title: 'On the old lock', baseUpdatedAt: before.updatedAt }, 409);

  // Without the field nothing is compared, as before: the CLI and older pages save over whatever is there.
  await request('PATCH', 'points/' + a.id, { baseUpdatedAt: 5, title: 'Not a time' }, 400);
  const plain = await request('PATCH', 'points/' + a.id, { title: 'No base' });
  assert.equal(plain.point.title, 'No base');

  // Two writes in the same millisecond still get two times, or the second could pass for the first.
  const times = new Set(Array.from({ length: 50 }, (_, index) => store.updatePoint(a.id, { title: 'T' + index })!.updatedAt));
  assert.equal(times.size, 50);
});

test('DELETE edge scopes graph.changed SSE notifications to the deleted edge goal', async t => {
  const { store, goalId, point, request, eventBus } = apiFixture(t);
  const a = point('A'), b = point('B', a);
  const [edge] = store.listEdges(goalId);
  const otherGoal = store.createGoal({ title: 'Other Goal', cwd: store.dataDir });

  const makeSubscriber = (subscribedGoalId: string) => {
    const frames: string[] = [];
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    t.mock.method(res, 'write', (chunk: string) => { frames.push(chunk); return true; });
    const unsub = eventBus.subscribe(subscribedGoalId, res);
    t.after(unsub);
    return frames;
  };
  const targetFrames = makeSubscriber(goalId);
  const otherFrames = makeSubscriber(otherGoal.id);

  await request('DELETE', 'edges/' + edge.id);
  assert.equal(store.listEdges(goalId).length, 0);
  assert.equal(targetFrames.length, 1);
  const payload = JSON.parse(targetFrames[0].replace(/^data:\s*/, ''));
  assert.equal(payload.type, 'graph.changed');
  assert.equal(payload.goalId, goalId);
  assert.equal(otherFrames.length, 0);

  await request('DELETE', 'edges/' + edge.id, {}, 404);
  assert.equal(targetFrames.length, 1);
});

test('Point files stay inside the local Goal and only stream bounded regular files', async t => {
  const { goalId, goal, store, point, handle } = apiFixture(t);
  const cwd = join(goal.cwd, 'project');
  mkdirSync(cwd);
  store.updateGoal(goalId, { cwd });
  const base = await serveApi(t, handle) + '/api/points/' + point('Files').id + '/file?path=';
  const get = (path: string, headers?: Record<string, string>) => fetch(base + encodeURIComponent(path), { headers });
  const source = join(cwd, 'report 1.js');
  writeFileSync(source, 'report');
  for (const name of ['report 1.js', source, fs.realpathSync(source), pathToFileURL(source).href + '#L10']) {
    const response = await get(name);
    assert.equal(await response.text(), 'report');
    assert.match(response.headers.get('content-type')!, /^text\/plain/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  writeFileSync(join(cwd, 'aA.txt'), 'wrong file');
  for (const name of ['100%.png', 'a%41.txt', 'notes#1.txt']) {
    writeFileSync(join(cwd, name), name);
    assert.equal(await (await get(name)).text(), name);
  }
  for (const site of ['cross-site', 'same-site']) {
    assert.equal((await get(source, { 'Sec-Fetch-Site': site })).status, 403);
  }
  for (const name of ['', '\0', 'file://[']) assert.equal((await get(name)).status, 400);
  writeFileSync(join(goal.cwd, 'private'), 'private');
  for (const name of ['../private', '../missing', join(goal.cwd, 'project-other', 'private'), 'missing']) {
    const response = await get(name);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'Outside workspace' });
  }
  assert.equal((await fetch(base + '%2e%2e%2fprivate')).status, 403);
  mkdirSync(join(cwd, 'folder'));
  assert.equal((await get('folder')).status, 403);
  symlinkSync(goal.cwd, join(cwd, 'outside'), 'junction');
  assert.equal((await get('outside/private')).status, 403);
  assert.equal((await get('outside/missing')).status, 403);
  const alias = join(goal.cwd, 'alias');
  symlinkSync(cwd, alias, 'junction');
  store.updateGoal(goalId, { cwd: alias });
  assert.equal(await (await get(source)).text(), 'report');
  if (process.platform !== 'win32') {
    symlinkSync('../private', join(cwd, 'escape'));
    assert.equal((await get('escape')).status, 403);
    execFileSync('mkfifo', [join(cwd, 'pipe')]);
    assert.equal((await get('pipe')).status, 403);
  }
  writeFileSync(join(cwd, 'large'), '');
  fs.truncateSync(join(cwd, 'large'), 25 * 1024 * 1024 + 1);
  assert.equal((await get('large')).status, 413);
  for (const ext of ['svg', 'html', 'pdf', 'bin']) {
    writeFileSync(join(cwd, 'out.' + ext), 'sample');
    const result = await get('out.' + ext);
    assert.equal(result.status, 200);
    if (ext === 'pdf') {
      assert.equal(result.headers.get('content-type'), 'application/pdf');
      assert.equal(result.headers.has('content-security-policy'), false);
    } else if (ext === 'svg') {
      assert.equal(result.headers.get('content-type'), 'image/svg+xml');
      assert.match(result.headers.get('content-security-policy')!, /sandbox/);
    } else assert.match(result.headers.get('content-disposition')!, /^attachment/);
  }
  store.updateGoal(goalId, { remote: { sshTarget: 'host', remoteCwd: '/work' } });
  assert.equal((await get(source)).status, 409);
});

test('Point reveal-file opens local files and directories in the OS file manager with safe validation', async t => {
  const revealed: Array<{ path: string; isDirectory: boolean }> = [];
  let unavailable = false;
  const { goalId, goal, store, point, handle } = apiFixture(t, {
    revealFile: async (resolvedPath, info) => {
      if (unavailable) throw new FileManagerUnavailableError('File manager is unavailable in this environment.');
      revealed.push({ path: resolvedPath, isDirectory: info.isDirectory });
    },
  });
  const cwd = join(goal.cwd, 'project');
  mkdirSync(cwd);
  store.updateGoal(goalId, { cwd });
  const p = point('Reveal');
  const url = await serveApi(t, handle) + '/api/points/' + p.id + '/reveal-file';
  const post = (body: unknown, headers?: Record<string, string>) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  const inside = join(cwd, 'report 1.js');
  writeFileSync(inside, 'report');
  const outside = join(goal.cwd, 'archive-export.tar.gz');
  writeFileSync(outside, '');
  fs.truncateSync(outside, 26 * 1024 * 1024);
  const dir = join(goal.cwd, 'exports');
  mkdirSync(dir);

  for (const [input, expectedPath, expectedDir] of [
    ['report 1.js', inside, false],
    ['./report 1.js', inside, false],
    [outside, outside, false],
    [pathToFileURL(outside).href, outside, false],
    [pathToFileURL(inside).href + '#L10', inside, false],
    ['../archive-export.tar.gz', outside, false],
    [dir, dir, true],
    [dir + '/', dir, true],
    ['~', homedir(), true],
  ] as const) {
    const res = await post({ path: input });
    assert.equal(res.status, 200, `expected 200 for ${input}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { ok: true, path: expectedPath });
    assert.deepEqual(revealed.at(-1), { path: expectedPath, isDirectory: expectedDir });
  }

  // Preserves literal percent signs when not a file:// URL.
  const literal = join(cwd, 'a%41.txt');
  writeFileSync(literal, 'literal');
  assert.equal((await post({ path: 'a%41.txt' })).status, 200);
  assert.deepEqual(revealed.at(-1), { path: literal, isDirectory: false });

  // Cross-site requests are rejected before touching the filesystem or OS.
  for (const site of ['cross-site', 'same-site']) {
    assert.equal((await post({ path: inside }, { 'Sec-Fetch-Site': site })).status, 403);
  }

  // Invalid inputs, malformed file URLs, remote file hosts, and UNC paths return 400.
  for (const bad of [
    { path: '' },
    { path: '\0' },
    { path: 'file://[' },
    { path: 'file://evil.example/share/secret.txt' },
    { path: '//evil.example/share/secret.txt' },
    { path: '\\\\evil.example\\share\\secret.txt' },
    { path: 123 },
    {},
  ]) {
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  }

  // Missing local files return 404.
  assert.equal((await post({ path: join(goal.cwd, 'does-not-exist.tar.gz') })).status, 404);

  // Unavailable file manager returns 501.
  unavailable = true;
  assert.equal((await post({ path: outside })).status, 501);
  unavailable = false;

  // Remote Goals return 409.
  store.updateGoal(goalId, { remote: { sshTarget: 'host', remoteCwd: '/work' } });
  assert.equal((await post({ path: outside })).status, 409);
});

test('static file serving enforces root containment, serves .ttf fonts, and handles read errors', async t => {
  const { store } = fixture(t);
  const root = mkdtempSync(join(tmpdir(), 'trifold-static-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const staticDir = join(root, 'web');
  const siblingDir = join(root, 'web-secret');
  mkdirSync(join(staticDir, 'assets'), { recursive: true });
  mkdirSync(siblingDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>Trifold</title>');
  writeFileSync(join(staticDir, 'assets', 'font.ttf'), Buffer.from('TTFDATA'));
  writeFileSync(join(siblingDir, 'secret.txt'), 'TOP_SECRET');
  let hasSymlink = false;
  try {
    symlinkSync(join(siblingDir, 'secret.txt'), join(staticDir, 'assets', 'escape.txt'));
    hasSymlink = true;
  } catch { /* Unprivileged Windows accounts may disallow symlink creation. */ }

  const eventBus = new TrifoldEventBus();
  const runner = new HarnessRunner({ store, eventBus, cliPath: 'trifold', apiUrl: 'http://127.0.0.1:0' });
  const server = createServer(createRequestHandler({ store, eventBus, runner, staticDir }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(await home.text(), /Trifold/);

  const font = await fetch(base + '/assets/font.ttf');
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/ttf');
  assert.equal(await font.text(), 'TTFDATA');

  const spa = await fetch(base + '/goals/g_12345678');
  assert.equal(spa.status, 200);
  assert.match(await spa.text(), /Trifold/);

  const traversal = await fetch(base + '/..%2fweb-secret/secret.txt');
  assert.equal(traversal.status, 403);
  assert.doesNotMatch(await traversal.text(), /TOP_SECRET/);

  const badEncoding = await fetch(base + '/%E0%A4%A');
  assert.equal(badEncoding.status, 400);
  await badEncoding.text();

  const nulPath = await fetch(base + '/%00index.html');
  assert.equal(nulPath.status, 400);
  await nulPath.text();

  if (hasSymlink) {
    const escaped = await fetch(base + '/assets/escape.txt');
    assert.equal(escaped.status, 403);
    assert.doesNotMatch(await escaped.text(), /TOP_SECRET/);
  }

  // Filesystem stat errors return a controlled response instead of crashing the server.
  const originalStatSync = fs.statSync;
  const statMock = t.mock.method(fs, 'statSync', ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (String(target).endsWith('too-long-segment')) {
      throw Object.assign(new Error('ENAMETOOLONG'), { code: 'ENAMETOOLONG' });
    }
    return originalStatSync(target, options as never);
  }) as unknown as typeof fs.statSync);
  const tooLong = await fetch(base + '/assets/too-long-segment');
  assert.equal(tooLong.status, 400);
  assert.deepEqual(await tooLong.json(), { error: 'Invalid path' });
  statMock.mock.restore();
  const afterStatErr = await fetch(base + '/');
  assert.equal(afterStatErr.status, 200);
  assert.match(await afterStatErr.text(), /Trifold/);

  // Stream read errors before headers return 500 JSON instead of crashing the server.
  t.mock.method(fs, 'createReadStream', () => {
    const broken = Object.assign(new EventEmitter(), { destroy() {} });
    process.nextTick(() => broken.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' })));
    return broken as unknown as ReturnType<typeof fs.createReadStream>;
  });
  const readErr = await fetch(base + '/assets/font.ttf');
  assert.equal(readErr.status, 500);
  assert.deepEqual(await readErr.json(), { error: 'Failed to read static file' });
});

test('selectGlobalInboxPoints keeps recent unarchived completion frontiers and orders Option B sections', t => {
  const { store, goal, task } = fixture(t);
  const archivedTask = store.createTask({ goalId: goal.id, title: 'Archived lane' });
  store.updateTask(archivedTask.id, { archived: true });
  const now = Date.parse('2026-12-17T12:00:00.000Z');
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const doneConclusion = (minutesAgo: number, source: PointConclusion['source'] = 'agent_commit'): PointConclusion => ({
    summary: `Summary ${minutesAgo}m`, highlights: [], artifacts: [], updatedAt: iso(minutesAgo), source,
  });
  const add = (title: string, dependsOn: string[] = [], taskId = task.id) =>
    store.createPoint({ goalId: goal.id, taskId, title, prompt: title, dependsOn }).point;

  // Chain: older done -> newer done -> pending (only newer done should appear).
  const step1 = add('Step 1');
  const step2 = add('Step 2', [step1.id]);
  const step3Pending = add('Step 3 pending', [step2.id]);
  store.updatePoint(step1.id, { status: 'done', conclusion: doneConclusion(30) });
  store.updatePoint(step2.id, { status: 'done', conclusion: doneConclusion(10) });

  // Re-run upstream whose downstream is stale: upstream stays visible because stale is older.
  const rerunSource = add('Rerun source');
  const staleChild = add('Stale child', [rerunSource.id]);
  store.updatePoint(rerunSource.id, { status: 'done', conclusion: doneConclusion(5) });
  store.updatePoint(staleChild.id, { status: 'stale', staleReason: 'Upstream changed' });

  // Done upstream feeding a running child is superseded; parallel done sibling stays visible.
  const branchRoot = add('Branch root');
  const runningChild = add('Running child', [branchRoot.id]);
  const siblingDone = add('Sibling done', [branchRoot.id]);
  store.updatePoint(branchRoot.id, { status: 'done', conclusion: doneConclusion(20) });
  store.updatePoint(runningChild.id, { status: 'running' });
  store.updatePoint(siblingDone.id, { status: 'done', conclusion: doneConclusion(90) });

  // Done upstream feeding an active human gate is superseded; not-yet-due gate keeps upstream visible.
  const beforeDueGate = add('Before due gate');
  const dueGate = add('Due gate', [beforeDueGate.id]);
  store.updatePoint(beforeDueGate.id, { status: 'done', conclusion: doneConclusion(12) });
  store.updatePoint(dueGate.id, {
    status: 'needs_human', pendingQuestion: { question: 'Ship?', options: [], askedAt: iso(8) },
  });

  const beforeFutureGate = add('Before future gate');
  const futureGate = add('Future gate', [beforeFutureGate.id, step3Pending.id]);
  store.updatePoint(beforeFutureGate.id, { status: 'done', conclusion: doneConclusion(2) });
  store.updatePoint(futureGate.id, {
    status: 'needs_human', pendingQuestion: { question: 'Later?', options: [], askedAt: iso(1) },
  });

  // Failed point supersedes its done upstream.
  const beforeFailed = add('Before failed');
  const failedChild = add('Failed child', [beforeFailed.id]);
  store.updatePoint(beforeFailed.id, { status: 'done', conclusion: doneConclusion(18) });
  store.updatePoint(failedChild.id, { status: 'failed' });

  // Excluded done points: archived task, native import (including edited conclusion), older than 2h.
  const archivedDone = add('Archived done', [], archivedTask.id);
  store.updatePoint(archivedDone.id, { status: 'done', conclusion: doneConclusion(1) });
  const importedDone = add('Imported done');
  store.updatePoint(importedDone.id, { status: 'done', conclusion: doneConclusion(1, 'native_import') });
  const editedImport = add('Edited native import');
  const importRun = store.createRun({
    goalId: goal.id, pointId: editedImport.id, harness: editedImport.harness,
    mode: 'fresh', model: 'native', sessionStrategy: null,
    nativeSessionId: 'imported-1', compiledPrompt: editedImport.prompt, eventsPath: join(store.runsDir, 'imp.jsonl'),
  });
  store.updateRun(importRun.id, { status: 'done', endedAt: iso(3 * 24 * 60) });
  store.updatePoint(editedImport.id, { status: 'done', conclusion: doneConclusion(1, 'human_edit') });
  // A native import that was later re-run by a real worker counts as a recent completion.
  const rerunImport = add('Rerun native import');
  const impRun2 = store.createRun({
    goalId: goal.id, pointId: rerunImport.id, harness: rerunImport.harness,
    mode: 'fresh', model: 'native', sessionStrategy: null,
    nativeSessionId: 'imported-2', compiledPrompt: rerunImport.prompt, eventsPath: join(store.runsDir, 'imp2.jsonl'),
  });
  store.updateRun(impRun2.id, { status: 'done', endedAt: iso(3 * 24 * 60) });
  const workerRun = store.createRun({
    goalId: goal.id, pointId: rerunImport.id, harness: rerunImport.harness,
    mode: 'resume', model: 'default', sessionStrategy: 'resume_self',
    nativeSessionId: 'imported-2', compiledPrompt: 'follow up', eventsPath: join(store.runsDir, 'imp2-run.jsonl'),
  });
  store.updateRun(workerRun.id, { status: 'done', endedAt: iso(3) });
  store.updatePoint(rerunImport.id, { status: 'done', conclusion: doneConclusion(3, 'agent_commit') });
  const oldDone = add('Old done');
  store.updatePoint(oldDone.id, { status: 'done', conclusion: doneConclusion(120 + 5) });
  // Explicitly pinned old completion stays visible past the 2h window; pinned superseded or archived points stay hidden.
  const oldPinnedDone = add('Pinned old line');
  store.updatePoint(oldPinnedDone.id, { status: 'done', pinned: true, conclusion: doneConclusion(3 * 24 * 60) });
  const pinnedSuperseded = add('Pinned superseded');
  const afterPinnedSuperseded = add('After pinned superseded', [pinnedSuperseded.id]);
  store.updatePoint(pinnedSuperseded.id, { status: 'done', pinned: true, conclusion: doneConclusion(4 * 24 * 60) });
  store.updatePoint(afterPinnedSuperseded.id, { status: 'done', conclusion: doneConclusion(3 * 24 * 60) });
  const pinnedArchived = add('Pinned archived', [], archivedTask.id);
  store.updatePoint(pinnedArchived.id, { status: 'done', pinned: true, conclusion: doneConclusion(10) });
  const pinnedPending = add('Pinned pending line');
  store.updatePoint(pinnedPending.id, { pinned: true });

  // Active done point whose only child is in an archived task stays visible.
  const activeBeforeArchived = add('Active before archived');
  const archivedChild = add('Archived child', [activeBeforeArchived.id], archivedTask.id);
  store.updatePoint(activeBeforeArchived.id, { status: 'done', conclusion: doneConclusion(7) });
  store.updatePoint(archivedChild.id, { status: 'done', conclusion: doneConclusion(6) });

  const snapshot = store.getGoalGraphSnapshot(goal.id, [])!;
  assert.equal(RECENT_DONE_WINDOW_MS, 2 * 60 * 60 * 1000);
  assert.equal(RECENT_DONE_PREVIEW_LIMIT, 3);
  const selected = selectGlobalInboxPoints(snapshot, now, RECENT_DONE_WINDOW_MS);
  assert.deepEqual(
    selected.map(entry => `${entry.pinnedFollow ? 'pinned:' : ''}${entry.point.status}:${entry.point.title}`),
    [
      'needs_human:Due gate',
      'failed:Failed child',
      'running:Running child',
      'pinned:pending:Pinned pending line',
      'pinned:done:Pinned old line',
      'done:Before future gate',
      'done:Rerun native import',
      'done:Rerun source',
      'done:Active before archived',
      'done:Step 2',
      'done:Sibling done',
    ],
  );

  const byId = new Map(snapshot.points.map(p => [p.id, p]));
  assert.equal(isDoneFrontierPoint(byId.get(oldPinnedDone.id)!, snapshot), true);
  assert.equal(isDoneFrontierPoint(byId.get(pinnedSuperseded.id)!, snapshot), false);
  assert.equal(isDoneFrontierPoint(byId.get(pinnedArchived.id)!, snapshot), false);

  const gDoneOld = store.createGoal({ title: 'Done older', description: '', cwd: goal.cwd });
  const gActive = store.createGoal({ title: 'Active goal', description: '', cwd: goal.cwd });
  const gPinned = store.createGoal({ title: 'Pinned goal', description: '', cwd: goal.cwd });
  const gDoneNew = store.createGoal({ title: 'Done newer', description: '', cwd: goal.cwd });
  const gError = store.createGoal({ title: 'Error goal', description: '', cwd: goal.cwd });
  const sorted = sortGlobalInboxSections([
    { goal: gDoneOld, rows: [{ point: byId.get(siblingDone.id)!, doneAt: iso(15), pinnedFollow: false }] },
    { goal: gActive, rows: [{ point: byId.get(runningChild.id)!, doneAt: null, pinnedFollow: false }] },
    { goal: gDoneNew, rows: [{ point: byId.get(beforeFutureGate.id)!, doneAt: iso(2), pinnedFollow: false }] },
    { goal: gPinned, rows: [{ point: byId.get(oldPinnedDone.id)!, doneAt: iso(3 * 24 * 60), pinnedFollow: true }] },
    { goal: gError, rows: { error: 'Network error' } },
  ]);
  assert.deepEqual(sorted.map(s => s.goal.title), ['Active goal', 'Error goal', 'Pinned goal', 'Done newer', 'Done older']);
  assert.equal(isRecentDone(iso(120 - 1), now, RECENT_DONE_WINDOW_MS), true);
  assert.equal(isRecentDone(iso(120), now, RECENT_DONE_WINDOW_MS), true);
  assert.equal(isRecentDone(iso(120 + 1), now, RECENT_DONE_WINDOW_MS), false);

  assert.deepEqual([...RECENT_DONE_WINDOW_HOURS_OPTIONS], [1, 2, 6, 24, 72, 168]);
  assert.equal(DEFAULT_RECENT_DONE_HOURS, 2);
  assert.equal(parseRecentDoneHours('6'), 6);
  assert.equal(parseRecentDoneHours(24), 24);
  assert.equal(parseRecentDoneHours('999'), 2);
  assert.equal(parseRecentDoneHours(null), 2);
  const selected6h = selectGlobalInboxPoints(snapshot, now, 6 * 60 * 60 * 1000);
  assert.ok(selected6h.some(entry => entry.point.id === oldDone.id), '6h window should include 125m-old done frontier');
});

test('PATCH /api/points/:id persists pinned follow flag and GET /api/inbox honors pinned points and recentHours', async t => {
  const { store, goalId, point, request } = apiFixture(t);
  const finished = point('Finished frontier');
  const downstream = point('Downstream pending', finished);
  const oldIso = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  store.updatePoint(finished.id, { status: 'done', conclusion: { ...conclusion, updatedAt: oldIso } });
  const before = store.getPoint(finished.id)!;
  assert.equal(before.pinned, false);

  // Malformed pinned value or recentHours returns 400.
  await request('PATCH', `points/${finished.id}`, { pinned: 'yes' }, 400);
  await request('GET', 'inbox?recentHours=999', undefined, 400);

  type InboxRes = { goals: { goal: { id: string }; items: { point: Point; pinnedFollow?: boolean }[] }[] };
  // At default 2h window, the 3h-old unpinned frontier is hidden; at 6h window it appears.
  const inbox2h = await request('GET', 'inbox', undefined, 200) as InboxRes;
  assert.equal(inbox2h.goals.find(g => g.goal.id === goalId)?.items.length ?? 0, 0);
  const inbox6h = await request('GET', 'inbox?recentHours=6', undefined, 200) as InboxRes;
  assert.deepEqual(
    inbox6h.goals.find(g => g.goal.id === goalId)?.items.map(i => `${i.point.id}:${Boolean(i.pinnedFollow)}`),
    [`${finished.id}:false`],
  );

  // Pinning keeps the 3h-old frontier visible even under the default 2h window without bumping version or staling downstream.
  const pinnedBody = await request('PATCH', `points/${finished.id}`, { pinned: true }, 200) as {
    point: Point; staledPointIds: string[];
  };
  assert.equal(pinnedBody.point.pinned, true);
  assert.equal(pinnedBody.point.version, before.version);
  assert.equal(pinnedBody.point.lockedByHuman, before.lockedByHuman);
  assert.deepEqual(pinnedBody.staledPointIds, []);

  const inboxPinned = await request('GET', 'inbox', undefined, 200) as InboxRes;
  assert.deepEqual(
    inboxPinned.goals.find(g => g.goal.id === goalId)?.items.map(i => `${i.point.id}:${Boolean(i.pinnedFollow)}`),
    [`${finished.id}:true`],
  );

  // Pending points can also be pinned; rerunning preserves human-set pinned flag.
  const pinnedPendingBody = await request('PATCH', `points/${downstream.id}`, { pinned: true }, 200) as {
    point: Point;
  };
  assert.equal(pinnedPendingBody.point.pinned, true);
  const rerun = store.updatePointRuntime(finished.id, { status: 'running', activeRunId: 'r_keep_pin' })!;
  assert.equal(rerun.pinned, true);

  // Unpinning restores pinned=false cleanly.
  const unpinnedBody = await request('PATCH', `points/${finished.id}`, { pinned: false }, 200) as {
    point: Point;
  };
  assert.equal(unpinnedBody.point.pinned, false);
});

test('malformed request URL returns HTTP 400 on raw socket without crashing the server', async t => {
  const { handle } = apiFixture(t);
  const server = createServer(handle).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;

  const rawResponse = await new Promise<string>((resolve, reject) => {
    let data = '';
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(`GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.setEncoding('utf8');
    socket.on('data', chunk => { data += chunk; });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
  assert.match(rawResponse, /^HTTP\/1\.1 400 /);
  assert.match(rawResponse, /Invalid request URL/);

  const health = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { ok: boolean }).ok, true);
});

test('centralized model ID validation rejects invalid models across all 6 API endpoints while allowing valid IDs', async t => {
  const { store, goalId, task, request } = apiFixture(t);
  const point = store.createPoint({ goalId, taskId: task.id, title: 'Base', prompt: 'Do work' }).point;
  const badModels = ['--marker-flag', '-m', '   ', '', 'gpt\0-5', 'gpt\n5', 'gpt\r5'];

  for (const bad of badModels) {
    await request('PATCH', 'settings', { defaultModels: { codex: bad } }, 400);
    await request('POST', `goals/${goalId}/points`, { taskId: task.id, title: 'P', prompt: 'x', model: bad }, 400);
    await request('PATCH', `points/${point.id}`, { model: bad }, 400);
    await request('POST', `points/${point.id}/fork`, { model: bad }, 400);
    await request('POST', `goals/${goalId}/preview-patch`, {
      ops: [{ type: 'add_point', taskId: task.id, title: 'Patch', prompt: 'x', model: bad }],
    }, 400);
    await request('POST', `goals/${goalId}/apply-patch`, {
      ops: [{ type: 'add_point', taskId: task.id, title: 'Patch', prompt: 'x', model: bad }],
    }, 400);
    await request('POST', `points/${point.id}/run`, { model: bad }, 400);
  }

  // Valid hyphenated model IDs are trimmed and accepted, and null clears Point.model.
  await request('PATCH', 'settings', { defaultModels: { codex: '  gpt-5  ', claude: 'claude-sonnet-4-5' } }, 200);
  const created = await request('POST', `goals/${goalId}/points`, {
    taskId: task.id, title: 'Valid Model', prompt: 'x', model: '  claude-sonnet-4-5  ',
  }, 201) as { point: Point };
  assert.equal(created.point.model, 'claude-sonnet-4-5');
  const cleared = await request('PATCH', `points/${created.point.id}`, { model: null }, 200) as { point: Point };
  assert.equal(cleared.point.model, null);
});

test('GET /api/goals/:id/graph omits compiledPrompt and GET /api/runs/:runId returns full run detail', async t => {
  const { store, goalId, point, request } = apiFixture(t);
  const p = point('Prompt check');
  const fullPrompt = 'FULL COMPILED PROMPT BODY ' + 'x'.repeat(2048);
  const created = store.createRun({
    goalId, pointId: p.id, harness: 'codex', model: 'default', mode: 'fresh',
    sessionStrategy: 'fresh', eventsPath: join(store.runsDir, 'r1.jsonl'), compiledPrompt: fullPrompt,
  });

  const graph = await request('GET', `goals/${goalId}/graph`);
  const summary = graph.runsByPoint[p.id]?.[0];
  assert.ok(summary);
  assert.equal(summary.id, created.id);
  assert.equal('compiledPrompt' in summary, false);

  const detail = await request('GET', `runs/${created.id}`);
  assert.equal(detail.run.id, created.id);
  assert.equal(detail.run.compiledPrompt, fullPrompt);

  await request('GET', 'runs/r_missing', {}, 404);
});

test('GET /api/inbox summarizes actionable and recent frontier items across unarchived goals in one read', async t => {
  const { store, goalId, task, point, request } = apiFixture(t);
  const now = Date.now();
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

  // Goal 1 (unarchived): active gate with upstream + downstream, future gate, failed point, superseded done, recent frontier done.
  const upstream = point('Upstream done');
  store.updatePoint(upstream.id, {
    status: 'done',
    conclusion: { summary: 'Done upstream', artifacts: [], highlights: [], updatedAt: iso(20), source: 'agent_commit' },
  });
  const dueGate = store.createPoint({
    goalId, taskId: task.id, title: 'Due gate', prompt: 'Decide', harness: 'codex', dependsOn: [upstream.id],
  }).point;
  store.updatePoint(dueGate.id, {
    status: 'needs_human',
    pendingQuestion: { question: 'Approve?', options: ['Yes', 'No'], askedAt: iso(10) },
  });
  const downstream = store.createPoint({
    goalId, taskId: task.id, title: 'After gate', prompt: 'Ship', harness: 'codex', dependsOn: [dueGate.id],
  }).point;
  const futureGate = store.createPoint({
    goalId, taskId: task.id, title: 'Future gate', prompt: 'Later', harness: 'codex', dependsOn: [downstream.id],
  }).point;
  store.updatePoint(futureGate.id, {
    status: 'needs_human',
    pendingQuestion: { question: 'Later?', options: ['Ok'], askedAt: iso(9) },
  });

  const failedPoint = point('Failed task');
  const failedRun = store.createRun({
    goalId, pointId: failedPoint.id, harness: 'codex', model: 'default', mode: 'fresh',
    eventsPath: join(store.runsDir, 'failed.jsonl'), compiledPrompt: 'HUGE PROMPT '.repeat(200),
  });
  store.updateRun(failedRun.id, { status: 'failed', error: 'Boom line 1\nline 2', endedAt: iso(5) });
  store.updatePointRuntime(failedPoint.id, { status: 'failed', lastRunId: failedRun.id });

  const frontierDone = point('Recent frontier');
  store.updatePoint(frontierDone.id, {
    status: 'done',
    conclusion: { summary: 'Fresh summary', artifacts: [], highlights: [], updatedAt: iso(4), source: 'agent_commit' },
  });

  const oldDone = point('Old done');
  store.updatePoint(oldDone.id, {
    status: 'done',
    conclusion: { summary: 'Old summary', artifacts: [], highlights: [], updatedAt: iso(180), source: 'agent_commit' },
  });

  // Goal 2 (archived): must be excluded from GET /api/inbox.
  const archivedGoal = store.createGoal({ title: 'Archived goal', cwd: store.dataDir });
  const archivedTask = store.createTask({ goalId: archivedGoal.id, title: 'Main' });
  const archivedFailed = store.createPoint({
    goalId: archivedGoal.id, taskId: archivedTask.id, title: 'Archived failed', prompt: 'p', harness: 'codex',
  }).point;
  store.updatePoint(archivedFailed.id, { status: 'failed' });
  store.updateGoal(archivedGoal.id, { archived: true });

  // Goal 3 (unarchived): single recent done point.
  const secondGoal = store.createGoal({ title: 'Second active goal', cwd: store.dataDir });
  const secondTask = store.createTask({ goalId: secondGoal.id, title: 'Main' });
  const secondDone = store.createPoint({
    goalId: secondGoal.id, taskId: secondTask.id, title: 'Second done', prompt: 'p', harness: 'codex',
  }).point;
  store.updatePoint(secondDone.id, {
    status: 'done',
    conclusion: { summary: 'Done in goal 2', artifacts: [], highlights: [], updatedAt: iso(2), source: 'agent_commit' },
  });

  const inbox = await request('GET', 'inbox');
  const goalIds = inbox.goals.map((g: { goal: { id: string } }) => g.goal.id);
  assert.equal(goalIds.includes(archivedGoal.id), false);
  assert.equal(goalIds.includes(goalId), true);
  assert.equal(goalIds.includes(secondGoal.id), true);

  const g1 = inbox.goals.find((g: { goal: { id: string } }) => g.goal.id === goalId);
  assert.deepEqual(
    g1.items.map((item: { point: { status: string; title: string } }) => `${item.point.status}:${item.point.title}`),
    ['needs_human:Due gate', 'failed:Failed task', 'done:Recent frontier'],
  );
  const gateItem = g1.items[0];
  assert.ok(gateItem.point.questionId);
  assert.deepEqual(gateItem.inputs.map((p: { id: string }) => p.id), [upstream.id]);
  assert.equal(gateItem.downstreamCount, 2); // downstream + futureGate

  const failedItem = g1.items[1];
  assert.equal(failedItem.latestRun?.error, 'Boom line 1\nline 2');
  assert.equal('compiledPrompt' in failedItem.latestRun, false);

  const g2 = inbox.goals.find((g: { goal: { id: string } }) => g.goal.id === secondGoal.id);
  assert.deepEqual(
    g2.items.map((item: { point: { status: string; title: string } }) => `${item.point.status}:${item.point.title}`),
    ['done:Second done'],
  );
});

test('global inbox keeps early-committed live runs classified as running until exit', async t => {
  const { store, goalId, task, point, request, runner } = apiFixture(t);
  const now = Date.now();
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

  const archivedTask = store.createTask({ goalId, title: 'Archived lane' });
  store.updateTask(archivedTask.id, { archived: true });

  const earlyCommitted = point('Early commit streaming');
  const liveRun = store.createRun({
    goalId, pointId: earlyCommitted.id, harness: 'codex', model: 'default', mode: 'fresh',
    eventsPath: join(store.runsDir, 'early-live.jsonl'), compiledPrompt: 'prompt',
  });
  store.updatePointRuntime(earlyCommitted.id, {
    status: 'done',
    activeRunId: liveRun.id,
    lastRunId: liveRun.id,
    conclusion: { summary: 'Committed early', artifacts: [], highlights: [], updatedAt: iso(1), source: 'agent_commit' },
  });
  // Even with a done child downstream, a still-live parent must remain visible as running.
  const child = store.createPoint({
    goalId, taskId: task.id, title: 'Downstream done', prompt: 'Child', harness: 'codex', dependsOn: [earlyCommitted.id],
  }).point;
  store.updatePoint(child.id, {
    status: 'done',
    conclusion: { summary: 'Child done', artifacts: [], highlights: [], updatedAt: iso(2), source: 'agent_commit' },
  });

  // Early-committed live run inside an archived task must also remain visible while running.
  const archivedLive = store.createPoint({
    goalId, taskId: archivedTask.id, title: 'Archived early commit', prompt: 'Archived', harness: 'codex',
  }).point;
  const archivedRun = store.createRun({
    goalId, pointId: archivedLive.id, harness: 'codex', model: 'default', mode: 'fresh',
    eventsPath: join(store.runsDir, 'archived-live.jsonl'), compiledPrompt: 'prompt',
  });
  store.updatePointRuntime(archivedLive.id, {
    status: 'done',
    activeRunId: archivedRun.id,
    lastRunId: archivedRun.id,
    conclusion: { summary: 'Archived commit', artifacts: [], highlights: [], updatedAt: iso(1), source: 'agent_commit' },
  });

  const liveRunIds = [liveRun.id, archivedRun.id];
  const snapshot = store.getGoalGraphSnapshot(goalId, liveRunIds)!;
  const selected = selectGlobalInboxPoints(snapshot, now, RECENT_DONE_WINDOW_MS);
  assert.deepEqual(
    selected.map(entry => `${entry.point.title}:${entry.doneAt === null ? 'active' : 'done'}`),
    [
      'Early commit streaming:active',
      'Archived early commit:active',
      'Downstream done:done',
    ],
  );

  const gDoneNew = store.createGoal({ title: 'Done newer', description: '', cwd: store.dataDir });
  const sorted = sortGlobalInboxSections([
    { goal: gDoneNew, rows: [{ point: store.getPoint(child.id)!, doneAt: iso(0), live: false }] },
    { goal: store.getGoal(goalId)!, rows: [{ point: store.getPoint(earlyCommitted.id)!, doneAt: null, live: true }] },
  ]);
  assert.deepEqual(sorted.map(s => s.goal.id), [goalId, gDoneNew.id]);

  // Verify GET /api/inbox returns live=true and doneAt=null while active, then settles once the run exits.
  let currentLive = [...liveRunIds];
  runner.getLiveRunIds = () => currentLive;
  const liveInbox = await request('GET', 'inbox');
  const liveGoal = liveInbox.goals.find((g: { goal: { id: string } }) => g.goal.id === goalId);
  assert.deepEqual(
    liveGoal.items.map((item: { point: { title: string }; live: boolean; doneAt: string | null }) =>
      `${item.point.title}:${item.live}:${item.doneAt === null}`),
    [
      'Early commit streaming:true:true',
      'Archived early commit:true:true',
      'Downstream done:false:false',
    ],
  );

  currentLive = [];
  store.updateRun(liveRun.id, { status: 'done', endedAt: iso(0) });
  store.updateRun(archivedRun.id, { status: 'done', endedAt: iso(0) });
  store.updatePointRuntime(earlyCommitted.id, { activeRunId: null });
  store.updatePointRuntime(archivedLive.id, { activeRunId: null });

  const settledInbox = await request('GET', 'inbox');
  const settledGoal = settledInbox.goals.find((g: { goal: { id: string } }) => g.goal.id === goalId);
  assert.deepEqual(
    settledGoal.items.map((item: { point: { title: string }; live: boolean; doneAt: string | null }) =>
      `${item.point.title}:${item.live}:${item.doneAt === null}`),
    ['Downstream done:false:false'],
  );
});

test('GET /api/native-sessions matches nativeSessionPoints across points, historical runs, path-derived cursor/dsh IDs, deduplication, and archived goals', async t => {
  const { store, goal: activeGoal, task: activeTask, request, runner } = apiFixture(t);

  // Verify the covering/lookup index on runs(harness, nativeSessionId) was created.
  const db = new DatabaseSync(join(store.dataDir, 'trifold.sqlite'), { readOnly: true });
  try {
    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_runs_harness_native_session'`).get();
    assert.ok(idx, 'idx_runs_harness_native_session index should exist');
  } finally {
    db.close();
  }

  // Create a pinned goal (sorts before activeGoal) and an archived goal (sorts after activeGoal).
  const pinnedGoal = store.createGoal({ title: 'Pinned goal', cwd: store.dataDir });
  store.updateGoal(pinnedGoal.id, { pinned: true });
  const pinnedTask = store.createTask({ goalId: pinnedGoal.id, title: 'Pinned work' });

  const archivedGoal = store.createGoal({ title: 'Archived goal', cwd: store.dataDir });
  const archivedTask = store.createTask({ goalId: archivedGoal.id, title: 'Archived work' });
  store.updateGoal(archivedGoal.id, { archived: true });

  const cursorPointId = '11111111-1111-4111-8111-111111111111';
  const cursorPointPath = join(store.dataDir, '.cursor', 'projects', 'proj', 'agent-transcripts', cursorPointId, `${cursorPointId}.jsonl`);
  const cursorRunId = '22222222-2222-4222-8222-222222222222';
  const cursorRunPath = join(store.dataDir, '.cursor', 'projects', 'proj', 'agent-transcripts', `${cursorRunId}.jsonl`);
  const dshPointId = 'dsh-point-sess';
  const dshPointPath = join(store.dataDir, '.dsh', 'sessions', 'proj', dshPointId, 'session.v3.jsonl');
  const dshRunId = 'dsh-run-sess';
  const dshRunPath = join(store.dataDir, '.dsh', 'sessions', 'proj', dshRunId, 'session.jsonl');

  const mkPoint = (goalId: string, taskId: string, title: string, harness: HarnessKind) =>
    store.createPoint({ goalId, taskId, title, prompt: title, harness }).point;

  // 1. Direct nativeSessionId on point + duplicate across second point & multiple runs in the same goal + also imported into pinned & archived goals.
  const pDirect1 = mkPoint(activeGoal.id, activeTask.id, 'Direct 1', 'codex');
  store.updatePointRuntime(pDirect1.id, { nativeSessionId: 'codex-direct', nativeSessionPath: join(store.dataDir, 'codex-direct.jsonl') });
  const pDirect2 = mkPoint(activeGoal.id, activeTask.id, 'Direct 2 (dup)', 'codex');
  store.updatePointRuntime(pDirect2.id, { nativeSessionId: 'codex-direct', nativeSessionPath: join(store.dataDir, 'codex-direct.jsonl') });
  store.createRun({
    goalId: activeGoal.id, pointId: pDirect1.id, harness: 'codex', model: 'test', mode: 'fresh',
    nativeSessionId: 'codex-direct', nativeSessionPath: join(store.dataDir, 'codex-direct.jsonl'),
    eventsPath: join(store.runsDir, 'r-direct.jsonl'), compiledPrompt: 'prompt',
  });
  const pDirectPinned = mkPoint(pinnedGoal.id, pinnedTask.id, 'Pinned direct', 'codex');
  store.updatePointRuntime(pDirectPinned.id, { nativeSessionId: 'codex-direct' });
  const pDirectArchived = mkPoint(archivedGoal.id, archivedTask.id, 'Archived direct', 'codex');
  store.updatePointRuntime(pDirectArchived.id, { nativeSessionId: 'codex-direct' });

  // 2. Historical run nativeSessionId whose point was later rebound to a newer session.
  const pRebound = mkPoint(activeGoal.id, activeTask.id, 'Rebound', 'claude');
  store.createRun({
    goalId: activeGoal.id, pointId: pRebound.id, harness: 'claude', model: 'test', mode: 'fresh',
    nativeSessionId: 'claude-historical', nativeSessionPath: join(store.dataDir, 'claude-historical.jsonl'),
    eventsPath: join(store.runsDir, 'r-hist.jsonl'), compiledPrompt: 'prompt',
  });
  store.updatePointRuntime(pRebound.id, { nativeSessionId: 'claude-current', nativeSessionPath: join(store.dataDir, 'claude-current.jsonl') });

  // 3. Cursor path-derived ID on point (nativeSessionId is null) and on historical run (point later cleared).
  const pCursor = mkPoint(activeGoal.id, activeTask.id, 'Cursor IDE', 'cursor');
  store.updatePointRuntime(pCursor.id, { nativeSessionId: null, nativeSessionPath: cursorPointPath });
  const pCursorRun = mkPoint(archivedGoal.id, archivedTask.id, 'Cursor hist', 'cursor');
  store.createRun({
    goalId: archivedGoal.id, pointId: pCursorRun.id, harness: 'cursor', model: 'test', mode: 'fresh',
    nativeSessionId: null, nativeSessionPath: cursorRunPath,
    eventsPath: join(store.runsDir, 'r-cursor.jsonl'), compiledPrompt: 'prompt',
  });

  // 4. DSH path-derived ID on point (nativeSessionId is null) and on historical run.
  const pDsh = mkPoint(pinnedGoal.id, pinnedTask.id, 'DSH point', 'dsh');
  store.updatePointRuntime(pDsh.id, { nativeSessionId: null, nativeSessionPath: dshPointPath });
  const pDshRun = mkPoint(activeGoal.id, activeTask.id, 'DSH hist', 'dsh');
  store.createRun({
    goalId: activeGoal.id, pointId: pDshRun.id, harness: 'dsh', model: 'test', mode: 'fresh',
    nativeSessionId: null, nativeSessionPath: dshRunPath,
    eventsPath: join(store.runsDir, 'r-dsh.jsonl'), compiledPrompt: 'prompt',
  });

  // 4b. Read-only intermediate slice (nativeSessionId is null, path-only) for Claude, and same sessionId on another harness must not collide.
  const claudeSliceId = 'claude-slice-only';
  const claudeSlicePath = join(store.dataDir, '.claude', 'projects', 'proj', `${claudeSliceId}.jsonl`);
  const pClaudeSlice = mkPoint(activeGoal.id, activeTask.id, 'Claude slice', 'claude');
  store.updatePointRuntime(pClaudeSlice.id, { nativeSessionId: null, nativeSessionPath: claudeSlicePath });

  // 5. Point & run with both nativeSessionId and nativeSessionPath null (must be ignored).
  const pEmpty = mkPoint(activeGoal.id, activeTask.id, 'Unbound', 'codex');
  store.createRun({
    goalId: activeGoal.id, pointId: pEmpty.id, harness: 'codex', model: 'test', mode: 'fresh',
    nativeSessionId: null, nativeSessionPath: null,
    eventsPath: join(store.runsDir, 'r-empty.jsonl'), compiledPrompt: 'prompt',
  });

  const makeSummary = (harness: HarnessKind, sessionId: string, path: string): NativeSessionSummary => ({
    harness, sessionId, path, title: sessionId, cwd: store.dataDir,
    updatedAt: new Date().toISOString(), sizeBytes: 128,
  });

  const discovered: NativeSessionSummary[] = [
    makeSummary('codex', 'codex-direct', join(store.dataDir, 'codex-direct.jsonl')),
    makeSummary('claude', 'codex-direct', join(store.dataDir, 'claude-same-id-as-codex.jsonl')),
    makeSummary('claude', 'claude-historical', join(store.dataDir, 'claude-historical.jsonl')),
    makeSummary('claude', 'claude-current', join(store.dataDir, 'claude-current.jsonl')),
    makeSummary('claude', claudeSliceId, claudeSlicePath),
    makeSummary('cursor', cursorPointId, cursorPointPath),
    makeSummary('cursor', cursorRunId, cursorRunPath),
    makeSummary('dsh', dshPointId, dshPointPath),
    makeSummary('dsh', dshRunId, dshRunPath),
    makeSummary('codex', 'never-imported', join(store.dataDir, 'never-imported.jsonl')),
  ];

  t.mock.method(runner, 'listNativeSessions', async () => discovered.map(s => ({ ...s })));

  const { sessions } = await request('GET', 'native-sessions?harness=all&limit=50') as { sessions: NativeSessionSummary[] };

  // Compute reference result using the original store.listGoals() + nativeSessionPoints() loop.
  const refImported = new Map(discovered.map(s => [nativeSessionKey(s), new Map<string, string>()]));
  for (const g of store.listGoals()) {
    for (const id of nativeSessionPoints(store, g.id).keys()) {
      refImported.get(id)?.set(g.id, g.title);
    }
  }
  for (const actual of sessions) {
    const key = nativeSessionKey(actual);
    const expectedGoals = refImported.get(key)!;
    assert.equal(actual.alreadyImported, expectedGoals.size > 0, `alreadyImported mismatch for ${key}`);
    assert.deepEqual(actual.importedGoalIds, [...expectedGoals.keys()], `importedGoalIds mismatch for ${key}`);
    assert.deepEqual(actual.importedGoalTitles, [...expectedGoals.values()], `importedGoalTitles mismatch for ${key}`);
  }

  const byKey = new Map(sessions.map(s => [nativeSessionKey(s), s]));
  // Verify exact expected mappings & goal ordering (pinned -> active -> archived, deduplicated).
  assert.deepEqual(byKey.get('codex:codex-direct')!.importedGoalIds, [pinnedGoal.id, activeGoal.id, archivedGoal.id]);
  assert.deepEqual(byKey.get('codex:codex-direct')!.importedGoalTitles, ['Pinned goal', 'Market study', 'Archived goal']);
  assert.equal(byKey.get('claude:codex-direct')!.alreadyImported, false);
  assert.deepEqual(byKey.get('claude:claude-historical')!.importedGoalIds, [activeGoal.id]);
  assert.deepEqual(byKey.get('claude:claude-current')!.importedGoalIds, [activeGoal.id]);
  assert.deepEqual(byKey.get(`claude:${claudeSliceId}`)!.importedGoalIds, [activeGoal.id]);
  assert.deepEqual(byKey.get(`cursor:${cursorPointId}`)!.importedGoalIds, [activeGoal.id]);
  assert.deepEqual(byKey.get(`cursor:${cursorRunId}`)!.importedGoalIds, [archivedGoal.id]);
  assert.deepEqual(byKey.get(`dsh:${dshPointId}`)!.importedGoalIds, [pinnedGoal.id]);
  assert.deepEqual(byKey.get(`dsh:${dshRunId}`)!.importedGoalIds, [activeGoal.id]);
  assert.equal(byKey.get('codex:never-imported')!.alreadyImported, false);
  assert.deepEqual(byKey.get('codex:never-imported')!.importedGoalIds, []);
  assert.deepEqual(byKey.get('codex:never-imported')!.importedGoalTitles, []);
});

test('AGY sessions that invoked subagents keep append/resume but degrade forks cleanly to fresh', t => {
  const { store, goal, task } = fixture(t);
  const subagentTranscript = join(store.dataDir, 'agy-subagent.jsonl');
  const proseTranscript = join(store.dataDir, 'agy-prose.jsonl');
  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Investigate' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: {} }] }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Turn 1 complete' }),
    JSON.stringify({ step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'Follow up' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Turn 2 complete' }),
  ];
  writeFileSync(subagentTranscript, lines.join('\n') + '\n');
  writeFileSync(proseTranscript, [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Explain invoke_subagent behavior' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'invoke_subagent spawns a child agent' }),
  ].join('\n') + '\n');

  assert.equal(hasAgySubagentInvocation(lines), true);
  assert.equal(hasAgySubagentInvocation(fs.readFileSync(proseTranscript, 'utf8').split('\n')), false);

  const pA = store.createPoint({ goalId: goal.id, taskId: task.id, harness: 'agy', title: 'A', prompt: 'Investigate' }).point;
  store.updatePointRuntime(pA.id, {
    status: 'done', nativeSessionId: 'agy-sub-1', nativeAnchorId: 'step-2', nativeSessionPath: subagentTranscript, sessionVersion: 1,
  });
  const pB = store.createPoint({
    goalId: goal.id, taskId: task.id, harness: 'agy', title: 'B', prompt: 'Follow up', dependsOn: [pA.id],
  }).point;
  store.updatePointRuntime(pB.id, {
    status: 'done', nativeSessionId: 'agy-sub-1', nativeAnchorId: 'step-4', nativeSessionPath: subagentTranscript, sessionVersion: 1,
  });
  const pC = store.createPoint({
    goalId: goal.id, taskId: task.id, harness: 'agy', title: 'C', prompt: 'Single downstream', dependsOn: [pB.id],
  }).point;

  const planFor = (point: Point, mode: 'auto' | 'resume' = 'auto') => planPointContext({
    goal, task, point, allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
    previousRuns: [], apiUrl: 'http://127.0.0.1:4319', cliPath: 'trifold',
    mode, agyForkSupported: true, agyAnchorForkSupported: true,
  });

  // Single-line downstream at tail still uses append_upstream (session/resume works even with subagents).
  const appendPlan = planFor(store.getPoint(pC.id)!);
  assert.equal(appendPlan.sessionStrategy, 'append_upstream');
  assert.equal(appendPlan.inheritFromPointId, pB.id);

  // Self-resume at tail still works.
  const resumePlan = planFor(store.getPoint(pB.id)!, 'resume');
  assert.equal(resumePlan.sessionStrategy, 'resume_self');

  // Fan-out from pB (tip fork) degrades cleanly to fresh instead of crashing AGY session/fork.
  const pD = store.createPoint({
    goalId: goal.id, taskId: task.id, harness: 'agy', title: 'D', prompt: 'Parallel branch', dependsOn: [pB.id],
  }).point;
  const fanoutPlan = planFor(store.getPoint(pD.id)!);
  assert.equal(fanoutPlan.sessionStrategy, 'fresh');
  assert.equal(fanoutPlan.freshReason, 'fork_unsupported');
  assert.equal(fanoutPlan.inheritNativeAnchorId, null);
  assert.match(fanoutPlan.fallbackReason ?? '', /子 Agent/);

  // Mid-session anchor fork from pA (non-tail) also degrades cleanly with inheritNativeAnchorId cleared.
  const pE = store.createPoint({
    goalId: goal.id, taskId: task.id, harness: 'agy', title: 'E', prompt: 'Branch from A', dependsOn: [pA.id],
  }).point;
  const anchorPlan = planFor(store.getPoint(pE.id)!);
  assert.equal(anchorPlan.sessionStrategy, 'fresh');
  assert.equal(anchorPlan.freshReason, 'fork_unsupported');
  assert.equal(anchorPlan.inheritNativeAnchorId, null);
  assert.match(anchorPlan.fallbackReason ?? '', /子 Agent/);

  // Prose mentioning "invoke_subagent" without a real tool call still allows fork_upstream.
  const pProse = store.createPoint({ goalId: goal.id, taskId: task.id, harness: 'agy', title: 'Prose', prompt: 'Explain' }).point;
  store.updatePointRuntime(pProse.id, {
    status: 'done', nativeSessionId: 'agy-prose-1', nativeAnchorId: 'step-1', nativeSessionPath: proseTranscript, sessionVersion: 1,
  });
  store.createPoint({ goalId: goal.id, taskId: task.id, harness: 'agy', title: 'P1', prompt: 'Branch 1', dependsOn: [pProse.id] });
  const pProse2 = store.createPoint({
    goalId: goal.id, taskId: task.id, harness: 'agy', title: 'P2', prompt: 'Branch 2', dependsOn: [pProse.id],
  }).point;
  const proseForkPlan = planFor(store.getPoint(pProse2.id)!);
  assert.equal(proseForkPlan.sessionStrategy, 'fork_upstream');
  assert.equal(proseForkPlan.inheritFromPointId, pProse.id);
});

test('trailing ordinary AGY CHECKPOINT keeps the completed anchor at session tail', t => {
  const { store, goal, task } = fixture(t);
  const transcript = join(store.dataDir, 'agy-trailing-checkpoint.jsonl');
  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Run task' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done' }),
    JSON.stringify({ step_index: 2, type: 'CHECKPOINT', status: 'DONE', content: 'Ordinary checkpoint' }),
  ];
  writeFileSync(transcript, lines.join('\n') + '\n');

  assert.equal(readAgyLastCompletedAnchor(transcript), 'step-1');
  assert.deepEqual(inspectNativeAnchor('agy', lines, 'step-1', true), { compacted: false, atTail: true });

  const pA = store.createPoint({ goalId: goal.id, taskId: task.id, harness: 'agy', title: 'A', prompt: 'Run task' }).point;
  store.updatePointRuntime(pA.id, {
    status: 'done', nativeSessionId: 'agy-ckpt-1', nativeAnchorId: 'step-1', nativeSessionPath: transcript, sessionVersion: 1,
  });
  const pB = store.createPoint({
    goalId: goal.id, taskId: task.id, harness: 'agy', title: 'B', prompt: 'Next', dependsOn: [pA.id],
  }).point;

  const resumePlan = planPointContext({
    goal, task, point: store.getPoint(pA.id)!, allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
    previousRuns: [], apiUrl: 'http://127.0.0.1:4319', cliPath: 'trifold', mode: 'resume',
  });
  assert.equal(resumePlan.sessionStrategy, 'resume_self');

  const appendPlan = planPointContext({
    goal, task, point: store.getPoint(pB.id)!, allPoints: store.listPoints(goal.id), edges: store.listEdges(goal.id),
    previousRuns: [], apiUrl: 'http://127.0.0.1:4319', cliPath: 'trifold', mode: 'auto',
  });
  assert.equal(appendPlan.sessionStrategy, 'append_upstream');
  assert.equal(appendPlan.inheritNativeAnchorId, null);
});
