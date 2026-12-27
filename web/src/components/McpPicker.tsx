import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { McpCatalog, McpHarness, McpSelection, McpService } from '../../../shared/types.ts';
import { fetchMcpCatalog, formatRelativeTime } from '../lib/api.ts';
import { tr, type Message } from '../lib/i18n.ts';
import { HarnessIcon } from './HarnessIcon.tsx';

const TYPE_LABEL: Record<McpService['type'], Message> = { connector: '连接器', server: 'MCP 服务器', plugin: '插件' };
const SEARCH_ABOVE = 8;

const same = (a: McpSelection, b: McpSelection) => typeof a === 'string' || typeof b === 'string'
  ? a === b
  : a.length === b.length && a.every(id => b.includes(id));

/** Which MCP servers one harness starts its workers with. Edits are saved together when the panel closes. */
export function McpPicker({ harness, label, saved, disabled, onSave }: {
  harness: McpHarness;
  label: string;
  saved: McpSelection;
  disabled: boolean;
  onSave: (selection: McpSelection) => Promise<boolean>;
}) {
  const [catalog, setCatalog] = useState<McpCatalog>({ servers: [], checkedAt: null });
  // Starts true: a refresh must not race the first read.
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // What was picked but not stored yet. The ref also serves the close handler and unmount.
  const [draft, setDraftState] = useState<McpSelection | null>(null);
  const draftRef = useRef<McpSelection | null>(null);
  const sendingRef = useRef<McpSelection | null>(null);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const customRef = useRef<string[]>([]);
  const panelId = 'mcp-panel-' + harness;

  const setDraft = (value: McpSelection | null) => {
    draftRef.current = value;
    setDraftState(value);
  };
  const commit = () => {
    if (draftRef.current === null) return;
    const next = draftRef.current.length ? draftRef.current : 'none';
    if (same(next, sendingRef.current ?? savedRef.current)) {
      setDraft(sendingRef.current);
      return;
    }
    setDraft(next);
    sendingRef.current = next;
    void onSave(next).then(() => {
      if (sendingRef.current === next) sendingRef.current = null;
      // Keep anything picked while this was saving.
      if (draftRef.current === next) setDraft(null);
    });
  };
  const load = async (refresh: boolean) => {
    setLoading(true);
    try {
      setCatalog(await fetchMcpCatalog(harness, refresh));
    } catch (err) {
      setCatalog(current => ({ ...current, error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load(false);
    // Closing the settings removes the panel without a toggle event.
    return () => commit();
  }, []);

  const selection = draft ?? saved;
  const chosen = Array.isArray(selection) ? selection : [];
  const services: McpService[] = [
    ...catalog.servers,
    // Keep a choice visible when the inventory does not list it.
    ...chosen.filter(id => !catalog.servers.some(s => s.id === id)).map(id => {
      const [type, key] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
      let name = key;
      try { name = decodeURIComponent(key); } catch { /* Show it as stored. */ }
      return { id, name, type: type in TYPE_LABEL ? type as McpService['type'] : 'server', connected: catalog.checkedAt === null };
    }),
  ];
  const names = services.filter(s => chosen.includes(s.id)).map(s => s.name);
  const summary = selection === 'all' ? tr('全部启用') : selection === 'none' ? tr('全部停用')
    : !names.length ? tr('未选择') : names.length === 1 ? names[0] : tr('{0} 等 {1} 项', names[0], names.length, names.length - 1);
  const mode = Array.isArray(selection) ? 'custom' : selection;
  const searchable = services.length > SEARCH_ABOVE;
  const needle = searchable ? query.trim().toLowerCase() : '';
  const shown = services.filter(s => s.name.toLowerCase().includes(needle));

  const pick = (next: McpSelection) => {
    if (Array.isArray(selection)) customRef.current = selection;
    setDraft(next);
  };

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
        <div className="tf-segmented" role="group" aria-label={tr('MCP 与连接器')}>
          {([['all', '全部启用'], ['custom', '自定义'], ['none', '全部停用']] as const).map(([value, text]) => (
            <button key={value} type="button" className="tf-segmented-item" data-active={mode === value} aria-pressed={mode === value}
              onClick={() => { if (mode !== value) pick(value === 'custom' ? customRef.current : value); }}>
              {tr(text)}
            </button>
          ))}
        </div>
        {mode === 'custom' && <>
          {searchable && (
            <input className="tf-input" type="search" placeholder={tr('搜索')} aria-label={tr('搜索')}
              value={query} onChange={e => setQuery(e.target.value)} />
          )}
          {shown.length > 0 ? (
            <div className="tf-mcp-list">
              {shown.map(({ id, name, type, connected }) => (
                <label key={id}>
                  <input type="checkbox" checked={chosen.includes(id)}
                    onChange={e => pick(e.target.checked ? [...chosen, id] : chosen.filter(other => other !== id))} />
                  <span title={name}>{name}</span>
                  {!connected && <em>{tr('未连接')}</em>}
                  <small>{tr(TYPE_LABEL[type])}</small>
                </label>
              ))}
            </div>
          ) : (
            <p>{needle ? tr('没有匹配的服务。') : catalog.checkedAt ? tr('没有找到 MCP 服务器或连接器。') : tr('点击「重新检测」读取服务清单。')}</p>
          )}
          {catalog.error && <p role="alert" className="tf-mcp-error">{tr('检测失败：{0}', catalog.error)}</p>}
          <footer>
            <small>{catalog.checkedAt && tr('上次检测：{0}', formatRelativeTime(catalog.checkedAt))}</small>
            <button type="button" className="tf-btn tf-btn-ghost tf-btn-sm" title={tr('重新检测会连接清单中的每个服务。')}
              aria-busy={loading} disabled={loading} onClick={() => void load(true)}>
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              {tr('重新检测')}
            </button>
          </footer>
        </>}
      </div>
    </div>
  );
}
