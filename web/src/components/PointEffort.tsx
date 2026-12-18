import { REASONING_EFFORTS, supportsSeparateEffort, type HarnessKind, type ReasoningEffort } from '../../../shared/types.ts';
import { tr } from '../lib/i18n.ts';

export function PointEffort({ harness, value, disabled, onChange }: {
  harness: HarnessKind;
  value: ReasoningEffort | null;
  disabled?: boolean;
  onChange: (value: ReasoningEffort | null) => void;
}) {
  if (!supportsSeparateEffort(harness)) return null;
  return (
    <select
      className="tf-select tf-point-effort"
      aria-label={tr('探索点思考强度')}
      title={tr('优先使用此强度；不支持时采用模型可用的强度')}
      disabled={disabled}
      value={value ?? ''}
      onChange={event => onChange(REASONING_EFFORTS.find(level => level === event.target.value) ?? null)}
    >
      <option value="">{tr('默认思考强度')}</option>
      {REASONING_EFFORTS.map(level => <option key={level} value={level}>{level}</option>)}
    </select>
  );
}
