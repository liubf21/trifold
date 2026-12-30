import type { McpCatalog, McpHarness, McpSelection, McpService } from '../../../shared/types.ts';
import { tr } from './i18n.ts';

const TYPES: readonly string[] = ['connector', 'server', 'plugin'] satisfies McpService['type'][];

export const mcpName = (name: string) => name.replace(/^(?:claude\.ai |plugin:[^:]+:)(?=.)/, '');

/** Claude reconnects on its own. Elsewhere "not connected" means the user turned the service off in the CLI. */
export const canSelectMcp = (harness: McpHarness, service: McpService) => harness === 'claude' || service.connected;

/** The inventory, plus the chosen services it does not list. */
export function mcpServices(catalog: McpCatalog, chosen: readonly string[]): McpService[] {
  const listed = new Set(catalog.servers.map(s => s.id));
  return [...catalog.servers, ...chosen.filter(id => !listed.has(id)).map(id => {
    const [type, key] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
    let name = key;
    try { name = decodeURIComponent(key); } catch { /* Show it as stored. */ }
    return { id, name, type: TYPES.includes(type) ? type as McpService['type'] : 'server', connected: catalog.checkedAt === null };
  })];
}

export function mcpSummary(harness: McpHarness, selection: McpSelection, catalog: McpCatalog): string {
  if (selection === 'all') return tr('全部启用');
  if (selection === 'none') return tr('全部停用');
  // Without an inventory the total is unknown.
  if (!catalog.checkedAt) return tr('自定义');
  const available = mcpServices(catalog, selection).filter(s => canSelectMcp(harness, s));
  const ids = new Set(selection);
  const picked = available.filter(s => ids.has(s.id));
  return picked.length === 1 ? mcpName(picked[0].name) : tr('已选 {0}/{1} 项', picked.length, available.length);
}
