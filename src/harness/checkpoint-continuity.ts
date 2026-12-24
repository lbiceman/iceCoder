import path from 'node:path';
import type { UnifiedMessage } from '../llm/types.js';
import type { ProjectCheckpointV3 } from '../types/runtime-checkpoint.js';
import { scanInputs, receiptOf, createFileDigester, type InputStamp } from './verified-inputs.js';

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
  const stored = continuityOf(project)?.root || project.workspace?.root;
  return !stored || !path.relative(stored, root);
}

export async function bindContinuity(project: ProjectCheckpointV3, root: string, pending: string[], previous?: ProjectCheckpointV3 | null, checkpointPath?:string) {
  const old = previous && sameWorkspace(previous,root) ? continuityOf(previous) : undefined;
  const data: Continuity = { root: path.resolve(root), pending };
  project.workspace.root = data.root;
  project.extensions.continuity = data;
  delete project.extensions.recoveredPrevious;
  const task = project.execution.taskState;
  const receipt = receiptOf(project);
  if (receipt) {
    // Never rebase an old receipt on a newer working copy just because the chat autosaved.
    const reused = previous && receiptOf(previous) === receipt;
    const checkpoint = checkpointPath ? path.relative(data.root,checkpointPath) : undefined;
    data.inputs = reused
      ? (old?.inputs?.receipt === receipt ? old.inputs : { receipt, checkpoint, digest:null, reason:'missing baseline' })
      : { receipt, checkpoint, ...await scanInputs(data.root,checkpoint) };
  }
  if (!task.filesRead.length && !task.filesChanged.length) return;
  const digest = createFileDigester(data.root);
  const files = [...new Set([...task.filesChanged, ...task.filesRead])];
  const selected = files.slice(0, 64);
  data.incomplete = files.length > selected.length;
  data.files = [];
  for (let i = 0; i < selected.length; i += 8) {
    data.files.push(...await Promise.all(selected.slice(i, i + 8).map(async file =>
      [file, await digest(file)] as [string, string])));
  }
  if (data.files.some(([, hash]) => hash === '?')) data.incomplete = true;
}

/** Return a bounded recovery note for the next model call. Never re-submit saved calls. */
export async function inspectContinuity(project: ProjectCheckpointV3, messages: readonly UnifiedMessage[]) {
  const data = continuityOf(project);
  const lines: string[] = [];
  if (project.extensions.recoveredPrevious === true) {
    lines.push('Recovered the previous checkpoint after corruption. Inspect newer workspace changes before continuing.');
  }
  const interrupted = (data?.pending ?? []).slice(0, 20).map(name => name.slice(0, 100).replace(/[^a-zA-Z0-9_.:-]/g, '_'));
  if (interrupted.length) {
    lines.push('Interrupted before durable results for: ' + interrupted.join(', ')
      + '. Effects unknown. Check files, processes and external receipts before retrying. Never automatically repeat a side effect.');
  }
  if (data?.incomplete) lines.push('The workspace snapshot was partial. Verify current changes again.');
  const receipt = receiptOf(project);
  if (receipt && (!data?.inputs?.digest || data.inputs.receipt !== receipt)) {
    lines.push('Verification inputs changed or coverage is incomplete. Re-run verification before relying on previous results.');
    if (typeof data?.inputs?.reason === 'string') lines.push('Incomplete baseline: ' + data.inputs.reason.slice(0,80));
  } else if (receipt && data?.inputs) {
    const current = await scanInputs(data.root,data.inputs.checkpoint);
    if (current.digest !== data.inputs.digest) {
      lines.push('Verification inputs changed or coverage is incomplete. Re-run verification before relying on previous results.');
      lines.push(current.reason ? 'Coverage: ' + current.reason : 'Workspace content or Git state changed.');
    }
  }
  if (data?.files) {
    const digest = createFileDigester(data.root);
    const files = Array.isArray(data.files) ? data.files.slice(0, 64) : [];
    const stale = [];
    for (const row of files) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1] !== 'string') {
        stale.push('unknown');
      } else if (row[1] === '?' || await digest(row[0]) !== row[1]) stale.push(row[0]);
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
  return { invalidate, interrupted, note: lines.join('\n').replaceAll('<', '&lt;').replaceAll('>', '&gt;') };
}
