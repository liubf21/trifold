import {
  agyModelEffort, CURSOR_AUTO, REASONING_EFFORTS, resolveModelChoice,
  type HarnessKind, type HarnessStatus, type Point, type ReasoningEffort, type TrifoldSettings,
} from '../../../shared/types.ts';
import { tr } from '../lib/i18n.ts';
import { modelName } from '../lib/layout.ts';

export type ModelOverride = Pick<Point, 'model' | 'effort'>;

interface Props {
  harness: HarnessKind;
  /** Undefined until the tool was checked. */
  info: HarnessStatus | undefined;
  /** Undefined until loaded: the choice they lead to is not shown before that. */
  settings: TrifoldSettings | undefined;
  /** What was set here. Both null follow the settings; leave it out where the settings themselves are edited. */
  value?: ModelOverride;
  /** Gets only what the person changed. */
  onChange: (change: Partial<{ model: string; effort: ReasoningEffort }>) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}

const VENDORS: [RegExp, () => string][] = [
  [/^(gpt|codex)/i, () => 'OpenAI'],
  [/^claude/i, () => 'Claude'],
  [/^gemini/i, () => 'Gemini'],
  [/^(auto$|composer|grok)/i, () => tr('Cursor 与 Grok')],
  [/^/, () => tr('其他')],
];

/** The model and effort that will be used, null where that is not known yet. */
export function choose({ harness, info, settings, value }: Pick<Props, 'harness' | 'info' | 'settings' | 'value'>) {
  if (!settings || !info) {
    return { model: value?.model && value.model !== 'default' ? value.model : null, effort: value?.effort ?? null, efforts: null };
  }
  return resolveModelChoice(harness, info, settings, value && { harness, ...value });
}

export function ModelSelect(props: Props) {
  const { harness, info, settings, value, onChange, label, disabled, className = '' } = props;
  const choice = choose(props);
  const models = info?.models.filter(model => model !== 'default') ?? [];
  // A name the tool does not list stays selected and can still run.
  const listed = !choice.model || models.includes(choice.model) ? models : [choice.model, ...models];
  const option = (model: string) => <option key={model} value={model}>{modelName(info, model)}</option>;
  const pick = (model: string) => {
    // An older AGY name also holds the effort. Changing the model must not lose it.
    const set = value ?? { model: settings?.defaultModels[harness], effort: settings?.defaultEfforts[harness] };
    const inName = harness === 'agy' && set.model && !set.effort && !info?.modelEfforts?.[set.model]
      ? agyModelEffort(set.model) : null;
    onChange({ model, ...(inName && { effort: inName }) });
  };
  return (
    <select
      className={`tf-select tf-mono tf-model-select ${className}`}
      aria-label={label}
      title={choice.model ? modelName(info, choice.model) : undefined}
      disabled={disabled || !settings || !listed.length}
      value={choice.model ?? ''}
      onChange={event => pick(event.target.value)}
    >
      {!choice.model && <option value="" disabled>{info && settings ? tr('未读取到模型') : '—'}</option>}
      {harness === 'cursor'
        ? VENDORS.map(([, name], index) => {
          const group = listed.filter(model => VENDORS.findIndex(([prefix]) => prefix.test(model)) === index);
          return group.length > 0 && <optgroup key={index} label={name()}>{group.map(option)}</optgroup>;
        })
        : listed.map(option)}
    </select>
  );
}

export function EffortSelect(props: Props) {
  const { harness, info, settings, onChange, label, disabled, className = '' } = props;
  const { model, effort, efforts } = choose(props);
  // Without the model's own levels, offer the usual ones. Cursor's are part of the model's name, so it has none to offer.
  const usual: readonly ReasoningEffort[] = settings && info && harness !== 'cursor' ? REASONING_EFFORTS : [];
  const levels = efforts ?? (effort && !usual.includes(effort) ? [effort, ...usual] : usual);
  return (
    <select
      className={`tf-select tf-mono tf-effort-select ${className}`}
      aria-label={label}
      title={model === CURSOR_AUTO && harness === 'cursor' ? tr('Auto 不支持调整强度') : undefined}
      disabled={disabled || !settings || !levels.length}
      value={effort ?? ''}
      onChange={event => onChange({ effort: event.target.value as ReasoningEffort })}
    >
      {!effort && <option value="" disabled>{efforts ? tr('不可调') : info && settings ? tr('未知') : '—'}</option>}
      {levels.map(level => <option key={level} value={level}>{level}</option>)}
    </select>
  );
}
