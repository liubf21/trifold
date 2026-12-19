import { ChevronDown, ChevronRight, ChevronUp } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Point, PointConclusion } from '../../../shared/types.ts';
import { tr } from '../lib/i18n.ts';
import { MarkdownView } from './MarkdownView.tsx';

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
      {expanded && inputs.map(input => (
        <div key={input.id} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost" title={tr('跳转到 {0}', input.title)}
            style={{ alignSelf: 'flex-start', maxWidth: '100%', padding: 0, fontWeight: 600, color: 'var(--color-link)' }}
            onClick={() => onOpen(input)}>
            <span className="tf-clamp-1">{input.title}</span>
          </button>
          {input.conclusion
            ? <ConclusionContent conclusion={input.conclusion} preview />
            : <span style={{ color: 'var(--color-muted)' }}>{tr('暂无已提交的结论')}</span>}
        </div>
      ))}
    </Container>
  );
}

/** What a Point concluded: the text, its highlights and the files it names.
 * `preview` caps the text at a few lines so a long upstream does not push the question away; the files stay visible. */
export function ConclusionContent({ conclusion, preview = false }: { conclusion: PointConclusion; preview?: boolean }) {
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
  const highlights = newHighlights(conclusion);
  const body = (
    <>
      <MarkdownView text={conclusion.summary} />

      {highlights.length > 0 && (
        <ul
          style={{
            margin: 0,
            paddingLeft: 18,
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            color: 'var(--color-body)',
            lineHeight: 1.55,
          }}
        >
          {highlights.map((h, i) => (
            <li key={i}>{h}</li>
          ))}
        </ul>
      )}
    </>
  );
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
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {conclusion.artifacts.map((art, i) => (
            <span
              key={i}
              className="tf-badge tf-mono"
              style={{ maxWidth: '100%' }}
              title={art}
            >
              <span className="tf-clamp-1">{art}</span>
            </span>
          ))}
        </div>
      )}
    </>
  );
}

// The server appends the latest decision as a whole paragraph and keeps earlier answers in highlights.
export function newHighlights({ source, summary, highlights }: PointConclusion) {
  const latest = highlights.at(-1);
  if (source !== 'human_edit' || !latest || (summary !== latest && !summary.endsWith('\n\n' + latest))) return highlights;
  const prefix = latest.match(/^(?:.*? → )?拍板决定：/s)?.[0];
  return prefix ? highlights.filter(h => !h.startsWith(prefix)) : highlights;
}
