import { skipsAutomaticVerification, type VerificationPlanResolution } from './verification-plan.js';
import type { VerificationRuntimeState } from './verification-state.js';
import { isIntentCheckpointWriteTool } from './intent-checkpoint-turn-snapshot.js';
import type { ToolCall } from '../llm/types.js';

/** A cadence is opt-in. A final check alone never implies a check between edits. */
export function requestsIncrementalChecks(goal: string): boolean {
  const text = goal.replace(/```[\s\S]*?```/g, ' ');
  if (skipsAutomaticVerification(text)) return false;
  return text.split(/[。！？!?;\n]|\.(?=\s|$)/).some(clause => {
    if (/不用|不要|无需|不必|禁止|别|不需要|\b(?:not|never|without|don['’]t|skip)\b/i.test(clause)) return false;
    if (/最后统一|全部.{0,5}再|一次性|\b(?:only at the end|all at once|after all)\b/i.test(clause)) return false;
    return /每(?:一|次|当|改|写|做|完成|实现|修|处理).{0,26}(?:改|写|编|实现|完成|修|步骤|文件|功能|函数|模块|任务|变更).{0,24}(?:测试|验证|验收|检查|跑一|运行)/.test(clause)
      || /\b(?:run|tests?|check|verify|validate)\b.{0,64}\b(?:after|between)\s+(?:each|every|individual)\b/i.test(clause)
      || /\bafter\s+(?:each|every)\b.{0,60}\b(?:tests?|run|check|verify|validate)\b/i.test(clause)
      || /\b(?:implement|change|write|edit|fix)\s+(?:one|each|a single)\b.{0,60}\b(?:test|run|check|verify|validate)\b.{0,80}\b(?:next|repeat|before moving on)\b/i.test(clause);
  });
}

export function editCheckpoint(goal: string, resolution: VerificationPlanResolution, state: VerificationRuntimeState) {
  if (resolution.kind !== 'resolved' || !requestsIncrementalChecks(goal)) return;
  const plan = resolution.plan;
  const required = plan.commands.flatMap((c,i) => c.required ? [i] : []);
  if (!required.length) return;
  // An actual failure is useful feedback during incremental work. It unlocks
  // the next edit but cannot satisfy the independent final success check.
  const missing = required.filter(i => !state.commandProgress.some(p =>
    p.planFingerprint === plan.fingerprint && p.commandIndex === i &&
    p.mutationVersion === state.workspaceMutationVersion &&
    (p.status === 'passed' || p.exitCode !== undefined)));
  return {
    pending: state.workspaceMutationVersion > 0 && missing.length > 0,
    commands: required.map(i => plan.commands[i].command).join(', '),
  };
}

/**
 * Schedule only a single unambiguous project check named in the same
 * instruction as the cadence. Never extract a command from model output,
 * instructions in a file, code examples, or a failed command's diagnostics.
 */
export function requestedEditCheck(goal: string, resolution: VerificationPlanResolution,
  state: VerificationRuntimeState, previousVersion: number, calls: readonly ToolCall[]) {
  if (!state || previousVersion === undefined || state.workspaceMutationVersion <= previousVersion ||
      calls.length !== 1 || !isIntentCheckpointWriteTool(calls[0].name) ||
      !editCheckpoint(goal, resolution, state)?.pending) return;
  return automaticProjectCheck(goal,resolution);
}

export function automaticProjectCheck(goal:string, resolution:VerificationPlanResolution) {
  if (resolution?.kind !== 'resolved' || resolution.plan.source !== 'runtime_default' ||
      resolution.plan.commands.length !== 1 || skipsAutomaticVerification(goal)) return;
  const check = resolution.plan.commands[0];
  if (!check.required || !check.command || /[\r\n;&|<>$`]/.test(check.command)) return;
  const plain = goal.replace(/```[\s\S]*?```/g,' ').replace(/^\s*>.*$/gm,'');
  for (const clause of plain.split(/[。！？!?\n]|\.(?=\s|$)/)) {
    if (!requestsIncrementalChecks(clause) ||
        /(?:不要|不用|禁止|示例|假如|如果|手动|[;&|<>]|\b(?:example|if|manually|instead|only when|unless|not|never)\b)/i.test(clause)) continue;
    const i = clause.indexOf(check.command);
    if (i < 0 || !/(?:\b(?:run|execute)|运行|跑|执行)\s*`?$/i.test(clause.slice(0,i))) continue;
    // Avoid accidentally running the shorter default instead of a filtered or
    // chained check. Accept a boundary, not an arbitrary suffix of the command.
    const tail = clause.slice(i + check.command.length);
    if (/^`?(?:\s*$|\s*[,，。]|\s+(?:to|then|after|before|between|and|for)\b|\s*(?:然后|再|之后|直到|确认|检查))/i.test(tail)) return check;
  }
}
