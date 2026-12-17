import { tr, type Message } from '../lib/i18n.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Minus, Plus, RefreshCw, X } from 'lucide-react';
import {
  AUTO_SPAWNS,
  HARNESSES,
  parseAutoSpawnLimit,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type Goal,
  type HarnessKind,
  type PermissionMode,
  type ReasoningEffort,
} from '../../../shared/types.ts';
import type { HealthResponse, SettingsPatch } from '../lib/api.ts';
import { getHarnessShortName, harnessStatusLabel } from '../lib/layout.ts';

const PERMISSION_MODE_META: Record<PermissionMode, { label: Message; title: Message }> = {
  'workspace-write': {
    label: '工作区沙盒',
    title: '限制在工作区沙盒内执行（Codex workspace-write / AGY --sandbox / Claude Code 沙箱 / DSH workspace-write / Cursor --sandbox enabled），规划类调用始终只读。Claude Code 的限制只覆盖 Shell 命令和内置文件工具，不含 hooks 和 MCP，且仅支持 macOS，其他系统会拒绝启动',
  },
  'full-access': {
    label: '完全权限',
    title: '跳过沙盒与命令审批（Codex --dangerously-bypass-approvals-and-sandbox / AGY 无 --sandbox / Claude Code 不启用沙箱 / DSH danger-full-access / Cursor --sandbox disabled --force），允许调用本机 gh / Keychain / 浏览器等；规划类调用仍保持只读',
  },
};

export type SettingsTab = 'run' | 'models' | 'harnesses';

interface SettingsModalProps {
  /** The open tab, or null when the dialog is closed. */
  tab: SettingsTab | null;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  health: HealthResponse | null;
  healthError: string | null;
  refreshingHealth: boolean;
  onRefreshHealth: () => Promise<void>;
  goal: Goal | null;
  autoSpawnedCount: number;
  onUpdateSettings: (body: SettingsPatch) => Promise<void>;
  onUpdateMaxAutoSpawns: (goalId: string, maxAutoSpawns: number) => Promise<void>;
}

function clampAutoSpawns(value: number): number {
  return Math.min(AUTO_SPAWNS.max, Math.max(AUTO_SPAWNS.min, Math.round(value)));
}

export function SettingsModal({
  tab,
  onTabChange,
  onClose,
  health,
  healthError,
  refreshingHealth,
  onRefreshHealth,
  goal,
  autoSpawnedCount,
  onUpdateSettings,
  onUpdateMaxAutoSpawns,
}: SettingsModalProps) {
  const open = tab !== null;
  const [savingSettings, setSavingSettings] = useState(false);
  const [defaultDraft, setDefaultDraft] = useState<string | null>(null);
  const defaultLimit = health?.settings?.maxAutoSpawns;
  const parsedDefault = parseAutoSpawnLimit(defaultDraft ?? undefined);
  useEffect(() => setDefaultDraft(null), [open, defaultLimit]);
  const [savingLimit, setSavingLimit] = useState(false);
  const [draftLimit, setDraftLimit] = useState(String(goal?.maxAutoSpawns ?? AUTO_SPAWNS.default));
  const limitInputRef = useRef<HTMLInputElement | null>(null);
  const wheelTimerRef = useRef<number | null>(null);
  const pendingWheelValueRef = useRef<number | null>(null);

  const harnesses = HARNESSES.map(kind => ({
    kind, label: getHarnessShortName(kind), info: health?.harnesses.find(h => h.kind === kind),
  }));
  const settingsBusy = savingSettings || refreshingHealth;
  const defaultEffort: ReasoningEffort = health?.settings?.defaultEffort ?? 'high';
  const defaultModels = health?.settings?.defaultModels ?? {};
  const effortLevels = REASONING_EFFORTS.filter(level => level !== 'max' || defaultEffort === level ||
    harnesses.some(({ info }) => info?.available && info.efforts.includes(level)));
  const chosenModels = harnesses.flatMap(({ kind, label, info }) => {
    const model = defaultModels[kind];
    return model ? `${label} ${info?.modelLabels?.[model] ?? model}` : [];
  });
  const permissionMode: PermissionMode = health?.settings?.permissionMode ?? 'workspace-write';
  const goalDisabled = !goal || goal.archived || savingLimit;

  useEffect(() => {
    if (goal) setDraftLimit(String(goal.maxAutoSpawns));
  }, [goal?.id, goal?.maxAutoSpawns, open]);

  const commitMaxAutoSpawns = useCallback(
    async (raw: number) => {
      if (!goal || goal.archived) return;
      const next = clampAutoSpawns(raw);
      setDraftLimit(String(next));
      if (next === goal.maxAutoSpawns) return;
      setSavingLimit(true);
      try {
        await onUpdateMaxAutoSpawns(goal.id, next);
      } catch {
        setDraftLimit(String(goal.maxAutoSpawns));
      } finally {
        setSavingLimit(false);
      }
    },
    [goal, onUpdateMaxAutoSpawns],
  );

  const flushPendingWheel = useCallback(() => {
    if (wheelTimerRef.current !== null) {
      window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = null;
    }
    const pending = pendingWheelValueRef.current;
    pendingWheelValueRef.current = null;
    if (pending !== null) void commitMaxAutoSpawns(pending);
  }, [commitMaxAutoSpawns]);

  useEffect(() => {
    return () => {
      if (wheelTimerRef.current !== null) {
        window.clearTimeout(wheelTimerRef.current);
        wheelTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const el = limitInputRef.current;
    if (!el || !goal || goal.archived) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      const base = pendingWheelValueRef.current ?? Number.parseInt(el.value, 10);
      const current = Number.isFinite(base) ? base : goal.maxAutoSpawns;
      const next = clampAutoSpawns(current + (e.deltaY < 0 ? 1 : -1));
      pendingWheelValueRef.current = next;
      setDraftLimit(String(next));
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = window.setTimeout(() => {
        wheelTimerRef.current = null;
        const target = pendingWheelValueRef.current;
        pendingWheelValueRef.current = null;
        if (target !== null) void commitMaxAutoSpawns(target);
      }, 220);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [tab, goal, commitMaxAutoSpawns]);

  if (!open) return null;

  const handleSaveSettings = async (body: SettingsPatch) => {
    if (savingSettings) return;
    setSavingSettings(true);
    try {
      await onUpdateSettings(body);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleCommitDraft = () => {
    if (!goal) return;
    flushPendingWheel();
    const trimmed = draftLimit.trim();
    if (!trimmed) {
      setDraftLimit(String(goal.maxAutoSpawns));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setDraftLimit(String(goal.maxAutoSpawns));
      return;
    }
    void commitMaxAutoSpawns(parsed);
  };

  const handleStep = (delta: number) => {
    if (!goal || goalDisabled) return;
    if (wheelTimerRef.current !== null) {
      window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = null;
      pendingWheelValueRef.current = null;
    }
    const parsed = Number.parseInt(draftLimit, 10);
    const base = Number.isFinite(parsed) ? parsed : goal.maxAutoSpawns;
    void commitMaxAutoSpawns(base + delta);
  };

  const handleClose = () => {
    flushPendingWheel();
    onClose();
  };

  const parsedDraft = Number.parseInt(draftLimit, 10);
  const currentNumeric = Number.isFinite(parsedDraft) ? parsedDraft : (goal?.maxAutoSpawns ?? AUTO_SPAWNS.default);

  return (
    <div
      className="tf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tr('设置')}
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="tf-modal" style={{ maxWidth: 540, maxHeight: 'min(100dvh - 40px, 760px)' }}>
        {/* Header */}
        <div
          style={{
            padding: '10px 14px',
            flexWrap: 'wrap',
            borderBottom: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <h2 style={{ margin: 0, fontSize: 'var(--text-lead)', fontWeight: 600 }}>
            {tr('设置')}
          </h2>
          <div className="tf-segmented" role="tablist" aria-label={tr('设置分类')}>
            {([['run', tr('运行设置')], ['models', tr('默认模型')], ['harnesses', tr('本地执行器 {0}/{1}', harnesses.filter(h => h.info?.available).length, harnesses.length)]] as const).map(([key, label]) => (
              <button key={key} type="button" role="tab" className="tf-segmented-item"
                data-active={tab === key} aria-selected={tab === key} onClick={() => onTabChange(key)}>
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="tf-icon-btn"
            onClick={handleClose}
            aria-label={tr('关闭窗口')}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div
          style={{
            padding: '14px 20px 18px',
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
            overflowY: 'auto',
          }}
        >
          {tab === 'harnesses' && <section className="tf-settings-section" aria-label={tr('本地执行器')} style={{ gap: 8 }}>
            <div className="tf-settings-label-row">
              <span className="tf-settings-heading">{tr('本地执行器')}</span>
              <button
                type="button"
                className="tf-btn tf-btn-sm"
                aria-label={tr('重新检测执行器')}
                aria-busy={refreshingHealth}
                disabled={settingsBusy}
                onClick={() => void onRefreshHealth()}
              >
                <RefreshCw size={13} className={refreshingHealth ? 'animate-spin' : ''} />
                {tr('重新检测')}
              </button>
            </div>
            <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-caption)' }}>
              {tr('就绪仅表示通过本地检查，未验证登录或额度。')}
            </span>
            {healthError && (
              <div role="alert" title={healthError} style={{ fontSize: 'var(--text-caption)' }}>
                {health ? tr('检测失败，以下为上次结果。') : tr('检测失败，请检查后端连接后重试。')}
              </div>
            )}
            {harnesses.map(({ kind, label, info }) => (
              <div
                key={kind}
                style={{ fontSize: 'var(--text-caption)', lineHeight: 'var(--leading-caption)', color: 'var(--color-muted)' }}
              >
                <div className="tf-settings-label-row">
                  <span className="tf-settings-label">{kind === 'dsh' ? 'DeepSeek Harness' : label}</span>
                  <span className="tf-mono tf-clamp-1" title={info?.version ?? undefined} style={{ marginRight: 'auto' }}>
                    {info?.version}
                  </span>
                  <span style={{ flexShrink: 0, color: info?.available ? 'var(--color-ink)' : undefined }}>
                    {info ? harnessStatusLabel(info) : refreshingHealth ? tr('检测中') : tr('未知')}
                  </span>
                </div>
                {info?.available ? (
                  <div className="tf-mono tf-clamp-1" title={info.binaryPath ?? undefined}>
                    {info.binaryPath}
                  </div>
                ) : info?.detail && info.binaryPath ? (
                  <div style={{ overflowWrap: 'anywhere' }}>{info.detail}</div>
                ) : info && (
                  <div title={info.detail}>
                    {kind === 'dsh' ? tr('安装 @deepseek-ai/dsh（推荐 {0}）', '0.3.0-rc.2') : tr('安装 {0} CLI', label)}{tr('，或设置')} <code>TRIFOLD_{kind.toUpperCase()}_BIN</code>
                  </div>
                )}
              </div>
            ))}
          </section>}

          {tab === 'run' && <section
            className="tf-settings-section"
            style={{ gap: 18 }}
            aria-label={tr('全局默认配置')}
          >
            <form className="tf-settings-field" onSubmit={e => {
              e.preventDefault();
              if (!settingsBusy && parsedDefault !== undefined && parsedDefault !== defaultLimit) {
                void handleSaveSettings({ maxAutoSpawns: parsedDefault });
              }
            }}>
              <div className="tf-settings-label-row">
                <label className="tf-settings-label" htmlFor="settings-default-limit">{tr('新目标默认派生上限')}</label>
                <div className="tf-stepper">
                  <input id="settings-default-limit" className="tf-input tf-mono tf-stepper-input"
                    type="number" inputMode="numeric" min={AUTO_SPAWNS.min} max={AUTO_SPAWNS.max} step={1}
                    disabled={settingsBusy || defaultLimit === undefined}
                    value={defaultDraft ?? defaultLimit ?? ''} onChange={e => setDefaultDraft(e.target.value)} />
                  <button type="submit" className="tf-btn tf-btn-sm"
                    disabled={settingsBusy || parsedDefault === undefined || parsedDefault === defaultLimit}>
                    {tr('保存')}
                  </button>
                </div>
              </div>
              <small>{tr('{0}–{1}，仅影响新目标。设为 0 禁止自动派生。', AUTO_SPAWNS.min, AUTO_SPAWNS.max)}</small>
            </form>
            <label className="tf-settings-label-row">
              <span className="tf-settings-label">{tr('默认执行器')}</span>
              <select
                className="tf-select"
                style={{ width: 'auto' }}
                aria-label={tr('默认执行器')}
                disabled={settingsBusy || !health?.settings}
                value={health?.settings?.defaultHarness ?? ''}
                onChange={e => void handleSaveSettings({ defaultHarness: e.target.value as HarnessKind })}
              >
                {!health?.settings?.defaultHarness && <option value="" disabled>—</option>}
                {harnesses.map(({ kind, label, info }) => (
                  <option key={kind} value={kind}>
                    {label}{info && !info.available ? ' · ' + harnessStatusLabel(info) : ''}
                  </option>
                ))}
              </select>
            </label>
            <div className="tf-settings-field">
              <div className="tf-settings-label-row">
                <span className="tf-settings-label">{tr('默认思考强度')}</span>
                <span className="tf-mono" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
                  {defaultEffort}
                </span>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: `repeat(${effortLevels.length}, 1fr)`,
                  gap: 6,
                }}
                role="group"
                aria-label={tr('默认思考强度')}
              >
                {effortLevels.map((level) => {
                  const active = defaultEffort === level;
                  return (
                    <button
                      key={level}
                      type="button"
                      disabled={settingsBusy}
                      aria-pressed={active}
                      onClick={() => void handleSaveSettings({ defaultEffort: level })}
                      className={active ? 'tf-btn tf-btn-sm tf-btn-primary tf-mono' : 'tf-btn tf-btn-sm tf-mono'}
                      style={{ width: '100%' }}
                    >
                      {level}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="tf-settings-field">
              <div className="tf-settings-label-row">
                <span className="tf-settings-label">{tr('执行权限')}</span>
                <span className="tf-mono" style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
                  {permissionMode}
                </span>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(2, 1fr)',
                  gap: 6,
                }}
                role="group"
                aria-label={tr('执行权限')}
              >
                {PERMISSION_MODES.map((mode) => {
                  const active = permissionMode === mode;
                  const meta = PERMISSION_MODE_META[mode];
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={settingsBusy}
                      aria-pressed={active}
                      title={tr(meta.title)}
                      onClick={() => void handleSaveSettings({ permissionMode: mode })}
                      className={active ? 'tf-btn tf-btn-sm tf-btn-primary' : 'tf-btn tf-btn-sm'}
                      style={{ width: '100%' }}
                    >
                      {tr(meta.label)}
                    </button>
                  );
                })}
              </div>
              <div role="status" style={{ fontSize: 'var(--text-caption)', color: permissionMode === 'full-access' ? 'var(--color-danger)' : 'var(--color-muted)' }}>
                {permissionMode === 'full-access'
                  ? tr('所有目标的新运行都将跳过沙盒与审批，可修改工作区外的文件。')
                  : tr('限制工作区外写入。完全权限会对所有目标关闭沙盒与审批。')}
              </div>
            </div>

            <button type="button" className="tf-settings-link" onClick={() => onTabChange('models')}>
              <span className="tf-settings-label">{tr('默认模型')}</span>
              <span className="tf-clamp-1">{chosenModels.length ? chosenModels.join(tr('，')) : tr('都由各执行器自己决定')}</span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </section>}

          {/* Its own page: the list grows with every harness, and one scrollbar is enough. */}
          {tab === 'models' && <section className="tf-settings-section" style={{ gap: 4 }} aria-label={tr('默认模型')}>
            {[harnesses.filter(h => h.info?.available), harnesses.filter(h => !h.info?.available)].map((group, index) => group.length > 0 && (
              <div key={index} className="tf-settings-models">
                <div className="tf-settings-label-row">
                  <span className="tf-settings-heading">{index ? tr('未就绪') : tr('就绪')}</span>
                  {!index && <span className="tf-settings-heading">{tr('实际强度')}</span>}
                </div>
                {group.map(({ kind, label, info }) => {
                  const models = info?.models ?? [];
                  const current = defaultModels[kind] ?? '';
                  return (
                    <div key={kind} className="tf-settings-model-row">
                      <span className="tf-clamp-1" title={label}>{label}</span>
                      <select
                        className="tf-select tf-mono"
                        aria-label={tr('{0} 默认模型', label)}
                        disabled={settingsBusy || (!models.length && !current)}
                        value={current}
                        onChange={(e) => void handleSaveSettings({ defaultModels: { [kind]: e.target.value || null } })}
                      >
                        <option value="">{kind === 'dsh' ? tr('由 dsh 配置') : tr('自动（CLI 默认）')}</option>
                        {models.map((m) => (
                          <option key={m} value={m}>
                            {info?.modelLabels?.[m] ?? m}
                          </option>
                        ))}
                        {current && !models.includes(current) && (
                          <option value={current}>{current}</option>
                        )}
                      </select>
                      {info && !info.available ? (
                        <button type="button" className="tf-btn tf-btn-sm" aria-label={tr('{0} {1}，查看原因', label, harnessStatusLabel(info))} onClick={() => onTabChange('harnesses')}>
                          {harnessStatusLabel(info)}
                        </button>
                      ) : (
                        <span className="tf-mono">{kind === 'dsh' ? tr('随配置') : info?.defaultEffort ?? '—'}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </section>}

          {tab === 'run' && goal && (
            <section
              className="tf-settings-section"
              style={{ gap: 10, paddingTop: 16, borderTop: '1px solid var(--color-border)' }}
              aria-label={tr('当前目标配置')}
            >
              <div className="tf-settings-label-row">
                <span className="tf-settings-heading">{tr('当前目标')}</span>
                <span
                  className="tf-clamp-1"
                  title={goal.title}
                  style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)', maxWidth: 260 }}
                >
                  {goal.title}
                </span>
              </div>

              <div className="tf-settings-field">
                <div className="tf-settings-label-row">
                  <label htmlFor="settings-max-auto-spawns" className="tf-settings-label">
                    {tr('Agent 自动派生上限')}
                  </label>
                  <span
                    className="tf-mono tf-tabular"
                    style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}
                  >
                    {tr('已派生')} {autoSpawnedCount} / {goal.maxAutoSpawns}
                  </span>
                </div>

                <div className="tf-stepper">
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm"
                    disabled={goalDisabled || currentNumeric <= AUTO_SPAWNS.min}
                    onClick={() => handleStep(-1)}
                    aria-label={tr('减少自动派生上限')}
                  >
                    <Minus size={13} />
                  </button>
                  <input
                    id="settings-max-auto-spawns"
                    ref={limitInputRef}
                    type="number"
                    inputMode="numeric"
                    min={AUTO_SPAWNS.min}
                    max={AUTO_SPAWNS.max}
                    step={1}
                    disabled={goalDisabled}
                    className="tf-input tf-mono tf-tabular tf-stepper-input"
                    aria-label={tr('Agent 自动派生上限')}
                    value={draftLimit}
                    onChange={(e) => setDraftLimit(e.target.value)}
                    onBlur={handleCommitDraft}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleCommitDraft();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="tf-btn tf-btn-sm"
                    disabled={goalDisabled || currentNumeric >= AUTO_SPAWNS.max}
                    onClick={() => handleStep(1)}
                    aria-label={tr('增加自动派生上限')}
                  >
                    <Plus size={13} />
                  </button>
                  <span
                    className="tf-mono tf-tabular"
                    style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)', marginLeft: 4 }}
                  >
                    {AUTO_SPAWNS.min}–{AUTO_SPAWNS.max}
                  </span>
                </div>

                <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>
                  {goal.archived
                    ? tr('已归档目标不可修改，取消归档后可调整。')
                    : tr('已完成的派生节点也计入额度。可直接输入或滚轮调整，设为 0 则禁止自动派生。')}
                </div>
              </div>
            </section>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '10px 18px',
            borderTop: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <span style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)' }}>{tr('改动会立即保存')}</span>
          <button type="button" className="tf-btn tf-btn-sm" onClick={handleClose}>
            {tr('完成')}
          </button>
        </div>
      </div>
    </div>
  );
}
