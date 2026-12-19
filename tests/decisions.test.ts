import assert from 'node:assert/strict';
import test from 'node:test';
import { splitBrief } from '../web/src/lib/decisions.ts';

// The server appends "question → 拍板决定：answer" to the brief; see the answer route.
const decided = (brief: string, ...pairs: [string, string][]) =>
  [brief, ...pairs.map(([q, a]) => `${q ? q + ' → ' : ''}拍板决定：${a}`)].filter(Boolean).join('\n\n');

test('decisions confirmed by a run are split off the brief, oldest first', () => {
  const prompt = decided('Write the report.\n\nKeep it short.', ['Which format?', 'PDF'], ['', 'Ship on Monday']);
  assert.deepEqual(splitBrief(prompt, { answers: ['PDF', 'Ship on Monday'] }), {
    brief: 'Write the report.\n\nKeep it short.',
    decisions: [{ question: 'Which format?', answer: 'PDF' }, { question: '', answer: 'Ship on Monday' }],
  });
});

test('a long question and a long answer keep their paragraphs', () => {
  const plan = 'Here is the plan.\n\n1. Draft\n\n2. Review';
  const answer = 'Do step 1.\n\nSkip step 2.';
  const prompt = decided('Brief.', ['First?', 'Yes.\n\nBut slowly.'], [plan, answer]);
  // The previous answer shows where the second question starts.
  assert.deepEqual(splitBrief(prompt, { answers: ['Yes.\n\nBut slowly.', answer] }).decisions,
    [{ question: 'First?', answer: 'Yes.\n\nBut slowly.' }, { question: plan, answer }]);
  // The first prompt shows where the first question starts.
  const first = splitBrief(decided('Brief.\n\nMore.', [plan, answer]), { answers: [answer], firstPrompt: 'Rules\n\nBrief.\n\nMore.\n\nEnd' });
  assert.deepEqual(first, { brief: 'Brief.\n\nMore.', decisions: [{ question: plan, answer }] });
  // So does the question a human gate keeps.
  assert.equal(splitBrief(decided('Brief.', [plan, answer]), { answers: [answer], questions: [plan] }).brief, 'Brief.');
  // Without a record, a question is one paragraph.
  assert.equal(splitBrief(decided('Brief.', [plan, answer]), { answers: [answer] }).decisions[0].question, '2. Review');
});

test('a decision saved without a run is confirmed by the highlights', () => {
  const prompt = decided('Brief.', ['Plan A.\n\nOr plan B?', 'A'], ['Sure?', 'Yes']);
  assert.deepEqual(splitBrief(prompt, { answers: ['Yes'], lines: ['Plan A.\n\nOr plan B? → 拍板决定：A', 'unrelated'] }), {
    brief: 'Brief.',
    decisions: [{ question: 'Plan A.\n\nOr plan B?', answer: 'A' }, { question: 'Sure?', answer: 'Yes' }],
  });
});

test('text no record confirms stays in the brief', () => {
  const mention = 'Explain why the server appends「问题 → 拍板决定：回答」to the brief.\n\nThen fix it.';
  assert.deepEqual(splitBrief(mention, { answers: [] }), { brief: mention, decisions: [] });
  const prompt = decided(mention, ['Old?', 'unrecorded'], ['New?', 'Go']);
  assert.deepEqual(splitBrief(prompt, { answers: ['Go'] }), {
    brief: decided(mention, ['Old?', 'unrecorded']), decisions: [{ question: 'New?', answer: 'Go' }],
  });
  assert.deepEqual(splitBrief('', { answers: ['x'] }), { brief: '', decisions: [] });
  assert.deepEqual(splitBrief(decided('', ['Q?', 'x']), { answers: ['x'] }), { brief: '', decisions: [{ question: 'Q?', answer: 'x' }] });
});
