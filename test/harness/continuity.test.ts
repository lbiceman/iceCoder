import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Harness } from '../../src/harness/harness.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ProjectCheckpointStore } from '../../src/harness/project-checkpoint-store.js';
import { inspectContinuity } from '../../src/harness/checkpoint-continuity.js';
import { TaskCheckpointManager } from '../../src/harness/checkpoint.js';

describe('process restart continuity', () => {
  let dir: string;
  let root: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-restart-'));
    root = path.join(dir, 'workspace');
    await fs.mkdir(root);
    await fs.writeFile(path.join(dir, 'fixture.flag'), 'fixture');
  });
  afterEach(async () => fs.rm(dir, { recursive: true, force: true }));

  it.each(['append_file','external_update'] as const)('does not replay a lost %s receipt across retries and restart',async name=>{
    const registry = new ToolRegistry();
    const file = path.join(root,'log.txt');
    await fs.writeFile(file,'original\n');
    const definition = (name:string)=>({name,description:'fixture',parameters:{type:'object' as const,properties:{}}});
    const effect = vi.fn(async () => {
      await fs.appendFile(file,'one\n');
      throw Object.assign(new Error('reply lost'), {code:'ECONNRESET'});
    });
    const unrelated = vi.fn(async () => ({success:true,output:'other output'}));
    registry.register({definition:definition(name),handler:effect});
    registry.register({definition:definition('read_file'),handler:unrelated});
    const store=new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'});
    for (const goal of ['Record this once', '继续']) {
      const harness=new Harness({
        context:{systemPrompt:'test',tools:registry.getDefinitions()},sessionDir:dir,sessionId:'restart',
        workspaceRoot:root,workspaceLock:{lockedRoot:root,referenceReads:[]},memoryDisabled:true,
        skipPermissionChecks:true,skipCompletionGate:true,loop:{maxRounds:7},
      }, new ToolExecutor(registry,{maxRetries:3,retryBaseDelay:0}));
      let n=0;
      const result=await harness.run(goal,async()=>{
        const usage={inputTokens:8,outputTokens:4,totalTokens:12,provider:'local'};
        const attempt={id:'retry-'+n,name,arguments:{path:'log.txt',content:'one\n'}};
        const toolCalls=[[attempt],[{id:'read',name:'read_file',arguments:{path:'other.txt'}}],[attempt]][n++];
        return toolCalls ? {usage,content:'',finishReason:'tool_calls',toolCalls}
          : {usage,content:'Finished.',finishReason:'stop'};
      });
      expect(effect).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(file,'utf8')).toBe('original\none\n');
      expect(result.completionStatus).toBe('paused');
      expect(result.completionReason).toBe('operation_pending');
      expect((await inspectContinuity((await store.load())!,[])).interrupted).toContain(name);
    }
    expect(unrelated).toHaveBeenCalledTimes(2);
  });

  async function resume(workspace = root, skipCompletionGate = true, request = '继续') {
    let prompt = '';
    const harness = new Harness({
      context: { systemPrompt: 'test', tools: [] }, memoryDisabled: true, skipCompletionGate,
      loop: { maxRounds: 2 }, sessionId: 'restart', sessionDir: dir, workspaceRoot: workspace,
      workspaceLock: { lockedRoot: workspace, referenceReads: [] },
    }, new ToolExecutor(new ToolRegistry()));
    await harness.run(request, async messages => {
      prompt ||= JSON.stringify(messages);
      return { content: 'ok', finishReason: 'stop',
        usage: { inputTokens: 16, outputTokens: 10, totalTokens: 26, provider: 'local' } };
    });
    return prompt;
  }

  it.each([false,true])('requires human acknowledgement when a receipt is unavailable (%s)', async approved=>{
    await resume(root,true,'start');
    const store=new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'});
    const project=(await store.load())!;
    const pending=['mcp:one:write','task:missing'];
    project.extensions.continuity={root,pending};
    await store.save(project);
    const confirm=vi.fn(async()=>approved);
    const harness=new Harness({context:{systemPrompt:'test',tools:[]}, memoryDisabled:true,
      onConfirm:confirm,loop:{maxRounds:4,signal:new AbortController().signal},sessionId:'restart',sessionDir:dir,workspaceRoot:root,
      workspaceLock:{lockedRoot:root,referenceReads:[]}},new ToolExecutor(new ToolRegistry()));
    const result=await harness.run('继续',async()=>({content:'done',finishReason:'stop',
      usage:{inputTokens:16,outputTokens:10,totalTokens:26,provider:'local'}}));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith('recovery_receipt',{operations:pending},expect.anything());
    expect(result.completionStatus).toBe(approved?'completed':'paused');
    expect((await inspectContinuity((await store.load())!,[])).interrupted).toEqual(approved?[]:pending);
  });

  it('does not repeat an interrupted command when the next process observes an unrelated job', async () => {
    const child = spawnSync(process.execPath,['--import','tsx','test/harness/continuity-worker.ts',dir,'command'],
      {encoding:'utf8',timeout:30000,windowsHide:true});
    expect(child.status).toBe(71);
    const store = new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'});
    const before = (await inspectContinuity((await store.load())!,[])).interrupted;
    expect(before).toEqual([expect.stringMatching(/^run_command:[0-9a-f]{16}$/)]);
    const registry = new ToolRegistry();
    const executed: unknown[] = [];
    registry.register({definition:{name:'run_command',description:'Check',parameters:{type:'object',properties:{}}},
      handler: async args => {
        executed.push(args);
        return {success:true,output:'{"status":"completed","exitCode":0}'};
      }});
    const harness = new Harness({sessionDir:dir,sessionId:'restart',workspaceRoot:root,
      context:{systemPrompt:'test',tools:registry.getDefinitions()},memoryDisabled:true,skipPermissionChecks:true,
      skipCompletionGate:true,loop:{maxRounds:5},workspaceLock:{lockedRoot:root,referenceReads:[]}},
      new ToolExecutor(registry));
    let n = 0;
    const result = await harness.run('继续', async () => {
      const usage = {inputTokens:10,outputTokens:5,totalTokens:15,provider:'local'};
      return n++ ? {content:'Done',finishReason:'stop',usage} : {content:'',finishReason:'tool_calls',usage,
        toolCalls:[{id:'poll',name:'run_command',arguments:{action:'check',task_id:'elsewhere'}},
          {id:'repeat',name:'run_command',arguments:{cmd:'queue private-job-tag'}}]};
    });
    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({action:'check'});
    expect(result.completionStatus).toBe('paused');
    expect((await inspectContinuity((await store.load())!,[])).interrupted).toEqual(before);
  },30000);

  it('preserves the answer but cannot signal success when the final checkpoint fails', async () => {
    const harness = new Harness({
      context:{systemPrompt:'test',tools:[]},loop:{maxRounds:2},
      memoryDisabled:true,skipCompletionGate:true,sessionId:'restart',sessionDir:dir,workspaceRoot:root,
      workspaceLock:{lockedRoot:root,referenceReads:[]},
    },new ToolExecutor(new ToolRegistry()));
    const save = TaskCheckpointManager.prototype.save;
    const spy = vi.spyOn(TaskCheckpointManager.prototype,'save').mockImplementation(async function(this: TaskCheckpointManager, update, decorate) {
      if (update.status === 'completed') throw Error('disk full');
      return save.call(this, update, decorate);
    });
    try {
      const result = await harness.run('回答问题', async () => ({
        content:'保留回答',finishReason:'stop',usage:{inputTokens:8,outputTokens:4,totalTokens:12,provider:'local'},
      }));
      expect(result.completionStatus).toBe('paused');
      expect(result.content).toContain('保留回答');
      expect(result.content).toContain('检查点未保存');
      expect(result.messages.filter(m=>m.role==='assistant')).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });

  it('retains the full set of uncertain actions across restarts while paging the prompt',async()=>{
    await resume(root,true,'start');
    const store = new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'});
    const project = (await store.load())!;
    const pending = Array.from({length:35},(_,i)=>'mcp:one:send_'+i);
    project.extensions.continuity = {root,pending};
    await store.save(project);
    const prompt = await resume(root,false);
    expect(prompt).toContain('send_19');
    expect(prompt).not.toContain('send_20');
    const saved = (await store.load())!;
    expect((await inspectContinuity(saved,[])).interrupted).toEqual(pending);
  });

  it.each(['before', 'after'])('pauses without replay on checkpoint I/O failure (%s)', async phase => {
    const registry = new ToolRegistry();
    const file = path.join(root,'result.txt');
    let writes = 0;
    registry.register({
      definition:{name:'write_file',description:'Write a receipt',parameters:{type:'object',properties:{}}},
      handler: async () => {
        writes++;
        await fs.appendFile(file,'effect\n');
        return {success:true,output:'receipt'};
      },
    });
    const harness = new Harness({
      context:{systemPrompt:'test',tools:registry.getDefinitions()},loop:{maxRounds:4},
      memoryDisabled:true,skipPermissionChecks:true,skipCompletionGate:true,
      sessionId:'restart',sessionDir:dir,workspaceRoot:root,workspaceLock:{lockedRoot:root,referenceReads:[]},
    },new ToolExecutor(registry));
    const save = TaskCheckpointManager.prototype.save;
    const spy = vi.spyOn(TaskCheckpointManager.prototype,'save').mockImplementation(async function(this: TaskCheckpointManager, update, decorate) {
      if (phase === 'before' ? update.pendingEffects?.length : writes > 0) throw Error('simulated storage failure');
      return save.call(this,update,decorate);
    });
    let requests = 0;
    try {
      const result = await harness.run('Create result.txt',async () => {
        requests++;
        return {content:'',finishReason:'tool_calls',usage:{inputTokens:10,outputTokens:10,totalTokens:20,provider:'local'},
          toolCalls:[{id:'once',name:'write_file',arguments:{path:'result.txt',content:'effect'}}]};
      });
      expect(result.completionStatus).toBe('paused');
      expect(requests).toBe(1);
      expect(writes).toBe(phase === 'before' ? 0 : 1);
      if (phase === 'before') {
        expect(result.messages.some(m=>m.toolCalls?.length)).toBe(false);
        expect(result.content).toContain('尚未执行');
      }
    } finally {
      spy.mockRestore();
    }
    if (phase === 'after') {
      expect(await resume()).toContain('Effects unknown');
      expect(await fs.readFile(file,'utf8')).toBe('effect\n');
    }
  });

  it('blocks unrelated observations of a missing output and accepts a verified repair after another restart',async()=>{
    const child = spawnSync(process.execPath, ['--import','tsx','test/harness/continuity-worker.ts',dir,'before'],
      {encoding:'utf8',timeout:30000,windowsHide:true});
    expect(child.status).toBe(70);
    await fs.writeFile(path.join(root,'notes.txt'),'unrelated');
    async function restore(target: string) {
      const registry = new ToolRegistry();
      registry.register({
        definition:{name:'read_file',description:'Read a file',parameters:{type:'object',properties:{}}},
        handler: async () => ({success:true,output:await fs.readFile(path.join(root,target),'utf8')}),
      });
      const harness = new Harness({
        context:{systemPrompt:'test',tools:registry.getDefinitions()},memoryDisabled:true,skipPermissionChecks:true,
        sessionId:'restart',sessionDir:dir,workspaceRoot:root,loop:{maxRounds:5},
        workspaceLock:{lockedRoot:root,referenceReads:[]},
      },new ToolExecutor(registry));
      let sent = false;
      return harness.run('继续',async () => {
        const usage = {inputTokens:16,outputTokens:10,totalTokens:26,provider:'local'};
        if (sent) return {content:'完成',finishReason:'stop',usage};
        sent = true;
        return {content:'',finishReason:'tool_calls',usage,
          toolCalls:[{name:'read_file',id:'read',arguments:{path:target}}]};
      });
    }
    const early = await restore('notes.txt');
    expect(early.completionStatus).toBe('paused');
    expect(early.content).toContain('result.txt');
    await fs.writeFile(path.join(root,'result.txt'),'repaired');
    const repaired = await restore('result.txt');
    expect(repaired.completionStatus).toBe('completed');
    expect(repaired.loopState.currentRound).toBe(2);
    const saved = await new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'}).load();
    expect((await inspectContinuity(saved!,[])).interrupted).toEqual([]);
  },30000);

  it('verifies a recovered engineering target even when the crash preceded mutation bookkeeping',async()=>{
    await fs.writeFile(path.join(root,'package.json'),JSON.stringify({scripts:{test:'vitest run'}}));
    const child = spawnSync(process.execPath, ['--import','tsx','test/harness/continuity-worker.ts',dir,'source'],
      {encoding:'utf8',timeout:30000,windowsHide:true});
    expect(child.status).toBe(71);
    const registry = new ToolRegistry();
    const checks:string[]=[];
    for (const name of ['read_file','run_command']) registry.register({
      definition:{name,description:name,parameters:{type:'object',properties:{}}},
      handler:async args=>{
        if (name==='read_file') return {success:true,output:await fs.readFile(path.join(root,'module.ts'),'utf8')};
        checks.push(String(args.command));
        return {success:true,output:'passed'};
      },
    });
    const harness = new Harness({
      context:{systemPrompt:'test',tools:registry.getDefinitions()},memoryDisabled:true,skipPermissionChecks:true,
      sessionId:'restart',sessionDir:dir,workspaceRoot:root,loop:{maxRounds:5},
      workspaceLock:{lockedRoot:root,referenceReads:[]},
    },new ToolExecutor(registry));
    let calls=0;
    const result = await harness.run('继续',async ()=>{
      const usage={inputTokens:16,outputTokens:10,totalTokens:26,provider:'local'};
      if (calls++) return {content:'完成',finishReason:'stop',usage};
      return {content:'',finishReason:'tool_calls',usage,
        toolCalls:[{name:'read_file',id:'read',arguments:{path:'module.ts'}}]};
    });
    expect(result.completionStatus).toBe('completed');
    expect(checks).toEqual(['npm test']);
    const saved = await new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'}).load();
    expect(saved!.execution.taskState.filesChanged).toEqual([]);
    expect(saved!.completion.verificationState.lastResult?.status).toBe('passed');
  },30000);

  it('does not forget a deleted output after the write receipt was made durable', async () => {
    const child = spawnSync(process.execPath, ['--import','tsx','test/harness/continuity-worker.ts',dir,'durable'],
      {encoding:'utf8',timeout:30000,windowsHide:true});
    expect(child.status).toBe(72);
    const store = new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'});
    const file = path.join(root,'result.txt');
    await fs.unlink(file);
    const saved = (await store.load())!;
    expect((await inspectContinuity(saved,[])).missing).toEqual(['result.txt']);
    expect(await resume(root,false)).toContain('Missing at resume');
    expect((await inspectContinuity((await store.load())!,[])).missing).toEqual(['result.txt']);
    await expect(fs.stat(file)).rejects.toMatchObject({code:'ENOENT'});
    await fs.writeFile(file,'user restored');
    expect((await inspectContinuity((await store.load())!,[])).unchecked).toEqual(['result.txt']);
  },30000);

  it('requires inspection if an absent target appears between two resumptions',async()=>{
    const child = spawnSync(process.execPath, ['--import','tsx','test/harness/continuity-worker.ts',dir,'before'],
      {encoding:'utf8',timeout:30000,windowsHide:true});
    expect(child.status).toBe(70);
    expect(await resume(root,false)).toContain('Missing at resume');
    const file=path.join(root,'result.txt');
    await fs.writeFile(file,'external edit');
    const next=await resume(root,false);
    expect(next).toContain('Inspect these workspace paths');
    expect(next).toContain('result.txt');
    expect(await fs.readFile(file,'utf8')).toBe('external edit');
  },45000);

  it.each(['before', 'after', 'durable', 'changed', 'other'])('resumes after an abrupt exit (%s)', async phase => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'test/harness/continuity-worker.ts', dir, phase], {
      encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    expect(result.status, result.stderr + result.stdout).toBe(phase === 'before' ? 70 : phase === 'after' ? 71 : 72);
    const store = new ProjectCheckpointStore({ sessionDir: dir, sessionId: 'restart' });
    const saved = (await store.load())!;
    expect(saved.workspace.root).toBe(root);
    const filename = path.join(root, 'result.txt');
    if (phase === 'changed') {
      await fs.writeFile(filename, 'user edit');
      expect((await inspectContinuity(saved, [])).invalidate).toBe(true);
    }
    if (phase === 'other') {
      const other = path.join(dir, 'other');
      await fs.mkdir(other);
      const prompt = await resume(other);
      expect(prompt).not.toContain('unique-receipt-751');
      expect(prompt).not.toContain('Create result.txt');
      return;
    }
    const prompt = await resume(root,true,phase === 'after' ? '接着之前的工作，完成后简短回复。' : '继续');
    if (phase === 'after') expect(prompt).toContain('完成后简短回复');
    if (phase === 'before' || phase === 'after') {
      expect(prompt).toContain('Effects unknown');
      expect(prompt).toContain('write_file');
      expect(prompt).toContain(phase === 'before' ? 'Missing at resume' : 'Inspect these workspace paths');
      expect(saved.extensions.continuity).toMatchObject({targets:['result.txt']});
      expect(saved.conversation.messages.some(m => m.toolCalls?.length)).toBe(false);
    } else {
      expect(prompt).toContain('unique-receipt-751');
      expect(prompt).not.toContain('Effects unknown');
      if (phase === 'changed') expect(prompt).toContain('Changed or unverifiable');
    }
    const content = await fs.readFile(filename, 'utf8').catch(() => null);
    expect(content).toBe(phase === 'before' ? null : phase === 'changed' ? 'user edit' : 'effect\n');
  }, 45000);
});
