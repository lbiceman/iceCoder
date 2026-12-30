import { createHash } from 'node:crypto';
import type { UnifiedMessage } from '../llm/types.js';
import { workspaceMemoryPrefix } from '../memory/file-memory/memory-workspace-filter.js';

const META = /^<!-- ice-notes-v1 (ws-[a-f0-9]{20}--) (\d+) ([a-f0-9]{64}) -->\r?\n/;

function digest(messages: UnifiedMessage[], count: number) {
  const hash = createHash('sha256');
  for (const m of messages.slice(0, count)) {
    hash.update(JSON.stringify([m.role, m.content, m.toolCalls, m.toolCallId]));
  }
  return hash.digest('hex');
}

export function stampNotes(body: string, root: string, history: UnifiedMessage[]): string {
  return '<!-- ice-notes-v1 ' + workspaceMemoryPrefix(root) + ' ' + history.length + ' '
    + digest(history, history.length) + ' -->\n' + body.replace(META, '');
}

export function readNotesVersion(raw: string, root?: string, history?: UnifiedMessage[]) {
  const meta = raw.match(META);
  if (meta && root && meta[1] !== workspaceMemoryPrefix(root)) return null;
  const count = Number(meta?.[2] ?? 0);
  const covered = meta && history && count <= history.length && digest(history, count) === meta[3] ? count : 0;
  return { body: raw.replace(META, ''), covered };
}
