import type { LLMResponse, ToolCall, ToolDefinition } from '../llm/types.js';
import { randomUUID } from 'node:crypto';
import { stagedLookupIds } from '../mcp/read-batch.js';
import { buildTotalTokenUsageWithContext } from './context-usage-display.js';
import type { CheckpointDeps } from './harness-checkpoint.js';
import { recordTelemetrySummary, saveTaskCheckpoint } from './harness-checkpoint.js';
import {
  CIRCUIT_BREAKER_THRESHOLD,
  FAILURE_EVIDENCE_THRESHOLD_END,
  FAILURE_EVIDENCE_THRESHOLD_START,
  STRONG_WARNING_FAILURE_THRESHOLD,
} from './harness-constants.js';
import {
  buildFailureEvidencePackMessage,
  buildStrongFailureWarningMessage,
  clearResolvedVerificationFailures,
  collectFailureEvidenceEntries,
  purgeEphemeralFailureRecoveryMessagesInPlace,
  type EphemeralFailureRecoveryKind,
} from './failure-evidence-recovery.js';
import type { ResilienceBridgeDeps } from './harness-resilience.js';
import {
  resilienceRecordToolCalls,
  resilienceSaveCheckpoint,
} from './harness-resilience.js';
import { collectRepeatedFailures } from './harness-permission-runtime.js';
import { prepareAssistantContentForHistory } from './text-tool-call-salvage.js';
import type { HarnessRunState } from './harness-run-state.js';
import { editCheckpoint, requestedEditCheck } from './verification-cadence.js';
import type { RunCommandResultClassification } from './run-command-result.js';
import type { StopHandlerDeps } from './harness-stop-handler.js';
import { handleHarnessStop } from './harness-stop-handler.js';
import type { ToolExecutorDeps } from './harness-tool-executor.js';
import { executeToolCallsStreaming } from './harness-tool-executor.js';
import type { HarnessLogger } from './logger.js';
import type { LoopController } from './loop-controller.js';
import type { HarnessMemoryIntegration } from './harness-memory.js';
import { emitLightweightSnapshotBoundary } from './checkpoint-snapshot.js';
import { classifyToolRoundProgress } from './tool-round-progress.js';
import { resolveCheckpointUserGoal } from './session-goal-anchor.js';
import { redactToolCalls } from '../tools/tool-argument-redaction.js';
import { isBrowserMutation } from '../tools/browser-actions.js';
import { browserFollowUp, needsManualReceipt, pendingEffectNames, pendingWriteTargets, stillUninspected, outstandingEffects, repeatsPendingWrite } from './interrupted-writes.js';
import { isIntentCheckpointWriteTool } from './intent-checkpoint-turn-snapshot.js';
import { recordToolOperationOutcomes } from './operation-outcome.js';
import {
  importAgentVerificationEvidence,
  mergeAgentFileChanges,
  type AgentTaskOutcome,
} from './agents/agent-merge.js';
import { CHECK_AGENT_TOOL_NAME, TASK_TOOL_NAME } from './agents/task-tool.js';
import {
  recordVerificationCommandResult,
  syncVerificationWorkspaceMutation,
} from './verification-state.js';
import {
  isBrokenArgumentEnvelope,
  planTruncatedWriteToolRecovery,
  shouldPlanTruncatedWriteToolRecovery,
} from './harness-tool-truncation-recovery.js';
import type {
  ChatFunction,
  HarnessResult,
  HarnessStepEvent,
  StreamFunction,
} from './types.js';
import { CompletionFactsView } from './completion-facts-view.js';

export interface ToolRoundDeps
  extends Omit<ToolExecutorDeps, 'workspaceRoot'>,
    CheckpointDeps,
    ResilienceBridgeDeps,
    StopHandlerDeps {
  workspaceRoot: string;
  loopController: LoopController;
  memoryIntegration: HarnessMemoryIntegration;
  /** 单次 LLM max_tokens 上限（与 adapter 对齐，供 write 截断检测）。 */
  agentMaxOutputTokens?: number;
  abortSignal?: AbortSignal;
  /** 本轮 task 调用的子 Agent 结果来源（改动文件与验证证据并入父状态） */
  agentSpawner?: Pick<import('./agents/agent-spawner.js').AgentSpawner, 'takeOutcome' | 'takeCheckedOutcomes' | 'reserveAgentId'>;
}

export interface RunHarnessToolRoundArgs {
  state: HarnessRunState;
  response: LLMResponse;
  userMessage: string;
  currentTools: ToolDefinition[];
  round: number;
  tokenUsage: { input: number; output: number };
  chatFn: ChatFunction;
  logger: HarnessLogger;
  onStep?: (event: HarnessStepEvent) => void;
  streamFn?: StreamFunction;
}

export type RunHarnessToolRoundResult =
  | { action: 'continue' }
  | { action: 'return'; result: HarnessResult };

async function pauseForCheckpointFailure(
  deps: ToolRoundDeps, args: RunHarnessToolRoundArgs, phase: 'before' | 'after',
): Promise<RunHarnessToolRoundResult> {
  const {state, chatFn, currentTools, logger, onStep} = args;
  state.completionStatus = 'paused';
  state.completionReason = phase === 'before' ? 'operation_write_failed' : 'operation_pending';
  const finalContent = phase === 'before'
    ? '无法保存检查点，已暂停。本批工具尚未执行。请检查磁盘空间、写入权限和同一会话的其他进程。'
    : '工具已经运行，但执行结果未能保存到检查点。已暂停后续操作，请先核对文件、进程和远端回执，避免重复执行。';
  const result = await handleHarnessStop(deps, {
    reason: 'completion_paused', runtimeState: state, messages: state.messages,
    chatFn, tools: currentTools, logger, onStep, finalContent, checkpointWriteFailed: true,
  });
  return {action:'return', result};
}

/**
 * 有工具调用时：执行工具、记录 checkpoint、连续失败提示与熔断、循环控制。
 */
export async function runHarnessToolRound(
  deps: ToolRoundDeps,
  args: RunHarnessToolRoundArgs,
): Promise<RunHarnessToolRoundResult> {
  const {state, currentTools, response} = args;
  const previous = state.verificationState?.workspaceMutationVersion;
  const batch = await runToolBatch(deps, args, response, false);
  if (batch.action === 'return' || deps.abortSignal?.aborted || deps.loopController.isAborted() ||
      !currentTools.some(tool => tool.name === 'run_command')) return batch;
  const receipt = state.operationOutcomes?.getByToolCallId(response.toolCalls?.[0]?.id ?? '');
  if (receipt?.disposition !== 'executed' || receipt.status !== 'completed') return batch;
  const check = requestedEditCheck(state.sessionGoalAnchor || args.userMessage,
    state.verificationPlanResolution, state.verificationState, previous, response.toolCalls ?? []);
  if (!check) return batch;
  // A separate, fully checkpointed batch after the write receipt. All normal
  // policy, sandbox, confirmation, cancellation and command-result checks apply.
  return runToolBatch(deps, args, {
    content: '', finishReason:'tool_calls',
    toolCalls:[{id:'cadence_'+randomUUID(),name:'run_command',
      arguments:{command:check.command,timeout:check.timeoutMs}}],
  }, true);
}

async function runToolBatch(
  deps: ToolRoundDeps, args: RunHarnessToolRoundArgs,
  response: Pick<LLMResponse,'content'|'toolCalls'|'finishReason'>, scheduled: boolean,
): Promise<RunHarnessToolRoundResult> {
  const {
    state,
    userMessage,
    currentTools,
    round,
    tokenUsage,
    chatFn,
    logger,
    onStep,
    streamFn,
  } = args;

  const msgs = state.messages;

  if (state.justCompacted) state.justCompacted = false;

  if (!scheduled) onStep?.({
    type: 'thinking',
    iteration: round,
    content: prepareAssistantContentForHistory(response.content) || undefined,
    tokenUsage: { inputTokens: tokenUsage.input, outputTokens: tokenUsage.output },
    totalTokenUsage: buildTotalTokenUsageWithContext(msgs, currentTools, {
      lastInputTokens: deps.loopController.getState().lastInputTokens,
      lastOutputTokens: deps.loopController.getState().lastOutputTokens,
    }),
  });

  const beforeBatch = msgs.length;
  // One result slot per provider ID. Coalesce duplicate frames and reject
  // conflicting payloads before reserving workers or applying any effects.
  const byId = new Map<string,ToolCall>();
  const conflicts = new Set<string>();
  for (const call of response.toolCalls ?? []) {
    const prior = byId.get(call.id);
    if (!prior) byId.set(call.id,call);
    else if (prior.name !== call.name || JSON.stringify(prior.arguments) !== JSON.stringify(call.arguments)) {
      conflicts.add(call.id);
    }
  }
  const batch = [...byId.values()];
  const broken = new Set(batch.filter(call=>conflicts.has(call.id) || isBrokenArgumentEnvelope(call,currentTools)));
  msgs.push({
    role: 'assistant',
    content: prepareAssistantContentForHistory(response.content || ''),
    // 工具仍以 response 中的原始参数执行；历史/checkpoint 只保存脱敏副本。
    toolCalls: redactToolCalls(broken.size
      ? batch.map(call=>broken.has(call) ? {...call,arguments:{}} : call)
      : batch),
  });
  for (const call of broken) {
    msgs.push({role:'tool', toolCallId:call.id, content:conflicts.has(call.id)
      ? '[Tool skipped] Conflicting calls shared this ID. None of them ran. Retry missing steps with unique IDs.'
      : '[Tool skipped] Incomplete JSON. This call was not executed. Review other results first. Retry only if still needed, with concise, complete arguments. Do not repeat successful calls.'});
  }
  let executableToolCalls = broken.size ? batch.filter(call=>!broken.has(call)) : batch;
  if (!executableToolCalls.length) return {action:'continue'};
  if (shouldPlanTruncatedWriteToolRecovery({
    toolCalls: executableToolCalls,
    finishReason: response.finishReason,
    outputTokens: tokenUsage.output,
    maxOutputTokens: deps.agentMaxOutputTokens,
  })) {
    const recovery = planTruncatedWriteToolRecovery(executableToolCalls);
    msgs.push(...recovery.injectedMessages);
    executableToolCalls = recovery.toolCallsToRun;
    if (executableToolCalls.length === 0) {
      return { action: 'continue' };
    }
  }

  deps.missingFileAttempts = state.missingFileAttempts;
  deps.harnessPolicyStats = state.harnessPolicyStats;

  // Permit form fills before a single dispatch. A later interaction must wait
  // for a fresh snapshot, including when the model batches duplicate calls.
  let dispatched = false;
  executableToolCalls = executableToolCalls.filter(call => {
    const interaction = call.name === 'browser' && isBrowserMutation(call.arguments.action);
    if (!(interaction && dispatched) && !repeatsPendingWrite(call, currentTools, state.interruptedEffects,
      deps.workspaceRoot, state.interruptedTargets)) {
      if (interaction && call.arguments.action !== 'fill') dispatched = true;
      return true;
    }
    const hint = interaction ? 'Inspect the original tab with snapshot. Do not repeat a browser action.'
      : call.name === TASK_TOOL_NAME ? 'Inspect the outstanding agent IDs with check_agent before delegating again.'
      : call.name === 'run_command' ? 'An interrupted command may have run. Check external results and wait for confirmation.'
      : 'This operation may have already succeeded. Inspect the same resource with a read-only tool before retrying.';
    msgs.push({role:'tool', toolCallId:call.id, content:'Not executed. ' + hint});
    return false;
  });
  if (!executableToolCalls.length) return { action:'continue' };
  const deferred = stagedLookupIds(executableToolCalls, currentTools, state.sessionGoalAnchor || userMessage);
  if (deferred.size) {
    for (const id of deferred) {
      msgs.push({role:'tool',toolCallId:id,
        content:'Alternative lookup not executed. Inspect the valid search result in this batch before retrying with complete arguments.'});
    }
    executableToolCalls = executableToolCalls.filter(call=>!deferred.has(call.id));
  }

  state.taskState.reconcileOrphanFileDeliverableWriteVersions(deps.workspaceRoot);

  // A crash during a mutating batch must leave an explicit uncertainty marker.
  // Exclude the unpaired assistant call, raw arguments and generated command text.
  const pendingEffects = pendingEffectNames(executableToolCalls, currentTools,
    deps.agentSpawner && (call => deps.agentSpawner!.reserveAgentId(call)));
  if (pendingEffects.length) {
    const marker = await saveTaskCheckpoint(deps, 'running', resolveCheckpointUserGoal(state, userMessage),
      msgs.slice(0, beforeBatch), state, undefined, undefined, pendingEffects,
      pendingWriteTargets(deps.workspaceRoot, executableToolCalls));
    if (marker === 'failed') {
      msgs.length = beforeBatch;
      return pauseForCheckpointFailure(deps, args, 'before');
    }
  }
  deps.checkpointEngine?.setToolExecutionLock(true);
  deps.checkpointManager?.setPersistBlocked(true);
  let toolStats;
  try {
    toolStats = await executeToolCallsStreaming(deps, {
      editCheckpoint: currentTools.some(t => t.name === 'run_command')
        ? editCheckpoint(state.sessionGoalAnchor || userMessage, state.verificationPlanResolution, state.verificationState)
        : undefined,
      toolCalls: executableToolCalls,
      messages: msgs,
      logger,
      onStep,
      harnessAbortSignal: deps.abortSignal,
      taskState: state.taskState,
      repoContext: state.repoContext,
      chatFn,
      currentTools,
      completionFacts: CompletionFactsView.fromHarnessRunState(state),
      verificationOutputBuffer: state.verificationOutputBuffer,
      shellMandatoryConfirmDenials: state.shellMandatoryConfirmDenials,
    });
  } finally {
    deps.checkpointEngine?.setToolExecutionLock(false);
    deps.checkpointManager?.setPersistBlocked(false);
  }
  emitLightweightSnapshotBoundary({
    boundary: 'tool_batch_completed',
    detail: `${executableToolCalls.length} tool call(s)`,
  });
  const recordedOutcomes = recordToolOperationOutcomes(state.operationOutcomes, {
    toolCalls: executableToolCalls,
    messages: msgs,
    resultsById: toolStats.resultsById,
    failedSignatures: toolStats.failedSignatures,
    policyBlockedSignatures: toolStats.policyBlockedSignatures,
  });
  const workspaceMutatedRunCommandIds = new Set(
    toolStats.workspaceMutatedRunCommandIds,
  );
  // Require a fresh observation in this process. Restored outcomes, coordination
  // messages and failed or denied calls cannot satisfy the recovery check.
  const hadTargets = !!state.interruptedTargets?.length;
  // A concurrent shell mutation can invalidate an otherwise valid file read.
  if (state.interruptedTargets?.length && !workspaceMutatedRunCommandIds.size) {
    const before = state.interruptedTargets.length;
    const visible = new Map(msgs.slice(beforeBatch).flatMap(m =>
      m.role === 'tool' && m.toolCallId && m.toolResultMeta ? [[m.toolCallId, m.toolResultMeta] as const] : []));
    state.interruptedTargets = stillUninspected(deps.workspaceRoot, state.interruptedTargets, executableToolCalls,
      recordedOutcomes, {visible, versions:state.inspectedVersions ??= new Map()});
    // Show the next page only after progress. Repeated unrelated reads must not
    // create an unlimited loop of delivery reminders.
    if (state.interruptedTargets.length < before) state.deliveryCheckIssued = false;
    // The model has already read every outstanding output. Asking it to create a
    // file merely because the interrupted write has no receipt risks replaying it.
    if (!state.interruptedTargets.length && state.interruptedEffects?.length
        && state.interruptedEffects.every(isIntentCheckpointWriteTool)) {
      state.recoveredOutputsChecked = true;
    }
  }
  const checkedAgents = new Map(executableToolCalls.filter(tc => tc.name === CHECK_AGENT_TOOL_NAME)
    .map(tc => [tc.id, deps.agentSpawner?.takeCheckedOutcomes(tc.id, state.interruptedEffects) ?? []] as const));
  if (state.interruptedEffects?.length) {
    const remaining = outstandingEffects(state.interruptedEffects, currentTools, recordedOutcomes,
      workspaceMutatedRunCommandIds, hadTargets && !state.interruptedTargets?.length, executableToolCalls, checkedAgents);
    if (remaining.length < state.interruptedEffects.length) state.deliveryCheckIssued = false;
    state.interruptedEffects = remaining;
  }
  // Record lost replies after inspection. Nothing in the dispatch batch can
  // verify an uncertain effect, even if a read happens to finish first.
  for (const call of executableToolCalls) {
    const result = toolStats.resultsById?.get(call.id);
    const outcome = state.operationOutcomes?.getByToolCallId(call.id);
    const lost = result?.uncertain || (!result && deps.loopController.isAborted()
      && outcome?.disposition !== 'policy_block' && outcome?.disposition !== 'user_denied');
    if (!lost && call.name !== 'browser') continue;
    const marker = call.name === 'browser'
      ? browserFollowUp(call, result ?? (lost ? {success:false, output:'', uncertain:true} : undefined))
      : pendingEffectNames([call], currentTools, () => outcome?.receipt?.operationId ?? call.id)[0];
    if (marker) {
      state.interruptedEffects = [...new Set([...(state.interruptedEffects ?? []), marker])];
      if (isIntentCheckpointWriteTool(call.name)) {
        const targets = pendingWriteTargets(deps.workspaceRoot, [call]);
        state.interruptedTargets = [...new Set([...(state.interruptedTargets ?? []), ...targets])];
        state.recoveredOutputsChecked = false;
      }
      if (lost && needsManualReceipt(marker) && outcome?.disposition === 'execution_fail' && call.name !== TASK_TOOL_NAME) {
        state.operationOutcomes?.record({...outcome, status:'pending', receipt:{operationId:marker}});
      }
      state.deliveryCheckIssued = false;
    }
  }
  for (const outcome of recordedOutcomes) {
    if (!workspaceMutatedRunCommandIds.has(outcome.toolCallId)) continue;
    state.operationOutcomes?.record({ ...outcome, effect: 'local_change' });
  }
  // 普通模型工具轮直接更新当前 VerificationPlan 的逐命令证据。
  // 后台 start/running 不计入；只有真实 terminal 分类才能改变进度。
  const runCommandClassifications = new Map<string, RunCommandResultClassification>();
  const agentOutcomes: AgentTaskOutcome[] = [];
  for (const tc of executableToolCalls) {
    if (tc.name === CHECK_AGENT_TOOL_NAME) {
      for (const outcome of checkedAgents.get(tc.id) ?? []) {
        mergeAgentFileChanges(tc.id, outcome, state);
      }
    }
    if (tc.name !== TASK_TOOL_NAME) continue;
    const outcome = deps.agentSpawner?.takeOutcome(tc.id);
    if (!outcome) continue;
    if (outcome.observation) {
      state.workerObservation = {agentId: outcome.agentId, callId: tc.id, ...outcome.observation};
    }
    mergeAgentFileChanges(tc.id, outcome, state);
    agentOutcomes.push(outcome);
  }
  syncVerificationWorkspaceMutation(state.verificationState, state.taskState);
  const currentVerificationPlan = state.verificationPlanResolution.kind === 'resolved'
    ? state.verificationPlanResolution.plan
    : null;
  for (const outcome of agentOutcomes) {
    importAgentVerificationEvidence(outcome, state.verificationState, currentVerificationPlan);
  }
  for (const tc of executableToolCalls) {
    if (tc.name !== 'run_command') continue;
    const classified = toolStats.commandResults?.get(tc.id);
    if (!classified) continue;
    runCommandClassifications.set(tc.id, classified);

    if (currentVerificationPlan) {
      recordVerificationCommandResult(state.verificationState, {
        plan: currentVerificationPlan,
        result: classified,
        evidenceRef: tc.id,
        ...(toolStats.workspaceMutationVersionBeforeRunCommand[tc.id] !== undefined
          ? {
              mutationVersion:
                toolStats.workspaceMutationVersionBeforeRunCommand[tc.id],
            }
          : {}),
      });
    }

    if (classified.kind === 'background_failed'
      && state.verificationOutputBuffer) {
      const toolMsg = msgs.slice(beforeBatch).find(m => m.role === 'tool' && m.toolCallId === tc.id);
      const rawOutput = typeof toolMsg?.content === 'string' ? toolMsg.content : '';
      state.verificationOutputBuffer.recordFailed(classified.command, rawOutput);
    }
  }

  await resilienceRecordToolCalls(
    deps,
    executableToolCalls,
    new Set(toolStats.failedSignatures),
    state,
  );

  // cleanup/删除命令执行后，从 filesChanged 剔除已不存在的路径，避免下轮 Gate 要求重读
  state.taskState.reconcileMissingChangedFiles(deps.workspaceRoot);
  state.repoContext.reconcileMissingChangedFiles(deps.workspaceRoot);

  // Running the same check on a NEW workspace version is intentional.
  // Keep real failures in the ledger and final gate, without retry warnings.
  const repeatedFailures = scheduled ? [] : collectRepeatedFailures(
    executableToolCalls,
    toolStats.failedSignatures,
    state.failedToolCallSignatures,
  );
  if (repeatedFailures.length > 0) {
    injectToolFailureEscalation(
      msgs,
      `[System] Repeated failed tool call detected: ${repeatedFailures.join(', ')}. Do not retry the same tool with the same arguments. Change the path, parameters, command, or use a different tool; if blocked, explain the exact blocker and evidence.`,
      { preserveOnCompaction: true },
    );
  }

  // 用户中断早退：在 verification_failed checkpoint 之前先检查 isAborted。
  if (deps.loopController.isAborted()) {
    return {
      action: 'return',
      result: await handleHarnessStop(deps, {
        reason: deps.loopController.abortReason(),
        messages: msgs,
        chatFn,
        tools: currentTools,
        logger,
        onStep,
        streamFn,
        runtimeState: state,
      }),
    };
  }

  if (CompletionFactsView.fromHarnessRunState(state).verificationSignal().status === 'failed'
    || state.verificationState?.lastResult?.status === 'failed') {
    await resilienceSaveCheckpoint(deps, 'verification_failed', state);
  }

  const roundProgress = classifyToolRoundProgress({
    executableToolCalls,
    failedSignatures: toolStats.failedSignatures,
    policyBlockedSignatures: toolStats.policyBlockedSignatures,
    runCommandClassifications,
  });

  if (roundProgress === 'all_failed_or_blocked') {
    state.consecutiveToolFailures++;
    const failureCount = state.consecutiveToolFailures;

    if (failureCount >= CIRCUIT_BREAKER_THRESHOLD) {
      console.log(`[harness] 连续 ${failureCount} 轮工具全部失败，触发熔断`);
      deps.loopController.stop('circuit_breaker');
      const finalState = deps.loopController.getState();
      logger.loopStop('circuit_breaker', finalState.currentRound, finalState.totalToolCalls);
      state.completionStatus = 'failed';
      state.completionReason = 'circuit_breaker';
      await saveTaskCheckpoint(deps, 'failed', resolveCheckpointUserGoal(state, userMessage), msgs, state, 'circuit_breaker');
      recordTelemetrySummary(deps, 'circuit_breaker', state, {
        status: 'failed',
        reason: 'circuit_breaker',
      });

      onStep?.({
        type: 'final',
        iteration: finalState.currentRound,
        totalToolCalls: finalState.totalToolCalls,
        content: `${failureCount} consecutive rounds of tool calls failed, circuit breaker triggered.`,
        stopReason: 'circuit_breaker',
        completionStatus: 'failed',
        completionReason: 'circuit_breaker',
      });

      return {
        action: 'return',
        result: {
          content: `${failureCount} consecutive rounds of tool calls failed, circuit breaker triggered. The last errors have been logged; please check tool configuration or environment and retry.`,
          loopState: finalState,
          messages: [...msgs],
          log: logger.getEntries(),
          completionStatus: 'failed',
          completionReason: 'circuit_breaker',
        },
      };
    }

    if (failureCount >= STRONG_WARNING_FAILURE_THRESHOLD) {
      purgeEphemeralFailureRecoveryMessagesInPlace(msgs);
      injectEphemeralFailureRecovery(
        msgs,
        buildStrongFailureWarningMessage(failureCount),
        'strong',
      );
      console.log(`[harness] 连续 ${failureCount} 轮工具全部失败，注入强警告`);
    } else if (!scheduled &&
      failureCount >= FAILURE_EVIDENCE_THRESHOLD_START
      && failureCount <= FAILURE_EVIDENCE_THRESHOLD_END
    ) {
      purgeEphemeralFailureRecoveryMessagesInPlace(msgs, 'light');
      purgeEphemeralFailureRecoveryMessagesInPlace(msgs, 'evidence');
      const entries = collectFailureEvidenceEntries(msgs, state.verificationOutputBuffer);
      injectEphemeralFailureRecovery(
        msgs,
        buildFailureEvidencePackMessage(failureCount, entries),
        'evidence',
      );
      console.log(`[harness] 连续 ${failureCount} 轮工具全部失败，注入失败证据包`);
    }
  } else if (roundProgress === 'meaningful_progress') {
    state.consecutiveToolFailures = 0;
    state.stopHookContinuationCount = 0;
    purgeEphemeralFailureRecoveryMessagesInPlace(msgs);
    clearResolvedVerificationFailures(state.verificationOutputBuffer, runCommandClassifications);
  }
  // 只读空转（如读已有 src 模板）：不清零 consecutiveToolFailures，避免熔断永远达不到阈值。

  // Complete the durable receipt before another model call may start a new batch.
  const saved = await saveTaskCheckpoint(
    deps,
    'running',
    resolveCheckpointUserGoal(state, userMessage),
    msgs,
    state,
    undefined,
    'step_completed',
  );
  if (saved === 'failed' && pendingEffects.length) {
    return pauseForCheckpointFailure(deps, args, 'after');
  }

  onStep?.({
    type: 'context_usage',
    iteration: round,
    totalTokenUsage: buildTotalTokenUsageWithContext(msgs, currentTools, {
      lastInputTokens: deps.loopController.getState().lastInputTokens,
      lastOutputTokens: deps.loopController.getState().lastOutputTokens,
    }),
  });

  if (executableToolCalls.length > 0) {
    state.hadToolRoundThisRun = true;
  }

  // 工具轮后不在这里做标准召回。下一轮仍走关键词，除非话题切换或在问约定。

  const nextStop = deps.loopController.shouldContinue();
  if (nextStop) {
    return {
      action: 'return',
      result: await handleHarnessStop(deps, {
        reason: nextStop,
        messages: msgs,
        chatFn,
        tools: currentTools,
        logger,
        onStep,
        streamFn,
        runtimeState: state,
      }),
    };
  }

  state.maxOutputTokensRecoveryCount = 0;
  state.llmRetryCount = 0;
  state.emptyResponseRetryCount = 0;
  state.transition = 'tool_calls';

  return { action: 'continue' };
}

/** 连续工具失败阶梯 / 同参重复失败提示，直接写入 Harness 消息。 */
function injectToolFailureEscalation(
  msgs: HarnessRunState['messages'],
  content: string,
  options?: { ephemeralFailureRecovery?: EphemeralFailureRecoveryKind; preserveOnCompaction?: boolean },
): void {
  msgs.push({
    role: 'user',
    content,
    ...(options?.preserveOnCompaction ? { preserveOnCompaction: true } : {}),
    ...(options?.ephemeralFailureRecovery ? { ephemeralFailureRecovery: options.ephemeralFailureRecovery } : {}),
  });
}

function injectEphemeralFailureRecovery(
  msgs: HarnessRunState['messages'],
  content: string,
  kind: EphemeralFailureRecoveryKind,
): void {
  injectToolFailureEscalation(msgs, content, { ephemeralFailureRecovery: kind });
}
