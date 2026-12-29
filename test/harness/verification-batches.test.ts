import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { TaskState } from '../../src/harness/task-state.js';
import { executeStopVerificationPlan } from '../../src/harness/harness-stop-verification.js';
import { buildVerificationPlan } from '../../src/harness/verification-plan.js';
import { createVerificationRuntimeState, isVerificationFresh, sanitizeVerificationRuntimeState } from '../../src/harness/verification-state.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(),'ice-batches-')); });
afterEach(async () => { await rm(root,{recursive:true,force:true}); });

function fixture(source: 'runtime_default' | 'user' = 'runtime_default') {
  const commands = Array.from({length:19},(_,i) => 'cd "packages/p' + i + '" && npm test');
  const plan = buildVerificationPlan({source,commands,workspaceRoot:root})!;
  const taskState = new TaskState('verify');
  const state = createVerificationRuntimeState();
  const calls: string[] = [];
  const run = (onBatchComplete?: (count:number) => Promise<void>, verificationState = state, fail = -1) =>
    executeStopVerificationPlan({plan, taskState, verificationState, onBatchComplete, async executeToolCall(tc) {
      const command = String(tc.arguments.command);
      calls.push(command);
      return {classification:{kind:'foreground',command,foregroundSuccess: command !== commands[fail]},
        output:'check', evidenceRef:tc.id};
    }});
  return {plan,taskState,state,commands,calls,run};
}

it('stops before the next batch if its progress cannot be saved',async()=>{
  const {plan,state,taskState} = fixture();
  let commands = 0;
  const result = await executeStopVerificationPlan({plan,taskState,verificationState:state,
    onBatchComplete:async()=>false, async executeToolCall(tc) {
      commands++;
      return {classification:{kind:'foreground',command:String(tc.arguments.command),foregroundSuccess:true},
        output:'ok',evidenceRef:tc.id};
    }});
  expect(result).toMatchObject({status:'unavailable',reason:'checkpoint_failed'});
  expect(commands).toBe(8);
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(false);
});

it('restores two successive batch checkpoints and checks all remaining packages', async () => {
  const {plan,state,commands,calls,run} = fixture();
  const stop = async () => { throw Error('restart'); };
  await expect(run(stop)).rejects.toThrow('restart');
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(false);
  expect(calls).toHaveLength(8);
  const restored = sanitizeVerificationRuntimeState(JSON.parse(JSON.stringify(state)));
  await expect(run(stop,restored)).rejects.toThrow('restart');
  expect(calls).toHaveLength(16);
  expect(restored.commandProgress).toHaveLength(16);
  expect((await run(undefined,restored)).status).toBe('passed');
  expect(calls).toEqual(commands);
  expect(isVerificationFresh(restored,plan.fingerprint)).toBe(true);
});

it('seals a slow prefix and cannot reuse it after loss of even the final receipt', async () => {
  const {plan,state,taskState,commands,calls,run} = fixture();
  let time = 0;
  const interrupted = executeStopVerificationPlan({
    plan, taskState, verificationState:state, now:()=>time,
    async executeToolCall(tc) {
      time += 16_000;
      const command = String(tc.arguments.command);
      calls.push(command);
      return {classification:{kind:'foreground',command,foregroundSuccess:true},output:'ok',evidenceRef:tc.id};
    },
    async onBatchComplete(count) { throw Error('stopped at '+count); },
  });
  await expect(interrupted).rejects.toThrow('stopped at 2');
  const saved = sanitizeVerificationRuntimeState(JSON.parse(JSON.stringify(state)));
  expect((await run()).status).toBe('passed');
  expect(calls).toEqual(commands);
  saved.commandProgress.pop();
  calls.length = 0;
  expect((await run(undefined,saved)).status).toBe('passed');
  expect(calls).toEqual(commands);
});

it.each(['external','tracked'])('discards stale progress on %s changes and fails on the last package', async kind => {
  const {plan,state,commands,calls,taskState,run} = fixture();
  await expect(run(async () => { throw Error('pause'); })).rejects.toThrow('pause');
  if (kind === 'external') await writeFile(join(root,'package-lock.json'),'changed');
  else taskState.recordCommandWorkspaceMutation(['a.ts']);
  calls.length = 0;
  expect((await run(undefined,state,18)).status).toBe('failed');
  expect(calls).toEqual(commands);
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(false);
});

it('invalidates a full pass if files drift outside the executor while running', async () => {
  const {plan,state,run} = fixture();
  const result = await run(async n => { await writeFile(join(root,'index.ts'),String(n)); });
  expect(result).toMatchObject({status:'unavailable', reason:'workspace_mutated'});
  expect(state.commandProgress).toHaveLength(0);
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(false);
});

it('rejects changed evidence even when the receipt count and task inputs still match', async () => {
  const {state,commands,calls,run} = fixture();
  await expect(run(async () => { throw Error('pause'); })).rejects.toThrow('pause');
  state.commandProgress[2].evidenceRef = 'different-execution';
  calls.length = 0;
  expect((await run()).status).toBe('passed');
  expect(calls).toEqual(commands);
});

it.each(['foreground','background_completed'] as const)('rejects conflicting %s success and exit code', async kind=>{
  const {plan,state,taskState} = fixture();
  const result = await executeStopVerificationPlan({plan,taskState,verificationState:state,
    async executeToolCall(tc) {
      const command = String(tc.arguments.command);
      return {classification:{kind,command,foregroundSuccess:true,exitCode:7},output:'ok',evidenceRef:tc.id};
    }});
  expect(result).toMatchObject({status:'failed',exitCode:7});
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(false);
});

it('reruns incomplete batches and does not reuse a completed run', async () => {
  const {state,commands,calls,run} = fixture();
  await expect(run(async () => { throw Error('pause'); })).rejects.toThrow('pause');
  state.commandProgress.splice(3,1);
  calls.length = 0;
  expect((await run()).status).toBe('passed');
  expect(state.batchInputDigest).toBeUndefined();
  expect((await run()).status).toBe('passed');
  expect(calls).toEqual([...commands,...commands]);
});

it('does not certify a plan if stopped as the final tool returns',async () => {
  const {plan,state,taskState,commands} = fixture();
  const controller = new AbortController();
  const outcome = await executeStopVerificationPlan({plan,taskState,verificationState:state,
    abortSignal:controller.signal, async executeToolCall(tc) {
      const command = String(tc.arguments.command);
      if(command === commands.at(-1)) controller.abort();
      return {classification:{kind:'foreground',command,foregroundSuccess:true},output:'ok',evidenceRef:tc.id};
    }});
  expect(outcome.status).toBe('aborted');
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(false);
});

it.each(['user','runtime_default'] as const)('checks input drift during a short %s plan',async source=>{
  const plan = buildVerificationPlan({source,workspaceRoot:root,commands:['npm test']})!;
  const state = createVerificationRuntimeState();
  await writeFile(join(root,'input.ts'),'one');
  const result = await executeStopVerificationPlan({plan,taskState:new TaskState('verify'),verificationState:state,
    checkpointPath:join(root,'test.checkpoint.json'),async executeToolCall(tc) {
      await writeFile(join(root,'input.ts'),'two');
      return {classification:{kind:'foreground',command:'npm test',foregroundSuccess:true},output:'ok',evidenceRef:tc.id};
    }});
  expect(result).toMatchObject({status:'unavailable',reason:'workspace_mutated'});
  expect(isVerificationFresh(state,plan.fingerprint)).toBe(false);
});

it('persists slow automatic prefixes even in small projects, never for explicit commands',async()=>{
  for (const source of ['runtime_default','user'] as const) {
    const plan = buildVerificationPlan({source,workspaceRoot:root,commands:['npm run build','npm test']})!;
    const state = createVerificationRuntimeState();
    let calls = 0, now = 0;
    const run = (pause:boolean) => executeStopVerificationPlan({plan,taskState:new TaskState('verify'),verificationState:state,
      checkpointPath:join(root,'test.checkpoint.json'),now:()=>now,onBatchComplete:async()=>{if(pause) throw Error('interrupt');},
      async executeToolCall(tc) {
        now += 31000;
        calls++;
        return {classification:{kind:'foreground',command:String(tc.arguments.command),foregroundSuccess:true},output:'ok',evidenceRef:tc.id};
      }});
    if (source === 'runtime_default') await expect(run(true)).rejects.toThrow('interrupt');
    else expect((await run(true)).status).toBe('passed');
    expect((await run(false)).status).toBe('passed');
    expect(calls).toBe(source === 'runtime_default'?2:4);
  }
});

it('never skips explicit commands even when a previously identical plan passed', async () => {
  const {calls,commands,run} = fixture('user');
  const unexpectedBatch = async () => { throw Error('should not checkpoint an explicit sequence'); };
  expect((await run(unexpectedBatch)).status).toBe('passed');
  expect((await run(unexpectedBatch)).status).toBe('passed');
  expect(calls).toEqual([...commands,...commands]);
});
