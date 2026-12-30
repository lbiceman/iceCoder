import { describe, expect, it, vi } from 'vitest';

import { handleNoToolCalls } from '../../src/harness/harness-round-no-tools.js';
import { evaluateIncompleteTaskStopHook } from '../../src/harness/incomplete-task-stop-hook.js';
import { LoopController } from '../../src/harness/loop-controller.js';
import { RepoContext } from '../../src/harness/repo-context.js';
import { TaskState } from '../../src/harness/task-state.js';
import { StopHookManager } from '../../src/harness/stop-hooks.js';
import type { HarnessRunState } from '../../src/harness/harness-run-state.js';
import type { UnifiedMessage } from '../../src/llm/types.js';
import {
  normalizeOperationOutcome,
  OperationOutcomeLedger,
} from '../../src/harness/operation-outcome.js';
function makeState(
  messages: UnifiedMessage[],
  goal = '运行测试',
): HarnessRunState {
  const loopController = new LoopController({ maxRounds: 10 });
  return {
    messages,
    tools: [
      { name: 'run_command', description: 'run', parameters: { type: 'object', properties: {} } },
      { name: 'file_info', description: 'info', parameters: { type: 'object', properties: {} } },
      { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
    ],
    turnCount: 1,
    maxOutputTokensRecoveryCount: 0,
    llmRetryCount: 0,
    emptyResponseRetryCount: 0,
    reasoningOnlyRecoveryCount: 0,
    consecutiveToolFailures: 0,
    noToolExecutionRecoveryCount: 0,
    taskSwitchInjected: false,
    stopHookContinuationCount: 0,
    completionGateContinuationCount: 0,
    transition: 'initial',
    justCompacted: false,
    amnesiaRecoveryCount: 0,
    taskState: new TaskState(goal),
    repoContext: new RepoContext(),
    runtimeStateHash: '',
    failedToolCallSignatures: new Map(),
  };
}

function withDefaultHook(manager: StopHookManager): StopHookManager {
  manager.register(async (messages, lastContent) =>
    evaluateIncompleteTaskStopHook(messages, lastContent),
  );
  return manager;
}

function makeDeps(stopHookManager: StopHookManager) {
  return {
    loopController: new LoopController({ maxRounds: 10 }),
    stopHookManager,
    memoryIntegration: { getSessionMemoryForCompact: async () => null } as any,
    graphExecutor: { hasGraph: () => false, advanceOrComplete: () => ({ graphDone: false }) } as any,
    enqueueCheckpointPersist: async (t: () => Promise<void>) => t(),
  };
}

function makeLogger() {
  return {
    loopStop: vi.fn(),
    getEntries: vi.fn(() => []),
  } as any;
}

describe('handleNoToolCalls resume fixes', () => {
  it('does not report a named edit as complete on a short answer after reads alone', async () => {
    const goal = 'Check the deployment. Only edit workers.ini. Reply with the count.';
    const read = { id:'r', name:'read_file', arguments:{path:'workers.ini'} };
    const state = makeState([
      {role:'user',content:goal}, {role:'assistant',content:'',toolCalls:[read]},
      {role:'tool',toolCallId:read.id,content:'enabled=4'},
    ],goal);
    state.taskState.recordToolResult(read,{success:true,output:'enabled=4'});
    const deps = makeDeps(new StopHookManager());
    const run = () => handleNoToolCalls(deps, {
      state, response:{content:'4',finishReason:'stop'}, userMessage:goal,
      currentTools:state.tools, tokenUsage:{input:1,output:1}, logger:makeLogger(),
    });
    expect((await run()).action).toBe('continue');
    expect(state.messages.at(-1)?.content).toContain('workers.ini');
    const stopped = await run();
    expect(stopped.action).toBe('return');
    if (stopped.action === 'return') expect(stopped.result.completionStatus).toBe('completed_unverified');
  });

  it('allows a direct answer when no explicit pending work requires tools', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '之前的问题' },
      { role: 'assistant', content: '之前完成' },
      { role: 'user', content: '运行测试' },
    ];
    const state = makeState(messages);
    const loopController = new LoopController({ maxRounds: 10 });

    const result = await handleNoToolCalls(
      {
        loopController,
        stopHookManager: new StopHookManager(),
        memoryIntegration: { getSessionMemoryForCompact: async () => null } as any,
        graphExecutor: { hasGraph: () => false, advanceOrComplete: () => ({ graphDone: false }) } as any,
        enqueueCheckpointPersist: async (t) => t(),
      },
      {
        state,
        response: { content: '我会运行测试。', finishReason: 'stop' },
        userMessage: '运行测试',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
    expect(state.noToolExecutionRecoveryCount).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════
// stop hook 状态门控：question / docs / 已完成工程任务直接 model_done
// ═══════════════════════════════════════════════════════════════
describe('handleNoToolCalls — stop hook 状态门控', () => {
  it('question 意图即使回复含「I will fix」也跳过 hook 直接 model_done', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '为什么测试失败' },
    ];
    const state = makeState(messages, '为什么测试失败');
    expect(state.taskState.snapshot().intent).toBe('question');

    const result = await handleNoToolCalls(
      makeDeps(withDefaultHook(new StopHookManager())),
      {
        state,
        response: { content: '原因 A 和 B。I will fix it later.', finishReason: 'stop' },
        userMessage: '为什么测试失败',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
    expect(state.stopHookContinuationCount).toBe(0);
    expect(state.noToolExecutionRecoveryCount).toBe(0);
  });

  it('docs 意图从未调用工具时先给一次完成自检', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '帮我写 readme 文档' },
    ];
    const state = makeState(messages, '帮我写 readme 文档');
    expect(state.taskState.snapshot().intent).toBe('docs');

    const result = await handleNoToolCalls(
      makeDeps(withDefaultHook(new StopHookManager())),
      {
        state,
        response: {
          content: '# README\n\n项目简介… still need to add 部署章节。',
          finishReason: 'stop',
        },
        userMessage: '帮我写 readme 文档',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('continue');
    expect(state.completionSelfCheckIssued).toBe(true);
    expect(state.noToolExecutionRecoveryCount).toBe(0);
    expect(state.stopHookContinuationCount).toBe(0);
    expect(String(messages.at(-1)?.content)).toContain('Completion Check');
  });

  it('工程任务有完成证据时跳过 hook 直接 model_done', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '修复登录 bug' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'run_command', arguments: { command: 'npm test' } }] },
      { role: 'tool', content: 'pass', toolCallId: 't1' },
    ];
    const state = makeState(messages, '修复登录 bug');

    const summary = '修复完成。npm test 全过，manifest 与 colorVariance 审计通过。';
    const result = await handleNoToolCalls(
      makeDeps(withDefaultHook(new StopHookManager())),
      {
        state,
        response: { content: summary, finishReason: 'stop' },
        userMessage: '修复登录 bug',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
    expect(state.stopHookContinuationCount).toBe(0);
  });

  it('工程任务无工具 + 模型自承未完成 → hook 拦截要求继续', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '实现登录功能' },
    ];
    const state = makeState(messages, '实现登录功能');
    expect(state.taskState.snapshot().intent).toBe('edit');

    const result = await handleNoToolCalls(
      makeDeps(withDefaultHook(new StopHookManager())),
      {
        state,
        response: { content: '接下来我会实现登录逻辑。', finishReason: 'stop' },
        userMessage: '实现登录功能',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('continue');
    expect(state.stopHookContinuationCount).toBe(1);
  });
});

describe('handleNoToolCalls — 收尾单元测试提示', () => {
  it('仅 md 变更 → 直接 model_done', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '整理 ant design 组件到桌面 md' },
    ];
    const state = makeState(messages, '整理 ant design 组件到桌面 md');
    state.taskState.recordToolResult(
      { id: 'w1', name: 'write_file', arguments: { path: 'C:\\Desktop\\doc.md' } },
      { success: true, output: 'ok' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '文档已生成完成。', finishReason: 'stop' },
        userMessage: '整理 ant design 组件到桌面 md',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
  });

  it('仅 md 变更未跑测 → 不 inject verification gate', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '写一份 md 报告' },
    ];
    const state = makeState(messages, '写一份 md 报告');
    state.taskState.recordToolResult(
      { id: 'w1', name: 'write_file', arguments: { path: '/tmp/report.md' } },
      { success: true, output: 'ok' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '报告写好了。', finishReason: 'stop' },
        userMessage: '写一份 md 报告',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
  });

  it('没有显式硬验证时不因变更类型追加验证轮', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'fix bug' },
    ];
    const state = makeState(messages, 'fix bug');
    state.noToolExecutionRecoveryCount = 1;
    state.taskState.recordToolResult(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/a.ts' } },
      { success: true, output: 'ok' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '完成', finishReason: 'stop' },
        userMessage: 'fix bug',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
    logSpy.mockRestore();
  });

  it('普通源码变更不会形成隐形硬门控', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'fix bug' },
    ];
    const state = makeState(messages, 'fix bug');
    state.noToolExecutionRecoveryCount = 1;
    state.taskState.recordToolResult(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/a.ts' } },
      { success: true, output: 'ok' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '改动很小，无需跑测。', finishReason: 'stop' },
        userMessage: 'fix bug',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
  });

  it('软验证只来自提示词而不强制 continue', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'fix bug' },
    ];
    const state = makeState(messages, 'fix bug');
    state.noToolExecutionRecoveryCount = 1;
    state.taskState.recordToolResult(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/a.ts' } },
      { success: true, output: 'ok' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '完成', finishReason: 'stop' },
        userMessage: 'fix bug',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
  });

  it('没有显式条件时不因缺少某种工具而阻塞', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'fix bug' },
    ];
    const state = makeState(messages, 'fix bug');
    state.tools = [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }];
    state.noToolExecutionRecoveryCount = 1;
    state.taskState.recordToolResult(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/a.ts' } },
      { success: true, output: 'ok' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '完成', finishReason: 'stop' },
        userMessage: 'fix bug',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
  });

  it('统一门控不读取旧验证计数', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'fix bug' },
    ];
    const state = makeState(messages, 'fix bug');
    state.noToolExecutionRecoveryCount = 1;
    state.taskState.recordToolResult(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/a.ts' } },
      { success: true, output: 'ok' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '完成', finishReason: 'stop' },
        userMessage: 'fix bug',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
  });

  it('工程变更 npm test 通过后 → model_done', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'fix bug' },
    ];
    const state = makeState(messages, 'fix bug');
    state.noToolExecutionRecoveryCount = 1;
    state.taskState.recordToolResult(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/a.ts' } },
      { success: true, output: 'ok' },
    );
    state.taskState.recordToolResult(
      { id: 't1', name: 'run_command', arguments: { command: 'npm test' } },
      { success: true, output: 'all passed' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '完成', finishReason: 'stop' },
        userMessage: 'fix bug',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
  });

  it('旧验证失败状态本身不触发第二套门控', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'fix bug' },
    ];
    const state = makeState(messages, 'fix bug');
    state.noToolExecutionRecoveryCount = 1;
    state.taskState.recordToolResult(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/Main.java' } },
      { success: true, output: 'ok' },
    );
    state.taskState.recordToolResult(
      { id: 't1', name: 'run_command', arguments: { command: 'npm test' } },
      { success: false, output: '', error: 'exit 1' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '测试失败了，我先总结。', finishReason: 'stop' },
        userMessage: 'fix bug',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
  });

  it('npm test 失败加强提示后再次收尾 → model_done', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: 'fix bug' },
    ];
    const state = makeState(messages, 'fix bug');
    state.noToolExecutionRecoveryCount = 1;
    state.taskState.recordToolResult(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/a.ts' } },
      { success: true, output: 'ok' },
    );
    state.taskState.recordToolResult(
      { id: 't1', name: 'run_command', arguments: { command: 'npm test' } },
      { success: false, output: '', error: 'exit 1' },
    );

    const result = await handleNoToolCalls(
      makeDeps(new StopHookManager()),
      {
        state,
        response: { content: '测试仍失败，先总结。', finishReason: 'stop' },
        userMessage: 'fix bug',
        currentTools: state.tools,
        tokenUsage: { input: 1, output: 1 },
        logger: makeLogger(),
      },
    );

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
  });

  it('without file tools an unfulfilled output stays unverified in the transcript', async () => {
    const userMessage = '生成文档保存到文件';
    const state = makeState([{role:'user', content:userMessage}], userMessage);
    const result = await handleNoToolCalls(makeDeps(new StopHookManager()), {
      state, userMessage, response:{content:'已完成',finishReason:'stop'}, currentTools:[],
      tokenUsage:{input:1,output:1},logger:makeLogger(),
    });
    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.completionStatus).toBe('completed_unverified');
      expect(result.result.messages.at(-1)?.content).toContain('无法确认文件已保存');
    }
  });

  it('文件交付未产出：一次自检后保留解释，不将未保存的交付标成已验收', async () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '整理成 md 文档放到桌面' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'a.md' } }] },
      { role: 'tool', content: '# a', toolCallId: 'r1' },
    ];
    const state = makeState(messages, '整理成 md 文档放到桌面');
    const deps = makeDeps(new StopHookManager());
    const turn = (content: string) => handleNoToolCalls(deps, {
      state,
      response: { content, finishReason: 'stop' },
      userMessage: '整理成 md 文档放到桌面',
      currentTools: state.tools,
      tokenUsage: { input: 1, output: 1 },
      logger: makeLogger(),
    });

    // 本轮已调过工具也要自检：读完文件说一句「整理好了」不等于写出了文件。
    const first = await turn('文档已经整理好了。');
    expect(first.action).toBe('continue');
    const check = String(messages.at(-1)?.content);
    expect(check).toContain('Completion Check');
    expect(check).toContain('no file has been created or changed');

    const second = await turn('桌面目录没有写权限，没能保存文件，内容已在上面给出。');
    expect(second.action).toBe('return');
    if (second.action === 'return') {
      expect(second.result.loopState.stopReason).toBe('model_done');
      expect(second.result.completionStatus).toBe('completed_unverified');
      expect(second.result.content).toContain('无法确认文件已保存');
      expect(second.result.content).toContain('没有写权限');
    }
    expect(messages.filter(message =>
      typeof message.content === 'string' && message.content.includes('Completion Check'),
    )).toHaveLength(1);
  });

  it('stop hook 抛错时按 paused 收尾，不当作正常完成', async () => {
    const messages: UnifiedMessage[] = [{ role: 'user', content: '实现登录功能' }];
    const state = makeState(messages, '实现登录功能');
    const hooks = new StopHookManager();
    hooks.register(async () => { throw new Error('hook crashed'); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await handleNoToolCalls(makeDeps(hooks), {
      state,
      response: { content: '登录功能已实现。', finishReason: 'stop' },
      userMessage: '实现登录功能',
      currentTools: state.tools,
      tokenUsage: { input: 1, output: 1 },
      logger: makeLogger(),
    });
    errorSpy.mockRestore();

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.completionStatus).toBe('paused');
      expect(result.result.completionReason).toBe('stop_hook_error');
      expect(result.result.loopState.stopReason).toBe('completion_paused');
    }
  });
});

describe('handleNoToolCalls — 通用收尾协议', () => {
  it.each([
    ['修改一处文本', 'completed_unverified'],
    ['修改一处文本，不要运行测试。', 'completed'],
    ['Edit the source. Do not run shell commands or tests.', 'completed'],
    ['Edit the source. Do not run tests until you finish editing.', 'completed_unverified'],
    ['Edit the source. Explain the phrase `Do not run tests.`', 'completed_unverified'],
  ])('distinguishes a waived check from an unavailable plan for %s', async (goal, expected) => {
    const messages: UnifiedMessage[] = [{ role: 'user', content: goal }];
    const state = makeState(messages, goal);
    state.operationOutcomes = new OperationOutcomeLedger();
    state.taskState.recordToolResult(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/a.py' } },
      { success: true, output: 'updated' },
    );
    state.operationOutcomes.record(normalizeOperationOutcome(
      { id: 'w1', name: 'edit_file', arguments: { path: 'src/a.py' } },
      { success: true, output: 'updated' },
    ));

    const result = await handleNoToolCalls(makeDeps(new StopHookManager()), {
      state,
      response: { content: '修改完成。', finishReason: 'stop' },
      userMessage: goal,
      currentTools: state.tools,
      tokenUsage: { input: 1, output: 1 },
      logger: makeLogger(),
    });

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.completionStatus).toBe(expected);
      expect(result.result.loopState.stopReason).toBe('model_done');
    }
  });

  it('后台操作未结束时暂停且不报告完成', async () => {
    const messages: UnifiedMessage[] = [{ role: 'user', content: '运行后台任务' }];
    const state = makeState(messages, '运行后台任务');
    state.operationOutcomes = new OperationOutcomeLedger();
    state.operationOutcomes.record(normalizeOperationOutcome(
      { id: 's1', name: 'run_command', arguments: { command: 'python worker.py' } },
      {
        success: true,
        output: JSON.stringify({ mode: 'background', status: 'running', taskId: 'bg_1' }),
      },
    ));

    const result = await handleNoToolCalls(makeDeps(new StopHookManager()), {
      state,
      response: { content: '任务完成。', finishReason: 'stop' },
      userMessage: '运行后台任务',
      currentTools: state.tools,
      tokenUsage: { input: 1, output: 1 },
      logger: makeLogger(),
    });

    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.completionStatus).toBe('paused');
      expect(result.result.loopState.stopReason).toBe('completion_paused');
      expect(result.result.content).toBe('任务完成。');
    }
  });

  it('旧 required condition 快照不再影响 no-tool 终态', async () => {
    const messages: UnifiedMessage[] = [{ role: 'user', content: '必须运行 `make verify` 后才能结束' }];
    const state = makeState(messages, '必须运行 `make verify` 后才能结束');
    state.operationOutcomes = new OperationOutcomeLedger();

    const result = await handleNoToolCalls(makeDeps(new StopHookManager()), {
      state,
      response: { content: '已完成。', finishReason: 'stop' },
      userMessage: '必须运行 `make verify` 后才能结束',
      currentTools: state.tools,
      tokenUsage: { input: 1, output: 1 },
      logger: makeLogger(),
    });
    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.loopState.stopReason).toBe('model_done');
      expect(result.result.completionStatus).toBe('completed');
      expect(result.result.content).toBe('已完成。');
    }
  });

  it('高风险缺回执立即暂停，正文仍是模型原文', async () => {
    const messages: UnifiedMessage[] = [{ role: 'user', content: '部署到生产环境' }];
    const state = makeState(messages, '部署到生产环境');
    state.operationOutcomes = new OperationOutcomeLedger();
    state.operationOutcomes.record({
      toolCallId: 'd1',
      toolName: 'run_command',
      status: 'completed',
      effect: 'external_change',
      risk: 'high',
      disposition: 'executed',
      scope: 'target:prod',
      at: 1,
    });

    const result = await handleNoToolCalls(makeDeps(new StopHookManager()), {
      state,
      response: { content: '已部署。', finishReason: 'stop' },
      userMessage: '部署到生产环境',
      currentTools: state.tools,
      tokenUsage: { input: 1, output: 1 },
      logger: makeLogger(),
    });
    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.completionStatus).toBe('paused');
      expect(result.result.loopState.stopReason).toBe('completion_paused');
      expect(result.result.content).toBe('已部署。');
    }
  });

  it('定时任务跳过收尾门禁，失败的本地变更不否决模型回复', async () => {
    function failedWriteState(): HarnessRunState {
      const messages: UnifiedMessage[] = [{ role: 'user', content: '写一份会话总结' }];
      const state = makeState(messages, '写一份会话总结');
      state.operationOutcomes = new OperationOutcomeLedger();
      state.operationOutcomes.record({
        toolCallId: 'c1',
        toolName: 'run_command',
        status: 'failed',
        effect: 'local_change',
        risk: 'low',
        disposition: 'execution_fail',
        reversibility: 'compensatable',
        scope: 'target:python',
        error: 'spawn cmd.exe ENOENT',
        at: 1,
      });
      return state;
    }
    const reply = { content: '已完成。写出了总结文件。', finishReason: 'stop' as const };
    const args = {
      userMessage: '写一份会话总结',
      tokenUsage: { input: 1, output: 1 },
      logger: makeLogger(),
    };

    const blockedState = failedWriteState();
    const blocked = await handleNoToolCalls(makeDeps(new StopHookManager()), {
      ...args,
      state: blockedState,
      response: reply,
      currentTools: blockedState.tools,
    });
    expect(blocked.action).toBe('return');
    if (blocked.action === 'return') {
      expect(blocked.result.loopState.stopReason).toBe('completion_failed');
    }

    const skippedState = failedWriteState();
    const skipped = await handleNoToolCalls({
      ...makeDeps(new StopHookManager()),
      skipCompletionGate: true,
    }, {
      ...args,
      state: skippedState,
      response: reply,
      currentTools: skippedState.tools,
    });
    expect(skipped.action).toBe('return');
    if (skipped.action === 'return') {
      expect(skipped.result.loopState.stopReason).toBe('model_done');
      expect(skipped.result.content).toBe('已完成。写出了总结文件。');
    }
  });

  it('普通无副作用 execute 探测失败不否决模型停手', async () => {
    const messages: UnifiedMessage[] = [{ role: 'user', content: '运行测试' }];
    const state = makeState(messages, '运行测试');
    state.operationOutcomes = new OperationOutcomeLedger();
    state.operationOutcomes.record(normalizeOperationOutcome(
      { id: 't1', name: 'run_command', arguments: { command: 'npx vitest run --reporter=basic' } },
      { success: false, output: '', error: 'unknown reporter' },
    ));

    const result = await handleNoToolCalls(makeDeps(new StopHookManager()), {
      state,
      response: { content: '测试失败了。', finishReason: 'stop' },
      userMessage: '运行测试',
      currentTools: state.tools,
      tokenUsage: { input: 1, output: 1 },
      logger: makeLogger(),
    });
    expect(result.action).toBe('return');
    if (result.action === 'return') {
      expect(result.result.completionStatus).toBe('completed');
      expect(result.result.loopState.stopReason).toBe('model_done');
      expect(result.result.content).toBe('测试失败了。');
    }
  });
});
