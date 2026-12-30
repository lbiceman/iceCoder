import { withSandboxGrant } from '../tools/sandbox/policy.js';
import { allowedMcpChoices } from '../mcp/tool-catalog.js';
import { planSandboxAccess } from './sandbox-access.js';
import { awaitApproval } from './run-deadline.js';
import type { UnifiedMessage, ToolCall, ToolDefinition } from '../llm/types.js';
import type { ToolExecutor } from '../tools/tool-executor.js';
import { getToolMetadata, isReadOnlyCall, isReusableLocalRead } from '../tools/tool-metadata.js';
import { estimateStringTokens, resolveCompactionUsage } from '../llm/token-estimator.js';
import { readEffectiveContextWindowTokens } from './context-window-tier.js';
import {
  exceedsToolResultBudget,
  findRereadTarget,
  resolveToolResultBudget,
  shapeToolResult,
  shouldSpillToolResult,
  toolResultNeedsSpill,
} from './tool-result-budget.js';
import type { HarnessMemoryIntegration } from './harness-memory.js';
import { toolExecutionUserHint } from './harness-llm-log.js';
import {
  formatConfirmToolName,
  isShellCollabCommandTool,
  isShellMandatoryConfirmCommandTool,
  resolveShellMandatoryConfirm,
  resolveToolPermission,
  shellMandatoryConfirmKey,
  toolCallSignature,
} from './harness-permission-runtime.js';
import {
  OUTSIDE_WORKSPACE_WRITE_CATEGORY,
  OUTSIDE_WORKSPACE_WRITE_DENIAL_HINT,
} from '../tools/shell-outside-write.js';
import type { HarnessLogger } from './logger.js';
import type { LoopController } from './loop-controller.js';
import type { RepoContext } from './repo-context.js';
import { StreamingToolExecutor } from './streaming-tool-executor.js';
import type { TaskState } from './task-state.js';
import type { ChatFunction, HarnessStepEvent, ToolPermissionRule } from './types.js';
import { stepToolOutputPreview } from './tool-step-preview.js';
import type { RuntimeTelemetry } from './runtime-telemetry.js';
import {
  extractRunCommand,
  extractToolTargetPath,
} from './tool-target-path.js';
import { checkToolPreflight } from './harness-tool-preflight.js';
import { VerificationOutputBuffer } from './verification-output-buffer.js';
import type { HarnessPolicyStats } from './harness-policy-stats.js';
import {
  capturePreTurnWriteSnapshot,
  isIntentCheckpointWriteTool,
  recordPreTurnMissingFile,
} from './intent-checkpoint-turn-snapshot.js';
import {
  collectSessionTouchedPaths,
  touchSessionTouchedPaths,
} from './intent-checkpoint-store.js';
import { waitForIntentCheckpointCapture } from './intent-checkpoint-capture.js';
import { remapPathToWorkspace } from './workspace-snapshot.js';
import {
  diffInventoryTouchedPaths,
  extractLikelyWritePathsFromCommand,
  isShellWorkspaceTouchTool,
  isWorkspaceReadOnlyShellCommand,
  limitTrackedCommandDiff,
  listWorkspaceFileInventory,
  readOnlyCommandInventory,
  rememberBackgroundCommandInventory,
  discardPreCommandInventories,
  rememberPreCommandInventory,
  takeBackgroundCommandInventory,
  takePreCommandInventory,
} from './workspace-command-touch.js';
import {
  classifyRunCommandResult,
  extractRunCommandTaskId,
} from './run-command-result.js';
import { redactToolArguments } from '../tools/tool-argument-redaction.js';
import type { CompletionFactsView } from './completion-facts-view.js';
import { spillToolOutputToSession } from './tool-output-spill.js';

export interface ToolExecutorDeps {
  toolExecutor: ToolExecutor;
  loopController: LoopController;
  permissionRules: ToolPermissionRule[];
  /** 为 true 时跳过 confirm / onConfirm；显式 deny 规则仍生效 */
  skipPermissionChecks?: boolean;
  onConfirm?: (toolName: string, args: Record<string, any>, signal?: AbortSignal) => Promise<boolean>;
  /** 破坏性命令或工作区外写入确认。skipPermissionChecks 为 true 时不会调用。 */
  onShellMandatoryConfirm?: (
    request: import('./harness-permission-runtime.js').ShellMandatoryConfirmRequest,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  shellCollabActive?: boolean;
  workspaceRoot: string;
  lockedWorkspaceRoot?: string;
  referenceReads?: string[];
  runtimeTelemetry?: RuntimeTelemetry;
  /** 同路径 missing-file preflight 拦截次数。 */
  missingFileAttempts?: Map<string, number>;
  /** Harness 策略拦截 / 恢复统计。 */
  harnessPolicyStats?: HarnessPolicyStats;
  /** 会话 ID（Intent Checkpoint 写入前快照用） */
  sessionId?: string;
  /** 会话目录（Session manifest 跟踪用） */
  sessionDir?: string;
  /** 写前快照与 touched files 归属（子 Agent 记到父会话）；未设置时用 sessionDir / sessionId */
  checkpointOwner?: { sessionDir: string; sessionId: string };
  /** 子 Agent 执行前检查（写租约 / 只读 / git 限制）与命令改动回调 */
  agentScope?: import('./types.js').AgentToolScope;
  observationOnly?: (call: ToolCall) => boolean;
  /** 单次 LLM 输出上限；工具结果预算按「窗口 − 输出预留」计算 */
  agentMaxOutputTokens?: number;
}

function formatToolFailureOutput(error: string | undefined, rawOutput: string): string {
  const message = error ?? 'Unknown error';
  const body = rawOutput.trim();
  if (body) return `Tool execution error: ${message}\n\n${body}`;
  return `Tool execution error: ${message}`;
}

function observableToolArgs(tc: ToolCall): Record<string, any> {
  return redactToolArguments(tc.name, tc.arguments);
}

function isEnoentError(error: string | undefined, output: string): boolean {
  const text = `${error ?? ''}\n${output}`.toLowerCase();
  return /enoent|no such file|not found/.test(text);
}

interface PolicyBlockContext {
  deps: ToolExecutorDeps;
  tc: ToolCall;
  iteration: number;
  baseMessage: string;
  errorLabel: string;
  policyReason?: string;
  accessDenied?: true;
  hostKillLabel?: string;
  messages: UnifiedMessage[];
  onStep?: (event: HarnessStepEvent) => void;
  logger: HarnessLogger;
  taskState?: TaskState;
  repoContext?: RepoContext;
  policyBlockedSignatures: string[];
  countAsMissingFile?: boolean;
  outcome?: Extract<import('./types.js').ToolOutcome, 'policy_block' | 'user_denied'>;
}

/** 工具未执行的统一出口：写 tool 结果、计入 policyBlockedSignatures，不算进展也不算执行失败。 */
function emitHarnessPolicyBlock(
  ctx: PolicyBlockContext,
): void {
  const outcome = ctx.outcome ?? 'policy_block';
  const blockMessage = ctx.baseMessage;

  ctx.deps.harnessPolicyStats && (ctx.deps.harnessPolicyStats.policyBlockCount += 1);
  if (ctx.countAsMissingFile && ctx.deps.harnessPolicyStats) {
    ctx.deps.harnessPolicyStats.missingFileBlockCount += 1;
  }

  ctx.logger.toolResult(ctx.tc.name, false, blockMessage.length, ctx.errorLabel);
  ctx.onStep?.({ type: 'tool_denied', iteration: ctx.iteration, toolName: ctx.tc.name });
  ctx.messages.push({
    role: 'tool',
    content: blockMessage,
    toolCallId: ctx.tc.id,
  });
  ctx.policyBlockedSignatures.push(toolCallSignature(ctx.tc));
  ctx.deps.runtimeTelemetry?.recordTool({
    round: ctx.iteration,
    toolName: ctx.tc.name,
    success: false,
    outcome,
    policyReason: ctx.policyReason ?? ctx.errorLabel,
    outputLength: blockMessage.length,
  });
  if (ctx.policyReason === 'host_kill' || ctx.policyReason === 'shell_hard_block') {
    ctx.deps.runtimeTelemetry?.recordHostGuardBlock({
      round: ctx.iteration,
      toolName: ctx.tc.name,
      matchLabel: ctx.hostKillLabel,
      source: 'preflight',
    });
  }
  ctx.onStep?.({
    type: 'tool_result',
    iteration: ctx.iteration,
    toolCallId: ctx.tc.id,
    toolName: ctx.tc.name,
    toolSuccess: false,
    toolOutcome: outcome,
    ...(ctx.accessDenied && { accessDenied: true }),
    toolOutput: stepToolOutputPreview(ctx.tc.name, blockMessage),
    toolError: ctx.policyReason ?? ctx.errorLabel,
    toolArgs: observableToolArgs(ctx.tc),
  });
  ctx.taskState?.recordToolResult(ctx.tc, {
    success: false,
    output: blockMessage,
    error: ctx.policyReason ?? ctx.errorLabel,
  });
  ctx.repoContext?.recordToolResult(ctx.tc, {
    success: false,
    output: blockMessage,
    error: ctx.policyReason ?? ctx.errorLabel,
  });
  ctx.deps.loopController.recordToolCalls(1);
}

export interface ExecuteToolCallsStreamingArgs {
  editCheckpoint?: { pending: boolean; commands: string };
  toolCalls: ToolCall[];
  messages: UnifiedMessage[];
  logger: HarnessLogger;
  onStep?: (event: HarnessStepEvent) => void;
  harnessAbortSignal?: AbortSignal;
  taskState?: TaskState;
  repoContext?: RepoContext;
  chatFn?: ChatFunction;
  currentTools?: ToolDefinition[];
  completionFacts?: CompletionFactsView;
  verificationOutputBuffer?: VerificationOutputBuffer;
  /** 本 Harness run 内已拒绝的 Shell mandatory-confirm 键。 */
  shellMandatoryConfirmDenials?: Set<string>;
}

export interface ToolExecutionStats {
  /** Transient execution facts. Never infer structured results from a clipped message. */
  resultsById?: ReadonlyMap<string, import('../tools/types.js').ToolResult>;
  commandResults: Map<string, NonNullable<ReturnType<typeof classifyRunCommandResult>>>;
  /** 真实执行失败（用于熔断 / 重复失败统计） */
  failedCount: number;
  totalCount: number;
  failedSignatures: string[];
  /** Harness 策略拒绝（preflight / delegate gate / 权限），不计入 failedCount */
  policyBlockedSignatures: string[];
  /** 通过执行前后工作区清单确认产生修改的 run_command 调用。 */
  workspaceMutatedRunCommandIds: string[];
  /** 每条实际执行的命令对应的工作区版本，不含本命令及后续工具的写入。 */
  workspaceMutationVersionBeforeRunCommand: Record<string, number>;
}

const taskStateInventoryScopes = new WeakMap<TaskState, string>();
let taskStateInventoryScopeSequence = 0;

/** 命令里能看出写入目标时只扫描这些路径；npm test 这类未知写入仍全树扫描。 */
function inventoryScopeForToolCall(tc: ToolCall): string[] | undefined {
  if (tc.name !== 'run_command' && tc.name !== 'shell_exec') return undefined;
  const command = extractRunCommand(tc.arguments);
  if (!command) return undefined;
  const paths = extractLikelyWritePathsFromCommand(command);
  return paths.length > 0 ? paths : undefined;
}

function commandInventoryScopeFor(
  deps: ToolExecutorDeps,
  taskState: TaskState | undefined,
): string {
  const base = `${deps.workspaceRoot.replace(/\\/g, '/')}::${deps.sessionId ?? 'default'}`;
  if (!taskState) return base;
  const existing = taskStateInventoryScopes.get(taskState);
  if (existing) return existing;
  taskStateInventoryScopeSequence = taskStateInventoryScopeSequence >= Number.MAX_SAFE_INTEGER
    ? 1
    : taskStateInventoryScopeSequence + 1;
  const scope = `${base}::run-${taskStateInventoryScopeSequence}`;
  taskStateInventoryScopes.set(taskState, scope);
  return scope;
}

/**
 * 使用 StreamingToolExecutor 执行工具调用。
 *
 * 并行安全的工具（isConcurrencySafe）并行执行，
 * 非并行安全的工具串行执行。
 * 每个工具执行前检查权限和用户中断。
 * 中断时为未完成的 tool_use 补齐错误 tool_result。
 *
 * @returns 工具执行统计（用于连续失败熔断判断）
 */
export async function executeToolCallsStreaming(
  deps: ToolExecutorDeps,
  args: ExecuteToolCallsStreamingArgs,
): Promise<ToolExecutionStats> {
  const {
    toolCalls,
    messages,
    logger,
    onStep,
    harnessAbortSignal,
    taskState,
    repoContext,
    chatFn,
    currentTools,
    completionFacts,
    verificationOutputBuffer,
    shellMandatoryConfirmDenials,
  } = args;

  const streamingExecutor = new StreamingToolExecutor(
    deps.toolExecutor,
    onStep ? (toolCallId, toolName, chunk) => {
      onStep({
        type: 'tool_output',
        toolCallId,
        toolName,
        content: chunk,
      });
    } : undefined,
    harnessAbortSignal,
  );
  const iteration = deps.loopController.getState().currentRound;
  let directFailedCount = 0;
  let directTotalCount = 0;
  const directFailedSignatures: string[] = [];
  const policyBlockedSignatures: string[] = [];
  const workspaceMutatedRunCommandIds = new Set<string>();
  const workspaceMutationVersionBeforeRunCommand: Record<string, number> = Object.create(null);
  const commandResults: ToolExecutionStats['commandResults'] = new Map();
  let needsCheck = args.editCheckpoint?.pending;
  const commandInventoryScope = commandInventoryScopeFor(deps, taskState);
  const checkpointSessionId = deps.checkpointOwner?.sessionId ?? deps.sessionId;
  const checkpointSessionDir = deps.checkpointOwner?.sessionDir ?? deps.sessionDir;
  const harnessOwnedDirs = [deps.sessionDir, checkpointSessionDir]
    .filter((dir): dir is string => typeof dir === 'string' && dir.length > 0);
  const offered = currentTools
    ? new Map(currentTools.map(tool => [tool.name, tool]))
    : undefined;

  await waitForIntentCheckpointCapture(checkpointSessionId);

  // 第一遍：权限检查 + 提交到流式执行器
  const submittedIds = new Set<string>();
  for (const tc of toolCalls) {
    // 检查用户中断
    if (deps.loopController.isAborted()) {
      yieldMissingToolResults(toolCalls, submittedIds, messages);
      break;
    }

    // LLM 输出、checkpoint salvage 或外部恢复数据都不得调用本轮未暴露的工具。
    // 此校验必须位于底层 ToolExecutor 之前。
    const definition = offered?.get(tc.name);
    if (offered && (!definition || !allowedMcpChoices(definition, tc.arguments))) {
      emitHarnessPolicyBlock({
        deps,
        tc,
        iteration,
        baseMessage: definition ? '[Harness / Tool Policy] Choose an operation permitted by the current tool schema.'
          : `[Harness / Tool Policy] Tool "${tc.name}" is not available in this turn.`,
        errorLabel: definition ? 'Operation outside allowed choices' : 'Tool not available in current turn',
        policyReason: definition ? 'mcp_operation_not_allowed' : 'tool_not_available_this_turn',
        messages,
        onStep,
        logger,
        taskState,
        repoContext,
        policyBlockedSignatures,
      });
      directTotalCount++;
      submittedIds.add(tc.id);
      continue;
    }

    const agentBlock = deps.agentScope?.checkBeforeTool(tc);
    if (agentBlock) {
      emitHarnessPolicyBlock({
        deps,
        tc,
        iteration,
        baseMessage: agentBlock.message,
        errorLabel: 'Sub-agent policy block',
        policyReason: agentBlock.reason,
        accessDenied: agentBlock.accessDenied,
        messages,
        onStep,
        logger,
        taskState,
        repoContext,
        policyBlockedSignatures,
      });
      directTotalCount++;
      submittedIds.add(tc.id);
      continue;
    }

    // An observation never grants permission to perform the effect. A real
    // policy denial is reportable; a skipped write is not proof of a denial.
    const permission = resolveToolPermission(tc, deps.permissionRules);
    const observeOnly = deps.agentScope?.observationOnly ?? deps.observationOnly;
    if (observeOnly && !isReadOnlyCall(tc, definition) && observeOnly(tc)) {
      const denied = permission.permission === 'deny';
      emitHarnessPolicyBlock({
        deps, tc, iteration, messages, onStep, logger, taskState, repoContext, policyBlockedSignatures,
        baseMessage: denied ? `Tool ${tc.name} denied by policy.`
          : 'Observation only. This operation could change state and was not executed. Permission is unverified.',
        errorLabel: denied ? 'Tool denied by policy' : 'Observation only',
        policyReason: denied ? 'permission_deny' : 'observation_only',
        accessDenied: denied ? true : undefined,
      });
      directTotalCount++;
      submittedIds.add(tc.id);
      continue;
    }

    // A one-call exception is independent of ordinary permission preferences.
    let access: ReturnType<typeof planSandboxAccess>;
    try {
      access = planSandboxAccess(tc, deps.workspaceRoot, harnessAbortSignal);
    } catch (err) {
      emitHarnessPolicyBlock({
        deps, tc, iteration, baseMessage: '[Sandbox] '+(err as Error).message,
        errorLabel: 'Sandbox access denied', policyReason: 'sandbox_access_denied',
        messages, onStep, logger, taskState, repoContext, policyBlockedSignatures,
      });
      directTotalCount++;
      submittedIds.add(tc.id);
      continue;
    }

    // ── 权限检查：Shell mandatory confirm / Shell 文件 confirm / 显式规则 / 破坏性兜底 ──
    const shellCollabActive = deps.shellCollabActive === true;
    const isShellCommandTool = shellCollabActive && isShellCollabCommandTool(tc.name);
    const needsShellMandatoryConfirm = isShellMandatoryConfirmCommandTool(tc.name)
      && (tc.name === 'run_command' || shellCollabActive);
    let shellMandatoryConfirmApproved = false;

    if (needsShellMandatoryConfirm) {
        const mandatory = resolveShellMandatoryConfirm(tc, {
          sessionId: deps.sessionId ?? 'default',
          workspaceRoot: deps.workspaceRoot,
          lockedWorkspaceRoot: deps.lockedWorkspaceRoot,
          skipPermissionChecks: deps.skipPermissionChecks === true,
        });

        if (mandatory.hardBlocked) {
          emitHarnessPolicyBlock({
            deps,
            tc,
            iteration,
            baseMessage: mandatory.hardBlockMessage ?? '[Sandbox / Blocked]',
            errorLabel: 'Shell hard block',
            policyReason: 'shell_hard_block',
            accessDenied: true,
            messages,
            onStep,
            logger,
            taskState,
            repoContext,
            policyBlockedSignatures,
          });
          directTotalCount++;
          submittedIds.add(tc.id);
          continue;
        }

        if (mandatory.required && mandatory.request &&
            !(access?.request.mode === 'command' && mandatory.request.risk.category === OUTSIDE_WORKSPACE_WRITE_CATEGORY)) {
          const req = mandatory.request;
          const denialKey = shellMandatoryConfirmKey(req);
          const commandNotExecutedHint = isShellCollabCommandTool(tc.name)
            ? `Command was not written to PTY: ${req.commandDisplay}`
            : `Command was not executed: ${req.commandDisplay}`;
          const outsideWriteHint = req.risk.category === OUTSIDE_WORKSPACE_WRITE_CATEGORY
            ? `\n${OUTSIDE_WORKSPACE_WRITE_DENIAL_HINT}`
            : '';
          if (shellMandatoryConfirmDenials?.has(denialKey)) {
            emitHarnessPolicyBlock({
              deps,
              tc,
              iteration,
              baseMessage: `[Harness / Shell Confirm Policy] This exact command was already denied in the current run. ${commandNotExecutedHint}${outsideWriteHint}`,
              errorLabel: 'Shell mandatory confirmation previously denied',
              policyReason: 'shell_mandatory_confirm_previously_denied',
              messages,
              onStep,
              logger,
              taskState,
              repoContext,
              policyBlockedSignatures,
            });
            directTotalCount++;
            submittedIds.add(tc.id);
            continue;
          }

          if (!deps.onShellMandatoryConfirm) {
            emitHarnessPolicyBlock({
              deps,
              tc,
              iteration,
              baseMessage: `Tool ${tc.name} requires shell mandatory confirmation but no handler is configured.${outsideWriteHint}`,
              errorLabel: 'Shell mandatory confirmation required but no handler is configured',
              policyReason: 'shell_mandatory_confirm_no_handler',
              messages,
              onStep,
              logger,
              taskState,
              repoContext,
              policyBlockedSignatures,
            });
            directTotalCount++;
            submittedIds.add(tc.id);
            continue;
          }

          const confirmToolName = formatConfirmToolName(tc);
          onStep?.({
            type: 'tool_confirm',
            iteration,
            toolName: confirmToolName,
            toolArgs: observableToolArgs(tc),
          });
          const confirm = deps.onShellMandatoryConfirm;
          const allowed = await awaitApproval(harnessAbortSignal, () =>
            harnessAbortSignal ? confirm(req, harnessAbortSignal) : confirm(req));
          if (!allowed) {
            shellMandatoryConfirmDenials?.add(denialKey);
            emitHarnessPolicyBlock({
              deps,
              tc,
              iteration,
              baseMessage: `User denied shell command or confirmation timed out (confirmation_timeout). `
                + commandNotExecutedHint
                + outsideWriteHint,
              errorLabel: 'Shell mandatory confirmation denied or timed out',
              policyReason: 'shell_mandatory_confirm_denied',
              outcome: 'user_denied',
              messages,
              onStep,
              logger,
              taskState,
              repoContext,
              policyBlockedSignatures,
            });
            directTotalCount++;
            submittedIds.add(tc.id);
            continue;
          }
          shellMandatoryConfirmApproved = true;
        }
    }

    // Shell 命令工具（shell_exec 等）未命中 mandatory 时不进入普通 permission。
    // skipPermissionChecks 跳过 confirm，包括 Shell 协作里的文件工具确认。显式 deny 仍生效。
    const runPermissionChecks = !isShellCommandTool;
    const capture = tc.name === 'browser' && tc.arguments.action === 'screenshot';
    const runConfirmChecks = capture || !deps.skipPermissionChecks;
    if (runPermissionChecks) {
      if (permission.permission === 'deny') {
        emitHarnessPolicyBlock({
          deps,
          tc,
          iteration,
          baseMessage: `Tool ${tc.name} denied by policy${permission.reason ? `: ${permission.reason}` : ''}. Please use a different approach or ask the user.`,
          errorLabel: permission.reason ?? 'Tool denied by policy',
          policyReason: 'permission_deny',
          accessDenied: true,
          messages,
          onStep,
          logger,
          taskState,
          repoContext,
          policyBlockedSignatures,
        });
        directTotalCount++;
        submittedIds.add(tc.id);
        continue;
      }

      // Sending pixels to a vision provider always needs an interactive decision.
      if (capture) permission.permission = 'confirm';
      if (runConfirmChecks && permission.permission === 'confirm' && !deps.onConfirm) {
        emitHarnessPolicyBlock({
          deps,
          tc,
          iteration,
          baseMessage: `Tool ${tc.name} requires confirmation but no confirmation handler is configured${permission.reason ? `: ${permission.reason}` : ''}. Please use a different approach or ask the user.`,
          errorLabel: permission.reason ?? 'Confirmation required but no confirmation handler is configured',
          policyReason: 'permission_confirm_no_handler',
          messages,
          onStep,
          logger,
          taskState,
          repoContext,
          policyBlockedSignatures,
        });
        directTotalCount++;
        submittedIds.add(tc.id);
        continue;
      }

      if (
        runConfirmChecks
        && permission.permission === 'confirm'
        && deps.onConfirm
        && !(shellMandatoryConfirmApproved && tc.name === 'run_command')
      ) {
        const confirmToolName = formatConfirmToolName(tc);
        onStep?.({ type: 'tool_confirm', iteration, toolName: confirmToolName, toolArgs: observableToolArgs(tc) });
        const confirm = deps.onConfirm;
        const allowed = await awaitApproval(harnessAbortSignal, () =>
          harnessAbortSignal ? confirm(confirmToolName, tc.arguments, harnessAbortSignal) : confirm(confirmToolName, tc.arguments));
        if (!allowed) {
          emitHarnessPolicyBlock({
            deps,
            tc,
            iteration,
            baseMessage: `User denied tool ${tc.name}. Please try a different approach to complete the task, or ask the user.`,
            errorLabel: 'User denied execution',
            policyReason: 'user_denied',
            outcome: 'user_denied',
            messages,
            onStep,
            logger,
            taskState,
            repoContext,
            policyBlockedSignatures,
          });
          directTotalCount++;
          submittedIds.add(tc.id);
          continue;
        }
      }
    }

    try {
      if (access) {
        const confirm = deps.onConfirm;
        const request = access.request;
        const approved = confirm && await awaitApproval(harnessAbortSignal, () =>
          confirm('sandbox_access', request, harnessAbortSignal));
        if (!approved || harnessAbortSignal?.aborted) throw Error('跨目录操作未获授权，未执行。');
      }
    } catch (err) {
      emitHarnessPolicyBlock({
        deps, tc, iteration, baseMessage: '[Sandbox] '+(err as Error).message,
        errorLabel: 'Sandbox access denied', policyReason: 'sandbox_access_denied',
        messages, onStep, logger, taskState, repoContext, policyBlockedSignatures,
      });
      directTotalCount++;
      submittedIds.add(tc.id);
      continue;
    }

    if (needsCheck && isIntentCheckpointWriteTool(tc.name)) {
      emitHarnessPolicyBlock({
        deps, tc, iteration, messages, onStep, logger, taskState, repoContext, policyBlockedSignatures,
        baseMessage: 'The user requested a check between edits. Inspect the result before editing again. Required checks: ' +
          args.editCheckpoint?.commands,
        errorLabel: 'Intermediate verification required', policyReason: 'incremental_verification',
      });
      directTotalCount++;
      submittedIds.add(tc.id);
      continue;
    }
    // Harness preflight：工作区边界 / dist 读取 / missing file / shell sandbox
    const preflight = checkToolPreflight({
      sandboxGrant: access?.grant,
      toolName: tc.name,
      args: tc.arguments,
      completionFacts,
      workspaceRoot: deps.workspaceRoot,
      lockedWorkspaceRoot: deps.lockedWorkspaceRoot,
      missingFileAttempts: deps.missingFileAttempts,
    });
    if (preflight.blocked) {
      emitHarnessPolicyBlock({
        deps,
        tc,
        iteration,
        baseMessage: preflight.message ?? '[Harness / Preflight] Tool execution denied.',
        errorLabel: preflight.reason ?? 'Preflight block',
        policyReason: preflight.reason ?? 'preflight',
        hostKillLabel: preflight.hostKillLabel,
        messages,
        onStep,
        logger,
        taskState,
        repoContext,
        policyBlockedSignatures,
        countAsMissingFile: preflight.reason === 'missing_file'
          || preflight.reason === 'missing_file_repeat',
      });
      directTotalCount++;
      submittedIds.add(tc.id);
      continue;
    }

    const targetPath = extractToolTargetPath(tc.name, tc.arguments);
    const snapshotPaths = new Set<string>();
    if (targetPath && (isIntentCheckpointWriteTool(tc.name) || tc.name === 'read_file')) {
      snapshotPaths.add(targetPath);
    }
    for (const p of collectSessionTouchedPaths(tc.name, tc.arguments)) snapshotPaths.add(p);
    for (const p of snapshotPaths) {
      await capturePreTurnWriteSnapshot(checkpointSessionId, deps.workspaceRoot, p);
    }
    if (
      commandInventoryScope
      && tc.id
      && isShellWorkspaceTouchTool(tc.name, tc.arguments)
    ) {
      const command = extractRunCommand(tc.arguments);
      rememberPreCommandInventory(
        commandInventoryScope,
        tc.id,
        command && isWorkspaceReadOnlyShellCommand(command)
          ? readOnlyCommandInventory()
          : await listWorkspaceFileInventory(deps.workspaceRoot, {
            scopeRelPaths: inventoryScopeForToolCall(tc),
            excludeDirs: harnessOwnedDirs,
          }),
      );
    }

    // ── 提交到流式执行器 ──
    logger.toolCall(tc.name, tc.arguments);
    onStep?.({ type: 'tool_call', iteration, toolCallId: tc.id, toolName: tc.name, toolArgs: observableToolArgs(tc) });
    onStep?.({
      type: 'tool_progress',
      iteration,
      phase: 'running',
      toolName: tc.name,
      content: toolExecutionUserHint(tc.name),
    });
    withSandboxGrant(access?.grant, () => streamingExecutor.submit(tc));
    if (args.editCheckpoint && isIntentCheckpointWriteTool(tc.name)) needsCheck = true;
    submittedIds.add(tc.id);
  }

  // 第二遍：等待所有已提交的工具完成，收集结果
  const results = await streamingExecutor.flush();
  const siblingToolMutationPaths = new Set<string>();
  for (const { toolCall, result } of results) {
    if (!result.success || toolCall.name === 'run_command') continue;
    for (const touched of collectSessionTouchedPaths(toolCall.name, toolCall.arguments)) {
      const remapped = remapPathToWorkspace(deps.workspaceRoot, touched) ?? touched;
      siblingToolMutationPaths.add(normalizeInventoryPath(remapped));
    }
  }
  const processedIds = new Set<string>();
  let failedCount = directFailedCount;
  const failedSignatures: string[] = [...directFailedSignatures];
  const contextWindowTokens = readEffectiveContextWindowTokens();
  let usedContextTokens = resolveCompactionUsage({
    messages,
    tools: currentTools,
    lastApiPromptTokens: deps.loopController.getLiveApiPromptTokens(),
  }).effectiveUsed;

  // 中断时 flush 只返回已跑完的工具；这些副作用已发生，照常写结果并记账，未完成的才补 interrupted。
  for (const sr of results) {
    const { toolCall: tc, result } = sr;
    const output = result.success
      ? result.output
      : formatToolFailureOutput(result.error, result.output);

    if (!result.success) {
      failedCount++;
      failedSignatures.push(toolCallSignature(tc));
      if (isEnoentError(result.error, result.output) && deps.harnessPolicyStats) {
        deps.harnessPolicyStats.enoentExecutionCount += 1;
      }
      if (
        isEnoentError(result.error, result.output)
        && deps.missingFileAttempts
        && tc.name === 'read_file'
      ) {
        const missingPath = typeof tc.arguments.path === 'string'
          ? tc.arguments.path
          : (typeof tc.arguments.file_path === 'string' ? tc.arguments.file_path : undefined);
        if (missingPath) {
          const next = (deps.missingFileAttempts.get(missingPath) ?? 0) + 1;
          deps.missingFileAttempts.set(missingPath, next);
        }
      }
      if (tc.name === 'run_command' && verificationOutputBuffer) {
        const command = extractRunCommand(tc.arguments);
        if (command) {
          verificationOutputBuffer.recordFailed(command, output);
        }
      }
    }

    let preInv = commandInventoryScope && tc.id
      ? takePreCommandInventory(commandInventoryScope, tc.id)
      : undefined;
    const runClassification = tc.name === 'run_command'
      ? classifyRunCommandResult(tc.arguments, output, result.success)
      : null;
    if (runClassification) {
      // Bind evidence to the version at this result, before accounting for
      // the command's own writes or any later writes in the same batch.
      commandResults.set(tc.id, runClassification);
      if (taskState) workspaceMutationVersionBeforeRunCommand[tc.id] = taskState.snapshot().workspaceMutationVersion;
    }
    const taskId = tc.name === 'run_command'
      ? extractRunCommandTaskId(tc.arguments, output)
      : null;
    if (
      preInv
      && commandInventoryScope
      && taskId
      && runClassification?.kind === 'background_start'
    ) {
      rememberBackgroundCommandInventory(commandInventoryScope, taskId, preInv);
      preInv = undefined;
    }
    const action = String(tc.arguments?.action ?? '').toLowerCase();
    const backgroundTerminal = runClassification?.kind === 'background_completed'
      || runClassification?.kind === 'background_failed'
      || action === 'stop';
    const backgroundInv = commandInventoryScope && taskId && backgroundTerminal
      ? takeBackgroundCommandInventory(commandInventoryScope, taskId)
      : undefined;
    const inventoryBefore = preInv ?? backgroundInv;
    let commandInventoryDiff:
      | (ReturnType<typeof diffInventoryTouchedPaths> & { bulkCreatedSkipped: number })
      | undefined;
    if (inventoryBefore) {
      const after = inventoryBefore.readOnlyCommand
        ? inventoryBefore
        : await listWorkspaceFileInventory(deps.workspaceRoot, {
          baseline: inventoryBefore,
          scopeRelPaths: inventoryBefore.scopeRelPaths,
          excludeDirs: harnessOwnedDirs,
        });
      const fullDiff = diffInventoryTouchedPaths(deps.workspaceRoot, inventoryBefore, after);
      commandInventoryDiff = limitTrackedCommandDiff(fullDiff);
      if (commandInventoryDiff.bulkCreatedSkipped > 0) {
        console.info(
          `[harness] 命令新建 ${commandInventoryDiff.bulkCreatedSkipped} 个文件，按批量产物处理，不逐个记入会话改动`,
        );
      }
      deps.agentScope?.onCommandWorkspaceChange?.(tc, commandInventoryDiff);
      const mutationVersionBefore = taskState?.snapshot().workspaceMutationVersion;
      const touchedPaths = [
        ...commandInventoryDiff.created,
        ...fullDiff.changed,
        ...fullDiff.deleted,
      ].filter(touched =>
        !siblingToolMutationPaths.has(normalizeInventoryPath(touched)),
      );
      if (commandInventoryDiff.incomplete) {
        touchedPaths.push('[workspace-inventory-incomplete]');
      }
      // Bulk output still invalidates receipts, without retaining thousands of generated files.
      if (commandInventoryDiff.bulkCreatedSkipped) touchedPaths.push('[bulk-output]');
      taskState?.recordCommandWorkspaceMutation(touchedPaths);
      if (tc.name === 'run_command' && touchedPaths.length > 0) {
        workspaceMutatedRunCommandIds.add(tc.id);
        if (mutationVersionBefore !== undefined) {
          workspaceMutationVersionBeforeRunCommand[tc.id] = mutationVersionBefore;
        }
      }
    } else if (commandInventoryScope && taskId && backgroundTerminal) {
      const mutationVersionBefore = taskState?.snapshot().workspaceMutationVersion;
      taskState?.recordCommandWorkspaceMutation(['[background-inventory-missing]']);
      workspaceMutatedRunCommandIds.add(tc.id);
      if (mutationVersionBefore !== undefined) {
        workspaceMutationVersionBeforeRunCommand[tc.id] = mutationVersionBefore;
      }
    }
    if (result.success && checkpointSessionDir && checkpointSessionId) {
      const touchedPaths = collectSessionTouchedPaths(tc.name, tc.arguments)
        .map((p) => remapPathToWorkspace(deps.workspaceRoot, p) ?? p)
        .filter(Boolean);
      if (commandInventoryDiff) {
        for (const created of commandInventoryDiff.created) {
          recordPreTurnMissingFile(checkpointSessionId, deps.workspaceRoot, created);
          touchedPaths.push(created);
        }
        // 不把 mtime 变化的已有文件算进会话改动：npm test 等会误伤 lockfile。
        // 命令里写明的删除/改写路径已由 collectSessionTouchedPaths 覆盖。
      }
      if (touchedPaths.length) {
        await touchSessionTouchedPaths(checkpointSessionDir, checkpointSessionId, touchedPaths, deps.workspaceRoot).catch((err) => {
          console.debug(
            '[harness] touch session paths failed:',
            err instanceof Error ? err.message : err,
          );
        });
      }
    }

    logger.toolResult(tc.name, result.success, output.length, result.error);
    deps.runtimeTelemetry?.recordTool({
      round: iteration,
      toolName: tc.name,
      success: result.success,
      outcome: result.success ? 'executed' : 'execution_fail',
      outputLength: output.length,
    });
    onStep?.({
      type: 'tool_result',
      iteration,
      toolCallId: tc.id,
      toolName: tc.name,
      toolSuccess: result.success,
      toolOutcome: result.success ? 'executed' : 'execution_fail',
      toolOutput: stepToolOutputPreview(tc.name, output),
      toolError: result.success ? undefined : result.error,
      toolArgs: observableToolArgs(tc),
    });

    const budget = resolveToolResultBudget({
      toolName: tc.name,
      success: result.success,
      contextWindowTokens,
      effectiveUsedTokens: usedContextTokens,
      metadataMaxChars: getToolMetadata(tc.name).maxResultSizeChars,
      maxOutputTokens: deps.agentMaxOutputTokens,
    });
    const readRange = result.success ? result.readRange : undefined;
    let spillPath: string | undefined;
    if (shouldSpillToolResult(output, budget, readRange) && deps.sessionDir && deps.sessionId && tc.id) {
      spillPath = await spillToolOutputToSession({
        sessionDir: deps.sessionDir,
        sessionId: deps.sessionId,
        toolCallId: tc.id,
        content: output,
      }) ?? undefined;
    }
    const spillFailed = !spillPath
      && exceedsToolResultBudget(output, budget)
      && toolResultNeedsSpill(budget, readRange);
    const shaped = shapeToolResult({ toolName: tc.name, output, budget, readRange, spillPath });
    const meta = shaped.meta;

    const rawReadPath = tc.name === 'read_file' ? (tc.arguments?.path ?? tc.arguments?.filePath) : undefined;
    const rereadPath = meta.path ?? (typeof rawReadPath === 'string' && rawReadPath.trim() ? rawReadPath : undefined);
    if (rereadPath) {
      const span: [number, number] | undefined = meta.lines
        ? [meta.lines.start, meta.lines.end]
        : meta.omittedLines?.[0];
      const reread = findRereadTarget(messages, rereadPath, span);
      if (reread) {
        meta.rereadOf = reread.toolCallId;
        deps.runtimeTelemetry?.recordToolResultReread({
          round: iteration,
          toolCallId: tc.id,
          rereadOf: reread.toolCallId,
          reason: reread.reason,
          path: rereadPath,
          ...(span ? { lines: span } : {}),
          injectedTokens: meta.injectedTokens,
        });
      }
    }
    if (meta.strategy !== 'full') {
      deps.runtimeTelemetry?.recordToolResultBudget({
        round: iteration,
        toolName: tc.name,
        toolCallId: tc.id,
        strategy: meta.strategy,
        originalChars: meta.originalChars,
        originalTokens: meta.originalTokens,
        injectedChars: meta.injectedChars,
        injectedTokens: meta.injectedTokens,
        capTokens: budget.capTokens,
        capChars: budget.capChars,
        capSource: budget.source,
        path: meta.path,
        omittedLines: meta.omittedLines,
        omittedChars: meta.omittedChars,
        spilled: Boolean(spillPath),
        ...(spillFailed ? { spillFailed: true } : {}),
      });
    } else if (result.readRangeRejected) {
      const rejected = result.readRangeRejected;
      deps.runtimeTelemetry?.recordToolResultBudget({
        round: iteration,
        toolName: tc.name,
        toolCallId: tc.id,
        strategy: 'range_error',
        originalChars: 0,
        originalTokens: rejected.requestedTokens,
        injectedChars: output.length,
        injectedTokens: estimateStringTokens(output),
        capTokens: rejected.capTokens,
        capSource: 'tier',
        path: rejected.path,
        omittedLines: [[rejected.startLine, rejected.endLine]],
        spilled: false,
      });
    }

    if (tc.name === 'remember_project') {
      meta.memoryWriteSucceeded = result.success && Boolean(result.receipt?.target);
    }
    meta.success = result.success;
    const keepMeta = !result.success || meta.strategy !== 'full' || tc.name === 'read_file' || Boolean(meta.spillPath)
      || meta.memoryWriteSucceeded !== undefined || isReusableLocalRead(tc.name,meta.originalChars);
    // 落盘失败时不能只留裁剪版：content 保存原文，注入视图写进封存字段。
    messages.push(spillFailed && shaped.view !== output
      ? {
        role: 'tool',
        content: output,
        toolCallId: tc.id,
        apiSealedContent: shaped.view,
        apiSealedBy: 'resultBudget',
        toolResultMeta: meta,
      }
      : {
        role: 'tool',
        content: shaped.view,
        toolCallId: tc.id,
        ...(keepMeta ? { toolResultMeta: meta } : {}),
      });
    usedContextTokens += meta.injectedTokens + 4;

    taskState?.recordToolResult(tc, result);
    repoContext?.recordToolResult(tc, result);

    processedIds.add(tc.id);
    deps.loopController.recordToolCalls(1);
  }

  // 如果中断发生，为未处理的工具补齐 tool_result
  if (deps.loopController.isAborted()) {
    yieldMissingToolResults(toolCalls, processedIds, messages);
    if (commandInventoryScope) {
      discardPreCommandInventories(
        commandInventoryScope,
        [...submittedIds].filter((id) => !processedIds.has(id)),
      );
    }
  }

  return {
    failedCount,
    totalCount: results.length + directTotalCount,
    resultsById: new Map(results.map(({ toolCall, result }) => [toolCall.id, result])),
    failedSignatures,
    policyBlockedSignatures,
    workspaceMutatedRunCommandIds: [...workspaceMutatedRunCommandIds],
    commandResults,
    workspaceMutationVersionBeforeRunCommand,
  };
}

function normalizeInventoryPath(value: string): string {
  const normalized = value.replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}


/**
 * 为未完成的 tool_use 补齐错误 tool_result。
 *
 * 中断或错误时，API 要求每个 tool_use 都有对应的 tool_result，
 * 否则下一轮调用会报错。
 */
export function yieldMissingToolResults(
  toolCalls: ToolCall[],
  completedIds: Set<string>,
  messages: UnifiedMessage[],
): void {
  for (const tc of toolCalls) {
    if (completedIds.has(tc.id)) continue;
    // 检查消息中是否已有此 tool_result（权限拒绝等情况）
    const hasResult = messages.some(m => m.role === 'tool' && m.toolCallId === tc.id);
    if (hasResult) continue;

    messages.push({
      role: 'tool',
      content: 'Tool execution was interrupted.',
      toolCallId: tc.id,
    });
  }
}
