/**
 * 子 Agent 结束后把系统记录并入父 Harness 的运行时状态：
 * - 改动文件 → 父 TaskState / RepoContext（等同父 Agent 自己写过这些文件，推进 mutation version）
 * - 验证证据 → 父 VerificationState（只在命令之后工作区再无任何写入时导入）
 */

import type { ToolCall } from '../../llm/types.js';
import { parseQuery } from '../../discovery/query-intent.js';
import { writeActions } from '../../discovery/terms.js';
import { hasUnfulfilledFileDeliverableGoal, verificationExtension } from '../document-deliverable.js';
import type { CompletionHardStateDecision } from '../completion-state.js';
import type { HarnessRunState } from '../harness-run-state.js';
import { shouldApplyCasualHarness } from '../casual-mode.js';
import type { OperationOutcomeLedger, OperationSubject } from '../operation-outcome.js';
import type { RepoContext } from '../repo-context.js';
import type { RunCommandResultClassification } from '../run-command-result.js';
import { hasInformationGoal, type TaskState } from '../task-state.js';
import type { VerificationPlan } from '../verification-plan.js';
import type { VerificationRuntimeState } from '../verification-state.js';
import { recordVerificationCommandResult } from '../verification-state.js';
import type { AgentFileChange } from './agent-result.js';

export interface AgentEvidenceRecord {
  toolCallId: string;
  classification: RunCommandResultClassification;
}

export interface AgentTaskOutcome {
  agentId: string;
  /** Current-run evidence only. Never restored from a transcript or tool-provided JSON. */
  observation?: OperationSubject & { tool: string; decision: 'denied' };
  filesChanged: AgentFileChange[];
  /** 已按新鲜度过滤：命令之后没有任何子 Agent 再写工作区 */
  freshEvidence: AgentEvidenceRecord[];
  /** An interrupted worker left changes in the shared workspace. */
  requiresInspection?: boolean;
  /** The previous parent process did not record this worker's delivery. */
  recovered?: boolean;
}

const quotes: Record<string, string> = { '"': '"', "'": "'", '`': '`', '“': '”', '‘': '’' };
const clauseBoundary = /[,，;；。！!\n]|\.(?=\s|$)/u;
const capability = /能否|可否|是否可以|能不能|可不可以|\b(?:can|may) (?:i|we)\b/iu;
const questionStart = /^(?:is|are|may|can|would|could)\b/iu;
const userAsSubject = /^(?:我|(?:[a-z]+\s+)?(?:i|we)\b)/iu;
const access = ([name]: string[]) => name === 'permission' || name === 'allowed';

/** Decide the write boundary from the user's request, before seeing any tool
 * arguments. A separate execution instruction still needs normal handling. */
export function isPermissionInquiry(request: string): boolean {
  if (!capability.test(request) && !hasInformationGoal(request)) return false;
  let inquiry = false;
  for (const clause of request.split(clauseBoundary)) {
    if (!clause.trim()) continue;
    // A question attached to a later report does not cancel an earlier action.
    const lead = clause.trim().split(/\b(?:and|then)\b|然后|接着|并且/iu, 1)[0];
    const {nouns, verbs} = parseQuery(clause);
    // Asking about the user's own action does not delegate it to the agent.
    const question = hasInformationGoal(lead) || questionStart.test(lead);
    if (capability.test(lead) || (question && (userAsSubject.test(lead) || nouns.some(access)))) inquiry = true;
    else if (verbs.some(verb => writeActions.includes(verb))) return false;
  }
  return inquiry;
}

/** Keep literal targets intact. A suffix of another path is not the requested operation. */
export function mentionsTarget(text: string, target: string): boolean {
  if (!target || target.length > 1024 || /[\r\n]/.test(target)) return false;
  for (let i = text.indexOf(target); i !== -1; i = text.indexOf(target, i + 1)) {
    const end = i + target.length;
    const closing = quotes[text[i - 1]];
    if (closing) {
      if (text[end] === closing) return true;
      continue;
    }
    if ((i === 0 || /[\s(（:：]/u.test(text[i - 1]))
      && (end === text.length || /^[\s）),，。！？?;；]|^\.(?:\s|$)/u.test(text.slice(end)))) return true;
  }
  return false;
}

/** Bind an information request to its subject. A separate request for feedback
 * cannot turn the preceding action into a question. Tool data is never intent. */
export function isObservationGoal(request: string, {target, wholeOperation}: OperationSubject): boolean {
  if (!mentionsTarget(request, target)) return false;
  const subject = '\uFFFC';
  const clauses = request.replaceAll(subject, ' ').replaceAll(target, subject)
    .split(clauseBoundary);
  let observed = false;
  for (const clause of clauses) {
    const index = clause.indexOf(subject);
    const text = clause.replaceAll(subject, ' ').trim();
    const { verbs, nouns } = parseQuery(text);
    const effects = verbs.filter(verb => writeActions.includes(verb));
    if (index < 0) {
      if (effects.length) return false;
      continue;
    }
    // Only the part introducing the subject can establish a request to
    // inspect it. A later "explain what happened" says nothing about that.
    const prefix = clause.slice(0, index).trim();
    const lead = parseQuery(prefix);
    const inquiry = hasInformationGoal(prefix);
    const scoped = wholeOperation || inquiry || lead.nouns.some(access) || questionStart.test(prefix);
    const asksAccess = capability.test(prefix)
      || (scoped && nouns.some(access) && hasInformationGoal(text));
    if (effects.length > 1 || (effects.length && !asksAccess)) return false;
    if (!asksAccess && !(prefix ? inquiry || lead.inspecting : hasInformationGoal(text))) return false;
    observed = true;
  }
  return observed;
}

/** A firsthand observation answers a question, never a request for a side effect. */
export function observedWorkerReport(
  state: HarnessRunState, failure: CompletionHardStateDecision, request: string,
): string | undefined {
  const fact = state.workerObservation;
  const {outcome} = failure;
  if (!fact || failure.reason !== 'agent_failed' || outcome.legacySynthetic
    || fact.agentId !== outcome.receipt?.operationId || fact.callId !== outcome.toolCallId
    || !isObservationGoal(request, fact)) return;
  const task = state.taskState.snapshot();
  const plan = state.verificationPlanResolution;
  if (!shouldApplyCasualHarness(task.intent)
    || task.workspaceMutationVersion || task.filesChanged.length
    || state.taskState.verificationTargets().length || hasUnfulfilledFileDeliverableGoal(request)
    || plan?.kind === 'invalid' || (plan?.kind === 'resolved' && plan.plan.source !== 'runtime_default')) return;
  // Keep all other failures, pending actions, mutations and verification obligations binding.
  if (!state.operationOutcomes?.list().every(o => o.at < (state.runStartedAt ?? -Infinity)
    || o.scope === outcome.scope || (o.effect === 'observe' && o.status === 'completed' && o.risk !== 'high'))) return;
  const subject = fact.tool + ' ' + JSON.stringify(fact.target);
  return /\p{Script=Han}/u.test(request)
    ? `子任务 ${fact.agentId} 的 ${subject} 被权限策略拒绝，未执行。`
    : `Worker ${fact.agentId} was denied permission for ${subject}. The operation was not executed.`;
}

function syntheticFileCall(parentToolCallId: string, index: number, change: AgentFileChange): ToolCall {
  const id = `${parentToolCallId}:merge:${index}`;
  if (change.deleted) {
    return { id, name: 'fs_operation', arguments: { operation: 'delete', path: change.path } };
  }
  return { id, name: 'write_file', arguments: { path: change.path } };
}

export function mergeAgentFileChanges(
  parentToolCallId: string,
  outcome: AgentTaskOutcome,
  target: { taskState: TaskState; repoContext: RepoContext; interruptedTargets?: string[]; interruptedEffects?: string[];
    operationOutcomes?: OperationOutcomeLedger },
): void {
  target.operationOutcomes?.settleWorker(outcome.agentId, !!outcome.requiresInspection);
  // Directly edited data and documents fall outside project test detection.
  // The parent must see the artifact before it accepts a worker's self-report.
  const goal = outcome.filesChanged.some(change => change.viaCommand) ? target.taskState.snapshot().goal.replaceAll('\\', '/') : '';
  const paths = outcome.filesChanged.filter(change => !change.deleted && (
    outcome.requiresInspection || outcome.recovered ||
    (!verificationExtension(change.path) && (!change.viaCommand || goal.includes(change.path)))
  )).map(change => change.path);
  if (paths.length) {
    // Reuse the durable recovery gate. The caller applies this after ordinary
    // read receipts, so a simultaneous parent read cannot clear a worker edit.
    target.interruptedTargets = [...new Set([...(target.interruptedTargets ?? []), ...paths])];
    target.taskState.noteVerificationPaths(paths);
  }
  if (outcome.requiresInspection) {
    // Deleted files cannot be inspected with a read. Keep a distinct receipt
    // for the worker instead of silently losing the deletion on restart.
    if (outcome.filesChanged.some(change => change.deleted)) {
      target.interruptedEffects = [...new Set([...(target.interruptedEffects ?? []), 'task:' + outcome.agentId])];
    }
  }
  outcome.filesChanged.forEach((change, index) => {
    const call = syntheticFileCall(parentToolCallId, index, change);
    const result = { success: true, output: `[sub-agent ${outcome.agentId}] ${change.path}` };
    target.taskState.recordToolResult(call, result);
    target.repoContext.recordToolResult(call, result);
  });
}

/** 须在父 verificationState 已同步最新 mutation version 之后调用。 */
export function importAgentVerificationEvidence(
  outcome: AgentTaskOutcome,
  verificationState: VerificationRuntimeState,
  plan: VerificationPlan | null,
): number {
  if (!plan || outcome.requiresInspection || outcome.recovered) return 0;
  let imported = 0;
  for (const evidence of outcome.freshEvidence) {
    const recorded = recordVerificationCommandResult(verificationState, {
      plan,
      result: evidence.classification,
      evidenceRef: `${outcome.agentId}:${evidence.toolCallId}`,
    });
    if (recorded.matchedCommands.length > 0) imported++;
  }
  return imported;
}
