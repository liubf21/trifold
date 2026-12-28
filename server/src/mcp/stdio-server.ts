import pkg from '../../../package.json' with { type: 'json' };
import { readLines } from '../core/lines.ts';

type Request = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { protocolVersion?: string; name?: string; arguments?: unknown };
};

function reply(id: Request['id'], result: unknown, error?: { code: number; message: string }) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result, error }) + '\n');
}

export async function serveMcp({ tools, callTool }: {
  tools: { name: string }[];
  callTool: (name: string, args?: unknown) => Promise<unknown>;
}) {
  for await (const line of readLines(process.stdin)) {
    let request: Request;
    try { request = JSON.parse(line); }
    catch {
      reply(null, undefined, { code: -32700, message: 'Parse error' });
      continue;
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        (request.id != null && !['number', 'string'].includes(typeof request.id))) {
      reply(null, undefined, { code: -32600, message: 'Invalid request' });
      continue;
    }
    const { id, method, params } = request;
    if (id === undefined) continue;
    switch (method) {
      case 'initialize': {
        const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
        reply(id, {
          protocolVersion: versions.find(v => v === params?.protocolVersion) ?? versions[0],
          capabilities: { tools: {} }, serverInfo: { name: 'trifold', version: pkg.version },
        });
        break;
      }
      case 'ping':
        reply(id, {});
        break;
      case 'tools/list':
        reply(id, { tools });
        break;
      case 'tools/call':
        if (!params?.name || !tools.some(tool => tool.name === params?.name)) {
          reply(id, undefined, { code: -32602, message: 'Unknown tool' });
          break;
        }
        try {
          const value = await callTool(params?.name, params?.arguments);
          reply(id, { content: [{ type: 'text', text: JSON.stringify(value) }] });
        } catch (error) {
          reply(id, { isError: true, content: [{ type: 'text', text: String(error) }] });
        }
        break;
      default:
        reply(id, undefined, { code: -32601, message: 'Method not found' });
    }
  }
}

if (import.meta.main) await serveMcp(await import(new URL('../../../bin/trifold.mjs', import.meta.url).href));
