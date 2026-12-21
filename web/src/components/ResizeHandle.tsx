import { useLayoutEffect, useRef } from 'react';
import { tr } from '../lib/i18n.ts';

/** Drag the inner edge of a side panel. Arrow keys work too, and a double click goes back to the standard width. */
export function ResizeHandle({ name, edge, min, max, label }: {
  /** Sets `--<name>-width`, which trifold.css reads. */
  name: 'sidebar' | 'drawer' | 'plan';
  edge: 'left' | 'right';
  min: number;
  max: number;
  label: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const key = `trifold-${name}-width`;

  const apply = (width: number | null) => {
    const target = ref.current?.parentElement?.style;
    if (!target) return;
    if (width === null) target.removeProperty(`--${name}-width`);
    else target.setProperty(`--${name}-width`, `${Math.round(Math.min(max, Math.max(min, width)))}px`);
  };
  const save = () => {
    try {
      const width = parseInt(ref.current?.parentElement?.style.getPropertyValue(`--${name}-width`) ?? '', 10);
      if (width) localStorage.setItem(key, String(width));
      else localStorage.removeItem(key);
    } catch {
      // Private browsing may deny storage access.
    }
  };
  useLayoutEffect(() => {
    try {
      const saved = Number(localStorage.getItem(key));
      if (saved) apply(saved);
    } catch {
      // Private browsing may deny storage access.
    }
  }, []);

  const panel = () => ref.current!.parentElement!.getBoundingClientRect();
  return (
    <div
      ref={ref}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title={tr('拖动调整宽度，双击恢复默认')}
      tabIndex={0}
      className="tf-resize"
      data-edge={edge}
      onPointerDown={e => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        apply(edge === 'right' ? e.clientX - panel().left : panel().right - e.clientX);
      }}
      onLostPointerCapture={save}
      onDoubleClick={() => { apply(null); save(); }}
      onKeyDown={e => {
        const step = e.key === 'ArrowRight' ? 16 : e.key === 'ArrowLeft' ? -16 : 0;
        if (!step) return;
        e.preventDefault();
        apply(panel().width + (edge === 'right' ? step : -step));
        save();
      }}
    />
  );
}
