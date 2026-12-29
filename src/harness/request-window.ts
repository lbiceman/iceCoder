import type { ToolDefinition, UnifiedMessage } from '../llm/types.js';
import { estimateMessageTokens, estimateMessagesTokens, estimateToolsTokens } from '../llm/token-estimator.js';
import { enforcePreSendBudget } from './context-budget-guard.js';
import { buildMessagesForLlm } from './harness-api-messages.js';
import { userRequestText } from './harness-message-utils.js';
import { taskConstraints } from './task-constraints.js';
import { fitMemoryPrompt } from './memory-recall-view.js';
import { isMemoryPrompt, parseMemoryPrompt } from './memory-prompt-budget.js';

interface WindowInput {
  messages: UnifiedMessage[];
  tools: ToolDefinition[];
  blocks: string[];
  sessionContext?: string | null;
  turnContext?: string | null;
  recall?: string;
  asksMemory?: boolean;
  window: number;
  output: number;
  calibration: number;
  /** Remaining per-run input + output, independent of the model window. */
  remaining?: number;
}

const REDUCED_HISTORY = '[System] Earlier history was omitted to fit this request. Verify missing details before acting.';

/** Preserve the latest real request, user supplements, pinned constraints and newest tool exchange.
 * Remove old calls with all their results. Never cut the canonical history to fit a single send. */
function reduceHistory(messages: UnifiedMessage[], excess: number, window: number): UnifiedMessage[] {
  const constraints = taskConstraints(messages, window);
  const omit = new Set<number>();
  const drop = (i: number) => {
    if (omit.has(i)) return;
    omit.add(i);
    excess -= estimateMessageTokens(messages[i]);
  };
  let latest = -1;
  let newestCall = -1;
  const human: number[] = [];
  excess += estimateMessageTokens({role: 'user', content: REDUCED_HISTORY});
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'assistant' && msg.toolCalls?.length) newestCall = i;
    if (msg.role === 'user' && !msg.alsoNote &&
      (userRequestText(msg).trim() || Array.isArray(msg.content))) {
      latest = i;
      human.push(i);
    }
    if (excess > 0 && !msg.preserveOnCompaction && (isMemoryPrompt(msg) ||
      (msg.role === 'user' && typeof msg.content === 'string' &&
        /^<(?:recent-file-contents|recent-dialogue-focus|continuation-guide)>/.test(msg.content)))) drop(i);
  }
  for (let i = 0; i < messages.length && excess > 0; i++) {
    const msg = messages[i];
    if (msg.role !== 'assistant' || msg.preserveOnCompaction || i === newestCall) continue;
    let end = i + 1;
    if (msg.toolCalls?.length) {
      while (messages[end]?.role === 'tool') end++;
      if (messages.slice(i, end).some(m => m.preserveOnCompaction)) continue;
    }
    for (let j = i; j < end; j++) drop(j);
    i = end - 1;
  }
  for (const i of human) {
    if (excess <= 0 || i >= latest) break;
    if (!messages[i].preserveOnCompaction && !constraints.has(messages[i])) drop(i);
  }
  if (!omit.size) return messages;
  const kept = messages.filter((_, i) => !omit.has(i));
  const first = kept.findIndex(m => m.role !== 'system');
  kept.splice(first < 0 ? kept.length : first, 0, {role: 'user', content: REDUCED_HISTORY});
  return kept;
}

/** Keep a useful output allowance under pressure. Count the final, normalized wire view. */
export function fitRequestWindow(input: WindowInput) {
  const { messages, tools, blocks, window, calibration } = input;
  const remaining = Math.max(0, Math.floor(input.remaining ?? Infinity));
  const maxOutput = Math.max(1, Math.floor(input.output));
  const floor = Math.min(maxOutput, Math.max(1, Math.min(2048, Math.ceil(window * 0.09))));
  const view = (history: UnifiedMessage[], recall?: string) => buildMessagesForLlm(history, {
    blocks, sessionContext: input.sessionContext,
    turnContext: [input.turnContext, recall].filter(Boolean).join('\n\n'),
  });
  const toolCost = estimateToolsTokens(tools);
  const calibrationRatio = Math.max(1, calibration);
  let history = messages;
  let normalized = view(history);
  const available = Math.floor((window - maxOutput) / calibrationRatio);
  const initialEstimate = estimateMessagesTokens(normalized) + toolCost;
  // Direct questions about memory may displace older history. Ordinary recall
  // uses space remaining after fitting the actual request, including tool schemas.
  const recall = input.recall ?? '';
  const reserve = recall && input.asksMemory
    ? Math.min(Math.floor(window * 0.04), estimateMessageTokens({role:'user', content:recall})) : 0;
  const excess = initialEstimate + reserve - available;
  if (excess > 0) {
    // Keep the current tool result if retiring older exchanges is sufficient.
    history = reduceHistory(messages, excess, window);
    if (history !== messages) normalized = view(history);
  }
  const removed = history === messages ? 0 : messages.length - history.length + 1;
  const check = enforcePreSendBudget({
    canonical: history, view: normalized, tools, contextWindowTokens: window,
    maxOutputTokens: maxOutput, calibration: calibrationRatio,
    estimatedTokens: history === messages ? initialEstimate : undefined,
  });
  if (check.shrunkResults) normalized = view(history);
  let estimated = check.shrunkResults
    ? estimateMessagesTokens(normalized) + toolCost : check.estimatedTokens;
  let sentMemory = '';
  if (recall) {
    // A discretionary injection must not crowd out the reply at the end
    // of a metered run. Do not shrink the canonical history for cost limits.
    const recallSpace = Math.min(available, Math.floor((remaining - Math.min(floor, 512)) / calibrationRatio))
      - estimated - 8;
    const parsed = parseMemoryPrompt(recall);
    if (parsed && recallSpace > 0) {
      const candidate = fitMemoryPrompt(parsed.items, parsed.method, recallSpace).prompt;
      if (candidate) {
        const projected = view(history, candidate);
        const cost = estimateMessagesTokens(projected) + toolCost;
        if (cost <= available) {
          normalized = projected;
          estimated = cost;
          sentMemory = candidate;
        }
      }
    }
  }
  const totalTokens = Math.ceil(estimated * check.calibration);
  const windowOutput = Math.max(floor, Math.min(maxOutput, window - totalTokens));
  const maxTokens = Math.min(windowOutput, Math.max(0, remaining - totalTokens));
  const limitTokens = window - windowOutput;
  return {
    normalized, maxTokens, removed, sentMemory, toolCost,
    budget: { ...check, estimatedTokens: estimated, totalTokens, limitTokens,
      overflowTokens: Math.max(0, totalTokens - limitTokens) },
  };
}
