import { expect, it, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import { editCheckpoint, requestsIncrementalChecks, requestedEditCheck } from '../../src/harness/verification-cadence.js';
import { buildVerificationPlan } from '../../src/harness/verification-plan.js';
import { createVerificationRuntimeState, isVerificationFresh, recordVerificationCommandResult } from '../../src/harness/verification-state.js';
import { StreamingToolExecutor } from '../../src/harness/streaming-tool-executor.js';
import type { ToolExecutor } from '../../src/tools/tool-executor.js';
import type { HarnessStepEvent } from '../../src/harness/types.js';
import { checkedEdits, matchesCheck } from '../../scripts/verification-trace.js';
import { mcpEvidenceHint, roundToolView } from '../../src/harness/round-tool-view.js';
import type { ToolDefinition, UnifiedMessage } from '../../src/llm/types.js';

it('never runs a project default on a stale write, changed command, quoted example or ambiguous plan', () => {
  const state = createVerificationRuntimeState();
  state.workspaceMutationVersion = 3;
  const plan = buildVerificationPlan({source:'runtime_default',workspaceRoot:process.cwd(),commands:['cargo test']})!;
  const calls = [{id:'a',name:'patch_file',arguments:{}}];
  const check=(text:string,prev=2,batch=calls)=>requestedEditCheck(text,{kind:'resolved',plan},state,prev,batch);
  const goal = 'Run cargo test after each change.';
  expect(check(goal)?.command).toBe('cargo test');
  expect(check('每次修改后运行 `cargo test`。')?.command).toBe('cargo test');
  expect(check(goal,3)).toBeUndefined();
  expect(check(goal,2,[...calls,...calls])).toBeUndefined();
  expect(check('Run cargo test --lib after each change.')).toBeUndefined();
  expect(check('After each edit run cargo test && echo ok')).toBeUndefined();
  expect(check('After each edit run cargo test; echo ok')).toBeUndefined();
  expect(check('Do not run tests. After each edit run cargo test.')).toBeUndefined();
  expect(check('> Run cargo test after each change.')).toBeUndefined();
  expect(check('Do not run cargo test after each change.')).toBeUndefined();
  expect(check('Check after each change. Finally run cargo test.')).toBeUndefined();
  expect(check('Run cargo test once when finished.')).toBeUndefined();
  plan.commands.push({...plan.commands[0],command:'cargo fmt'});
  expect(check(goal)).toBeUndefined();
});

it('hides edit schemas only until the requested check produces a terminal result', () => {
  const tools = ['edit_file','read_file','run_command','patch_file'].map(name => ({name} as ToolDefinition));
  const plan = buildVerificationPlan({source:'user',workspaceRoot:process.cwd(),commands:['node validate.mjs']})!;
  const verificationState = createVerificationRuntimeState();
  const state = {tools, verificationPlanResolution:{kind:'resolved' as const,plan}, verificationState};
  const view = (goal = '每次修改后测试') => roundToolView(state,goal,[]);
  expect(view()).toBe(tools);
  verificationState.workspaceMutationVersion++;
  expect(view('完成后统一验证')).toBe(tools);
  expect(view().map(t=>t.name)).toEqual(['read_file','run_command']);
  expect(tools).toHaveLength(4);
  recordVerificationCommandResult(verificationState,{plan,result:{
    kind:'foreground',command:'node validate.mjs',foregroundSuccess:false,exitCode:2,
  }});
  expect(view()).toBe(tools);
});

it('keeps repeated MCP evidence advice local to the batch without projecting its payload', () => {
  const calls = ['c1','c2'].map(id=>({id,name:'mcp_demo_lookup',arguments:{}}));
  const batch: UnifiedMessage[] = [
    {role:'assistant',content:'',toolCalls:calls},
    ...calls.map(c=>({role:'tool' as const,toolCallId:c.id,content:'opaque content'})),
  ];
  expect(mcpEvidenceHint(batch)).toContain('identical');
  expect(mcpEvidenceHint(batch)).not.toContain('opaque content');
  expect(mcpEvidenceHint([...batch,{role:'user',content:'next task'}])).toBeUndefined();
  expect(mcpEvidenceHint(batch.slice(0,2))).not.toContain('identical');
  calls.forEach(c=>{c.name='read_file';});
  expect(mcpEvidenceHint(batch)).toBeUndefined();
});

it.each([
  ['每次修改后都要跑一次测试',true],
  ['每实现一个模块先验证再继续',true],
  ['Check the result after each change',true],
  ['Write one handler, run the checks, then do the next',true],
  ['Write one handler and then run tests',false],
  ['Do not run tests after each change',false],
  ['每个文件改完以后最后统一测试',false],
  ['不用每改一个函数都运行测试',false],
  ['Please run tests before finishing',false],
] as const)('respects explicit verification cadence for %s',(goal,value)=>{
  expect(requestsIncrementalChecks(goal)).toBe(value);
});

it('requires fresh terminal evidence but allows continuing from a failing intermediate test',()=>{
  const state = createVerificationRuntimeState();
  const plan = buildVerificationPlan({source:'user',workspaceRoot:process.cwd(),commands:['node verify.js']})!;
  const pending = () => editCheckpoint('每次修改后测试',{kind:'resolved',plan},state)?.pending;
  expect(pending()).toBe(false);
  state.workspaceMutationVersion++;
  const result = {kind:'foreground' as const,command:'node verify.js',foregroundSuccess:true};
  recordVerificationCommandResult(state,{plan,result,mutationVersion:0});
  expect(pending()).toBe(true);
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(false);
  recordVerificationCommandResult(state,{plan,result:{...result,kind:'background_start'}});
  expect(pending()).toBe(true);
  recordVerificationCommandResult(state,{plan,result:{...result,foregroundSuccess:false,exitCode:1}});
  expect(pending()).toBe(false);
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(false);
  state.workspaceMutationVersion++;
  expect(pending()).toBe(true);
  recordVerificationCommandResult(state,{plan,result});
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(true);
});

it('does not count echoed commands, wrong directories, early starts, or adjacent edits as verification',()=>{
  expect(matchesCheck('echo node check.mjs','node check.mjs')).toBe(false);
  expect(matchesCheck('cd elsewhere && node check.mjs','node check.mjs')).toBe(false);
  const edit: HarnessStepEvent = {type:'tool_result',toolName:'edit_file',toolSuccess:true};
  const run: HarnessStepEvent = {type:'tool_result',toolName:'run_command',toolSuccess:true,toolArgs:{command:'node check.mjs'}};
  const check = (events:HarnessStepEvent[]) => checkedEdits(events,['node check.mjs'],2);
  expect(check([run,edit,edit,run])).toBe(false);
  expect(check([edit,{...run,toolOutput:'{"mode":"background"}'},edit,run])).toBe(false);
  expect(check([edit,{...run,toolOutcome:'policy_block'},edit,run])).toBe(false);
  expect(check([edit,{...run,toolSuccess:false,toolOutput:'Exit code: 1'},edit,run])).toBe(true);
});

it('removes completed abort listeners and never dispatches queued writes after cancellation',async()=>{
  const stop = new AbortController();
  const executeTool=vi.fn().mockResolvedValue({success:true,output:'ok'});
  const stream = new StreamingToolExecutor({executeTool} as unknown as ToolExecutor,undefined,stop.signal);
  for(let i=0;i<12;i++) await stream.flush();
  expect(getEventListeners(stop.signal,'abort')).toHaveLength(0);
  stream.submit({id:'write',name:'write_file',arguments:{}});
  stop.abort();
  await stream.flush();
  expect(executeTool).not.toHaveBeenCalled();
});
