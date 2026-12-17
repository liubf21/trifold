import { HarnessIcon } from './HarnessIcon.tsx';
import { PathField } from './PathField.tsx';
import { tr, type Message } from '../lib/i18n.ts';
import { useEffect, useState } from 'react';
import { ChevronRight, RefreshCw, X } from 'lucide-react';
import {
  AUTO_SPAWNS,
  HARNESSES,
  parseAutoSpawnLimit,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type HarnessKind,
  type PermissionMode,
  type ReasoningEffort,
} from '../../../shared/types.ts';
import type { HealthResponse, SettingsPatch } from '../lib/api.ts';
import { getHarnessShortName, harnessStatusLabel } from '../lib/layout.ts';
import { shortPath } from '../lib/path.ts';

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
  /** This page receives live changes from the server. */
  connected: boolean;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  health: HealthResponse | null;
  healthError: string | null;
  refreshingHealth: boolean;
  onRefreshHealth: () => Promise<void>;
  onUpdateSettings: (body: SettingsPatch) => Promise<void>;
}

export function SettingsModal({
  tab,
  connected,
  onTabChange,
  onClose,
  health,
  healthError,
  refreshingHealth,
  onRefreshHealth,
  onUpdateSettings,
}: SettingsModalProps) {
  const open = tab !== null;
  const [savingSettings, setSavingSettings] = useState(false);
  const [defaultDraft, setDefaultDraft] = useState<string | null>(null);
  const defaultLimit = health?.settings?.maxAutoSpawns;
  const parsedDefault = parseAutoSpawnLimit(defaultDraft ?? undefined);
  const limitChanged = parsedDefault !== undefined && parsedDefault !== defaultLimit;
  // Not through handleSaveSettings: that disables the form, and would swallow the click that took the focus away.
  const commitLimit = () => {
    if (limitChanged) void onUpdateSettings({ maxAutoSpawns: parsedDefault });
    setDefaultDraft(null);
  };
  // Escape closes the dialog without a blur.
  useEffect(() => { if (!open) commitLimit(); }, [open]);
  const harnesses = HARNESSES.map(kind => ({
    kind, label: getHarnessShortName(kind), info: health?.harnesses.find(h => h.kind === kind),
  }));
  const settingsBusy = savingSettings || refreshingHealth;
  const defaultEffort: ReasoningEffort = health?.settings?.defaultEffort ?? 'high';
  const defaultModels = health?.settings?.defaultModels ?? {};
  const effortLevels = REASONING_EFFORTS.filter(level => level !== 'max' || defaultEffort === level ||
    harnesses.some(({ info }) => info?.available && info.efforts.includes(level)));
  const chosenModels = harnesses.flatMap(({ kind, label, info }) => {
    // The detected one counts only for a harness that can run.
    const model = defaultModels[kind] || (info?.available && info.defaultModel);
    return model ? `${label} ${info?.modelLabels?.[model] ?? model}` : [];
  });
  const permissionMode: PermissionMode = health?.settings?.permissionMode ?? 'workspace-write';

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

  return (
    <div
      className="tf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tr('设置')}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="tf-modal" style={{ maxWidth: 540, height: 'min(100dvh - 40px, 700px)' }}>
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
            onClick={onClose}
            aria-label={tr('关闭窗口')}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div
          style={{
            flex: 1,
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
                  <span className="tf-settings-label"><HarnessIcon kind={kind} />{kind === 'dsh' ? 'DeepSeek Harness' : label}</span>
                  <span className="tf-mono tf-clamp-1" title={info?.version ?? undefined} style={{ marginRight: 'auto' }}>
                    {info?.version}
                  </span>
                  <span className="tf-ready" style={{ color: info?.available ? 'var(--color-ink)' : undefined }}>
                    <span className={`tf-dot tf-dot-${info ? info.available ? 'done' : 'failed' : 'pending'}`} />
                    {info ? harnessStatusLabel(info) : refreshingHealth ? tr('检测中') : tr('未知')}
                  </span>
                </div>
                {info?.available ? (
                  <div className="tf-mono tf-clamp-1" title={info.binaryPath ?? undefined}>
                    {info.binaryPath && shortPath(info.binaryPath)}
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
              <span className="tf-clamp-2">{chosenModels.length ? chosenModels.join(tr('，')) : tr('使用各执行器的默认模型')}</span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
            <div className="tf-settings-field">
              <div className="tf-settings-label-row">
                <label className="tf-settings-label" htmlFor="settings-default-limit">{tr('探索点自动新增上限')}</label>
                <input id="settings-default-limit" className="tf-input tf-mono tf-stepper-input"
                  type="number" inputMode="numeric" min={AUTO_SPAWNS.min} max={AUTO_SPAWNS.max} step={1}
                  disabled={settingsBusy || defaultLimit === undefined}
                  value={defaultDraft ?? defaultLimit ?? ''} onChange={e => setDefaultDraft(e.target.value)}
                  onBlur={commitLimit} onKeyDown={e => { if (e.key === 'Enter') commitLimit(); }} />
              </div>
              <small>{tr('新建目标的默认值，范围 {0}–{1}；设为 0 则禁止 AI 自动新增。现有目标请在「目标设置」中单独调整。', AUTO_SPAWNS.min, AUTO_SPAWNS.max)}</small>
            </div>
            <div>
              <div className="tf-settings-label-row">
                <span className="tf-settings-label">{tr('Trifold 服务')}</span>
                <span className="tf-ready">
                  <span className={`tf-dot tf-dot-${connected ? 'done' : 'failed'}`} />
                  {connected ? tr('已连接') : tr('未连接')}
                </span>
              </div>
              {health?.dataDir && <PathField label={tr('数据目录')} path={health.dataDir} />}
            </div>
          </section>}

          {/* Its own page: the list grows with every harness, and one scrollbar is enough. */}
          {tab === 'models' && <section className="tf-settings-section" style={{ gap: 4 }} aria-label={tr('默认模型')}>
            {[harnesses.filter(h => h.info?.available), harnesses.filter(h => !h.info?.available)].map((group, index) => group.length > 0 && (
              <div key={index} className="tf-settings-models">
                <div className="tf-settings-label-row">
                  <span className="tf-settings-heading tf-ready">
                    <span className={`tf-dot tf-dot-${index ? 'failed' : 'done'}`} />
                    {index ? tr('未就绪') : tr('就绪')}
                  </span>
                  {!index && <span className="tf-settings-heading">{tr('实际强度')}</span>}
                </div>
                {group.map(({ kind, label, info }) => {
                  const models = info?.models ?? [];
                  const current = defaultModels[kind] ?? '';
                  // Once a model is chosen the server reports that one here, not what the CLI would pick.
                  const detected = !current && info?.defaultModel;
                  return (
                    <div key={kind} className="tf-settings-model-row">
                      <span className="tf-clamp-1" title={label}><HarnessIcon kind={kind} />{label}</span>
                      <select
                        className="tf-select tf-mono"
                        aria-label={tr('{0} 默认模型', label)}
                        disabled={settingsBusy || (!models.length && !current)}
                        value={current}
                        onChange={(e) => void handleSaveSettings({ defaultModels: { [kind]: e.target.value || null } })}
                      >
                        <option value="">{kind === 'dsh' ? tr('由 dsh 配置') : detected ? tr('自动（CLI 默认 · {0}）', info.modelLabels?.[detected] ?? detected) : tr('自动（CLI 默认）')}</option>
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
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '10px 18px',
            borderTop: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 10,
          }}
        >
          <button type="button" className="tf-btn tf-btn-sm" onClick={onClose}>
            {tr('完成')}
          </button>
        </div>
      </div>
    </div>
  );
}
