import type { ChatFunction } from '../src/harness/types.js';

/** 用例内所有 chat 共用计数器。只累加返回的用量，不保留消息或模型输出。 */
export function createEvalUsageMeter() {
  const totals = {
    llmCalls: 0,
    childLlmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    childTokens: 0,
    cacheReadTokens: 0,
    peakPromptTokens: 0,
  };

  function wrap(chat: ChatFunction, source: 'parent' | 'child'): ChatFunction {
    return async (messages, options) => {
      totals.llmCalls++;
      if (source === 'child') totals.childLlmCalls++;
      const response = await chat(messages, options);
      const { inputTokens, outputTokens, cacheReadTokens } = response.usage;
      totals.inputTokens += inputTokens;
      totals.outputTokens += outputTokens;
      totals.totalTokens += inputTokens + outputTokens;
      if (source === 'child') totals.childTokens += inputTokens + outputTokens;
      totals.cacheReadTokens += cacheReadTokens ?? 0;
      totals.peakPromptTokens = Math.max(totals.peakPromptTokens, inputTokens);
      return response;
    };
  }

  return { wrap, snapshot: () => ({ ...totals }) };
}

type EvalUsageMeter = ReturnType<typeof createEvalUsageMeter>;
export type EvalUsage = ReturnType<EvalUsageMeter['snapshot']>;
