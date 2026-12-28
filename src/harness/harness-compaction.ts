import { invalidateChangedReads } from './file-read-freshness.js';
import { isMemoryPrompt, memoryPromptBudget, trimMemoryPrompts } from './memory-prompt-budget.js';
import { isRuntimeRecoveryMessage, userRequestText } from './harness-message-utils.js';
import type { ToolDefinition, UnifiedMessage } from '../llm/types.js';
import { estimateStringTokens, resolveCompactionUsage } from '../llm/token-estimator.js';
import type { CompactRunOptions, ContextCompactor } from './context-compactor.js';
import type { CompactionUsageOptions } from './context-compactor.js';
import { resolveMicroCompactionLine } from './context-compactor.js';
import { PROACTIVE_FORK_RATIO } from './compaction-constants.js';
import {
  applyCheckpointResumeFork,
  buildEmergencyResumeSummaryMessage,
  shouldSkipCompactionOnPostForkRound,
} from './checkpoint-resume-compact.js';
import { readEffectiveContextWindowTokens } from './context-window-tier.js';
import type { HarnessMemoryIntegration } from './harness-memory.js';
import { buildTotalTokenUsageWithContext } from './context-usage-display.js';
import { logCacheSegmentReset } from './harness-cache-segment.js';
import type { HarnessRunState } from './harness-run-state.js';
import type { ResilienceBridgeDeps } from './harness-resilience.js';
import { resilienceSaveCheckpoint } from './harness-resilience.js';
import type { HarnessLogger } from './logger.js';
import type { RuntimeTelemetry } from './runtime-telemetry.js';
import type { ChatFunction, HarnessStepEvent } from './types.js';
import { CompletionFactsView } from './completion-facts-view.js';
import {
  canUseEmergencyCompact,
  consumeEmergencyCompact,
  scheduleEmergencyCompactRefund,
} from './emergency-compact-quota.js';
import type { LoopController } from './loop-controller.js';

export interface CompactionDeps extends ResilienceBridgeDeps {
  contextCompactor: ContextCompactor;
  memoryIntegration: HarnessMemoryIntegration;
  runtimeTelemetry?: RuntimeTelemetry;
  /** 本地改写历史后标记上一次 API prompt 过期 */
  loopController?: LoopController;
  /** 单次 LLM 输出上限；压缩线与发送前总量检查的输出预留 */
  agentMaxOutputTokens?: number;
}

export interface MaybeCompactArgs {
  messages: UnifiedMessage[];
  chatFn: ChatFunction;
  logger: HarnessLogger;
  onStep?: (event: HarnessStepEvent) => void;
  state?: HarnessRunState;
  /** 上一轮 API 报告的 prompt_tokens */
  lastApiPromptTokens?: number;
  stableContext?: string;
  tools?: ToolDefinition[];
}

function buildUsageOptions(args: MaybeCompactArgs): CompactionUsageOptions {
  return {
    lastApiPromptTokens: args.lastApiPromptTokens ?? 0,
    tools: args.tools ?? args.state?.tools,
  };
}

function applyProactiveForkIfNeeded(
  deps: CompactionDeps,
  messages: UnifiedMessage[],
  state: HarnessRunState | undefined,
  tools: ToolDefinition[] | undefined,
  logger: HarnessLogger,
  usageOptions: CompactionUsageOptions,
  onStep?: (event: HarnessStepEvent) => void,
): boolean {
  if (!state || !canUseEmergencyCompact(state)) return false;

  const ctxWindow = readEffectiveContextWindowTokens();
  const proactiveLine = Math.floor(ctxWindow * PROACTIVE_FORK_RATIO);
  const usage = resolveCompactionUsage({
    messages,
    tools,
    lastApiPromptTokens: usageOptions.lastApiPromptTokens ?? 0,
    contextTokens: usageOptions.contextTokens,
  });
  if (usage.effectiveUsed < proactiveLine) return false;

  consumeEmergencyCompact(state);
  state.checkpointResumeForkApplied = true;
  const summary = buildEmergencyResumeSummaryMessage(state.activeCheckpointResumeSummary);
  const fork = applyCheckpointResumeFork(deps.contextCompactor, messages, summary, { aggressive: true });
  deps.loopController?.markPromptTokensStale();
  console.log(
    `[harness] 主动收缩: effectiveUsed=${usage.effectiveUsed} ≥ ${proactiveLine} `
    + `(${fork.beforeMessages}→${fork.afterMessages} msgs)`,
  );
  logger.compaction(fork.beforeMessages, fork.afterMessages, fork.beforeTokens, fork.afterTokens);
  deps.runtimeTelemetry?.recordCompaction({
    beforeMessages: fork.beforeMessages,
    afterMessages: fork.afterMessages,
    beforeTokens: fork.beforeTokens,
    afterTokens: fork.afterTokens,
  });
  onStep?.({ type: 'compaction', content: `proactive: ${fork.beforeMessages} → ${fork.afterMessages}` });
  state.justCompacted = true;
  state.amnesiaRecoveryCount = 0;
  logCacheSegmentReset(state.turnCount, 'proactive-fork');
  emitContextUsageStep(onStep, messages, tools);
  return true;
}

function emitContextUsageStep(
  onStep: MaybeCompactArgs['onStep'],
  messages: UnifiedMessage[],
  tools: ToolDefinition[] | undefined,
): void {
  onStep?.({
    type: 'context_usage',
    totalTokenUsage: buildTotalTokenUsageWithContext(messages, tools, { localOnly: true }),
  });
}

/**
 * 如果需要，执行上下文压缩
 *
 * 两条路径：
 * 1. 会话记忆可用 → compactWithSessionMemory（0 LLM 成本）
 * 2. 会话记忆不可用 → compact（1 次 LLM 调用）
 *
 * 压缩后统一恢复：
 * - 重新注入最近读过的文件内容
 * - 保留最近注入的记忆消息
 * - 注入恢复指引
 */
export async function maybeCompact(
  deps: CompactionDeps,
  args: MaybeCompactArgs,
): Promise<void> {
  const { messages, chatFn, logger, onStep, state } = args;

  if (state && shouldSkipCompactionOnPostForkRound(state)) {
    return;
  }

  deps.contextCompactor.resetMicroCompactRound();

  const contextWindowTokens = readEffectiveContextWindowTokens();
  const contextTokens = args.stableContext ? estimateStringTokens(args.stableContext) : 0;
  const usageOptions: CompactionUsageOptions = {
    contextTokens,
    ...buildUsageOptions(args),
    contextWindowTokens,
    outputReserveTokens: deps.agentMaxOutputTokens,
  };
  const tools = usageOptions.tools;
  const usage = resolveCompactionUsage({ messages, ...usageOptions });
  usageOptions.usage = usage;

  const needsHard = deps.contextCompactor.needsCompaction(messages, usageOptions);
  // A sudden large tool response can consume the next turn's entire margin.
  // Anticipate only cheap collection here, never an extra summary call.
  usageOptions.growth = state?.lastSentEstimatedTokens
    ? Math.max(0, usage.localEstimate + usage.toolsOverhead - state.lastSentEstimatedTokens) : 0;
  const needsMicro = deps.contextCompactor.needsMicroCompaction(messages, usageOptions);
  // Avoid summarizing the same pinned input repeatedly. fitRequestWindow always
  // enforces the final wire limit even when no historical content can be removed.
  if (state?.lastCompactSize != null && state.lastCompactRound != null
    && state.turnCount - state.lastCompactRound <= 2
    && usage.effectiveUsed <= state.lastCompactSize + Math.max(256, contextWindowTokens * 0.02)
    && usage.effectiveUsed < contextWindowTokens * PROACTIVE_FORK_RATIO) return;

  if (!needsHard && !needsMicro) return;

  // ── 第一道防线：轻量微压缩（未达硬压缩线时）
  // 微压缩是可选 GC：清不到或省不够时停在本层，等真正触硬压缩线再搬家。
  // 不要用上一轮 API prompt 判断「仍触线」——本地刚改过历史，那组 prompt_tokens 已经过期。
  if (needsMicro && !needsHard && deps.contextCompactor.canMicroCompact()) {
    const before = messages.length;
    const beforeEffective = usage.effectiveUsed;
    const compacted = deps.contextCompactor.doLightCompact(messages);
    const changed = compacted.some((msg, i) => msg !== messages[i]);
    if (!changed) {
      applyProactiveForkIfNeeded(deps, messages, state, tools, logger, usageOptions, onStep);
      return;
    }

    messages.length = 0;
    messages.push(...compacted);
    deps.loopController?.markPromptTokensStale();
    const lightClear = deps.contextCompactor.getLastLightClear?.();
    if (lightClear && lightClear.cleared > 0) {
      deps.runtimeTelemetry?.recordToolResultClear(lightClear);
    }

    const afterUsage = resolveCompactionUsage({ messages, tools, contextTokens, lastApiPromptTokens: 0 });
    const afterTok = deps.contextCompactor.getEstimatedTokens(messages);
    console.log(
      `[harness] 微压缩: ${before} → ${messages.length} 条消息 `
      + `(effective ${beforeEffective}→${afterUsage.effectiveUsed}, 纯本地)`,
    );
    logger.compaction(before, messages.length, beforeEffective, afterTok);
    onStep?.({ type: 'compaction', content: `micro: ${before} → ${messages.length}` });
    logCacheSegmentReset(state?.turnCount, 'micro-compact');
    applyProactiveForkIfNeeded(deps, messages, state, tools, logger, usageOptions, onStep);
    if (!state?.contextEmergencyCompactUsed) {
      emitContextUsageStep(onStep, messages, tools);
    }
    return;
  }

  if (!needsHard) return;

  // ── 第二道防线：硬压缩 ──
  const hardRunOptions: CompactRunOptions = {
    usageOptions,
    forceFullCompact: true,
  };

  const before = messages.length;
  const beforeTokens = deps.contextCompactor.getEffectiveUsed(messages, usageOptions);

  // 压缩只读已有会话笔记，不在工作中打会话笔记 LLM（写入等到 model_done）。
  const sessionNotes = await deps.memoryIntegration.getSessionMemoryForCompact();

  // 压缩前保存最近注入的记忆消息
  const recentMemoryMessages: UnifiedMessage[] = [];
  for (let i = messages.length - 1; i >= 0 && recentMemoryMessages.length < 3; i--) {
    if (isMemoryPrompt(messages[i])) {
      recentMemoryMessages.unshift(messages[i]);
    }
  }

  // 压缩前提取最近文件内容（压缩后会丢失）
  if (deps.workspaceRoot) await invalidateChangedReads(messages, deps.workspaceRoot);
  const history = messages.slice();
  const runtimeRecoveryContext = state
    ? deps.contextCompactor.buildRuntimeRecoveryContext(
      state.taskState.snapshot(),
      state.repoContext.snapshot(),
      CompletionFactsView.fromHarnessRunState(state),
      state.interruptedEffects,
      state.interruptedTargets,
    )
    : null;

  // ── 压缩 ──
  if (sessionNotes) {
    const compacted = deps.contextCompactor.compactWithSessionMemory(
      messages,
      sessionNotes,
      hardRunOptions,
    );
    messages.length = 0;
    messages.push(...compacted);
  } else {
    const compacted = await deps.contextCompactor.compact(messages, chatFn, undefined, hardRunOptions);
    messages.length = 0;
    messages.push(...compacted);
  }

  deps.loopController?.markPromptTokensStale();

  // ── 压缩后统一恢复 ──

  // 1. 重新注入最近记忆消息（只补回被压缩掉的）
  const survivingContents = new Set(messages.map(m => m.content));
  const lostMemoryMessages = recentMemoryMessages.filter(m => !survivingContents.has(m.content));
  if (lostMemoryMessages.length > 0) {
    // 插在 system 之后、recent 尾段之前；勿用 length-keepRecent（短消息时会变成 0，把记忆插到 system 前 → MiniMax 400）
    let insertAt = 0;
    while (insertAt < messages.length && messages[insertAt].role === 'system') {
      insertAt++;
    }
    const keepRecent = deps.contextCompactor.getConfig().keepRecent;
    if (keepRecent > 0 && messages.length > insertAt) {
      insertAt = Math.max(insertAt, messages.length - keepRecent);
    }
    while (insertAt > 0 && messages[insertAt]?.role === 'tool') insertAt--;
    messages.splice(insertAt, 0, ...lostMemoryMessages);
  }
  trimMemoryPrompts(messages, memoryPromptBudget(readEffectiveContextWindowTokens()));

  // 2. 重新注入 Runtime State + Repo Context（压缩恢复优先上下文）
  if (runtimeRecoveryContext) {
    // Prior recovery messages are pinned for continuity until a newer state snapshot replaces them.
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (isRuntimeRecoveryMessage(m)) messages.splice(i, 1);
    }
    messages.push(runtimeRecoveryContext);
  }

  // 3. The guide quotes human requests only. Reserve room for it and tool definitions first.
  const recentUserMsgs: string[] = [];
  for (let i = history.length - 1; i >= 0 && recentUserMsgs.length < 3; i--) {
    const text = userRequestText(history[i]);
    if (text.trim()) recentUserMsgs.push(text);
  }
  const guide = deps.contextCompactor.buildRecoveryPrompt(recentUserMsgs, !!sessionNotes);
  const target = Math.min(Math.floor(contextWindowTokens * 0.68),
    resolveMicroCompactionLine(contextWindowTokens, deps.agentMaxOutputTokens));
  const projected = resolveCompactionUsage({ messages: [...messages, guide], tools, contextTokens });
  const reinject = Math.min(deps.contextCompactor.getConfig().maxReinjectTokens, target - projected.effectiveUsed);

  // 4. Only add useful reads missing from the retained suffix.
  const retained = new Set(messages.flatMap(m => m.role === 'tool' && m.toolCallId ? [m.toolCallId] : []));
  messages.push(...deps.contextCompactor.extractRecentFileContents(history, undefined, reinject, retained), guide);

  // 5. 设置压缩标记（用于后续失忆检测）
  if (state) {
    state.justCompacted = true;
    state.amnesiaRecoveryCount = 0;
  }

  const afterTokCompact = deps.contextCompactor.getEstimatedTokens(messages);
  logger.compaction(before, messages.length, beforeTokens, afterTokCompact);
  deps.runtimeTelemetry?.recordCompaction({
    beforeMessages: before,
    afterMessages: messages.length,
    beforeTokens,
    afterTokens: afterTokCompact,
  });
  onStep?.({ type: 'compaction', content: `${before} → ${messages.length}` });
  logCacheSegmentReset(state?.turnCount, 'hard-compact');
  await resilienceSaveCheckpoint(deps, 'compaction', state);

  const afterHardUsage = resolveCompactionUsage({
    messages, contextTokens,
    tools,
    lastApiPromptTokens: 0,
  });
  if (state) {
    state.lastCompactSize = afterHardUsage.effectiveUsed;
    state.lastCompactRound = state.turnCount;
  }
  const microLine = resolveMicroCompactionLine(readEffectiveContextWindowTokens(), deps.agentMaxOutputTokens);
  if (afterHardUsage.effectiveUsed < microLine) {
    scheduleEmergencyCompactRefund(state);
  }

  emitContextUsageStep(onStep, messages, tools);
  applyProactiveForkIfNeeded(
    deps,
    messages,
    state,
    tools,
    logger,
    { tools, contextTokens, lastApiPromptTokens: 0 },
    onStep,
  );
}
