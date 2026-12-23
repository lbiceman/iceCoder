import { estimateStringTokens } from '../llm/token-estimator.js';
import { readEffectiveContextWindowTokens } from './context-window-tier.js';
import type { HarnessRunState } from './harness-run-state.js';
import { CompletionFactsView } from './completion-facts-view.js';

/**
 * 构建 `[System Runtime State]` 易变块（发送管道注入，不进主历史）。
 * 无读/写/命令且无需验证时不注入。
 */
export function prepareRuntimeContextEphemeral(state: HarnessRunState): string | null {
  const repoSnapshot = state.repoContext.snapshot();
  const facts = CompletionFactsView.fromHarnessRunState(state);
  const taskSnapshot = facts.executionTaskSnapshot();
  const verification = facts.verificationSignal();
  const shouldInject = repoSnapshot.filesRead.length > 0
    || repoSnapshot.filesChanged.length > 0
    || repoSnapshot.commandsRun.length > 0
    || verification.status !== 'not_required'
    || facts.requiredBlockers().length > 0
    || facts.hasPendingOperation();
  if (!shouldInject) return null;

  const task = taskSnapshot ?? state.taskState.snapshot();
  const blockers = facts.requiredBlockers();
  const limit = Math.max(320, Math.min(2000, Math.floor(readEffectiveContextWindowTokens() * 0.1)));
  const latest = (values: string[], count: number, chars: number) =>
    count > 0 ? values.slice(-count).map(value => excerpt(value, chars)) : [];
  const excerpt = (value: string, chars: number) => value.length <= chars ? value
    : value.slice(0, Math.floor(chars / 2)) + ' … ' + value.slice(-Math.ceil(chars / 2));
  const changed = [...new Set([...task.filesChanged, ...repoSnapshot.filesChanged])];
  const pendingOperation = facts.hasPendingOperation();
  const render = (n: number, chars: number) => [
    '[System Runtime State]',
    '# Runtime State',
    JSON.stringify({
      goal: excerpt(task.goal, chars * 2),
      intent: task.intent, phase: task.phase, workspaceMutationVersion: task.workspaceMutationVersion,
    }),
    '# Completion Facts',
    JSON.stringify({
      verification: { ...verification, evidenceRefs: latest(verification.evidenceRefs, n, chars) },
      requiredBlockerCount: blockers.length,
      requiredBlockers: blockers.slice(0, Math.max(n, 1)).map(b => ({status: b.status, label: excerpt(b.label, chars)})),
      pendingOperation,
    }),
    '# Repo Context',
    JSON.stringify({
      changedCount: changed.length, filesChanged: latest(changed, Math.max(1, n * 2), chars),
      readCount: repoSnapshot.filesRead.length, filesRead: latest(repoSnapshot.filesRead, n, chars),
      commandsRun: latest(repoSnapshot.commandsRun, n, chars),
      testCommands: latest(repoSnapshot.testCommands, Math.max(n, 1), chars),
      recentDiagnostics: latest(repoSnapshot.recentDiagnostics, Math.max(n, 1), chars),
    }),
    '[/System Runtime State]',
  ].join('\n');
  let content = render(10, 320);
  for (const [count, chars] of [[5, 180], [2, 100], [1, 64], [0, 32], [0, 16]]) {
    if (estimateStringTokens(content) <= limit) break;
    content = render(count, chars);
  }

  // 易变块不进主历史：正文未变则本轮不重复贴，前缀/后缀对 prompt cache 字节级稳定。
  if (content === state.runtimeStateHash) return null;
  state.runtimeStateHash = content;
  return content;
}