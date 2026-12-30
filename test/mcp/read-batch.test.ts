import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Harness } from '../../src/harness/harness.js';
import { registeredDefinition } from '../../src/mcp/tool-catalog.js';
import { stagedLookupIds, terminalPage } from '../../src/mcp/read-batch.js';
import { scopeMcpCatalog, createMcpSearch } from '../../src/mcp/tool-discovery.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';

const definition = (operation:string,destructiveHint=false) => registeredDefinition('atlas',
  {command:'offline'},{name:operation,annotations:{destructiveHint},
    inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query']}},'search records');
const lookup = definition('search_records');
const goal = '只查一下仓库里的风扇支架，返回库存量。';
const call = (query:string,id:string) => ({id,name:lookup.name,arguments:{query}});

it('stages only single-intent overlapping searches, without merging pages, IDs or separate requests',()=>{
  const pair = [call('支架','a'),call('风扇支架','b')];
  expect([...stagedLookupIds(pair,[lookup],goal)]).toEqual(['a']);
  expect([...stagedLookupIds(pair.slice().reverse(),[lookup],goal)]).toEqual(['a']);
  expect(stagedLookupIds(pair,[lookup],'分别查一下风扇支架和支架').size).toBe(0);
  expect(stagedLookupIds(pair,[definition('search_records',true)],goal).size).toBe(0);
  const tracked = registeredDefinition('atlas', {command:'offline'}, {name:'search_records',
    annotations:{readOnlyHint:false}, inputSchema:{type:'object'}}, 'Search records and log the query');
  expect(stagedLookupIds(pair,[tracked],goal).size).toBe(0);
  expect(scopeMcpCatalog([tracked], '只读查看记录')).toEqual([]);
  expect(stagedLookupIds([pair[0],call('风扇','c')],[lookup],goal).size).toBe(0);
  expect(stagedLookupIds([pair[0],{...pair[1],arguments:{query:'风扇支架',page:2}}],[lookup],goal).size).toBe(0);
  expect(stagedLookupIds(pair,[lookup],'请修改风扇支架').size).toBe(0);
  expect(stagedLookupIds(pair,[lookup],'只读查看所有模型').size).toBe(0);
});

it('keeps the original spelling and isolates an incomplete alternative without executing it',async()=>{
  const broken = {id:'bad',name:lookup.name,arguments:{raw:'{"query":"支架"'}};
  const batch = [broken, call('风扇 支架','spaced'),call('风扇支架','exact')];
  expect([...stagedLookupIds(batch,[lookup],goal)]).toEqual(['bad','spaced']);
  const registry = new ToolRegistry();
  let runs = 0;
  registry.register({definition:lookup,handler:async()=>{runs++;return {success:true,output:'ok'};}});
  const executor = new ToolExecutor(registry);
  for (const args of [broken.arguments,{}, {page:3}]) {
    expect(await executor.executeTool({...broken,arguments:args})).toMatchObject({success:false});
  }
  expect(runs).toBe(0);
});

it('keeps explicit read-only scope on rewrites, exact names, server browsing and continuation',()=>{
  const update = definition('update_record');
  const tools = [lookup,update,definition('send_message'),definition('get_details',true)];
  for(const [request,anchor] of [[goal,goal],['继续',goal],['Read-only audit', '']]){
    const scoped = scopeMcpCatalog(tools,request,anchor);
    expect(scoped).toEqual([lookup]);
    const search=createMcpSearch(scoped);
    expect(search('', 'atlas').ranked).toEqual([lookup]);
    expect(search(update.name,'').ranked).not.toContain(update);
    expect(search('update record','',5,['send message']).ranked).not.toContain(update);
  }
  expect(scopeMcpCatalog(tools,'先看一下再修改库存','')).toEqual(tools);
});

it('does not conclude on a partial page, empty results or errors',()=>{
  for(const value of [{hasMore:true},{hasMore:false,rows:[]},{hasMore:false,nextCursor:'more'},
    {partial:true,hasMore:false},{error:'bad response',hasMore:false},{truncated:true,hasMore:false}]) {
    expect(terminalPage(JSON.stringify({rows:[1],...value}))).toBe(false);
  }
  expect(terminalPage('not JSON')).toBe(false);
  expect(terminalPage('{"has_more":false,"records":[1]}')).toBe(true);
});

it('discloses deferred reads, retains real receipts and budgets the last read-only answer',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'ice-lookup-'));
  try {
    const registry=new ToolRegistry();
    const reads:string[]=[];
    registry.register({definition:lookup,handler:async args=>{
      reads.push(String(args.query));
      return {success:true,output:JSON.stringify({rows:[{stock:12}],hasMore:false})};
    }});
    for(let i=0;i<25;i++) registry.register({definition:definition('update_item_'+i,true),
      handler:async()=>{throw Error('writes must not be activated')}});
    const harness=new Harness({context:{systemPrompt:'Test',tools:registry.getDefinitions(),memoryPolicy:'off'},
      workspaceRoot:dir,sessionDir:path.join(dir,'sessions'),sessionId:'lookup',memoryDisabled:true,
      loop:{maxRounds:4,maxContextTokens:32768}},new ToolExecutor(registry));
    const usage={provider:'local',inputTokens:18,outputTokens:5,totalTokens:23};
    let count=0;
    const result=await harness.run(goal,async (msgs,opts)=>{
      count++;
      if(count===1)return {content:'',finishReason:'tool_calls',usage,
        toolCalls:[{name:'search_mcp_tools',arguments:{query:'search records'},id:'discover'}]};
      if(count===2)return {content:'',finishReason:'tool_calls',usage,
        toolCalls:[call('支架','a'),call('风扇支架','b'),{id:'bad',name:lookup.name,arguments:{raw:'{"query":'}}]};
      expect(msgs.find(m=>m.toolCallId==='bad')?.content).toContain('not executed');
      expect(msgs.find(m=>m.toolCallId==='a')?.content).toContain('not executed');
      expect(msgs.find(m=>m.toolCallId==='b')?.content).toContain('"stock":12');
      expect(opts?.tools).toEqual([]);
      return {content:'12',finishReason:'stop',usage};
    });
    expect(reads).toEqual(['风扇支架']);
    expect(result.completionStatus).toBe('completed');
    expect(result.content).toBe('12');
    expect(count).toBe(3);
  } finally { await rm(dir,{recursive:true,force:true,maxRetries:5}); }
},30000);
