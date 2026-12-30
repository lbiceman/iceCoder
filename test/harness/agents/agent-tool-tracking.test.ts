import { expect, it } from 'vitest';
import { AgentToolTracking, collectCommandRecords, type TrackedAgent } from '../../../src/harness/agents/agent-tool-tracking.js';
import { WriteLeaseRegistry } from '../../../src/harness/agents/write-lease.js';
import type { ToolCall } from '../../../src/llm/types.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

function fixture() {
  const run: TrackedAgent = {
    workspaceRoot:process.cwd(),agentId:'child',view:{} as TrackedAgent['view'],conflicts:[],
    commands:new Map(), originals:new Map(), touched:new Map(), fileStats:new Map(),
  };
  const tracking = new AgentToolTracking(new WriteLeaseRegistry(),new Map([[run.agentId,run]]),Date.now);
  return {run, tracking, recorder:tracking.createRecorder(run)};
}
const command = (id:string,args:Record<string,unknown> = {command:'verify'}):ToolCall =>
  ({id,name:'run_command',arguments:args});

it.each([false,true])('does not rebase a child verification across a concurrent write (own change %s)',async own=>{
  const {run,tracking,recorder}=fixture();
  const call=command('check');
  await recorder.beforeTool(call);
  tracking.noteWrite();
  if(own) tracking.onCommandWorkspaceChange(run,call,{created:[],changed:['report.md'],deleted:[]});
  await recorder.afterTool(call,{success:true,output:'ok'});
  expect(run.commands.get(call.id)?.writeSeq).toBeLessThan(tracking.revision);
  const fresh=command('next');
  await recorder.beforeTool(fresh);
  await recorder.afterTool(fresh,{success:true,output:'ok'});
  expect(run.commands.get(fresh.id)?.writeSeq).toBe(tracking.revision);
});

it('checks each background invocation by ID and keeps its starting revision', async()=>{
  const {run,tracking,recorder}=fixture();
  for(const taskId of ['a','b']){
    const call=command('start'+taskId);
    await recorder.beforeTool(call);
    await recorder.afterTool(call,{success:true,output:JSON.stringify({taskId,mode:'background',status:'running'})});
  }
  tracking.noteWrite();
  const poll=command('status',{action:'check',task_id:'a'});
  await recorder.beforeTool(poll);
  await recorder.afterTool(poll,{success:true,output:JSON.stringify({taskId:'a',command:'verify',status:'completed',exitCode:0})});
  expect(collectCommandRecords(run).filter(c=>c.pending).map(c=>c.toolCallId)).toEqual(['startb']);
  expect(run.commands.get('status')?.writeSeq).toBeLessThan(tracking.revision);
});

it('reports modifications to existing files detected through shell diffs',async()=>{
  const {run,tracking}=fixture();
  run.workspaceRoot=await mkdtemp(path.join(os.tmpdir(),'tracked-change-'));
  try {
    await writeFile(path.join(run.workspaceRoot,'value.txt'),'actual');
    tracking.onCommandWorkspaceChange(run,command('build'),{changed:['value.txt'],created:[],deleted:[]});
    expect(await tracking.finalFileChanges(run)).toMatchObject([{path:'value.txt',viaCommand:true}]);
  } finally {await rm(run.workspaceRoot,{recursive:true,force:true});}
});
