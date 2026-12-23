import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Harness } from '../../src/harness/harness.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ProjectCheckpointStore } from '../../src/harness/project-checkpoint-store.js';
import { inspectContinuity } from '../../src/harness/checkpoint-continuity.js';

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
