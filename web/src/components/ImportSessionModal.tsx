import { HarnessIcon } from './HarnessIcon.tsx';
import { shortPath } from '../lib/path.ts';
import { tr } from '../lib/i18n.ts';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronDown, ChevronRight, Download, Folder, Loader2, RefreshCw, Search, Sparkles, X } from 'lucide-react';
import type { NativeImportResult } from '../../../shared/interfaces.ts';
import { HARNESSES, REMOTE_SESSION_MAX_BYTES } from '../../../shared/types.ts';
import type {
  Goal, HarnessKind, HarnessStatus, NativeSessionSummary, OrganizedGoalDraft,
  OrganizeSessionItem, OrganizeSessionsPlan, RemoteSessionPage, RemoteSessionSummary, Task,
} from '../../../shared/types.ts';
import {
  fetchNativeSessions, fetchRemoteSessions, previewRemoteSession, formatBytes, formatRelativeTime, getErrorMessage, organizeNativeSessions,
  type commitOrganizedGoals, type ImportGranularity,
} from '../lib/api.ts';
import { getHarnessDisplayName, getHarnessShortName } from '../lib/layout.ts';
import { diagnostic } from '../lib/diagnostics.ts';
import { goalLabel } from '../lib/starter.ts';

export type ImportMode = 'organize' | 'single' | 'remote';
export type ImportSelection = (OrganizeSessionItem | { remoteKey: string }) & {
  taskId?: string;
  newTaskTitle?: string;
  granularity?: ImportGranularity;
};
type Action = OrganizeSessionsPlan['mode'] | 'commit' | 'read' | `import:${string}`;
type Preview = Awaited<ReturnType<typeof organizeNativeSessions>>;
type Commit = (body: Parameters<typeof commitOrganizedGoals>[0], omittedDuplicates: number) => Promise<void>;

interface ImportSessionModalProps {
  mode: ImportMode;
  onModeChange: (mode: ImportMode) => void;
  goal?: Goal;
  harnesses: HarnessStatus[];
  defaultHarness?: HarnessKind;
  tasks: Task[];
  defaultTaskId?: string | null;
  onClose: () => void;
  onImport: (data: ImportSelection) => Promise<NativeImportResult | void>;
  onCommit: Commit;
}

const selectionLimit = 50;

function sessionItem({ harness, sessionId, path, title }: NativeSessionSummary): OrganizeSessionItem {
  return { harness, sessionId, path, title };
}

function importable(session: NativeSessionSummary) {
  return session.importable !== false && !session.path.endsWith('.db');
}

function normalizeCwd(cwd?: string): string {
  const trimmed = cwd?.trim() ?? '';
  if (!trimmed) return '';
  if (/^[A-Za-z]:[\\/]+$/.test(trimmed)) return trimmed.slice(0, 3);
  if (/^[\\/]+$/.test(trimmed)) return trimmed[0];
  return trimmed.replace(/[\\/]+$/, '');
}

function GranularityControl({ value, onChange, disabled }: {
  value: ImportGranularity;
  onChange: (value: ImportGranularity) => void;
  disabled?: boolean;
}) {
  return (
    <div className="tf-import-granularity">
      <span className="tf-import-granularity-label">{tr('导入粒度')}</span>
      <div className="tf-segmented" role="radiogroup" aria-label={tr('导入粒度')}>
        <button
          type="button"
          role="radio"
          aria-checked={value === 'turns'}
          className="tf-segmented-item"
          data-active={value === 'turns'}
          disabled={disabled}
          onClick={() => onChange('turns')}
        >
          {tr('按轮次拆点')}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={value === 'single'}
          className="tf-segmented-item"
          data-active={value === 'single'}
          disabled={disabled}
          onClick={() => onChange('single')}
        >
          {tr('单节点快照')}
        </button>
      </div>
      <span className="tf-import-granularity-hint tf-clamp-1">
        {value === 'turns'
          ? tr('1 Query = 1 探索点，还原完整对话链')
          : tr('整段会话收拢为 1 个探索点，适合超长碎聊')}
      </span>
    </div>
  );
}

function SessionInfo({ session, single }: { session: NativeSessionSummary; single?: boolean }) {
  const { title, lastSummary, sessionId, harness, updatedAt, sizeBytes, turnCount, alreadyImported, importedGoalTitles } = session;
  const snippet = lastSummary && !title.startsWith(lastSummary.slice(0, 40)) ? lastSummary : '';
  return (
    <span className="tf-import-info">
      <span className="tf-import-line">
        <span className="tf-badge tf-mono"><HarnessIcon kind={harness} />{getHarnessShortName(harness)}</span>
        <span className="tf-clamp-1" title={title}>{title || sessionId}</span>
        {turnCount != null && turnCount > 1 && (
          <span
            className="tf-import-pill tf-import-turns tf-tabular"
            title={tr('共 {0} 轮对话，按轮次导入将拆为 {0} 个探索点', turnCount)}
          >
            {tr('{0} 轮', turnCount)}
          </span>
        )}
      </span>
      {snippet && (
        <span className="tf-clamp-1 tf-import-meta" title={lastSummary}>↳ {snippet}</span>
      )}
      <span className="tf-import-line tf-import-meta">
        {single && <span className="tf-mono">{sessionId.slice(0, 14)}</span>}
        <span>{formatRelativeTime(updatedAt)}</span>
        {sizeBytes !== undefined && <span>{formatBytes(sizeBytes)}</span>}
        {!importable(session) && <span className="tf-badge">{tr('仅元数据')}</span>}
        {alreadyImported && (
          <span className="tf-import-pill tf-clamp-1" title={importedGoalTitles?.join(tr('、'))}>
            {importedGoalTitles?.length ? tr('已在「{0}」', importedGoalTitles[0]) : tr('已导入')}
          </span>
        )}
      </span>
    </span>
  );
}

function SessionGroup({ cwd, current, sessions, selected, expanded, onToggleExpand, onChange, children }: {
  cwd: string;
  current?: boolean;
  sessions: NativeSessionSummary[];
  selected?: Map<string, NativeSessionSummary>;
  expanded: boolean;
  onToggleExpand: () => void;
  onChange?: (next: Map<string, NativeSessionSummary>) => void;
  children: ReactNode;
}) {
  const selectable = Boolean(selected && onChange);
  const items = selectable ? sessions.filter(importable) : [];
  const count = selected ? items.filter(s => selected.has(s.path)).length : 0;
  const full = selected ? selected.size >= selectionLimit : false;
  const name = cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd || tr('未识别工作目录');

  function toggle(rows: NativeSessionSummary[], remove: boolean) {
    if (!selected || !onChange) return;
    const next = new Map(selected);
    for (const row of rows) {
      if (remove) next.delete(row.path);
      else if (next.size < selectionLimit) next.set(row.path, row);
    }
    onChange(next);
  }

  return (
    <section className="tf-import-group" data-expanded={expanded} data-current={current || undefined}>
      <div className="tf-import-group-head">
        {selectable && (
          <input type="checkbox" aria-label={tr('全选 {0}', name)}
            ref={el => { if (el) el.indeterminate = count > 0 && count < items.length; }}
            checked={count > 0 && count === items.length}
            disabled={!items.length || (full && !count)}
            onChange={() => toggle(items, count === items.length || full)} />
        )}
        <button type="button" className="tf-import-group-toggle" aria-expanded={expanded} onClick={onToggleExpand}>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <Folder size={14} />
          <strong className="tf-clamp-1 tf-import-group-name" title={name}>{name}</strong>
          {current && <span className="tf-import-pill">{tr('当前目录')}</span>}
          {cwd && <span className="tf-import-meta tf-mono tf-clamp-1 tf-import-group-path" title={cwd}>{shortPath(cwd)}</span>}
          {count > 0 && <span className="tf-import-pill">{tr('已选')} {count}</span>}
          <span className="tf-import-meta">{tr('{0} 条', sessions.length)}</span>
        </button>
      </div>
      {expanded && children}
    </section>
  );
}

export function ImportSessionModal({
  mode, onModeChange, goal, tasks, harnesses, defaultHarness, defaultTaskId, onClose, onImport, onCommit,
}: ImportSessionModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [filter, setFilter] = useState<'all' | HarnessKind>('all');
  const [query, setQuery] = useState('');
  const [hideImported, setHideImported] = useState(true);
  const [sessions, setSessions] = useState<NativeSessionSummary[]>([]);
  const [remoteRows, setRemoteRows] = useState<RemoteSessionSummary[]>([]);
  const [selected, setSelected] = useState(new Map<string, NativeSessionSummary>());
  const [expandAll, setExpandAll] = useState<boolean | null>(null);
  const [expandedGroups, setExpandedGroups] = useState(new Map<string, boolean>());
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [scanError, setScanError] = useState('');
  const [error, setError] = useState('');
  const [granularity, setGranularity] = useState<ImportGranularity>('turns');
  const [lastImport, setLastImport] = useState<{ title: string; count: number } | null>(null);
  const [taskId, setTaskId] = useState(defaultTaskId);
  const [newTaskTitle, setNewTaskTitle] = useState(tr('导入的原生会话'));
  const [planner, setPlanner] = useState<HarnessKind>();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const remote = mode === 'remote' ? goal?.remote : null;
  const remoteGoalId = remote ? goal?.id : undefined;
  const localFilter = remote ? undefined : filter;
  const batch = mode === 'organize';
  const editing = batch && !!preview;
  const writing = busy === 'commit' || busy?.startsWith('import:');
  const available = harnesses.filter(h => h.plannerAvailable ?? h.available);
  const harness = available.find(h => h.kind === (planner ?? defaultHarness))?.kind;
  const target = tasks.find(task => task.id === taskId) ?? tasks[0];

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setScanError('');
    const scan = remoteGoalId
      ? fetchRemoteSessions(remoteGoalId).then(({ sessions }) => { if (active) setRemoteRows(sessions); })
      : fetchNativeSessions({ harness: localFilter, limit: 600 }).then(({ sessions }) => {
          if (!active) return;
          setSessions(sessions);
          // A single import in another tab can change the batch's duplicate badges.
          setSelected(prev => {
            if (!prev.size) return prev;
            const next = new Map(prev);
            for (const s of sessions) if (next.has(s.path)) next.set(s.path, s);
            return next;
          });
        });
    scan.catch(err => { if (active) setScanError(getErrorMessage(err)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [localFilter, remoteGoalId, refresh]);

  const search = query.trim().toLowerCase();
  const currentCwd = normalizeCwd(goal?.cwd);
  const visibleSessions: NativeSessionSummary[] = [];
  const groups = new Map<string, NativeSessionSummary[]>();
  let hiddenCount = selected.size;
  let importedTotal = 0;
  let unimportableCount = 0;
  if (!editing && !remote) {
    for (const session of sessions) {
      if (!importable(session)) {
        unimportableCount++;
        continue;
      }
      if (session.alreadyImported) {
        importedTotal++;
        if (hideImported) continue;
      }
      const cwd = normalizeCwd(session.cwd);
      if (search && ![session.title, session.firstPrompt ?? '', session.lastSummary ?? '', cwd].some(
        value => value.toLowerCase().includes(search),
      )) continue;
      visibleSessions.push(session);
      if (batch && selected.has(session.path)) hiddenCount--;
      const group = groups.get(cwd);
      if (group) group.push(session);
      else groups.set(cwd, [session]);
    }
  }

  const groupEntries: [string, NativeSessionSummary[]][] = [];
  if (currentCwd && groups.has(currentCwd)) groupEntries.push([currentCwd, groups.get(currentCwd)!]);
  for (const entry of groups) {
    if (entry[0] !== currentCwd) groupEntries.push(entry);
  }
  const groupKeys = groupEntries.map(([key]) => key);
  const baseExpanded = (key: string) =>
    expandAll !== null ? expandAll : Boolean(currentCwd && key === currentCwd) || groupKeys.length === 1;
  const isGroupExpanded = (key: string) =>
    Boolean(search) || (expandedGroups.get(key) ?? baseExpanded(key));
  const allExpanded = groupKeys.length > 0 && groupKeys.every(isGroupExpanded);

  function toggleGroup(key: string) {
    if (search) return;
    const nextExpanded = !isGroupExpanded(key);
    setExpandedGroups(prev => {
      const next = new Map(prev);
      next.set(key, nextExpanded);
      return next;
    });
  }

  function toggleAllGroups() {
    setExpandAll(!allExpanded);
    setExpandedGroups(new Map());
  }

  async function run(action: Action, work: () => Promise<void>) {
    if (busy) return;
    setBusy(action);
    setError('');
    try { await work(); }
    catch (err) { setError(diagnostic(getErrorMessage(err))); }
    finally { setBusy(null); }
  }

  function organize(kind: OrganizeSessionsPlan['mode']) {
    return run(kind, async () => {
      const sessions = [...selected.values()].map(sessionItem);
      setPreview(await organizeNativeSessions({ sessions, mode: kind, harness: kind === 'ai' ? harness : undefined }));
    });
  }

  function importOne(session: NativeSessionSummary | RemoteSessionSummary) {
    return run(`import:${'key' in session ? session.key : session.path}`, async () => {
      setLastImport(null);
      const imported = await onImport({
        ...('key' in session ? { remoteKey: session.key } : sessionItem(session)), taskId: target?.id,
        newTaskTitle: target ? undefined : newTaskTitle.trim() || tr('导入的原生会话'),
        granularity,
      });
      if ('key' in session) return onClose();
      setLastImport({
        title: session.title || session.sessionId,
        count: imported?.points?.length ?? 1,
      });
      setLoading(true);
      setRefresh(n => n + 1);
    });
  }

  const canOrganize = !busy && !loading && selected.size > 0;
  const heading = remote ? tr('远端会话') : !batch ? tr('导入本机原生 Session') : editing ? tr('编辑预览') : tr('选择历史会话');
  return (
    <dialog className="tf-modal-backdrop tf-dialog" ref={dialog} aria-label={tr('导入原生 Session')}
      onCancel={e => { e.preventDefault(); if (!writing) onClose(); }}
      onClick={e => { if (e.target === e.currentTarget && !writing) onClose(); }}>
      <div className="tf-modal tf-import" aria-busy={!!busy}>
        <header className="tf-import-header">
          <h2>{batch && <span className="tf-mono tf-import-meta">{editing ? '2' : '1'} / 2</span>}{heading}</h2>
          <div className="tf-segmented" role="tablist" aria-label={tr('导入方式')}>
            {(['organize', 'single', 'remote'] as const).filter(tab => tab !== 'remote' || goal?.remote).map(tab => (
              <button key={tab} type="button" role="tab" className="tf-segmented-item"
                data-active={mode === tab} aria-selected={mode === tab}
                disabled={!!busy || (tab === 'single' && (!goal || goal.archived))}
                onClick={() => { if (tab === 'remote') setFilter('all'); onModeChange(tab); setError(''); }}>
                {tab === 'remote' ? tr('SSH 会话') : tab === 'organize' ? tr('批量导入') : tr('导入到当前目标')}
              </button>
            ))}
          </div>
          <button className="tf-icon-btn" aria-label={tr('关闭窗口')} disabled={writing} onClick={onClose}><X size={16} /></button>
        </header>

        {!editing && (
          <>
            <fieldset className="tf-import-filters" disabled={!!busy}>
              <label className="tf-import-search">
                <Search size={14} />
                <input className="tf-input" type="search" value={query} placeholder={tr('搜索标题、摘要或目录')}
                  aria-label={tr('搜索标题、摘要或目录')} onChange={e => setQuery(e.target.value)} />
              </label>
              <select className="tf-select tf-import-source" aria-label={tr('按执行器筛选')} value={filter}
                onChange={e => { setFilter(e.target.value as HarnessKind | 'all'); setError(''); }}>
                <option value="all">{tr('来源：全部')}</option>
                {HARNESSES.filter(kind => !remote || kind === 'codex' || kind === 'agy').map(kind => (
                  <option key={kind} value={kind}>{getHarnessShortName(kind)}</option>
                ))}
              </select>
              <button className="tf-icon-btn" disabled={loading} aria-label={remote ? tr('刷新远端会话列表') : tr('刷新本地会话列表')} title={tr('刷新')}
                onClick={() => { setRefresh(n => n + 1); setError(''); }}>
                <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              </button>
              {!remote && <label className="tf-import-line">
                <input type="checkbox" checked={hideImported} onChange={e => setHideImported(e.target.checked)} />
                {importedTotal > 0 ? tr('隐藏已导入 ({0})', importedTotal) : tr('隐藏已导入')}
              </label>}
              {!remote && groupKeys.length > 1 && !search && (
                <button type="button" className="tf-btn tf-btn-ghost tf-btn-sm" onClick={toggleAllGroups}>
                  {allExpanded ? tr('全部折叠') : tr('全部展开')}
                </button>
              )}
              {!batch && (
                <label className="tf-import-target">
                  {tr('导入到任务')}
                  {target ? (
                    <select id="import-target-task" className="tf-select" value={target.id} onChange={e => setTaskId(e.target.value)}>
                      {tasks.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
                    </select>
                  ) : (
                    <input id="import-target-task" className="tf-input" value={newTaskTitle}
                      onChange={e => setNewTaskTitle(e.target.value)} placeholder={tr('自动新建任务名称')} />
                  )}
                </label>
              )}
              <GranularityControl value={granularity} onChange={setGranularity} disabled={!!busy} />
            </fieldset>
            {remote && goal ? (
              <RemoteSessions key={JSON.stringify([refresh, filter, search])} goalId={goal.id} source={`${remote.sshTarget}:${remote.remoteCwd}`}
                sessions={loading ? undefined : remoteRows} error={scanError} filter={filter} search={search}
                granularity={granularity} busy={busy} run={run} onImport={goal.archived ? undefined : importOne} />
            ) : <fieldset className="tf-import-scroll" key={mode + filter} disabled={!!busy || (!batch && (!goal || goal.archived))}>
              {loading ? (
                <div className="tf-import-empty" role="status"><Loader2 size={16} className="animate-spin" />{tr('正在扫描本地会话…')}</div>
              ) : scanError ? (
                <div className="tf-import-error" role="alert">{tr('读取本地会话失败：')}{scanError}</div>
              ) : !sessions.length ? (
                <div className="tf-import-empty">{tr('未发现可导入的本地原生会话。')}</div>
              ) : !visibleSessions.length ? (
                <div className="tf-import-empty">
                  {hideImported && importedTotal > 0 && !search
                    ? tr('全部 {0} 条可导入会话均已在 Trifold 中（可取消勾选「隐藏已导入」查看）。', importedTotal)
                    : tr('没有匹配的会话，请调整搜索或筛选条件。')}
                </div>
              ) : (
                <>
                  {groupEntries.map(([cwd, rows]) => {
                    const full = selected.size >= selectionLimit;
                    return (
                      <SessionGroup
                        key={cwd}
                        cwd={cwd}
                        current={Boolean(currentCwd && cwd === currentCwd)}
                        sessions={rows}
                        selected={batch ? selected : undefined}
                        expanded={isGroupExpanded(cwd)}
                        onToggleExpand={() => toggleGroup(cwd)}
                        onChange={batch ? setSelected : undefined}
                      >
                        {batch ? rows.map(s => {
                          const checked = selected.has(s.path);
                          return (
                            <label key={s.path} className="tf-import-row">
                              <input type="checkbox" checked={checked}
                                disabled={!importable(s) || (full && !checked)}
                                onChange={() => {
                                  const next = new Map(selected);
                                  if (checked) next.delete(s.path);
                                  else if (next.size < selectionLimit) next.set(s.path, s);
                                  setSelected(next);
                                }} />
                              <SessionInfo session={s} />
                            </label>
                          );
                        }) : rows.map(s => (
                          <div className="tf-import-row" key={s.path}>
                            <SessionInfo session={s} single />
                            <button className="tf-btn tf-btn-sm" disabled={goal && s.importedGoalIds?.includes(goal.id)} onClick={() => importOne(s)}>
                              {busy === 'import:' + s.path ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                              {tr('导入')}
                            </button>
                          </div>
                        ))}
                      </SessionGroup>
                    );
                  })}
                  {unimportableCount > 0 && (
                    <p className="tf-import-meta" style={{ padding: '10px 8px' }}>
                      {tr('已自动忽略')} {unimportableCount} {tr('条仅含元数据的本地记录（不含对话日志）')}
                    </p>
                  )}
                </>
              )}
            </fieldset>}
          </>
        )}

        {error && <div className="tf-import-error" role="alert">{error}</div>}
        {mode === 'single' && (
          <footer className="tf-import-footer">
            <span className="tf-import-meta tf-clamp-1" role="status">
              {lastImport
                ? (lastImport.count > 1
                  ? tr('已导入「{0}」（共 {1} 个探索点）', lastImport.title, lastImport.count)
                  : tr('已导入原生 Session「{0}」', lastImport.title))
                : goal && goalLabel(goal)}
            </span>
            <button className="tf-btn" disabled={writing} onClick={onClose}>{tr('完成')}</button>
          </footer>
        )}
        {batch && !preview && (
          <footer className="tf-import-footer">
            <div className="tf-import-line">
              <span className="tf-tabular" aria-live="polite">{tr('已选 {0} 条会话', selected.size)}</span>
              {hiddenCount > 0 && <span className="tf-import-meta">{tr('含')} {hiddenCount} {tr('条隐藏')}</span>}
              {selected.size > 0 && <button className="tf-btn tf-btn-sm tf-btn-ghost" disabled={!!busy}
                onClick={() => { setSelected(new Map()); setError(''); }}>{tr('清空')}</button>}
            </div>
            {available.length > 0 && (
              <select className="tf-select" aria-label={tr('AI 执行器')} value={harness ?? ''} disabled={!!busy}
                onChange={e => setPlanner(e.target.value as HarnessKind)}>
                {!harness && <option value="" disabled>{tr('请选择')}</option>}
                {available.map(h => <option key={h.kind} value={h.kind}>{getHarnessShortName(h.kind)}</option>)}
              </select>
            )}
            <div className="tf-import-actions">
              <button className="tf-btn" disabled={!canOrganize} onClick={() => organize('deterministic')}>
                {busy === 'deterministic' && <Loader2 size={14} className="animate-spin" />}{tr('按目录组织（0 Token）')}
              </button>
              <button className="tf-btn tf-btn-primary" disabled={!canOrganize || !harness} onClick={() => organize('ai')}>
                {busy === 'ai' ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                {busy === 'ai' ? tr('整理中…') : tr('AI 智能整理')}
              </button>
            </div>
            <span className="tf-import-hint tf-import-meta">
              {selected.size === selectionLimit ? tr('已达上限') : tr('每批最多 {0} 条', selectionLimit)} · {harness
                ? tr('AI 仅向 {0} 发送会话摘要，可能产生费用', getHarnessShortName(harness))
                : available.length ? tr('执行器不可用，请重新选择') : tr('暂无可用的 AI 执行器')}
            </span>
          </footer>
        )}
        {preview && (
          <PreviewEditor preview={preview} active={editing} saving={busy === 'commit'} currentGoal={goal}
            granularity={granularity} onGranularityChange={setGranularity}
            selected={selected} onRemove={id => {
              setSelected(prev => new Map([...prev].filter(([, s]) => s.sessionId !== id)));
              setError('');
            }}
            onBack={() => { setPreview(null); setError(''); }} onClose={onClose}
            onCommit={(body, omitted) => run('commit', () => onCommit(body, omitted))} />
        )}
      </div>
    </dialog>
  );
}

function RemoteSessions({ goalId, source, sessions, error, filter, search, granularity, busy, run, onImport }: {
  sessions?: RemoteSessionSummary[];
  error: string;
  goalId: string;
  source: string;
  filter: HarnessKind | 'all';
  search: string;
  granularity: ImportGranularity;
  busy: Action | null;
  run: (action: Action, work: () => Promise<void>) => Promise<void>;
  onImport?: (session: RemoteSessionSummary) => void;
}) {
  const [detail, setDetail] = useState<RemoteSessionPage>();

  function read(session: RemoteSessionSummary, before?: number) {
    return run('read', async () => {
      setDetail(await previewRemoteSession(goalId, session.key, before));
    });
  }

  const rows = sessions?.filter(s => (filter === 'all' || filter === s.harness) &&
    [s.title, s.sessionId, source].some(text => text.toLowerCase().includes(search)));
  return (
    <>
      <div className="tf-import-back">
        {detail && <button className="tf-btn tf-btn-sm" disabled={!!busy} onClick={() => setDetail(undefined)}>
          <ArrowLeft size={13} />{tr('列表')}
        </button>}
        <span className="tf-import-meta tf-clamp-1" title={source}>{source}{detail && ` · ${detail.session.title}`}</span>
        {busy === 'read' && <Loader2 size={14} className="animate-spin" />}
      </div>
      <fieldset className="tf-import-scroll" disabled={!!busy} key={detail?.before ?? 'list'}>
        {error ? <div className="tf-import-error" role="alert">{error}</div>
          : !rows ? <div className="tf-import-empty" role="status">{tr('正在读取 SSH 会话列表…')}</div>
          : detail ? (
            <>
              {detail.before > 0 && <button className="tf-btn tf-btn-sm" onClick={() => read(detail.session, detail.before)}>
                {tr('查看更早记录')}
              </button>}
              {detail.skippedLongLine && <p className="tf-import-meta">{tr('本段包含超长记录，预览已跳过。导入可保留完整记录。')}</p>}
              {!detail.events.length && <p className="tf-import-meta">{tr('本段没有可显示的消息。')}</p>}
              {detail.events.map(e => (
                <div className="tf-import-row" key={e.index}>
                  <div className="tf-import-info" style={{ overflowWrap: 'anywhere' }}>
                    <strong className="tf-import-meta">{e.title} · {e.kind}</strong>
                    <div style={{ whiteSpace: 'pre-wrap' }}>{e.text}</div>
                  </div>
                </div>
              ))}
            </>
          ) : !rows.length ? <div className="tf-import-empty">{tr('当前工作目录下未找到匹配的 Codex / AGY JSONL 会话。')}</div>
          : rows.map(s => (
            <div className="tf-import-row" key={s.key}>
              <span className="tf-import-info">
                <span className="tf-clamp-1" title={s.title}>{s.title}</span>
                <span className="tf-import-meta">{getHarnessShortName(s.harness)} · {formatRelativeTime(s.updatedAt)} · {formatBytes(s.sizeBytes)}
                  {!s.importable && tr('· 仅预览')}
                </span>
              </span>
              <button className="tf-btn tf-btn-sm" onClick={() => read(s)}>{tr('预览')}</button>
            </div>
          ))}
      </fieldset>
      <footer className="tf-import-footer">
        {detail && onImport && <button className="tf-btn tf-btn-primary" disabled={!!busy || !detail.session.importable}
          onClick={() => onImport(detail.session)}>
          {busy?.startsWith('import:') ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
          {tr('导入快照 ·')} {formatBytes(detail.session.sizeBytes)}
        </button>}
        <span className="tf-import-hint">{onImport
          ? tr('只读预览 · 导入会在本地保存会话，可能包含敏感信息。超过 {0} MiB 仅可预览，不支持远端续跑。', REMOTE_SESSION_MAX_BYTES / 1024 ** 2)
          : tr('目标已归档，仅可预览。')}</span>
      </footer>
    </>
  );
}

// Initialize editable defaults once. Only the directory organizer (including its
// recovered groups) owns these labels; never translate free-form AI or user text.
function previewDraft({ plan, digests }: Preview) {
  const draft = structuredClone(plan.goals);
  for (const goal of draft) {
    for (const task of goal.tasks) {
      if (plan.mode !== 'deterministic' && !plan.warnings.includes(`已补回遗漏会话：${task.sessionIds.join('、')}`)) continue;
      if (task.title === '历史会话') task.title = tr('历史会话');
      if (goal.description && goal.title === '未分组历史会话' &&
          !digests.some(s => task.sessionIds.includes(s.sessionId) && s.cwd)) {
        goal.title = tr('未分组历史会话');
      }
    }
  }
  return draft;
}

function historyDescription(sessions: NativeSessionSummary[]) {
  const tools = [...new Set(sessions.map(s => getHarnessDisplayName(s.harness)))].join(tr('、'));
  return sessions.length === 1 ? tr('1 个历史会话（{0}）', tools) : tr('{0} 个历史会话（{1}）', sessions.length, tools);
}

function projectPreview(
  { plan, digests }: Preview, draft: OrganizedGoalDraft[], selected: Map<string, NativeSessionSummary>,
  unchecked: Set<string>, granularity: ImportGranularity, target?: Goal,
) {
  const chosen = digests.filter(s => selected.has(s.path));
  const duplicates = new Set(chosen.filter(s => target && selected.get(s.path)?.importedGoalIds?.includes(target.id))
    .map(s => s.sessionId));
  const sessions = new Map(chosen.map(s => [s.sessionId, s]));
  const edges = plan.goals.flatMap(goal => goal.tasks.flatMap(task => task.edges ?? []));
  const cards = draft.map((goal, i) => {
    // The server creates a task before skipping duplicates. Omit duplicate-only
    // groups, but keep existing IDs in mixed tasks available for dependencies.
    // Keep move destinations and original edit indices stable.
    const groups = goal.tasks.map((task, j) => ({
      task, j, sessionIds: task.sessionIds.filter(id => sessions.has(id)),
    })).filter(({ task, sessionIds }) => !task.sessionIds.length || sessionIds.some(id => !duplicates.has(id)));
    const ids = new Set(groups.flatMap(group => group.sessionIds));
    const original = plan.goals[i];
    const originalIds = original.tasks.flatMap(task => task.sessionIds);
    const moved = ids.size !== originalIds.length || originalIds.some(id => !ids.has(id));
    const members = [...ids].map(id => sessions.get(id)!);
    const directories = new Set(members.map(s => s.cwd).filter((cwd): cwd is string => !!cwd));
    // The server normalizes its suggested directory (e.g. a trailing slash in a transcript).
    if (!moved || !directories.size || plan.mode === 'deterministic' && members.every(s => originalIds.includes(s.sessionId))) {
      directories.add(original.cwd);
    }
    const cwd = goal.cwd.trim();
    const rows = groups.map(({ task, j, sessionIds }) => ({
      task, j, sessionIds,
      steps: (task.followUps ?? []).map((step, k) => ({ step, key: `${i}:${j}:${k}` }))
        .filter(({ step }) => sessionIds.length && !step.dependsOn?.some(id => !ids.has(id))),
    }));
    const tasks = rows.filter(row => row.sessionIds.length).map(({ task, sessionIds, steps }) => ({
      title: task.title.trim(), sessionIds,
      edges: edges.filter(edge => ids.has(edge.from) && sessionIds.includes(edge.to) && !duplicates.has(edge.to)),
      followUps: steps.filter(({ key }) => !unchecked.has(key)).map(({ step }) => step),
    }));
    const edgeCount = tasks.reduce((n, task) => n + task.edges.length +
      task.followUps.reduce((sum, step) => sum + (step.dependsOn?.length ?? 0), 0), 0);
    const output = {
      title: goal.title.trim(), cwd, tasks, targetGoalId: target?.id,
      description: !target && original.description && members.length ? historyDescription(members) : undefined,
    };
    return { output, rows, directories: [...directories], validCwd: directories.has(cwd), count: ids.size, edgeCount, moved };
  });
  const goals = cards.filter(card => card.count).map(card => card.output);
  // Validation recovers every selected ID missing from the drafts.
  const tasks = goals.flatMap(goal => goal.tasks);
  const retained = tasks.flatMap(task => task.sessionIds.map(id => sessionItem(sessions.get(id)!)));
  const omitted = chosen.length - retained.length;
  const newSessions = chosen.filter(s => !duplicates.has(s.sessionId));
  const followUpCount = tasks.reduce((n, task) => n + task.followUps.length, 0);
  const allTurnCountsKnown = newSessions.every(s => typeof s.turnCount === 'number' && s.turnCount >= 1);
  const pointCount = granularity === 'single'
    ? newSessions.length + followUpCount
    : allTurnCountsKnown
      ? newSessions.reduce((sum, s) => sum + s.turnCount!, 0) + followUpCount
      : null;
  const invalid = cards.some(({ count, output, validCwd }) => count &&
    ((!target && (!validCwd || !output.title)) || output.tasks.some(task => !task.title)));
  return { cards, sessions, duplicates, goals, retained, omitted, importSessionCount: newSessions.length, followUpCount, pointCount, invalid };
}

function PreviewEditor({ preview, active, saving, currentGoal, granularity, onGranularityChange, selected, onRemove, onBack, onClose, onCommit }: {
  preview: Preview;
  active: boolean;
  saving: boolean;
  currentGoal?: Goal;
  granularity: ImportGranularity;
  onGranularityChange: (value: ImportGranularity) => void;
  selected: Map<string, NativeSessionSummary>;
  onRemove: (id: string) => void;
  onBack: () => void;
  onClose: () => void;
  onCommit: Commit;
}) {
  const { plan } = preview;
  const [draft, setDraft] = useState(() => previewDraft(preview));
  const [unchecked, setUnchecked] = useState(new Set<string>());
  const [append, setAppend] = useState(false);
  if (!active) return null;

  function edit(change: (goals: OrganizedGoalDraft[]) => void) {
    const next = structuredClone(draft);
    change(next);
    setDraft(next);
  }

  function move(id: string, source: number, task: number, destination: string) {
    const [goalIndex, taskIndex] = destination.split(':').map(Number);
    edit(goals => {
      const from = goals[source].tasks[task];
      from.sessionIds = from.sessionIds.filter(item => item !== id);
      goals[goalIndex].tasks[taskIndex].sessionIds.push(id);
    });
  }

  const canAppend = currentGoal && !currentGoal.archived;
  const target = append ? currentGoal : undefined;
  const { cards, sessions, duplicates, goals, retained, omitted, importSessionCount, followUpCount, pointCount, invalid } =
    projectPreview(preview, draft, selected, unchecked, granularity, target);
  const destinations = cards.flatMap(({ rows }, i) => rows.map(({ task, j }) => ({
    value: `${i}:${j}`, label: `${draft[i].title} / ${task.title}`,
  })));
  const commitLabel = pointCount !== null
    ? (append ? tr('确认追加（共 {0} 个新点）', pointCount) : tr('确认创建 {0} 个 Goal（共 {1} 个点）', goals.length, pointCount))
    : followUpCount > 0
      ? (append
        ? tr('确认追加（{0} 条会话 + {1} 个待办）', importSessionCount, followUpCount)
        : tr('确认创建 {0} 个 Goal（{1} 条会话 + {2} 个待办）', goals.length, importSessionCount, followUpCount))
      : (append
        ? tr('确认追加（{0} 条会话）', importSessionCount)
        : tr('确认创建 {0} 个 Goal（{1} 条会话）', goals.length, importSessionCount));

  return (
    <>
      <div className="tf-import-back">
        <button className="tf-btn tf-btn-ghost tf-btn-sm" disabled={saving} onClick={onBack}>
          <ArrowLeft size={14} />{tr('返回重选')}
        </button>
        <span className="tf-import-meta">{plan.mode === 'ai' ? tr('AI 智能整理') : tr('按目录组织')} · {tr('{0} 条会话', retained.length)}</span>
      </div>
      <fieldset className="tf-import-scroll tf-import-preview" disabled={saving}>
        <div className="tf-import-notice">
          <div className="tf-segmented">
            <button className="tf-segmented-item" aria-pressed={!append} data-active={!append}
              onClick={() => setAppend(false)}>{tr('新建目标')}</button>
            <button className="tf-segmented-item" aria-pressed={append} data-active={append} disabled={!canAppend}
              onClick={() => setAppend(true)}>{tr('追加到当前目标')}</button>
          </div>
          {!canAppend ? <p>{tr('请先选择未归档的目标才能追加。')}</p> : target && (
            <>
              <p><strong>{goalLabel(target)}</strong> · {tr('将新建任务，保留目标原有的标题、背景和工作目录。')}</p>
              {duplicates.size > 0 && <p>{tr('跳过重复会话 {0} 条', duplicates.size)} · {tr('不追加仅含重复会话的任务。')}</p>}
              {target.autoAdvance && <p>{tr('已开启自动推进，待办可能自动运行并产生费用。')}</p>}
            </>
          )}
          <GranularityControl value={granularity} onChange={onGranularityChange} disabled={saving} />
        </div>
        {plan.warnings.length > 0 && (
          <div className="tf-import-notice" role="status">
            {plan.warnings.map((warning, i) => <p key={i}>{diagnostic(warning)}</p>)}
          </div>
        )}
        {!retained.length ? <div className="tf-import-empty">{tr('没有可导入的会话，请返回重选。')}</div>
          : cards.some((card, i) => card.moved || card.output.tasks.length !== draft[i].tasks.length) && (
            <div className="tf-import-notice">{tr('空分组不会创建，缺少上游会话的依赖和待办会移除。')}</div>
          )}
        {draft.map((goal, i) => {
          const { count, edgeCount, validCwd, directories, rows, output } = cards[i];
          if (!rows.length || !retained.length) return null;
          return (
            <section className="tf-import-card" key={i}>
              <div className="tf-import-fields">
                <div className="tf-import-line">
                  {target ? <strong className="tf-clamp-1">{goal.title}</strong> :
                    <input className="tf-input" aria-label={tr('目标标题')} placeholder={tr('目标标题')} value={goal.title}
                      onChange={e => edit(goals => { goals[i].title = e.target.value; })} />}
                  <span className="tf-badge">{tr('{0} 条会话 · 依赖边 {1} 条', count, edgeCount)}</span>
                </div>
                {output.description && <span className="tf-import-meta">{output.description}</span>}
                {!target && <label className="tf-import-line tf-import-meta">
                  {tr('工作目录')}
                  <input className="tf-input tf-mono" aria-label={tr('工作目录')} list={`import-dirs-${i}`} value={goal.cwd}
                    aria-invalid={!!count && !validCwd} onChange={e => edit(goals => { goals[i].cwd = e.target.value; })} />
                </label>}
                <datalist id={`import-dirs-${i}`}>
                  {directories.map(path => <option key={path} value={path} />)}
                </datalist>
                {!target && !!count && !validCwd && (
                  <div className="tf-import-line tf-import-meta" role="alert">
                    {tr('请选择本组会话的工作目录')}
                    <button className="tf-btn tf-btn-sm" onClick={() => edit(goals => {
                      goals[i].cwd = directories[0];
                    })}>{tr('恢复目录')}</button>
                  </div>
                )}
              </div>
              {rows.map(({ task, j, sessionIds, steps }) => (
                <div className="tf-import-task" key={j}>
                  <label className="tf-import-line tf-import-meta">
                    {tr('任务')}
                    <input className="tf-input" aria-label={tr('任务标题')} placeholder={tr('任务标题')} value={task.title}
                      onChange={e => edit(goals => { goals[i].tasks[j].title = e.target.value; })} />
                  </label>
                  {sessionIds.map(id => {
                    const session = sessions.get(id)!;
                    return (
                      <div className="tf-import-assignment" key={id}>
                        <span className="tf-badge tf-mono"><HarnessIcon kind={session.harness} />{getHarnessShortName(session.harness)}</span>
                        <span className="tf-import-line">
                          {duplicates.has(id) && <span className="tf-import-pill">{tr('已导入')}</span>}
                          <span className="tf-clamp-1" title={session.title}>{session.title}</span>
                          {session.turnCount != null && session.turnCount > 1 && (
                            <span
                              className="tf-import-pill tf-import-turns tf-tabular"
                              title={tr('共 {0} 轮对话，按轮次导入将拆为 {0} 个探索点', session.turnCount)}
                            >
                              {tr('{0} 轮', session.turnCount)}
                            </span>
                          )}
                        </span>
                        <button className="tf-icon-btn" aria-label={tr('移除会话：{0}', session.title)}
                          title={tr('移除会话：{0}', session.title)} onClick={() => onRemove(id)}><X size={15} /></button>
                        {destinations.length > 1 && (
                          <select className="tf-select" aria-label={tr('调整会话归属：{0}', session.title)}
                            value={`${i}:${j}`} onChange={e => move(id, i, j, e.target.value)}>
                            {destinations.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
                          </select>
                        )}
                      </div>
                    );
                  })}
                  {steps.map(({ step, key }) => (
                    <label className="tf-import-follow" key={key}>
                      <input type="checkbox" checked={!unchecked.has(key)} onChange={e => {
                        const next = new Set(unchecked);
                        if (e.target.checked) next.delete(key);
                        else next.add(key);
                        setUnchecked(next);
                      }} />
                      <span>{tr('待办 ·')} {step.title}<span className="tf-import-meta">{step.prompt}</span></span>
                    </label>
                  ))}
                </div>
              ))}
            </section>
          );
        })}
      </fieldset>
      <footer className="tf-import-footer">
        <button className="tf-btn" disabled={saving} onClick={onClose}>{tr('取消')}</button>
        <button className="tf-btn tf-btn-primary" disabled={invalid || saving || !goals.length || (append && !canAppend)}
          onClick={() => onCommit({ goals, sessions: retained, granularity }, omitted)}>
          {saving && <Loader2 size={14} className="animate-spin" />}
          {commitLabel}
        </button>
      </footer>
    </>
  );
}
