/**
 * LLMAdapter.pruneProviders 回归测试（修复 P2-18）。
 *
 * 背景：热重载只按 id 覆盖注册，被删除/改名的 provider 会残留在内部 Map，
 * 仍可能被选为默认或被引用。pruneProviders 在重载后清理不在新集合内的旧项。
 */

import { describe, it, expect, vi } from 'vitest';
import { LLMAdapter } from '../../src/llm/llm-adapter.js';
import type { LLMResponse, ProviderAdapter, UnifiedMessage } from '../../src/llm/types.js';

function fakeProvider(name: string): ProviderAdapter {
  return {
    name,
    chat: vi.fn(
      async (): Promise<LLMResponse> => ({
        content: name,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, provider: name },
        finishReason: 'stop',
      }),
    ),
    stream: vi.fn() as any,
    countTokens: vi.fn().mockResolvedValue(0),
  };
}

const msgs: UnifiedMessage[] = [{ role: 'user', content: 'hi' }];

it('pins capability limits and credentials by generation, including a reused provider id', async () => {
  const live = new LLMAdapter({maxRetries:0});
  const before = fakeProvider('shared'), after = fakeProvider('shared');
  const model = {modelName:'small', supportsVision:false, maxContextTokens:16000, maxOutputTokens:1000};
  live.replaceProviders([{adapter:before, model}], 'shared');
  const turn = live.snapshotForTurn();
  live.replaceProviders([{adapter:after, model:{...model, modelName:'large', supportsVision:true}}], 'shared');
  expect(() => live.replaceProviders([{adapter:before, model}], 'missing')).toThrow();
  await turn.chat(msgs);
  expect(before.chat).toHaveBeenCalledTimes(1);
  expect(after.chat).not.toHaveBeenCalled();
  expect(turn.getTurnModel()).toEqual(model);
  await live.chat(msgs);
  expect(after.chat).toHaveBeenCalledTimes(1);
  expect(live.getTurnModel()).toMatchObject({modelName:'large',supportsVision:true});
});

describe('LLMAdapter.pruneProviders（P2-18）', () => {
  it('移除不在 keepNames 内的陈旧 provider', () => {
    const adapter = new LLMAdapter({ maxRetries: 0 });
    adapter.registerProvider(fakeProvider('a'));
    adapter.registerProvider(fakeProvider('b'));
    adapter.registerProvider(fakeProvider('c'));
    expect(adapter.getProviderNames().sort()).toEqual(['a', 'b', 'c']);

    // 模拟热重载：新配置只剩 a、c
    adapter.pruneProviders(['a', 'c']);
    expect(adapter.getProviderNames().sort()).toEqual(['a', 'c']);
  });

  it('被移除的若是当前默认 provider，则清空默认指向', async () => {
    const adapter = new LLMAdapter({ maxRetries: 0 });
    adapter.registerProvider(fakeProvider('old'));
    adapter.registerProvider(fakeProvider('new'));
    adapter.setDefaultProvider('old');

    adapter.pruneProviders(['new']);

    // old 已移除，默认被清空：无显式 provider 时调用应报错
    expect(adapter.getProviderNames()).toEqual(['new']);
    await expect(adapter.chat(msgs)).rejects.toThrow(/no default provider|No provider/i);
  });

  it('保留集合内的 provider 不受影响，仍可正常调用', async () => {
    const adapter = new LLMAdapter({ maxRetries: 0 });
    adapter.registerProvider(fakeProvider('keep'));
    adapter.registerProvider(fakeProvider('drop'));
    adapter.setDefaultProvider('keep');

    adapter.pruneProviders(['keep']);

    const resp = await adapter.chat(msgs);
    expect(resp.content).toBe('keep');
  });
});
