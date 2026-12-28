import {
  REMOTE_SESSION_MAX_BYTES, type GoalRemoteConfig, type HarnessKind, type RemoteSessionPage, type RemoteSessionSummary,
} from '../../../shared/types.ts';
import { parseNativeTranscript } from './parsers.ts';
import { readSshWorkspace, SshReadError } from './ssh.ts';

const PAGE_BYTES = 128 * 1024;
type Selection = { key: string } & ({ before?: number; snapshot?: false } | { snapshot: true; before?: never });

export class RemoteSessionChangedError extends Error {}
export class RemoteSessionTooLargeError extends Error {}

// Sent as plain JS after Node strips types. Keep this function self-contained: no remote install or temp files.
function remoteReader(target: string, limit: number, pageSize: number, selection?: Selection) {
  const fs: typeof import('node:fs') = require('node:fs');
  const { join, isAbsolute }: typeof import('node:path') = require('node:path');
  const { createHash }: typeof import('node:crypto') = require('node:crypto');
  const home: string = require('node:os').homedir();
  const cwd = process.cwd();
  const sessions: RemoteSessionSummary[] = [];
  const candidates: { path: string; harness: HarnessKind; sessionId: string; mtime: number }[] = [];

  function names(dir: string) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
    return fs.readdirSync(dir).sort().reverse();
  }

  function add(root: string, path: string, harness: HarnessKind, sessionId: string) {
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) return;
    if (fs.realpathSync(path) !== join(fs.realpathSync(root), path.slice(root.length))) return;
    candidates.push({ path, harness, sessionId, mtime: stat.mtimeMs });
  }

  const codex = join(process.env.CODEX_HOME || join(home, '.codex'), 'sessions');
  function rollouts(dir: string, depth: number) {
    for (const name of names(dir)) {
      if (candidates.length >= 4000) return;
      if (depth < 3) {
        if (/^\d+$/.test(name)) rollouts(join(dir, name), depth + 1);
      } else {
        const match = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([\w-]+)\.jsonl$/.exec(name);
        if (match) add(codex, join(dir, name), 'codex', match[1]);
      }
    }
  }
  rollouts(codex, 0);
  const seenAgy = new Set<string>();
  for (const brain of [join(home, '.gemini/antigravity/brain'), join(home, '.gemini/antigravity-cli/brain')]) {
    for (const id of names(brain).slice(0, 4000)) {
      if (!/^[\w-]+$/.test(id) || seenAgy.has(id)) continue;
      const logs = join(brain, id, '.system_generated/logs/transcript.jsonl');
      const path = fs.existsSync(logs) ? logs : join(brain, id, 'transcript.jsonl');
      const beforeCount = candidates.length;
      add(brain, path, 'agy', id);
      if (candidates.length > beforeCount) seenAgy.add(id);
    }
  }

  function titleFor(header: string, harness: HarnessKind, id: string) {
    let workspace: unknown;
    let prompt = '';
    for (const line of header.split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const p = row?.payload;
      if (harness === 'codex') {
        if (row?.type === 'session_meta') {
          if ((p?.id ?? p?.session_id) !== id || p?.source?.subagent) return;
          workspace = p.cwd;
        }
        const text = p?.type === 'user_message' ? p.message : p?.role === 'user' ? p.content?.[0]?.text : null;
        if (typeof text === 'string' && !/^(# AGENTS\.md instructions|<environment_context>)/.test(text)) prompt = text;
      } else if (['USER_INPUT', 'SYSTEM_MESSAGE', 'INIT', 'METADATA', 'SESSION_META'].includes(row?.type)) {
        const content = typeof row.content === 'string' ? row.content : '';
        const metadata = content.replace(/<USER_REQUEST>[\s\S]*?(?:<\/USER_REQUEST>|$)/gi, '');
        const meta = /<(ADDITIONAL_METADATA|user_information)>([\s\S]*?)<\/\1>/i.exec(metadata)?.[2];
        for (const fields of [row, row.metadata, p]) {
          workspace ??= fields?.cwd ?? fields?.workspace_path ?? fields?.workspacePath ?? fields?.workspace?.path ?? fields?.workspace;
        }
        const label = /^[ \t]*(?:Active Workspaces|Command Working Directory|Workspace Path|cwd)\s*[:=]\s*(?:[-*]\s+)?(.+)$/im;
        workspace ??= meta?.match(label)?.[1].split(/\s+(?:->|→|\()/)[0].trim();
        if (row.type === 'USER_INPUT') prompt = content.split('<ADDITIONAL_METADATA>')[0];
      }
      if (workspace && prompt) break;
    }
    if (typeof workspace !== 'string' || !isAbsolute(workspace) || /[\0\r\n]/.test(workspace)) return;
    if (fs.realpathSync(workspace) !== cwd) return;
    if (/^(Propose a minimal graph patch only\.|Organize related sessions by project and topic)/.test(prompt)) return;
    return prompt.replace(/<\/?USER_REQUEST>/gi, '').trim().replace(/\s+/g, ' ').slice(0, 120) || id;
  }

  for (const { path, harness, sessionId } of candidates.sort((a, b) => b.mtime - a.mtime).slice(0, 1000)) {
    if (sessions.length >= 200) break;
    let fd;
    try {
      fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) continue;
      const key = createHash('sha256').update(JSON.stringify([target, cwd, path, stat.ino, stat.size, stat.mtimeMs])).digest('hex');
      if (selection && selection.key !== key) continue;
      const header = Buffer.alloc(Math.min(256 * 1024, stat.size));
      const n = fs.readSync(fd, header, 0, header.length, 0);
      const title = titleFor(header.toString('utf8', 0, n), harness, sessionId);
      if (!title) continue;
      const session = { key, sessionId, harness, title, updatedAt: stat.mtime.toISOString(),
        sizeBytes: stat.size, importable: stat.size <= limit };
      if (!selection) {
        sessions.push(session);
        continue;
      }
      if (selection.snapshot && !session.importable) return console.log('too-large');
      const end = selection.before ?? stat.size;
      if (end > stat.size) break;
      let start = selection.snapshot ? 0 : Math.max(0, end - pageSize);
      let data = Buffer.alloc(end - start);
      if (fs.readSync(fd, data, 0, data.length, start) !== data.length) break;
      const after = fs.fstatSync(fd);
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) break;
      // A preview starts on a JSONL boundary. Always make progress past a single oversized record.
      let skippedLongLine = false;
      if (start) {
        const offset = data.indexOf(10) + 1;
        skippedLongLine = !offset || offset === data.length;
        if (!skippedLongLine) start += offset;
        data = skippedLongLine ? Buffer.alloc(0) : data.subarray(offset);
      }
      console.log(JSON.stringify({ session, before: start, skippedLongLine }));
      process.stdout.write(data);
      return;
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  console.log(selection ? 'changed' : JSON.stringify(sessions));
}

function query(remote: GoalRemoteConfig, selection?: Selection) {
  const args = [remote.sshTarget, REMOTE_SESSION_MAX_BYTES, PAGE_BYTES, selection];
  const script = `(${remoteReader.toString()})(...${JSON.stringify(args)})`;
  return readSshWorkspace(remote, script, selection?.snapshot ? REMOTE_SESSION_MAX_BYTES + 4096 : 512 * 1024);
}

function decode(line: string) {
  try { return JSON.parse(line); }
  catch { throw new SshReadError('远端会话响应无效，请检查 SSH 登录脚本是否输出了额外内容。'); }
}

function validSummary(s: RemoteSessionSummary) {
  return /^[a-f0-9]{64}$/.test(s?.key) && (s.harness === 'codex' || s.harness === 'agy') &&
    typeof s.title === 'string' && typeof s.sessionId === 'string' && typeof s.updatedAt === 'string' &&
    Number.isSafeInteger(s.sizeBytes) && s.sizeBytes > 0 && s.importable === (s.sizeBytes <= REMOTE_SESSION_MAX_BYTES);
}

export async function listRemoteSessions(remote: GoalRemoteConfig): Promise<RemoteSessionSummary[]> {
  const sessions = decode((await query(remote)).toString('utf8'));
  if (!Array.isArray(sessions) || !sessions.every(validSummary)) throw new SshReadError('远端会话列表无效。');
  return sessions;
}

export async function readRemoteSession(remote: GoalRemoteConfig, selection: Selection): Promise<RemoteSessionPage> {
  const output = await query(remote, selection);
  const newline = output.indexOf('\n');
  if (newline < 0) throw new SshReadError('远端会话响应不完整，请刷新重试。');
  const line = output.toString('utf8', 0, newline);
  if (line === 'changed') throw new RemoteSessionChangedError('会话已更新或不可用，请刷新列表。');
  if (line === 'too-large') throw new RemoteSessionTooLargeError(`快照超过 ${REMOTE_SESSION_MAX_BYTES / 1024 ** 2} MiB 限制。`);
  const header = decode(line);
  const session: RemoteSessionSummary = header?.session;
  // A cursor after an oversized line can split UTF-8. Check byte counts before decoding.
  const body = output.subarray(newline + 1);
  const end = selection.before ?? session?.sizeBytes;
  const received = body.length;
  if (!validSummary(session) || session.key !== selection.key || !Number.isSafeInteger(header.before) ||
      header.before < 0 || header.before >= end || end > session.sizeBytes ||
      (selection.snapshot && (!session.importable || received !== session.sizeBytes)) ||
      (!selection.snapshot && (end - header.before > PAGE_BYTES || received !== (header.skippedLongLine ? 0 : end - header.before)))) {
    throw new SshReadError('远端会话响应不完整，请刷新重试。');
  }
  const events = parseNativeTranscript(session.harness, body.toString('utf8'));
  return { session, events, before: header.before as number, skippedLongLine: Boolean(header.skippedLongLine) };
}
