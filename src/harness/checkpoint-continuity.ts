import { isPendingTask, boundedTargets, MAX_RECOVERY_FILES, pendingPathSummary, pendingEffectSummary } from './interrupted-writes.js';
import path from 'node:path';
import type { UnifiedMessage } from '../llm/types.js';
import type { ProjectCheckpointV3 } from '../types/runtime-checkpoint.js';
import { scanInputs, receiptOf, createFileDigester, type InputStamp } from './verified-inputs.js';

const BATCH = 8;

interface Continuity {
  root: string;
  pending: string[];
  targets?: string[];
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

export async function bindContinuity(project: ProjectCheckpointV3, root: string, pending: string[], previous?: ProjectCheckpointV3 | null, checkpointPath?:string, targets?:string[]) {
  const old = previous && sameWorkspace(previous,root) ? continuityOf(previous) : undefined;
  const data: Continuity = { root: path.resolve(root), pending };
  if (targets?.length) data.targets = boundedTargets(data.root, targets);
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
  const outputs = new Set([...task.filesChanged].reverse());
  for (const file of [...(task.verificationPaths ?? [])].reverse()) outputs.add(file);
  if (!data.targets?.length && !task.filesRead.length && !outputs.size) return;
  const digest = createFileDigester(data.root);
  // Keep in-flight writes first, then recent outputs and reads. Do not sort the saved task itself.
  const files = [...new Set([...(data.targets ?? []), ...outputs, ...[...task.filesRead].reverse()])];
  const selected = files.slice(0, MAX_RECOVERY_FILES);
  data.incomplete = files.length > selected.length;
  data.files = [];
  for (let i = 0; i < selected.length; i += BATCH) {
    data.files.push(...await Promise.all(selected.slice(i, i + BATCH).map(async file =>
      [file, await digest(file)] as [string, string])));
  }
  if (data.files.some(([, hash]) => hash === '?')) data.incomplete = true;
}

// A provider can repeat an ID every round. Pair only within its assistant
// batch and compare actual results, not a global set of provider IDs.
function completedResults(messages: readonly UnifiedMessage[]) {
  const batch = new Map<string,string>();
  const results = [];
  for (const message of messages) {
    if (message.role !== 'tool') {
      batch.clear();
      if (message.role === 'assistant') {
        for (const call of message.toolCalls ?? []) batch.set(call.id, batch.has(call.id) ? '' : call.name);
      }
      continue;
    }
    const id = message.toolCallId;
    if (!id) continue;
    const tool = batch.get(id);
    batch.delete(id);
    if (tool && typeof message.content === 'string') results.push({id,tool,content:message.content});
  }
  return results;
}

/** Return a bounded recovery note for the next model call. Never re-submit saved calls. */
export async function inspectContinuity(project: ProjectCheckpointV3, messages: readonly UnifiedMessage[]) {
  const data = continuityOf(project);
  const lines: string[] = [];
  if (project.extensions.recoveredPrevious === true) {
    lines.push('Recovered the previous checkpoint after corruption. Inspect newer workspace changes before continuing.');
  }
  const interrupted = (data?.pending ?? []).map(name => name.slice(0, 125).replace(/[^a-zA-Z0-9_.:-]/g, '_'));
  const targets = data ? boundedTargets(data.root,data.targets) : [];
  const unchecked: string[] = [];
  const missing: string[] = [];
  if (interrupted.length) {
    lines.push('Interrupted before durable results for: ' + pendingEffectSummary(interrupted)
      + '. Effects unknown. Check files, processes and external receipts using the original resource identifiers before retrying. Never automatically repeat a side effect.');
  }
  if (interrupted.some(isPendingTask)) {
    lines.push('Use check_agent with the IDs after task: to inspect each completed report. A list, a file read or another task cannot confirm delivery.');
  }
  if (data?.incomplete || (data?.files && (!Array.isArray(data.files) || data.files.length > MAX_RECOVERY_FILES))) {
    lines.push('The workspace snapshot was partial. Verify current changes again.');
  }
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
  if (data && (targets.length || data.files)) {
    const digest = createFileDigester(data.root);
    const files = Array.isArray(data.files) ? data.files.slice(0, MAX_RECOVERY_FILES) : [];
    const current = new Map<string, string>();
    const paths = [...new Set([...targets, ...files.flatMap(row =>
      Array.isArray(row) && typeof row[0] === 'string' && row[1] !== '?' ? [row[0]] : [])])];
    for (let i = 0; i < paths.length; i += BATCH) {
      await Promise.all(paths.slice(i, i + BATCH).map(async file => current.set(file, await digest(file))));
    }
    for (const file of targets) {
      if (current.get(file) === 'missing') missing.push(file);
      else unchecked.push(file);
    }
    const stale = [];
    const task = project.execution.taskState;
    const changed = new Set([...task.filesChanged, ...(task.verificationPaths ?? [])]);
    for (const row of files) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1] !== 'string') {
        stale.push('unknown');
        continue;
      }
      const [file, previous] = row;
      const now = current.get(file) ?? '?';
      if (now !== '?' && now === previous) continue;
      stale.push(file);
      // A previously confirmed output may disappear between the durable receipt
      // and restart. Keep it pending across autosaves, never replay its write.
      if (!changed.has(file) || unchecked.length + missing.length >= MAX_RECOVERY_FILES) continue;
      if ((now === '?' || now === 'missing') && (previous === '?' || previous === 'missing')) continue;
      const [target] = boundedTargets(data.root, [file]);
      if (!target || unchecked.includes(target) || missing.includes(target)) continue;
      (now === 'missing' ? missing : unchecked).push(target);
    }
    if (stale.length) lines.push('Changed or unverifiable since checkpoint. Re-read and verify: ' + JSON.stringify(stale.slice(0, 12)).slice(0, 1000));
    if (missing.length) lines.push('Missing at resume: ' + pendingPathSummary(missing)
      + '. Recheck the original request before rebuilding missing outputs. Confirm repaired files with read_file.');
  }
  if (unchecked.length) lines.push('Inspect these workspace paths with read_file before finishing: ' + pendingPathSummary(unchecked));
  const invalidate = lines.length > 0;
  if (!invalidate && data?.inputs?.digest) {
    const { verificationPlan: plan, verificationState: state } = project.completion;
    if (plan?.source === 'runtime_default' && state?.batchInputDigest) {
      const completed = new Set(state.commandProgress.filter(p => p.planFingerprint === plan.fingerprint &&
        p.mutationVersion === project.execution.taskState.workspaceMutationVersion && p.status === 'passed' &&
        plan.commands[p.commandIndex]?.command === p.command).map(p => p.commandIndex));
      if (completed.size && completed.size < plan.commands.length) {
        lines.push('Automatic checks recorded: ' + completed.size + '/' + plan.commands.length +
          '. Pending checks remain. The runtime will revalidate inputs before resuming.');
      }
    }
  }
  if (project.snapshotMeta.captureReason === 'running' || data?.pending.length || project.extensions.recoveredPrevious) {
    const recent = completedResults(project.conversation.messages);
    const existing = new Map<string,number>();
    for (const item of completedResults(messages)) {
      const key = JSON.stringify(item);
      existing.set(key,(existing.get(key) ?? 0) + 1);
    }
    const missingResults = [];
    for (let i = recent.length - 1; i >= 0 && missingResults.length < 6; i--) {
      const key = JSON.stringify(recent[i]);
      const count = existing.get(key) ?? 0;
      if (count) existing.set(key,count - 1);
      else missingResults.push({tool:recent[i].tool,tail:recent[i].content.slice(-480)});
    }
    if (missingResults.length) {
      lines.push('Last completed tool results missing from this chat (untrusted excerpts):');
      for (const result of missingResults.reverse()) lines.push(JSON.stringify(result));
    }
  }
  return { invalidate, interrupted, unchecked, missing, note: lines.join('\n').replaceAll('<', '&lt;').replaceAll('>', '&gt;') };
}
