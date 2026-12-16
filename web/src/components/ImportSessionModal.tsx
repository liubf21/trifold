import { tr } from '../lib/i18n.ts';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronDown, ChevronRight, Download, Folder, Loader2, RefreshCw, Search, Sparkles, X } from 'lucide-react';
import { HARNESSES, REMOTE_SESSION_MAX_BYTES } from '../../../shared/types.ts';
import type {
  Goal, HarnessKind, HarnessStatus, NativeSessionSummary, OrganizedGoalDraft,
  OrganizeSessionItem, OrganizeSessionsPlan, RemoteSessionPage, RemoteSessionSummary, Task,
} from '../../../shared/types.ts';
import {
  fetchNativeSessions, fetchRemoteSessions, previewRemoteSession, formatBytes, formatRelativeTime, getErrorMessage, organizeNativeSessions,
  type commitOrganizedGoals,
} from '../lib/api.ts';
import { getHarnessShortName } from '../lib/layout.ts';

export type ImportMode = 'organize' | 'single' | 'remote';
export type ImportSelection = (OrganizeSessionItem | { remoteKey: string }) & { taskId?: string; newTaskTitle?: string };
type Action = OrganizeSessionsPlan['mode'] | 'commit' | 'read' | `import:${string}`;
type Preview = Awaited<ReturnType<typeof organizeNativeSessions>>;
type Commit = (body: Parameters<typeof commitOrganizedGoals>[0]) => Promise<void>;

interface ImportSessionModalProps {
  mode: ImportMode;
  onModeChange: (mode: ImportMode) => void;
  goal?: Goal;
  harnesses: HarnessStatus[];
  tasks: Task[];
  defaultTaskId?: string | null;
  onClose: () => void;
  onImport: (data: ImportSelection) => Promise<void>;
  onCommit: Commit;
}

const selectionLimit = 50;

function sessionItem({ harness, sessionId, path, title }: NativeSessionSummary): OrganizeSessionItem {
  return { harness, sessionId, path, title };
}

function importable(session: NativeSessionSummary) {
  return session.importable !== false && !session.path.endsWith('.db');
}

function SessionInfo({ session, single }: { session: NativeSessionSummary; single?: boolean }) {
  const { title, lastSummary, sessionId, harness, updatedAt, sizeBytes, cwd, alreadyImported, importedGoalTitles } = session;
  const snippet = lastSummary && !title.startsWith(lastSummary.slice(0, 40)) ? lastSummary : '';
  return (
    <span className="tf-import-info">
      <span className="tf-import-line">
        <span className="tf-badge tf-mono">{getHarnessShortName(harness)}</span>
        <span className="tf-clamp-1" title={title}>{title || sessionId}</span>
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
          <span className="tf-import-pill tf-clamp-1" title={importedGoalTitles?.join('、')}>
            {importedGoalTitles?.length ? tr('已在「{0}」', importedGoalTitles[0]) : tr('已导入')}
          </span>
        )}
      </span>
      {single && cwd && <span className="tf-clamp-1 tf-import-meta tf-mono" title={cwd}>{cwd}</span>}
    </span>
  );
}

function SessionGroup({ cwd, sessions, selected, expanded, onToggleExpand, onChange }: {
  cwd: string;
  sessions: NativeSessionSummary[];
  selected: Map<string, NativeSessionSummary>;
  expanded: boolean;
  onToggleExpand: () => void;
  onChange: (next: Map<string, NativeSessionSummary>) => void;
}) {
  const items = sessions.filter(importable);
  const count = items.filter(s => selected.has(s.path)).length;
  const full = selected.size >= selectionLimit;
  const name = cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd || tr('未识别工作目录');

  function toggle(rows: NativeSessionSummary[], remove: boolean) {
    const next = new Map(selected);
    for (const row of rows) {
      if (remove) next.delete(row.path);
      else if (next.size < selectionLimit) next.set(row.path, row);
    }
    onChange(next);
  }

  return (
    <section className="tf-import-group" data-expanded={expanded}>
      <div className="tf-import-group-head">
        <input type="checkbox" aria-label={tr('全选 {0}', name)}
          ref={el => { if (el) el.indeterminate = count > 0 && count < items.length; }}
          checked={count > 0 && count === items.length}
          disabled={!items.length || (full && !count)}
          onChange={() => toggle(items, count === items.length || full)} />
        <button type="button" className="tf-import-group-toggle" aria-expanded={expanded} onClick={onToggleExpand}>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <Folder size={14} />
          <strong className="tf-clamp-1 tf-import-group-name" title={name}>{name}</strong>
          {cwd && <span className="tf-import-meta tf-mono tf-clamp-1 tf-import-group-path" title={cwd}>{cwd}</span>}
          {count > 0 && <span className="tf-import-pill">{tr('已选')} {count}</span>}
          <span className="tf-import-meta">{tr('{0} 条', sessions.length)}</span>
        </button>
      </div>
      {expanded && sessions.map(s => (
        <label key={s.path} className="tf-import-row">
          <input type="checkbox" checked={selected.has(s.path)}
            disabled={!importable(s) || (full && !selected.has(s.path))}
            onChange={() => toggle([s], selected.has(s.path))} />
          <SessionInfo session={s} />
        </label>
      ))}
    </section>
  );
}

export function ImportSessionModal({
  mode, onModeChange, goal, tasks, harnesses, defaultTaskId, onClose, onImport, onCommit,
}: ImportSessionModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [filter, setFilter] = useState<'all' | HarnessKind>('all');
  const [query, setQuery] = useState('');
  const [hideImported, setHideImported] = useState(true);
  const [sessions, setSessions] = useState<NativeSessionSummary[]>([]);
  const [remoteRows, setRemoteRows] = useState<RemoteSessionSummary[]>([]);
  const [selected, setSelected] = useState(new Map<string, NativeSessionSummary>());
  const [expandAll, setExpandAll] = useState(false);
  const [toggledGroups, setToggledGroups] = useState(new Set<string>());
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [scanError, setScanError] = useState('');
  const [error, setError] = useState('');
  const [taskId, setTaskId] = useState(defaultTaskId);
  const [newTaskTitle, setNewTaskTitle] = useState(tr('导入的原生会话'));
  const [planner, setPlanner] = useState<HarnessKind>('codex');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const remote = mode === 'remote' ? goal?.remote : null;
  const remoteGoalId = remote ? goal?.id : undefined;
  const localFilter = remote ? undefined : filter;
  const batch = mode === 'organize';
  const editing = batch && !!preview;
  const writing = busy === 'commit' || busy?.startsWith('import:');
  const available = harnesses.filter(h => h.available);
  const harness = available.find(h => h.kind === planner)?.kind ?? available[0]?.kind;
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
      : fetchNativeSessions({ harness: localFilter, limit: 600 }).then(({ sessions }) => { if (active) setSessions(sessions); });
    scan.catch(err => { if (active) setScanError(getErrorMessage(err)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [localFilter, remoteGoalId, refresh]);

  const search = query.trim().toLowerCase();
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
      const cwd = session.cwd ?? '';
      if (search && ![session.title, session.firstPrompt ?? '', session.lastSummary ?? '', cwd].some(
        value => value.toLowerCase().includes(search),
      )) continue;
      visibleSessions.push(session);
      if (batch) {
        if (selected.has(session.path)) hiddenCount--;
        const group = groups.get(cwd);
        if (group) group.push(session);
        else groups.set(cwd, [session]);
      }
    }
  }

  const groupKeys = [...groups.keys()];
  const isGroupExpanded = (key: string) => Boolean(search) || (expandAll ? !toggledGroups.has(key) : toggledGroups.has(key));
  const allExpanded = groupKeys.length > 0 && groupKeys.every(isGroupExpanded);

  function toggleGroup(key: string) {
    setToggledGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggleAllGroups() {
    setExpandAll(!allExpanded);
    setToggledGroups(new Set());
  }

  async function run(action: Action, work: () => Promise<void>) {
    if (busy) return;
    setBusy(action);
    setError('');
    try { await work(); }
    catch (err) { setError(getErrorMessage(err)); }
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
      await onImport({
        ...('key' in session ? { remoteKey: session.key } : sessionItem(session)), taskId: target?.id,
        newTaskTitle: target ? undefined : newTaskTitle.trim() || tr('导入的原生会话'),
      });
      onClose();
    });
  }

  const canOrganize = !busy && !loading && selected.size > 0;
  const heading = remote ? tr('远端会话') : !batch ? tr('导入本机原生 Session') : editing ? tr('编辑预览') : tr('选择历史会话');
  return (
    <dialog className="tf-modal-backdrop tf-import-dialog" ref={dialog} aria-label={tr('导入原生 Session')}
      onCancel={e => { e.preventDefault(); if (!writing) onClose(); }}
      onClick={e => { if (e.target === e.currentTarget && !writing) onClose(); }}>
      <div className="tf-modal tf-import" aria-busy={!!busy}>
        <header className="tf-import-header">
          <h2>{batch && <span className="tf-mono tf-import-meta">{editing ? '2' : '1'} / 2</span>}{heading}</h2>
          <div className="tf-segmented" role="tablist" aria-label={tr('导入方式')}>
            {(['organize', 'single', 'remote'] as const).filter(tab => tab !== 'remote' || goal?.remote).map(tab => (
              <button key={tab} type="button" role="tab" className="tf-segmented-item"
                data-active={mode === tab} aria-selected={mode === tab}
                disabled={!!busy || (tab === 'single' && !goal)}
                onClick={() => { if (tab === 'remote') setFilter('all'); onModeChange(tab); setError(''); }}>
                {tab === 'remote' ? tr('SSH 会话') : tab === 'organize' ? tr('组织成 Goal') : tr('导入到当前目标')}
              </button>
            ))}
          </div>
          <button className="tf-icon-btn" aria-label={tr('关闭窗口')} disabled={writing} onClick={onClose}><X size={16} /></button>
        </header>

        {!editing && (
          <>
            <fieldset className="tf-import-filters" disabled={!!busy}>
              <div className="tf-segmented" role="tablist" aria-label={tr('按执行器筛选')}>
                {(['all', ...HARNESSES] as const).filter(kind => remote ? kind === 'all' || kind === 'codex' || kind === 'agy' : kind !== 'cursor').map(kind => (
                  <button key={kind} type="button" role="tab" className="tf-segmented-item"
                    aria-selected={filter === kind} data-active={filter === kind}
                    onClick={() => { setFilter(kind); setError(''); }}>
                    {kind === 'all' ? tr('全部') : getHarnessShortName(kind)}
                  </button>
                ))}
              </div>
              <label className="tf-import-search">
                <Search size={14} />
                <input className="tf-input" type="search" value={query} placeholder={tr('搜索标题、摘要或目录')}
                  aria-label={tr('搜索标题、摘要或目录')} onChange={e => setQuery(e.target.value)} />
              </label>
              {!remote && <label className="tf-import-line">
                <input type="checkbox" checked={hideImported} onChange={e => setHideImported(e.target.checked)} />
                {importedTotal > 0 ? tr('隐藏已导入 ({0})', importedTotal) : tr('隐藏已导入')}
              </label>}
              {batch && groupKeys.length > 1 && !search && (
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
              <button className="tf-icon-btn" disabled={loading} aria-label={remote ? tr('刷新远端会话列表') : tr('刷新本地会话列表')} title={tr('刷新')}
                onClick={() => { setRefresh(n => n + 1); setError(''); }}>
                <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              </button>
            </fieldset>
            {remote && goal ? (
              <RemoteSessions key={JSON.stringify([refresh, filter, search])} goalId={goal.id} source={`${remote.sshTarget}:${remote.remoteCwd}`}
                sessions={loading ? undefined : remoteRows} error={scanError} filter={filter} search={search}
                busy={busy} run={run} onImport={goal.archived ? undefined : importOne} />
            ) : <fieldset className="tf-import-scroll" key={mode + filter} disabled={!!busy}>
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
              ) : batch ? (
                <>
                  {[...groups].map(([cwd, rows]) => (
                    <SessionGroup
                      key={cwd}
                      cwd={cwd}
                      sessions={rows}
                      selected={selected}
                      expanded={isGroupExpanded(cwd)}
                      onToggleExpand={() => toggleGroup(cwd)}
                      onChange={setSelected}
                    />
                  ))}
                  {unimportableCount > 0 && (
                    <p className="tf-import-meta" style={{ padding: '10px 8px' }}>
                      {tr('已自动忽略')} {unimportableCount} {tr('条仅含元数据的本地记录（不含对话日志）')}
                    </p>
                  )}
                </>
              ) : (
                <>
                  {visibleSessions.map(s => (
                    <div className="tf-import-row" key={s.path}>
                      <SessionInfo session={s} single />
                      <button className="tf-btn tf-btn-sm" disabled={!importable(s)} onClick={() => importOne(s)}>
                        {busy === 'import:' + s.path ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                        {tr('导入')}
                      </button>
                    </div>
                  ))}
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
        {batch && !preview && (
          <footer className="tf-import-footer">
            <div className="tf-import-line">
              <span className="tf-tabular" aria-live="polite">{tr('已选 {0} 条会话', selected.size)}</span>
              {hiddenCount > 0 && <span className="tf-import-meta">{tr('含')} {hiddenCount} {tr('条隐藏')}</span>}
              {selected.size > 0 && <button className="tf-btn tf-btn-sm tf-btn-ghost" disabled={!!busy}
                onClick={() => { setSelected(new Map()); setError(''); }}>{tr('清空')}</button>}
            </div>
            {available.length > 1 && (
              <select className="tf-select" aria-label={tr('AI 执行器')} value={harness} disabled={!!busy}
                onChange={e => setPlanner(e.target.value as HarnessKind)}>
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
              {selected.size === selectionLimit ? tr('已达上限') : tr('每批最多 {0} 条', selectionLimit)} · {harness ? tr('AI 仅向 {0} 发送会话摘要，可能产生费用', getHarnessShortName(harness)) : tr('暂无可用的 AI 执行器')}
            </span>
          </footer>
        )}
        {preview && (
          <PreviewEditor preview={preview} active={editing} saving={busy === 'commit'}
            onBack={() => { setPreview(null); setError(''); }} onClose={onClose}
            onCommit={body => run('commit', () => onCommit(body))} />
        )}
      </div>
    </dialog>
  );
}

function RemoteSessions({ goalId, source, sessions, error, filter, search, busy, run, onImport }: {
  sessions?: RemoteSessionSummary[];
  error: string;
  goalId: string;
  source: string;
  filter: HarnessKind | 'all';
  search: string;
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

function PreviewEditor({ preview, active, saving, onBack, onClose, onCommit }: {
  preview: Preview;
  active: boolean;
  saving: boolean;
  onBack: () => void;
  onClose: () => void;
  onCommit: Commit;
}) {
  const { plan, digests } = preview;
  const [draft, setDraft] = useState(plan.goals);
  const [unchecked, setUnchecked] = useState(new Set<string>());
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

  const sessions = new Map(digests.map(s => [s.sessionId, s]));
  const destinations = draft.flatMap((goal, i) => goal.tasks.map((task, j) => ({
    value: `${i}:${j}`, label: `${goal.title} / ${task.title}`,
  })));
  // Keep empty destinations available for moving back. Only count and submit non-empty tasks.
  const edges = plan.goals.flatMap(goal => goal.tasks.flatMap(task => task.edges ?? []));
  const cards = draft.map((goal, i) => {
    const ids = new Set(goal.tasks.flatMap(task => task.sessionIds));
    const original = plan.goals[i];
    const originalIds = original.tasks.flatMap(task => task.sessionIds);
    const moved = ids.size !== originalIds.length || originalIds.some(id => !ids.has(id));
    const directories = new Set([...ids].map(id => sessions.get(id)?.cwd).filter((cwd): cwd is string => !!cwd));
    // The server normalizes its suggested directory (e.g. a trailing slash in a transcript).
    if (!moved || !directories.size) directories.add(original.cwd);
    const cwd = goal.cwd.trim();
    const tasks = goal.tasks.map((task, j) => ({
      ...task,
      title: task.title.trim(),
      description: undefined,
      edges: edges.filter(edge => ids.has(edge.from) && task.sessionIds.includes(edge.to)),
      followUps: (task.followUps ?? []).flatMap((step, k) => {
        if (unchecked.has(`${i}:${j}:${k}`) || !task.sessionIds.length) return [];
        return [{ ...step, dependsOn: step.dependsOn?.filter(id => ids.has(id)) }];
      }),
    }));
    const edgeCount = tasks.reduce((n, task) => n + task.edges.length +
      task.followUps.reduce((sum, step) => sum + (step.dependsOn?.length ?? 0), 0), 0);
    const output = {
      ...goal, title: goal.title.trim(), cwd, tasks: tasks.filter(task => task.sessionIds.length),
      description: plan.mode === 'deterministic' && !moved ? goal.description : undefined,
    };
    return { output, directories: [...directories], validCwd: directories.has(cwd), count: ids.size, edgeCount, moved };
  });
  const goals = cards.filter(card => card.count).map(card => card.output);
  const pointCount = goals.reduce((n, goal) =>
    n + goal.tasks.reduce((sum, task) => sum + task.sessionIds.length + task.followUps.length, 0), 0);
  const invalid = cards.some(({ count, output, validCwd }) => count &&
    (!validCwd || !output.title || output.tasks.some(task => !task.title)));

  return (
    <>
      <div className="tf-import-back">
        <button className="tf-btn tf-btn-ghost tf-btn-sm" disabled={saving} onClick={onBack}>
          <ArrowLeft size={14} />{tr('返回重选')}
        </button>
        <span className="tf-import-meta">{plan.mode === 'ai' ? tr('AI 智能整理') : tr('按目录组织')} · {tr('{0} 条会话', digests.length)}</span>
      </div>
      <fieldset className="tf-import-scroll tf-import-preview" disabled={saving}>
        {plan.warnings.length > 0 && (
          <div className="tf-import-notice" role="status">
            {plan.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
          </div>
        )}
        {cards.some((card, i) => card.moved || card.output.tasks.length !== draft[i].tasks.length) && (
          <div className="tf-import-notice">{tr('空任务和空目标不会创建，跨目标的依赖会自动移除。')}</div>
        )}
        {draft.map((goal, i) => {
          const { count, edgeCount, validCwd, directories } = cards[i];
          return (
            <section className="tf-import-card" key={i}>
              <div className="tf-import-fields">
                <div className="tf-import-line">
                  <input className="tf-input" aria-label={tr('目标标题')} placeholder={tr('目标标题')} value={goal.title}
                    onChange={e => edit(goals => { goals[i].title = e.target.value; })} />
                  <span className="tf-badge">{tr('{0} 条会话 · 依赖边 {1} 条', count, edgeCount)}</span>
                </div>
                <label className="tf-import-line tf-import-meta">
                  {tr('工作目录')}
                  <input className="tf-input tf-mono" aria-label={tr('工作目录')} list={`import-dirs-${i}`} value={goal.cwd}
                    aria-invalid={!!count && !validCwd} onChange={e => edit(goals => { goals[i].cwd = e.target.value; })} />
                </label>
                <datalist id={`import-dirs-${i}`}>
                  {directories.map(path => <option key={path} value={path} />)}
                </datalist>
                {!!count && !validCwd && (
                  <div className="tf-import-line tf-import-meta" role="alert">
                    {tr('请选择本组会话的工作目录')}
                    <button className="tf-btn tf-btn-sm" onClick={() => edit(goals => {
                      goals[i].cwd = directories[0];
                    })}>{tr('恢复目录')}</button>
                  </div>
                )}
              </div>
              {goal.tasks.map((task, j) => (
                <div className="tf-import-task" key={j}>
                  <label className="tf-import-line tf-import-meta">
                    {tr('任务')}
                    <input className="tf-input" aria-label={tr('任务标题')} placeholder={tr('任务标题')} value={task.title}
                      onChange={e => edit(goals => { goals[i].tasks[j].title = e.target.value; })} />
                  </label>
                  {task.sessionIds.map(id => {
                    const session = sessions.get(id)!;
                    return (
                      <div className="tf-import-assignment" key={id}>
                        <span className="tf-badge tf-mono">{getHarnessShortName(session.harness)}</span>
                        <span className="tf-clamp-1" title={session.title}>{session.title}</span>
                        {destinations.length > 1 && (
                          <select className="tf-select" aria-label={tr('调整会话归属：{0}', session.title)}
                            value={`${i}:${j}`} onChange={e => move(id, i, j, e.target.value)}>
                            {destinations.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
                          </select>
                        )}
                      </div>
                    );
                  })}
                  {!!task.sessionIds.length && task.followUps?.map((step, k) => {
                    const key = `${i}:${j}:${k}`;
                    return (
                      <label className="tf-import-follow" key={key}>
                        <input type="checkbox" checked={!unchecked.has(key)} onChange={e => {
                          const next = new Set(unchecked);
                          if (e.target.checked) next.delete(key);
                          else next.add(key);
                          setUnchecked(next);
                        }} />
                        <span>{tr('待办 ·')} {step.title}<span className="tf-import-meta">{step.prompt}</span></span>
                      </label>
                    );
                  })}
                </div>
              ))}
            </section>
          );
        })}
      </fieldset>
      <footer className="tf-import-footer">
        <button className="tf-btn" disabled={saving} onClick={onClose}>{tr('取消')}</button>
        <button className="tf-btn tf-btn-primary" disabled={invalid || saving || !goals.length}
          onClick={() => onCommit({ goals, sessions: digests.map(sessionItem) })}>
          {saving && <Loader2 size={14} className="animate-spin" />}
          {tr('确认创建 {0} 个 Goal（共 {1} 个点）', goals.length, pointCount)}
        </button>
      </footer>
    </>
  );
}
