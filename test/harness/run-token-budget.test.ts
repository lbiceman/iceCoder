import { it, expect, vi } from 'vitest';
import { LoopController } from '../../src/harness/loop-controller.js';
import { bindRunRequests } from '../../src/harness/run-deadline.js';
import { TokenBudgetExhausted, TokenBudgetTracker } from '../../src/harness/token-budget.js';
import { estimateMessagesTokens } from '../../src/llm/token-estimator.js';
import type { LLMResponse } from '../../src/llm/types.js';

const messages = [{role:'user' as const,content:'Check the workspace'}];
const input = estimateMessagesTokens(messages);
const answer = (n:number):LLMResponse => ({content:'done',finishReason:'stop',
  usage:{inputTokens:input,outputTokens:n,totalTokens:input+n,provider:'test'}});

it('reserves before yielding across streams, compaction and recall, then refunds unused output',async()=>{
  const budget = new TokenBudgetTracker({totalBudget:input*3 + 100});
  const chat = vi.fn(async()=>answer(10));
  let resolve!: (r:LLMResponse) => void;
  const bound = bindRunRequests(undefined,chat,()=>new Promise(r=>{resolve=r;}),budget);
  const pending = bound.stream!(messages,()=>{}, {tools:[],maxTokens:80});
  await bound.chat(messages,{tools:[],usageSource:'compaction',maxTokens:10});
  expect(budget.getRemaining()).toBe(input+10);
  await expect(bound.chat([...messages,...messages,...messages],{tools:[],usageSource:'memory_recall'}))
    .rejects.toBeInstanceOf(TokenBudgetExhausted);
  expect(chat).toHaveBeenCalledTimes(1);
  resolve(answer(5));
  await pending;
  expect(budget.getRemaining()).toBe(input+85);
  await bound.chat(messages,{tools:[],usageSource:'memory_recall'});
  expect(chat).toHaveBeenLastCalledWith(messages,expect.objectContaining({maxTokens:85}));
  expect(budget.getRemaining()).toBe(75);
});

it('keeps one parent reserve across concurrent workers and auxiliary requests',async()=>{
  const parent = new TokenBudgetTracker({totalBudget:9000});
  const one = parent.forWorker(1200);
  const two = parent.forWorker(1200);
  expect(one.getRemaining()).toBe(6000);
  let finish!: (r:LLMResponse)=>void;
  const call = one.request(messages,{tools:[],maxTokens:9000},max=>{
    expect(max).toBe(6000-input);
    return new Promise(r=>{finish=r;});
  });
  expect(parent.getRemaining()).toBe(3000);
  expect(two.getRemaining()).toBe(0);
  const post = vi.fn(async()=>answer(5));
  await expect(two.request(messages,{tools:[],usageSource:'compaction'},post)).rejects.toBeInstanceOf(TokenBudgetExhausted);
  expect(post).not.toHaveBeenCalled();
  await parent.request(messages,{tools:[]},post);
  finish(answer(80));
  await call;
  expect(two.getRemaining()).toBe(6000-2*input-85);
  expect(parent.getTotalUsed()).toBe(2*input+85);
  await expect(one.request(messages,{tools:[]},async()=>{throw Error('offline');})).rejects.toThrow('offline');
  expect(parent.getRemaining()).toBe(9000-2*input-85);
});

it('releases aborted reservations and bounds missing usage without changing provider data',async()=>{
  const controller = new LoopController({tokenBudget:500,maxRounds:3});
  controller.resetForNewRun();
  const first = controller.budget!;
  const stop = new AbortController();
  const hung = bindRunRequests(stop.signal,()=>new Promise(()=>{}),undefined,first);
  const call = hung.chat(messages,{tools:[],maxTokens:490});
  stop.abort();
  await expect(call).rejects.toThrow();
  expect(first.getRemaining()).toBe(500);
  const result = {...answer(0),usage:undefined} as unknown as LLMResponse;
  const missing = bindRunRequests(undefined,async()=>result,undefined,first);
  await missing.chat(messages,{tools:[],maxTokens:100});
  expect(first.getTotalUsed()).toBe(input+1);
  expect(result.usage).toBeUndefined();
  controller.resetForNewRun();
  await missing.chat(messages,{tools:[],maxTokens:100});
  expect(controller.getRemainingTokenBudget()).toBe(500);
  expect(first.getTotalUsed()).toBe(2*(input+1));
});
