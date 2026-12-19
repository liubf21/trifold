import { ChevronDown } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { BriefDecision } from '../lib/decisions.ts';
import { tr } from '../lib/i18n.ts';

const RECENT = 3;

/** What a person decided on a Point, newest first. Older decisions wait behind one line and are built when it opens. */
export function BriefDecisions({ decisions }: { decisions: BriefDecision[] }) {
  const [earlier, setEarlier] = useState(false);
  const newestFirst = decisions.map((_, index) => index).reverse();
  const row = (index: number) => <DecisionRow key={index} number={index + 1} decision={decisions[index]} />;
  return (
    <div className="tf-brief-decisions">
      <ol>{newestFirst.slice(0, RECENT).map(row)}</ol>
      {decisions.length > RECENT && (
        <details onToggle={event => setEarlier(event.currentTarget.open)}>
          <summary>{tr('更早的 {0} 条', decisions.length - RECENT)}</summary>
          {earlier && <ol>{newestFirst.slice(RECENT).map(row)}</ol>}
        </details>
      )}
    </div>
  );
}

/** One line of question and three of answer. A longer one opens in place from anywhere on the row. */
function DecisionRow({ number, decision }: { number: number; decision: BriefDecision }) {
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  const text = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = text.current;
    if (!el || open) return;
    const measure = () => setClipped([...el.children].some(part => part.scrollHeight > part.clientHeight + 1));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, decision]);
  const foldable = open || clipped;
  return (
    <li
      data-open={open || undefined}
      data-foldable={foldable || undefined}
      // Selecting text to copy it is not a click on the row.
      onClick={foldable ? () => { if (!getSelection()?.toString()) setOpen(!open); } : undefined}
    >
      <span className="tf-meta">{number}</span>
      <div ref={text}>
        {decision.question && <div className="tf-brief-question">{decision.question}</div>}
        <div className="tf-brief-answer">{decision.answer}</div>
      </div>
      {foldable && (
        // The row's handler takes this click too.
        <button type="button" className="tf-icon-btn" aria-expanded={open} aria-label={tr(open ? '收起' : '展开全文')}>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      )}
    </li>
  );
}
