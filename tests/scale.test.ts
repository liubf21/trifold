import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { assessGoal } from '../server/src/core/attention.ts';
import {
  EdgeConflictError,
  GOAL_DESCRIPTION_CHANGED,
  getReadyPoints,
  propagateGoalStale,
  propagateStale,
  wouldCreateCycle,
} from '../server/src/core/graph.ts';
import { TrifoldStore } from '../server/src/core/store.ts';
import { HARNESSES, archivedTaskIds } from '../shared/types.ts';
import type { GoalUsageLedger, GoalUsageSummary, Point, RunUsage, SessionStrategy } from '../shared/types.ts';
import { computeGraphLayout } from '../web/src/lib/layout.ts';

function openStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'trifold-scale-'));
  const store = new TrifoldStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { dir, store };
}

test('large DAG with archived Tasks keeps scheduling, stale propagation, layout and cycle checks accurate', t => {
  const { dir, store } = openStore(t);
  const taskCount = 30;
  const archivedCount = 24;
  const pointsPerTask = 20;
  const totalPoints = taskCount * pointsPerTask; // 600 Points

  const goal = store.createGoal({ title: 'Long-lived migration', cwd: dir, description: 'Initial brief' });
  const taskIds: string[] = [];
  const taskPoints: string[][] = [];

  store.transaction(() => {
    for (let ti = 0; ti < taskCount; ti++) {
      const task = store.createTask({ goalId: goal.id, title: `Task ${ti + 1}` });
      taskIds.push(task.id);
      const ids: string[] = [];
      for (let pi = 0; pi < pointsPerTask; pi++) {
        // Chain within each task plus a skip edge every 4 steps for realistic DAG fan-in/fan-out.
        const dependsOn: string[] = [];
        if (pi > 0) dependsOn.push(ids[pi - 1]!);
        if (pi >= 4 && pi % 4 === 0) dependsOn.push(ids[pi - 4]!);
        // Wire each active task's entry point to completed outputs of two archived tasks.
        if (ti >= archivedCount && pi === 0) {
          const prevArchiveA = taskPoints[ti - archivedCount]!;
          const prevArchiveB = taskPoints[ti - archivedCount + 6]!;
          dependsOn.push(prevArchiveA.at(-1)!, prevArchiveB.at(-1)!);
        }
        const { point } = store.createPoint({
          goalId: goal.id,
          taskId: task.id,
          title: `T${ti + 1}-P${pi + 1}`,
          prompt: `Execute step ${pi + 1} of task ${ti + 1}`,
          harness: HARNESSES[(ti + pi) % HARNESSES.length],
          dependsOn,
        });
        ids.push(point.id);
      }
      taskPoints.push(ids);
    }

    // Complete all archived tasks except two sentinel points:
    // - one archived failed point (should not block active auto-advance)
    // - one archived pending point feeding an active task (should still block that dependent)
    for (let ti = 0; ti < archivedCount; ti++) {
      for (let pi = 0; pi < pointsPerTask; pi++) {
        const id = taskPoints[ti]![pi]!;
        if (ti === 1 && pi === pointsPerTask - 1) {
          // Feeds active task index 1 (ti = 25); leave pending to verify cross-archive blocking.
          continue;
        }
        if (ti === 2 && pi === pointsPerTask - 1) {
          // Feeds active task index 2 (ti = 26), mark failed to verify archived failure handling.
          store.updatePoint(id, { status: 'failed' });
          continue;
        }
        store.updatePoint(id, { status: 'done' });
      }
      store.updateTask(taskIds[ti]!, { archived: true });
    }

    // Active task 0 (ti = 24): first 5 done, step 6 is an answered human gate (done), rest pending.
    for (let pi = 0; pi < 5; pi++) {
      store.updatePoint(taskPoints[archivedCount]![pi]!, { status: 'done' });
    }
    store.updatePoint(taskPoints[archivedCount]![5]!, {
      status: 'done',
      pendingQuestion: {
        question: 'Approve phase rollout?',
        options: ['Ship', 'Hold'],
        askedAt: '2026-01-01T00:00:00.000Z',
        answer: 'Ship',
        answeredAt: '2026-01-01T01:00:00.000Z',
      },
    });
  });

  const snapshot = store.getGoalGraphSnapshot(goal.id, []);
  assert.ok(snapshot);
  assert.equal(snapshot.tasks.length, taskCount);
  assert.equal(snapshot.points.length, totalPoints);
  assert.equal(snapshot.edges.length, taskCount * (pointsPerTask - 1 + 4) + (taskCount - archivedCount) * 2);

  // Cycle detection across archive boundaries must reject deep back-edges and allow valid forward edges.
  const archivedRoot = taskPoints[0]![0]!;
  const activeLeaf = taskPoints[archivedCount]!.at(-1)!;
  assert.equal(wouldCreateCycle(snapshot.edges, activeLeaf, archivedRoot), true);
  assert.throws(() => store.createEdge({ goalId: goal.id, fromPointId: activeLeaf, toPointId: archivedRoot }), EdgeConflictError);
  assert.equal(wouldCreateCycle(snapshot.edges, archivedRoot, activeLeaf), false);

  // Active scheduling via getReadyPoints & assessGoal:
  // - Active task 0 (ti=24): first 6 done -> step 7 (index 6) is ready.
  // - Active task 1 (ti=25): blocked by archived pending point (ti=1, last).
  // - Active task 2 (ti=26): blocked by archived failed point (ti=2, last).
  // - Active tasks 3..5 (ti=27..29): archived inputs are done -> step 1 (index 0) is ready.
  const archivedSet = archivedTaskIds(snapshot.tasks);
  assert.equal(archivedSet.size, archivedCount);
  const activePoints = snapshot.points.filter(p => !archivedSet.has(p.taskId));
  const readyActive = getReadyPoints(snapshot.points, snapshot.edges).filter(p => !archivedSet.has(p.taskId));
  assert.deepEqual(
    readyActive.map(p => p.id).sort(),
    [
      taskPoints[archivedCount]![6]!,
      taskPoints[archivedCount + 3]![0]!,
      taskPoints[archivedCount + 4]![0]!,
      taskPoints[archivedCount + 5]![0]!,
    ].sort(),
  );

  // assessGoal ignores archived failures/pending work and produces a stable cursor.
  const view = assessGoal(snapshot);
  assert.equal(view.failed.length, 0);
  assert.equal(view.ready.length, 4);
  assert.equal(assessGoal(snapshot, view.cursor).reason, null);

  // Frontend layout on full 600-point graph vs active-only archived view.
  const activeTasks = snapshot.tasks.filter(task => !task.archived);
  const byId = new Map(snapshot.points.map(p => [p.id, p]));
  const archivedInputs = new Map<string, Point[]>();
  for (const edge of snapshot.edges) {
    const from = byId.get(edge.fromPointId);
    const to = byId.get(edge.toPointId);
    if (!from || !to || !archivedSet.has(from.taskId) || archivedSet.has(to.taskId)) continue;
    const list = archivedInputs.get(to.id);
    if (list) list.push(from);
    else archivedInputs.set(to.id, [from]);
  }
  assert.equal(archivedInputs.size, taskCount - archivedCount);

  const activeLayout = computeGraphLayout(activeTasks, activePoints, snapshot.edges, [], archivedInputs);
  assert.equal(activeLayout.lanes.length, taskCount - archivedCount);
  assert.equal(activeLayout.nodes.length, activePoints.length);
  assert.equal(activeLayout.edges.length, (taskCount - archivedCount) * (pointsPerTask - 1 + 4));
  for (const layoutEdge of activeLayout.edges) {
    const from = activeLayout.nodesById.get(layoutEdge.edge.fromPointId)!;
    const to = activeLayout.nodesById.get(layoutEdge.edge.toPointId)!;
    assert.ok(from.col < to.col, `expected monotonic column order: ${from.point.id} -> ${to.point.id}`);
  }
  for (const node of activeLayout.nodes) {
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
  }

  const fullLayout = computeGraphLayout(snapshot.tasks, snapshot.points, snapshot.edges, [], new Map());
  assert.equal(fullLayout.lanes.length, taskCount);
  assert.equal(fullLayout.nodes.length, totalPoints);
  assert.equal(fullLayout.edges.length, snapshot.edges.length);
  assert.ok(fullLayout.height > activeLayout.height);

  // Changing Goal.description preserves all archived conclusions, invalidates active done points,
  // and reopens the answered non-worker human gate to needs_human instead of stale.
  const staledByGoal = propagateGoalStale(store, goal.id, GOAL_DESCRIPTION_CHANGED);
  assert.equal(staledByGoal.length, 6);
  for (let ti = 0; ti < archivedCount; ti++) {
    for (let pi = 0; pi < pointsPerTask; pi++) {
      if ((ti === 1 || ti === 2) && pi === pointsPerTask - 1) continue;
      assert.equal(store.getPoint(taskPoints[ti]![pi]!)?.status, 'done');
    }
  }
  for (let pi = 0; pi < 5; pi++) {
    assert.equal(store.getPoint(taskPoints[archivedCount]![pi]!)?.status, 'stale');
  }
  const reopenedGate = store.getPoint(taskPoints[archivedCount]![5]!)!;
  assert.equal(reopenedGate.status, 'needs_human');
  assert.equal(reopenedGate.pendingQuestion?.answer, 'Ship');

  // Direct semantic invalidation on an archived point still propagates across archive boundaries.
  store.updatePoint(taskPoints[archivedCount + 3]![0]!, { status: 'done' });
  store.updatePoint(taskPoints[archivedCount + 3]![1]!, { status: 'done' });
  const archivedAnchor = taskPoints[3]!.at(-1)!; // feeds active task 3 (ti=27)
  const staledDownstream = propagateStale(store, archivedAnchor, 'Archived source revised');
  assert.deepEqual(
    staledDownstream.sort(),
    [taskPoints[archivedCount + 3]![0]!, taskPoints[archivedCount + 3]![1]!].sort(),
  );
});

test('usage aggregation stays consistent across 1200 runs with mixed strategies and missing counters', t => {
  const { dir, store } = openStore(t);
  const taskCount = 20;
  const pointsPerTask = 30;
  const runsPerPoint = 2;
  const totalPoints = taskCount * pointsPerTask; // 600 Points
  const totalRuns = totalPoints * runsPerPoint;  // 1,200 Runs

  const goal = store.createGoal({ title: 'Usage ledger scale', cwd: dir });
  const strategies: Array<SessionStrategy | null> = ['fresh', 'append_upstream', 'fork_upstream', 'resume_self', null];
  const expectedStrategies: Record<SessionStrategy | 'unknown', number> = {
    fresh: 0,
    append_upstream: 0,
    fork_upstream: 0,
    resume_self: 0,
    unknown: 0,
  };

  let expectedInput = 0;
  let expectedCached = 0;
  let expectedUncached = 0;
  let expectedOutput = 0;
  let expectedCost = 0;
  let expectedObservedInput = 0;
  let expectedObservedCached = 0;
  let expectedObservedOutput = 0;
  let expectedObservedCost = 0;
  let expectedCompactions = 0;
  let expectedObservedCompactions = 0;

  const taskIds: string[] = [];
  const pointIds: string[] = [];

  store.transaction(() => {
    for (let ti = 0; ti < taskCount; ti++) {
      const task = store.createTask({ goalId: goal.id, title: `Lane ${ti + 1}` });
      taskIds.push(task.id);
      if (ti < 15) store.updateTask(task.id, { archived: true });

      for (let pi = 0; pi < pointsPerTask; pi++) {
        const harness = HARNESSES[(ti + pi) % HARNESSES.length];
        const { point } = store.createPoint({
          goalId: goal.id,
          taskId: task.id,
          title: `Point ${ti}-${pi}`,
          prompt: 'Measure usage',
          harness,
        });
        pointIds.push(point.id);

        for (let ri = 0; ri < runsPerPoint; ri++) {
          const seq = (ti * pointsPerTask + pi) * runsPerPoint + ri;
          const strategy = strategies[seq % strategies.length]!;
          expectedStrategies[strategy ?? 'unknown'] += 1;

          const run = store.createRun({
            pointId: point.id,
            goalId: goal.id,
            harness,
            model: 'default',
            mode: strategy === 'resume_self' ? 'resume' : 'fresh',
            sessionStrategy: strategy,
            eventsPath: join(dir, `${point.id}-${ri}.jsonl`),
            compiledPrompt: 'Measure usage',
          });

          // Leave every 6th run without usage to verify missing counters are never coerced to zero.
          let usage: RunUsage | null = null;
          if (seq % 6 !== 0) {
            const inputTokens = 1000 + (seq % 7) * 200;
            const cachedInputTokens = seq % 3 === 0 ? undefined : Math.floor(inputTokens / 2);
            const outputTokens = 250 + (seq % 5) * 50;
            const costUsd = seq % 4 === 0 ? undefined : 0.01;
            const compactionFallbacks = strategy === 'fresh' ? (seq % 10 === 0 ? 1 : 0) : undefined;
            usage = {
              inputTokens,
              ...(cachedInputTokens !== undefined && { cachedInputTokens }),
              outputTokens,
              ...(costUsd !== undefined && { costUsd }),
              ...(compactionFallbacks !== undefined && { compactionFallbacks }),
              durationMs: 1200,
            };

            expectedInput += inputTokens;
            expectedObservedInput += 1;
            if (cachedInputTokens !== undefined) {
              expectedCached += cachedInputTokens;
              expectedUncached += inputTokens - cachedInputTokens;
              expectedObservedCached += 1;
            }
            expectedOutput += outputTokens;
            expectedObservedOutput += 1;
            if (costUsd !== undefined) {
              expectedCost += costUsd;
              expectedObservedCost += 1;
            }
            if (compactionFallbacks !== undefined) {
              expectedCompactions += compactionFallbacks;
              expectedObservedCompactions += 1;
            }
          }
          store.updateRun(run.id, { status: 'done', usage });
        }
      }
    }
  });

  const ledger = store.getGoalUsage(goal.id, false) as GoalUsageLedger | null;
  const summary = store.getGoalUsage(goal.id, true) as GoalUsageSummary | null;
  assert.ok(ledger && summary);
  assert.deepEqual(summary.usage, ledger.usage);

  assert.equal(ledger.usage.runCount, totalRuns);
  assert.equal(ledger.usage.inputTokens, expectedInput);
  assert.equal(ledger.usage.cachedInputTokens, expectedCached);
  assert.equal(ledger.usage.uncachedInputTokens, expectedUncached);
  assert.equal(ledger.usage.outputTokens, expectedOutput);
  assert.equal(ledger.usage.reasoningTokens, null);
  assert.equal(ledger.usage.observed.reasoningTokens, 0);
  assert.equal(ledger.usage.observed.inputTokens, expectedObservedInput);
  assert.equal(ledger.usage.observed.cachedInputTokens, expectedObservedCached);
  assert.equal(ledger.usage.observed.outputTokens, expectedObservedOutput);
  assert.equal(ledger.usage.observed.costUsd, expectedObservedCost);
  assert.equal(ledger.usage.compactionFallbacks, expectedCompactions);
  assert.equal(ledger.usage.observed.compactionFallbacks, expectedObservedCompactions);
  assert.ok(Math.abs((ledger.usage.costUsd ?? 0) - expectedCost) < 1e-9);
  assert.deepEqual(ledger.usage.strategies, expectedStrategies);

  // Task and Point ledgers must partition the exact Goal totals.
  assert.equal(Object.keys(ledger.byTask).length, taskCount);
  assert.equal(Object.keys(ledger.byPoint).length, totalPoints);
  const sumTasks = (pick: (u: GoalUsageSummary['usage']) => number | null) =>
    taskIds.reduce((acc, id) => acc + (pick(ledger.byTask[id]!) ?? 0), 0);
  const sumPoints = (pick: (u: GoalUsageSummary['usage']) => number | null) =>
    pointIds.reduce((acc, id) => acc + (pick(ledger.byPoint[id]!) ?? 0), 0);

  assert.equal(sumTasks(u => u.runCount), totalRuns);
  assert.equal(sumPoints(u => u.runCount), totalRuns);
  assert.equal(sumTasks(u => u.inputTokens), expectedInput);
  assert.equal(sumPoints(u => u.inputTokens), expectedInput);
  assert.equal(sumTasks(u => u.cachedInputTokens), expectedCached);
  assert.equal(sumPoints(u => u.cachedInputTokens), expectedCached);
  assert.equal(sumTasks(u => u.outputTokens), expectedOutput);
  assert.equal(sumPoints(u => u.outputTokens), expectedOutput);
});

test('graph snapshot omits compiledPrompt and stays compact across 600 points and 1200 runs with 8 KB prompts', t => {
  const { dir, store } = openStore(t);
  const taskCount = 20;
  const pointsPerTask = 30;
  const runsPerPoint = 2;
  const prompt8k = 'p'.repeat(8 * 1024);
  const goal = store.createGoal({ title: 'Snapshot payload scale', cwd: dir });

  store.transaction(() => {
    for (let ti = 0; ti < taskCount; ti++) {
      const task = store.createTask({ goalId: goal.id, title: `Lane ${ti + 1}` });
      for (let pi = 0; pi < pointsPerTask; pi++) {
        const harness = HARNESSES[(ti + pi) % HARNESSES.length];
        const { point } = store.createPoint({
          goalId: goal.id,
          taskId: task.id,
          title: `Point ${ti}-${pi}`,
          prompt: `Run step ${ti}-${pi}`,
          harness,
        });
        for (let ri = 0; ri < runsPerPoint; ri++) {
          const run = store.createRun({
            goalId: goal.id,
            pointId: point.id,
            harness,
            model: 'default',
            mode: ri === 0 ? 'fresh' : 'resume',
            sessionStrategy: ri === 0 ? 'fresh' : 'resume_self',
            eventsPath: join(dir, 'runs', `${point.id}-${ri}.jsonl`),
            compiledPrompt: prompt8k,
          });
          store.updateRun(run.id, { status: 'done', endedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() });
        }
        store.updatePoint(point.id, {
          status: 'done',
          conclusion: {
            summary: `Completed ${ti}-${pi}`,
            artifacts: [],
            highlights: [],
            updatedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
            source: 'agent_commit',
          },
        });
      }
    }
  });

  const snapshot = store.getGoalGraphSnapshot(goal.id, [])!;
  assert.ok(snapshot);
  const allRuns = Object.values(snapshot.runsByPoint).flat();
  assert.equal(allRuns.length, taskCount * pointsPerTask * runsPerPoint);
  assert.ok(allRuns.every(r => !('compiledPrompt' in r)), 'snapshot runs must omit compiledPrompt');

  const snapshotBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  assert.ok(
    snapshotBytes <= 3_500 * 1024,
    `expected graph snapshot <= 3500 KB, got ${(snapshotBytes / 1024).toFixed(1)} KB`,
  );

  // Full run detail remains retrievable on demand via getRun.
  const firstRun = store.getRun(allRuns[0]!.id);
  assert.equal(firstRun?.compiledPrompt, prompt8k);

  // Inbox summary across the 600-point goal stays tiny.
  const inbox = store.getInboxSummary([]);
  assert.equal(inbox.goals.length, 1);
  assert.equal(inbox.goals[0]!.items.length, 0);
  const inboxBytes = Buffer.byteLength(JSON.stringify(inbox), 'utf8');
  assert.ok(inboxBytes < 10 * 1024, `expected inbox summary < 10 KB, got ${inboxBytes} bytes`);
});

