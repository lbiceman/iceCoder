import { createHash } from 'node:crypto';
import path from 'node:path';
import { decodeSnapshotContent, readSnapshotFileContent } from './snapshot-file-content.js';
import { resolveInsideWorkspace, snapshotTarget } from './workspace-snapshot.js';

/** A session may switch workspaces between checkpoints. Receipts belong to an absolute path. */
export function writeReceiptKey(root: string, rel: string): string {
  return path.resolve(root, rel);
}

export function snapshotReceipt(content: string | null): string {
  if (content === null) return 'absent';
  return decodeSnapshotContent(content).kind === 'skip' ? 'unknown'
    : createHash('sha256').update(content).digest('hex');
}

export async function readWriteReceipt(root: string, rel: string): Promise<string> {
  const file = resolveInsideWorkspace(root, rel);
  if (!file) return 'unknown';
  try {
    const stat = await snapshotTarget(root, file);
    if (!stat) return 'absent';
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return 'unknown';
    return snapshotReceipt(await readSnapshotFileContent(file));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
  }
}

export interface RestorePreview {
  restore: string[];
  remove: string[];
  preserve: string[];
  readOnly?: string[];
}

/** Only rewind files still matching the agent's last write. Never re-baseline skipped paths. */
export async function planFileRestore(
  root: string, desired: Record<string, string | null>, remove: string[],
  receipts: Record<string, string> | undefined,
  observed?: Map<string, string>,
): Promise<RestorePreview> {
  const plan: RestorePreview = { restore: [], remove: [], preserve: [] };
  const targets = new Map<string, string | null>(remove.map(key => [key, null]));
  for (const [key, content] of Object.entries(desired)) targets.set(key, content);
  for (const [key, content] of targets) {
    const current = await readWriteReceipt(root, key);
    observed?.set(key, current);
    const scopedKey = writeReceiptKey(root, key);
    const target = snapshotReceipt(content);
    if (current === 'unknown' || target === 'unknown') plan.preserve.push(key);
    else if (current === target) continue;
    else if (receipts && (!Object.hasOwn(receipts, scopedKey) || receipts[scopedKey] !== current)) plan.preserve.push(key);
    else {
      const stat = await snapshotTarget(root, resolveInsideWorkspace(root, key)!);
      if (stat && !(stat.mode & 0o200)) (plan.readOnly ??= []).push(key);
      (target === 'absent' ? plan.remove : plan.restore).push(key);
    }
  }
  return plan;
}
