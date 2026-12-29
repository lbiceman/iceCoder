import { recordRequestBudget } from './request-budget-snapshot.js';
import { fitRequestWindow } from './request-window.js';
import { readEffectiveContextWindowTokens } from './context-window-tier.js';
import { resolveBudgetCalibration } from './context-budget-guard.js';
import type { UnifiedMessage, ToolDefinition } from '../llm/types.js';
import type { CheckpointDeps } from './harness-checkpoint.js';
import { recordTelemetrySummary, saveTaskCheckpoint } from './harness-checkpoint.js';
import { buildLlmRoundLogFields } from './harness-llm-log.js';
import { resolveCheckpointUserGoal } from './session-goal-anchor.js';
import type { ResilienceBridgeDeps } from './harness-resilience.js';
import type { HarnessRunState } from './harness-run-state.js';
import type { HarnessLogger } from './logger.js';
import type { LoopController } from './loop-controller.js';
import type {
  ChatFunction,
  HarnessResult,
  HarnessStepEvent,
  StopReason,
  StreamFunction,
} from './types.js';
import {
  resolveSalvagedLlmResponse,
  sanitizeAssistantContentForUser,
  AssistantVisibleStreamFilter,
} from './text-tool-call-salvage.js';
import { dispatchStreamChunkToStep } from './harness-llm-call.js';
import { ReasoningSystemTagStreamFilter } from './thinking-content-strip.js';
import type {
  CompletionReason,
  CompletionStatus,
} from './completion-state.js';

export interface StopHandlerDeps extends CheckpointDeps, ResilienceBridgeDeps {
  sessionId?: string;
  agentScope?: import('./types.js').HarnessConfig['agentScope'];
  sessionContext?: string | null;
  loopController: LoopController;
  agentMaxOutputTokens?: number;
}

export interface HandleHarnessStopArgs {
  reason: StopReason;
  messages: UnifiedMessage[];
  chatFn: ChatFunction;
  tools: ToolDefinition[];
  logger: HarnessLogger;
  onStep?: (event: HarnessStepEvent) => void;
  streamFn?: StreamFunction;
  runtimeState?: HarnessRunState;
  /** 给定时直接作为最终回复，不再请求模型总结（上下文可能已不可用）。 */
  finalContent?: string;
  /** Preserve the last durable record if a write failed or a newer writer won. */
  checkpointWriteFailed?: boolean;
}

/**
 * 处理循环停止：请求 LLM 给出最终总结。
 */
export async function handleHarnessStop(
  deps: StopHandlerDeps,
  args: HandleHarnessStopArgs,
): Promise<HarnessResult> {
  const { reason, messages, chatFn, logger, onStep, streamFn, runtimeState } = args;

  deps.loopController.stop(reason);
  const state = deps.loopController.getState();
  logger.loopStop(reason, state.currentRound, state.totalToolCalls);
  const keepsCurrentDecision = reason === 'completion_failed'
    || reason === 'completion_paused';
  const completionStatus = keepsCurrentDecision
    ? runtimeState?.completionStatus ?? completionStatusForStop(reason)
    : completionStatusForStop(reason);
  const completionReason = keepsCurrentDecision
    ? runtimeState?.completionReason ?? completionReasonForStop(reason)
    : completionReasonForStop(reason);
  if (runtimeState) {
    runtimeState.completionStatus = completionStatus;
    runtimeState.completionReason = completionReason;
  }
  if (!args.checkpointWriteFailed) await saveTaskCheckpoint(
    deps,
    checkpointStatusForCompletion(completionStatus),
    resolveCheckpointUserGoal(runtimeState, ''),
    messages,
    runtimeState,
    reason,
    'final_draft',
  );
  if (runtimeState) {
    recordTelemetrySummary(deps, reason, runtimeState, {
      status: completionStatus,
      reason: completionReason,
    });
  }

  // 如果是用户中断，直接返回
  if (reason === 'user_abort') {
    onStep?.({
      type: 'final',
      stopReason: reason,
      totalToolCalls: state.totalToolCalls,
      completionStatus,
      completionReason,
    });
    return {
      content: '',
      loopState: state,
      messages: [...messages],
      log: logger.getEntries(),
      completionStatus,
      completionReason,
    };
  }

  if (!args.finalContent && (reason === 'token_budget' || reason === 'timeout')) {
    const finalContent = [
      reason === 'timeout' ? '任务已达到运行时限，尚未确认完成。' : '任务因 token 预算耗尽而暂停，尚未确认完成。',
      `已执行 ${state.currentRound} 轮、${state.totalToolCalls} 次工具调用。`,
      '请拆分任务或发起新会话后重试。',
    ].join('\n');

    onStep?.({
      type: 'final',
      totalToolCalls: state.totalToolCalls,
      content: finalContent,
      stopReason: reason,
      completionStatus,
      completionReason,
    });

    return {
      content: finalContent,
      loopState: state,
      messages: [...messages],
      log: logger.getEntries(),
      completionStatus,
      completionReason,
    };
  }

  if (args.finalContent) {
    onStep?.({
      type: 'final',
      totalToolCalls: state.totalToolCalls,
      content: args.finalContent,
      stopReason: reason,
      completionStatus,
      completionReason,
    });
    return {
      content: args.finalContent,
      loopState: state,
      messages: [...messages],
      log: logger.getEntries(),
      completionStatus,
      completionReason,
    };
  }

  if (reason === 'user_checkpoint') {
    const finalContent = [
      '已暂停自动恢复（恢复预算用尽或需人工决策）。',
      `已执行 ${state.currentRound} 轮、${state.totalToolCalls} 次工具调用。`,
      '任务已保存为 paused，你可以补充说明后继续对话，或调整思路后重试。',
    ].join('\n');

    onStep?.({
      type: 'final',
      totalToolCalls: state.totalToolCalls,
      content: finalContent,
      stopReason: reason,
      completionStatus,
      completionReason,
    });

    return {
      content: finalContent,
      loopState: state,
      messages: [...messages],
      log: logger.getEntries(),
      completionStatus,
      completionReason,
    };
  }

  // 其他原因：请求 LLM 总结
  const { normalized: summaryMessages, budget, maxTokens, sentMemory, removed, toolCost } = fitRequestWindow({
    messages: [...messages, {
      role: 'user',
      content: 'Please provide a final summary answer based on the tool call results above.',
    }],
    sessionContext: deps.sessionContext, recall: runtimeState?.requestMemory?.prompt,
    blocks: [], tools: [], output: Math.min(2048, deps.agentMaxOutputTokens ?? 2048),
    window: readEffectiveContextWindowTokens(),
    remaining: deps.loopController.getRemainingTokenBudget?.(),
    calibration: resolveBudgetCalibration(deps.loopController.getLiveApiPromptTokens(), runtimeState?.lastSentEstimatedTokens),
  });
  let finalContent = '';
  const accountForSummary = (usage: import('../llm/types.js').LLMResponse['usage']) => {
    runtimeState?.requestMemory?.confirm?.(sentMemory);
    if (deps.sessionId && !deps.agentScope) recordRequestBudget(deps.sessionId, {
      window: readEffectiveContextWindowTokens(), input: budget.totalTokens, output: maxTokens, removed, toolCost,
    }, sentMemory, !!runtimeState?.requestMemory?.prompt, runtimeState?.requestEpoch);
    const input = usage?.inputTokens ?? 0;
    const output = usage?.outputTokens ?? 0;
    deps.loopController.recordTokenUsage(input, output);
    Object.assign(state, deps.loopController.getState());
    const sumLog = buildLlmRoundLogFields(summaryMessages, usage);
    logger.llmResponseFinal(sumLog.usage, sumLog.meta);
  };
  if (!maxTokens) {
    finalContent = '剩余 Token 预算不足，已跳过最终总结。请核对上方的执行结果。';
  } else try {
    if (budget.overflowTokens) throw new Error('Summary exceeds the context window');
    deps.loopController.budget?.estimates.set(summaryMessages,budget.totalTokens);
    logger.llmCall();
    // 优先使用流式调用，让前端实时看到总结内容
    if (streamFn) {
      const streamFilter = new AssistantVisibleStreamFilter();
      const reasoningSanitizer = new ReasoningSystemTagStreamFilter();
      const finalResponse = await streamFn(summaryMessages, (chunk, done) => {
        dispatchStreamChunkToStep(
          chunk,
          done,
          streamFilter,
          state.currentRound,
          onStep,
          reasoningSanitizer,
        );
      }, { tools: [], maxTokens });
      const tail = streamFilter.flush();
      if (tail.thinking) {
        onStep?.({ type: 'reasoning_stream_delta', iteration: state.currentRound, delta: tail.thinking });
      }
      const reasoningTail = reasoningSanitizer.flush();
      if (reasoningTail) {
        onStep?.({ type: 'reasoning_stream_delta', iteration: state.currentRound, delta: reasoningTail });
      }
      if (tail.visible) {
        onStep?.({ type: 'stream_delta', iteration: state.currentRound, delta: tail.visible });
      }
      finalContent = resolveSalvagedLlmResponse(finalResponse).content ?? finalResponse.content;
      accountForSummary(finalResponse.usage);
    } else {
      const finalResponse = await chatFn(summaryMessages, { tools: [], maxTokens });
      finalContent = resolveSalvagedLlmResponse(finalResponse).content ?? finalResponse.content;
      accountForSummary(finalResponse.usage);
    }
  } catch (err) {
    // 最终总结调用失败，用最后一条 assistant 消息作为回复
    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant' && m.content);
    finalContent = typeof lastAssistant?.content === 'string'
      ? sanitizeAssistantContentForUser(lastAssistant.content)
      : `任务因 ${reason} 停止，最终总结生成失败。`;
    logger.error(`最终总结 LLM 调用失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  finalContent = sanitizeAssistantContentForUser(finalContent);

  onStep?.({
    type: 'final',
    totalToolCalls: state.totalToolCalls,
    content: finalContent,
    stopReason: reason,
    completionStatus,
    completionReason,
  });

  return {
    content: finalContent,
    loopState: state,
    messages: [...messages],
    log: logger.getEntries(),
    completionStatus,
    completionReason,
  };
}

function completionStatusForStop(reason: StopReason): CompletionStatus {
  if (reason === 'completion_failed' || reason === 'error' || reason === 'circuit_breaker') {
    return 'failed';
  }
  if (
    reason === 'user_abort'
    || reason === 'token_budget'
    || reason === 'max_rounds'
    || reason === 'timeout'
    || reason === 'max_output_tokens'
  ) {
    return 'interrupted';
  }
  return 'paused';
}

function completionReasonForStop(reason: StopReason): CompletionReason {
  if (
    reason === 'user_abort'
    || reason === 'user_checkpoint'
    || reason === 'token_budget'
    || reason === 'max_rounds'
    || reason === 'timeout'
    || reason === 'max_output_tokens'
    || reason === 'stop_hook'
    || reason === 'circuit_breaker'
    || reason === 'error'
  ) {
    return reason;
  }
  return reason === 'completion_failed' ? 'error' : 'user_checkpoint';
}

function checkpointStatusForCompletion(
  status: CompletionStatus,
): 'completed' | 'paused' | 'failed' | 'aborted' {
  if (status === 'completed' || status === 'completed_unverified') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'interrupted') return 'aborted';
  return 'paused';
}
