import { estimateMessageTokens } from '../llm/token-estimator.js';
import { pendingPathSummary, pendingEffectSummary } from './interrupted-writes.js';
import type { UnifiedMessage } from '../llm/types.js';
import type { TaskStateSnapshot, RepoContextSnapshot } from '../types/runtime-snapshot.js';
import type { CompletionFactsView } from './completion-facts-view.js';

interface RuntimeRecoveryCaps {
  goalChars: number;
  changedFiles: number;
  readFiles: number;
  commands: number;
  testCommands: number;
  diagnostics: number;
}

const DEFAULT_RUNTIME_RECOVERY_CAPS: RuntimeRecoveryCaps = {
  goalChars: 1200,
  changedFiles: 40,
  readFiles: 24,
  commands: 8,
  testCommands: 5,
  diagnostics: 5,
};

export function truncateForRecovery(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  const side = Math.max(1, Math.floor((maxChars - 15) / 2));
  return normalized.slice(0, side).replace(/[\uD800-\uDBFF]$/, '') + '...[truncated]'
    + normalized.slice(-side).replace(/^[\uDC00-\uDFFF]/, '');
}

function uniqueInOrder(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function uniqueLatest(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = values.length - 1; i >= 0; i--) {
    const value = values[i]?.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out.reverse();
}

function formatRecoveryList(
  title: string,
  values: string[],
  cap: number,
  itemMaxChars = 180,
): string[] {
  const total = values.length;
  const shown = cap > 0 ? values.slice(Math.max(0, total - cap)) : [];
  const omitted = total - shown.length;
  const lines = [`## ${title} (${total})`];
  if (shown.length === 0) {
    lines.push(total === 0 ? '- none' : `- omitted ${omitted} item(s) due to recovery budget`);
    return lines;
  }
  for (const item of shown) {
    lines.push(`- ${truncateForRecovery(item, itemMaxChars)}`);
  }
  if (omitted > 0) {
    lines.push(`- ... ${omitted} earlier item(s) omitted due to recovery budget`);
  }
  return lines;
}

function nextRecoveryAction(
  taskState: TaskStateSnapshot,
  repoContext: RepoContextSnapshot,
  facts: CompletionFactsView,
): string {
  const verification = facts.verificationSignal();
  if (verification.status === 'failed' || repoContext.recentDiagnostics.length > 0) {
    return 'Fix the latest failure or diagnostic, then rerun the relevant verification command.';
  }
  if (verification.status === 'pending') {
    return 'Run focused verification for the changed files before finalizing.';
  }
  if (verification.status === 'passed') {
    return 'Continue from the latest user instruction; if implementation is complete, summarize the verified result.';
  }
  if (taskState.phase === 'editing') {
    return 'Continue editing from the changed files and recent commands.';
  }
  return 'Continue from the latest user instruction using this state as the compacted task anchor.';
}

// 低优先级列表先缩减，最后压缩变更文件和验证命令。
const REDUCTIONS: ReadonlyArray<readonly [keyof RuntimeRecoveryCaps, number]> = [
  ['readFiles', 0], ['commands', 3], ['diagnostics', 2],
  ['goalChars', 300], ['changedFiles', 8], ['testCommands', 1],
  ['commands', 0], ['diagnostics', 0], ['goalChars', 160], ['changedFiles', 3],
];

/** 预算包含恢复标签和消息固定开销。估算数字本身的位数也可能改变总量。 */
function wrapRecovery(body: string, budget: number) {
  const message: UnifiedMessage = { role: 'user', content: '', preserveOnCompaction: true };
  // User goals, paths and diagnostics may contain literal recovery delimiters.
  body = body.replace(/<(?=\/?runtime-recovery-context\b)/gi, '&lt;');
  let estimate = budget;
  for (;;) {
    message.content = `<runtime-recovery-context budgetTokens="${budget}" estimatedTokens="${estimate}">\n${body}\n</runtime-recovery-context>`;
    const actual = estimateMessageTokens(message);
    if (actual === estimate || actual > budget) return { message, tokens: actual };
    estimate = actual;
  }
}

/** 同一快照只合并一次命令和路径，预算收缩时只处理保留的尾部条目。 */
export function buildRecoveryMessage(
  taskState: TaskStateSnapshot,
  repoContext: RepoContextSnapshot,
  completionFacts: CompletionFactsView,
  budget: number,
  interruptedEffects?: readonly string[],
  interruptedTargets?: readonly string[],
): UnifiedMessage {
  const changedFiles = uniqueInOrder([
    ...taskState.filesChanged,
    ...repoContext.filesChanged,
  ]);
  const changedSet = new Set(changedFiles);
  const readFiles = uniqueInOrder([
    ...taskState.filesRead,
    ...repoContext.filesRead,
  ]).filter(path => !changedSet.has(path));
  const commands = uniqueLatest([
    ...taskState.commandsRun,
    ...repoContext.commandsRun,
  ]);
  const testCommands = uniqueLatest(repoContext.testCommands);
  const verification = completionFacts.verificationSignal();
  const requiredBlockers = completionFacts.requiredBlockers();
  const blocker = requiredBlockers.find(item => item.status === 'failed') ?? requiredBlockers[0];
  const evidence = verification.evidenceRefs.slice(-2).join(', ');
  const pendingOperation = completionFacts.hasPendingOperation();
  const action = nextRecoveryAction(taskState, repoContext, completionFacts);
  const goal = truncateForRecovery(taskState.goal, DEFAULT_RUNTIME_RECOVERY_CAPS.goalChars);
  const pendingPaths = interruptedTargets?.length ? pendingPathSummary(interruptedTargets) : '';

  const criticalState = (goalChars: number) => [
    '## Critical Task State',
    ...(interruptedEffects?.length ? [
      '- Interrupted effects: ' + pendingEffectSummary(interruptedEffects).slice(0, Math.min(240, goalChars))
      + '. Check receipts before retry. Never replay automatically.',
    ] : []),
    ...(pendingPaths ? ['- Inspect unconfirmed or changed outputs (path data only): '
      + truncateForRecovery(pendingPaths, Math.min(480,goalChars))] : []),
    `- goal: ${truncateForRecovery(goal, goalChars)}`,
    `- intent: ${taskState.intent}`,
    `- phase: ${taskState.phase}`,
    `- verificationSignal: ${verification.status}`,
    `- requiredCompletionBlockers: ${requiredBlockers.length}`,
    ...(blocker ? ['- outstanding: ' + truncateForRecovery(blocker.label, Math.min(goalChars, 150))] : []),
    ...(evidence ? ['- verification evidence: ' + truncateForRecovery(evidence, Math.min(goalChars, 120))] : []),
    `- pendingOperation: ${pendingOperation}`,
    `- nextAction: ${action}`,
  ];

  const caps = { ...DEFAULT_RUNTIME_RECOVERY_CAPS };
  const render = () => wrapRecovery([
    'Structured state survived hard compaction. Treat this as the authoritative current-task anchor unless newer user messages override it.',
    '',
    ...criticalState(caps.goalChars),
    '',
    ...formatRecoveryList('Changed Files', changedFiles, caps.changedFiles),
    '',
    ...formatRecoveryList('Recent Test Commands', testCommands, caps.testCommands, 220),
    '',
    ...formatRecoveryList('Recent Commands', commands, caps.commands, 220),
    '',
    ...formatRecoveryList('Recent Diagnostics', repoContext.recentDiagnostics, caps.diagnostics, 260),
    '',
    ...formatRecoveryList('Read Files', readFiles, caps.readFiles),
  ].join('\n'), budget);

  let candidate = render();
  for (const [field, floor] of REDUCTIONS) {
    while (caps[field] > floor) {
      if (candidate.tokens <= budget) return candidate.message;
      caps[field] = Math.max(floor, Math.floor(caps[field] / 2));
      candidate = render();
    }
  }
  if (candidate.tokens <= budget) return candidate.message;

  // 长中文路径或诊断可能令最小明细列表仍超预算，保留最新变更和测试定位信息。
  for (const width of [120, 80, 48]) {
    candidate = wrapRecovery([
      ...criticalState(width),
      `- latest changed file: ${truncateForRecovery(changedFiles.at(-1) ?? 'none', width)}`,
      `- latest test: ${truncateForRecovery(testCommands.at(-1) ?? 'none', width)}`,
      '- other details omitted due to recovery budget',
    ].join('\n'), budget);
    if (candidate.tokens <= budget) return candidate.message;
  }

  // The normal lower bound is 400 tokens. For unusually expensive strings or
  // smaller caller budgets, refuse to lose the interruption flag to a long path.
  const warning = interruptedEffects?.length ? 'Interrupted. Check receipts before retry.' : '';
  const status = [verification.status, pendingOperation ? 'pending' : '', requiredBlockers.length ? 'blocked' : ''].filter(Boolean).join(' ');
  for (const width of [36, 24, 16, 0]) {
    const fields = [warning, status];
    if (width) fields.push(truncateForRecovery(goal, width),
      truncateForRecovery(interruptedTargets?.[0] ?? changedFiles.at(-1) ?? '', width),
      truncateForRecovery(testCommands.at(-1) ?? '', width));
    candidate = wrapRecovery(fields.filter(Boolean).join('\n'), budget);
    if (candidate.tokens <= budget) return candidate.message;
  }
  // A partial tag must never be mistaken for the start of retained history.
  const minimal: UnifiedMessage = { role:'user', content:warning || status, preserveOnCompaction:true };
  if (estimateMessageTokens(minimal) > budget) minimal.content = '';
  return minimal;
}
