import { HarnessIcon } from './HarnessIcon.tsx';
import { PathField } from './PathField.tsx';
import { languagePreference, setLanguage, tr, type Message } from '../lib/i18n.ts';
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Database, Palette, Play, RefreshCw, Terminal, X } from 'lucide-react';
import {
  AUTO_SPAWNS,
  CONCURRENCY,
  HARNESSES,
  parseAutoSpawnLimit,
  parseConcurrencyLimit,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type HarnessKind,
  type PermissionMode,
} from '../../../shared/types.ts';
import type { HealthResponse, SettingsPatch } from '../lib/api.ts';
import { getHarnessShortName, harnessStatusLabel } from '../lib/layout.ts';
import { shortPath } from '../lib/path.ts';

const PERMISSION_MODE_META: Record<PermissionMode, { label: Message; hint: Message; title: Message }> = {
  'workspace-write': {
    label: '工作区沙盒',
    hint: '只能修改工作区里的文件',
    title: '限制在工作区沙盒内执行（Codex workspace-write / AGY --sandbox / Claude Code 沙箱 / DSH workspace-write / Cursor --sandbox enabled），规划类调用始终只读。Claude Code 的限制只覆盖 Shell 命令和内置文件工具，不含 hooks 和 MCP，且仅支持 macOS，其他系统会拒绝启动',
  },
  'full-access': {
    label: '完全权限',
    hint: '跳过沙盒与审批，可修改工作区外的文件',
    title: '跳过沙盒与命令审批（Codex --dangerously-bypass-approvals-and-sandbox / AGY 无 --sandbox / Claude Code 不启用沙箱 / DSH danger-full-access / Cursor --sandbox disabled --force），允许调用本机 gh / Keychain / 浏览器等；规划类调用仍保持只读',
  },
};

const PAGES = [
  { key: 'run', icon: Play, label: '运行', hint: '新建探索点和新运行使用的默认值，改动自动保存。' },
  { key: 'harnesses', icon: Terminal, label: '执行器与模型', hint: '就绪仅表示通过本地检查，未验证登录或额度。' },
  { key: 'ui', icon: Palette, label: '界面', hint: '只影响这个浏览器。' },
  { key: 'service', icon: Database, label: '服务与数据', hint: '这个页面连接的 Trifold 控制面。' },
] as const satisfies readonly { key: string; icon: typeof Play; label: Message; hint: Message }[];

export type SettingsTab = typeof PAGES[number]['key'];

/** One setting: what it is on the left, its control on the right. */
function Row({ title, hint, labelFor, children }: { title: string; hint?: ReactNode; labelFor?: string; children: ReactNode }) {
  return (
    <div className="tf-settings-row">
      <div>
        {labelFor ? <label htmlFor={labelFor}>{title}</label> : <strong>{title}</strong>}
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  );
}

interface SettingsModalProps {
  /** The open page, or null when the dialog is closed. */
  tab: SettingsTab | null;
  /** This page receives live changes from the server. */
  connected: boolean;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  health: HealthResponse | null;
  healthError: string | null;
  refreshingHealth: boolean;
  onRefreshHealth: () => Promise<void>;
  onUpdateSettings: (body: SettingsPatch) => Promise<boolean>;
}

/** A number input that saves on blur or Enter. Returns the props for that input. */
function useLimitField(
  open: boolean, saved: number | undefined,
  parse: (text: string | undefined) => number | undefined, save: (value: number) => Promise<boolean>,
) {
  const [draft, setDraftState] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const pendingRef = useRef<{ value: number; seq: number } | null>(null);
  const seqRef = useRef(0);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const setDraft = (value: string | null) => {
    draftRef.current = value;
    setDraftState(value);
  };
  // Not through handleSaveSettings: that disables the form, and would swallow the click that took the focus away.
  const commit = () => {
    const draft = draftRef.current;
    if (draft === null) return;
    const parsed = parse(draft);
    const pending = pendingRef.current;
    const targetBase = pending?.value ?? savedRef.current;
    if (parsed === undefined) {
      setDraft(pending ? String(pending.value) : null);
      return;
    }
    if (parsed === targetBase) {
      if (!pending) setDraft(null);
      return;
    }
    const seq = ++seqRef.current;
    pendingRef.current = { value: parsed, seq };
    void save(parsed).then((ok) => {
      if (pendingRef.current?.seq === seq) pendingRef.current = null;
      if (ok && parse(draftRef.current ?? undefined) === parsed) {
        setDraft(null);
      }
    });
  };
  // Escape closes the dialog without a blur.
  useEffect(() => { if (!open) commit(); }, [open]);
  return {
    value: draft ?? saved ?? '', onBlur: commit,
    onChange: (e: ChangeEvent<HTMLInputElement>) => setDraft(e.target.value),
    onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter') commit(); },
  };
}

export function SettingsModal({
  tab,
  connected,
  theme,
  onToggleTheme,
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
  const spawnLimit = useLimitField(open, health?.settings?.maxAutoSpawns, parseAutoSpawnLimit,
    maxAutoSpawns => onUpdateSettings({ maxAutoSpawns }));
  const runLimit = useLimitField(open, health?.settings?.maxConcurrency, parseConcurrencyLimit,
    maxConcurrency => onUpdateSettings({ maxConcurrency }));
  const harnesses = HARNESSES.map(kind => ({
    kind, label: getHarnessShortName(kind), info: health?.harnesses.find(h => h.kind === kind),
  }));
  const settingsLoaded = Boolean(health?.settings);
  const settingsBusy = savingSettings || refreshingHealth;
  const defaultEffort = health?.settings?.defaultEffort;
  const defaultModels = health?.settings?.defaultModels ?? {};
  const effortLevels = REASONING_EFFORTS.filter(level => level !== 'max' || defaultEffort === level ||
    harnesses.some(({ info }) => info?.available && info.efforts.includes(level)));
  const permissionMode = health?.settings?.permissionMode;
  const healthAlert = healthError && (
    <div role="alert" title={healthError} style={{ fontSize: 'var(--text-caption)', marginTop: 12 }}>
      {health ? tr('检测失败，以下为上次结果。') : tr('检测失败，请检查后端连接后重试。')}
    </div>
  );

  if (!open) return null;
  const page = PAGES.find(p => p.key === tab)!;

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
      <div className="tf-modal tf-settings">
        <nav className="tf-settings-nav">
          <h2>{tr('设置')}</h2>
          <div role="tablist" aria-label={tr('设置分类')}>
            {PAGES.map(({ key, icon: Icon, label }) => (
              <button key={key} type="button" role="tab" data-active={tab === key} aria-selected={tab === key}
                onClick={() => onTabChange(key)}>
                <Icon size={16} aria-hidden="true" />
                <span>{tr(label)}</span>
                {key === 'harnesses' && <small>{harnesses.filter(h => h.info?.available).length}/{harnesses.length}</small>}
              </button>
            ))}
          </div>
        </nav>

        <div className="tf-settings-main">
          <header>
            <div>
              <h3>{tr(page.label)}</h3>
              <p>{tr(page.hint)}</p>
            </div>
            {tab === 'harnesses' && (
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
            )}
            <button type="button" className="tf-icon-btn" onClick={onClose} aria-label={tr('关闭窗口')}>
              <X size={16} />
            </button>
          </header>

          {tab === 'run' && <section aria-label={tr('全局默认配置')}>
            {healthAlert}
            <h4>{tr('默认值')}</h4>
            <div className="tf-settings-group">
              <Row title={tr('执行器')} hint={tr('探索点没有单独指定时使用')}>
                <select
                  className="tf-select"
                  aria-label={tr('默认执行器')}
                  disabled={settingsBusy || !settingsLoaded}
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
              </Row>
              <Row title={tr('思考强度')} hint={tr('模型不支持时采用最接近的强度')}>
                <div className="tf-segmented" role="group" aria-label={tr('默认思考强度')}>
                  {effortLevels.map(level => (
                    <button key={level} type="button" className="tf-segmented-item tf-mono" disabled={settingsBusy || !settingsLoaded}
                      data-active={defaultEffort === level} aria-pressed={defaultEffort === level}
                      onClick={() => void handleSaveSettings({ defaultEffort: level })}>
                      {level}
                    </button>
                  ))}
                </div>
              </Row>
              <Row title={tr('新目标默认派生上限')} labelFor="settings-default-limit"
                hint={tr('新目标默认允许自动派生的探索点上限，{0}–{1}，设为 0 禁止。现有目标在「目标设置」中调整。', AUTO_SPAWNS.min, AUTO_SPAWNS.max)}>
                <input id="settings-default-limit" className="tf-input tf-mono tf-stepper-input"
                  type="number" inputMode="numeric" min={AUTO_SPAWNS.min} max={AUTO_SPAWNS.max} step={1}
                  disabled={settingsBusy || !settingsLoaded} {...spawnLimit} />
              </Row>
              <Row title={tr('新目标同时运行上限')} labelFor="settings-default-concurrency"
                hint={tr('新目标开启自动推进时最多同时运行的点数，{0}–{1}。现有目标在「目标设置」中调整。', CONCURRENCY.min, CONCURRENCY.max)}>
                <input id="settings-default-concurrency" className="tf-input tf-mono tf-stepper-input"
                  type="number" inputMode="numeric" min={CONCURRENCY.min} max={CONCURRENCY.max} step={1}
                  disabled={settingsBusy || !settingsLoaded} {...runLimit} />
              </Row>
            </div>

            <h4>{tr('执行权限')} · {tr('对所有目标生效')}</h4>
            <div className="tf-settings-options" role="group" aria-label={tr('执行权限')}>
              {PERMISSION_MODES.map(mode => {
                const meta = PERMISSION_MODE_META[mode];
                return (
                  <button key={mode} type="button" className="tf-settings-option" disabled={settingsBusy || !settingsLoaded}
                    aria-pressed={permissionMode === mode} title={tr(meta.title)}
                    onClick={() => void handleSaveSettings({ permissionMode: mode })}>
                    <i aria-hidden="true" />
                    <span>
                      <strong>{tr(meta.label)}</strong>
                      <small>{tr(meta.hint)}</small>
                    </span>
                  </button>
                );
              })}
            </div>
            {permissionMode === 'full-access' && (
              <p role="status" className="tf-settings-warning">
                {tr('所有目标的新运行都将跳过沙盒与审批，可修改工作区外的文件。')}
              </p>
            )}
          </section>}

          {/* Whether a tool can run and which model it uses, side by side: one list to read, not two. */}
          {tab === 'harnesses' && <section aria-label={tr('执行器与模型')}>
            {healthAlert}
            {[harnesses.filter(h => h.info?.available), harnesses.filter(h => !h.info?.available)].map((group, index) => group.length > 0 && (
              <div key={index}>
                <h4>{index ? tr('未就绪') : tr('就绪')}</h4>
                <div className="tf-settings-group">
                  {group.map(({ kind, label, info }) => {
                    const models = info?.models ?? [];
                    const current = defaultModels[kind] ?? '';
                    // Once a model is chosen the server reports that one here, not what the CLI would pick.
                    const detected = !current && info?.defaultModel;
                    return (
                      <div key={kind} className="tf-settings-row tf-settings-harness">
                        <HarnessIcon kind={kind} />
                        <div>
                          <strong>
                            {kind === 'dsh' ? 'DeepSeek Harness' : label}
                            <span className="tf-mono tf-clamp-1" title={info?.version ?? undefined}>{info?.version}</span>
                            {!info?.available && (
                              <span className="tf-ready">
                                <span className={`tf-dot tf-dot-${info ? 'failed' : 'pending'}`} />
                                {info ? harnessStatusLabel(info) : refreshingHealth ? tr('检测中') : tr('未知')}
                              </span>
                            )}
                          </strong>
                          {info?.available ? (
                            <small className="tf-mono tf-clamp-1" title={info.binaryPath ?? undefined}>
                              {info.binaryPath && shortPath(info.binaryPath)}
                            </small>
                          ) : info?.detail && info.binaryPath ? (
                            <small style={{ overflowWrap: 'anywhere' }}>{info.detail}</small>
                          ) : info && (
                            <small title={info.detail}>
                              {kind === 'dsh' ? tr('安装 @deepseek-ai/dsh（推荐 {0}）', '0.3.0-rc.2') : tr('安装 {0} CLI', label)}{tr('，或设置')} <code>TRIFOLD_{kind.toUpperCase()}_BIN</code>
                            </small>
                          )}
                        </div>
                        {/* A model chosen earlier stays changeable while its tool cannot run. */}
                        {(info?.available || current) && <>
                          <select
                            className="tf-select tf-mono"
                            aria-label={tr('{0} 默认模型', label)}
                            disabled={settingsBusy || (!models.length && !current)}
                            value={current}
                            onChange={(e) => void handleSaveSettings({ defaultModels: { [kind]: e.target.value || null } })}
                          >
                            <option value="">{kind === 'dsh' ? tr('由 dsh 配置') : detected ? tr('自动（CLI 默认 · {0}）', info?.modelLabels?.[detected] ?? detected) : tr('自动（CLI 默认）')}</option>
                            {models.map((m) => (
                              <option key={m} value={m}>
                                {info?.modelLabels?.[m] ?? m}
                              </option>
                            ))}
                            {current && !models.includes(current) && (
                              <option value={current}>{current}</option>
                            )}
                          </select>
                          <span className="tf-mono tf-settings-effort" title={tr('实际强度')}>
                            {kind === 'dsh' ? tr('随配置') : info?.defaultEffort ?? '—'}
                          </span>
                        </>}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </section>}

          {tab === 'ui' && <section aria-label={tr('界面')}>
            <div className="tf-settings-group">
              <Row title={tr('主题')}>
                <div className="tf-segmented" role="group" aria-label={tr('主题')}>
                  {(['light', 'dark'] as const).map(value => (
                    <button key={value} type="button" className="tf-segmented-item"
                      data-active={theme === value} aria-pressed={theme === value}
                      onClick={() => { if (theme !== value) onToggleTheme(); }}>
                      {value === 'dark' ? tr('深色') : tr('浅色')}
                    </button>
                  ))}
                </div>
              </Row>
              <Row title={tr('语言')}>
                <select className="tf-select" aria-label={tr('界面语言')} value={languagePreference()}
                  onChange={e => setLanguage(e.target.value)}>
                  <option value="auto">{tr('跟随浏览器')}</option>
                  <option value="en" lang="en">English</option>
                  <option value="zh-CN" lang="zh-CN">简体中文</option>
                </select>
              </Row>
            </div>
          </section>}

          {tab === 'service' && <section aria-label={tr('服务与数据')}>
            <div className="tf-settings-group">
              <Row title={tr('Trifold 控制面')}>
                <span className="tf-ready">
                  <span className={`tf-dot tf-dot-${connected ? 'done' : 'failed'}`} />
                  {connected ? tr('已连接') : tr('未连接')}
                </span>
              </Row>
              {health?.dataDir && <PathField label={tr('数据目录')} path={health.dataDir} />}
            </div>
          </section>}
        </div>
      </div>
    </div>
  );
}
