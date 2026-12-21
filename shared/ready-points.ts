import { standingDecisions } from './human-gate.ts';
import {
  ATTACHMENT_URL, isRemoteHarnessGoal, supportsRemoteHarness,
  type Edge, type Goal, type HarnessKind, type Point, type PointContextPlan, type Run, type Task, type TrifoldSettings,
} from './types.ts';

// Shutdown is not a user stop. Only the latter (or an unconfirmed remote shutdown) rules out automatic dispatch.
export const SHUT_DOWN = 'Trifold shut down before completion';
export const SHUT_DOWN_REMOTE_UNCONFIRMED = `${SHUT_DOWN} (remote process exit unconfirmed)`;

export function stoppedByPerson(run: Run | undefined): boolean {
  return run?.status === 'stopped' && run.error !== SHUT_DOWN;
}

export function unsupportedRemoteHarnessMessage(harness: HarnessKind): string {
  return `Remote harness mode currently supports only Codex (got "${harness}"). Switch this Point to codex or change the Goal to local-ssh.`;
}

export function findRemoteAttachmentError(texts: Iterable<string | null | undefined>): string | null {
  const refs = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.match(ATTACHMENT_URL) ?? []) refs.add(match);
  }
  if (refs.size) {
    return `Remote harness mode does not support local image attachments (${refs.size} attachment reference(s) found). Remove attached images or switch the Goal to local-ssh.`;
  }
  return null;
}

export function collectRemoteInputTexts(args: {
  goal: Goal;
  task?: Task | null;
  point: Point;
  allPoints: Point[];
  edges: Edge[];
  plan?: Pick<PointContextPlan, 'compiledPrompt' | 'sessionStrategy' | 'inheritFromPointId'> | null;
  extraInstruction?: string;
}): string[] {
  const texts: string[] = [];
  const push = (value: string | null | undefined) => {
    if (value) texts.push(value);
  };
  push(args.plan?.compiledPrompt);
  push(args.goal.title);
  push(args.goal.description);
  push(args.task?.title);
  push(args.task?.description);
  push(args.point.title);
  push(args.point.prompt);
  push(args.point.pendingQuestion?.question);
  push(args.point.pendingQuestion?.answer);
  push(args.extraInstruction);
  for (const d of standingDecisions(args.point.decisions)) {
    push(d.question);
    push(d.answer);
  }
  if (args.plan?.sessionStrategy === 'resume_self') {
    push(args.point.conclusion?.summary);
    for (const h of args.point.conclusion?.highlights ?? []) push(h);
    for (const a of args.point.conclusion?.artifacts ?? []) push(a);
  }
  const upstreamIds = new Set(
    args.edges.filter(e => e.toPointId === args.point.id && e.fromPointId !== args.point.id).map(e => e.fromPointId),
  );
  for (const u of args.allPoints) {
    if (!upstreamIds.has(u.id)) continue;
    push(u.title);
    push(u.conclusion?.summary);
    for (const h of u.conclusion?.highlights ?? []) push(h);
    for (const a of u.conclusion?.artifacts ?? []) push(a);
    for (const d of standingDecisions(u.decisions)) {
      push(d.question);
      push(d.answer);
    }
    if (!u.conclusion?.summary) {
      push(u.pendingQuestion?.question);
      push(u.prompt);
    } else if (args.plan?.inheritFromPointId === u.id) {
      push(u.prompt);
    }
  }
  return texts;
}

/** Shared pre-dispatch validation for a Point in a `remote-harness` Goal (used by server scheduler and CLI previews). */
export function remoteHarnessCandidateError(
  goal: Goal,
  point: Point,
  opts: {
    harness?: HarnessKind;
    model?: string | null;
    extraInstruction?: string;
    allPoints: Point[];
    edges: Edge[];
    task?: Task | null;
    settings?: Pick<TrifoldSettings, 'defaultModels'> | null;
    plan?: Pick<PointContextPlan, 'compiledPrompt' | 'sessionStrategy' | 'inheritFromPointId'> | null;
  },
): string | null {
  if (!isRemoteHarnessGoal(goal)) return null;
  const harness = opts.harness ?? point.harness;
  if (!supportsRemoteHarness(harness)) return unsupportedRemoteHarnessMessage(harness);
  const model = opts.model || (point.harness === harness && point.model) || opts.settings?.defaultModels[harness] || 'default';
  if (model !== 'default' && /^-|[\0\r\n]/.test(model)) {
    return 'Invalid model name for remote harness';
  }
  return findRemoteAttachmentError(collectRemoteInputTexts({
    goal,
    task: opts.task,
    point,
    allPoints: opts.allPoints,
    edges: opts.edges,
    plan: opts.plan,
    extraInstruction: opts.extraInstruction,
  }));
}

/**
 * IDs of Points with unfinished work anywhere before them. Direct inputs are not enough: while earlier work is being
 * redone, the steps after it still hold results, or a person's decision, based on the old version.
 */
export function blockedPointIds(points: Point[], edges: Edge[]): Set<string> {
  const done = new Set(points.filter(p => p.status === 'done').map(p => p.id));
  const outgoing = new Map<string, string[]>();
  const blocked = new Set<string>();
  for (const { fromPointId, toPointId } of edges) {
    const list = outgoing.get(fromPointId);
    if (list) list.push(toPointId);
    else outgoing.set(fromPointId, [toPointId]);
    if (!done.has(fromPointId)) blocked.add(toPointId);
  }
  // A Set visits the IDs added during the loop too.
  for (const id of blocked) {
    for (const next of outgoing.get(id) ?? []) blocked.add(next);
  }
  return blocked;
}

export function getReadyPoints(points: Point[], edges: Edge[], includeStale = false): Point[] {
  const blocked = blockedPointIds(points, edges);
  return points.filter(p => !blocked.has(p.id) &&
    (p.status === 'pending' || (includeStale && p.status === 'stale')));
}
