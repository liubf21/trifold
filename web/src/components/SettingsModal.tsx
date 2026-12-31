import { HarnessIcon } from './HarnessIcon.tsx';
import { McpPicker } from './McpPicker.tsx';
import { EffortSelect, ModelSelect, type ModelOverride } from './ModelEffort.tsx';
import { PathField } from './PathField.tsx';
import { RECENT_DONE_WINDOW_HOURS_OPTIONS } from '../../../shared/global-inbox.ts';
import { recentDoneWindowHours, recentWindowLabel, setRecentDoneWindowHours, subscribeRecentDoneWindow } from '../lib/overview-window.ts';
import { languagePreference, setLanguage, tr, type Message } from '../lib/i18n.ts';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ChangeEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Database, Palette, Play, RefreshCw, Terminal, X } from 'lucide-react';
import {
  getDefaultGraphFold,
  setDefaultGraphFold,
  subscribeDefaultGraphFold,
} from '../lib/graph-fold.ts';
import {
  AUTO_SPAWNS,
  CONCURRENCY,
  effortForAll,
  HARNESSES,
  isMcpHarness,
  parseAutoSpawnLimit,
  parseConcurrencyLimit,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  resolveModelChoice,
  type HarnessKind,
  type McpHarness,
  type McpSelection,
  type PermissionMode,
} from '../../../shared/types.ts';
import type { HealthResponse, SettingsPatch } from '../lib/api.ts';
import { getHarnessShortName, harnessStatusLabel } from '../lib/layout.ts';
import { tildePath } from '../lib/path.ts';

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
  { key: 'run', icon: Play, label: '运行', hint: '新目标的默认值与执行权限。' },
  { key: 'harnesses', icon: Terminal, label: '执行器与模型', hint: '各执行器的默认模型与思考强度。' },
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
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const defaultGraphFold = useSyncExternalStore(subscribeDefaultGraphFold, getDefaultGraphFold);
  const [savingSettings, setSavingSettings] = useState(false);
  // MCP choices still being stored. Kept here because switching pages or closing the dialog unmounts the pickers.
  const [pendingMcp, setPendingMcp] = useState<Partial<Record<McpHarness, { selection: McpSelection }>>>({});
  const saveMcp = async (kind: McpHarness, selection: McpSelection) => {
    const pending = { selection };
    setPendingMcp(current => ({ ...current, [kind]: pending }));
    await onUpdateSettings({ mcpSelection: { [kind]: selection } });
    // Keep a newer choice made while this one was saving.
    setPendingMcp(current => current[kind] === pending ? { ...current, [kind]: undefined } : current);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const el = dialogRef.current;
    if (!el) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!el.open) el.showModal();
    const initialFocus = el.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"], button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    );
    initialFocus?.focus();
    return () => {
      if (el.open) el.close();
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);
  const spawnLimit = useLimitField(open, health?.settings?.maxAutoSpawns, parseAutoSpawnLimit,
    maxAutoSpawns => onUpdateSettings({ maxAutoSpawns }));
  const runLimit = useLimitField(open, health?.settings?.maxConcurrency, parseConcurrencyLimit,
    maxConcurrency => onUpdateSettings({ maxConcurrency }));
  const harnesses = HARNESSES.map(kind => ({
    kind, label: getHarnessShortName(kind), info: health?.harnesses.find(h => h.kind === kind),
  }));
  const settingsLoaded = Boolean(health?.settings);
  const settingsBusy = savingSettings || refreshingHealth;
  const settings = health?.settings;
  // The level every ready tool is at, or at the nearest one its model has.
  const adjustable = settings ? harnesses.flatMap(({ kind, info }) => {
    const effort = info?.available ? resolveModelChoice(kind, info, settings).effort : null;
    return effort ? [{ kind, effort }] : [];
  }) : [];
  const sameLevels = settings && adjustable.length ? REASONING_EFFORTS.filter(level => {
    const all = effortForAll(level, health.harnesses, settings);
    return adjustable.every(({ kind, effort }) => all[kind] === effort);
  }) : [];
  const levelForAll = sameLevels.find(level => level === settings?.defaultEffort) ?? sameLevels[0];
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

  const harnessRow = ({ kind, label, info }: typeof harnesses[number]) => {
    const chosen = settings?.defaultModels[kind];
    const select = {
      harness: kind, info, settings, disabled: settingsBusy,
      onChange: ({ model, effort }: Partial<ModelOverride>) => void handleSaveSettings({
        ...(model && { defaultModels: { [kind]: model } }), ...(effort && { defaultEfforts: { [kind]: effort } }),
      }),
    };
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
              {info.binaryPath && tildePath(info.binaryPath)}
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
        {(info?.available || chosen) && <>
          <ModelSelect {...select} label={tr('{0} 模型', label)} />
          <EffortSelect {...select} label={tr('{0} 思考强度', label)} />
        </>}
      </div>
    );
  };

  return (
    <dialog
      ref={dialogRef}
      className="tf-modal-backdrop tf-dialog"
      aria-label={tr('设置')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          const panel = e.currentTarget.querySelector<HTMLElement>(':popover-open');
          if (panel) panel.hidePopover();
          else onClose();
          return;
        }
        if (e.key === 'Tab') {
          const focusable = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>(
              'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => el.offsetParent !== null);
          if (focusable.length === 0) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (e.shiftKey && (document.activeElement === first || !e.currentTarget.contains(document.activeElement))) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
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
                title={tr('仅检查本地安装，不验证登录与额度')}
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
            <h4>{tr('新建点')}</h4>
            <div className="tf-settings-group">
              <Row title={tr('默认执行器')}>
                <select
                  className="tf-select"
                  aria-label={tr('默认执行器')}
                  disabled={settingsBusy || !settingsLoaded}
                  value={settings?.defaultHarness ?? ''}
                  onChange={e => void handleSaveSettings({ defaultHarness: e.target.value as HarnessKind })}
                >
                  {!settings?.defaultHarness && <option value="" disabled>—</option>}
                  {harnesses.map(({ kind, label, info }) => (
                    <option key={kind} value={kind}>
                      {label}{info && !info.available ? ' · ' + harnessStatusLabel(info) : ''}
                    </option>
                  ))}
                </select>
              </Row>
            </div>
            <h4>{tr('模型与思考强度')}</h4>
            <div className="tf-settings-group">
              <Row title={tr('批量设置思考强度')} hint={tr('模型不支持时采用最接近的强度')}>
                <div className="tf-segmented" role="group" aria-label={tr('批量设置思考强度')}>
                  {REASONING_EFFORTS.map(level => (
                    <button key={level} type="button" className="tf-segmented-item tf-mono" disabled={settingsBusy || !settingsLoaded}
                      data-active={levelForAll === level} aria-pressed={levelForAll === level}
                      onClick={() => void handleSaveSettings({ defaultEffort: level })}>
                      {level}
                    </button>
                  ))}
                </div>
              </Row>
              {harnesses.filter(h => h.info?.available).map(harnessRow)}
            </div>
            {harnesses.some(h => !h.info?.available) && <>
              <h4>{tr('未就绪')}</h4>
              <div className="tf-settings-group">{harnesses.filter(h => !h.info?.available).map(harnessRow)}</div>
            </>}
            {harnesses.some(h => h.info?.available) && <>
              <h4>{tr('MCP 与连接器')}</h4>
              <div className="tf-settings-group">
                {harnesses.filter(h => h.info?.available).map(({ kind, label }) => isMcpHarness(kind) ? (
                  <McpPicker key={kind} harness={kind} label={label} disabled={!settingsLoaded}
                    saved={pendingMcp[kind]?.selection ?? settings?.mcpSelection?.[kind] ?? 'all'}
                    onSave={selection => void saveMcp(kind, selection)} />
                ) : (
                  <div key={kind} className="tf-settings-row tf-mcp-row">
                    <HarnessIcon kind={kind} />
                    <div><strong>{label}</strong></div>
                    <span className="tf-mcp-fixed">{tr('沿用 {0} 配置', label)}</span>
                  </div>
                ))}
              </div>
              <p className="tf-settings-note">{tr('仅对新会话生效。')}</p>
            </>}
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
              <OverviewWindowSettingRow />
              <Row
                title={tr('图谱默认折叠')}
                hint={tr('打开目标图谱时的默认展开方式，可随时在画布中单独展开或折叠。')}
              >
                <div className="tf-segmented" role="group" aria-label={tr('图谱默认折叠')}>
                  {([
                    ['expanded', '全部展开'],
                    ['trees', '折叠每棵树'],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className="tf-segmented-item"
                      data-active={defaultGraphFold === value}
                      aria-pressed={defaultGraphFold === value}
                      onClick={() => {
                        if (defaultGraphFold !== value) setDefaultGraphFold(value);
                      }}
                    >
                      {tr(label)}
                    </button>
                  ))}
                </div>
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
    </dialog>
  );
}

function OverviewWindowSettingRow() {
  const windowHours = useSyncExternalStore(subscribeRecentDoneWindow, recentDoneWindowHours);
  return (
    <Row
      title={tr('总览近期窗口')}
      hint={tr('未标记持续关注的已完成探索点在总览中的保留时长')}
      labelFor="tf-overview-recent-window"
    >
      <select
        id="tf-overview-recent-window"
        className="tf-select"
        aria-label={tr('近期完成窗口')}
        value={windowHours}
        onChange={e => setRecentDoneWindowHours(Number(e.target.value))}
      >
        {RECENT_DONE_WINDOW_HOURS_OPTIONS.map(hours => (
          <option key={hours} value={hours}>{recentWindowLabel(hours)}</option>
        ))}
      </select>
    </Row>
  );
}
