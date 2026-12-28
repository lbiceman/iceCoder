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

  async function resume(workspace = root) {
    let prompt = '';
    const harness = new Harness({
      context: { systemPrompt: 'test', tools: [] }, memoryDisabled: true, skipCompletionGate: true,
      loop: { maxRounds: 2 }, sessionId: 'restart', sessionDir: dir, workspaceRoot: workspace,
      workspaceLock: { lockedRoot: workspace, referenceReads: [] },
    }, new ToolExecutor(new ToolRegistry()));
    await harness.run('继续', async messages => {
      prompt ||= JSON.stringify(messages);
      return { content: 'ok', finishReason: 'stop',
        usage: { inputTokens: 16, outputTokens: 10, totalTokens: 26, provider: 'local' } };
    });
    return prompt;
  }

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
    const prompt = await resume();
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
