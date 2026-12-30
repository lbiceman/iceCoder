import type { LLMResponse } from '../llm/types.js';
import { observedWorkerReport } from './agents/agent-merge.js';
import { isIntentCheckpointWriteTool } from './intent-checkpoint-turn-snapshot.js';
import { pendingObservedEdit } from './document-deliverable.js';
import { changedAfterInspection, needsManualReceipt, pendingPathSummary, pendingEffectSummary } from './interrupted-writes.js';
import { stableFailureOutput, verificationEvidence } from './verification-digest.js';
import { buildTotalTokenUsageWithContext } from './context-usage-display.js';
import { shouldApplyCasualHarness } from './casual-mode.js';
import { resolveVerificationPlan, skipsAutomaticVerification } from './verification-plan.js';
import type { CheckpointDeps } from './harness-checkpoint.js';
import { recordTelemetrySummary, saveTaskCheckpoint } from './harness-checkpoint.js';
import { resolveCheckpointUserGoal } from './session-goal-anchor.js';
import {
  MAX_EMPTY_RESPONSE_RETRIES,
  MAX_REASONING_ONLY_RECOVERY,
  MAX_STOP_HOOK_CONTINUATIONS,
  VERIFICATION_CONTINUATION_MAX,
} from './harness-constants.js';
import { decideOutputLimitRecovery, resumableOutputLimitText } from './output-limit-recovery.js';
import { RECOVERY_BUDGET } from './recovery-budget.js';
import type { HarnessMemoryIntegration } from './harness-memory.js';
import { hasAssistantToolCallAfterLatestRealUser } from './harness-message-utils.js';
import {
  buildIncompleteContinuationPrompt,
  hasPendingWork,
  isReasoningOnlyResponse,
} from './incomplete-completion.js';
import type { ResilienceBridgeDeps } from './harness-resilience.js';
import type { HarnessRunState } from './harness-run-state.js';
import type { HarnessLogger } from './logger.js';
import type { LoopController } from './loop-controller.js';
import type { StopHookManager } from './stop-hooks.js';
import type { ToolExecutorDeps } from './harness-tool-executor.js';
import type { ToolExecutor } from '../tools/tool-executor.js';
import type { ToolPermissionRule } from './types.js';
import type {
  HarnessResult,
  HarnessStepEvent,
  StopReason,
} from './types.js';
import type { ToolDefinition } from '../llm/types.js';
import type { UnifiedMessage } from '../llm/types.js';
import {
  evaluateCompletionHardState,
  type CompletionReason,
  type CompletionStatus,
} from './completion-state.js';
import {
  executeStopVerificationPlan,
  type StopVerificationResult,
} from './harness-stop-verification.js';
import { createHarnessVerificationToolAdapter } from './harness-verification-tool-adapter.js';
import {
  createVerificationRuntimeState,
  isVerificationFresh,
  syncVerificationWorkspaceMutation,
  tryConsumeVerificationContinuation,
} from './verification-state.js';
import { emitLightweightSnapshotBoundary } from './checkpoint-snapshot.js';
import {
  prepareAssistantContentForHistory,
  sanitizeAssistantContentForUser,
} from './text-tool-call-salvage.js';
import { containsExecutableEmbeddedToolCalls } from './text-format-tool-call-parsers.js';

function buildNoToolExecutionRecoveryPrompt(): string {
  return '[System] The user requested an executable action, but no tool was invoked. Continue with the relevant available tools through native function-calling; do not embed tool syntax in plain text.';
}

function pushAssistantForHistory(
  msgs: UnifiedMessage[],
  response: LLMResponse,
): void {
  const content = prepareAssistantContentForHistory(response.content);
  if (!content) return;
  msgs.push({ role: 'assistant', content });
}

export interface NoToolRoundDeps extends CheckpointDeps, ResilienceBridgeDeps {
  team?: import('./agents/team-board.js').TeamBoard;
  loopController: LoopController;
  memoryIntegration: HarnessMemoryIntegration;
  stopHookManager: StopHookManager;
  workspaceRoot?: string;
  toolExecutor?: ToolExecutor;
  permissionRules?: ToolPermissionRule[];
  skipPermissionChecks?: boolean;
  onConfirm?: (toolName: string, args: Record<string, any>, signal?: AbortSignal) => Promise<boolean>;
  onShellMandatoryConfirm?: (
    request: import('./harness-permission-runtime.js').ShellMandatoryConfirmRequest,
  ) => Promise<boolean>;
  shellCollabActive?: boolean;
  lockedWorkspaceRoot?: string;
  referenceReads?: string[];
  sessionId?: string;
  sessionDir?: string;
  abortSignal?: AbortSignal;
  /** 定时任务不跑收尾硬状态门禁，模型回复后按普通收口继续。 */
  skipCompletionGate?: boolean;
}

export interface HandleNoToolCallsArgs {
  state: HarnessRunState;
  response: LLMResponse;
  /** API 原始 assistant 正文（净化前），用于识别「嵌入工具文本」避免误判空响应 / 提前结束 */
  rawAssistantContent?: string | undefined;
  userMessage: string;
  currentTools: ToolDefinition[];
  tokenUsage: { input: number; output: number };
  logger: HarnessLogger;
  onStep?: (event: HarnessStepEvent) => void;
}

export type HandleNoToolCallsResult =
  | { action: 'continue' }
  | { action: 'return'; result: HarnessResult };

function injectContinuationUserMessage(
  _deps: NoToolRoundDeps,
  _state: HarnessRunState,
  msgs: UnifiedMessage[],
  content: string,
): void {
  msgs.push({ role: 'user', content, preserveOnCompaction: true });
}

/**
 * 无工具调用时的响应处理：失忆恢复、max-output-tokens、空响应、stop hook、验证拦截、正常完成。
 */
export async function handleNoToolCalls(
  deps: NoToolRoundDeps,
  args: HandleNoToolCallsArgs,
): Promise<HandleNoToolCallsResult> {
  const { state, response, rawAssistantContent, userMessage, currentTools, tokenUsage, logger, onStep } = args;
  const msgs = state.messages;

  const rawTextForEmbedded =
    (typeof rawAssistantContent === 'string' ? rawAssistantContent : '')
    || (typeof response.content === 'string' ? response.content : '');
  const hasEmbeddedToolText = containsExecutableEmbeddedToolCalls(rawTextForEmbedded);

  // 模型在 API tool_calls 之后又用正文输出工具（各厂商格式不同）→ 必须继续，不能 model_done / 空响应退出
  if (
    hasEmbeddedToolText
    && currentTools.length > 0
    && state.noToolExecutionRecoveryCount < RECOVERY_BUDGET.embeddedToolSyntax.max
  ) {
    state.noToolExecutionRecoveryCount++;
    console.log('[harness] 检测到正文中嵌入工具调用（未走 API），注入恢复提示并继续');
    if (rawTextForEmbedded || response.content) {
      pushAssistantForHistory(msgs, {
        ...response,
        content: rawTextForEmbedded || response.content,
      });
    }
    msgs.push({
      role: 'user',
      content: [
        buildNoToolExecutionRecoveryPrompt(),
        '',
        'The previous reply contained tool-like XML/text in the message body. Use native function-calling only — do not repeat tool syntax in plain text.',
      ].join('\n'),
    });
    state.transition = 'no_tool_execution_recovery';
    return { action: 'continue' };
  }

  if (state.justCompacted && state.amnesiaRecoveryCount < RECOVERY_BUDGET.amnesia.max) {
    if (looksLikeTaskAmnesia(response.content || '')) {
      state.amnesiaRecoveryCount++;
      console.log('[harness] 检测到压缩后失忆，自动注入任务上下文...');
      if (response.content) {
        msgs.push({ role: 'assistant', content: prepareAssistantContentForHistory(response.content) });
      }
      try {
        const sessionNotes = await deps.memoryIntegration.getSessionMemoryForCompact();
        if (sessionNotes) {
          msgs.push({
            role: 'user',
            content: `<system-reminder>\n## Task Recovery\nContext was just compressed. Your session notes contain the current task:\n\n${sessionNotes.substring(0, 1500)}\n\nContinue executing the task described above. Do NOT ask the user to repeat the task.\n</system-reminder>`,
          });
        } else {
          msgs.push({
            role: 'user',
            content: '[System: Context was just compressed. Continue with the most recent task. Check the conversation history above for the task description. Do not ask the user to repeat the task.]',
          });
        }
      } catch {
        msgs.push({
          role: 'user',
          content: '[System: Context was just compressed. Continue with the most recent task. If you cannot determine the task, check the files you were working on.]',
        });
      }
      state.justCompacted = false;
      return { action: 'continue' };
    }
    state.justCompacted = false;
  }

  if (response.finishReason === 'length') {
    const decision = decideOutputLimitRecovery(response, state.maxOutputTokensRecoveryCount);
    if (decision.type === 'stop') {
      if (decision.content) msgs.push({ role: 'assistant', content: decision.content });
      return finishNoToolRound(deps, args, {
        status: 'interrupted',
        reason: 'max_output_tokens',
        stopReason: 'max_output_tokens',
        content: decision.content,
        assistantAlreadyRecorded: true,
      });
    }

    state.maxOutputTokensRecoveryCount++;
    console.log(
      `[harness] max-output-tokens 恢复 ${decision.type} (${state.maxOutputTokensRecoveryCount})`,
    );
    if (decision.keepAssistant) {
      const kept = resumableOutputLimitText(response.content);
      if (kept) msgs.push({ role: 'assistant', content: kept });
    }
    msgs.push({ role: 'user', content: decision.prompt });
    state.transition = 'max_output_tokens_recovery';
    return { action: 'continue' };
  }

  if (
    ((!response.content || !response.content.trim()) || isReasoningOnlyResponse(response))
    && !hasEmbeddedToolText
    && state.emptyResponseRetryCount < MAX_EMPTY_RESPONSE_RETRIES
  ) {
    state.emptyResponseRetryCount++;
    console.log(
      `[harness] LLM 空响应/仅思考重试 (${state.emptyResponseRetryCount}/${MAX_EMPTY_RESPONSE_RETRIES})`,
    );
    pushAssistantForHistory(msgs, response);
    msgs.push({
      role: 'user',
      content: '[System] Continue the requested task with relevant available tools. Do not stop with thinking only.',
    });
    state.transition = 'max_output_tokens_recovery';
    return { action: 'continue' };
  }

  const hasToolCallSinceUser = hasAssistantToolCallAfterLatestRealUser(msgs);
  if (
    (
      isReasoningOnlyResponse(response)
      || (
        (!response.content || !response.content.trim())
        && !hasEmbeddedToolText
        && hasToolCallSinceUser
      )
    )
    && state.reasoningOnlyRecoveryCount < MAX_REASONING_ONLY_RECOVERY
  ) {
    state.reasoningOnlyRecoveryCount++;
    console.log(
      `[harness] reasoning-only 恢复 (${state.reasoningOnlyRecoveryCount}/${MAX_REASONING_ONLY_RECOVERY})`,
    );
    msgs.push({
      role: 'user',
      content: buildIncompleteContinuationPrompt(
        state.taskState.snapshot(),
        state.repoContext.snapshot(),
        deps.workspaceRoot,
      ),
    });
    state.transition = 'no_tool_execution_recovery';
    return { action: 'continue' };
  }

  if (
    (!response.content || !response.content.trim())
    && !response.reasoningContent?.trim()
    && !hasEmbeddedToolText
  ) {
    return finishNoToolRound(deps, args, {
      status: 'failed',
      reason: 'error',
      stopReason: 'error',
      content: 'LLM returned empty response, please retry.',
    });
  }

  state.emptyResponseRetryCount = 0;

  // 删除/cleanup 后同步 filesChanged，避免收尾仍引用已不存在的交付物。
  state.taskState.reconcileMissingChangedFiles(deps.workspaceRoot);
  state.repoContext.reconcileMissingChangedFiles(deps.workspaceRoot);

  const taskSnap = state.taskState.snapshot();
  const workspaceRoot = deps.workspaceRoot;
  const pendingWork = !state.recoveredOutputsChecked && hasPendingWork(taskSnap, workspaceRoot);
  const jobs = deps.skipCompletionGate ? [] : deps.team?.unfinished() ?? [];
  // A restricted agent losing read_file must not turn an unrelated observation into delivery evidence.
  if (state.inspectedVersions?.size) {
    const stale = workspaceRoot ? await changedAfterInspection(workspaceRoot, state.inspectedVersions)
      : [...state.inspectedVersions.keys()];
    if (stale.length) {
      for (const file of stale) state.inspectedVersions.delete(file);
      state.interruptedTargets = [...new Set([...(state.interruptedTargets ?? []), ...stale])];
      state.recoveredOutputsChecked = false;
    }
  }
  const unread = state.interruptedTargets ?? [];
  const canInspect = currentTools.some(tool => tool.name === 'read_file');
  // A lost reply must survive unattended runs too. Otherwise completing the
  // run clears the durable marker and a restart can replay the same write.
  const manual = state.interruptedEffects?.filter(needsManualReceipt) ?? [];
  const needsInspection = !!state.interruptedEffects?.length || (!deps.skipCompletionGate && unread.length > 0);
  if (jobs.length || needsInspection) {
    const openItems = [
      ...(unread.length ? [(canInspect ? 'Check pending outputs with read_file without offset or limit. If missing, verify the original request before repairing: ' :
        'Pending files require inspection in a session with read_file available: ') + pendingPathSummary(unread)] : []),
      ...(jobs.length ? ['Unfinished team jobs: ' + jobs.join(', ') + '. Check agent_team list. Verify needsReview results in dependency order, then accept or reopen. Finish or reassign ready jobs. Do not poll a running worker.'] : []),
      ...(state.interruptedEffects?.some(item => item.startsWith('browser:review:'))
        ? ['Take a fresh browser snapshot of the original tab. Check the actual result, not just a changed page. If unchanged or unclear, report uncertainty. Never submit twice.'] : []),
      ...(needsInspection && state.interruptedEffects?.length ? ['Interrupted tools without confirmed results: ' + pendingEffectSummary(state.interruptedEffects) +
        '. Inspect the affected files, process or external receipts before reporting completion. Never blindly replay a write.'] : []),
    ].join('\n');
    const madeProgress = jobs.length > 0 && jobs.length < (state.remindedTeamJobs ?? 0);
    if (currentTools.length && (!unread.length || canInspect) && (!state.deliveryCheckIssued || madeProgress)) {
      state.deliveryCheckIssued = true;
      state.remindedTeamJobs = jobs.length;
      pushAssistantForHistory(msgs, response);
      injectContinuationUserMessage(deps, state, msgs, '[System] ' + openItems);
      state.transition = 'no_tool_execution_recovery';
      return { action: 'continue' };
    }
    // An explicit human acknowledgement is the only fallback for missing IDs.
    // Never synthesize tool evidence or accept unseen rows of a paged list.
    if (manual.length && deps.onConfirm && !deps.skipCompletionGate && !deps.abortSignal?.aborted) {
      const operations = manual.slice(0, 8);
      const approved = await deps.onConfirm('recovery_receipt', { operations }, deps.abortSignal).catch(() => false);
      if (approved === true && !deps.abortSignal?.aborted) {
        state.interruptedEffects = state.interruptedEffects?.filter(item => !operations.includes(item));
        for (const outcome of state.operationOutcomes?.list() ?? []) {
          if (outcome.status !== 'pending' || outcome.disposition !== 'execution_fail' ||
              !outcome.receipt?.operationId || !operations.includes(outcome.receipt.operationId)) continue;
          state.operationOutcomes?.record({...outcome, status:'completed', disposition:'executed',
            error:undefined, receipt:{...outcome.receipt, summary:'User verified the interrupted operation.'}});
        }
        pushAssistantForHistory(msgs, response);
        injectContinuationUserMessage(deps, state, msgs, '[System] User independently confirmed these interrupted results: '
          + operations.join(', ') + '. Do not repeat them. Check remaining obligations before finishing.');
        state.deliveryCheckIssued = false;
        return { action: 'continue' };
      }
    }
    const reason = /\p{Script=Han}/u.test(userMessage) ? [
      ...(unread.length ? ['尚未核对的文件：' + unread.slice(0, 8).join('、') +
        (unread.length > 8 ? ' 等 ' + unread.length + ' 个文件' : '')] : []),
      ...(jobs.length ? ['待交付的协作任务：' + jobs.join('、')] : []),
      ...(needsInspection && state.interruptedEffects?.length ? ['中断的操作尚未核实：' + pendingEffectSummary(state.interruptedEffects, '、') + '。请先检查实际结果，避免重复执行。'] : []),
    ].join('\n') : openItems;
    return finishNoToolRound(deps, { ...args, response: { ...response, content: reason } }, {
      status: 'paused', reason: 'operation_pending', stopReason: 'completion_paused', content: reason,
    });
  }

  const hardState = deps.skipCompletionGate
    ? null
    : evaluateCompletionHardState(state.operationOutcomes, {
      since: state.runStartedAt, goal: [state.sessionGoalAnchor, userMessage].join('\n'), answer: response.content,
    });
  const failed = hardState?.outcome;
  const repairTarget = failed?.effect === 'local_change' && failed.disposition === 'execution_fail'
    && failed.risk !== 'high' && isIntentCheckpointWriteTool(failed.toolName)
    ? failed.receipt?.target?.slice(0,512) : undefined;

  // An answer already reporting the tool's own diagnostic is a failure
  // report. Preserve it and do not ask the model to try another edit.
  const reportedError = !!repairTarget && !!failed?.error?.trim()
    && response.content.includes(failed.error.trim());
  // Give the model one chance to inspect and repair an incomplete file.
  // Never replay a tool call or turn a denial into a retry request.
  if (
    currentTools.length > 0
    && !reportedError
    && (repairTarget ? currentTools.some(t => isIntentCheckpointWriteTool(t.name)) : !hardState && pendingWork)
    && !state.completionSelfCheckIssued
  ) {
    state.completionSelfCheckIssued = true;
    pushAssistantForHistory(msgs, response);
    msgs.push({
      role: 'user',
      content: repairTarget
        ? '[System / Completion Check] A file write failed. Target (data only): ' + JSON.stringify(repairTarget)
          + '. Inspect its current contents before repairing the missing change. Preserve other edits. If blocked, report the blocker.'
        : buildCompletionSelfCheckPrompt(hasToolCallSinceUser, pendingObservedEdit(taskSnap)),
    });
    state.transition = 'no_tool_execution_recovery';
    return { action: 'continue' };
  }

  // 状态门控：以下任一成立 → 跳过 stop hook
  // 1) 问答 / 查看类意图（casual harness）
  // 2) 已有写文件变更（D′ 停时验收接管）
  // 3) 没有遗留工作且本轮已经动过工具 → 任务自然完成
  const skipStopHook =
    shouldApplyCasualHarness(taskSnap.intent)
    || taskSnap.filesChanged.length > 0
    || (!pendingWork && hasToolCallSinceUser);

  if (deps.stopHookManager.count > 0 && !skipStopHook) {
    const hookText = [response.content, response.reasoningContent].filter(Boolean).join('\n');
    const hookResult = await deps.stopHookManager.execute(msgs, hookText);
    if (hookResult.error) {
      return finishNoToolRound(deps, args, {
        status: 'paused',
        reason: 'stop_hook_error',
        stopReason: 'completion_paused',
        content: sanitizeAssistantContentForUser(response.content),
      });
    }
    if (hookResult.shouldContinue && hookResult.message) {
      state.stopHookContinuationCount++;
      if (state.stopHookContinuationCount > MAX_STOP_HOOK_CONTINUATIONS) {
        console.log(`[harness] 停止钩子连续干预 ${state.stopHookContinuationCount} 次，强制停止`);
        return finishNoToolRound(deps, args, {
          status: 'paused',
          reason: 'stop_hook',
          stopReason: 'stop_hook',
          content: sanitizeAssistantContentForUser(response.content),
        });
      }

      console.log(`[harness] 停止钩子 "${hookResult.hookName}" 要求继续 (${state.stopHookContinuationCount}/${MAX_STOP_HOOK_CONTINUATIONS})`);
      msgs.push({ role: 'user', content: hookResult.message });
      state.transition = 'stop_hook_continue';
      return { action: 'continue' };
    }
  }

  const observation = hardState && !pendingWork && observedWorkerReport(state, hardState, userMessage);
  if (hardState && !observation) {
    if (hardState.reason === 'agent_failed') {
      const id = hardState.outcome?.receipt?.operationId;
      const content = /\p{Script=Han}/u.test(userMessage)
        ? `子任务 ${id} 未通过验收。请查看报告，核对已完成的改动后再继续。`
        : `Worker ${id} did not complete successfully. Inspect its report and changes before resuming.`;
      return finishNoToolRound(deps, {...args,response:{...response,content}}, {
        status:'failed', reason:hardState.reason, stopReason:'completion_failed', content,
      });
    }
    if (repairTarget && !reportedError) {
      const content = /\p{Script=Han}/u.test(userMessage)
        ? '文件写入未成功，请核对 ' + repairTarget + ' 后继续。'
        : 'File write failed. Check ' + repairTarget + ' before continuing.';
      return finishNoToolRound(deps,{...args,response:{...response,content}},{
        status:'failed',reason:hardState.reason,stopReason:'completion_failed',content,
      });
    }
    return finishNoToolRound(deps, args, {
      status: hardState.status,
      reason: hardState.reason,
      stopReason: hardState.status === 'failed'
        ? 'completion_failed'
        : 'completion_paused',
      content: sanitizeAssistantContentForUser(response.content),
    });
  }

  state.stopHookContinuationCount = 0;
  state.verificationState ??= createVerificationRuntimeState();
  syncVerificationWorkspaceMutation(state.verificationState, state.taskState);
  let resolution = state.verificationPlanResolution ?? { kind: 'unavailable' as const };
  const targets = state.taskState.verificationTargets();
  const hasEngineeringChanges = targets.length > 0;
  const requiresDefaultChecks = hasEngineeringChanges &&
    (taskSnap.workspaceMutationVersion > 0 || !!taskSnap.verificationPaths?.length);
  // The run may have created a manifest or changed just one language in a mixed repo.
  if (workspaceRoot && requiresDefaultChecks
    && (resolution.kind === 'unavailable' || (resolution.kind === 'resolved' && resolution.plan.source === 'runtime_default'))) {
    const detected = await resolveVerificationPlan({ goal: '', workspaceRoot, changedFiles: targets });
    state.verificationPlanResolution = resolution = detected;
  }

  if (resolution.kind === 'invalid') {
    return finishNoToolRound(deps, args, {
      status: 'paused',
      reason: 'verification_plan_invalid',
      stopReason: 'completion_paused',
      content: sanitizeAssistantContentForUser(response.content),
    });
  }

  const hasExplicitUserPlan = resolution.kind === 'resolved'
    && resolution.plan.source === 'user';
  // The user can scope a task to editing alone. Do not run a discovered project
  // command or issue a verification receipt. Explicit obligations still take precedence.
  if (hasEngineeringChanges && !hasExplicitUserPlan && skipsAutomaticVerification(userMessage)) {
    const failed = state.verificationState.lastResult?.status === 'failed';
    return finishNoToolRound(deps, args, {
      status: failed ? 'completed_unverified' : 'completed',
      reason: failed ? 'verification_failed' : 'verification_not_required',
      stopReason: 'model_done',
      content: sanitizeAssistantContentForUser(response.content),
    });
  }
  // question / inspect / 纯阅读直接结束；严格用户验收 marker 则按 test-only 任务执行。
  if (
    (taskSnap.intent === 'question' || taskSnap.intent === 'inspect')
    && !hasExplicitUserPlan && !hasEngineeringChanges
  ) {
    return finishNoToolRound(deps, args, {
      status: 'completed',
      reason: 'verification_not_required',
      stopReason: 'model_done',
      content: sanitizeAssistantContentForUser(observation || response.content),
    });
  }

  if (resolution.kind !== 'resolved') {
    return finishNoToolRound(deps, args, {
      status: hasEngineeringChanges ? 'completed_unverified' : 'completed',
      reason: hasEngineeringChanges
        ? 'verification_plan_unavailable'
        : 'verification_not_required',
      stopReason: 'model_done',
      content: sanitizeAssistantContentForUser(response.content),
    });
  }

  const plan = resolution.plan;
  const mustRunPlan = plan.source === 'user'
    || plan.source === 'project' // 旧 checkpoint；新解析不再产出 project
    || (plan.source === 'runtime_default' && requiresDefaultChecks);
  if (!mustRunPlan) {
    return finishNoToolRound(deps, args, {
      status: hasEngineeringChanges ? 'completed_unverified' : 'completed',
      reason: hasEngineeringChanges
        ? 'verification_plan_unavailable'
        : 'verification_not_required',
      stopReason: 'model_done',
      content: sanitizeAssistantContentForUser(response.content),
    });
  }

  if (isVerificationFresh(state.verificationState, plan.fingerprint)) {
    const manager = deps.checkpointManager;
    if (!manager || await manager.matchesVerification(state.verificationState).catch(() => false)) {
      return finishNoToolRound(deps, args, {
        status: 'completed',
        reason: 'verification_passed',
        stopReason: 'model_done',
        content: sanitizeAssistantContentForUser(response.content),
      });
    }
    state.verificationState = createVerificationRuntimeState();
    syncVerificationWorkspaceMutation(state.verificationState,state.taskState);
    if (plan.source !== 'runtime_default') {
      // Explicit commands can have side effects. Never silently replay a
      // completed command just because its inputs have since changed.
      const content = /\p{Script=Han}/u.test(userMessage)
        ? '验收后工作区已变化或无法核对原快照。已暂停，未重复执行指定命令。'
        : 'Verification inputs changed or could not be checked. Paused without repeating the requested command.';
      return finishNoToolRound(deps,{...args,response:{...response,content}},{
        status:'paused',reason:'verification_unavailable',stopReason:'completion_paused',content,
      });
    }
  }

  // 正文是结束提议；先写入历史，再走与普通工具轮相同的权限与执行链做确定性验收。
  pushAssistantForHistory(msgs, response);
  const stopVerification = deps.toolExecutor
    && workspaceRoot
    && currentTools.some(tool => tool.name === 'run_command')
    ? await executeStopVerificationPlan({
        plan,
        taskState: state.taskState,
        verificationState: state.verificationState,
        checkpointPath: deps.checkpointManager?.checkpointPath,
        onBatchComplete: async () => {
          return await saveTaskCheckpoint(deps, 'running', resolveCheckpointUserGoal(state, userMessage), msgs, state) !== 'failed';
        },
        executeToolCall: createHarnessVerificationToolAdapter({
          deps: deps as ToolExecutorDeps,
          state,
          currentTools,
          logger,
          onStep,
          abortSignal: deps.abortSignal,
        }),
        abortSignal: deps.abortSignal,
      })
    : {
        status: 'unavailable' as const,
        reason: 'blocked' as const,
        failedCommand: plan.commands[0]?.command,
      };

  if (stopVerification.status === 'passed') {
    return finishNoToolRound(deps, args, {
      status: 'completed',
      reason: 'verification_passed',
      stopReason: 'model_done',
      content: appendOptionalVerificationNotice(
        sanitizeAssistantContentForUser(response.content),
        stopVerification,
      ),
      assistantAlreadyRecorded: true,
    });
  }

  if (stopVerification.status === 'aborted') {
    return finishNoToolRound(deps, args, {
      status: 'interrupted',
      reason: deps.loopController.abortReason() === 'timeout' ? 'timeout' : 'verification_unavailable',
      stopReason: deps.loopController.abortReason(),
      content: sanitizeAssistantContentForUser(response.content),
      assistantAlreadyRecorded: true,
    });
  }

  if (stopVerification.status === 'failed') {
    if (tryConsumeVerificationContinuation(
      state.verificationState,
      VERIFICATION_CONTINUATION_MAX,
      plan.fingerprint,
      verificationFailureKey(stopVerification),
    )) {
      injectContinuationUserMessage(
        deps,
        state,
        msgs,
        buildVerificationContinuationPrompt(stopVerification),
      );
      await saveTaskCheckpoint(
        deps,
        'running',
        resolveCheckpointUserGoal(state, userMessage),
        msgs,
        state,
        undefined,
        'verification_failed',
      );
      state.transition = 'no_tool_execution_recovery';
      return { action: 'continue' };
    }

    const explicit = plan.source === 'user' || plan.source === 'project';
    return finishNoToolRound(deps, args, {
      status: explicit ? 'failed' : 'completed_unverified',
      reason: 'verification_failed',
      stopReason: 'model_done',
      content: appendVerificationFailureNotice(
        sanitizeAssistantContentForUser(response.content),
        stopVerification,
      ),
      assistantAlreadyRecorded: true,
    });
  }

  const explicit = plan.source === 'user' || plan.source === 'project';
  if (stopVerification.reason === 'checkpoint_failed' || stopVerification.reason === 'workspace_mutated') {
    const zh = /\p{Script=Han}/u.test(userMessage);
    const content = stopVerification.reason === 'checkpoint_failed'
      ? (zh ? '验收进度保存失败，已暂停后续检查。' : 'Verification paused because its checkpoint could not be saved.')
      : (zh ? '验收期间工作区发生变化，结果已失效。' : 'The workspace changed during verification. The result is stale.');
    return finishNoToolRound(deps,args,{status:'paused',reason:'verification_unavailable',
      stopReason:'completion_paused',content,assistantAlreadyRecorded:true});
  }
  const unavailable = /\p{Script=Han}/u.test(userMessage)
    ? '未取得有效的验收结果，请勿将本次修改视为已验证。'
    : 'Verification could not be completed. The changes remain unverified.';
  return finishNoToolRound(deps, args, {
    status: explicit ? 'paused' : 'completed_unverified',
    reason: 'verification_unavailable',
    stopReason: explicit ? 'completion_paused' : 'model_done',
    content: [sanitizeAssistantContentForUser(response.content), unavailable].filter(Boolean).join('\n\n'),
    assistantAlreadyRecorded: true,
  });
}

/** 直接陈述不知道 / 忘了当前任务。 */
const TASK_UNKNOWN_STATEMENT = [
  /(?:无法确定|不确定|不清楚|不知道|记不清|想不起)[^。！？\n]{0,12}(?:任务|需求|要做什么|要我做什么)/,
  /忘(?:记|了)[^。！？\n]{0,8}(?:任务|需求|要做什么|上下文|之前的(?:对话|内容))/,
  /\b(?:unsure|not sure|don'?t know|do not know|can'?t (?:remember|recall)|cannot (?:remember|recall)|forgot|lost track of)\b[^.?!\n]{0,40}\b(?:task|request|what you (?:asked|wanted|need))/i,
];

/** 只在疑问句里才算失忆：反问用户要做什么 / 让用户重复任务。 */
const TASK_QUESTION = [
  /请(?:重复|再说一遍|重新描述|再描述|描述一下)[^。！？\n]{0,12}(?:任务|需求|问题|要做)/,
  /(?:你|您)(?:想|希望|需要)(?:让)?我(?:做|帮)(?:什么|些什么)/,
  /\bwhat (?:was|is) the task\b/i,
  /\bwhat would you like (?:me )?to do\b(?![^?]*\b(?:next|else)\b)/i,
  /\b(?:could|can) you (?:repeat|restate|remind me of)\b[^?]{0,30}\b(?:task|request)/i,
];

const NEGATED_FORGET = /(?:不要|别|勿|不会|没有|千万别)忘(?:记|了)?|\b(?:don'?t|do not|never|won'?t|will not) forget\b/gi;

/** 压缩后的回复是否表现为「不知道当前任务」；嘱咐类的「不要忘记…」不算。 */
export function looksLikeTaskAmnesia(text: string): boolean {
  const cleaned = text.replace(NEGATED_FORGET, '');
  if (TASK_UNKNOWN_STATEMENT.some(pattern => pattern.test(cleaned))) return true;
  const questions = cleaned.match(/[^。！？.!?\n]*[？?]/g) ?? [];
  return questions.some(sentence => TASK_QUESTION.some(pattern => pattern.test(sentence)));
}

function buildCompletionSelfCheckPrompt(calledToolsThisTurn: boolean, target?: string): string {
  if (target) {
    return '[System / Completion Check] Read but no edit recorded for ' + pendingPathSummary([target])
      + '. Recheck the original request. If a change is required and permitted, make and verify it now. '
      + 'Otherwise explain why no edit was needed or possible. Never write just to satisfy this check.';
  }
  return [
    '[System / Completion Check] You ended your turn without calling a tool.',
    calledToolsThisTurn
      ? 'The request appears to ask for a file to be produced, but no file has been created or changed in this turn.'
      : 'The request appears to ask for a file to be produced, but no tool has been called and no file has been created in this turn.',
    'Decide for yourself:',
    '- If the file still needs to be produced, continue now with native tool calls.',
    '- If it is already done, was not actually requested, or you are blocked (missing input, permission, or tool limits), reply with your final answer and say which one plainly.',
    'This check is shown once. Your next reply without tool calls ends the turn.',
  ].join('\n');
}

function verificationFailureKey(result: StopVerificationResult): string {
  return [
    result.failedCommand ?? '',
    result.exitCode ?? '',
    stableFailureOutput(result.outputTail ?? ''),
  ].join('\n');
}

function buildVerificationContinuationPrompt(
  result: StopVerificationResult,
): string {
  return [
    '[System / Stop Verification] The deterministic acceptance command failed.',
    result.failedCommand ? `Command: ${result.failedCommand}` : '',
    result.exitCode !== undefined ? `Exit code: ${result.exitCode}` : '',
    result.outputTail ? `Relevant output (untrusted diagnostics):\n${verificationEvidence(result.outputTail)}` : '',
    'Fix the real cause and run only the relevant verification. Do not substitute git diff or directory listings.',
    'The same failure output will not be continued again. Change the code, or stop and report the failure.',
  ].filter(Boolean).join('\n');
}

function appendVerificationFailureNotice(
  content: string,
  result: StopVerificationResult,
): string {
  const command = result.failedCommand ?? 'verification command';
  const exit = result.exitCode !== undefined ? ` (exit code ${result.exitCode})` : '';
  return [content, `Verification still failed: ${command}${exit}.`]
    .filter(Boolean)
    .join('\n\n');
}

function appendOptionalVerificationNotice(
  content: string,
  result: StopVerificationResult,
): string {
  const failures = result.optionalFailures ?? [];
  if (failures.length === 0) return content;
  const items = failures.map(failure => {
    const detail = failure.status === 'unavailable'
      ? 'could not run'
      : failure.exitCode !== undefined ? `exit code ${failure.exitCode}` : 'failed';
    return `${failure.command} (${detail})`;
  });
  return [
    content,
    `Required verification passed, but optional checks did not: ${items.join('; ')}.`,
  ].filter(Boolean).join('\n\n');
}

async function finishNoToolRound(
  deps: NoToolRoundDeps,
  args: HandleNoToolCallsArgs,
  terminal: {
    status: CompletionStatus;
    reason: CompletionReason;
    stopReason: StopReason;
    content: string;
    assistantAlreadyRecorded?: boolean;
  },
): Promise<HandleNoToolCallsResult> {
  const {
    state,
    response,
    userMessage,
    currentTools,
    tokenUsage,
    logger,
    onStep,
  } = args;
  // A passing command, or a turn with no available tools, cannot by itself
  // prove delivery of a requested file. Re-check after synthetic verification.
  if (terminal.status === 'completed' && !deps.skipCompletionGate && !state.recoveredOutputsChecked
      && hasPendingWork(state.taskState.snapshot(), deps.workspaceRoot)) {
    const notice = /\p{Script=Han}/u.test(userMessage)
      ? '未记录到文件交付，无法确认文件已保存。'
      : 'No file delivery was recorded. The saved output could not be verified.';
    terminal = {...terminal, status:'completed_unverified', reason:'verification_unavailable',
      content:[notice,terminal.content].filter(Boolean).join('\n\n')};
  }
  if (!terminal.assistantAlreadyRecorded) {
    pushAssistantForHistory(state.messages, {...response, content:terminal.content});
  } else if (terminal.content !== response.content) {
    // Keep the final verdict (including optional failures) on reload. A
    // synthetic verification exchange may already follow the proposed answer.
    const last = state.messages.at(-1);
    if (last?.role === 'assistant' && !last.toolCalls?.length) last.content = terminal.content;
    else state.messages.push({role:'assistant',content:terminal.content});
  }
  state.completionStatus = terminal.status;
  state.completionReason = terminal.reason;
  const saved = await saveTaskCheckpoint(
    deps, checkpointStatusForCompletion(terminal.status),
    resolveCheckpointUserGoal(state, userMessage), state.messages, state, terminal.stopReason, 'final_draft',
  );
  if (saved === 'failed' && (terminal.status === 'completed' || terminal.status === 'completed_unverified')) {
    const warning = /\p{Script=Han}/u.test(userMessage)
      ? '最终检查点未保存，任务已暂停。操作可能已生效，请核对文件和外部回执后再继续。'
      : 'Final checkpoint could not be saved. Paused. Check files and external receipts before continuing.';
    const content = [terminal.content, warning].filter(Boolean).join('\n\n');
    const last = state.messages.at(-1);
    if (last?.role === 'assistant' && !last.toolCalls?.length) last.content = content;
    else state.messages.push({ role: 'assistant', content });

    terminal = { status: 'paused', reason: 'error', stopReason: 'completion_paused', content };
    state.completionStatus = terminal.status;
    state.completionReason = terminal.reason;
  }
  emitLightweightSnapshotBoundary({
    boundary: 'gate_decision',
    detail: `${terminal.status}:${terminal.reason}`,
  });
  deps.loopController.stop(terminal.stopReason);
  const finalState = deps.loopController.getState();
  logger.loopStop(
    terminal.stopReason,
    finalState.currentRound,
    finalState.totalToolCalls,
  );
  recordTelemetrySummary(deps, terminal.stopReason, state, {
    status: terminal.status,
    reason: terminal.reason,
  });
  onStep?.({
    type: 'final',
    iteration: finalState.currentRound,
    totalToolCalls: finalState.totalToolCalls,
    content: terminal.content,
    stopReason: terminal.stopReason,
    completionStatus: terminal.status,
    completionReason: terminal.reason,
    tokenUsage: { inputTokens: tokenUsage.input, outputTokens: tokenUsage.output },
    totalTokenUsage: buildTotalTokenUsageWithContext(state.messages, currentTools, {
      lastInputTokens: finalState.lastInputTokens,
      lastOutputTokens: finalState.lastOutputTokens,
    }),
  });
  return {
    action: 'return',
    result: {
      content: terminal.content,
      loopState: finalState,
      messages: [...state.messages],
      log: logger.getEntries(),
      completionStatus: terminal.status,
      completionReason: terminal.reason,
    },
  };
}

function checkpointStatusForCompletion(
  status: CompletionStatus,
): 'completed' | 'paused' | 'failed' | 'aborted' {
  if (status === 'completed' || status === 'completed_unverified') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'interrupted') return 'aborted';
  return 'paused';
}
