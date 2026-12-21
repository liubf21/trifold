import { confirmAction } from '../lib/confirm.ts';
import { useEffect, useRef, useState } from 'react';
import { FolderOpen, Loader2, X } from 'lucide-react';
import type { UpdateGoalInput } from '../../../shared/interfaces.ts';
import {
  archivedTaskIds, AUTO_SPAWNS, CONCURRENCY, effectiveRemoteExecutionMode, isArchivedConclusion,
  parseAutoSpawnLimit, parseConcurrencyLimit, REMOTE_EXECUTION_MODES,
} from '../../../shared/types.ts';
import type { Goal, GoalRemoteConfig, RemoteExecutionMode, SshHostEntry, SshTestResult } from '../../../shared/types.ts';
import {
  fetchGoalGraph, fetchSshHosts, getErrorMessage, pickDirectory, testSshConnection,
} from '../lib/api.ts';
import { tr } from '../lib/i18n.ts';
import { SshDirectoryField } from './SshDirectoryField.tsx';

const reuseConfig = `  ControlMaster auto
  ControlPath ~/.ssh/tf-%C
  ControlPersist 5m`;

function SshConnectionTest({ sshTarget, remoteCwd, executionMode }: GoalRemoteConfig) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<SshTestResult | null>(null);
  const [copyLabel, setCopyLabel] = useState<'复制配置' | '已复制' | '请手动复制'>('复制配置');
  const isRemoteHarness = effectiveRemoteExecutionMode({ executionMode }) === 'remote-harness';
  const slow = !isRemoteHarness && Boolean(result?.ok && result.latencyMs >= 1_000);

  async function testConnection() {
    setTesting(true);
    setResult(null);
    setCopyLabel('复制配置');
    try {
      setResult(await testSshConnection({ sshTarget, remoteCwd, ...(isRemoteHarness ? { executionMode: 'remote-harness' } : {}) }));
    } catch (err) {
      setResult({ ok: false, sshTarget, remoteCwd, ...(isRemoteHarness ? { executionMode: 'remote-harness' } : {}), error: getErrorMessage(err), latencyMs: 0 });
    } finally {
      setTesting(false);
    }
  }

  async function copyConfig() {
    try {
      await navigator.clipboard.writeText(reuseConfig);
      setCopyLabel('已复制');
    } catch {
      setCopyLabel('请手动复制');
    }
  }

  return (
    <div style={{ fontSize: 'var(--text-caption)', color: 'var(--color-muted)', overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <button type="button" className="tf-btn tf-btn-sm"
          disabled={!sshTarget || !remoteCwd || testing} onClick={testConnection}>
          {testing ? tr('测试中…') : tr('测试连接')}
        </button>
        {result?.ok && (
          <span className="tf-mono" title={result.resolvedRemoteCwd}>{tr('已连通 (')}{result.latencyMs}ms)</span>
        )}
      </div>
      {result && !result.ok && <div style={{ color: 'var(--color-danger)' }}>{result.error}</div>}
      {result?.ok && result.remoteHarness?.available && (
        <div className="tf-mono" title={result.remoteHarness.binaryPath ?? undefined}>
          {tr('远端 Codex {0} 就绪', result.remoteHarness.version ?? '')}
        </div>
      )}
      {!isRemoteHarness && result?.reuse === 'available' && tr('主连接可用')}
      {!isRemoteHarness && result?.reuse === 'configured' && tr('已配置复用，未确认主连接。请检查 ControlPath 目录和权限。')}
      {!isRemoteHarness && result?.reuse === 'unknown' && tr('无法检测 SSH 复用配置。')}
      {slow && <div>{tr('本次较慢，建议再测一次对比耗时。')}</div>}
      {!isRemoteHarness && (result?.reuse === 'disabled' || slow) && (
        <details style={{ marginTop: 4 }}>
          <summary style={{ cursor: 'pointer' }}>
            {result?.reuse === 'disabled' ? tr('未启用自动复用 · 查看配置') : tr('对照复用配置')}
          </summary>
          {tr('若未启用，将以下选项放在 ~/.ssh/config 对应 Host 段开头。已启用则无需重复添加。')}
          <pre className="tf-mono" style={{ whiteSpace: 'pre-wrap', userSelect: 'text', margin: '4px 0' }}>
            {reuseConfig}
          </pre>
          <button type="button" className="tf-btn tf-btn-sm" onClick={copyConfig}>{tr(copyLabel)}</button>
        </details>
      )}
    </div>
  );
}

interface GoalModalProps {
  /** Omit to create a Goal. */
  goal?: Goal;
  focusBackground?: boolean;
  goals: Goal[];
  /** Points AI has added to `goal` so far. */
  autoSpawnedCount: number;
  fullAccess: boolean;
  onClose: () => void;
  onCreate: (data: { title: string; description?: string; cwd?: string; remote?: GoalRemoteConfig | null }) => Promise<void>;
  onUpdate: (goalId: string, data: UpdateGoalInput) => Promise<void>;
}

export function GoalModal({ goal, focusBackground, goals, autoSpawnedCount, fullAccess, onClose, onCreate, onUpdate }: GoalModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [initial] = useState({
    title: goal?.title ?? '',
    description: goal?.description ?? '',
    ssh: Boolean(goal?.remote),
    cwd: goal?.cwd ?? '',
    sshTarget: goal?.remote?.sshTarget ?? '',
    remoteCwd: goal?.remote?.remoteCwd ?? '',
    executionMode: effectiveRemoteExecutionMode(goal?.remote) as RemoteExecutionMode,
    limit: String(goal?.maxAutoSpawns ?? ''),
    concurrency: String(goal?.maxConcurrency ?? ''),
  });
  const [draft, setDraft] = useState(initial);
  const change = (patch: Partial<typeof initial>) => setDraft(prev => ({ ...prev, ...patch }));
  const [hosts, setHosts] = useState<SshHostEntry[]>([]);
  const [customHost, setCustomHost] = useState(false);
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    // Opening focuses the first control, which is the close button.
    el.querySelector<HTMLElement>(focusBackground ? '#goal-background' : '#goal-title')!.focus();
    return () => el.close();
  }, []);

  useEffect(() => {
    if (!draft.ssh) return;
    let active = true;
    void fetchSshHosts().then(({ hosts }) => {
      if (!active) return;
      setHosts(hosts);
      if (initial.sshTarget && hosts.length && !hosts.some(h => h.alias === initial.sshTarget)) setCustomHost(true);
    }, () => {});
    return () => { active = false; };
  }, [draft.ssh, initial]);

  const title = draft.title.trim();
  const description = draft.description.trim();
  const cwd = draft.cwd.trim();
  const remote: GoalRemoteConfig | null = draft.ssh
    ? {
        sshTarget: draft.sshTarget.trim(),
        remoteCwd: draft.remoteCwd.trim(),
        ...(draft.executionMode === 'remote-harness' ? { executionMode: 'remote-harness' } : {}),
      }
    : null;
  const limit = parseAutoSpawnLimit(draft.limit);
  const concurrency = parseConcurrencyLimit(draft.concurrency);
  const valid = (!goal || (limit !== undefined && concurrency !== undefined)) && Boolean(title && (remote ? remote.sshTarget && remote.remoteCwd : cwd));
  const heading = goal ? tr('目标设置') : tr('新建目标');

  async function close() {
    if (saving) return;
    if (JSON.stringify(draft) !== JSON.stringify(initial) && !await confirmAction(tr('放弃未保存的更改？'), tr('放弃更改'))) return;
    onClose();
  }

  async function browse() {
    setPicking(true);
    setError('');
    try {
      const { path } = await pickDirectory(cwd || undefined);
      if (path) change({ cwd: path });
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setPicking(false);
    }
  }

  async function update(goal: Goal) {
    const patch: UpdateGoalInput = {};
    if (title !== goal.title) patch.title = title;
    if (limit !== goal.maxAutoSpawns) patch.maxAutoSpawns = limit;
    if (concurrency !== goal.maxConcurrency) patch.maxConcurrency = concurrency;
    if (!remote && cwd !== goal.cwd) patch.cwd = cwd;
    if (remote?.sshTarget !== goal.remote?.sshTarget || remote?.remoteCwd !== goal.remote?.remoteCwd ||
        effectiveRemoteExecutionMode(remote) !== effectiveRemoteExecutionMode(goal.remote)) patch.remote = remote;
    if (draft.description !== goal.description && description !== goal.description) {
      // Runs may have finished since the dialog opened.
      let graph;
      try {
        graph = await fetchGoalGraph(goal.id);
      } catch (err) {
        throw new Error(tr('无法检查影响范围：{0}', getErrorMessage(err)));
      }
      if (description !== graph.goal.description) {
        const archived = archivedTaskIds(graph.tasks);
        const done = graph.points.filter(p => p.status === 'done' && !isArchivedConclusion(p, archived)).length;
        const questions = graph.points.filter(p => p.status === 'needs_human' && p.pendingQuestion?.runId).length;
        const warning = !questions
          ? tr('修改目标背景会让 {0} 个已完成的探索点过期，需要重跑。', done)
          : done
            ? tr('修改目标背景会让 {0} 个已完成的探索点过期，{1} 个进行中的人工提问只保存答复后仍需重跑。', done, questions)
            : tr('修改目标背景会让 {0} 个进行中的人工提问只保存答复后仍需重跑。', questions);
        if (!await confirmAction(tr('保存目标背景？'), tr('保存'), warning)) return false;
        patch.description = description;
      }
    }
    if (Object.keys(patch).length) await onUpdate(goal.id, patch);
    return true;
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!valid || saving) return;
    setSaving(true);
    setError('');
    try {
      if (!goal) {
        await onCreate({ title, cwd: remote ? undefined : cwd, remote, description: description || undefined });
      } else if (!await update(goal)) return;
      onClose();
    } catch (err) {
      // Notices are behind this dialog, so say it here.
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog ref={dialog} className="tf-modal-backdrop tf-dialog" aria-label={heading}
      // A browser lets a page refuse only one Escape in a row, so keep the key from becoming a close request.
      onKeyDown={e => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        void close();
      }}
      onCancel={e => { e.preventDefault(); void close(); }}
      onClick={e => { if (e.target === e.currentTarget) void close(); }}>
      <form className="tf-modal tf-goal-form" onSubmit={e => void submit(e)}>
        <header>
          <h2>{heading}</h2>
          <button type="button" className="tf-icon-btn" aria-label={tr('关闭窗口')} disabled={saving} onClick={() => void close()}>
            <X size={16} />
          </button>
        </header>
        <div className="tf-goal-fields">
          <div className="tf-field">
            <label htmlFor="goal-title">{tr('目标名称')}</label>
            <input id="goal-title" className="tf-input" required
              placeholder={tr('例如：给新同事写一份项目上手指南')}
              value={draft.title} onChange={e => change({ title: e.target.value })} />
          </div>
          <div className="tf-field">
            <label htmlFor="goal-background">{tr('目标背景（可选）')}</label>
            <textarea id="goal-background" className="tf-textarea" rows={5}
              aria-label={tr('目标背景')}
              placeholder={tr('例如：面向第一次接触项目的人，只写步骤，不改代码。')}
              value={draft.description} onChange={e => change({ description: e.target.value })} />
          </div>
          <div className="tf-field">
            <span>{tr('工作目录')}</span>
            <div className="tf-segmented tf-link-tabs" role="tablist" aria-label={tr('工作区类型')}>
              {([false, true] as const).map(ssh => (
                <button key={String(ssh)} type="button" role="tab" className="tf-segmented-item"
                  aria-selected={draft.ssh === ssh} data-active={draft.ssh === ssh} onClick={() => change({ ssh })}>
                  {ssh ? tr('远端 SSH') : tr('本地目录')}
                </button>
              ))}
            </div>
            {!draft.ssh ? (
              <>
                <div className="tf-goal-row">
                  <input className="tf-input" required aria-label={tr('工作目录')} placeholder="/path/to/workspace"
                    value={draft.cwd} onChange={e => change({ cwd: e.target.value })} />
                  <button type="button" className="tf-btn" disabled={picking} onClick={() => void browse()}
                    aria-label={tr('在文件管理器中选择工作目录')}>
                    <FolderOpen size={16} />
                    <span>{tr('选择文件夹')}</span>
                  </button>
                </div>
                {!goal && <small>{tr('AI 能在这里读写文件。第一次试用，建议选一个空文件夹。')}</small>}
              </>
            ) : (
              <>
                <div className="tf-goal-row">
                  {hosts.length > 0 && !customHost ? (
                    <select className="tf-select" required aria-label={tr('SSH 目标')} value={draft.sshTarget}
                      onChange={e => {
                        if (e.target.value === '__custom__') setCustomHost(true);
                        change({ sshTarget: e.target.value === '__custom__' ? '' : e.target.value });
                      }}>
                      <option value="">{tr('从 ~/.ssh/config 选择…')}</option>
                      {hosts.map(h => (
                        <option key={h.alias} value={h.alias}>
                          {h.alias}{h.hostName && h.hostName !== h.alias ? ` (${h.user ? `${h.user}@` : ''}${h.hostName})` : ''}
                        </option>
                      ))}
                      <option value="__custom__">{tr('+ 手动输入…')}</option>
                    </select>
                  ) : (
                    <>
                      <input className="tf-input" required aria-label={tr('SSH 目标')} placeholder={tr('SSH 目标 (alias 或 user@host)')}
                        value={draft.sshTarget} onChange={e => change({ sshTarget: e.target.value })} />
                      {hosts.length > 0 && (
                        <button type="button" className="tf-btn" onClick={() => { setCustomHost(false); change({ sshTarget: '' }); }}>
                          {tr('列表')}
                        </button>
                      )}
                    </>
                  )}
                </div>
                <SshDirectoryField goals={goals} sshTarget={draft.sshTarget.trim()}
                  remoteCwd={draft.remoteCwd} onChange={remoteCwd => change({ remoteCwd })} />
                <div className="tf-segmented tf-link-tabs" role="tablist" aria-label={tr('远端执行方式')}>
                  {REMOTE_EXECUTION_MODES.map(mode => (
                    <button key={mode} type="button" role="tab" className="tf-segmented-item"
                      aria-selected={draft.executionMode === mode} data-active={draft.executionMode === mode}
                      onClick={() => change({ executionMode: mode })}>
                      {mode === 'remote-harness' ? tr('远端直接运行执行器') : tr('本机执行器 + SSH')}
                    </button>
                  ))}
                </div>
                <SshConnectionTest key={JSON.stringify([draft.sshTarget, draft.remoteCwd, draft.executionMode])}
                  sshTarget={draft.sshTarget.trim()} remoteCwd={draft.remoteCwd.trim()} executionMode={draft.executionMode} />
                {draft.executionMode === 'remote-harness'
                  ? <small>{tr('直接在远端主机目录内运行 Codex（首版仅支持 Codex；暂不支持本机图片附件与远端调用 Trifold CLI）。')}</small>
                  : !fullAccess && <small>{tr('建议在左下角「设置」开启完全权限，便于本机 CLI 访问 SSH 密钥。')}</small>}
              </>
            )}
          </div>
          {goal && (
            <div className="tf-field">
              <label htmlFor="goal-limit">{tr('自动派生上限')}</label>
              <input id="goal-limit" className="tf-input" type="number" inputMode="numeric" required disabled={goal.archived}
                min={AUTO_SPAWNS.min} max={AUTO_SPAWNS.max} step={1}
                value={draft.limit} onChange={e => change({ limit: e.target.value })} />
              <small>{goal.archived
                ? tr('已归档目标不可修改，取消归档后可调整。')
                : tr('范围 {0}–{1}；设为 0 禁止自动派生。已派生 {2} 个（含已完成）。', AUTO_SPAWNS.min, AUTO_SPAWNS.max, autoSpawnedCount)}</small>
            </div>
          )}
          {goal && (
            <div className="tf-field">
              <label htmlFor="goal-concurrency">{tr('同时运行上限')}</label>
              <input id="goal-concurrency" className="tf-input" type="number" inputMode="numeric" required disabled={goal.archived}
                min={CONCURRENCY.min} max={CONCURRENCY.max} step={1}
                value={draft.concurrency} onChange={e => change({ concurrency: e.target.value })} />
              <small>{tr('范围 {0}–{1}。只在开启自动推进时生效。', CONCURRENCY.min, CONCURRENCY.max)}</small>
            </div>
          )}
          {error && <div role="alert">{error}</div>}
        </div>
        <footer>
          <button type="button" className="tf-btn tf-btn-ghost" disabled={saving} onClick={() => void close()}>{tr('取消')}</button>
          <button type="submit" className="tf-btn tf-btn-primary" disabled={!valid || saving}>
            {saving && <Loader2 size={14} className="animate-spin" />}
            {goal ? tr('保存') : tr('创建')}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
