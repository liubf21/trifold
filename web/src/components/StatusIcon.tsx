import {
  CircleCheck, CircleDashed, CircleDot, CircleHelp, RotateCcw, TriangleAlert, type LucideIcon,
} from 'lucide-react';
import type { StatusPresentation } from '../lib/layout.ts';

const ICONS: Record<string, [LucideIcon, string]> = {
  'tf-dot-done': [CircleCheck, 'var(--color-done-text)'],
  'tf-dot-stale': [RotateCcw, 'var(--color-stale)'],
  'tf-dot-needs_human': [CircleHelp, 'var(--color-stale)'],
  'tf-dot-failed': [TriangleAlert, 'var(--color-danger)'],
  'tf-dot-running-live': [CircleDot, 'var(--color-running)'],
};

/** Shape, word and colour together, so a status never depends on colour alone. */
export function StatusLabel({ meta }: { meta: StatusPresentation }) {
  const [Icon, color] = ICONS[meta.dotClass] ?? [CircleDashed, 'var(--color-muted)'];
  return (
    <span className="tf-status" style={{ color }}>
      <Icon size={15} aria-hidden="true" />
      <span>{meta.label}</span>
    </span>
  );
}
