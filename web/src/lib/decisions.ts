export type BriefDecision = { question: string; answer: string };

const MARK = '拍板决定：';
const ARROW = ' → ';

/** Splits the decisions that answering appended to a brief off its end, oldest first, for display only.
 * Nothing is guessed: a trailing "question → 拍板决定：answer" is taken off only when records settle both its answer
 * and where its question starts. At the first one they do not settle, splitting stops and the rest stays in the brief
 * as written, so an edited brief is shown whole instead of being filed under a question.
 * An answer counts when a Run was started by it, a human gate keeps it, or the result's highlights keep its whole line.
 * A question's start counts when a gate keeps the question, a highlight keeps the line, or the Run the answer started
 * was sent the text from there on. If that Run was sent more than one paragraph, the paragraph that follows a recorded
 * answer, or that follows text an earlier Run was sent, is the start. */
export function splitBrief(prompt: string, records: {
  /** What each Run was sent, and the answer that started it. */
  runs: { prompt: string; answer?: string }[];
  /** The question a human gate keeps, with its answer once it has one. */
  kept?: { question: string; answer?: string };
  /** The result's highlights. */
  lines?: string[];
}) {
  const { runs, kept, lines = [] } = records;
  const answers = [...runs.flatMap(r => r.answer ?? []), ...(kept?.answer ? [kept.answer] : [])];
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
    let start: number | undefined = line ? rest.length - line.length : end;
    if (!line && asked) {
      // Where a paragraph starts between the previous decision and this one, nearest first.
      const floor = rest.lastIndexOf(MARK, mark - 1);
      const starts: number[] = [];
      for (let at = rest.lastIndexOf('\n\n', end); at > floor; at = at ? rest.lastIndexOf('\n\n', at - 1) : -1) starts.push(at + 2);
      if (floor < 0) starts.push(0);
      start = starts.find(s => rest.slice(s, end) === kept?.question);
      if (start === undefined) {
        const sent = starts.filter(s => runs.some(r => r.answer === answer && r.prompt.includes(rest.slice(s))));
        const decision = rest.slice(starts[0]);
        start = sent.length < 2 ? sent[0] : sent.find(s => {
          const before = rest.slice(0, s).trimEnd();
          return floor < 0
            ? before && runs.some(r => !r.prompt.includes(decision) && r.prompt.includes(before))
            : answers.includes(before.slice(floor + MARK.length)) || lines.some(l => before.endsWith(l));
        });
      }
    } else if (!line && start > 0 && !rest.slice(0, start).endsWith('\n\n')) break;
    if (start === undefined) break;
    decisions.unshift({ question: rest.slice(start, end).trim(), answer: answer.trim() });
    rest = rest.slice(0, start).trimEnd();
  }
  return { brief: rest, decisions };
}
