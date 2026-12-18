import { Archive, ArchiveRestore } from 'lucide-react';
import type { Point, Task } from '../../../shared/types.ts';
import { tr } from '../lib/i18n.ts';

export function ArchiveTaskButton({ taskId, title, onArchive }: {
  taskId: string;
  title: string;
  onArchive: (id: string) => void;
}) {
  const label = tr('归档任务「{0}」', title);
  return (
    <button type="button" className="tf-icon-btn" title={label} aria-label={label}
      style={{ marginLeft: 'auto', flexShrink: 0, width: 26, height: 26 }}
      onClick={e => { e.stopPropagation(); onArchive(taskId); }}>
      <Archive size={14} />
    </button>
  );
}

export function ArchivedInputBadge({ inputs, onSelect }: {
  inputs?: Point[];
  onSelect: (id: string) => void;
}) {
  if (!inputs?.length) return null;
  const label = tr('来自已归档任务 · {0}', inputs.length);
  if (inputs.length === 1) {
    return (
      <button type="button" className="tf-badge" title={inputs[0].title}
        onClick={e => { e.stopPropagation(); onSelect(inputs[0].id); }}>
        {label}
      </button>
    );
  }
  return (
    <select className="tf-badge" aria-label={label} value="" style={{ maxWidth: 220 }}
      onClick={e => e.stopPropagation()} onChange={e => onSelect(e.target.value)}>
      <option value="" disabled>{label}</option>
      {inputs.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
    </select>
  );
}

export function TaskArchive({ groups, onRestore, onSelect }: {
  groups: { task: Task; points: Point[] }[];
  onRestore: (id: string) => void;
  onSelect: (id: string) => void;
}) {
  if (!groups.length) return null;
  return (
    <details style={{ flexShrink: 0, padding: '4px 16px', maxHeight: '30vh', overflow: 'auto',
      borderBottom: '1px solid var(--color-border)', fontSize: 'var(--text-caption)' }}>
      <summary style={{ cursor: 'pointer', lineHeight: '24px' }}>
        {tr('已归档任务 ({0})', groups.length)}
      </summary>
      {groups.map(({ task, points }) => (
        <div key={task.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, paddingLeft: 12 }}>
          <details style={{ flex: 1, minWidth: 0 }}>
            <summary style={{ cursor: 'pointer', lineHeight: '28px', overflowWrap: 'anywhere' }}>
              {task.title} ({points.length})
            </summary>
            {points.map(p => (
              <button key={p.id} type="button" className="tf-btn tf-btn-ghost tf-btn-sm"
                style={{ display: 'block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                onClick={() => onSelect(p.id)}>{p.title}</button>
            ))}
          </details>
          <button type="button" className="tf-btn tf-btn-ghost tf-btn-sm"
            aria-label={tr('恢复任务「{0}」', task.title)} onClick={() => onRestore(task.id)}>
            <ArchiveRestore size={14} />{tr('恢复')}
          </button>
        </div>
      ))}
    </details>
  );
}
