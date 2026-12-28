import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { McpCatalog, McpHarness, McpSelection, McpService } from '../../../shared/types.ts';
import { fetchMcpCatalog, formatRelativeTime } from '../lib/api.ts';
import { tr, type Message } from '../lib/i18n.ts';
import { canSelectMcp, mcpName, mcpServices, mcpSummary } from '../lib/mcp.ts';
import { HarnessIcon } from './HarnessIcon.tsx';

const TYPE_LABEL: Record<McpService['type'], Message> = { connector: '连接器', server: 'MCP 服务器', plugin: '插件' };
const SEARCH_ABOVE = 8;
const REASONS: [RegExp, Message][] = [
  [/: timeout$/, '读取超时'],
  [/: output too large\b.*$/, '清单过大'],
  [/: incomplete app list$/, '清单不完整'],
  [/: invalid (?:app list )?response$/, '无法识别返回的清单'],
];

const same = (a: McpSelection, b: McpSelection) => typeof a === 'string' || typeof b === 'string'
  ? a === b
  : a.length === b.length && a.every(id => b.includes(id));

/** What was changed since the panel opened. Nothing is stored until it closes. */
interface Edit {
  /** The stored choice before the first change. It sets the order, so ticking a box never moves a row. */
  from: McpSelection;
  mode: 'all' | 'custom' | 'none';
  /** Null means every service that can be selected, including ones a refresh adds. */
  picked: string[] | null;
}

const startEdit = (from: McpSelection): Edit => Array.isArray(from)
  ? { from, mode: 'custom', picked: from } : { from, mode: from, picked: null };

const ServiceRow = memo(function ServiceRow({ service, status, checked, disabled, onToggle }: {
  service: McpService; status: string; checked: boolean; disabled: boolean; onToggle: (id: string, checked: boolean) => void;
}) {
  return (
    <label data-off={disabled || undefined}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onToggle(service.id, e.target.checked)} />
      <span title={service.name}>{mcpName(service.name)}</span>
      {status && <em>{status}</em>}
      <small>{tr(TYPE_LABEL[service.type])}</small>
    </label>
  );
});

/** Which MCP servers one harness starts its workers with. Edits are saved together when the panel closes. */
export function McpPicker({ harness, label, saved, disabled, onSave }: {
  harness: McpHarness;
  label: string;
  /** The latest choice, including one still being stored: this component can unmount before that finishes. */
  saved: McpSelection;
  disabled: boolean;
  onSave: (selection: McpSelection) => void;
}) {
  const [catalog, setCatalog] = useState<McpCatalog>({ servers: [], checkedAt: null });
  // Starts with the read of the last inventory: a refresh must not race it.
  const [loading, setLoading] = useState<'read' | 'check' | null>('read');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  // Null until something changes, so an open panel follows the stored choice, also when a save fails.
  const [edit, setEdit] = useState<Edit | null>(null);
  const panelId = 'mcp-panel-' + harness;

  const { from, mode: current, picked: chosen } = edit ?? startEdit(saved);
  const services = useMemo(() => {
    const list = mcpServices(catalog, Array.isArray(from) ? from : []);
    const first = Array.isArray(from) ? new Set(from) : null;
    const rank = (s: McpService) => !canSelectMcp(harness, s) ? 2 : first && !first.has(s.id) ? 1 : 0;
    return list.sort((a, b) => rank(a) - rank(b));
  }, [catalog, from, harness]);
  const available = useMemo(() => services.filter(s => canSelectMcp(harness, s)).map(s => s.id), [services, harness]);
  const picked = useMemo(() => new Set(chosen ?? available), [chosen, available]);
  const count = available.filter(id => picked.has(id)).length;
  const full = count === available.length;

  const commit = () => {
    if (!edit) return;
    setEdit(null);
    let next: McpSelection;
    if (edit.mode !== 'custom') next = edit.mode;
    // Nothing selected, or back to the start: keep the stored choice.
    else if (!count || (edit.picked && same(edit.picked, edit.from))) return;
    else next = full && catalog.checkedAt ? 'all' : edit.picked ?? available;
    if (!same(next, saved)) onSave(next);
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;

  const load = async (refresh: boolean) => {
    setLoading(refresh ? 'check' : 'read');
    try {
      setCatalog(await fetchMcpCatalog(harness, refresh));
    } catch (err) {
      setCatalog(current => ({ ...current, error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setLoading(null);
    }
  };
  useEffect(() => {
    void load(false);
    // Closing the settings removes the panel without a toggle event.
    return () => commitRef.current();
  }, []);

  const change = (part: Partial<Edit>) => setEdit({ ...(edit ?? startEdit(saved)), ...part });
  const latest = useRef({ saved, available });
  latest.current = { saved, available };
  // One function for every render, so a click renders one row and not the whole list.
  const toggle = useCallback((id: string, checked: boolean) => setEdit(before => {
    const base = before ?? startEdit(latest.current.saved);
    const ids = base.picked ?? latest.current.available;
    return { ...base, picked: checked ? [...ids, id] : ids.filter(other => other !== id) };
  }), []);

  const empty = catalog.checkedAt !== null && !services.length;
  const summary = empty ? tr('未配置服务') : mcpSummary(harness, saved, catalog);
  const searchable = services.length > SEARCH_ABOVE;
  const needle = searchable ? query.trim().toLowerCase() : '';
  const shown = needle ? services.filter(s => mcpName(s.name).toLowerCase().includes(needle)) : services;
  const reason = REASONS.find(([pattern]) => pattern.test(catalog.error ?? ''))?.[1];

  const status = <>
    {catalog.error && loading !== 'check' && (
      <p role="alert" className="tf-mcp-error">
        {tr(catalog.servers.length ? '检测失败：{0}。以上是上次的清单。' : '检测失败：{0}', reason ? tr(reason) : catalog.error)}
      </p>
    )}
    <footer>
      <small role="status">
        {loading === 'check' ? tr(harness === 'codex' ? '正在检测，约需 1 分钟' : '正在检测')
          : catalog.checkedAt && tr('上次检测：{0}', formatRelativeTime(catalog.checkedAt))}
      </small>
      <button type="button" className="tf-btn tf-btn-ghost tf-btn-sm" title={tr('重新检测会连接清单中的每个服务。')}
        aria-busy={loading !== null} disabled={loading !== null} onClick={() => void load(true)}>
        <RefreshCw size={13} className={loading === 'check' ? 'animate-spin' : ''} />
        {tr('重新检测')}
      </button>
    </footer>
  </>;

  return (
    <div className="tf-settings-row tf-mcp-row">
      <HarnessIcon kind={harness} />
      <div><strong>{label}</strong></div>
      <button type="button" className="tf-select" popoverTarget={panelId} aria-haspopup="dialog" aria-expanded={open}
        aria-label={`${label} ${tr('MCP 与连接器')}: ${summary}`} title={summary} disabled={disabled}>
        {summary}
      </button>
      <div id={panelId} className="tf-popover tf-mcp-panel" popover="auto" role="dialog"
        aria-label={`${label} ${tr('MCP 与连接器')}`}
        onBeforeToggle={e => {
          // Unlike toggle, this runs before a click outside can also close the settings.
          const opening = e.newState === 'open';
          setOpen(opening);
          if (opening) setQuery('');
          else commit();
        }}>
        {open && (empty ? <>
          <p>{tr('没有找到 MCP 服务器或连接器。')}</p>
          {status}
        </> : <>
          <div className="tf-segmented" role="group" aria-label={tr('MCP 与连接器')}>
            {([['all', '全部启用'], ['custom', '自定义'], ['none', '全部停用']] as const).map(([mode, text]) => (
              <button key={mode} type="button" className="tf-segmented-item" data-active={current === mode} aria-pressed={current === mode}
                onClick={() => change({ mode })}>
                {tr(text)}
              </button>
            ))}
          </div>
          {current === 'custom' && <>
            {searchable && (
              <input className="tf-input" type="search" placeholder={tr('搜索')} aria-label={tr('搜索')}
                value={query} onChange={e => setQuery(e.target.value)} />
            )}
            {available.length > 0 && (
              <div className="tf-mcp-bar">
                <small role="status">
                  {!count ? tr('至少选一项，否则不保存') : catalog.checkedAt && tr('已选 {0}/{1} 项', count, available.length)}
                </small>
                <button type="button" className="tf-btn tf-btn-ghost tf-btn-sm"
                  onClick={() => change({ picked: full ? [] : null })}>
                  {tr(full ? '取消全选' : '全选')}
                </button>
              </div>
            )}
            {shown.length > 0 ? (
              <div className="tf-mcp-list">
                {shown.map(service => {
                  const off = !canSelectMcp(harness, service);
                  return (
                    <ServiceRow key={service.id} service={service} disabled={off} checked={!off && picked.has(service.id)}
                      status={service.connected ? '' : tr(off ? '已停用' : '未连接')} onToggle={toggle} />
                  );
                })}
              </div>
            ) : (
              <p>{needle ? tr('没有匹配的服务。') : tr('点击「重新检测」读取服务清单。')}</p>
            )}
            {status}
          </>}
        </>)}
      </div>
    </div>
  );
}
