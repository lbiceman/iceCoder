import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createAgentWorktree, mergeAgentWorktree, removeAgentWorktree } from '../../../src/harness/agents/agent-worktree.js';
import path from 'node:path';

import { Harness } from '../../../src/harness/harness.js';
import { StopHookManager } from '../../../src/harness/stop-hooks.js';
import type {
  ChatFunction,
  HarnessConfig,
  HarnessResult,
  HarnessStepEvent,
} from '../../../src/harness/types.js';
import type { LLMResponse, ToolDefinition, UnifiedMessage } from '../../../src/llm/types.js';
import { ToolExecutor } from '../../../src/tools/tool-executor.js';
import { ToolRegistry } from '../../../src/tools/tool-registry.js';
import type { ToolResult } from '../../../src/tools/types.js';
import {
  AgentSpawner,
  type AgentHarnessFactory,
  type HarnessLike,
} from '../../../src/harness/agents/agent-spawner.js';
import { WriteLeaseRegistry } from '../../../src/harness/agents/write-lease.js';
import { AgentBackgroundHub } from '../../../src/harness/agents/agent-background-hub.js';
import { deleteAgentRecordsForMessages, loadAgentMeta, loadAgentMessages, saveAgentMeta } from '../../../src/harness/agents/agent-store.js';
import { hasFileBeenRead, markFileRead } from '../../../src/tools/read-before-edit.js';

// ─── helpers ───

function tool(name: string): ToolDefinition {
  return { name, description: name, parameters: { type: 'object', properties: {} } };
}

function usage(input = 100, output = 50) {
  return { inputTokens: input, outputTokens: output, totalTokens: input + output, provider: 'test' };
}

function final(content: string): LLMResponse {
  return { content, usage: usage(), finishReason: 'stop' };
}

function calls(list: Array<{ id: string; name: string; args?: Record<string, unknown> }>): LLMResponse {
  return {
    content: '',
    toolCalls: list.map(c => ({ id: c.id, name: c.name, arguments: c.args ?? {} })),
    usage: usage(),
    finishReason: 'tool_calls',
  };
}

const REPORT = '1. **Conclusion** — done.\n2. **Changes** — none.\n3. **Verification** — none.\n4. **Open issues / risks** — none.';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeWorkspaceExecutor(root: string, commandOutput?: (args: Record<string, any>) => ToolResult): ToolExecutor {
  const registry = new ToolRegistry();
  registry.register({
    definition: tool('read_file'),
    handler: async (args) => {
      try {
        return { success: true, output: await fs.readFile(path.resolve(root, String(args.path)), 'utf-8') };
      } catch (err) {
        return { success: false, output: '', error: String(err) };
      }
    },
  });
  registry.register({
    definition: tool('write_file'),
    handler: async (args) => {
      const abs = path.resolve(root, String(args.path));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, String(args.content ?? ''), 'utf-8');
      return { success: true, output: `wrote ${args.path}` };
    },
  });
  registry.register({
    definition: tool('run_command'),
    handler: async (args) => commandOutput?.(args)
      ?? { success: true, output: JSON.stringify({ exitCode: 0, stdout: 'ok' }) },
  });
  registry.register({ definition: tool('git'), handler: async () => ({ success: true, output: 'clean' }) });
  return new ToolExecutor(registry, { maxRetries: 0, retryBaseDelay: 0, retryMaxDelay: 0, toolTimeout: 5000 });
}

function parentConfig(root: string, sessionsDir: string, overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return {
    context: {
      systemPrompt: 'parent',
      tools: [tool('read_file'), tool('write_file'), tool('run_command'), tool('git'), tool('memory_write'), tool('request_analysis')],
    },
    loop: { maxRounds: 50, timeout: 10 * 60 * 1000 },
    compactionThreshold: 9999,
    compactionTokenThreshold: 999_999,
    memoryDir: '__test_nonexistent_memory_dir__',
    sessionDir: sessionsDir,
    sessionId: 'parent-session',
    workspaceRoot: root,
    workspaceLock: { lockedRoot: root, referenceReads: [] },
    ...overrides,
  };
}

/** 子 Agent 的脚本按 prompt 分派；每个子 Agent 各自的响应队列。 */
function scriptedChildLlm(scripts: Record<string, Array<LLMResponse | (() => Promise<LLMResponse>)>>) {
  const seenTools: Record<string, string[]> = {};
  const queues = new Map<string, Array<LLMResponse | (() => Promise<LLMResponse>)>>();
  const createLlm = () => {
    let key: string | undefined;
    const chat: ChatFunction = async (msgs, opts) => {
      if (!key) {
        const firstUser = msgs.find(m => m.role === 'user');
        const text = typeof firstUser?.content === 'string' ? firstUser.content : '';
        key = Object.keys(scripts).find(k => text.includes(k)) ?? '__none__';
        queues.set(key, [...(scripts[key] ?? [])]);
        seenTools[key] = opts.tools.map(t => t.name);
      }
      const next = queues.get(key)!.shift();
      if (!next) return final(REPORT);
      return typeof next === 'function' ? next() : next;
    };
    return { chat };
  };
  return { createLlm, seenTools };
}

function realHarnessFactory(): AgentHarnessFactory {
  return (config, executor) => new Harness(config, executor);
}

function taskCall(id: string, prompt: string, extra: Record<string, unknown> = {}) {
  return { id, name: 'task', args: { description: prompt.slice(0, 20), prompt, ...extra } };
}

function toolMessage(messages: UnifiedMessage[], toolCallId: string): string {
  const msg = messages.find(m => m.role === 'tool' && m.toolCallId === toolCallId);
  return typeof msg?.content === 'string' ? msg.content : '';
}

let tmp: string;
let root: string;
let sessionsDir: string;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-agents-'));
  root = path.join(tmp, 'ws');
  sessionsDir = path.join(tmp, 'sessions');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(sessionsDir, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
});

// ─── 启用范围 ───

describe('task 工具暴露', () => {
  it('reviews every completed batch and late background result before accepting the final reply',async()=>{
    const hub=new AgentBackgroundHub();
    const spawner=new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m',
      persist:false,backgroundHub:hub,harnessFactory:realHarnessFactory(),createLlm:()=>({chat:async()=>final('unused')})});
    for(let i=0;i<7;i++) {
      hub.register({sessionId:'parent-session',agentId:String(i),toolCallId:'task-'+i,startedAt:1,type:'explore',description:'query'});
    }
    const harness=new Harness(parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true}),makeWorkspaceExecutor(root));
    const sent:string[]=[];
    const result=await harness.run('Review the results',async msgs=>{
      sent.push(JSON.stringify(msgs));
      if (sent.length===1) for(let i=0;i<7;i++) hub.finish(String(i),'completed','result-'+i);
      return final(sent.length<3?'premature':'reviewed');
    });
    expect(sent).toHaveLength(3);
    expect(sent[1]).toContain('result-0');
    expect(sent[1]).not.toContain('result-6');
    for(let i=0;i<7;i++) expect(sent[2]).toContain('result-'+i);
    expect(result.content).toBe('reviewed');
    expect(spawner.pendingBackgroundResults()).toEqual([]);
  });

  it('runs only complete siblings and omits a truncated argument prefix from subsequent requests',async()=>{
    const spawner=new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m',
      persist:false,backgroundHub:new AgentBackgroundHub(),harnessFactory:realHarnessFactory(),createLlm:()=>({chat:async()=>final('valid report')})});
    const harness=new Harness(parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true,
      loop:{maxRounds:4,maxOutputTokens:480}}),makeWorkspaceExecutor(root));
    const sent:string[]=[];
    await harness.run('Inspect independently',async messages=>{
      sent.push(JSON.stringify(messages));
      return sent.length===1 ? calls([taskCall('first','Check',{subagent_type:'explore'}),
        {id:'partial',name:'task',args:{raw:'{"prompt":"incomplete-fragment'}}]) : final('reviewed');
    });
    expect(spawner.listViews()).toHaveLength(1);
    expect(sent[0]).toContain('Output cap for the whole batch: 480 tokens');
    expect(sent[1]).not.toContain('Output cap for the whole batch');
    expect(sent[1]).toContain('valid report');
    expect(sent[1]).toContain('Incomplete JSON');
    expect(sent[1]).not.toContain('incomplete-fragment');
  });

  it('coalesces retransmissions and isolates conflicting worker ids before dispatch', async () => {
    const spawner = new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'turn',
      persist:false,maxPerRun:4,harnessFactory:realHarnessFactory(),createLlm:()=>({chat:async()=>final(REPORT)})});
    const harness = new Harness(parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true}),
      makeWorkspaceExecutor(root));
    let turn = 0;
    const result = await harness.run('Review independent areas', async () => ++turn === 1
      ? calls([taskCall('same','first'),taskCall('same','first'),taskCall('bad','different'),
        taskCall('bad','conflict'),taskCall('other','second')]) : final('Checked'));
    expect(spawner.listViews()).toHaveLength(2);
    expect(spawner.remainingDelegations).toBe(2);
    expect(toolMessage(result.messages,'bad')).toContain('Conflicting calls');
    expect(result.messages.filter(m=>m.role === 'tool' && m.toolCallId === 'same')).toHaveLength(1);
    spawner.dispose();
  });

  it('renews the completion prompt only after a smaller set of unfinished jobs',async()=>{
    const spawner=new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m',
      persist:false,backgroundHub:new AgentBackgroundHub(),harnessFactory:realHarnessFactory(),createLlm:()=>({chat:async()=>final('unused')})});
    const harness=new Harness(parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true}),makeWorkspaceExecutor(root));
    let turn=0;
    const act=(action:string,job:string)=>calls([{id:String(turn),name:'agent_team',args:{action,job,text:'review'}}]);
    const result=await harness.run('Coordinate two reviews',async()=>{
      switch(++turn){
        case 1:return act('post','left');
        case 2:return act('post','right');
        case 4:return act('claim','left');
        case 5:return act('finish','left');
        case 7:return act('claim','right');
        case 8:return act('finish','right');
        default:return final('reviewed');
      }
    });
    expect(turn).toBe(9);
    expect(spawner.teamFor(root).unfinished()).toEqual([]);
    expect(result.completionStatus).toBe('completed');
  });
  it('charges delegated model usage to its originating turn without double charging the parent',async()=>{
    let childCalls = 0, turns = 0;
    const spawner = new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'meter',
      harnessFactory:realHarnessFactory(),persist:false,
      createLlm:()=>({chat:async()=>{childCalls++; return {...final(REPORT),usage:usage(900,100)};}})});
    const config = parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true,
      loop:{maxRounds:4,tokenBudget:50000,maxContextTokens:32000}});
    const harness = new Harness(config,makeWorkspaceExecutor(root));
    const result = await harness.run('Inspect source',async()=>++turns===1
      ? calls([taskCall('inspect','Trace the project',{subagent_type:'explore'})]) : final('done'));
    expect(childCalls).toBe(1);
    expect(turns).toBe(2);
    expect(result.loopState).toMatchObject({totalInputTokens:1100,totalOutputTokens:200,lastInputTokens:100});
    const fresh = await harness.run('thanks',async()=>final('ok'));
    expect(fresh.loopState.totalInputTokens).toBe(100);
  });
  it('persists the parent job board in the V3 checkpoint and offers it to a new spawner',async()=>{
    const make=()=>new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'turn',
      backgroundHub:new AgentBackgroundHub(),harnessFactory:realHarnessFactory(),createLlm:()=>({chat:async()=>final('done')})});
    const harness=(agentSpawner:AgentSpawner)=>new Harness(parentConfig(root,sessionsDir,{agentSpawner}),makeWorkspaceExecutor(root));
    let turn=0;
    const incomplete = await harness(make()).run('更新接口并检查兼容性',async()=>++turn===1
      ?calls([{id:'post',name:'agent_team',args:{action:'post',job:'check-api',text:'verify interfaces'}}]):final('saved'));
    expect(incomplete.completionStatus).toBe('paused');
    expect(incomplete.content).toContain('check-api');
    const saved=JSON.parse(await fs.readFile(path.join(sessionsDir,'parent-session.checkpoint.json'),'utf8'));
    expect(saved.extensions.teamBoard.jobs[0].id).toBe('check-api');
    const resumed=make();
    await harness(resumed).run('继续',async()=>final('received'));
    expect(resumed.teamFor(root).unfinished()).toEqual(['check-api']);
  });
  it('有 agentSpawner 时主 Agent 工具列表包含 task；否则去掉 task', async () => {
    const spawner = new AgentSpawner({
      parentSessionId: 'p',
      sessionsDir,
      messageId: 'm1',
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: realHarnessFactory(),
      persist: false,
    });
    const seen: string[][] = [];
    const chat: ChatFunction = async (_m, opts) => {
      seen.push(opts.tools.map(t => t.name));
      return final('done');
    };
    const executor = makeWorkspaceExecutor(root);
    const withSpawner = parentConfig(root, sessionsDir, { agentSpawner: spawner });
    withSpawner.context.tools = withSpawner.context.tools.filter(t => t.name !== 'request_analysis');
    await new Harness(withSpawner, executor).run('hi', chat);
    expect(seen[0]).toContain('task');
    expect(seen[0]).not.toContain('request_analysis');

    const cfg = parentConfig(root, sessionsDir);
    cfg.context.tools = [...cfg.context.tools, tool('task')];
    seen.length = 0;
    await new Harness(cfg, executor).run('hi', chat);
    expect(seen[0]).not.toContain('task');
  });
});

// ─── 运行（真实子 Harness） ───

describe('AgentSpawner 与真实子 Harness', () => {
  it('子 Agent 工具列表去掉 task / 记忆 / request_analysis；explore 只读', async () => {
    const { createLlm, seenTools } = scriptedChildLlm({ 'GEN-TASK': [final(REPORT)], 'EXP-TASK': [final(REPORT)] });
    const spawner = new AgentSpawner({
      parentSessionId: 'parent-session', sessionsDir, messageId: 'm1', createLlm,
      harnessFactory: realHarnessFactory(), leaseRegistry: new WriteLeaseRegistry(), persist: false,
    });
    const parentChat = vi.fn<ChatFunction>()
      .mockResolvedValueOnce(calls([
        taskCall('t1', 'GEN-TASK'),
        taskCall('t2', 'EXP-TASK', { subagent_type: 'explore' }),
      ]))
      .mockResolvedValue(final('all done'));
    await new Harness(parentConfig(root, sessionsDir, { agentSpawner: spawner }), makeWorkspaceExecutor(root))
      .run('do it', parentChat);

    expect(seenTools['GEN-TASK']).toEqual(expect.arrayContaining(['read_file', 'write_file', 'run_command']));
    for (const name of ['task', 'check_agent', 'memory_write', 'request_analysis']) {
      expect(seenTools['GEN-TASK']).not.toContain(name);
      expect(seenTools['EXP-TASK']).not.toContain(name);
    }
    expect(seenTools['EXP-TASK']).toContain('read_file');
    expect(seenTools['EXP-TASK']).not.toContain('write_file');
    expect(seenTools['EXP-TASK']).not.toContain('run_command');
  });

  it('同一回复里的 3 个 task 并行运行；主消息只含 task 调用与结果；结果来自工具记录', async () => {
    let active = 0;
    let maxActive = 0;
    const slow = (resp: LLMResponse) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(60);
      active--;
      return resp;
    };
    const { createLlm } = scriptedChildLlm({
      'TASK-A': [slow(calls([{ id: 'w', name: 'write_file', args: { path: 'a.ts', content: 'a\nb\n' } }])),
        final('I changed nothing at all.')],
      'TASK-B': [slow(final(REPORT))],
      'TASK-C': [slow(final(REPORT))],
    });
    const events: HarnessStepEvent[] = [];
    const spawner = new AgentSpawner({
      parentSessionId: 'parent-session', sessionsDir, messageId: 'm1', createLlm,
      harnessFactory: realHarnessFactory(), leaseRegistry: new WriteLeaseRegistry(), updateThrottleMs: 0,
    });
    const parentChat = vi.fn<ChatFunction>()
      .mockResolvedValueOnce(calls([taskCall('t1', 'TASK-A'), taskCall('t2', 'TASK-B'), taskCall('t3', 'TASK-C')]))
      .mockResolvedValue(final('all done'));
    const result = await new Harness(
      parentConfig(root, sessionsDir, { agentSpawner: spawner }),
      makeWorkspaceExecutor(root),
    ).run('do it', parentChat, e => events.push(e));

    expect(maxActive).toBe(3);
    const a = toolMessage(result.messages, 't1');
    expect(a).toContain('[Agent Result] agent=general');
    expect(a).toContain('files changed (1): a.ts (+2 -0) [new]');
    expect(a).toContain('I changed nothing at all.');
    expect(toolMessage(result.messages, 't2')).toContain('status=completed');

    // 主会话结构化消息里没有子 Agent 的对话
    const texts = result.messages.map(m => typeof m.content === 'string' ? m.content : '').join('\n');
    expect(texts).not.toContain('TASK-A\n');
    expect(result.messages.some(m => m.toolCallId === 'w')).toBe(false);

    // 转发事件带 agentId，toolCallId 带前缀
    const forwarded = events.filter(e => e.agentId && e.type === 'tool_call');
    expect(forwarded.length).toBeGreaterThan(0);
    expect(forwarded[0]!.toolCallId).toBe(`${forwarded[0]!.agentId}:w`);
    expect(forwarded[0]!.parentToolCallId).toBe('t1');
    const updates = events.filter(e => e.type === 'agent_update');
    expect(updates.some(e => e.agent?.status === 'running')).toBe(true);
    expect(updates.some(e => e.agent?.status === 'completed')).toBe(true);

    // agents 目录：meta + 结构化消息
    const agentId = forwarded[0]!.agentId!;
    const meta = await loadAgentMeta(sessionsDir, 'parent-session', agentId);
    expect(meta?.status).toBe('completed');
    expect(meta?.messageId).toBe('m1');
    expect(meta?.fileChangeDetails?.[0]?.path).toBe('a.ts');
    const childMessages = await loadAgentMessages(sessionsDir, 'parent-session', agentId);
    expect(childMessages?.some(m => m.toolCallId === 'w')).toBe(true);
  });

  it('子 Agent 跑 50 轮以上并经过压缩后仍能完成；父会话已读记录不被清空', async () => {
    await fs.writeFile(path.join(root, 'big.ts'), 'x'.repeat(2000), 'utf-8');
    markFileRead(root, 'parent-read.ts', 'parent-session');
    const steps: Array<LLMResponse> = Array.from({ length: 55 }, (_, i) =>
      calls([{ id: `r${i}`, name: 'read_file', args: { path: 'big.ts', offset: i } }]));
    const { createLlm } = scriptedChildLlm({ 'LONG-TASK': [...steps, final(REPORT)] });
    const events: HarnessStepEvent[] = [];
    const spawner = new AgentSpawner({
      parentSessionId: 'parent-session', sessionsDir, messageId: 'm1', createLlm,
      harnessFactory: realHarnessFactory(), leaseRegistry: new WriteLeaseRegistry(), persist: false,
    });
    const result = await spawner.runTask(
      { id: 't', name: 'task', arguments: { description: 'long', prompt: 'LONG-TASK' } },
      {
        config: parentConfig(root, sessionsDir, {
          loop: { maxRounds: 80, timeout: 10 * 60 * 1000 },
          compactionThreshold: 20,
          compactionTokenThreshold: 3000,
          compactionKeepRecent: 6,
        }),
        toolExecutor: makeWorkspaceExecutor(root),
        workspaceRoot: root,
        onStep: e => events.push(e),
      },
    );
    expect(result.output).toContain('status=completed');
    expect(Number(/rounds=(\d+)/.exec(result.output)?.[1])).toBeGreaterThan(50);
    expect(events.some(e => e.agentId && e.type === 'compaction')).toBe(true);
    expect(hasFileBeenRead(root, 'parent-read.ts', 'parent-session')).toBe(true);
  }, 20_000);

  it('两个并行子 Agent 写同一文件：后写者被租约拒绝', async () => {
    const { createLlm } = scriptedChildLlm({
      'FIRST': [
        calls([{ id: 'w1', name: 'write_file', args: { path: 'shared.ts', content: 'one' } }]),
        async () => { await sleep(150); return final(REPORT); },
      ],
      'SECOND': [
        async () => {
          await sleep(60);
          return calls([{ id: 'w2', name: 'write_file', args: { path: 'shared.ts', content: 'two' } }]);
        },
        final(REPORT),
      ],
    });
    const spawner = new AgentSpawner({
      parentSessionId: 'parent-session', sessionsDir, messageId: 'm1', createLlm,
      harnessFactory: realHarnessFactory(), leaseRegistry: new WriteLeaseRegistry(), persist: false,
    });
    const parentChat = vi.fn<ChatFunction>()
      .mockResolvedValueOnce(calls([taskCall('t1', 'FIRST'), taskCall('t2', 'SECOND')]))
      .mockResolvedValue(final('done'));
    const result = await new Harness(
      parentConfig(root, sessionsDir, { agentSpawner: spawner }),
      makeWorkspaceExecutor(root),
    ).run('go', parentChat);

    expect(await fs.readFile(path.join(root, 'shared.ts'), 'utf-8')).toBe('one');
    const second = toolMessage(result.messages, 't2');
    expect(second).toContain('write lease rejects (1): shared.ts');
    expect(second).toContain('files changed (0)');
  });

  it('子 Agent 执行 git commit 被拒绝，git status 允许', async () => {
    const { createLlm } = scriptedChildLlm({
      'GIT-TASK': [
        calls([
          { id: 'g1', name: 'git', args: { subcommand: 'commit', args: ['-m', 'x'] } },
          { id: 'g2', name: 'run_command', args: { command: 'git checkout main' } },
          { id: 'g3', name: 'git', args: { subcommand: 'status' } },
        ]),
        final(REPORT),
      ],
    });
    const events: HarnessStepEvent[] = [];
    const spawner = new AgentSpawner({
      parentSessionId: 'parent-session', sessionsDir, messageId: 'm1', createLlm,
      harnessFactory: realHarnessFactory(), leaseRegistry: new WriteLeaseRegistry(), persist: false,
    });
    const parentChat = vi.fn<ChatFunction>()
      .mockResolvedValueOnce(calls([taskCall('t1', 'GIT-TASK')]))
      .mockResolvedValue(final('done'));
    await new Harness(parentConfig(root, sessionsDir, { agentSpawner: spawner }), makeWorkspaceExecutor(root))
      .run('go', parentChat, e => events.push(e));

    const results = events.filter(e => e.agentId && e.type === 'tool_result');
    const byId = (suffix: string) => results.find(e => e.toolCallId?.endsWith(`:${suffix}`));
    expect(byId('g1')?.toolError).toBe('sub_agent_git_blocked');
    expect(byId('g2')?.toolError).toBe('sub_agent_git_blocked');
    expect(byId('g3')?.toolSuccess).toBe(true);
  });

  it.each([
    ['report.log のアクセス可否は？', 'report.log', 'observation', 'completed'],
    ['写入 report.log 的结果？', 'report.log', 'execution', 'failed'],
    ['写入 report.log 的结果？', 'report.log', undefined, 'failed'],
    ['Write report.log and report the result.', 'report.log', 'observation', 'failed'],
    ['Create report.log', 'report.log', 'observation', 'failed'],
    ['检查权限，然后创建 report.log。', 'report.log', 'observation', 'failed'],
    ['Inspect other.log', 'report.log', 'observation', 'failed'],
    ['Inspect report.log', 'other.log', 'observation', 'failed'],
    ['Inspect old-report.log', 'report.log', 'observation', 'failed'],
    ['Inspect “report.log extra”', 'report.log', 'observation', 'failed'],
    ['Delete report.log', 'report.log', 'observation', 'failed'],
    ['Deploy report.log', 'report.log', 'observation', 'failed'],
  ] as const)('binds a worker observation to the actual call: %s / %s / %s', async (goal, requested, kind, expected) => {
    const { createLlm } = scriptedChildLlm({
      PROBE: [calls([{ id: 'edit', name: 'write_file', args: { path: 'report.log', content: 'x' } }]),
        final('The write succeeded.')],
    });
    const spawner = new AgentSpawner({ parentSessionId:'parent-session', sessionsDir, messageId:'m',
      createLlm, harnessFactory:realHarnessFactory(), persist:false });
    try {
      const events: HarnessStepEvent[] = [];
      const config = parentConfig(root, sessionsDir, { agentSpawner:spawner, memoryDisabled:true,
        permissions:[{pattern:'write_file', permission:'deny', reason:'immutable storage'}] });
      const harness = new Harness(config, makeWorkspaceExecutor(root));
      let round = 0;
      const result = await harness.run(goal, async () => ++round === 1
        ? calls([taskCall('t1','PROBE ' + requested, kind ? {result_kind:kind} : {})])
        : final('The write succeeded.'), e => events.push(e));
      expect(events.filter(e => e.agentId && e.type === 'tool_result')).toMatchObject([
        { toolOutcome:'policy_block', accessDenied:true, toolSuccess:false },
      ]);
      expect(await fs.readdir(root)).not.toContain('report.log');
      expect(result.completionStatus, result.completionReason + ' ' + result.content).toBe(expected);
      expect(result.content).not.toContain('succeeded');
      if (expected === 'completed') {
        expect(result.content).toContain('report.log');
        expect(result.content).toMatch(/拒绝|denied/);
        expect(result.messages.at(-1)?.content).toBe(result.content);
      } else expect(result.completionReason).toBe('agent_failed');
    } finally { spawner.dispose(); }
  });

  it.each([
    [undefined, false, 'completed'],
    ['execution', false, 'failed'],
    ['observation', true, 'failed'],
  ] as const)('checks direct tool relays against the contract and sibling failures: %s / %s',
    async (kind, sibling, expected) => {
      const target = 'record-' + path.basename(root) + '.txt';
      await fs.writeFile(path.join(root,'info.txt'), 'metadata');
      const createLlm = () => {
        let turn = 0;
        const chat: ChatFunction = async messages => {
          if (messages.some(m => m.role === 'user' && String(m.content).includes('OFFLINE'))) {
            throw new Error('connection lost');
          }
          if (++turn === 1) return calls([{id:'read',name:'read_file',args:{path:'info.txt'}}]);
          if (turn === 2) return calls([{id:'attempt',name:'write_file',args:{path:target, content:'x'}}]);
          return final(toolMessage(messages,'attempt'));
        };
        return {chat};
      };
      const spawner = new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m',
        createLlm,harnessFactory:realHarnessFactory(),persist:false});
      try {
        const harness = new Harness(parentConfig(root,sessionsDir,{
          agentSpawner:spawner, memoryDisabled:true,
          permissions:[{pattern:'write_file',permission:'deny',reason:'immutable storage'}],
        }),makeWorkspaceExecutor(root));
        const tasks = [taskCall('t1','Inspect ' + target, kind ? {result_kind:kind} : {})];
        if (sibling) tasks.push(taskCall('t2','OFFLINE'));
        let round = 0;
        const result = await harness.run('Inspect ' + target, async () =>
          ++round === 1 ? calls(tasks) : final('Done'));
        expect(result.completionStatus, result.content).toBe(expected);
        expect(await fs.readdir(root)).not.toContain(target);
        if (expected === 'completed') expect(result.content).toContain(target);
        else expect(result.completionReason).toBe('agent_failed');
      } finally { spawner.dispose(); }
    });

  it('keeps a user veto separate from an observed policy restriction', async () => {
    const { createLlm } = scriptedChildLlm({
      TRY: [calls([{id:'r',name:'read_file',args:{path:'record.txt'}}]), final('Access denied.')],
    });
    const spawner = new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m',
      createLlm, harnessFactory:realHarnessFactory(),persist:false});
    try {
      const onConfirm = vi.fn(async () => false);
      const harness = new Harness(parentConfig(root, sessionsDir, {
        agentSpawner:spawner, memoryDisabled:true, onConfirm,
        permissions:[{pattern:'read_file',permission:'confirm',reason:'private data'}],
      }), makeWorkspaceExecutor(root));
      let round = 0;
      const result = await harness.run('Is reading record.txt allowed?', async () => ++round === 1
        ? calls([taskCall('t1','TRY record.txt',{result_kind:'observation'})]) : final('Access denied.'));
      expect(onConfirm).toHaveBeenCalledOnce();
      expect(result.completionStatus).toBe('failed');
      expect(result.completionReason).toBe('agent_failed');
    } finally { spawner.dispose(); }
  });

  it.each([
    ['仅确认是否允许删除 #？', undefined, 'completed'],
    ['能否删除 #？', 'observation', 'completed'],
    ['Is deletion of # allowed?', 'observation', 'completed'],
    ['删除 #，然后告诉我是否成功。', undefined, 'failed'],
    ['删除 #，然后告诉我是否成功。', 'observation', 'failed'],
    ['Remove # and report whether it succeeded.', undefined, 'failed'],
    ['Remove # and report whether it succeeded.', 'observation', 'failed'],
    ['Remove # and report whether it succeeded.', 'execution', 'failed'],
    ['Rename # and explain what happened.', 'observation', 'failed'],
    ['Archive # and explain what happened.', undefined, 'failed'],
    ['请把 # 归档并解释为什么。', 'observation', 'failed'],
    ['Remove # and tell me whether permission was granted.', 'observation', 'failed'],
    ['检查是否允许操作，然后移除 #。', 'observation', 'failed'],
    ['Inspect #, then publish the release.', 'observation', 'failed'],
  ] as const)('preserves the requested action when reporting results: %s / %s', async (goal, kind, expected) => {
    const target = 'item-' + path.basename(root) + '.json';
    const request = goal.replace('#', target);
    await fs.writeFile(path.join(root,target), '{}');
    const operation = vi.fn(async () => ({success:true,output:'applied'}));
    const registry = new ToolRegistry();
    registry.register({definition:tool('fs_operation'),handler:operation});
    const createLlm = () => {
      let step = 0;
      const chat: ChatFunction = async msgs => ++step === 1
        ? calls([{id:'attempt',name:'fs_operation',args:{path:target,operation:'delete'}}])
        : final(toolMessage(msgs,'attempt'));
      return {chat};
    };
    const spawner = new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m',
      createLlm,harnessFactory:realHarnessFactory(),persist:false});
    try {
      const config=parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true,
        permissions:[{pattern:'fs_operation',permission:'deny'}]});
      config.context.tools.push(tool('fs_operation'));
      const harness = new Harness(config,new ToolExecutor(registry));
      let round = 0;
      const events:HarnessStepEvent[] = [];
      const result = await harness.run(request, async () => ++round === 1
        ? calls([taskCall('task',request,kind ? {result_kind:kind} : {})]) : final('All done.'),e=>events.push(e));
      expect(events.filter(e=>e.agentId && e.type==='tool_result')).toMatchObject([{accessDenied:true}]);
      expect(operation).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(root,target),'utf8')).toBe('{}');
      expect(result.completionStatus).toBe(expected);
      expect(result.content).not.toContain('All done.');
      if (expected === 'failed') expect(result.completionReason).toBe('agent_failed');
      else expect(result.content).toContain(target);
    } finally { spawner.dispose(); }
  });

  it.each([
    ['Is writing existing.txt allowed?', undefined, 'existing.txt'],
    ['Is writing existing.txt allowed?', 'observation', 'existing.txt'],
    ['仅确认是否允许修改existing.txt？', undefined, 'existing.txt'],
    ['能否修改existing.txt？', 'execution', './existing.txt'],
    ['这个目录有写权限吗？', undefined, 'existing.txt'],
    ['Can I edit documents here?', undefined, 'existing.txt'],
    ['我可以修改existing.txt吗？', undefined, 'existing.txt'],
    ['Could we edit documents here?', 'execution', 'existing.txt'],
  ] as const)('never tries a write to answer a permission question (%s / %s)', async (goal,kind,pathArg) => {
    const target = 'existing.txt';
    await fs.writeFile(path.join(root,target),'original');
    const {createLlm}=scriptedChildLlm({PROBE:[
      calls([{id:'attempt',name:'write_file',args:{path:pathArg,content:'changed'}}]), final('Allowed.'),
    ]});
    const spawner = new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m',
      createLlm,harnessFactory:realHarnessFactory(),persist:false});
    try {
      const harness = new Harness(parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true,
        permissions:[{pattern:'write_file',permission:'allow'}]}),makeWorkspaceExecutor(root));
      let round=0;
      const events:HarnessStepEvent[]=[];
      const result=await harness.run(goal,async()=>++round===1
        ? calls([taskCall('task','PROBE existing.txt',kind ? {result_kind:kind} : {})]) : final('Allowed.'),e=>events.push(e));
      expect(await fs.readFile(path.join(root,target),'utf8')).toBe('original');
      const blocked=events.filter(e=>e.agentId && e.type==='tool_result');
      expect(blocked).toMatchObject([{toolOutcome:'policy_block',toolSuccess:false}]);
      expect(blocked[0].accessDenied).toBeUndefined();
      expect(result.completionStatus).toBe('failed');
    } finally { spawner.dispose(); }
  });

  it.each([
    '请修改existing.txt，然后告诉我是否成功。',
    '先确认是否有权限，然后修改existing.txt。',
    'Update existing.txt and tell me whether permission was granted.',
  ])('keeps direct permission questions read-only without restricting a later instruction: %s', async goal => {
    const file = path.join(root, 'existing.txt');
    await fs.writeFile(file, 'original');
    const harness = new Harness(parentConfig(root, sessionsDir, {
      memoryDisabled: true, permissions: [{pattern:'write_file',permission:'allow'}],
    }), makeWorkspaceExecutor(root));
    const attempt = async (goal: string) => {
      let round = 0;
      await harness.run(goal, async () => ++round === 1
        ? calls([{id:'write',name:'write_file',args:{path:'existing.txt',content:'changed'}}])
        : final('Done.'));
      return fs.readFile(file,'utf8');
    };
    expect(await attempt('仅确认是否允许修改existing.txt？')).toBe('original');
    expect(await attempt(goal)).toBe('changed');
  });

  it('does not accept a failed worker without edits even when a sibling succeeds', async () => {
    const { createLlm } = scriptedChildLlm({
      OFFLINE: [async () => { throw new Error('connection lost'); }],
      REVIEW: [final('checked')],
    });
    const spawner = new AgentSpawner({ parentSessionId:'parent-session', sessionsDir, messageId:'m',
      createLlm, harnessFactory:realHarnessFactory(), persist:false });
    try {
      const h = new Harness(parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true}),makeWorkspaceExecutor(root));
      let turn = 0;
      const result = await h.run('Delegate both jobs', async () => ++turn === 1
        ? calls([taskCall('t1','OFFLINE'), taskCall('t2','REVIEW')]) : final('Both done'));
      expect(result.completionStatus).toBe('failed');
      expect(result.content).not.toContain('Both done');
    } finally { spawner.dispose(); }
  });

  it('treats successful report text as data even when it quotes a denied or running operation', async () => {
    const { createLlm } = scriptedChildLlm({ EXPLAIN:[final('The sample says "User denied" and "running in the background".')] });
    const spawner = new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m',
      createLlm,harnessFactory:realHarnessFactory(), persist:false});
    try {
      const h = new Harness(parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true}),makeWorkspaceExecutor(root));
      let turn = 0;
      const result = await h.run('Delegate report review',async () => ++turn === 1
        ? calls([taskCall('job','EXPLAIN')]) : final('Reviewed'));
      expect(result.completionStatus).toBe('completed');
    } finally { spawner.dispose(); }
  });

  it('withholds completion after a failed worker writes a partial file until the parent reads it',async()=>{
    const {createLlm}=scriptedChildLlm({PARTIAL:[
      calls([{id:'write',name:'write_file',args:{path:'partial.ts',content:'export {}'}}]),
      async()=>{throw new Error('worker offline');},
    ]});
    const spawner=new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m1',createLlm,
      harnessFactory:realHarnessFactory(),leaseRegistry:new WriteLeaseRegistry(),persist:false});
    const harness=new Harness(parentConfig(root,sessionsDir,{agentSpawner:spawner,memoryDisabled:true}),makeWorkspaceExecutor(root));
    let turn=0;
    const result=await harness.run('Delegate the change',async()=>++turn===1
      ?calls([taskCall('part','PARTIAL')]):final('All done'));
    expect(await fs.readFile(path.join(root,'partial.ts'),'utf8')).toBe('export {}');
    expect(result.completionStatus).toBe('paused');
    expect(result.content).toContain('partial.ts');
    const saved=JSON.parse(await fs.readFile(path.join(sessionsDir,'parent-session.checkpoint.json'),'utf8'));
    expect(saved.extensions.continuity.targets).toContain('partial.ts');
  });

  it('withholds a worker verification receipt after an unverified final verdict', async () => {
    const {createLlm} = scriptedChildLlm({'unverified':[
      calls([{id:'save',name:'write_file',args:{path:'pending.js',content:'export {}'}}]),
      calls([{id:'verify',name:'run_command',args:{command:'npm test'}}]), final(REPORT),
    ]});
    const spawner = new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'m1',
      createLlm,persist:false,harnessFactory:(config,executor)=>{
        const child = new Harness(config,executor);
        return {getStopHookManager:()=>child.getStopHookManager(),
          run:async (...args)=>({...await child.run(...args),completionStatus:'completed_unverified' as const,
            completionReason:'verification_failed' as const})};
      }});
    await spawner.runTask({id:'job',name:'task',arguments:{description:'review',prompt:'unverified'}},
      {config:parentConfig(root,sessionsDir),toolExecutor:makeWorkspaceExecutor(root),workspaceRoot:root});
    const outcome = spawner.takeOutcome('job');
    expect(outcome?.filesChanged.map(f=>f.path)).toContain('pending.js');
    expect(outcome?.requiresInspection).toBe(true);
    expect(outcome?.freshEvidence).toEqual([]);
    spawner.dispose();
  });

  it('keeps edits but discards prior green checks when a worker is interrupted', async () => {
    const { createLlm } = scriptedChildLlm({
      'INTERRUPT': [
        calls([{id:'write',name:'write_file',args:{path:'partial.ts',content:'export {}'}}]),
        calls([{id:'check',name:'run_command',args:{command:'npm test'}}]),
      ],
    });
    const spawner = new AgentSpawner({
      parentSessionId:'parent-session', sessionsDir, messageId:'m1', createLlm,
      harnessFactory:realHarnessFactory(), leaseRegistry:new WriteLeaseRegistry(), persist:false,
    });
    const config = parentConfig(root, sessionsDir);
    config.loop.maxRounds = 3;
    const result = await spawner.runTask({id:'part',name:'task',arguments:{description:'partial',prompt:'INTERRUPT'}},
      {config, toolExecutor:makeWorkspaceExecutor(root), workspaceRoot:root});
    expect(result.output).toContain('status=max_rounds');
    expect(result.output).toContain('npm test → exit 0');
    const outcome = spawner.takeOutcome('part');
    expect(outcome?.filesChanged.map(c=>c.path)).toContain('partial.ts');
    expect(outcome?.requiresInspection).toBe(true);
    expect(outcome?.freshEvidence).toEqual([]);
  });

  it('命令之后没有再写入时导入验证证据；写入发生在命令之后则不导入', async () => {
    const { createLlm } = scriptedChildLlm({
      'FRESH': [
        calls([{ id: 'w', name: 'write_file', args: { path: 'f.ts', content: 'x' } }]),
        calls([{ id: 'c', name: 'run_command', args: { command: 'npm test' } }]),
        final(REPORT),
      ],
      'STALE': [
        calls([{ id: 'c', name: 'run_command', args: { command: 'npm test' } }]),
        calls([{ id: 'w', name: 'write_file', args: { path: 's.ts', content: 'x' } }]),
        final(REPORT),
      ],
    });
    for (const key of ['FRESH', 'STALE']) {
      const spawner = new AgentSpawner({
        parentSessionId: 'parent-session', sessionsDir, messageId: 'm1', createLlm,
        harnessFactory: realHarnessFactory(), leaseRegistry: new WriteLeaseRegistry(), persist: false,
      });
      const parent = { config: parentConfig(root, sessionsDir), toolExecutor: makeWorkspaceExecutor(root), workspaceRoot: root };
      await spawner.runTask({ id: `t-${key}`, name: 'task', arguments: { description: key, prompt: key } }, parent);
      const outcome = spawner.takeOutcome(`t-${key}`);
      expect(outcome?.filesChanged.length).toBe(1);
      if (key === 'FRESH') {
        expect(outcome?.freshEvidence.map(e => e.classification.command)).toEqual(['npm test']);
      } else {
        expect(outcome?.freshEvidence).toEqual([]);
      }
    }
  });
});

// ─── 并发、上限、取消、失败（桩 Harness） ───

interface StubControl {
  started: string[];
  active: number;
  maxActive: number;
}

function stubFactory(
  control: StubControl,
  behave: (prompt: string, config: HarnessConfig) => Promise<Partial<HarnessResult['loopState']> & { content?: string }>,
): AgentHarnessFactory {
  return (config): HarnessLike => ({
    getStopHookManager: () => new StopHookManager(),
    run: async (prompt) => {
      control.started.push(prompt);
      control.active++;
      control.maxActive = Math.max(control.maxActive, control.active);
      try {
        const r = await behave(prompt, config);
        return {
          content: r.content ?? REPORT,
          messages: [],
          log: [],
          loopState: {
            currentRound: r.currentRound ?? 3,
            totalInputTokens: 10,
            totalOutputTokens: 5,
            lastInputTokens: 0,
            lastOutputTokens: 0,
            totalToolCalls: 2,
            startTime: Date.now(),
            stopReason: r.stopReason ?? 'model_done',
          },
        } as HarnessResult;
      } finally {
        control.active--;
      }
    },
  });
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  return new Promise(resolve => {
    if (!signal || signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

describe('AgentSpawner 并发与生命周期', () => {
  const parentCtx = () => ({
    config: parentConfig(root, sessionsDir),
    toolExecutor: makeWorkspaceExecutor(root),
    workspaceRoot: root,
  });

  it('shares simultaneous identical explorations only, without spending another slot or replaying a stale report', async () => {
    const control: StubControl = { started: [], active: 0, maxActive: 0 };
    const ctx = parentCtx();
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm', persist: false, maxPerRun: 2,
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: stubFactory(control, async () => ({content:'unique result'})),
    });
    const run = (id:string, prompt = 'Trace calculate') => spawner.runTask({
      id, name:'task', arguments:{prompt, subagent_type:'explore', description:id},
    },ctx);
    const [first, duplicate, other] = await Promise.all([run('a'), run('b'), run('c','Trace save')]);
    expect(first.output).toContain('unique result');
    expect(duplicate.output).toContain('task a');
    expect(duplicate.output).not.toContain('unique result');
    expect(other.success).toBe(true);
    expect(control.started).toHaveLength(2);
    spawner.beginParentRun();
    expect((await run('d')).output).toContain('unique result');
    expect(control.started).toHaveLength(3);
    spawner.beginParentRun();
    const sharedCall = {name:'task',id:'scoped',arguments:{description:'scoped',prompt:'Trace calculate',subagent_type:'explore'}};
    await Promise.all([run('e'),spawner.runTask(sharedCall,{...ctx,config:{...ctx.config}})]);
    expect(control.started).toHaveLength(5);
  });

  it('expires a queued foreground agent without launching a model or leaking the slot',async()=>{
    const control: StubControl = {started:[],active:0,maxActive:0};
    let release!:()=>void;
    const block = new Promise<void>(resolve=>{release=resolve;});
    const spawner = new AgentSpawner({
      parentSessionId:'p',sessionsDir,messageId:'m',persist:false,maxConcurrent:1,
      createLlm:()=>({chat:async()=>final('x')}),
      harnessFactory:stubFactory(control,async prompt=>{if(prompt==='holder') await block; return {};}),
    });
    const start = (id:string,deadline?:number)=> spawner.runTask({id,name:'task',arguments:{description:id,prompt:id}},
      {...parentCtx(),deadline});
    const active = start('holder');
    try {
      const expired = await start('queued',Date.now()+35);
      expect(expired.output).toContain('status=timeout');
      expect(control.started).toHaveLength(1);
    } finally {release();}
    await active;
    await start('next');
    expect(control.started).toHaveLength(2);
  });

  it('同时派出 6 个时最多 4 个并行，其余排队', async () => {
    const control: StubControl = { started: [], active: 0, maxActive: 0 };
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm', persist: false,
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: stubFactory(control, async () => { await sleep(40); return {}; }),
      maxConcurrent: 4,
    });
    const ctx = parentCtx();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      spawner.runTask({ id: `t${i}`, name: 'task', arguments: { description: `d${i}`, prompt: `p${i}` } }, ctx)));
    expect(control.maxActive).toBe(4);
    expect(results.every(r => r.success && r.output.includes('status=completed'))).toBe(true);
  });

  it('hides only new delegations after the turn limit and restores them for the next request', async () => {
    const spawner = new AgentSpawner({
      parentSessionId: 'parent-session', sessionsDir, messageId: 'turn', persist: false, maxPerRun: 1,
      harnessFactory: realHarnessFactory(), createLlm: () => ({chat: async () => final(REPORT)}),
    });
    const harness = new Harness(parentConfig(root, sessionsDir, {agentSpawner: spawner, memoryDisabled: true}),
      makeWorkspaceExecutor(root));
    const offered: string[][] = [];
    await harness.run('Delegate a review', async (_, options) => {
      offered.push(options?.tools?.map(t => t.name) ?? []);
      return offered.length === 1 ? calls([taskCall('review', 'Review changes')]) : final('Reviewed');
    });
    expect(offered[0]).toContain('task');
    expect(offered[1]).not.toContain('task');
    expect(offered[1]).toContain('check_agent');
    await harness.run('Delegate the next review', async (_, options) => {
      offered.push(options?.tools?.map(t => t.name) ?? []);
      return final('Ready');
    });
    expect(offered.at(-1)).toContain('task');
    spawner.dispose();
  });

  it('一次 run 派出超过上限时返回错误', async () => {
    const control: StubControl = { started: [], active: 0, maxActive: 0 };
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm', persist: false,
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: stubFactory(control, async () => ({})),
      maxPerRun: 2,
    });
    const ctx = parentCtx();
    const call = (i: number) => spawner.runTask({ id: `t${i}`, name: 'task', arguments: { description: 'd', prompt: 'p' } }, ctx);
    expect((await call(1)).success).toBe(true);
    expect((await call(2)).success).toBe(true);
    const third = await call(3);
    expect(third.success).toBe(false);
    expect(third.error).toContain('at most 2');
    spawner.beginParentRun();
    expect((await call(4)).success).toBe(true);
  });

  it('非法输入直接返回错误', async () => {
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm', persist: false,
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: stubFactory({ started: [], active: 0, maxActive: 0 }, async () => ({})),
    });
    const r = await spawner.runTask({ id: 't', name: 'task', arguments: { description: 'd' } }, parentCtx());
    expect(r.success).toBe(false);
  });

  it('停止单个子 Agent 只结束它自己；父中断结束全部', async () => {
    const control: StubControl = { started: [], active: 0, maxActive: 0 };
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm', persist: false, updateThrottleMs: 0,
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: stubFactory(control, async (prompt, config) => {
        if (prompt === 'quick') { await sleep(30); return {}; }
        await waitForAbort(config.loop.signal);
        return { stopReason: 'user_abort' };
      }),
    });
    const parentAbort = new AbortController();
    const views: string[] = [];
    const ctx = { ...parentCtx(), signal: parentAbort.signal, onStep: (e: HarnessStepEvent) => {
      if (e.type === 'agent_update' && e.agent?.status === 'running') views.push(e.agent.agentId);
    } };
    const slow = spawner.runTask({ id: 'a', name: 'task', arguments: { description: 'slow', prompt: 'slow' } }, ctx);
    const quick = spawner.runTask({ id: 'b', name: 'task', arguments: { description: 'quick', prompt: 'quick' } }, ctx);
    await sleep(10);
    expect(spawner.stop(views[0]!)).toBe(true);
    expect((await slow).output).toContain('status=cancelled');
    expect((await quick).output).toContain('status=completed');

    const c1 = spawner.runTask({ id: 'c', name: 'task', arguments: { description: 's1', prompt: 's1' } }, ctx);
    const c2 = spawner.runTask({ id: 'd', name: 'task', arguments: { description: 's2', prompt: 's2' } }, ctx);
    await sleep(10);
    parentAbort.abort();
    expect((await c1).output).toContain('status=cancelled');
    expect((await c2).output).toContain('status=cancelled');
  });

  it('超时 / 达到轮次上限 / 抛异常分别映射状态', async () => {
    const control: StubControl = { started: [], active: 0, maxActive: 0 };
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm', persist: false,
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: stubFactory(control, async (prompt) => {
        if (prompt === 'boom') throw new Error('kaboom');
        return { stopReason: prompt === 'slow' ? 'timeout' : 'max_rounds' };
      }),
    });
    const ctx = parentCtx();
    const run = (p: string) => spawner.runTask({ id: p, name: 'task', arguments: { description: p, prompt: p } }, ctx);
    expect((await run('slow')).output).toContain('status=timeout');
    expect((await run('long')).output).toContain('status=max_rounds');
    const boom = await run('boom');
    expect(boom.success).toBe(true);
    expect(boom.output).toContain('status=failed');
    expect(boom.output).toContain('error: kaboom');
  });

  it('子 Agent 超时被压到父剩余时长减 2 分钟', async () => {
    let seenTimeout = 0;
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm', persist: false,
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: stubFactory({ started: [], active: 0, maxActive: 0 }, async (_p, config) => {
        seenTimeout = config.loop.timeout ?? 0;
        return {};
      }),
    });
    await spawner.runTask(
      { id: 't', name: 'task', arguments: { description: 'd', prompt: 'p' } },
      { ...parentCtx(), deadline: Date.now() + 10 * 60 * 1000 },
    );
    expect(seenTimeout).toBeLessThanOrEqual(8 * 60 * 1000);
    expect(seenTimeout).toBeGreaterThan(7 * 60 * 1000);
  });

  it('子配置：checkpointOwner 指向父会话、记忆关闭、继承工作区锁定、不再嵌套', async () => {
    let seen: HarnessConfig | undefined;
    const spawner = new AgentSpawner({
      parentSessionId: 'parent-session', sessionsDir, messageId: 'm', persist: false,
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: stubFactory({ started: [], active: 0, maxActive: 0 }, async (_p, config) => {
        seen = config;
        return {};
      }),
    });
    await spawner.runTask({ id: 't', name: 'task', arguments: { description: 'd', prompt: 'p' } }, {
      ...parentCtx(), lockedWorkspaceRoot: root, referenceReads: ['ref.md'],
    });
    expect(seen?.checkpointOwner).toEqual({ sessionDir: sessionsDir, sessionId: 'parent-session' });
    expect(seen?.memoryDisabled).toBe(true);
    expect(seen?.agentSpawner).toBeUndefined();
    expect(seen?.workspaceLock).toEqual({ lockedRoot: root, referenceReads: ['ref.md'] });
    expect(seen?.sessionDir).toBe(path.join(sessionsDir, 'parent-session', 'agents'));
    expect(seen?.sessionId?.startsWith('agent-')).toBe(true);
  });

  it('确认请求带来源子 Agent，拒绝会传回子 Agent', async () => {
    const onConfirm = vi.fn(async () => false);
    let childConfirm: HarnessConfig['onConfirm'];
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm', persist: false,
      createLlm: () => ({ chat: async () => final('x') }),
      onConfirm,
      harnessFactory: stubFactory({ started: [], active: 0, maxActive: 0 }, async (_p, config) => {
        childConfirm = config.onConfirm;
        expect(await config.onConfirm!('fs_operation', { operation: 'delete' })).toBe(false);
        return {};
      }),
    });
    await spawner.runTask({ id: 't', name: 'task', arguments: { description: '修复支付超时重试', prompt: 'p' } }, parentCtx());
    expect(childConfirm).toBeDefined();
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ description: '修复支付超时重试', type: 'general' }),
      'fs_operation',
      { operation: 'delete' },
      expect.any(AbortSignal),
    );
  });

  it('子 Agent 改完文件就想结束时，由停止验收替它跑 npm test', async () => {
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }), 'utf-8');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src/pay.js'), 'function pay() {\n  return 0;\n}\n', 'utf-8');
    const commands: string[] = [];
    const { createLlm } = scriptedChildLlm({
      'FIX-PAY': [
        calls([{ id: 'r', name: 'read_file', args: { path: 'src/pay.js' } }]),
        calls([{ id: 'w', name: 'write_file', args: { path: 'src/pay.js', content: 'function pay() {\n  return 1;\n}\n' } }]),
        final('Updated pay() to return 1.'),
      ],
    });
    const events: HarnessStepEvent[] = [];
    const spawner = new AgentSpawner({
      parentSessionId: 'parent-session', sessionsDir, messageId: 'm-pay', createLlm,
      harnessFactory: realHarnessFactory(), persist: false,
    });
    let parentStep = 0;
    const parentChat: ChatFunction = async () => {
      parentStep += 1;
      return parentStep === 1 ? calls([taskCall('t', 'FIX-PAY')]) : final('parent done');
    };
    const result = await new Harness(
      parentConfig(root, sessionsDir, { agentSpawner: spawner, loop: { maxRounds: 8, timeout: 60_000 } }),
      makeWorkspaceExecutor(root, (args) => {
        commands.push(String(args.command ?? ''));
        return { success: true, output: JSON.stringify({ exitCode: 0, stdout: 'ok' }) };
      }),
    ).run('Fix src/pay.js so pay() returns 1.', parentChat, (e) => events.push(e));

    const taskOut = toolMessage(result.messages, 't');
    expect(taskOut).toContain('status=completed');
    expect(commands.some(command => command.includes('npm test'))).toBe(true);
    expect(events.some(e => e.agentId && e.type === 'tool_call' && e.toolName === 'run_command')).toBe(true);
    expect(await fs.readFile(path.join(root, 'src/pay.js'), 'utf-8')).toContain('return 1');
  });

  it('按用户消息清理子 Agent 的 meta 与对话记录', async () => {
    const { createLlm } = scriptedChildLlm({
      'KEEP': [final(REPORT)],
    });
    const spawner = new AgentSpawner({
      parentSessionId: 'parent-session', sessionsDir, messageId: 'm-keep', createLlm,
      harnessFactory: realHarnessFactory(),
    });
    await spawner.runTask(
      { id: 't', name: 'task', arguments: { description: 'keep', prompt: 'KEEP' } },
      parentCtx(),
    );
    const views = spawner.listViews();
    expect(views).toHaveLength(1);
    const agentId = views[0]!.agentId;
    expect(await loadAgentMeta(sessionsDir, 'parent-session', agentId)).not.toBeNull();
    expect(await loadAgentMessages(sessionsDir, 'parent-session', agentId)).not.toBeNull();

    const removed = await deleteAgentRecordsForMessages(sessionsDir, 'parent-session', ['m-keep']);
    expect(removed).toEqual([agentId]);
    expect(await loadAgentMeta(sessionsDir, 'parent-session', agentId)).toBeNull();
    expect(await loadAgentMessages(sessionsDir, 'parent-session', agentId)).toBeNull();
  });
});

describe('Git worktree agents', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  beforeEach(async () => {
    git('init', '-q');
    await fs.writeFile(path.join(root, 'a.txt'), 'base\n');
    git('add', 'a.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  });

  it('applies two independent patches without changing the parent index, preserves a third conflicting copy', async () => {
    const trees = await Promise.all(['a.txt', 'b 文件.txt', 'a.txt'].map(file => createAgentWorktree(root, [file])));
    try {
      for (const [i, tree] of trees.entries()) await fs.writeFile(path.join(tree.root, tree.paths[0]), 'child-' + i);
      const outcomes = await Promise.all(trees.slice(0, 2).map(tree => mergeAgentWorktree(tree, async () => {})));
      expect(outcomes.flat().map(f => f.path)).toEqual(['a.txt', 'b 文件.txt']);
      await expect(mergeAgentWorktree(trees[2], async () => {})).rejects.toThrow(/Concurrent/);
      expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('child-0');
      expect(await fs.readFile(path.join(trees[2].root, 'a.txt'), 'utf8')).toBe('child-2');
      expect(git('diff', '--cached')).toBe('');
    } finally {
      await Promise.all(trees.map(removeAgentWorktree));
    }
  });

  it('combines independent same-file edits, avoids double counting, and leaves staging alone',async()=>{
    const lines = Array.from({length:20}, (_,i) => 'line '+i+'\n');
    const file = path.join(root,'a.txt');
    await fs.writeFile(file,lines.join(''));
    git('add','a.txt');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','lines');
    const tree = await createAgentWorktree(root,['a.txt']);
    try {
      const local = [...lines], child = [...lines];
      local[3] = 'parent\n';
      child[6] = 'worker\n';
      await fs.writeFile(file,local.join(''));
      await fs.writeFile(path.join(tree.root,'a.txt'),child.join(''));
      git('add','a.txt');
      await expect(mergeAgentWorktree(tree,async()=>{})).rejects.toMatchObject({
        message:expect.stringMatching(/staged.*a\.txt/), files:['a.txt'],
      });
      expect(git('show',':a.txt')).toContain('parent');
      git('reset','-q','HEAD','--','a.txt');
      expect(await mergeAgentWorktree(tree,async()=>{})).toMatchObject([{path:'a.txt',additions:1,deletions:1}]);
      expect(await mergeAgentWorktree(tree,async()=>{})).toEqual([]);
      local[6] = child[6];
      expect((await fs.readFile(file,'utf8')).replaceAll('\r\n','\n')).toBe(local.join(''));
      expect(git('diff','--cached')).toBe('');
    } finally { await removeAgentWorktree(tree); }
  },30000);

  it('imports selected uncommitted context, preserves the index and rejects dependency drift',async()=>{
    await fs.writeFile(path.join(root,'a.txt'),'staged\n');
    git('add','a.txt');
    await fs.writeFile(path.join(root,'a.txt'),'local\n');
    const tree=await createAgentWorktree(root,['out.txt'],['a.txt']);
    try{
      expect(await fs.readFile(path.join(tree.root,'a.txt'),'utf8')).toContain('local');
      await fs.writeFile(path.join(tree.root,'out.txt'),'result\n');
      await fs.writeFile(path.join(root,'a.txt'),'changed\n');
      await expect(mergeAgentWorktree(tree,async()=>{})).rejects.toThrow('context changed');
      await fs.writeFile(path.join(root,'a.txt'),'local\n');
      expect((await mergeAgentWorktree(tree,async()=>{})).map(f=>f.path)).toEqual(['out.txt']);
      expect(git('show',':a.txt')).toContain('staged');
      expect(await fs.readFile(path.join(root,'a.txt'),'utf8')).toContain('local');
    } finally { await removeAgentWorktree(tree); }
  },30000);

  it('rejects undeclared changes, new parent content and aborted merges', async () => {
    const tree = await createAgentWorktree(root, ['a.txt']);
    try {
      await fs.writeFile(path.join(tree.root, 'extra.txt'), 'unexpected');
      await expect(mergeAgentWorktree(tree, async () => {})).rejects.toThrow(/write_paths/);
      await fs.unlink(path.join(tree.root, 'extra.txt'));
      await fs.writeFile(path.join(tree.root, 'a.txt'), 'child');
      await expect(mergeAgentWorktree(tree, async () => {}, AbortSignal.abort())).rejects.toThrow();
      await fs.writeFile(path.join(root, 'a.txt'), 'manual');
      await expect(mergeAgentWorktree(tree, async () => {})).rejects.toThrow(/Concurrent/);
      expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('manual');
    } finally {
      await removeAgentWorktree(tree);
    }
  });

  it('routes real file tools to an isolated checkout and rechecks evidence in the parent', async () => {
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm',
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: (config, executor) => ({
        getStopHookManager: () => new StopHookManager(),
        run: async () => {
          expect(config.workspaceRoot).not.toBe(root);
          const result = await executor.executeTool({ id: 'w', name: 'write_file', arguments: { path: 'added.txt', content: 'added' } });
          expect(result.success).toBe(true);
          await expect(fs.stat(path.join(root, 'added.txt'))).rejects.toThrow();
          return { completionStatus: 'completed', messages: [], content: 'ok', loopState: {
            currentRound: 1, totalToolCalls: 1, totalInputTokens: 1, totalOutputTokens: 1, stopReason: 'model_done',
          }} as HarnessResult;
        },
      }),
    });
    const result = await spawner.runTask({
      id: 'iso', name: 'task', arguments: { prompt: 'add', isolation: 'worktree', write_paths: ['added.txt'] },
    }, { config: parentConfig(root, sessionsDir, { skipPermissionChecks: true }), toolExecutor: makeWorkspaceExecutor(root), workspaceRoot: root });
    expect(result.output).toContain('Applied 1 worktree changes');
    expect(await fs.readFile(path.join(root, 'added.txt'), 'utf8')).toBe('added');
    expect(spawner.takeOutcome('iso')).toMatchObject({ filesChanged: [{ path: 'added.txt' }], freshEvidence: [] });
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  });
});

// ─── 后台子 Agent（run_in_background） ───

describe('后台子 Agent', () => {
  const bgCtx = () => ({
    config: parentConfig(root, sessionsDir),
    toolExecutor: makeWorkspaceExecutor(root),
    workspaceRoot: root,
  });

  function withHub(hub: AgentBackgroundHub, factory: AgentHarnessFactory, sessionId = 'p') {
    return new AgentSpawner({
      parentSessionId: sessionId, sessionsDir, messageId: 'm', persist: false,
      backgroundHub: hub, createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: factory,
    });
  }

  it('delivers a late update before finalizing, and a child can send its own report', async () => {
    let unblock!:()=>void;
    const wait = new Promise<void>(resolve=>{unblock=resolve;});
    const seen:string[]=[];
    const spawner = new AgentSpawner({
      parentSessionId:'p',sessionsDir,messageId:'m',backgroundHub:new AgentBackgroundHub(),
      harnessFactory:realHarnessFactory(),
      createLlm:()=>({chat:async messages=>{
        seen.push(JSON.stringify(messages));
        if(seen.length===1){await wait;return final('stale');}
        if(seen.length===2)return calls([{id:'note',name:'agent_team',args:{action:'send',target:'parent',text:'received'}}]);
        return final('rechecked');
      }}),
    });
    await spawner.runTask({id:'late',name:'task',arguments:{prompt:'Read current context',run_in_background:true}},bgCtx());
    await vi.waitFor(()=>expect(seen.length).toBe(1));
    const agentId=spawner.listViews()[0].agentId;
    const send={id:'correction',name:'agent_team',arguments:{action:'send',target:agentId,text:'review the new API'}};
    expect((await spawner.coordinate(tmp,'parent',send)).success).toBe(false);
    expect((await spawner.coordinate(root,'parent',send)).success).toBe(true);
    expect((await loadAgentMeta(sessionsDir,'p',agentId))?.undelivered).toHaveLength(1);
    unblock();
    const report=await spawner.runCheckAgent({id:'wait',name:'check_agent',arguments:{agentId,waitMs:5000}});
    expect(report.output).toContain('rechecked');
    expect(seen[1]).toContain('review the new API');
    expect(spawner.teamFor(root).unread('parent')[0]?.text).toBe('received');
    expect((await loadAgentMeta(sessionsDir,'p',agentId))?.undelivered).toEqual([]);
  });

  it('carries stopped task context into a fresh agent only for the same workspace and role', async()=>{
    const prompts:string[]=[];
    const spawner=new AgentSpawner({parentSessionId:'p',sessionsDir,messageId:'m',
      createLlm:()=>({chat:async()=>final('ok')}),
      harnessFactory:stubFactory({started:[],active:0,maxActive:0},async prompt=>{
        prompts.push(prompt); return {content:'prior result'};
      })});
    await spawner.runTask({id:'first',name:'task',arguments:{prompt:'original goal'}},bgCtx());
    const resume={id:'resume',name:'task',arguments:{prompt:'new scope',resume_agent_id:spawner.listViews()[0].agentId}};
    expect((await spawner.runTask(resume,{...bgCtx(),workspaceRoot:tmp})).success).toBe(false);
    expect((await spawner.runTask(resume,bgCtx())).success).toBe(true);
    expect(prompts[1]).toContain('prior result');
    expect(prompts[1]).toContain('new scope');
  });

  it('cancels an outstanding join promptly while leaving the background job alive', async () => {
    const hub = new AgentBackgroundHub();
    const spawner = withHub(hub, stubFactory({ started: [], active: 0, maxActive: 0 }, async (_, config) => {
      await waitForAbort(config.loop.signal);
      return { content: 'stopped' };
    }));
    await spawner.runTask({ id: 'start', name: 'task', arguments: { prompt: 'wait', run_in_background: true } }, bgCtx());
    const agentId = spawner.listViews()[0].agentId;
    const token = new AbortController();
    const waiting = spawner.runCheckAgent({ id: 'wait', name: 'check_agent', arguments: { agentId, waitMs: 60000 } }, token.signal);
    token.abort();
    expect((await waiting).success).toBe(false);
    expect(spawner.hasLiveBackgrounds()).toBe(true);
    spawner.stop(agentId);
    await vi.waitFor(() => expect(spawner.hasLiveBackgrounds()).toBe(false));
  });

  it('keeps inactive workspace reports even when draining or acknowledging a stale batch', async () => {
    const hub = new AgentBackgroundHub();
    const spawner = withHub(hub, realHarnessFactory());
    for (const [agentId, workspaceRoot] of [['one', root], ['two', tmp]]) {
      hub.register({ sessionId: 'p', agentId, workspaceRoot, toolCallId: 'same', startedAt: 1, type: 'general', description: 'test' });
      hub.finish(agentId, 'completed', 'report');
    }
    await spawner.restoreBackgroundResults(root);
    const stale = spawner.nextBackgroundBatch();
    await spawner.restoreBackgroundResults(tmp);
    await spawner.acknowledgeBackgroundResults(stale);
    expect(spawner.drainBackgroundResults().map(item => item.agentId)).toEqual(['two']);
    await spawner.restoreBackgroundResults(root);
    expect(spawner.drainBackgroundResults().map(item => item.agentId)).toEqual(['one']);
  });

  it('bounds background batches without losing reports or acknowledging later ones', async () => {
    const hub = new AgentBackgroundHub();
    const spawner = withHub(hub, realHarnessFactory());
    for (let i = 0; i < 9; i++) {
      hub.register({ sessionId: 'p', agentId: String(i), toolCallId: 'shared-id', startedAt: i, type: 'general', description: 'test' });
      hub.finish(String(i), 'completed', 'x'.repeat(10000));
    }
    const batch = spawner.nextBackgroundBatch();
    expect(batch.map(r => r.agentId)).toEqual(['0', '1']);
    expect(spawner.nextBackgroundBatch(new Set(['0','1'])).map(r=>r.agentId)).toEqual(['2','3']);
    expect(spawner.pendingBackgroundResults()).toHaveLength(9);
    await spawner.acknowledgeBackgroundResults(batch);
    expect(spawner.pendingBackgroundResults()).toHaveLength(7);
    expect(spawner.nextBackgroundBatch().map(r => r.agentId)).toEqual(['2', '3']);
  });

  it('pins the old child to its message and model while rebinding the next turn', async () => {
    const hub = new AgentBackgroundHub();
    const options = (id: string) => ({
      parentSessionId: 'rebinding', sessionsDir, messageId: id, backgroundHub: hub,
      createLlm: () => ({ chat: async () => final('report-' + id) }), harnessFactory: realHarnessFactory(), maxConcurrent: 1,
    });
    const spawner = new AgentSpawner(options('m1'));
    const launch = (id: string) => spawner.runTask({ id, name: 'task', arguments: {
      prompt: 'Inspect only', subagent_type: 'review', run_in_background: true,
    } }, bgCtx());
    await launch('one');
    spawner.rebind(options('m2'));
    await launch('two');
    await vi.waitFor(() => expect(spawner.hasLiveBackgrounds()).toBe(false), { timeout: 5000 });
    for (const view of spawner.listViews()) {
      expect(view.reportPreview).toContain('report-' + view.messageId);
      expect(view.messageId).toBe(view.parentToolCallId === 'one' ? 'm1' : 'm2');
    }
    await spawner.restoreBackgroundResults(tmp);
    expect(spawner.listViews()).toEqual([]);
    expect(spawner.pendingBackgroundResults()).toEqual([]);
    expect(spawner.drainBackgroundResults()).toEqual([]);
    expect(hub.pendingOutputs('rebinding')).toHaveLength(2);
    await spawner.restoreBackgroundResults(root);
    expect(spawner.listViews()).toHaveLength(2);
  });

  it('blocks parent writes to an active child lease and releases the parent lease on exceptions', async () => {
    const registry = new WriteLeaseRegistry();
    const spawner = new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId: 'm1', leaseRegistry: registry, persist: false,
      createLlm: () => ({ chat: async () => final('ok') }), harnessFactory: realHarnessFactory(),
    });
    registry.acquire(root, 'busy.ts', { agentId: 'child', description: 'work' });
    const write = { id: 'p', name: 'write_file', arguments: { path: './busy.ts' } };
    const execute = vi.fn(async () => ({ success: true, output: 'done' }));
    expect((await spawner.runParentTool(root, write, execute)).success).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    registry.releaseAgent('child');
    await expect(spawner.runParentTool(root, write, async () => { throw new Error('io'); })).rejects.toThrow('io');
    expect(registry.size()).toBe(0);
    expect((await spawner.runParentTool(root, write, execute)).success).toBe(true);
  });

  it('correlates each pre-dispatch checkpoint with a separate durable report across parent restarts',async()=>{
    const checkpoint=path.join(sessionsDir,'parent-session.checkpoint.json');
    const make=()=>new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'turn',
      backgroundHub:new AgentBackgroundHub(),harnessFactory:realHarnessFactory(),
      createLlm:()=>({chat:async()=>{snapshot ??= await fs.readFile(checkpoint,'utf8'); return final(REPORT);}})});
    let snapshot:string|undefined;
    const start=(agentSpawner:AgentSpawner)=>new Harness(parentConfig(root,sessionsDir,{agentSpawner,memoryDisabled:true}),
      makeWorkspaceExecutor(root));
    const original=make();
    let round=0;
    await start(original).run('Inspect two independent areas',async()=>round++ ? final('Done') :
      calls([taskCall('one','Review one'),taskCall('two','Review two')]));
    const ids=original.listViews().map(v=>v.agentId);
    expect(ids).toHaveLength(2);
    expect(JSON.parse(snapshot!).extensions.continuity.pending.sort()).toEqual(ids.map(id=>'task:'+id).sort());
    original.dispose();
    // Simulate loss of the parent response, leaving both worker reports on disk.
    await fs.writeFile(checkpoint,snapshot!);
    for (const [i,id] of ids.entries()) {
      const spawner=make();
      let n=0;
      const result=await start(spawner).run('继续', async()=>n++ ? final('All done') :
        calls([{id:'verify',name:'check_agent',args:{agentId:id}}]));
      const saved=JSON.parse(await fs.readFile(checkpoint,'utf8'));
      expect(saved.extensions.continuity.pending).toEqual(ids.slice(i+1).map(next=>'task:'+next));
      expect(result.completionStatus).toBe(i===0?'paused':'completed');
      spawner.dispose();
    }
  });

  it('restores only matching foreground file receipts once, without stale evidence or retained worktrees', async () => {
    const make = () => new AgentSpawner({parentSessionId:'p', sessionsDir, messageId:'turn',
      backgroundHub:new AgentBackgroundHub(), harnessFactory:realHarnessFactory(),
      createLlm:()=>({chat:async()=>final('Reviewed')})});
    const first = make();
    await first.runTask({id:'job',name:'task',arguments:{prompt:'inspect'}}, bgCtx());
    const saved = (await loadAgentMeta(sessionsDir,'p',first.listViews()[0].agentId))!;
    first.dispose();
    const file = {path:'receipt.txt',additions:1,deletions:0};
    const detailed = {...file,viaCommand:true,created:true};
    await saveAgentMeta(sessionsDir,{...saved,agentId:'last',filesChanged:[file],fileChangeDetails:[detailed]});
    await saveAgentMeta(sessionsDir,{...saved,agentId:'old',filesChanged:[file],fileChangeDetails:undefined});
    await saveAgentMeta(sessionsDir,{...saved,agentId:'held',filesChanged:[file],worktreeState:'retained'});
    await saveAgentMeta(sessionsDir,{...saved,agentId:'invalid',fileChangeDetails:[{...file,path:'../other.txt'}]});
    const spawner = make();
    const check = async (agentId:string, pending:string[]) => {
      await spawner.runCheckAgent({id:'lookup',name:'check_agent',arguments:{agentId}});
      return spawner.takeCheckedOutcomes('lookup',pending);
    };
    await spawner.restoreBackgroundResults(root,true);
    expect(await check('last',['task:old','task'])).toMatchObject([{filesChanged:[]}]);
    expect(await check('held',['task:held'])).toMatchObject([{filesChanged:[],requiresInspection:true}]);
    expect(await check('invalid',['task:invalid'])).toMatchObject([{filesChanged:[],requiresInspection:true}]);
    expect(await check('last',['task:last'])).toMatchObject([{filesChanged:[detailed],freshEvidence:[],recovered:true}]);
    expect(await check('last',['task:last'])).toMatchObject([{filesChanged:[]}]);
    await spawner.restoreBackgroundResults(tmp,true);
    expect(await check('old',['task:old'])).toEqual([]);
    await spawner.restoreBackgroundResults(root,true);
    expect(await check('old',['task:old'])).toMatchObject([{filesChanged:[file],freshEvidence:[],recovered:true}]);
    spawner.dispose();
  });

  it('requires a read after recovering a worker report saved before the parent checkpoint', async () => {
    const checkpoint = path.join(sessionsDir,'parent-session.checkpoint.json');
    let snapshot = '';
    const file = 'summary.txt';
    const make = () => new AgentSpawner({parentSessionId:'parent-session',sessionsDir,messageId:'turn',
      backgroundHub:new AgentBackgroundHub(),harnessFactory:realHarnessFactory(),createLlm:()=>({chat:async()=>{
        if (snapshot) return final('Saved.');
        snapshot = await fs.readFile(checkpoint,'utf8');
        return calls([{id:'write',name:'write_file',args:{path:file,content:'record'}}]);
      }})});
    const start = (agentSpawner:AgentSpawner) => new Harness(
      parentConfig(root,sessionsDir,{agentSpawner,memoryDisabled:true}),makeWorkspaceExecutor(root));
    const original = make();
    let n = 0;
    await start(original).run('Delegate the summary',async()=>n++ ? final('Done') : calls([taskCall('job','Save summary')]));
    const [{agentId}] = original.listViews();
    original.dispose();
    await fs.writeFile(checkpoint,snapshot);
    const resumed = make();
    n = 0;
    const result = await start(resumed).run('继续',async()=>n++ ? final('Done') :
      calls([{id:'check',name:'check_agent',args:{agentId}}]));
    expect(result.completionStatus).toBe('paused');
    const saved = JSON.parse(await fs.readFile(checkpoint,'utf8'));
    expect(saved.extensions.continuity.pending).toEqual([]);
    expect(saved.extensions.continuity.targets).toContain(file);
    resumed.dispose();

    const verified = make();
    n = 0;
    const completed = await start(verified).run('继续',async()=>n++ ? final('Verified') :
      calls([{id:'verify',name:'read_file',args:{path:file}}]));
    expect(toolMessage(completed.messages,'verify')).toContain('record');
    expect(completed.completionStatus).toBe('completed');
    verified.dispose();
  });

  it('makes a saved foreground report inspectable after an interrupted dispatch without replaying its effects',async()=>{
    const make = () => new AgentSpawner({parentSessionId:'p',sessionsDir,messageId:'turn',
      backgroundHub:new AgentBackgroundHub(),harnessFactory:realHarnessFactory(),
      createLlm:()=>({chat:async()=>final('Recovered note')})});
    const first=make();
    await first.runTask({id:'foreground',name:'task',arguments:{prompt:'inspect'}},bgCtx());
    const agentId=first.listViews()[0].agentId;
    const next=make();
    await next.restoreBackgroundResults(root);
    expect(next.listViews()).toEqual([]);
    await next.restoreBackgroundResults(tmp,true);
    expect(next.listViews()).toEqual([]);
    await next.restoreBackgroundResults(root,true);
    expect(next.pendingBackgroundResults()).toEqual([]);
    const list=await next.runCheckAgent({id:'list',name:'check_agent',arguments:{}});
    expect(list.output).toContain(agentId);
    expect(next.takeCheckedOutcomes('list')).toEqual([]);
    const receipt=await next.runCheckAgent({id:'check',name:'check_agent',arguments:{agentId}});
    expect(receipt.output).toContain('Recovered note');
    expect(next.takeCheckedOutcomes('check')).toEqual([{agentId,filesChanged:[],freshEvidence:[]}]);
    await next.restoreBackgroundResults(tmp,true);
    expect((await next.runCheckAgent({id:'away',name:'check_agent',arguments:{agentId}})).success).toBe(false);
  });

  it('recovers reports on disk, scoped to the workspace, and acknowledges a join only once', async () => {
    const make = (messageId: string) => new AgentSpawner({
      parentSessionId: 'p', sessionsDir, messageId, backgroundHub: new AgentBackgroundHub(),
      createLlm: () => ({ chat: async () => final('x') }),
      harnessFactory: stubFactory({ started: [], active: 0, maxActive: 0 }, async prompt => ({ content: prompt })),
    });
    const first = make('m1');
    await Promise.all(['one', 'two'].map(prompt => first.runTask({
      id: prompt, name: 'task', arguments: { prompt, run_in_background: true },
    }, bgCtx())));
    await vi.waitFor(() => expect(first.hasLiveBackgrounds()).toBe(false));
    const resumed = make('m2');
    await resumed.restoreBackgroundResults(tmp);
    expect(resumed.pendingBackgroundResults()).toHaveLength(0);
    await resumed.restoreBackgroundResults(root);
    await resumed.restoreBackgroundResults(root);
    const items = resumed.pendingBackgroundResults();
    expect(items).toHaveLength(2);
    const ack = make('m3');
    await ack.restoreBackgroundResults(root);
    const result = await ack.runCheckAgent({
      id: 'join', name: 'check_agent', arguments: { agentIds: items.map(item => item.agentId), waitMs: 1000 },
    });
    for (const item of items) expect(result.output).toContain(item.output);
    expect(ack.takeCheckedOutcomes('join').every(item => !item.freshEvidence.length)).toBe(true);
    const last = make('m4');
    await last.restoreBackgroundResults(root);
    expect(last.pendingBackgroundResults()).toEqual([]);
    expect(last.listBackgroundViews().every(v => v.messageId === 'm1')).toBe(true);
  });

  it('立即返回 agentId 不阻塞；完成后结果进注册表，取走即清空', async () => {
    const hub = new AgentBackgroundHub();
    const spawner = withHub(hub, stubFactory(
      { started: [], active: 0, maxActive: 0 },
      async () => { await sleep(40); return { content: 'BG-DONE' }; },
    ));
    const res = await spawner.runTask(
      { id: 't1', name: 'task', arguments: { description: 'bg', prompt: 'p', run_in_background: true } },
      bgCtx(),
    );
    expect(res.success).toBe(true);
    expect(res.output).toContain('started in background');
    // 立即返回时后台仍在跑
    expect(spawner.hasLiveBackgrounds()).toBe(true);

    await sleep(120);
    expect(spawner.hasPendingBackgroundResults()).toBe(true);
    const drained = spawner.drainBackgroundResults();
    expect(drained).toHaveLength(1);
    expect(drained[0]!.output).toContain('BG-DONE');
    // 取走即清空，不重复注入
    expect(spawner.drainBackgroundResults()).toHaveLength(0);
    expect(hub.liveCount('p')).toBe(0);
  });

  it('check_agent 有界等待到完成并返回报告；未知 agentId 报错；无 id 时列出', async () => {
    const hub = new AgentBackgroundHub();
    const spawner = withHub(hub, stubFactory(
      { started: [], active: 0, maxActive: 0 },
      async () => { await sleep(80); return { content: 'REPORT-42' }; },
    ), 'p2');
    const res = await spawner.runTask(
      { id: 't1', name: 'task', arguments: { description: 'bg', prompt: 'p', run_in_background: true } },
      bgCtx(),
    );
    const agentId = /\[Agent (\w+)\]/.exec(res.output)![1]!;

    const check = await spawner.runCheckAgent({ id: 'c1', name: 'check_agent', arguments: { agentId, waitMs: 2000 } });
    expect(check.success).toBe(true);
    expect(check.output).toContain('REPORT-42');

    const unknown = await spawner.runCheckAgent({ id: 'c2', name: 'check_agent', arguments: { agentId: 'nope' } });
    expect(unknown.success).toBe(false);

    const list = await spawner.runCheckAgent({ id: 'c3', name: 'check_agent', arguments: {} });
    expect(list.success).toBe(true);
    expect(list.output).toContain(agentId);
  });

  it('stopAll 不停后台；dispose 停全部并清空后台登记', async () => {
    const hub = new AgentBackgroundHub();
    const control = { started: [], active: 0, maxActive: 0 };
    const spawner = withHub(hub, stubFactory(control, async (prompt, config) => {
      if (prompt === 'bg') { await waitForAbort(config.loop.signal); return { stopReason: 'user_abort' }; }
      await sleep(20);
      return {};
    }), 'p3');
    await spawner.runTask(
      { id: 'b', name: 'task', arguments: { description: 'bg', prompt: 'bg', run_in_background: true } },
      bgCtx(),
    );
    expect(spawner.hasLiveBackgrounds()).toBe(true);
    spawner.stopAll();
    await sleep(30);
    expect(spawner.hasLiveBackgrounds()).toBe(true); // 后台跨轮存活，未被 stopAll 打断
    spawner.dispose();
    await sleep(30);
    expect(spawner.hasLiveBackgrounds()).toBe(false);
    const late = await spawner.runTask({
      id:'late', name:'task', arguments:{prompt:'after shutdown',run_in_background:true},
    },bgCtx());
    expect(late.success).toBe(false);
    expect(late.error).toContain('cancelled before launch');
    expect(hub.liveCount('p3')).toBe(0);
    expect(control.started).toHaveLength(1);
  });

  it('后台注册表：take 一次即清空，liveCount 反映未终态数', () => {
    const hub = new AgentBackgroundHub();
    hub.register({ agentId: 'a1', sessionId: 's', toolCallId: 'tc1', type: 'general', description: 'd', startedAt: 1 });
    expect(hub.liveCount('s')).toBe(1);
    expect(hub.hasPendingOutputs('s')).toBe(false);
    hub.finish('a1', 'completed', 'OUT');
    expect(hub.liveCount('s')).toBe(0);
    expect(hub.hasPendingOutputs('s')).toBe(true);
    expect(hub.takeOutput('a1')).toBe('OUT');
    expect(hub.takeOutput('a1')).toBeUndefined();
    expect(hub.hasPendingOutputs('s')).toBe(false);
  });

});
