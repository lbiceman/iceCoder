import path from 'node:path';
import { createHash } from 'node:crypto';
import { inputDigest } from './verified-inputs.js';
import type { VerificationPlan } from './verification-plan.js';
import type { VerificationRuntimeState } from './verification-state.js';

export const VERIFICATION_BATCH_SIZE = 8;

/** Only inferred, independent subproject checks may be resumed. Explicit
 * commands can have ordering dependencies and must run exactly as requested. */
export async function verificationBatches(plan: VerificationPlan, state: VerificationRuntimeState,
  checkpointPath?: string) {
  // Even a one-command check can outlive an external edit. Compare its
  // inputs when the session has durable checkpoints, without making
  // explicitly requested commands eligible for skip or replay.
  const automatic = plan.source === 'runtime_default';
  if (!plan.workspaceRoot || (!checkpointPath && (!automatic || plan.commands.length <= VERIFICATION_BATCH_SIZE))) return;
  const root = plan.workspaceRoot;
  const checkpoint = checkpointPath ? path.relative(root, checkpointPath) : undefined;
  const baseline = await inputDigest(root, checkpoint);
  // Seal the exact prefix as well as the inputs. A truncated or partially
  // persisted set of receipts cannot be mistaken for a shorter checkpoint.
  const identity = (count:number, receipts:VerificationRuntimeState['commandProgress']) => {
    if (!baseline) return;
    const evidence = receipts.filter(p => p.planFingerprint === plan.fingerprint &&
      p.mutationVersion === state.workspaceMutationVersion)
      .map(p => [p.commandIndex,p.command,p.required,p.status,p.exitCode,p.evidenceRef]);
    return createHash('sha256').update(JSON.stringify([
      plan.fingerprint, state.workspaceMutationVersion, baseline, count, evidence,
    ])).digest('hex');
  };
  const reusable = new Set<number>();
  const reset = () => {
    delete state.batchInputDigest;
    // Old mutation versions are audit history. They cannot be reused.
    state.commandProgress = state.commandProgress.filter(p => p.planFingerprint !== plan.fingerprint ||
      p.mutationVersion !== state.workspaceMutationVersion);
    state.verifiedPlanFingerprint = null;
    state.verifiedMutationVersion = null;
  };
  const previous = state.commandProgress;
  const saved = state.batchInputDigest;
  reset();
  // Reuse only a contiguous prefix of complete batches. A partial checkpoint
  // or contradictory receipts must not skip unverified dependencies.
  const records = previous.filter(p => p.planFingerprint === plan.fingerprint &&
    p.mutationVersion === state.workspaceMutationVersion);
  const byIndex = new Map(records.map(p => [p.commandIndex,p]));
  if (automatic && saved && saved === identity(records.length, records) && records.length < plan.commands.length &&
      byIndex.size === records.length && plan.commands.slice(0,records.length).every((command, index) => {
        const p = byIndex.get(index);
        return p?.status === 'passed' && (p.exitCode ?? 0) === 0 && p.required &&
          command.required && command.command === p.command;
      })) {
    for (let i = 0; i < records.length; i++) {
      reusable.add(i);
      state.commandProgress.push(byIndex.get(i)!);
    }
    state.batchInputDigest = saved;
  }
  return {
    reusable,
    seal(count:number) { state.batchInputDigest = identity(count,state.commandProgress); },
    reset,
    async unchanged() {
      // Incomplete scans never enable skipping. The ordinary full execution
      // still has to pass all commands plus the workspace mutation guard.
      return !baseline || await inputDigest(root, checkpoint) === baseline;
    },
  };
}
