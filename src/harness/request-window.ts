import type { ToolDefinition, UnifiedMessage } from '../llm/types.js';
import { estimateMessageTokens, estimateMessagesTokens, estimateToolsTokens } from '../llm/token-estimator.js';
import { enforcePreSendBudget } from './context-budget-guard.js';
import { buildMessagesForLlm } from './harness-api-messages.js';
import { userRequestText } from './harness-message-utils.js';
import { isMemoryPrompt } from './memory-prompt-budget.js';

interface WindowInput {
  messages: UnifiedMessage[];
  tools: ToolDefinition[];
  blocks: string[];
  window: number;
  output: number;
  calibration: number;
}

const REDUCED_HISTORY = '[System] Earlier history was omitted to fit this request. Verify missing details before acting.';

/** Preserve the latest real request, user supplements, pinned constraints and newest tool exchange.
 * Remove old calls with all their results. Never cut the canonical history to fit a single send. */
function reduceHistory(messages: UnifiedMessage[], excess: number): UnifiedMessage[] {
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
    if (!messages[i].preserveOnCompaction) drop(i);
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
  const maxOutput = Math.max(1, Math.floor(input.output));
  const floor = Math.min(maxOutput, Math.max(1, Math.min(2048, Math.ceil(window * 0.09))));
  const view = (history: UnifiedMessage[]) => buildMessagesForLlm(history, { blocks });
  const toolCost = estimateToolsTokens(tools);
  const calibrationRatio = Math.max(1, calibration);
  let history = messages;
  let normalized = view(history);
  const available = Math.floor((window - maxOutput) / calibrationRatio);
  const initialEstimate = estimateMessagesTokens(normalized) + toolCost;
  const excess = initialEstimate - available;
  if (excess > 0) {
    // Keep the current tool result if retiring older exchanges is sufficient.
    history = reduceHistory(messages, excess);
    if (history !== messages) normalized = view(history);
  }
  const removed = history === messages ? 0 : messages.length - history.length + 1;
  const check = enforcePreSendBudget({
    canonical: history, view: normalized, tools, contextWindowTokens: window,
    maxOutputTokens: maxOutput, calibration: calibrationRatio,
    estimatedTokens: history === messages ? initialEstimate : undefined,
  });
  if (check.shrunkResults) normalized = view(history);
  const estimated = check.shrunkResults
    ? estimateMessagesTokens(normalized) + toolCost : check.estimatedTokens;
  const totalTokens = Math.ceil(estimated * check.calibration);
  const maxTokens = Math.max(floor, Math.min(maxOutput, window - totalTokens));
  const limitTokens = window - maxTokens;
  return {
    normalized, maxTokens, removed,
    budget: { ...check, estimatedTokens: estimated, totalTokens, limitTokens,
      overflowTokens: Math.max(0, totalTokens - limitTokens) },
  };
}
