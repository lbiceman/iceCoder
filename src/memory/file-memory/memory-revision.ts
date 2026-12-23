import { createHash } from 'node:crypto';

// Record logical modification time across recall-count flushes. A real body or
// metadata edit invalidates the digest, even when a writer preserved the marker.
function parseDocument(content: string) {
  const match = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(^---[ \t]*(?:\r?\n|$))/m.exec(content);
  if (!match || match.index !== 0) return;
  const [, opening, header, closing] = match;
  const body = content.slice(match[0].length);
  const stable = header.replace(/^(?:recallCount|lastRecalledAt|recallRevision):[^\r\n]*\r?\n/gm, '');
  const fingerprint = createHash('sha256').update(opening + stable + closing + body).digest('hex');
  return { opening, header, closing, stable, body, fingerprint };
}

export function logicalMemoryMtime(content: string, mtimeMs: number): number {
  if (!content.includes('recallRevision:')) return mtimeMs;
  const doc = parseDocument(content);
  const saved = doc?.header.match(/^recallRevision: ([\d.]+) ([a-f0-9]{64})\r?$/m);
  const time = Number(saved?.[1]);
  return saved && saved[2] === doc?.fingerprint && Number.isFinite(time) && time > 0 ? time : mtimeMs;
}

/** Change the frontmatter only. Examples in a memory's Markdown body are never counters. */
export function recordMemoryRecall(content: string, mtimeMs: number, count: number, at: string): string {
  const doc = parseDocument(content);
  if (!doc) return content;
  const previous = Number(doc.header.match(/^recallCount:[ \t]*(\d+)[ \t]*\r?$/m)?.[1] ?? 0);
  const newline = doc.opening.endsWith('\r\n') ? '\r\n' : '\n';
  return doc.opening + doc.stable +
    'recallCount: ' + (previous + count) + newline +
    'lastRecalledAt: ' + at + newline +
    'recallRevision: ' + logicalMemoryMtime(content, mtimeMs) + ' ' + doc.fingerprint + newline +
    doc.closing + doc.body;
}
