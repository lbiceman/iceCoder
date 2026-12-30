import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { it, expect } from 'vitest';
import { createProviderAdapter } from '../../src/llm/provider-adapter-config.js';
import { LLMAdapter } from '../../src/llm/llm-adapter.js';
import { cleanText } from '../../src/llm/text-sanitize.js';

async function loopback(handle:(req:IncomingMessage, res:ServerResponse, body:string)=>void,
    run:(base:string)=>Promise<void>) {
  const server = createServer(async (req,res) => {
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) text += chunk;
    handle(req,res,text);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('Missing loopback port');
    await run('http://127.0.0.1:' + addr.port + '/v1');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

const messages = [{role:'user' as const,content:'检查𠮷🚧'}];
const tool = {type:'function_call',call_id:'a',id:'item',name:'inspect',arguments:'{"file":"新"}',status:'completed'};
const usage = {input_tokens:8,output_tokens:3,total_tokens:11};
const response = {status:'completed',output:[tool],usage};

it('preserves protocol, credentials, text and tool arguments for concurrent turns across provider reloads',async()=>{
  expect(cleanText('𠮷🚧\ud800')).toBe('𠮷🚧�');
  const requests:unknown[] = [];
  await loopback((req,res,body)=>{
    requests.push([req.url,req.headers.authorization,req.headers['x-api-key'],JSON.parse(body).model,
      body.includes(messages[0].content)]);
    res.setHeader('Content-Type','application/json');
    const result = req.url === '/v1/messages'
      ? {content:[{type:'tool_use',id:'a',name:'inspect',input:{file:'新'}}],usage,stop_reason:'tool_use'}
      : req.url === '/v1/responses' ? response
      : {choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,
        tool_calls:[{type:'function',id:'a',function:{name:'inspect',arguments:tool.arguments}}]}}],
        usage:{prompt_tokens:8,completion_tokens:3,total_tokens:11}};
    res.end(JSON.stringify(result));
  },async apiUrl=>{
    const live = new LLMAdapter({maxRetries:0});
    const modes = ['chat_completions','anthropic_messages','responses'] as const;
    const turns = modes.map(apiMode=>{
      const adapter = createProviderAdapter({id:'local-generation',apiMode,apiUrl,apiKey:'key-'+apiMode,
        modelName:apiMode,isDefault:true,parameters:{maxTokens:80}});
      live.replaceProviders([{adapter,model:{modelName:apiMode,maxContextTokens:16000,
        maxOutputTokens:80,supportsVision:false}}],adapter.name);
      return live.snapshotForTurn();
    });
    const results = await Promise.all(turns.map(turn => turn.chat(messages)));
    for (const result of results) {
      expect(result.finishReason).toBe('tool_calls');
      expect(result.toolCalls).toEqual([{id:'a',name:'inspect',arguments:{file:'新'}}]);
      expect(result.usage.totalTokens).toBe(11);
    }
    expect(requests).toHaveLength(3);
    expect(requests).toEqual(expect.arrayContaining([
      ['/v1/chat/completions','Bearer key-chat_completions',undefined,'chat_completions',true],
      ['/v1/messages',undefined,'key-anthropic_messages','anthropic_messages',true],
      ['/v1/responses','Bearer key-responses',undefined,'responses',true],
    ]));
  });
});

it('accepts only final Responses calls and does not publish partial attempts to the harness',async()=>{
  const draft = {type:'response.output_item.added',item:{...tool,arguments:'{"file":"旧"}'}};
  const complete = {type:'response.completed',response};
  const incomplete = {type:'response.incomplete',response:{...response,status:'incomplete',
    incomplete_details:{reason:'max_output_tokens'}}};
  let events:unknown[] = [];
  let nonStream:unknown;
  await loopback((_req,res)=>{
    if (nonStream) {
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(nonStream));
    } else {
      res.setHeader('Content-Type','text/event-stream');
      for (const event of events) res.write('data: '+JSON.stringify(event)+'\n\n');
      res.end('data: [DONE]\n\n');
    }
  },async apiUrl=>{
    const adapter = createProviderAdapter({id:'loopback',apiMode:'responses',apiUrl,
      apiKey:'test',modelName:'test',isDefault:true,parameters:{maxTokens:80}});
    let finished = 0;
    const stream = () => adapter.stream(messages,(_,done)=>{if(done) finished++},{});
    for (const batch of [
      [draft], [draft,{type:'response.failed'}], [complete,draft], [complete,complete],
      [{...complete,response:{...response,output:[tool,tool]}}],
      [{...complete,response:{...response,output:[tool,{...tool,call_id:'b',arguments:'{'}]}}],
      [{...incomplete,response:{...incomplete.response,incomplete_details:{reason:'content_filter'}}}],
    ]) {
      events = batch;
      await expect(stream()).rejects.toThrow(/incomplete or ambiguous/i);
    }
    expect(finished).toBe(0);
    events = [draft,incomplete];
    const limited = await stream();
    expect(limited.finishReason).toBe('length');
    expect(limited.toolCalls).toBeUndefined();
    events = [draft,complete];
    expect((await stream()).toolCalls).toEqual([{id:'a',name:'inspect',arguments:{file:'新'}}]);
    expect(finished).toBe(2);
    nonStream = {...response,status:'failed'};
    await expect(adapter.chat(messages,{})).rejects.toThrow(/incomplete or ambiguous/i);
  });
});
