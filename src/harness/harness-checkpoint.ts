import { MAX_RECOVERY_FILES } from './interrupted-writes.js';
import type { UnifiedMessage } from '../llm/types.js';
import type { CheckpointSaveTrigger } from '../types/runtime-checkpoint.js';
import type { TaskCheckpointManager, TaskCheckpointStatus, TaskCheckpointUpdate } from './checkpoint.js';
import type { CheckpointEngine, CheckpointSaveInput } from './checkpoint-engine.js';
import type { LoopController } from './loop-controller.js';
import type { RepoContext } from './repo-context.js';
import type { RuntimeTelemetry } from './runtime-telemetry.js';
import type { TaskState } from './task-state.js';
import type { StopReason } from './types.js';
import type { HarnessRunState } from './harness-run-state.js';
import { CompletionFactsView } from './completion-facts-view.js';
import type { OperationOutcomeLedger } from './operation-outcome.js';
import type { CompletionCondition } from './completion-condition.js';
import type {
  CompletionReason,
  CompletionStatus,
} from './completion-state.js';
import type { VerificationPlanResolution } from './verification-plan.js';
import type { VerificationRuntimeState } from './verification-state.js';
import { isVerificationFresh } from './verification-state.js';

export interface CheckpointDeps {
  checkpointManager?: TaskCheckpointManager;
  checkpointEngine?: CheckpointEngine;
  loopController: LoopController;
  runtimeTelemetry?: RuntimeTelemetry;
  enqueueCheckpointPersist: <T>(task: () => Promise<T>) => Promise<T>;
}

export interface CheckpointRuntimeState {
  interruptedEffects?: string[];
  interruptedTargets?: string[];
  inspectedVersions?: Map<string, string>;
  taskState: TaskState;
  repoContext: RepoContext;
  failedToolCallSignatures: Map<string, number>;
  operationOutcomes?: OperationOutcomeLedger;
  restoredCompletionConditions?: CompletionCondition[];
  completionGateBlockingSignature?: string;
  completionStatus?: CompletionStatus;
  completionReason?: CompletionReason;
  verificationPlanResolution?: VerificationPlanResolution;
  verificationState?: VerificationRuntimeState;
}

export async function saveTaskCheckpoint(
  deps: CheckpointDeps,
  status: TaskCheckpointStatus,
  userGoal: string,
  messages: UnifiedMessage[],
  runtimeState: CheckpointRuntimeState | undefined,
  stopReason?: StopReason,
  resilienceTrigger?: CheckpointSaveTrigger,
  pendingEffects?: string[],
  pendingTargets?: string[],
): Promise<'saved' | 'disabled' | 'failed'> {
  if (!deps.checkpointManager || !runtimeState) return 'disabled';

  return deps.enqueueCheckpointPersist(async () => {
    try {
      const resilienceInput = resilienceOverlayInput(deps, runtimeState, stopReason, resilienceTrigger);
      const failedToolCalls = [...runtimeState.failedToolCallSignatures.entries()]
        .filter(([, count]) => count > 0)
        .map(([signature, count]) => `${signature} (x${count})`);

      const checkpointSave: TaskCheckpointUpdate = {
        status,
        pendingTargets: status === 'completed' ? [] : [
          ...(pendingTargets ?? []), ...(runtimeState.interruptedTargets ?? []),
          // A new process must not inherit the old process's observations.
          ...(runtimeState.inspectedVersions?.keys() ?? []),
        ],
        pendingEffects: status === 'completed' ? [] : [...new Set([
          ...(pendingEffects ?? []), ...(runtimeState.interruptedEffects ?? []),
        ])],
        userGoal,
        taskState: runtimeState.taskState.snapshot(),
        repoContext: runtimeState.repoContext.snapshot(),
        loopState: deps.loopController.getState(),
        messages,
        failedToolCalls,
        stopReason,
        completion: {
          conditions: CompletionFactsView.fromHarnessRunState(
            runtimeState as HarnessRunState,
          ).conditionSnapshot(),
          operationOutcomes: runtimeState.operationOutcomes?.snapshot() ?? [],
          ...(runtimeState.verificationPlanResolution?.kind === 'resolved'
            ? { verificationPlan: structuredClone(runtimeState.verificationPlanResolution.plan) }
            : {}),
          ...(runtimeState.verificationState
            ? { verificationState: structuredClone(runtimeState.verificationState) }
            : {}),
          status: runtimeState.completionStatus,
          reason: runtimeState.completionReason,
          continuationCount: runtimeState.verificationState?.continuationCount ?? 0,
          blockingSignature: runtimeState.verificationState?.blockingSignature
            ?? runtimeState.completionGateBlockingSignature,
        },
        resumableExecution: {
          failedToolCallSignatures: Object.fromEntries(runtimeState.failedToolCallSignatures),
        },
      };
      // Refuse before dispatch rather than silently dropping the last page.
      if ((checkpointSave.pendingEffects?.length ?? 0) > MAX_RECOVERY_FILES ||
          new Set(checkpointSave.pendingTargets).size > MAX_RECOVERY_FILES) {
        throw new Error('Too many unresolved effects for a safe checkpoint');
      }
      await deps.checkpointManager!.save(
        checkpointSave,
        resilienceInput
          ? (project) => deps.checkpointEngine!.overlayOnto(project, resilienceInput)
          : undefined,
      );
      return 'saved' as const;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[harness] checkpoint save failed:', message);
      // Telemetry often shares the failed disk. Preserve the original failure.
      await deps.runtimeTelemetry?.recordFailure({ source: 'checkpoint_save', message }).catch(() => {});
      return 'failed' as const;
    }
  });
}

function resilienceOverlayInput(
  deps: CheckpointDeps,
  runtimeState: CheckpointRuntimeState,
  stopReason: StopReason | undefined,
  trigger: CheckpointSaveTrigger | undefined,
): CheckpointSaveInput | undefined {
  const engine = deps.checkpointEngine;
  if (!trigger || !engine || !engine.shouldPersistOnTrigger(trigger)) return undefined;
  const run = runtimeState as HarnessRunState;
  const input: CheckpointSaveInput = {
    trigger,
    verificationOutputTail: run.verificationOutputBuffer?.snapshot(),
    lastStopReason: stopReason,
  };
  engine.stage(input);
  return input;
}

export function recordTelemetrySummary(
  deps: CheckpointDeps,
  stopReason: StopReason,
  runtimeState: HarnessRunState,
  completion?: {
    status: CompletionStatus;
    reason: CompletionReason;
  },
): void {
  const loopState = deps.loopController.getState();
  const task = runtimeState.taskState.snapshot();
  const verificationPlan = runtimeState.verificationPlanResolution?.kind === 'resolved'
    ? runtimeState.verificationPlanResolution.plan
    : null;
  const verificationPassed = !!verificationPlan
    && !!runtimeState.verificationState
    && isVerificationFresh(runtimeState.verificationState, verificationPlan.fingerprint);
  deps.runtimeTelemetry?.recordSummary({
    stopReason,
    ...(completion
      ? { completionStatus: completion.status, completionReason: completion.reason }
      : {}),
    task,
    repo: runtimeState.repoContext.snapshot(),
    rounds: loopState.currentRound,
    toolCalls: loopState.totalToolCalls,
    verificationRate: verificationPassed ? 1 : 0,
    noToolFinal: loopState.totalToolCalls === 0,
    tokensPerSuccessfulTask: (
      completion?.status === 'completed'
      || completion?.status === 'completed_unverified'
      || (!completion && stopReason === 'model_done')
    )
      ? loopState.totalInputTokens + loopState.totalOutputTokens
      : undefined,
    harnessPolicy: runtimeState.harnessPolicyStats,
  });
}
