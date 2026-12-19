export type BriefDecision = { question: string; answer: string };

const MARK = '拍板决定：';
const ARROW = ' → ';

/** Splits the decisions that answering appended to a brief off its end, oldest first, for display only.
 * A trailing "question → 拍板决定：answer" paragraph counts only when a record confirms it: the answer kept on a Run or
 * on the Point's question, or the whole line kept in the result's highlights. Anything else stays in the brief as text,
 * so a brief that merely mentions the wording is never taken apart.
 * The text does not say where a question starts. The previous answer, a kept question or the first prompt settles it;
 * without one of them a question is taken to be a single paragraph. */
export function splitBrief(prompt: string, records: {
  answers: string[]; questions?: string[]; lines?: string[]; firstPrompt?: string;
}) {
  const { answers, questions = [], lines = [], firstPrompt } = records;
  const decisions: BriefDecision[] = [];
  let rest = prompt.trimEnd();
  for (;;) {
    const line = lines.find(l => l.includes(MARK) && rest.endsWith(l) &&
      (rest.length === l.length || rest.slice(0, -l.length).endsWith('\n\n')));
    const mark = line ? rest.length - line.length + line.indexOf(MARK) : rest.lastIndexOf(MARK);
    if (mark < 0) break;
    const answer = rest.slice(mark + MARK.length);
    if (!line && !answers.includes(answer)) break;
    const asked = rest.slice(0, mark).endsWith(ARROW);
    const end = asked ? mark - ARROW.length : mark;
    let start = line ? rest.length - line.length : end;
    if (!line && asked) {
      // Paragraph starts after the previous decision, nearest first.
      const floor = rest.lastIndexOf(MARK, mark - 1);
      const starts: number[] = [];
      for (let at = rest.lastIndexOf('\n\n', end); at > floor; at = rest.lastIndexOf('\n\n', at - 1)) starts.push(at + 2);
      if (floor < 0) starts.push(0);
      if (!starts.length) break;
      start = starts.find(s => {
        const before = rest.slice(0, s).trimEnd();
        return questions.includes(rest.slice(s, end)) || (floor < 0 ? firstPrompt?.includes(before)
          : answers.includes(before.slice(floor + MARK.length)) || lines.some(l => before.endsWith(l)));
      }) ?? starts[0];
    } else if (!line && start > 0 && !rest.slice(0, start).endsWith('\n\n')) break;
    decisions.unshift({ question: rest.slice(start, end).trim(), answer: answer.trim() });
    rest = rest.slice(0, start).trimEnd();
  }
  return { brief: rest, decisions };
}
