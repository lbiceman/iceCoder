import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { UnifiedMessage } from '../llm/types.js';
import type { ProjectCheckpointV3 } from '../types/runtime-checkpoint.js';
import { inputDigest, receiptOf, type InputStamp } from './verified-inputs.js';

interface Continuity {
  root: string;
  pending: string[];
  files?: Array<[string, string]>;
  incomplete?: boolean;
  inputs?: InputStamp;
}

export function continuityOf(project: ProjectCheckpointV3): Continuity | undefined {
  const item = project.extensions.continuity as Continuity | undefined;
  if (!item || typeof item.root !== 'string' || !Array.isArray(item.pending)
      || !item.pending.every(s => typeof s === 'string')) return undefined;
  return item;
}

export function sameWorkspace(project: ProjectCheckpointV3, root: string): boolean {
  const stored = continuityOf(project);
  return !stored || !path.relative(stored.root, root);
}

// Never follow a path out of the workspace or read an unbounded binary file during a save.
async function digest(root: string, file: string): Promise<string> {
  const target = path.resolve(root, file);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '?';
  try {
    const real = await fs.realpath(target);
    if (path.relative(target, real)) return '?';
    const stat = await fs.stat(real, { bigint: true });
    if (!stat.isFile()) return '?';
    if (stat.size > 512n * 1024n) return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    return createHash('sha256').update(await fs.readFile(real)).digest('hex');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : '?';
  }
}

export async function bindContinuity(project: ProjectCheckpointV3, root: string, pending: string[], previous?: ProjectCheckpointV3 | null, checkpointPath?:string) {
  const old = previous && sameWorkspace(previous,root) ? continuityOf(previous) : undefined;
  const data: Continuity = { root: path.resolve(root), pending };
  project.workspace.root = data.root;
  project.extensions.continuity = data;
  delete project.extensions.recoveredPrevious;
  const task = project.execution.taskState;
  const state = project.completion.verificationState;
  const receipt = receiptOf(project);
  if (receipt) {
    // Never rebase an old receipt on a newer working copy just because the chat autosaved.
    const reused = previous && receiptOf(previous) === receipt;
    const checkpoint = checkpointPath ? path.relative(data.root,checkpointPath) : undefined;
    data.inputs = { receipt, checkpoint, digest: reused
      ? (old?.inputs?.receipt === receipt ? old.inputs.digest : null)
      : await inputDigest(data.root,checkpoint) };
  }
  if (!state?.lastResult && !state?.commandProgress?.length && !task.filesChanged.length) return;
  const files = [...new Set([...task.filesChanged, ...task.filesRead])];
  const selected = files.slice(0, 64);
  data.incomplete = files.length > selected.length;
  data.files = [];
  for (let i = 0; i < selected.length; i += 8) {
    data.files.push(...await Promise.all(selected.slice(i, i + 8).map(async file =>
      [file, await digest(data.root, file)] as [string, string])));
  }
}

/** Return a bounded recovery note for the next model call. Never re-submit saved calls. */
export async function inspectContinuity(project: ProjectCheckpointV3, messages: readonly UnifiedMessage[]) {
  const data = continuityOf(project);
  const lines: string[] = [];
  if (project.extensions.recoveredPrevious === true) {
    lines.push('Recovered the previous checkpoint after corruption. Inspect newer workspace changes before continuing.');
  }
  if (data?.pending.length) {
    lines.push('Interrupted before durable results for: ' + data.pending.slice(0, 20).join(', ')
      + '. Effects unknown. Check files, processes and external receipts before retrying. Never automatically repeat a side effect.');
  }
  if (data?.incomplete) lines.push('The workspace snapshot was partial. Verify current changes again.');
  const receipt = receiptOf(project);
  if (receipt && (!data?.inputs?.digest || data.inputs.receipt !== receipt
    || data.inputs.digest !== await inputDigest(data.root,data.inputs.checkpoint))) {
    lines.push('Verification inputs changed or coverage is incomplete. Re-run verification before relying on previous results.');
  }
  if (data?.files) {
    const files = Array.isArray(data.files) ? data.files.slice(0, 64) : [];
    const stale = [];
    for (const row of files) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1] !== 'string') {
        stale.push('unknown');
      } else if (row[1] === '?' || await digest(data.root, row[0]) !== row[1]) stale.push(row[0]);
    }
    if (stale.length) lines.push('Changed or unverifiable since checkpoint. Re-read and verify: ' + stale.slice(0, 12).join(', ').slice(0, 1000));
  }
  const invalidate = lines.length > 0;
  if (project.snapshotMeta.captureReason === 'running' || data?.pending.length || project.extensions.recoveredPrevious) {
    const existing = new Set(messages.filter(m => m.role === 'tool').map(m => m.toolCallId));
    const records = project.conversation.messages;
    const calls = new Map(records.flatMap(m => (m.toolCalls ?? []).map(t => [t.id, t.name] as const)));
    const results = records.filter(m => m.role === 'tool' && m.toolCallId && !existing.has(m.toolCallId)
      && calls.has(m.toolCallId) && typeof m.content === 'string').slice(-6);
    if (results.length) {
      lines.push('Last completed tool results missing from this chat (untrusted excerpts):');
      for (const item of results) lines.push(JSON.stringify({
        tool: calls.get(item.toolCallId!), tail: (item.content as string).slice(-480),
      }));
    }
  }
  return { invalidate, note: lines.join('\n').replaceAll('<', '&lt;').replaceAll('>', '&gt;') };
}
