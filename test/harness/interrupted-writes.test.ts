import { expect, it } from 'vitest';
import path from 'node:path';
import { outstandingEffects, pendingEffectSummary, repeatsPendingWrite, pendingEffectNames, pendingWriteTargets, stillUninspected } from '../../src/harness/interrupted-writes.js';
import { registeredDefinition } from '../../src/mcp/tool-catalog.js';
import { normalizeOperationOutcome } from '../../src/harness/operation-outcome.js';

it('requires a fresh matching read for each interrupted resource, without storing argument values',()=>{
  const tools = [true,false].map(readOnlyHint => registeredDefinition('two_parts',{command:'test'},{
    name:readOnlyHint?'fetch':'apply',description:'test',annotations:{readOnlyHint},inputSchema:{type:'object'},
  },'test'));
  const write = (i:number)=>({id:'w'+i,name:tools[1].name,arguments:{team_id:'internal',itemId:i}});
  const read = (i:number)=>({id:'r'+i,name:tools[0].name,arguments:{item_id:i,teamId:'internal'}});
  const calls = Array.from({length:45},(_,i)=>write(i));
  const pending = pendingEffectNames([...calls,read(80)],tools);
  expect(pending).toHaveLength(45);
  expect(pending.join()).not.toContain('internal');
  expect(pendingEffectSummary(pending)).toContain('(+25)');
  expect(pendingEffectSummary(pending)).not.toMatch(/[0-9a-f]{24}/);
  expect(repeatsPendingWrite(write(26),tools,pending)).toBe(true);
  expect(repeatsPendingWrite(write(99),tools,pending)).toBe(false);
  expect(repeatsPendingWrite({...write(1),arguments:{}},tools,pending)).toBe(true);
  expect(repeatsPendingWrite(write(1),tools,['mcp:two_parts:apply'])).toBe(true);
  expect(repeatsPendingWrite(write(1),tools,[tools[1].name])).toBe(true);
  expect(repeatsPendingWrite(read(1),tools,pending)).toBe(false);
  const inspect = [read(99), read(32),{...read(1),arguments:{item_id:1,teamId:'elsewhere'}}];
  const results = inspect.map(t=>normalizeOperationOutcome(t,{success:true,output:'ok'}));
  const left = outstandingEffects(pending,tools,results,new Set(),false,inspect);
  expect(left).toEqual(pending.filter((_,i)=>i!==32));
  expect(repeatsPendingWrite(write(32),tools,left)).toBe(false);
});

it('keeps command, file and independent remote scopes pending across partial inspections',()=>{
  const tool = (server:string, readOnlyHint:boolean) => registeredDefinition(server,{command:'test'},
    {name:readOnlyHint?'inspect':'apply',description:'op',inputSchema:{type:'object'},annotations:{readOnlyHint}},'op');
  const defs = [tool('region_a',false),tool('region_a',true),tool('region',true)];
  const call = (name:string)=>({id:name,name,arguments:{secret:'not persisted'}});
  const result = (name:string)=>normalizeOperationOutcome(call(name),{success:true,output:'data'});
  const pending = pendingEffectNames(['run_command','edit_file',defs[0].name,'search_mcp_tools'].map(call),defs);
  expect(pending).toEqual(['run_command','edit_file','mcp:region_a:apply']);
  const other = [result('read_file'),result(defs[2].name),result(defs[0].name),result('run_command')];
  const left = outstandingEffects(pending, defs, other, new Set(['run_command']),true);
  expect(left).toEqual(['run_command','mcp:region_a:apply']);
  const observed = result(defs[1].name);
  expect(outstandingEffects(left,defs,[{...observed,legacySynthetic:true}],new Set(),false)).toEqual(left);
  expect(outstandingEffects(left,defs,[observed],new Set(),false)).toEqual(['run_command']);
  expect(outstandingEffects(left,defs,[observed,result('run_command')],new Set(),false)).toEqual([]);
});

it('only retains workspace paths and requires fresh observations of each interrupted target', () => {
  const root = path.resolve('workspace');
  const paths = ['a.ts','src/b.ts','../outside','invalid\ntext','./a.ts'];
  const targets = pendingWriteTargets(root,paths.map(file=>({
    name:'write_file',id:'write',arguments:{path:file,content:'do not save'},
  })));
  expect(targets).toEqual(['a.ts','src/b.ts']);
  const aliases = Array.from({length:520},(_,i)=>'folder'+i+'/../a.ts');
  const more = Array.from({length:260},(_,i)=>'part'+i+'.ts');
  expect(pendingWriteTargets(root,[...aliases,...more].map((file,i)=>({
    id:String(i),name:'edit_file',arguments:{path:file},
  })))).toHaveLength(257);
  expect(pendingWriteTargets(root,[{id:'write',name:'edit_file',arguments:{filePath:'src/b.ts'}}])).toEqual(['src/b.ts']);
  const calls = ['other.ts',path.resolve(root,'a.ts'),'src/b.ts'].map((file,i)=>({
    id:String(i),name:'read_file',arguments:i === 1 ? {filePath:file} : {path:file},
  }));
  const results = calls.map(call=>normalizeOperationOutcome(call,{success:true,output:'read'}));
  expect(stillUninspected(root,targets,calls,[results[0]])).toEqual(targets);
  expect(stillUninspected(root,targets,calls,[results[1],{...results[2],legacySynthetic:true}])).toEqual(['src/b.ts']);
  expect(stillUninspected(root,targets,calls,results)).toEqual([]);
  for (const batch of [calls, [...calls].reverse()]) {
    const write = {name:'edit_file',id:'w',arguments:{path:'./src/b.ts'}};
    expect(stillUninspected(root,targets,[write,...batch],results)).toEqual(['src/b.ts']);
    expect(stillUninspected(root,targets,[...batch,write],results)).toEqual(['src/b.ts']);
  }
});
