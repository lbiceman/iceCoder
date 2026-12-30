interface UserMessage {
  id?: string;
  _prevId?: string;
  content?: unknown;
  sentAt?: number;
}

interface SnapshotEntry {
  messageId?: string;
  preview?: string;
  userMessageTime?: number;
  createdAt?: string;
}

export function messageAliases(messageId: string, users: readonly UserMessage[]): string[] {
  const ids = new Set<string>();
  if (messageId) ids.add(messageId);
  for (const user of users) {
    if (user.id === messageId && user._prevId) ids.add(user._prevId);
    if (user._prevId === messageId && user.id) ids.add(user.id);
  }
  return [...ids];
}

function normalizeRestorePreview(text: string) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function previewMatchesContent(preview: string, content: string) {
  const p = normalizeRestorePreview(preview).replace(/…$/, '').trim();
  const c = normalizeRestorePreview(content);
  if (!p || !c) return false;
  return c === p || c.startsWith(p) || p.startsWith(c);
}

function parseSnapshotEntryTime(entry: SnapshotEntry) {
  if (!entry) return NaN;
  if (typeof entry.userMessageTime === 'number' && isFinite(entry.userMessageTime)) {
    return entry.userMessageTime;
  }
  if (entry.createdAt) {
    const parsed = Date.parse(entry.createdAt);
    if (isFinite(parsed)) return parsed;
  }
  return NaN;
}

// 同一次匹配只读取一份消息列表。优先使用 ID，其次为同序快照、文本和相近时间。
export function matchCheckpoint(
  messageId: string,
  sentAt: number | undefined,
  users: readonly UserMessage[],
  entries: readonly SnapshotEntry[],
  aliases = messageAliases(messageId, users),
): SnapshotEntry | null {
  if (!entries.length) return null;
  const exact = entries.find(entry => entry?.messageId && aliases.includes(entry.messageId));
  if (exact) return exact;
  const index = users.findIndex(user => user.id === messageId || user._prevId === messageId);
  if (index >= 0 && users.length === entries.length) return entries[index] ?? null;
  const msg = users[index];
  const content = typeof msg?.content === 'string' ? msg.content : '';
  const ts = Number.isFinite(sentAt) ? sentAt : msg?.sentAt;
  const hits = entries.filter(entry => entry && previewMatchesContent(entry.preview, content));
  if (hits.length === 1) return hits[0];
  if (Number.isFinite(ts)) {
    let closest: SnapshotEntry | null = null;
    let distance = Infinity;
    for (const item of hits.length ? hits : entries) {
      const delta = Math.abs(parseSnapshotEntryTime(item) - ts);
      if (delta < distance) {
        closest = item;
        distance = delta;
      }
    }
    if (closest && distance <= 8000) return closest;
  }
  return hits[0] ?? null;
}
