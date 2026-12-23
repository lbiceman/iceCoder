import type { UnifiedMessage } from '../llm/types.js';
import { estimateMessageTokens } from '../llm/token-estimator.js';
import { isMemoryPrompt, parseMemoryPrompt } from '../harness/memory-prompt-budget.js';
import { userRequestText } from '../harness/harness-message-utils.js';

/** Report persisted context only, without returning prompts, file contents or memory bodies. */
export function contextInsights(messages: UnifiedMessage[]) {
  const tokens = { conversation: 0, tools: 0, memory: 0, summary: 0, runtime: 0 };
  const memories = new Map<string, { filename: string; method: string; freshness: string; confidence?: number }>();
  let lastCompact: { before: number; after: number } | undefined;
  let saved = 0;
  for (const msg of messages) {
    const cost = estimateMessageTokens(msg);
    const text = typeof msg.content === 'string' ? msg.content : '';
    if (msg.role === 'tool' || msg.toolCalls?.length) {
      tokens.tools += cost;
      if (msg.role === 'tool' && msg.toolResultMeta) saved += Math.max(0, msg.toolResultMeta.originalTokens - cost);
    } else if (isMemoryPrompt(msg)) {
      tokens.memory += cost;
      const data = parseMemoryPrompt(text);
      if (!data) continue;
      for (const { filename, confidence, freshness } of data.items) {
        memories.set(filename, {
          filename, method: data.method, freshness: typeof freshness === 'string' ? freshness : '',
          ...(typeof confidence === 'number' && Number.isFinite(confidence) ? { confidence } : {}),
        });
      }
    } else if (/^<(context-summary|compact_boundary|recent-dialogue-focus|resume-checkpoint|continuation-guide)/.test(text)) {
      tokens.summary += cost;
      if (text.startsWith('<compact_boundary>')) {
        const before = Number(text.match(/pre_compact_estimated_tokens: (\d+)/)?.[1]);
        const after = Number(text.match(/post_compact_estimated_tokens: (\d+)/)?.[1]);
        if (before && after) lastCompact = { before, after };
      }
    } else if (msg.role === 'assistant' || userRequestText(msg)) tokens.conversation += cost;
    else tokens.runtime += cost;
  }
  return { tokens, memories: [...memories.values()], lastCompact, saved, messages: messages.length };
}
