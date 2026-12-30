import { describe, expect, it, vi } from 'vitest';
import { Harness } from '../../src/harness/harness.js';
import { AgentSpawner } from '../../src/harness/agents/agent-spawner.js';
import { AgentBackgroundHub } from '../../src/harness/agents/agent-background-hub.js';
import type { HarnessConfig } from '../../src/harness/types.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ContextCompactor } from '../../src/harness/context-compactor.js';
import { fitRequestWindow } from '../../src/harness/request-window.js';
import { estimateMessagesTokens, estimateStringTokens } from '../../src/llm/token-estimator.js';
import { runWithContextWindow } from '../../src/harness/context-window-tier.js';
import { prepareRuntimeContextEphemeral } from '../../src/harness/harness-runtime-inject.js';
import { TaskState } from '../../src/harness/task-state.js';
import { RepoContext } from '../../src/harness/repo-context.js';
import { queueAlsoNote, clearPendingNotesForSession } from '../../src/session/pending-note.js';
import type { LLMResponse, UnifiedMessage } from '../../src/llm/types.js';

const done: LLMResponse = {
  content: 'ok', finishReason: 'stop',
  usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11, provider: 'test' },
};
function harness(config: Partial<HarnessConfig> = {}) {
  return new Harness({
    context: { systemPrompt: 'system', tools: [] },
    loop: { maxRounds: 5 }, memoryDisabled: true, ...config,
  }, new ToolExecutor(new ToolRegistry()));
}
function background() {
  const hub = new AgentBackgroundHub();
  const spawner = new AgentSpawner({
    parentSessionId: 'parent', sessionsDir: '.', messageId: 'm', backgroundHub: hub,
    createLlm: () => { throw new Error('unexpected child'); },
    harnessFactory: () => { throw new Error('unexpected child'); }, persist: false,
  });
  const report = (id: string) => {
    hub.register({sessionId: 'parent', agentId: id, toolCallId: id, type: 'review', description: id, startedAt: 1});
    hub.finish(id, 'completed', 'unique-report-' + id);
  };
  report('first');
  return { report, spawner, agent: harness({ agentSpawner: spawner }) };
}

describe('run reliability', () => {
  it('cancels a pending confirmation on deadline and ignores late approval', async () => {
    const registry = new ToolRegistry();
    const definition = {name:'read_file', description:'read', parameters:{type:'object' as const, properties:{}}};
    const handler = vi.fn(async () => ({success:true, output:'never reached'}));
    registry.register({definition, handler});
    let approve!: (yes: boolean) => void;
    let signal: AbortSignal | undefined;
    const agent = new Harness({
      context: {systemPrompt:'test', tools:[definition]}, loop:{maxRounds:4, timeout:200},
      memoryDisabled:true, permissions:[{pattern:'read_*', permission:'confirm', reason:'confirm'}],
      onConfirm: (_, __, runSignal) => {
        signal = runSignal;
        return new Promise(resolve => { approve = resolve; });
      },
    }, new ToolExecutor(registry));
    const result = await agent.run('read file', async () => ({
      ...done, content:'', finishReason:'tool_calls', toolCalls:[{id:'1', name:'read_file', arguments:{path:'a.ts'}}],
    }));
    expect(result.loopState.stopReason).toBe('timeout');
    expect(signal?.aborted).toBe(true);
    approve(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(handler).not.toHaveBeenCalled();
  });

  it('lets the user interrupt a stalled request before the deadline', async () => {
    const controller = new AbortController();
    const agent = harness({loop: {maxRounds: 4, timeout: 5000, signal: controller.signal}});
    const result = await agent.run('hello', async () => {
      queueMicrotask(() => controller.abort());
      return new Promise<LLMResponse>(() => {});
    });
    expect(result.loopState.stopReason).toBe('user_abort');
    expect(result.content).toBe('');
  });

  it('binds a queued explicit acceptance requirement before deciding to finish', async () => {
    const sessionId = 'also-plan-test';
    queueAlsoNote(sessionId, {text: '验收命令：`npm test\necho second line`', runId: 1, messageId: '1'});
    try {
      const result = await harness({sessionId}).run('修复测试', async () => done);
      expect(result.completionReason).toBe('verification_plan_invalid');
    } finally { clearPendingNotesForSession(sessionId); }
  });

  it('pauses before sending an irreducibly oversized request', async () => {
    const agent = harness({loop: {maxRounds: 4, maxContextTokens: 4096}, compactionEnableLLMSummary: false});
    const model = vi.fn(async () => done);
    const input = '过长的原始请求'.repeat(1100);
    const result = await agent.run(input, model);
    expect(model).not.toHaveBeenCalled();
    expect(result.completionStatus).toBe('paused');
    expect(result.content).toContain('上下文窗口');
    expect(JSON.stringify(result.messages)).toContain(input);
  });

  it('limits a huge runtime ledger without losing the most recent diagnostic and goal tail', () => {
    runWithContextWindow(8192, undefined, () => {
      const repoContext = new RepoContext();
      const taskState = new TaskState('refactor ' + '文'.repeat(10000) + 'KEEP-TAIL');
      for (let i = 0; i < 1500; i++) {
        repoContext.recordToolResult({id: String(i), name: 'write_file', arguments: {path: '目录'.repeat(100) + i + '.ts'}}, {success: true, output: 'ok'});
      }
      repoContext.recordToolResult({id: 'cmd', name: 'run_command', arguments: {command: 'npm test'}}, {success:false, output:'', error:'failure-123'});
      const context = prepareRuntimeContextEphemeral({repoContext, taskState} as never)!;
      expect(estimateStringTokens(context)).toBeLessThanOrEqual(820);
      for (const token of ['KEEP-TAIL', '1499.ts', 'failure-123', 'npm test']) expect(context).toContain(token);
      expect(repoContext.snapshot().filesChanged).toHaveLength(1500);
    });
  });

  it('retains pinned corrections, image-only requests and system instructions on emergency fork', () => {
    const pinned: UnifiedMessage = { role: 'user', content: 'only in test/', alsoNote: true, preserveOnCompaction: true };
    const image: UnifiedMessage = { role: 'user', content: [{type:'image', imageUrl:'data:image/png;base64,abc'}]};
    const system: UnifiedMessage = { role: 'system', content: 'secondary rules' };
    const result = new ContextCompactor().compactForCheckpointResume([
      {role: 'system', content:'primary rules'}, system, {role:'user',content:'Fix regression in test/a.ts'}, pinned, image,
      ...Array.from({length: 120}, () => ({ role:'assistant' as const, content: 'working' })),
    ], {role:'user',content:'resume'}, {aggressive:true});
    for (const msg of [system, pinned, image]) expect(result).toContainEqual(msg);
    expect(estimateMessagesTokens([image])).toBeGreaterThan(500);
  });

  it('drops only complete exchanges in the wire view and keeps canonical history unchanged', () => {
    const messages: UnifiedMessage[] = [{role:'system',content:'rules'}];
    for (let i = 0; i < 80; i++) {
      messages.push({role:'user', content: 'do ' + i});
      messages.push({role:'assistant',content:'',toolCalls:[{id:String(i),name:'read_file',arguments:{path:'a.ts'}}]});
      messages.push({role:'tool', toolCallId:String(i), content:'x'.repeat(400)});
    }
    messages.push({role:'user',content:'latest request'});
    const snapshot = structuredClone(messages);
    const result = fitRequestWindow({messages, blocks:['live task'], tools:[], window:4096, output:1024, calibration:1.2});
    expect(result.budget.totalTokens + result.maxTokens).toBeLessThanOrEqual(4096);
    expect(result.removed).toBeGreaterThan(0);
    expect(messages).toEqual(snapshot);
    const sent = JSON.stringify(result.normalized);
    for (const token of ['rules','latest request','live task']) expect(sent).toContain(token);
    expect(result.normalized.flatMap(m => m.toolCalls?.map(c => c.id) ?? []))
      .toEqual(result.normalized.filter(m => m.role==='tool').map(m => m.toolCallId));
  });

  it('keeps background reports through a provider rejection and only acknowledges delivered reports', async () => {
    const {agent, spawner, report} = background();
    const requests: string[] = [];
    await agent.run('hello', async messages => {
      requests.push(JSON.stringify(messages));
      if (requests.length === 1) throw new Error('context_length_exceeded');
      report('late');
      return done;
    });
    expect(requests).toHaveLength(2);
    for (const prompt of requests) expect(prompt.match(/unique-report-first/g)).toHaveLength(1);
    expect(spawner.drainBackgroundResults().map(r => r.agentId)).toEqual(['late']);
  });

  it('does not consume a report if the entire request fails', async () => {
    const {agent, spawner} = background();
    const result = await agent.run('hello', async () => { throw new Error('invalid API key'); });
    expect(result.loopState.stopReason).toBe('error');
    expect(spawner.hasPendingBackgroundResults()).toBe(true);
  });

  it.each(['chat', 'stream'])('interrupts uncooperative %s, skips a second summary and releases run state', async mode => {
    // Keep the real deadline code, but do not charge fixture IO or host load against 160ms.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const agent = harness({loop: {maxRounds: 4, timeout: 160}});
      const events: string[] = [];
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      let signal: AbortSignal | undefined;
      const late = vi.fn(async (s?: AbortSignal) => {
        signal = s;
        entered();
        await new Promise(resolve => setTimeout(resolve, 450));
        return done;
      });
      const running = agent.run('hello', (_, opts) => late(opts.signal),
        event => events.push(event.type), undefined, mode === 'chat' ? undefined :
          (_, callback, opts) => { setTimeout(() => callback('late delta', false), 320); return late(opts.signal); });
      await started;
      await vi.advanceTimersByTimeAsync(160);
      const result = await running;
      expect(result.loopState.stopReason).toBe('timeout');
      expect(result.completionStatus).toBe('interrupted');
      expect(late).toHaveBeenCalledTimes(1);
      expect(signal?.aborted).toBe(true);
      const next = await agent.run('hello again', async () => done);
      expect(next.loopState.stopReason).toBe('model_done');
      await vi.advanceTimersByTimeAsync(300);
      expect(events).not.toContain('stream_delta');
    } finally { vi.useRealTimers(); }
  });

  it('respects larger explicit model limits and bills final summaries without persisting summary instructions', async () => {
    const agent = harness({loop: {maxRounds: 2, maxContextTokens:100000, maxOutputTokens:40000},
      context:{systemPrompt:'test', tools:[{name:'read_file',description:'read',parameters:{type:'object',properties:{}}}]}});
    const caps: (number | undefined)[] = [];
    const result = await agent.run('hello', async (_, opts) => {
      caps.push(opts.maxTokens);
      if (caps.length === 1) return {...done, finishReason:'tool_calls', content:'',
        toolCalls:[{id:'r', name:'read_file', arguments:{path:'a.txt'}}]};
      return done;
    });
    expect(caps).toEqual([40000,2048]);
    expect(result.loopState.totalInputTokens).toBe(20);
    expect(result.loopState.totalOutputTokens).toBe(2);
    expect(JSON.stringify(result.messages)).not.toContain('Please provide a final summary');
  });

  it('caps the actual request output in a small context window', async () => {
    const agent = harness({ loop: { maxRounds: 5, maxContextTokens: 8192 } });
    let output: number | undefined;
    const events: string[] = [];
    await agent.run('hello', async (_, opts) => { output = opts.maxTokens; return done; }, e => events.push(e.type));
    expect(events).not.toContain('compaction');
    expect(output).toBeGreaterThan(0);
    expect(output).toBeLessThanOrEqual(4096);
  });
});
