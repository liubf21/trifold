import { memo, useMemo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { visit } from 'unist-util-visit';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import type { Point, RunSummary } from '../../../shared/types.ts';
import { diagnostic, failureMessage } from '../lib/diagnostics.ts';
import { PointFile, fileUrl } from './PointFile.tsx';

function normalizeProse(
  text: string,
  displayBlocks: boolean,
  startsLine: boolean,
  endsLine: boolean,
): string {
  const normalized = text.replace(
    /\\\\|\\\(((?:[^\\]|\\.)*?)\\\)|\\\[((?:[^\\]|\\.)*?)\\\]/g,
    (token, inline, display, matchOffset: number) => {
      if (inline !== undefined) return `$${inline}$`;
      if (display !== undefined) {
        if (displayBlocks && display.includes('\n')) {
          const prevNl = text.lastIndexOf('\n', matchOffset - 1);
          const atStart =
            (prevNl >= 0 || startsLine) && /^ {0,3}$/.test(text.slice(prevNl + 1, matchOffset));
          const after = matchOffset + token.length;
          const nextNl = text.indexOf('\n', after);
          const tail = nextNl >= 0 ? text.slice(after, nextNl) : text.slice(after);
          const atEnd = (nextNl >= 0 || endsLine) && /^[ \t]*\r?$/.test(tail);
          if (atStart && atEnd) return `$$\n${display.trim()}\n$$`;
          return `$$${display.replace(/\s*\n\s*/g, ' ').trim()}$$`;
        }
        return `$$${display}$$`;
      }
      return token;
    },
  );
  // remark-math requires standalone opening and closing fences for display math.
  if (!displayBlocks) return normalized;
  return normalized.replace(
    /^ {0,3}\$\$(.+?)\$\$[ \t]*$/gm,
    (match, body, matchOffset: number) => {
      const atStart = matchOffset > 0 || startsLine;
      const atEnd = matchOffset + match.length < normalized.length || endsLine;
      return atStart && atEnd ? `$$\n${body}\n$$` : match;
    },
  );
}

export function normalizeMathDelimiters(text: string, displayBlocks = false): string {
  if (!text.includes('\\(') && !text.includes('\\[') && !(displayBlocks && text.includes('$$'))) return text;

  // Use CommonMark source offsets, not reconstructed code values: fence lengths,
  // indentation, nested containers and line endings must survive byte-for-byte.
  let result = '';
  let offset = 0;
  const sliceEndsLine = (pos: number) => pos === text.length || text[pos] === '\n' || text[pos] === '\r';
  const sliceStartsLine = (pos: number) => pos === 0 || text[pos - 1] === '\n';
  visit(fromMarkdown(text), ['code', 'inlineCode'], ({ position }) => {
    const start = position?.start.offset;
    const end = position?.end.offset;
    if (start === undefined || end === undefined) return;
    result +=
      normalizeProse(text.slice(offset, start), displayBlocks, sliceStartsLine(offset), sliceEndsLine(start)) +
      text.slice(start, end);
    offset = end;
  });
  return result + normalizeProse(text.slice(offset), displayBlocks, sliceStartsLine(offset), true);
}

export function markdownPreview(text: string, preserveLinks = false): string {
  let heading = '';
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    const content = line.trim();
    if (!content || /^(?:\$\$|\\[\[\]]|[`~]{3,}.*|[ |:-]+|\*{3,}|_{3,})$/.test(content)) continue;
    const plain = content
      .replace(/^(?:(?:#{1,6}|>|[-*+]|\d+[.)])\s+)+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .replace(/\s+#+$/, '')
      .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\\[()[\]]/g, '')
      .replace(/\|/g, ' ')
      .replace(/(\$\$?|\*\*?|__|~~)(.+?)\1/g, '$2')
      .replace(/\b_([^_]+)_\b/g, '$1')
      .replace(/`+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain) continue;
    const preview = preserveLinks && /https?:\/\//i.test(content) ? content : plain;
    if (/^#{1,6}\s/.test(content) && (heading || plain.length <= 16)) {
      heading ||= preview;
      continue;
    }
    return heading ? `${heading} · ${preview}` : preview;
  }
  return heading;
}

export function pointPreview(point: Point, latestRun?: RunSummary): string {
  if (point.status === 'needs_human' && point.pendingQuestion?.question) return point.pendingQuestion.question;
  if (point.status === 'stale' && point.staleReason) return diagnostic(point.staleReason);
  if (point.status === 'failed') return failureMessage(latestRun).split(/[\r\n]/, 1)[0];
  return markdownPreview(point.conclusion?.summary || point.decisions.at(-1)?.answer || point.prompt) || '—';
}

function markdownUrl(value: string) {
  if (/^https?:\/\//i.test(value)) return value;
  // Strip the fragment before decoding so %23 stays part of the filename.
  const path = value.split('#', 1)[0];
  if (path.startsWith('?')) return '';
  if (/^file:/i.test(path)) return fileUrl(path);
  try { return fileUrl(decodeURIComponent(path)); } catch { return fileUrl(path); }
}

const components: Components = {
  table: ({ children }) => <div className="tf-md-table-wrap"><table>{children}</table></div>,
  a: ({ href, children, node }) => {
    if (href && /^https?:\/\//i.test(href)) {
      return <a href={href} target="_blank" rel="noopener noreferrer" className="tf-md-link">{children}</a>;
    }
    if (href && !/^(?:[a-z][\w+.-]*:|[/?#])/i.test(href)) {
      const label = node?.children[0];
      const code = label?.type === 'element' && label.tagName === 'code' && node?.children.length === 1
        ? label.children[0] : null;
      return <code className="tf-md-code" title={href}>{code?.type === 'text' ? code.value : children}</code>;
    }
    return <>{children}</>;
  },
  img: ({ alt }) => <>{alt}</>,
  code: ({ className, children }) => <code className={className || 'tf-md-code'}>{children}</code>,
  pre: ({ children }) => <pre className="tf-md-pre tf-mono">{children}</pre>,
  blockquote: ({ children }) => <blockquote className="tf-md-quote">{children}</blockquote>,
  p: ({ children }) => <p className="tf-md-p">{children}</p>,
  hr: () => <hr className="tf-md-hr" />,
  ul: ({ children }) => <ul className="tf-md-list">{children}</ul>,
  ol: ({ children, start }) => <ol className="tf-md-list" start={start}>{children}</ol>,
  h1: ({ children }) => <h1 className="tf-md-h tf-md-h1">{children}</h1>,
  h2: ({ children }) => <h2 className="tf-md-h tf-md-h2">{children}</h2>,
  h3: ({ children }) => <h3 className="tf-md-h tf-md-h3">{children}</h3>,
  h4: ({ children }) => <h4 className="tf-md-h tf-md-h4">{children}</h4>,
  h5: ({ children }) => <h5 className="tf-md-h">{children}</h5>,
  h6: ({ children }) => <h6 className="tf-md-h">{children}</h6>,
};

export const MessagePreview = memo(function MessagePreview({ text, truncated }: { text: string; truncated?: boolean }) {
  const preview = markdownPreview(text, true);
  if (!/https?:\/\//i.test(preview)) return preview;

  // A bare URL cut off by the event preview limit is not a valid destination.
  return (
    <ReactMarkdown
      components={components}
      remarkPlugins={[remarkGfm]}
      allowedElements={['a', 'img']}
      allowElement={node => {
        if (!truncated || node.tagName !== 'a' || node.position?.end.offset !== preview.length) return true;
        const source = preview.slice(node.position.start.offset);
        return !/^https?:\/\//i.test(source) || !text.endsWith(source);
      }}
      unwrapDisallowed
    >
      {preview}
    </ReactMarkdown>
  );
});

export const MarkdownView = memo(function MarkdownView({ text, className, pointId }: {
  text: string; className?: string; pointId: string;
}) {
  const renderers = useMemo<Components>(() => ({
    ...components,
    a: ({ href, children, node }) => {
      if (!href) return <>{children}</>;
      // A linked image has its own preview control. Keep it outside the link.
      if (node?.children.some(child => child.type === 'element' && child.tagName === 'img')) {
        return <>{children} <PointFile pointId={pointId} path={href}>{href}</PointFile></>;
      }
      const label = node?.children[0];
      const code = label?.type === 'element' && label.tagName === 'code' && node?.children.length === 1
        ? label.children[0] : null;
      return <PointFile pointId={pointId} path={href}>
        {code?.type === 'text' ? code.value : children}
      </PointFile>;
    },
    img: ({ src, alt }) => typeof src === 'string' && src
      ? <PointFile pointId={pointId} path={src} alt={alt ?? ''} /> : <>{alt}</>,
  }), [pointId]);
  return (
    <div className={className ? `tf-md ${className}` : 'tf-md'}>
      <ReactMarkdown
        components={renderers}
        urlTransform={markdownUrl}
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: false }]]}
      >
        {normalizeMathDelimiters(text, true)}
      </ReactMarkdown>
    </div>
  );
});
