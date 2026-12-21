import { starter } from '../../../shared/starter.ts';
import type { Goal, Point, Task } from '../../../shared/types.ts';
import { language, tr } from './i18n.ts';

// The server seeds this exercise before it knows the browser's language.
// Localize only display copies. Keep the original snapshot for persistence and runs.
export function showEnglishStarter(goal?: Goal) {
  return language() === 'en' && goal?.title === starter.goal.title && goal.description === starter.goal.description;
}

export function goalLabel(goal: Goal) {
  return showEnglishStarter(goal) ? 'Starter · Add a to-do feature' : goal.title;
}

export function goalDescription(goal: Goal) {
  return showEnglishStarter(goal)
    ? 'Write a development ticket for a new to-do list feature using only the given details.'
    : goal.description;
}

export function displayTasks(goal: Goal, tasks: Task[]): Task[] {
  if (language() !== 'en') return tasks;
  const example = showEnglishStarter(goal);
  return tasks.map(task => {
    if (example && task.title === starter.task) {
      return { ...task, title: 'Pick a feature → Design and test → Write a ticket' };
    }
    // The API seeds an empty first task. Never translate arbitrary task text.
    if (task.position === 0 && !task.description && task.title === '主线任务') {
      return { ...task, title: tr('主线任务') };
    }
    return task;
  });
}

const titles = new Map([
  [starter.choice.title, 'Pick a feature'],
  [starter.flow.title, 'Design the user flow'],
  [starter.tests.title, 'Write test cases'],
  [starter.ticket.title, 'Write the development ticket'],
]);
const briefs = new Map([
  [starter.choice.prompt, 'Pick a feature and click Save decision. No AI needed.'],
  [starter.flow.prompt, 'Show three user actions and how the app responds to each.'],
  [starter.tests.prompt, 'Give actions and expected results for a typical case and an edge case.'],
  [starter.ticket.prompt, 'Use both drafts to list the feature, user actions and acceptance criteria.'],
]);
const features = new Map([
  [starter.options.bulk, 'Complete multiple tasks'],
  [starter.options.priority, 'Sort by priority'],
  [starter.options.reminders, 'Due date reminders'],
]);

export function starterPoint(point: Point): Point {
  const title = titles.get(point.title);
  if (!title) return point;
  const asked = point.pendingQuestion;
  const question = asked?.question === starter.question && !point.lastRunId ? {
    ...asked, question: 'What would you add to your to-do list app?', options: asked.options.map(o => features.get(o) ?? o),
    answer: asked.answer && (features.get(asked.answer) ?? asked.answer),
  } : asked;
  const decisions = point.decisions.map(d => d.question === starter.question ? {
    ...d, question: 'What would you add to your to-do list app?', options: d.options.map(o => features.get(o) ?? o),
    answer: features.get(d.answer) ?? d.answer,
  } : d);
  const decision = starter.question + ' → 拍板决定：';
  const result = point.conclusion;
  // A choice saved before decisions were records added the same line to the brief, result and highlights.
  if (point.title === starter.choice.title && result?.source === 'human_edit' &&
      result.summary.startsWith(decision) && point.prompt === starter.choice.prompt + '\n\n' + result.summary) {
    const summary = 'Decision: ' + result.summary.slice(decision.length);
    return {
      ...point, title, prompt: summary, pendingQuestion: question, decisions,
      conclusion: { ...result, summary, highlights: result.highlights.filter(h => !h.startsWith(decision)) },
    };
  }

  const prompt = briefs.get(point.prompt);
  if (!prompt) return point;
  return {
    ...point, title, prompt,
    pendingQuestion: question, decisions,
  };
}
