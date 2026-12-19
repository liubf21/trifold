import assert from 'node:assert/strict';
import test from 'node:test';
import { splitBrief } from '../web/src/lib/decisions.ts';

// The server appends "question → 拍板决定：answer" to the brief; see the answer route.
const decided = (brief: string, ...pairs: [string, string][]) =>
  [brief, ...pairs.map(([q, a]) => `${q ? q + ' → ' : ''}拍板决定：${a}`)].filter(Boolean).join('\n\n');
// A Run is sent the brief as it is then, between other lines.
const sent = (brief: string, answer?: string) => ({ prompt: `Point: Demo (p_1, v1)\n${brief}\nUpstream cards:`, answer });
// The Runs of a Point whose questions were each answered with "continue", newest first as the app keeps them.
const answered = (brief: string, ...pairs: [string, string][]) =>
  [sent(brief), ...pairs.map((pair, i) => sent(decided(brief, ...pairs.slice(0, i + 1)), pair[1]))].reverse();

test('decisions a run was started by are split off the brief, oldest first', () => {
  const brief = 'Write the report.\n\nKeep it short.';
  const pairs: [string, string][] = [['Which format?', 'PDF'], ['', 'Ship on Monday']];
  assert.deepEqual(splitBrief(decided(brief, ...pairs), { runs: answered(brief, ...pairs) }), {
    brief, decisions: [{ question: 'Which format?', answer: 'PDF' }, { question: '', answer: 'Ship on Monday' }],
  });
});

test('a long question and a long answer keep their paragraphs', () => {
  const plan = 'Here is the plan.\n\n1. Draft\n\n2. Review';
  const answer = 'Do step 1.\n\nSkip step 2.';
  const pairs: [string, string][] = [['First?', 'Yes.\n\nBut slowly.'], [plan, answer]];
  // The previous answer shows where the second question starts, the first prompt where the first one does.
  assert.deepEqual(splitBrief(decided('Brief.\n\nMore.', ...pairs), { runs: answered('Brief.\n\nMore.', ...pairs) }), {
    brief: 'Brief.\n\nMore.', decisions: [{ question: 'First?', answer: 'Yes.\n\nBut slowly.' }, { question: plan, answer }],
  });
  // So does the question a human gate keeps, without any Run.
  assert.deepEqual(splitBrief(decided('Brief.', [plan, answer]), { runs: [], kept: { question: plan, answer } }),
    { brief: 'Brief.', decisions: [{ question: plan, answer }] });
});

test('a decision saved without a run is confirmed by the highlights', () => {
  const prompt = decided('Brief.', ['Plan A.\n\nOr plan B?', 'A'], ['Sure?', 'Yes']);
  const runs = [sent(prompt, 'Yes'), sent('Brief.')];
  assert.deepEqual(splitBrief(prompt, { runs, lines: ['Plan A.\n\nOr plan B? → 拍板决定：A', 'unrelated'] }), {
    brief: 'Brief.',
    decisions: [{ question: 'Plan A.\n\nOr plan B?', answer: 'A' }, { question: 'Sure?', answer: 'Yes' }],
  });
});

test('text no record settles stays in the brief', () => {
  const mention = 'Explain why the server appends「问题 → 拍板决定：回答」to the brief.\n\nThen fix it.';
  assert.deepEqual(splitBrief(mention, { runs: [sent(mention)] }), { brief: mention, decisions: [] });
  // An answer no record keeps ends the list there.
  const prompt = decided(mention, ['Old?', 'unrecorded'], ['New?', 'Go']);
  assert.deepEqual(splitBrief(prompt, { runs: [sent(prompt, 'Go'), sent(mention)] }), {
    brief: decided(mention, ['Old?', 'unrecorded']), decisions: [{ question: 'New?', answer: 'Go' }],
  });
  // A recorded answer whose question no record places is left as text.
  const unplaced = decided('Brief.', ['Plan.\n\nGo?', 'Yes']);
  assert.deepEqual(splitBrief(unplaced, { runs: [], kept: { question: 'Another question', answer: 'Yes' } }), { brief: unplaced, decisions: [] });
  assert.deepEqual(splitBrief(unplaced, { runs: [{ prompt: 'Resume point p_1.', answer: 'Yes' }] }), { brief: unplaced, decisions: [] });
  assert.deepEqual(splitBrief('', { runs: [sent('', 'x')] }), { brief: '', decisions: [] });
  assert.deepEqual(splitBrief(decided('', ['Q?', 'x']), { runs: answered('', ['Q?', 'x']) }), { brief: '', decisions: [{ question: 'Q?', answer: 'x' }] });
});

test('a brief that starts with blank lines is split without hanging', () => {
  const brief = '\n\nCheck limits';
  const runs = [sent('unrelated later prompt'), ...answered(brief, ['Proceed?', 'Approve'])];
  assert.deepEqual(splitBrief(decided(brief, ['Proceed?', 'Approve']), { runs }),
    { brief, decisions: [{ question: 'Proceed?', answer: 'Approve' }] });
  // Nothing places the question here, so the text stays whole.
  const whole = '\n\nProceed? → 拍板决定：Approve';
  assert.deepEqual(splitBrief(whole, { runs: [], kept: { question: 'Other', answer: 'Approve' } }), { brief: whole.trimEnd(), decisions: [] });
});

test('a brief edited after a decision keeps its new text out of the question', () => {
  const pair: [string, string] = ['Proceed?', 'Approve'];
  const runs = answered('Check limits', pair);
  const one = [{ question: 'Proceed?', answer: 'Approve' }];
  // The original request was rewritten.
  assert.deepEqual(splitBrief(decided('REVISED REQUIREMENT', pair), { runs }), { brief: 'REVISED REQUIREMENT', decisions: one });
  // It stays so after a Run was sent the rewritten brief.
  assert.deepEqual(splitBrief(decided('REVISED REQUIREMENT', pair), { runs: [sent(decided('REVISED REQUIREMENT', pair)), ...runs] }),
    { brief: 'REVISED REQUIREMENT', decisions: one });
  // A paragraph was added between the request and the decision.
  assert.deepEqual(splitBrief(decided('Check limits\n\nAlso check the logs.', pair), { runs }),
    { brief: 'Check limits\n\nAlso check the logs.', decisions: one });
  // A paragraph was added after the decision: the brief no longer ends with it, so it is shown as written.
  const appended = decided('Check limits', pair) + '\n\nAlso check the logs.';
  assert.deepEqual(splitBrief(appended, { runs }), { brief: appended, decisions: [] });
  // A paragraph was added between two decisions: the later one is listed, the rest is shown as written.
  const two: [string, string][] = [['Which format?', 'PDF'], ['Sure?', 'Yes']];
  const between = decided('Brief.', two[0]) + '\n\nNEW PARAGRAPH\n\n' + decided('', two[1]);
  assert.deepEqual(splitBrief(between, { runs: answered('Brief.', ...two) }),
    { brief: decided('Brief.', two[0]) + '\n\nNEW PARAGRAPH', decisions: [{ question: 'Sure?', answer: 'Yes' }] });
  // A rewritten request above a question of several paragraphs: nothing says where the question starts.
  const plan: [string, string] = ['Plan.\n\n1. Draft\n\n2. Review', 'Go'];
  const rewritten = decided('REVISED', plan);
  assert.deepEqual(splitBrief(rewritten, { runs: answered('Check limits', plan) }), { brief: rewritten, decisions: [] });
});
