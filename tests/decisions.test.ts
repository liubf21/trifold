import assert from 'node:assert/strict';
import test from 'node:test';
import { splitBrief } from '../web/src/lib/decisions.ts';

// The server appends "question → 拍板决定：answer" to the brief and to the highlights; see the answer route.
const line = (q: string, a: string) => `${q ? q + ' → ' : ''}拍板决定：${a}`;
const decided = (brief: string, ...pairs: [string, string][]) =>
  [brief, ...pairs.map(([q, a]) => line(q, a))].filter(Boolean).join('\n\n');
const listed = (...pairs: [string, string][]) => pairs.map(([question, answer]) => ({ question, answer }));

test('decisions the highlights keep are taken out of the brief, oldest first', () => {
  const brief = 'Write the report.\n\nKeep it short.';
  const pairs: [string, string][] = [['Which format?', 'PDF'], ['', 'Ship on Monday']];
  assert.deepEqual(splitBrief(decided(brief, ...pairs), { lines: ['unrelated', ...pairs.map(p => line(...p))] }),
    { brief, decisions: listed(...pairs) });
});

test('a long question and a long answer keep their paragraphs', () => {
  const pair: [string, string] = ['Here is the plan.\n\n1. Draft\n\n2. Review', 'Do step 1.\n\nSkip step 2.'];
  const prompt = decided('Brief.\n\nMore.', pair);
  const expected = { brief: 'Brief.\n\nMore.', decisions: listed(pair) };
  assert.deepEqual(splitBrief(prompt, { lines: [line(...pair)] }), expected);
  // So does the question a human gate keeps.
  assert.deepEqual(splitBrief(prompt, { kept: { question: pair[0], answer: pair[1] } }), expected);
});

test('text no record keeps word for word stays in the brief', () => {
  const mention = 'Explain why the server appends「问题 → 拍板决定：回答」to the brief.\n\nThen fix it.';
  assert.deepEqual(splitBrief(mention, { answers: ['回答」to the brief.\n\nThen fix it.'] }), { brief: mention, decisions: [] });
  // An answer alone is no record of its question.
  const prompt = decided('Brief.', ['Old?', 'Yes'], ['New?', 'Go']);
  assert.deepEqual(splitBrief(prompt, { answers: ['Yes', 'Go'] }), { brief: prompt, decisions: [] });
  // Only the decision a record keeps is listed.
  assert.deepEqual(splitBrief(prompt, { lines: [line('New?', 'Go')], answers: ['Yes', 'Go'] }),
    { brief: decided('Brief.', ['Old?', 'Yes']), decisions: listed(['New?', 'Go']) });
  // An open question, another question, a replaced answer and a line that is only part of a paragraph match nothing.
  for (const records of [
    { kept: { question: 'New?' } }, { kept: { question: 'Other?', answer: 'Go' } }, { lines: [line('New?', 'Stop')] },
    { lines: [line('', 'Go')] }, { lines: ['Brief.'] },
  ]) assert.deepEqual(splitBrief(prompt, records), { brief: prompt, decisions: [] });
  assert.deepEqual(splitBrief(prompt + ', then stop', { lines: [line('New?', 'Go')] }).decisions, []);
  assert.deepEqual(splitBrief('', { lines: [line('Q?', 'x')] }), { brief: '', decisions: [] });
  assert.deepEqual(splitBrief(decided('', ['Q?', 'x']), { lines: [line('Q?', 'x')] }), { brief: '', decisions: listed(['Q?', 'x']) });
});

test('a brief that starts with blank lines is split without hanging', () => {
  const pair: [string, string] = ['Proceed?', 'Approve'];
  assert.deepEqual(splitBrief(decided('\n\nCheck limits', pair), { lines: [line(...pair)] }),
    { brief: '\n\nCheck limits', decisions: listed(pair) });
  assert.deepEqual(splitBrief('\n\n' + line(...pair), { answers: ['Approve'] }), { brief: '\n\n' + line(...pair), decisions: [] });
});

test('text a person adds to the brief never goes to a question', () => {
  // The reviewed flow: the worker asks, the person adds a paragraph to the brief, then answers.
  const pair: [string, string] = ['继续吗？', '继续'];
  const brief = '检查报告\n\n只准本地预览，禁止发布';
  const prompt = decided(brief, pair);
  assert.deepEqual(splitBrief(prompt, { lines: [line(...pair)], answers: ['继续'] }), { brief, decisions: listed(pair) });
  // Once the Run has written a new result no record keeps the question, so the brief is shown as written.
  assert.deepEqual(splitBrief(prompt, { lines: ['新的结论要点'], answers: ['继续'] }), { brief: prompt, decisions: [] });
  // The original request was rewritten after the decision.
  assert.deepEqual(splitBrief(decided('REVISED REQUIREMENT', pair), { lines: [line(...pair)] }),
    { brief: 'REVISED REQUIREMENT', decisions: listed(pair) });
  // A paragraph was added after the decision, and one between two decisions: both stay in the brief.
  const two: [string, string][] = [['Which format?', 'PDF'], ['Sure?', 'Yes']];
  const edited = decided('Brief.', two[0]) + '\n\nBETWEEN\n\n' + line(...two[1]) + '\n\nAFTER';
  assert.deepEqual(splitBrief(edited, { lines: two.map(p => line(...p)) }),
    { brief: 'Brief.\n\nBETWEEN\n\nAFTER', decisions: listed(...two) });
});

test('a question that holds the separator is not cut there', () => {
  const quoted: [string, string] = ['要不要保留「拍板决定：」前缀？', '保留'];
  assert.deepEqual(splitBrief(decided('Brief.', quoted), { lines: [line(...quoted)] }), { brief: 'Brief.', decisions: listed(quoted) });
  // A line that could be cut in two places needs the recorded answer, or the question a gate keeps.
  const format: [string, string] = ['沿用「问题 → 拍板决定：回答」的格式吗？', '沿用'];
  const prompt = decided('Brief.', format);
  assert.deepEqual(splitBrief(prompt, { lines: [line(...format)] }), { brief: prompt, decisions: [] });
  for (const records of [{ lines: [line(...format)], answers: ['沿用'] }, { kept: { question: format[0], answer: format[1] } }]) {
    assert.deepEqual(splitBrief(prompt, records), { brief: 'Brief.', decisions: listed(format) });
  }
});
