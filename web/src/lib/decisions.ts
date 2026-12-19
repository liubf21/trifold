export type BriefDecision = { question: string; answer: string };

const MARK = '拍板决定：';
const ARROW = ' → ';

/** Takes the decisions that answering appended to a brief out of it, oldest first, for display only.
 * Nothing is inferred. A decision is taken out only where a record keeps its question and its answer word for word and
 * the brief holds "question → 拍板决定：answer" exactly so, as whole paragraphs. All other text stays in the brief. */
export function splitBrief(prompt: string, records: {
  /** The question a human gate keeps, with its answer once it has one. */
  kept?: { question: string; answer?: string } | null;
  /** The result's highlights. They keep each decision's whole line until a Run writes a new result. */
  lines?: string[];
  /** Answers that started a Run. They tell the question from the answer in a line that could be cut in two places. */
  answers?: string[];
}) {
  const { kept, lines = [], answers = [] } = records;
  const known = new Map<string, BriefDecision>();
  for (const line of lines) {
    const cuts: number[] = [];
    for (let at = line.indexOf(MARK); at >= 0; at = line.indexOf(MARK, at + 1)) {
      if (!at || line.slice(0, at).endsWith(ARROW)) cuts.push(at);
    }
    const sure = cuts.length > 1 ? cuts.filter(at => answers.includes(line.slice(at + MARK.length))) : cuts;
    if (sure.length !== 1) continue;
    known.set(line, { question: line.slice(0, Math.max(0, sure[0] - ARROW.length)), answer: line.slice(sure[0] + MARK.length) });
  }
  if (kept?.answer) {
    known.set((kept.question ? kept.question + ARROW : '') + MARK + kept.answer, { question: kept.question, answer: kept.answer });
  }

  const found = [...known].flatMap(([text, decision]) => {
    const at = prompt.lastIndexOf(text);
    const before = prompt.slice(0, at);
    const after = prompt.slice(at + text.length);
    return at >= 0 && (!before.trim() || before.endsWith('\n\n')) && (!after.trim() || after.startsWith('\n\n'))
      ? { at, end: at + text.length, decision } : [];
  }).sort((a, b) => a.at - b.at);

  const parts: string[] = [];
  const decisions: BriefDecision[] = [];
  let from = 0;
  for (const { at, end, decision } of found) {
    if (at < from) continue; // Inside a decision already taken out.
    parts.push(prompt.slice(from, at));
    decisions.push({ question: decision.question.trim(), answer: decision.answer.trim() });
    from = end;
  }
  parts.push(prompt.slice(from));
  // Only the blank lines around a decision go with it.
  const brief = parts.map((text, i) => (i ? text.trim() : text.trimEnd())).filter(Boolean).join('\n\n');
  return { brief, decisions };
}
