import { starter } from '../../../shared/starter.ts';
import type { EventBusLike } from '../../../shared/interfaces.ts';
import { HARNESSES } from '../../../shared/types.ts';
import type { TransactionalStore } from '../core/graph.ts';
import { resolveHarnessBin } from '../harnesses/detect.ts';

export function ensureStarterGoal(
  store: TransactionalStore,
  eventBus: EventBusLike,
  defaultCwd: string,
  resolveBin = resolveHarnessBin,
): void {
  const goalId = store.transaction(() => {
    if (store.listGoals().length) return;

    // Startup is synchronous. Leave version and configuration checks to the health probe.
    const harness = HARNESSES.find(resolveBin) ?? HARNESSES[0];
    const goal = store.createGoal({ ...starter.goal, cwd: defaultCwd });
    const task = store.createTask({ goalId: goal.id, title: starter.task });
    const defaults = { goalId: goal.id, taskId: task.id, harness, lockedByHuman: true };
    const { point: choice } = store.createPoint({ ...defaults, ...starter.choice });
    store.updatePoint(choice.id, {
      status: 'needs_human',
      pendingQuestion: {
        question: starter.question,
        options: Object.values(starter.options),
        askedAt: new Date().toISOString(),
      },
    });

    const { point: flow } = store.createPoint({ ...defaults, ...starter.flow, dependsOn: [choice.id] });
    const { point: tests } = store.createPoint({ ...defaults, ...starter.tests, dependsOn: [choice.id] });
    store.createPoint({ ...defaults, ...starter.ticket, dependsOn: [flow.id, tests.id] });
    return goal.id;
  });

  if (goalId) {
    eventBus.publish({ type: 'graph.changed', goalId });
    eventBus.publish({ type: 'goals.changed' });
  }
}
