import { expect, it } from 'vitest';
import { createEvalUsageMeter } from '../../scripts/agent-eval-usage.js';

it('combines concurrent parent and child usage without counting cache reads twice', async () => {
  const meter = createEvalUsageMeter();
  const parent = meter.wrap(async () => ({
    content: '', finishReason: 'stop',
    usage: { inputTokens: 25, outputTokens: 5, totalTokens: 30, provider: 'test' },
  }), 'parent');
  const child = meter.wrap(async () => ({
    content: '', finishReason: 'stop',
    usage: { inputTokens: 80, cacheReadTokens: 70, outputTokens: 1, totalTokens: 81, provider: 'test' },
  }), 'child');
  const opts = { tools: [] };
  await Promise.all([parent([], opts), child([], opts), child([], opts)]);
  expect(meter.snapshot()).toEqual({
    llmCalls: 3, childLlmCalls: 2, totalTokens: 192, childTokens: 162,
    inputTokens: 185, outputTokens: 7, cacheReadTokens: 140, peakPromptTokens: 80,
  });
  const failed = meter.wrap(async () => { throw new Error('unavailable'); }, 'child');
  await expect(failed([], opts)).rejects.toThrow('unavailable');
  expect(meter.snapshot()).toMatchObject({ llmCalls: 4, childLlmCalls: 3, totalTokens: 192 });
  expect(createEvalUsageMeter().snapshot().llmCalls).toBe(0);
});
