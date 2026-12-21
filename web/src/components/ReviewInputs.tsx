import { ChevronDown, ChevronRight, ChevronUp } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Point, PointConclusion } from '../../../shared/types.ts';
import { tr } from '../lib/i18n.ts';
import { PointFile } from './PointFile.tsx';
import { standingDecisions } from '../../../shared/human-gate.ts';
import { MarkdownView } from './MarkdownView.tsx';
import { DecisionList } from './PointDecisions.tsx';

export function ReviewInputs({ inputs, onOpen, collapsible = false }: {
  inputs: Point[];
  onOpen: (input: Point) => void;
  collapsible?: boolean;
}) {
  const [expanded, setExpanded] = useState(!collapsible);
  if (!inputs.length) return null;
  const Container = collapsible ? 'div' : 'section';
  return (
    <Container className="tf-section">
      {collapsible ? (
        <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost" style={{ alignSelf: 'flex-start' }}
          aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          {tr('待审阅')} ({inputs.length})
        </button>
      ) : <span className="tf-section-title">{tr('待审阅')}</span>}
      {expanded && inputs.map(input => {
        // What later work reads of an input a person decided: the latest answer to each question.
        const decided = standingDecisions(input.decisions);
        return (
          <div key={input.id} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost" title={tr('跳转到 {0}', input.title)}
              style={{ alignSelf: 'flex-start', maxWidth: '100%', padding: 0, fontWeight: 600, color: 'var(--color-link)' }}
              onClick={() => onOpen(input)}>
              <span className="tf-clamp-1">{input.title}</span>
            </button>
            {input.conclusion?.summary || input.conclusion?.artifacts.length
              ? <ConclusionContent pointId={input.id} conclusion={input.conclusion} preview />
              : !decided.length && <span style={{ color: 'var(--color-muted)' }}>{tr('暂无已提交的结论')}</span>}
            <DecisionList decisions={decided} />
          </div>
        );
      })}
    </Container>
  );
}

/** What a Point concluded: the text and the files it names. Its highlights are for the next agent and stay unseen.
 * `preview` caps the text at a few lines so a long upstream does not push the question away; the files stay visible. */
export function ConclusionContent({ pointId, conclusion, preview = false }: { pointId: string; conclusion: PointConclusion; preview?: boolean }) {
  const text = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = text.current;
    if (!preview || full || !el) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [preview, full, conclusion]);
  const body = <MarkdownView pointId={pointId} text={conclusion.summary} />;
  return (
    <>
      {preview ? (
        <div ref={text} className="tf-conclusion-preview" data-full={full || undefined}
          data-clipped={!full && overflows || undefined}>{body}</div>
      ) : body}
      {preview && (full || overflows) && (
        <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost tf-conclusion-toggle" aria-expanded={full}
          onClick={() => {
            setFull(!full);
            // Collapsing from the end of a long text would leave the reader far below; bring the preview back into view.
            if (full) requestAnimationFrame(() => text.current?.scrollIntoView({ block: 'nearest' }));
          }}>
          {full ? <><ChevronUp size={14} />{tr('收起全文')}</> : <><ChevronDown size={14} />{tr('展开全文')}</>}
        </button>
      )}

      {conclusion.artifacts.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          {conclusion.artifacts.map((art, i) => (
            <PointFile key={i} pointId={pointId} path={art} />
          ))}
        </div>
      )}
    </>
  );
}
