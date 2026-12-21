import { useLayoutEffect, useRef, useState } from 'react';
import type { PointDecision } from '../../../shared/types.ts';
import { tr } from '../lib/i18n.ts';

function when(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  const two = (n: number) => String(n).padStart(2, '0');
  const year = date.getFullYear() === new Date().getFullYear() ? '' : date.getFullYear() + '-';
  return (
    <time className="tf-meta" dateTime={iso} title={date.toLocaleString()}>
      {year}{two(date.getMonth() + 1)}-{two(date.getDate())} {two(date.getHours())}:{two(date.getMinutes())}
    </time>
  );
}

/** A few lines of a long text, and whether there is more. `on` is false while the text is shown as one line. */
function useClamp(text: string, on = true) {
  const ref = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !on || full) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, on, full]);
  const toggle = on && (full || overflows) && (
    <button type="button" className="tf-decisions-more" aria-expanded={full} onClick={() => setFull(!full)}>
      {tr(full ? '收起全文' : '展开全文')}
    </button>
  );
  return { ref, toggle, state: { 'data-full': full || undefined, 'data-clipped': on && !full && overflows || undefined } };
}

export function Clamped({ text, quoted }: { text: string; quoted?: boolean }) {
  const { ref, toggle, state } = useClamp(text);
  return (
    <div className="tf-decisions-body">
      <div ref={ref} className="tf-decisions-text" data-quoted={quoted || undefined} {...state}>{text}</div>
      {toggle}
    </div>
  );
}

function Latest({ decision }: { decision: PointDecision }) {
  const [asked, setAsked] = useState(false);
  const question = decision.question.trim();
  const time = when(decision.answeredAt);
  return (
    <div className="tf-decisions-item">
      {question && (
        <>
          <button type="button" className="tf-decisions-row" aria-expanded={asked} onClick={() => setAsked(!asked)}>
            <span>{tr('问')}</span>
            <span className="tf-clamp-1">{question.split('\n').findLast(line => line.trim())}</span>
            {time}
          </button>
          {asked && <div className="tf-decisions-row"><span /><Clamped text={question} quoted /></div>}
        </>
      )}
      <div className="tf-decisions-row">
        <span>{tr('答')}</span>
        <Clamped text={decision.answer} />
        {!question && time}
      </div>
    </div>
  );
}

function Earlier({ decision }: { decision: PointDecision }) {
  const [open, setOpen] = useState(false);
  const { ref, toggle, state } = useClamp(decision.answer, open);
  const question = decision.question.trim();
  return (
    <div className="tf-decisions-item">
      {/* The button lies under the answer, so the open answer can be selected and is not said twice. */}
      <div className="tf-decisions-row">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span>{tr('答')}</span>
          {!open && <span className="tf-clamp-1">{decision.answer.split('\n', 1)[0]}</span>}
          {when(decision.answeredAt)}
        </button>
        {open && (
          <div className="tf-decisions-body">
            <div ref={ref} className="tf-decisions-text" {...state}>{decision.answer}</div>
            {toggle}
          </div>
        )}
      </div>
      {open && question && (
        <div className="tf-decisions-row" data-quoted>
          <span>{tr('问')}</span>
          <Clamped text={question} quoted />
        </div>
      )}
    </div>
  );
}

/** Decisions, oldest first: the latest in full, earlier ones a line each behind a count. */
export function DecisionList({ decisions }: { decisions: PointDecision[] }) {
  const [earlier, setEarlier] = useState(false);
  const latest = decisions.at(-1);
  if (!latest) return null;
  const count = decisions.length - 1;
  return (
    <div className="tf-decisions">
      <Latest key={latest.answeredAt} decision={latest} />
      {count > 0 && (
        <button type="button" className="tf-decisions-earlier" aria-expanded={earlier} onClick={() => setEarlier(!earlier)}>
          {tr('更早的 {0} 条', count)}
        </button>
      )}
      {earlier && decisions.slice(0, -1).reverse().map(d => <Earlier key={d.answeredAt} decision={d} />)}
    </div>
  );
}

/** What a person decided on a Point. */
export function PointDecisions({ decisions }: { decisions: PointDecision[] }) {
  if (!decisions.length) return null;
  return (
    <section className="tf-section">
      <span className="tf-section-title">
        {tr('你的决定')}<span className="tf-meta tf-decisions-count">{decisions.length}</span>
      </span>
      <DecisionList decisions={decisions} />
    </section>
  );
}
