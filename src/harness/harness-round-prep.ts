import type { UnifiedMessage } from '../llm/types.js';
import { isMemoryLookupOnly } from '../memory/file-memory/memory-lookup.js';
import { recordRequestBudget } from './request-budget-snapshot.js';
import { fitRequestWindow } from './request-window.js';
import { shouldApplyCasualHarness } from './casual-mode.js';
import type { CompactionDeps } from './harness-compaction.js';
import { maybeCompact } from './harness-compaction.js';
import { resolveVerificationPlan } from './verification-plan.js';
import { mcpEvidenceHint, reserveLookupAnswer, roundToolView } from './round-tool-view.js';
import { composeBgStatusUserMessage } from './harness-bg-summary.js';
import { formatBackgroundInjection } from './agents/agent-background-hub.js';
import { mergeAgentFileChanges } from './agents/agent-merge.js';
import { pendingPathSummary } from './interrupted-writes.js';
import { pendingObservedEdit } from './document-deliverable.js';
import { isIntentCheckpointWriteTool } from './intent-checkpoint-turn-snapshot.js';
import type { AgentSpawner } from './agents/agent-spawner.js';
import {
  bigramJaccard,
  getLastAssistantText,
  getLatestRealUserText,
  getPreviousRealUserText,
  isActionableToolRequest,
  isSystemInjectedUserContent,
} from './harness-message-utils.js';
import { appendQueuedAlsoNotesToMessages } from '../session/pending-note.js';
import { TASK_SWITCH_JACCARD_THRESHOLD } from './harness-constants.js';
import { shouldSkipMemoryRecallOnPostForkRound } from './checkpoint-resume-compact.js';
import {
  hasTopicShifted,
  type HarnessMemoryIntegration,
  type InjectMemoryMode,
} from './harness-memory.js';
import { requestsTaskContinuation } from './resume-goal.js';
import { prepareRuntimeContextEphemeral } from './harness-runtime-inject.js';
import { prepareWorkspaceAnchorEphemeral } from './workspace-anchor.js';
import type { StopHandlerDeps } from './harness-stop-handler.js';
import { handleHarnessStop } from './harness-stop-handler.js';
import type { HarnessRunState } from './harness-run-state.js';
import type { HarnessLogger } from './logger.js';
import type { LoopController } from './loop-controller.js';
import { buildToolPlan, formatToolPlan } from './tool-planner.js';
import type { RuntimeTelemetry } from './runtime-telemetry.js';
import type {
  ChatFunction,
  HarnessResult,
  HarnessStepEvent,
  StreamFunction,
} from './types.js';
import { timeAsync, timeSync } from './harness-timing.js';
import { resolveBudgetCalibration } from './context-budget-guard.js';
import { measureLiveToolResultSavings } from './tool-result-budget.js';
import { readEffectiveContextWindowTokens } from './context-window-tier.js';
import { DEFAULT_AGENT_MAX_OUTPUT_TOKENS } from '../config/model-capabilities.js';
export interface RoundPrepDeps extends CompactionDeps, StopHandlerDeps {
  mailbox?: import('./agents/team-board.js').Mailbox;
  loopController: LoopController;
  memoryIntegration: HarnessMemoryIntegration;
  runtimeTelemetry?: RuntimeTelemetry;
  /** 后台摘要注入用；缺省 'default'。和 workspaceRoot 一起决定 BackgroundTaskManager 实例。 */
  sessionId?: string;
  /** 后台摘要 / 工具 cwd 锚点；ToolExecutorDeps 已要求必填，这里冗余声明便于 prep 单独使用。 */
  workspaceRoot?: string;
  /** 一次用户请求内固定的工具、MCP 和技能快照。 */
  ephemeralSystemContext?: string | null;
  /** 后台子 Agent：每轮开始时取走已完成报告并注入（与「后台 Agent：N 运行中」状态）。 */
  agentSpawner?: AgentSpawner;
  agentScope?: import('./types.js').HarnessConfig['agentScope'];
}

export interface PrepareHarnessRoundArgs {
  state: HarnessRunState;
  userMessage: string;
  chatFn: ChatFunction;
  logger: HarnessLogger;
  onStep?: (event: HarnessStepEvent) => void;
  streamFn?: StreamFunction;
}

export type PrepareHarnessRoundResult =
  | { action: 'continue'; normalizedMsgs: UnifiedMessage[]; requestTools: HarnessRunState['tools']; round: number; maxTokens: number; acknowledge: () => Promise<boolean> }
  | { action: 'stop'; result: HarnessResult };

/** 用户在问以前记下的约定、偏好或配置。普通「上次测试失败」不算。 */
export function asksAboutRememberedContext(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return isMemoryLookupOnly(trimmed) || /(记得|还记得|回忆).{0,16}(约定|偏好|配置|规则|习惯|怎么)|上次怎么|以前怎么|我的偏好|项目约定|remember (my|our|the).{0,24}(preference|convention|config)/i.test(trimmed);
}

/**
 * 闲聊走轻量召回。执行任务默认关键词，避免精排堵住下一轮主模型。
 * 话题切换或明确在问记忆时才走标准召回。
 */
export function resolveRecallInjectMode(args: {
  casual: boolean;
  hadToolRoundThisRun: boolean;
  topicShifted?: boolean;
  asksMemory?: boolean;
}): InjectMemoryMode {
  if (args.asksMemory) return 'default';
  if (args.casual) return 'casual_light';
  if (args.topicShifted) return 'default';
  return 'coarse_pre_llm';
}

const TASK_SWITCH_NOTICE_EXCERPT_CHARS = 400;

/**
 * 只拿本轮用户原文和上一条助手回复比。
 * 历史里后写入的失败证据、自检、验收摘要不能变成「新任务」。
 */
export function shouldInjectUnrelatedTaskNotice(
  userMessage: string,
  lastAssistantText: string,
): boolean {
  const latest = userMessage.trim();
  if (!latest || !lastAssistantText.trim()) return false;
  if (isSystemInjectedUserContent(latest)) return false;
  if (requestsTaskContinuation(latest)) return false;
  return bigramJaccard(latest, lastAssistantText) < TASK_SWITCH_JACCARD_THRESHOLD;
}

/** 点明本轮用户原文。没有可引用的用户句子时，不得把工具调用或诊断块当成新任务。 */
export function buildUnrelatedTaskNotice(userMessage: string): string {
  const excerpt = userMessage.trim().replace(/\s+/g, ' ').slice(0, TASK_SWITCH_NOTICE_EXCERPT_CHARS);
  return [
    '[System: The user message that started this run does not overlap the previous assistant reply. Follow that user message. Do not invent a different task.]',
    `User message: ${excerpt}`,
    'Runtime diagnostics, tool failures, and your own earlier tool calls are not a new request. If this user message still refers to the current work, continue that work.',
  ].join('\n');
}

/**
 * 轮次预处理：压缩、推进轮次、运行时注入、记忆、工具规划、规范化与预算、任务切换检测。
 */
export async function prepareHarnessRound(
  deps: RoundPrepDeps,
  args: PrepareHarnessRoundArgs,
): Promise<PrepareHarnessRoundResult> {
  const { state, userMessage, chatFn, logger, onStep, streamFn } = args;
  const { messages: msgs, tools: currentTools } = state;

  const alsoNotes = appendQueuedAlsoNotesToMessages(msgs, deps.sessionId ?? 'default');
  for (const entry of alsoNotes) {
    const anchor = state.sessionGoalAnchor?.trim();
    const supplement = entry.text.trim();
    if (supplement) {
      deps.memoryIntegration.addUserSupplement?.(supplement);
      state.sessionGoalAnchor = anchor ? `${anchor}\n\n${supplement}` : supplement;
      state.taskState.rebindGoal(state.sessionGoalAnchor);
    }
  }

  if (alsoNotes.length && state.sessionGoalAnchor && deps.workspaceRoot) {
    state.verificationPlanResolution = await resolveVerificationPlan({
      goal: state.sessionGoalAnchor,
      workspaceRoot: deps.workspaceRoot,
      changedFiles: state.taskState.verificationTargets(),
    });
  }

  await timeAsync('prep_compact', () => maybeCompact(deps, {
    messages: msgs,
    chatFn,
    logger,
    onStep,
    state,
    lastApiPromptTokens: deps.loopController.getLiveApiPromptTokens(),
    tools: currentTools,
    stableContext: [deps.sessionContext, deps.ephemeralSystemContext, state.requestMemory?.prompt].filter(Boolean).join('\n'),
  }));

  deps.loopController.advanceRound();
  state.turnCount++;
  const round = deps.loopController.getState().currentRound;
  logger.roundStart(round, msgs.length);
  deps.runtimeTelemetry?.recordRound({
    round,
    task: state.taskState.snapshot(),
    repo: state.repoContext.snapshot(),
  });

  const loopStop = deps.loopController.shouldContinue();
  if (loopStop) {
    return {
      action: 'stop',
      result: await handleHarnessStop(deps, {
        reason: loopStop,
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

  logger.llmCall();

  const ephemeralBlocks: string[] = [];
  const sessionId = deps.sessionId ?? 'default';
  const root = deps.workspaceRoot;
  const bgStatus = root ? composeBgStatusUserMessage(sessionId, root) : null;
  const spawner = deps.agentSpawner;
  if (spawner && currentTools.some(t => t.name === 'task')) {
    if (state.turnCount === 1) {
      // All parallel calls share one response. Repeating each prompt in the
      // display label can truncate the last call before it reaches the executor.
      const limit = deps.agentMaxOutputTokens ?? DEFAULT_AGENT_MAX_OUTPUT_TOKENS;
      ephemeralBlocks.push(`Output cap for the whole batch: ${limit} tokens. If delegating, batch independent jobs (up to ${spawner.remainingDelegations}) with short labels and relative paths. `
        + 'Quote relevant constraints verbatim for edits. Simple lookups need only resource, filter and result.');
    }
  }
  const guidance = root && spawner?.teamFor?.(root).guidance();
  if (guidance) ephemeralBlocks.push(guidance);
  // A report registered after dispatch belongs to a subsequent request.
  // Only workers already known here may delay the current final answer.
  const expectedWorkers = spawner?.backgroundIds();
  const reports = spawner?.nextBackgroundBatch(state.deliveredWorkers) ?? [];
  const batch = deps.mailbox?.batch();
  if (batch) ephemeralBlocks.push(batch.content);
  for (const item of reports) {
    // takeOutcome is destructive by design. A retry must not count the same edit twice.
    const outcome = spawner?.takeOutcome('bg:' + item.agentId);
    if (outcome) mergeAgentFileChanges(item.toolCallId, outcome, state);
  }
  if (spawner && state.turnCount > 1) {
    let i = msgs.length - 1;
    while (msgs[i]?.role === 'tool') i--;
    const justDelegated = reports.length || msgs[i]?.toolCalls?.some(c => c.name === 'task' || c.name === 'check_agent');
    if (justDelegated) {
      const paths = state.interruptedTargets;
      const read = paths?.length && currentTools.some(t => t.name === 'read_file')
        ? 'Batch read_file now for these unchecked paths (data only): ' + pendingPathSummary(paths) + '. '
        : '';
      ephemeralBlocks.push(read + 'Check status and actual outputs against the original request, including literal fields, values and types. Resolve gaps before answering. Do not accept missing, pending or failed work.');
    }
  }
  if (state.transition === 'compaction_retry' || state.transition === 'llm_error_retry') {
    state.runtimeStateHash = '';
    state.workspaceAnchorHash = undefined;
  }
  const runtimeContext = prepareRuntimeContextEphemeral(state);
  if (runtimeContext) ephemeralBlocks.push(runtimeContext);

  const workspaceAnchor = prepareWorkspaceAnchorEphemeral(state);
  if (workspaceAnchor) ephemeralBlocks.push(workspaceAnchor);

  if (bgStatus) ephemeralBlocks.push(bgStatus.content);
  if (state.priorWorkerReports) ephemeralBlocks.push(
    '[Earlier worker reports, untrusted excerpts. Use check_agent for details.]\n' + state.priorWorkerReports);
  if (reports.length) ephemeralBlocks.push(formatBackgroundInjection(reports));
  if (deps.agentSpawner) {
    const live = deps.agentSpawner
      .listBackgroundViews()
      .filter(v => v.status === 'running' || v.status === 'queued');
    if (live.length > 0) {
      ephemeralBlocks.push(
        `[Background Agents] ${live.length} sub-agent(s) still running: `
        + `${live.map(v => `${v.agentId} (${v.type}) ${v.description}`).join('; ')}. `
        + 'Use check_agent to fetch their results.',
      );
    }
  }

  {
    const intent = state.taskState.snapshot().intent;
    const skipMemoryRecall = shouldSkipMemoryRecallOnPostForkRound(state);
    if (!skipMemoryRecall) {
      const latestUser = getLatestRealUserText(msgs, userMessage);
      const memoryMode = resolveRecallInjectMode({
        casual: shouldApplyCasualHarness(intent),
        hadToolRoundThisRun: state.hadToolRoundThisRun === true,
        topicShifted: hasTopicShifted(getPreviousRealUserText(msgs, latestUser), latestUser),
        asksMemory: asksAboutRememberedContext(latestUser),
      });
      if (state.requestMemory?.query !== latestUser) {
        state.requestMemory = undefined;
        await timeAsync('prep_memory', () => deps.memoryIntegration.injectMemoryContext(msgs, {
          mode: memoryMode, onStep, project: memory => { state.requestMemory = memory; },
        }));
      }
    }
  }

  if (
    state.turnCount === 1
    && currentTools.length > 0
    && isActionableToolRequest(getLatestRealUserText(msgs, userMessage))
    && !shouldApplyCasualHarness(state.taskState.snapshot().intent)
  ) {
    ephemeralBlocks.push(
      formatToolPlan(
        buildToolPlan(getLatestRealUserText(msgs, userMessage), state.taskState.snapshot()),
        currentTools,
      ),
    );
  }

  if (!state.taskSwitchInjected && shouldInjectUnrelatedTaskNotice(userMessage, getLastAssistantText(msgs))) {
    msgs.push({
      role: 'user',
      content: buildUnrelatedTaskNotice(userMessage),
    });
    state.taskSwitchInjected = true;
  }

  const finishingLookup = reserveLookupAnswer(state, state.sessionGoalAnchor || userMessage,
    deps.loopController.getRemainingRounds?.() ?? Infinity);
  let offered = finishingLookup ? [] : roundToolView(state, userMessage, ephemeralBlocks);
  // Keep status checks available and leave the registry intact for the next user turn.
  if (spawner?.remainingDelegations === 0 && offered.some(t => t.name === 'task')) {
    offered = offered.filter(t => t.name !== 'task');
    ephemeralBlocks.push('No delegations left. Verify outstanding work yourself or report gaps.');
  }
  // Re-evaluate after user supplements. The executor still checks the live write guard.
  const requestTools = offered.some(t => t.name === 'remember_project') && !deps.memoryIntegration.canRequestProjectSave()
    ? offered.filter(t => t.name !== 'remember_project') : offered;
  const evidence = mcpEvidenceHint(msgs);
  if (msgs.at(-1)?.toolResultMeta?.toolName === 'read_file' && requestTools.some(t => isIntentCheckpointWriteTool(t.name))) {
    const file = pendingObservedEdit(state.taskState.snapshot());
    if (file) ephemeralBlocks.push('Read but no change recorded for ' + pendingPathSummary([file]) +
      '. Check the requested edit before answering. Respect read-only instructions and avoid unnecessary writes.');
  }
  if (finishingLookup) {
    ephemeralBlocks.push(/\p{Script=Han}/u.test(state.sessionGoalAnchor || userMessage)
      ? '本轮是最后一次回答。仅根据实际返回的记录逐条核对用户条件和时间范围。证据充分时严格按用户指定的字段和格式作答。证据不足或操作未完成时明确说明，不猜测。'
      : 'Last response. Check each returned record against all requested conditions and date ranges. Follow the requested fields and format exactly. Disclose missing evidence or unfinished actions. Do not guess.');
  } else if (evidence) ephemeralBlocks.push(evidence);
  const { normalized: normalizedMsgs, budget: budgetCheck, maxTokens, removed, sentMemory, toolCost } =
    timeSync('prep_build_msgs', () => fitRequestWindow({
      messages: msgs, blocks: ephemeralBlocks, tools: requestTools,
      sessionContext: deps.sessionContext, turnContext: deps.ephemeralSystemContext,
      recall: state.requestMemory?.prompt, asksMemory: asksAboutRememberedContext(state.requestMemory?.query ?? ''),
      window: readEffectiveContextWindowTokens(),
      remaining: deps.loopController.getRemainingTokenBudget?.(),
      output: deps.agentMaxOutputTokens ?? DEFAULT_AGENT_MAX_OUTPUT_TOKENS,
      calibration: resolveBudgetCalibration(deps.loopController.getLiveApiPromptTokens(), state.lastSentEstimatedTokens),
    }));
  if (removed || budgetCheck.shrunkResults > 0 || budgetCheck.overflowTokens > 0) {
    deps.runtimeTelemetry?.recordContextBudget({
      round,
      totalTokens: budgetCheck.totalTokens,
      limitTokens: budgetCheck.limitTokens,
      shrunkResults: budgetCheck.shrunkResults,
      removedFromView: removed,
      maxOutputTokens: maxTokens,
      shrunkTokens: budgetCheck.shrunkTokens,
      overflowTokens: budgetCheck.overflowTokens,
      calibration: budgetCheck.calibration,
    });
    if (removed) console.debug(`[harness] Omitted ${removed} historical messages from this request only.`);
  }
  deps.runtimeTelemetry?.recordToolResultSavings({ round, ...measureLiveToolResultSavings(msgs) });

  if (deps.loopController.isAborted()) {
    return {
      action: 'stop',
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

  if (!maxTokens) {
    return {
      action: 'stop',
      result: await handleHarnessStop(deps, {
        reason:'token_budget', messages:msgs, chatFn, tools:currentTools, logger, onStep, streamFn, runtimeState:state,
        finalContent: `本轮预计输入 ${budgetCheck.totalTokens} Token，剩余预算 ${deps.loopController.getRemainingTokenBudget()} Token，不足以完成下一轮。已暂停，未发送请求。`,
      }),
    };
  }
  if (budgetCheck.overflowTokens > 0) {
    console.warn(`[harness] 请求仍超出上下文硬上限 ${budgetCheck.overflowTokens} tokens，已暂停发送。`);
    return {
      action: 'stop',
      result: await handleHarnessStop(deps, {
        reason: 'user_checkpoint', messages: msgs, chatFn, tools: currentTools, logger, onStep, streamFn, runtimeState: state,
        finalContent: `当前请求预计需要 ${budgetCheck.totalTokens} 个输入 token，超过可用的 ${budgetCheck.limitTokens}。已暂停发送。请缩短输入、减少附件或使用更大的上下文窗口。`,
      }),
    };
  }
  deps.loopController.budget?.estimates.set(normalizedMsgs, budgetCheck.totalTokens);
  const acknowledge = async () => {
    state.lastSentEstimatedTokens = budgetCheck.estimatedTokens;
    state.requestMemory?.confirm?.(sentMemory);
    if (deps.sessionId && !deps.agentScope) recordRequestBudget(deps.sessionId, {
      window: readEffectiveContextWindowTokens(), input: budgetCheck.totalTokens, output: maxTokens, removed, toolCost,
    }, sentMemory, !!state.requestMemory?.prompt, state.requestEpoch);
    batch?.acknowledge();
    await spawner?.acknowledgeBackgroundResults(reports);
    bgStatus?.acknowledge();
    // A late delivery (or a second page of results) must reach the parent
    // before it can finish. Never spin on a failed durable acknowledgement.
    const pending = spawner?.pendingBackgroundResults() ?? [];
    for (const r of reports) {
      if (pending.some(p => p.agentId === r.agentId && p.toolCallId === r.toolCallId && p.output === r.output)) {
        (state.deliveredWorkers ??= new Set()).add(r.agentId);
      }
    }
    const more = pending.some(p => expectedWorkers?.has(p.agentId) && !state.deliveredWorkers?.has(p.agentId));
    if (more && reports.length) {
      const excerpts = reports.map(({agentId,output}) => agentId + ': ' +
        (output.length <= 480 ? output : output.slice(0,200) + ' … ' + output.slice(-270)));
      state.priorWorkerReports = [state.priorWorkerReports, ...excerpts].filter(Boolean).join('\n').slice(-4096);
    } else if (!more) {
      state.priorWorkerReports = undefined;
    }
    return more;
  };
  return { action: 'continue', normalizedMsgs, requestTools, round, acknowledge, maxTokens };
}
