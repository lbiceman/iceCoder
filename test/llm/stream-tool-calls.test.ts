import { describe, expect, it, vi } from 'vitest';
import { OpenAIAdapter } from '../../src/llm/openai-adapter.js';
import { LLMAdapter } from '../../src/llm/llm-adapter.js';

const messages = [{role:'user',content:'inspect'}] as const;
const chunk = (...calls: unknown[]) => ({choices:[{delta:{tool_calls:calls}}]});
const done = {choices:[{delta:{},finish_reason:'tool_calls'}]};
const read = {id:'a',function:{name:'read_file',arguments:'{"path":"a.ts"}'}};
function provider(chunks: unknown[][]) {
  const adapter = new OpenAIAdapter({apiKey:'test',model:'deepseek-chat'});
  const create = vi.fn(async () => chunks.shift() ?? []);
  Object.assign(adapter, {client:{chat:{completions:{create}}}});
  return {adapter, create};
}

describe('Chat Completions tool streams', () => {
  it('rejects filtered tool batches and additional calls after a terminal frame but permits usage trailers',async()=>{
    for (const frames of [
      [chunk(read),{choices:[{delta:{},finish_reason:'content_filter'}]}],
      [chunk(read),done,chunk({...read,index:1,id:'b'})],
    ]) {
      await expect(provider([frames]).adapter.stream([...messages],vi.fn(),{})).rejects.toThrow(/Incomplete/);
    }
    const {adapter}=provider([[chunk(read),done,{choices:[],usage:{prompt_tokens:13,completion_tokens:7}}]]);
    const result=await adapter.stream([...messages],vi.fn(),{});
    expect(result.toolCalls).toHaveLength(1);
    expect(result.usage.inputTokens).toBe(13);
  });
  it('accepts split names, out-of-order indexes and id-only continuations without mixing calls', async () => {
    const {adapter} = provider([[
      chunk({index:1,id:'b',function:{name:'code_',arguments:''}}),
      chunk({...read,index:0}),
      chunk({id:'b',function:{name:'intelligence',arguments:'{"action":"symbols",'}}),
      chunk({index:1,function:{arguments:'"query":"pay"}'}}), done,
    ]]);
    expect((await adapter.stream([...messages],vi.fn(),{})).toolCalls).toEqual([
      {id:'a',name:'read_file',arguments:{path:'a.ts'}},
      {id:'b',name:'code_intelligence',arguments:{action:'symbols',query:'pay'}},
    ]);
  });
  it('retries a dropped stream before delivery and emits one complete result', async () => {
    const {adapter,create} = provider([[chunk(read)], [chunk(read),done]]);
    const llm = new LLMAdapter({maxRetries:1,baseDelay:1,maxDelay:1});
    llm.registerProvider(adapter);
    const cb = vi.fn();
    const result = await llm.stream([...messages],cb,{provider:adapter.name});
    expect(create).toHaveBeenCalledTimes(2);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(result.toolCalls).toHaveLength(1);
  });
  it('rejects ambiguous fragments, duplicate ids and malformed JSON before marking the stream done', async () => {
    const parallel = chunk({...read,index:0},{...read,index:1,id:'b'});
    for (const bad of [chunk({function:{arguments:'{}'}}), chunk({...read,index:2}),
      chunk({id:'c',index:2,function:{name:'grep',arguments:'{"query":'}})]) {
      const {adapter} = provider([[parallel,bad,done]]);
      const cb = vi.fn();
      await expect(adapter.stream([...messages],cb,{})).rejects.toThrow(/Incomplete/);
      expect(cb).not.toHaveBeenCalled();
    }
  });
});
