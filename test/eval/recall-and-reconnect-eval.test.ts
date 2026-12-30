/**
 * 记忆精排让路、断线补发。不打外部 API。
 * 工具轮之后仍用关键词；只有话题切换或明确在问约定时才精排，并且超时后放行。
 * 连接没打开时用户消息入队，其它消息丢掉，关连接不清本地「正在跑」。
 */
import { describe, expect, it } from 'vitest';

import { hasTopicShifted, raceMemorySideQuery } from '../../src/harness/harness-memory.js';
import {
  asksAboutRememberedContext,
  resolveRecallInjectMode,
} from '../../src/harness/harness-round-prep.js';
import { ChatOutbox } from '../../src/public/js/chat-outbox';

describe('eval: recall yield and reconnect queue', () => {
  it('keeps keyword recall after tools unless the user changes topic or asks what was remembered', () => {
    expect(resolveRecallInjectMode({
      casual: false,
      hadToolRoundThisRun: true,
    })).toBe('coarse_pre_llm');
    expect(asksAboutRememberedContext('继续修这个 bug')).toBe(false);
    expect(asksAboutRememberedContext('上次测试失败了，帮我看一下')).toBe(false);
    expect(asksAboutRememberedContext('你记得我上次怎么配置的吗')).toBe(true);
    expect(resolveRecallInjectMode({
      casual: false,
      hadToolRoundThisRun: true,
      asksMemory: true,
    })).toBe('default');
    expect(hasTopicShifted(
      '给登录页补一个空状态',
      '把发布脚本改成只打 linux 包',
    )).toBe(true);
    expect(resolveRecallInjectMode({
      casual: false,
      hadToolRoundThisRun: true,
      topicShifted: true,
    })).toBe('default');
  });

  it('returns the keyword fallback when a side query does not finish in time', async () => {
    const started = Date.now();
    let sawAbort = false;
    const result = await raceMemorySideQuery((signal) => {
      signal.addEventListener('abort', () => {
        sawAbort = true;
      });
      return new Promise<string>(() => {});
    }, 'keyword', 40);
    expect(result).toBe('keyword');
    expect(sawAbort).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('preserves ordering on reconnect and never evicts an older pending input', () => {
    const queue = new ChatOutbox(2);
    const add = (content:string) => queue.enqueue('s',{ type:'message', content });
    expect([add('a'),add('b'),add('c')]).toEqual([true,true,false]);
    expect(queue.next()).toBeUndefined();
    queue.subscribe('s','one');
    const first = queue.next()!;
    expect(first.content).toBe('a');
    queue.disconnect();
    queue.subscribe('s','one');
    expect(queue.next()).toEqual(first);
    queue.acknowledge({...first,state:'accepted'});
    expect(queue.next()?.content).toBe('b');
  });

  it('stops retries and allows manual recovery without pausing unrelated sessions', () => {
    const queue = new ChatOutbox();
    for (const session of ['a','a','b']) queue.enqueue(session,{type:'message',content:session});
    queue.subscribe('a','one');
    const sent = queue.next()!;
    queue.pause('a');
    expect(queue.retry(sent.deliveryId)).toBe(false);
    queue.disconnect();
    queue.subscribe('a','one');
    expect(queue.next()).toBeUndefined();
    queue.acknowledge({...sent,state:'accepted'});
    expect(queue.next()).toBeUndefined();
    expect(queue.takeUncertain('a')?.content).toBe('a');
    queue.subscribe('b','one');
    expect(queue.next()?.content).toBe('b');
  });
});
