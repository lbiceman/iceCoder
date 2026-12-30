import { createHash } from 'node:crypto';
import { mismatchedRunCommandId } from './run-command-result.js';
import type { ToolCall, UnifiedMessage } from '../llm/types.js';
import { getToolMetadata, isReadOnlyCall } from '../tools/tool-metadata.js';
import type {
  ToolEffect,
  ToolReceipt,
  ToolResult,
  ToolResultStatus,
  ToolRisk,
} from '../tools/types.js';
import {
  isDestructiveToolCall,
  toolCallSignature,
} from './harness-permission-runtime.js';

export type OperationDisposition =
  | 'executed'
  | 'execution_fail'
  | 'policy_block'
  | 'user_denied';

export type OperationReversibility =
  | 'reversible'
  | 'compensatable'
  | 'irreversible';

export interface OperationOutcome {
  toolCallId: string;
  toolName: string;
  status: ToolResultStatus;
  effect: ToolEffect;
  risk: ToolRisk;
  disposition: OperationDisposition;
  scope: string;
  receipt?: ToolReceipt;
  error?: string;
  at: number;
  /** 操作发生后的回退能力；旧调用方可不提供。 */
  reversibility?: OperationReversibility;
  /** 标记从旧 checkpoint 补建、并非真实工具回执的结果。 */
  legacySynthetic?: boolean;
}

export interface NormalizeOperationOutcomeOptions {
  disposition?: OperationDisposition;
  now?: () => number;
}

export interface CollectToolOperationOutcomesOptions {
  toolCalls: readonly ToolCall[];
  messages: readonly UnifiedMessage[];
  resultsById?: ReadonlyMap<string, ToolResult>;
  failedSignatures?: readonly string[];
  policyBlockedSignatures?: readonly string[];
  now?: () => number;
}

export class OperationOutcomeLedger {
  private readonly outcomesByScope = new Map<string, OperationOutcome>();
  private readonly outcomesById = new Map<string, OperationOutcome>();

  record(outcome: OperationOutcome): void {
    const copy = cloneOperationOutcome(outcome);
    // Only the spawner attests to the identity of a resumed worker. One
    // successful sibling must never replace an unrelated failed delivery.
    if (copy.toolName === 'task' && copy.receipt?.resumedFrom && copy.receipt.operationId) {
      const prior = this.outcomesByScope.get('operation:task:' + copy.receipt.resumedFrom);
      if (prior?.status === 'failed' && prior.toolName === 'task') {
        this.outcomesByScope.delete(prior.scope);
        if (this.outcomesById.get(prior.toolCallId) === prior) this.outcomesById.delete(prior.toolCallId);
      }
    }
    // Reading the target of a failed write does not repair that write.
    // Background status calls with an operation ID still settle their job.
    const current = this.outcomesByScope.get(copy.scope);
    if (copy.effect === 'observe' && copy.scope.startsWith('target:') &&
        current && current.effect !== 'observe' && current.status !== 'completed') {
      copy.scope = 'observation:' + copy.scope;
    }
    // Provider IDs are local to a turn. Reusing one for a different target
    // must not erase a failure or detach the newer target's ID lookup.
    const superseded = this.outcomesByScope.get(copy.scope);
    if (superseded && this.outcomesById.get(superseded.toolCallId) === superseded) {
      this.outcomesById.delete(superseded.toolCallId);
    }
    // Preserve insertion order when a batch and a repair share a timestamp.
    if (superseded) this.outcomesByScope.delete(copy.scope);
    this.outcomesByScope.set(copy.scope, copy);
    this.outcomesById.set(copy.toolCallId, copy);
  }

  list(): OperationOutcome[] {
    return [...this.outcomesByScope.values()]
      .sort((a, b) => a.at - b.at)
      .map(cloneOperationOutcome);
  }

  getByToolCallId(toolCallId: string): OperationOutcome | undefined {
    const outcome = this.outcomesById.get(toolCallId);
    return outcome ? cloneOperationOutcome(outcome) : undefined;
  }

  /** A background launch can succeed before the actual worker fails. */
  settleWorker(agentId: string, failed: boolean): void {
    const start = this.outcomesByScope.get('operation:task:' + agentId);
    if (start?.toolName !== 'task' || start.receipt?.summary !== 'launched') return;
    const status = failed ? 'failed' : 'completed';
    this.record({...start, status, disposition:failed ? 'execution_fail' : 'executed',
      receipt:{operationId:agentId,summary:status}});
  }

  /** 返回可安全持久化的独立快照。 */
  snapshot(): OperationOutcome[] {
    return this.list();
  }

  /** 用快照完整替换账本；重复恢复同一快照不会累加状态。 */
  replace(snapshot: readonly OperationOutcome[]): void {
    this.outcomesByScope.clear();
    this.outcomesById.clear();
    for (const outcome of snapshot) this.record(outcome);
  }

  restore(snapshot: readonly OperationOutcome[]): void {
    this.replace(snapshot);
  }

  hasPending(): boolean {
    return this.list().some(item =>
      item.status === 'pending' || item.status === 'awaiting_approval',
    );
  }

  latestPending(): OperationOutcome | undefined {
    return this.list().reverse().find(item =>
      item.status === 'pending' || item.status === 'awaiting_approval',
    );
  }

  latestUnresolvedFailure(): OperationOutcome | undefined {
    return this.list().reverse().find(item => item.status === 'failed');
  }

  latestHighRiskWithoutReceipt(): OperationOutcome | undefined {
    return this.list().reverse().find(item =>
      item.status === 'completed' && item.risk === 'high' && !hasUsefulReceipt(item.receipt),
    );
  }

  hasCompletedMutation(): boolean {
    return this.list().some(item =>
      item.status === 'completed' && item.effect !== 'observe',
    );
  }

  hasIndependentReceipt(): boolean {
    return this.list().some(item =>
      item.status === 'completed'
      && item.effect !== 'observe'
      && hasUsefulReceipt(item.receipt),
    );
  }
}

/**
 * 从 Harness 已写入的 tool message 与执行统计提取标准操作结果。
 * 普通工具轮与停时 synthetic 工具调用共用此处，避免两套 block/approval 判定。
 */
export function collectToolOperationOutcomes(
  options: CollectToolOperationOutcomesOptions,
): OperationOutcome[] {
  const failed = new Set(options.failedSignatures ?? []);
  const policyBlocked = new Set(options.policyBlockedSignatures ?? []);
  const outcomes: OperationOutcome[] = [];

  const remaining = new Set(options.toolCalls.map(call => call.id));
  const results = new Map<string,UnifiedMessage>();
  for (let i = options.messages.length - 1; i >= 0 && remaining.size; i--) {
    const message = options.messages[i];
    if (message.role === 'assistant') break;
    if (message.role === 'tool' && message.toolCallId && remaining.delete(message.toolCallId)) {
      results.set(message.toolCallId, message);
    }
  }
  for (const toolCall of options.toolCalls) {
    const toolMessage = results.get(toolCall.id);
    if (!toolMessage || typeof toolMessage.content !== 'string') continue;

    const actual = options.resultsById?.get(toolCall.id);
    // Only the executor can supply trusted result fields. Keep legacy shell/job
    // parsing for tools that do not yet implement structured results.
    if (actual && (actual.effect || actual.status || actual.receipt || actual.risk || actual.uncertain ||
        getToolMetadata(toolCall.name).isReadOnly || toolCall.name === 'browser')) {
      outcomes.push(normalizeOperationOutcome(toolCall, actual, {
        disposition: actual.success && actual.status !== 'failed' ? 'executed' : 'execution_fail', now: options.now,
      }));
      continue;
    }
    const output = toolMessage.content;
    const signature = toolCallSignature(toolCall);
    // 只读工具的输出是被查看的内容。确认、拒绝、策略、后台这些句子只从
    // run_command 一类会自己产生状态的结果里认；只读只信执行器签名。
    const readOnly = getToolMetadata(toolCall.name).isReadOnly ||
      (toolCall.name === 'browser' && !failed.has(signature) && !policyBlocked.has(signature));
    const userDenied = !readOnly && /user denied/i.test(output);
    const implicitPolicyBlock = !readOnly && (
      /denied by policy|\[.*blocked\]|not available in this turn/i.test(output)
    );
    const isPolicyBlocked = policyBlocked.has(signature) || implicitPolicyBlock;
    const isFailed = failed.has(signature)
      || isPolicyBlocked
      || userDenied
      || (readOnly
        ? isSyntheticToolInterruption(output)
        : /tool execution was interrupted/i.test(output));
    const awaitingApproval = !readOnly && (
      /requires? (?:shell mandatory )?confirmation.*no .*handler/i.test(output)
    );

    outcomes.push(normalizeOperationOutcome(toolCall, {
      success: !isFailed && !awaitingApproval,
      output,
      ...(isFailed ? { error: output.slice(0, 500) } : {}),
      ...(awaitingApproval ? { status: 'awaiting_approval' as const } : {}),
    }, {
      disposition: userDenied
        ? 'user_denied'
        : isPolicyBlocked
          ? 'policy_block'
          : isFailed
            ? 'execution_fail'
            : 'executed',
      now: options.now,
    }));
  }

  return outcomes;
}

export function recordToolOperationOutcomes(
  ledger: OperationOutcomeLedger | undefined,
  options: CollectToolOperationOutcomesOptions,
): OperationOutcome[] {
  const outcomes = collectToolOperationOutcomes(options);
  if (ledger) {
    for (const outcome of outcomes) ledger.record(outcome);
  }
  return outcomes;
}

function cloneOperationOutcome(outcome: OperationOutcome): OperationOutcome {
  return {
    ...outcome,
    ...(outcome.receipt ? { receipt: { ...outcome.receipt } } : {}),
  };
}

export function normalizeOperationOutcome(
  toolCall: ToolCall,
  result: ToolResult,
  options: NormalizeOperationOutcomeOptions = {},
): OperationOutcome {
  // JSON returned by a read is content, not a tool-provided process receipt.
  const opaquePayload = toolCall.name === 'browser' || getToolMetadata(toolCall.name).isReadOnly;
  const effect = result.effect ?? (opaquePayload && isReadOnlyCall(toolCall) ? 'observe' : inferEffect(toolCall.name));
  const opaque = effect === 'observe' || opaquePayload;
  const parsed = opaque ? null : parseObject(result.output);
  const mismatch = toolCall.name === 'run_command' && mismatchedRunCommandId(toolCall.arguments,parsed);
  const status = mismatch || (!result.success && result.status === 'completed') ? 'failed' :
    result.status ?? (opaque ? (result.success ? 'completed' : 'failed') : inferStatus(toolCall.name, result, parsed));
  const risk = result.risk ?? (isDestructiveToolCall(toolCall) ? 'high' : 'low');
  const receipt = mismatch ? undefined : result.receipt ?? inferReceipt(toolCall, result, parsed, status);
  const disposition = options.disposition
    ?? (result.success ? 'executed' : inferFailureDisposition(result));
  const reversibility = inferReversibility(toolCall.name, effect, risk);

  return {
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    status,
    effect,
    risk,
    disposition,
    reversibility,
    scope: mismatch ? 'unmatched:' + toolCall.id : inferScope(toolCall, parsed, receipt),
    ...(receipt ? { receipt } : {}),
    ...(result.error ? { error: result.error } : {}),
    at: (options.now ?? Date.now)(),
  };
}

/** harness 为未跑完的工具补的整段结果，不是文件正文里的同名句子。 */
function isSyntheticToolInterruption(output: string): boolean {
  return /^Tool execution was interrupted\b/i.test(output.trim());
}

function inferStatus(
  toolName: string,
  result: ToolResult,
  parsed: Record<string, unknown> | null,
): ToolResultStatus {
  if (getToolMetadata(toolName).isReadOnly) {
    if (!result.success || isSyntheticToolInterruption(result.output) || isSyntheticToolInterruption(result.error ?? '')) {
      return 'failed';
    }
    return 'completed';
  }

  const text = `${result.error ?? ''}\n${result.output}`;
  if (/requires? (?:shell mandatory )?confirmation|awaiting[_ -]approval/i.test(text)) {
    return 'awaiting_approval';
  }
  if (!result.success || /user denied|denied by policy|tool execution was interrupted/i.test(text)) {
    return 'failed';
  }

  const rawStatus = String(parsed?.status ?? '').toLowerCase();
  const mode = String(parsed?.mode ?? '').toLowerCase();
  const lifespan = String(parsed?.lifespan ?? '').toLowerCase();
  if (lifespan === 'detached' || /\blifespan:\s*detached\b/i.test(result.output)) {
    return 'completed';
  }
  if (
    ['pending', 'running', 'started', 'queued', 'awaiting_input'].includes(rawStatus)
    || ((mode === 'background' || mode === 'escalated' || mode === 'yielded') && rawStatus !== 'completed')
    || /\bstatus:\s*(pending|running)\b/i.test(result.output)
    || /running in the background/i.test(result.output)
  ) {
    return 'pending';
  }
  if (['failed', 'timeout', 'killed', 'cancelled'].includes(rawStatus)) return 'failed';
  if (typeof parsed?.exitCode === 'number' && parsed.exitCode !== 0) return 'failed';
  return 'completed';
}

function inferReversibility(
  toolName: string,
  effect: ToolEffect,
  risk: ToolRisk,
): OperationReversibility {
  const metadata = getToolMetadata(toolName);
  if (effect === 'observe') return 'reversible';
  if (effect === 'external_change' || metadata.tags.includes('network')) return 'irreversible';
  if (metadata.isDestructive || metadata.tags.includes('file_delete') || risk === 'high') {
    return 'compensatable';
  }
  if (effect === 'local_change') return 'reversible';
  if (metadata.tags.includes('shell')) return 'compensatable';
  return 'reversible';
}

function inferEffect(toolName: string): ToolEffect {
  const metadata = getToolMetadata(toolName);
  if (metadata.tags.includes('file_write') || metadata.tags.includes('file_delete')) {
    return 'local_change';
  }
  if (metadata.tags.includes('network')) return 'external_change';
  return 'execute';
}

function inferReceipt(
  toolCall: ToolCall,
  result: ToolResult,
  parsed: Record<string, unknown> | null,
  status: ToolResultStatus,
): ToolReceipt | undefined {
  const operationId = firstString(
    parsed?.taskId,
    parsed?.task_id,
    parsed?.operationId,
    parsed?.operation_id,
    parsed?.id,
  );
  const target = operationSubject(toolCall.arguments)?.target;
  const exitCode = typeof parsed?.exitCode === 'number' ? parsed.exitCode : undefined;
  const version = firstString(parsed?.version, parsed?.etag, parsed?.revision);
  const summary = status === 'completed' && result.output.trim()
    ? result.output.trim().replace(/\s+/g, ' ').slice(0, 240)
    : undefined;

  if (!operationId && !target && exitCode === undefined && !version && !summary) return undefined;
  return {
    ...(operationId ? { operationId } : {}),
    ...(target ? { target } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(version ? { version } : {}),
    ...(summary ? { summary } : {}),
  };
}

function inferScope(
  toolCall: ToolCall,
  parsed: Record<string, unknown> | null,
  receipt: ToolReceipt | undefined,
): string {
  const operationId = receipt?.operationId
    ?? firstString(
      toolCall.arguments?.task_id,
      toolCall.arguments?.taskId,
      parsed?.taskId,
      parsed?.task_id,
    );
  // Keep legacy shell polling keys stable. Independent services commonly
  // return the same numeric ID for unrelated resources.
  if (operationId) return toolCall.name === 'run_command'
    ? `operation:${operationId}` : `operation:${toolCall.name}:${operationId}`;

  const target = receipt?.target ?? operationSubject(toolCall.arguments)?.target;
  if (target && getToolMetadata(toolCall.name).tags.some(tag => tag === 'file_write' || tag === 'file_read')) {
    const file = target.replace(/\\/g,'/').replace(/^(?:\.\/)+/,'');
    return 'target:' + (process.platform === 'win32' ? file.toLowerCase() : file);
  }
  // A remote resource, shell command and file can share the same spelling.
  // Keep exact casing and tool identity outside the local filesystem.
  return `${toolCall.name}:${stableArgs(toolCall.arguments ?? {})}`;
}

function inferFailureDisposition(result: ToolResult): OperationDisposition {
  const text = `${result.error ?? ''}\n${result.output}`;
  if (/user denied/i.test(text)) return 'user_denied';
  if (/denied by policy|\[.*blocked\]|not available in this turn/i.test(text)) return 'policy_block';
  return 'execution_fail';
}

export interface OperationSubject {
  target: string;
  /** A complete invocation can itself be the subject of an access check. */
  wholeOperation: boolean;
}

export function operationSubject(args: Record<string, unknown>, requireUnique = false): OperationSubject | undefined {
  let subject: OperationSubject | undefined;
  for (const key of ['path', 'filePath', 'file_path', 'target', 'url', 'command', 'cmd']) {
    const value = args[key];
    if (typeof value !== 'string' || !value.trim()) continue;
    const target = value.trim();
    const wholeOperation = key === 'command' || key === 'cmd';
    if (subject && (subject.target !== target || subject.wholeOperation !== wholeOperation)) return;
    subject = {target, wholeOperation};
    if (!requireUnique) break;
  }
  return subject;
}

function stableArgs(args: Record<string, unknown>): string {
  // Hash the full structural key instead of persisting raw parameters or a
  // shared prefix. Object key order does not affect the identity of a retry.
  const key = JSON.stringify(args, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  return createHash('sha256').update(key).digest('hex');
}

function hasUsefulReceipt(receipt: ToolReceipt | undefined): boolean {
  return !!receipt && (
    !!receipt.operationId
    || receipt.exitCode !== undefined
    || !!receipt.version
    || !!receipt.summary
  );
}

function parseObject(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  if (!text.startsWith('{')) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string =>
    typeof value === 'string' && value.trim().length > 0,
  )?.trim();
}
