import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { WebSocket } from 'ws';
import {
  enqueueAndMaybeKickoff,
  persistImplicitQueuedUserMessage,
  queuedTaskToPending,
  runSessionMessageLoop,
  type ChatRunDeps,
} from '../../src/web/chat-ws-loop.js';
import { handleChatMessage } from '../../src/web/chat-ws-turn.js';
import { ensureRunningTurn, clearRunningTurn } from '../../src/web/chat-ws-running-turn.js';
import { getSessionsDir, sessionProcessing } from '../../src/web/chat-ws-runtime.js';
import { getTaskQueueManager } from '../../src/session/task-queue.js';
import { subscribeWsToSession, clearBroadcastState, addChatClient } from '../../src/web/chat-ws-broadcast.js';
import { isSessionUnattended, setSessionUnattended } from '../../src/web/chat-ws-confirm.js';
import {
  registerScheduledTaskResultHandler,
  type ScheduledTaskResult,
} from '../../src/session/scheduled-task-events.js';

vi.mock('../../src/web/chat-ws-turn.js', () => ({
  handleChatMessage: vi.fn(async () => 'model_done'),
}));

function fakeWs() {
  const sent: unknown[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    sent,
    send(body: string) {
      sent.push(JSON.parse(body));
    },
  };
  return ws as unknown as WebSocket & { sent: unknown[] };
}

const dummyDeps: ChatRunDeps = {
  orchestrator: {} as never,
  toolRegistry: {} as never,
  toolExecutor: {} as never,
};

const usedSids: string[] = [];
function uniqueSid(): string {
  const sid = `loop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  usedSids.push(sid);
  return sid;
}

afterEach(async () => {
  vi.mocked(handleChatMessage).mockReset();
  vi.mocked(handleChatMessage).mockResolvedValue('model_done');
  for (const sid of usedSids.splice(0)) {
    clearRunningTurn(sid);
    sessionProcessing.delete(sid);
    await getTaskQueueManager(getSessionsDir()).clearSession(sid);
    await fs.unlink(`${getSessionsDir()}/${sid}.json`).catch(() => {});
  }
  clearBroadcastState();
});

describe('chat-ws-loop', () => {
  it('queuedTaskToPending：implicit + messageId 跳过重复 append', () => {
    const ws = fakeWs();
    const pending = queuedTaskToPending({
      id: 't1',
      text: 'hello',
      messageId: 'm1',
      source: 'implicit',
      enqueuedAt: Date.now(),
    }, ws);
    expect(pending.skipUserMessageAppend).toBe(true);
    expect(queuedTaskToPending({
      id: 't2',
      text: 'hello',
      source: 'explicit',
      enqueuedAt: Date.now(),
    }, ws).skipUserMessageAppend).toBe(false);
    expect(queuedTaskToPending({
      id: 't3',
      text: 'hello',
      source: 'implicit',
      enqueuedAt: Date.now(),
      reasoningEffort: 'high',
    }, ws).reasoningEffort).toBe('high');
  });

  it('queuedTaskToPending：continuation 续跑不产生用户气泡', () => {
    const pending = queuedTaskToPending({
      id: 'c1', text: '[System] wake', source: 'implicit', continuation: true, enqueuedAt: Date.now(),
    }, fakeWs());
    expect(pending).toMatchObject({ continuation: true, skipUserMessageAppend: true });
  });

  it('定时任务轮次无人值守，续跑沿用，用户亲自发消息后退出', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    const seen: boolean[] = [];
    vi.mocked(handleChatMessage).mockImplementation(async () => {
      seen.push(isSessionUnattended(sid));
      return 'user_abort';
    });
    const base = { images: [], referencePaths: [], source: 'implicit' as const, ws };
    try {
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'tick', scheduledTaskId: 'task-x' });
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'wake', continuation: true });
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'hi', source: 'explicit' });
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'wake', continuation: true });
      expect(seen).toEqual([true, true, false, false]);
    } finally {
      setSessionUnattended(sid, false);
    }
  });

  it('会话 busy 时 enqueue 只入队不 kickoff', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    ensureRunningTurn(sid);
    await enqueueAndMaybeKickoff(dummyDeps, sid, ws, {
      text: 'queued while busy',
      source: 'implicit',
      messageId: 'm-busy',
    });
    const items = await getTaskQueueManager(getSessionsDir()).list(sid);
    expect(items).toHaveLength(1);
    expect(items[0].text).toBe('queued while busy');
    expect(handleChatMessage).not.toHaveBeenCalled();
  });

  it('persistImplicitQueuedUserMessage 只处理 implicit+messageId', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    await persistImplicitQueuedUserMessage(sid, ws, {
      text: 'no-id',
      source: 'implicit',
    });
    await persistImplicitQueuedUserMessage(sid, ws, {
      text: 'explicit',
      source: 'explicit',
      messageId: 'm-ex',
    });
    expect(ws.sent.some((m) => (m as { type?: string }).type === 'user_message_appended')).toBe(false);
  });

  it('persistImplicitQueuedUserMessage 对 implicit+messageId 落盘并广播', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    await persistImplicitQueuedUserMessage(sid, ws, {
      text: 'hello queued',
      source: 'implicit',
      messageId: 'm-ok',
    });
    const appended = ws.sent.find((m) => (m as { type?: string }).type === 'user_message_appended') as {
      message: { content: string; id: string };
    };
    expect(appended.message.id).toBe('m-ok');
    expect(appended.message.content).toContain('hello queued');
  });

  it('空闲 enqueue 会 kickoff 并消耗队列', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    addChatClient(ws);
    await enqueueAndMaybeKickoff(dummyDeps, sid, ws, {
      text: 'go now',
      source: 'implicit',
      messageId: 'm-go',
    });
    await vi.waitFor(() => {
      expect(handleChatMessage).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(async () => {
      expect(await getTaskQueueManager(getSessionsDir()).list(sid)).toHaveLength(0);
    });
    await vi.waitFor(() => {
      expect(sessionProcessing.has(sid)).toBe(false);
    });
    const runStates = ws.sent.filter((m) => (m as { type?: string }).type === 'session_run_state') as Array<{
      phase: string;
      sessionId: string;
    }>;
    expect(runStates[0]).toMatchObject({ sessionId: sid, phase: 'running' });
    expect(runStates[runStates.length - 1]).toMatchObject({ phase: 'done' });
  });

  it('kickoff 把 reasoningEffort 传给 handleChatMessage', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    addChatClient(ws);
    await enqueueAndMaybeKickoff(dummyDeps, sid, ws, {
      text: 'go now',
      source: 'implicit',
      messageId: 'm-effort',
      reasoningEffort: 'low',
    });
    await vi.waitFor(() => {
      expect(handleChatMessage).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(handleChatMessage).mock.calls[0]?.[0]).toMatchObject({
      reasoningEffort: 'low',
    });
    await vi.waitFor(() => {
      expect(sessionProcessing.has(sid)).toBe(false);
    });
  });

  it('model_done 会继续执行队列中下一项', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    addChatClient(ws);
    await getTaskQueueManager(getSessionsDir()).enqueue(sid, {
      text: 'second',
      source: 'explicit',
    });
    await runSessionMessageLoop(dummyDeps, sid, ws, {
      content: 'first',
      images: [],
      referencePaths: [],
      source: 'implicit',
      ws,
    });
    expect(handleChatMessage).toHaveBeenCalledTimes(2);
    expect(await getTaskQueueManager(getSessionsDir()).list(sid)).toHaveLength(0);
    expect(ws.sent.some((m) =>
      (m as { type?: string }).type === 'info'
      && String((m as { message?: string }).message).includes('正在执行排队任务'),
    )).toBe(true);
    const phases = ws.sent
      .filter((m) => (m as { type?: string }).type === 'session_run_state')
      .map((m) => (m as { phase: string }).phase);
    expect(phases.filter((p) => p === 'done')).toHaveLength(1);
    expect(phases[phases.length - 1]).toBe('done');
    expect(phases.includes('running')).toBe(true);
    expect(phases.includes('error')).toBe(false);
  });

  it('验收命令失败仍接力队列，但先发布 error 而不是 done', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    addChatClient(ws);
    vi.mocked(handleChatMessage).mockImplementation(async (input) => {
      if (input.message === 'first') {
        input.onStopped?.({
          stopReason: 'model_done',
          completionStatus: 'failed',
          completionReason: 'verification_failed',
        });
        return 'model_done';
      }
      input.onStopped?.({
        stopReason: 'model_done',
        completionStatus: 'completed',
        completionReason: 'verification_passed',
      });
      return 'model_done';
    });
    await getTaskQueueManager(getSessionsDir()).enqueue(sid, {
      text: 'second',
      source: 'explicit',
    });
    await runSessionMessageLoop(dummyDeps, sid, ws, {
      content: 'first',
      images: [],
      referencePaths: [],
      source: 'implicit',
      ws,
    });
    expect(handleChatMessage).toHaveBeenCalledTimes(2);
    expect(await getTaskQueueManager(getSessionsDir()).list(sid)).toHaveLength(0);
    const runStates = ws.sent.filter((m) => (m as { type?: string }).type === 'session_run_state') as Array<{
      phase: string;
      stopReason?: string;
      completionReason?: string;
    }>;
    const errorState = runStates.find((row) => row.phase === 'error');
    expect(errorState).toMatchObject({
      phase: 'error',
      stopReason: 'model_done',
      completionReason: 'verification_failed',
    });
    expect(runStates[runStates.length - 1]?.phase).toBe('done');
    const errorAt = runStates.findIndex((row) => row.phase === 'error');
    const lastRunning = runStates.map((row) => row.phase).lastIndexOf('running');
    expect(errorAt).toBeGreaterThanOrEqual(0);
    expect(lastRunning).toBeGreaterThan(errorAt);
  });

  it('非 model_done 停止循环并保留剩余队列', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    vi.mocked(handleChatMessage).mockResolvedValue('user_abort');
    await getTaskQueueManager(getSessionsDir()).enqueue(sid, {
      text: 'second',
      source: 'explicit',
    });
    await runSessionMessageLoop(dummyDeps, sid, ws, {
      content: 'first',
      images: [],
      referencePaths: [],
      source: 'implicit',
      ws,
    });
    expect(handleChatMessage).toHaveBeenCalledTimes(1);
    const leftover = await getTaskQueueManager(getSessionsDir()).list(sid);
    expect(leftover).toHaveLength(1);
    expect(leftover[0].text).toBe('second');
  });

  it.each(['completion_paused', 'completion_failed'] as const)(
    '%s 视为本轮已收口，继续执行队列中下一项',
    async (firstStop) => {
      const sid = uniqueSid();
      const ws = fakeWs();
      subscribeWsToSession(ws, sid);
      addChatClient(ws);
      vi.mocked(handleChatMessage)
        .mockResolvedValueOnce(firstStop)
        .mockResolvedValueOnce('model_done');
      await getTaskQueueManager(getSessionsDir()).enqueue(sid, {
        text: 'second',
        source: 'explicit',
      });
      await runSessionMessageLoop(dummyDeps, sid, ws, {
        content: 'first',
        images: [],
        referencePaths: [],
        source: 'implicit',
        ws,
      });
      expect(handleChatMessage).toHaveBeenCalledTimes(2);
      expect(vi.mocked(handleChatMessage).mock.calls[1]?.[0]).toMatchObject({
        message: 'second',
      });
      expect(await getTaskQueueManager(getSessionsDir()).list(sid)).toHaveLength(0);
      expect(ws.sent.some((m) =>
        (m as { type?: string }).type === 'info'
        && String((m as { message?: string }).message).includes('正在执行排队任务'),
      )).toBe(true);
    },
  );

  it.each(['user_checkpoint', 'circuit_breaker'] as const)(
    '%s 不自动接力，保留剩余队列',
    async (firstStop) => {
      const sid = uniqueSid();
      const ws = fakeWs();
      subscribeWsToSession(ws, sid);
      vi.mocked(handleChatMessage).mockResolvedValue(firstStop);
      await getTaskQueueManager(getSessionsDir()).enqueue(sid, {
        text: 'second',
        source: 'explicit',
      });
      await runSessionMessageLoop(dummyDeps, sid, ws, {
        content: 'first',
        images: [],
        referencePaths: [],
        source: 'implicit',
        ws,
      });
      expect(handleChatMessage).toHaveBeenCalledTimes(1);
      const leftover = await getTaskQueueManager(getSessionsDir()).list(sid);
      expect(leftover).toHaveLength(1);
      expect(leftover[0].text).toBe('second');
    },
  );

  it('completion_paused 且队列为空时发布 done 而不是 error', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    addChatClient(ws);
    vi.mocked(handleChatMessage).mockResolvedValue('completion_paused');
    await runSessionMessageLoop(dummyDeps, sid, ws, {
      content: 'first',
      images: [],
      referencePaths: [],
      source: 'implicit',
      ws,
    });
    const phases = ws.sent
      .filter((m) => (m as { type?: string }).type === 'session_run_state')
      .map((m) => (m as { phase: string }).phase);
    expect(phases[phases.length - 1]).toBe('done');
    expect(phases.includes('error')).toBe(false);
  });

  it('本轮执行期间入队的最后一项会在循环结束后 kickoff', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    addChatClient(ws);
    const tq = getTaskQueueManager(getSessionsDir());
    vi.mocked(handleChatMessage).mockImplementation(async (input) => {
      if (input.message === 'first') {
        await tq.enqueue(sid, {
          text: 'last-stuck',
          source: 'implicit',
          messageId: 'm-last',
        });
      }
      return 'model_done';
    });

    await enqueueAndMaybeKickoff(dummyDeps, sid, ws, {
      text: 'first',
      source: 'implicit',
      messageId: 'm-first',
    });
    await vi.waitFor(() => {
      expect(handleChatMessage).toHaveBeenCalledTimes(2);
    });
    expect(vi.mocked(handleChatMessage).mock.calls[1]?.[0]).toMatchObject({
      message: 'last-stuck',
    });
    await vi.waitFor(async () => {
      expect(await tq.list(sid)).toHaveLength(0);
    });
    await vi.waitFor(() => {
      expect(sessionProcessing.has(sid)).toBe(false);
    });
  });

  it('空闲时并发入队只 kickoff 一次并吃完队列', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    addChatClient(ws);
    let releaseFirst!: () => void;
    const firstTurn = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let started = 0;
    vi.mocked(handleChatMessage).mockImplementation(async () => {
      started += 1;
      if (started === 1) await firstTurn;
      return 'model_done';
    });

    await Promise.all([
      enqueueAndMaybeKickoff(dummyDeps, sid, ws, { text: 'A', source: 'implicit', messageId: 'm-a' }),
      enqueueAndMaybeKickoff(dummyDeps, sid, ws, { text: 'B', source: 'implicit', messageId: 'm-b' }),
      enqueueAndMaybeKickoff(dummyDeps, sid, ws, { text: 'C', source: 'implicit', messageId: 'm-c' }),
      enqueueAndMaybeKickoff(dummyDeps, sid, ws, { text: 'D', source: 'implicit', messageId: 'm-d' }),
    ]);
    expect(started).toBe(1);

    releaseFirst();
    await vi.waitFor(() => {
      expect(handleChatMessage).toHaveBeenCalledTimes(4);
    });
    await vi.waitFor(async () => {
      expect(await getTaskQueueManager(getSessionsDir()).list(sid)).toHaveLength(0);
    });
    await vi.waitFor(() => {
      expect(sessionProcessing.has(sid)).toBe(false);
    });
  });

  describe('定时任务执行结果回写', () => {
    const results: ScheduledTaskResult[] = [];
    const base = { images: [], referencePaths: [], source: 'implicit' as const, scheduledTaskId: 'task-r' };

    beforeEach(() => {
      results.length = 0;
      registerScheduledTaskResultHandler((r) => { results.push(r); });
    });
    afterEach(() => {
      registerScheduledTaskResultHandler(null);
    });

    it('正常完成时回写成功，保留收尾门禁', async () => {
      const sid = uniqueSid();
      const ws = fakeWs();
      vi.mocked(handleChatMessage).mockImplementation(async (input) => {
        expect(input.skipCompletionGate).not.toBe(true);
        input.onFinalContent?.('已完成。');
        return 'model_done';
      });
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'tick', ws });
      expect(results).toEqual([{ taskId: 'task-r', success: true, error: null }]);
      setSessionUnattended(sid, false);
    });

    it('模型没有返回正文时回写失败', async () => {
      const sid = uniqueSid();
      const ws = fakeWs();
      vi.mocked(handleChatMessage).mockResolvedValue('model_done');
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'tick', ws });
      expect(results).toEqual([{ taskId: 'task-r', success: false, error: '执行失败（详情见任务会话）' }]);
      setSessionUnattended(sid, false);
    });

    it('LLM 出错时把本轮的错误文本写进失败原因', async () => {
      const sid = uniqueSid();
      const ws = fakeWs();
      vi.mocked(handleChatMessage).mockImplementation(async (input) => {
        input.onFinalContent?.('LLM 调用错误: OpenAI API Error [401]: invalid api key');
        return 'error';
      });
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'tick', ws });
      expect(results).toEqual([{
        taskId: 'task-r',
        success: false,
        error: '执行出错：LLM 调用错误: OpenAI API Error [401]: invalid api key',
      }]);
      setSessionUnattended(sid, false);
    });

    it('收尾门禁失败时不能凭模型回复回写成功', async () => {
      const sid = uniqueSid();
      const ws = fakeWs();
      vi.mocked(handleChatMessage).mockImplementation(async (input) => {
        input.onFinalContent?.('已完成。目标日期 2026-10-12，已写出总结文件。');
        return 'completion_failed';
      });
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'tick', ws });
      expect(results).toEqual([{ taskId: 'task-r', success: false, error: '收尾确认失败（详情见任务会话）' }]);
      setSessionUnattended(sid, false);
    });

    it('model_done 仍需校验 verification status', async () => {
      const sid = uniqueSid();
      const ws = fakeWs();
      vi.mocked(handleChatMessage).mockImplementation(async input => {
        input.onFinalContent?.('已完成');
        input.onStopped?.({ completionStatus: 'completed_unverified', completionReason: 'verification_failed' });
        return 'model_done';
      });
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'tick', ws });
      expect(results).toEqual([{ taskId: 'task-r', success: false, error: '未通过验收：verification_failed' }]);
      setSessionUnattended(sid, false);
    });

    it('等待人工接管（user_checkpoint）也回写为失败，不会一直显示执行中', async () => {
      const sid = uniqueSid();
      const ws = fakeWs();
      vi.mocked(handleChatMessage).mockResolvedValue('user_checkpoint');
      await runSessionMessageLoop(dummyDeps, sid, ws, { ...base, content: 'tick', ws });
      expect(results).toEqual([{ taskId: 'task-r', success: false, error: '等待人工确认（详情见任务会话）' }]);
      setSessionUnattended(sid, false);
    });
  });

  it('handleChatMessage 抛错时广播 error 并结束循环', async () => {
    const sid = uniqueSid();
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    vi.mocked(handleChatMessage).mockRejectedValue(new Error('boom'));
    await getTaskQueueManager(getSessionsDir()).enqueue(sid, {
      text: 'second',
      source: 'explicit',
    });
    await runSessionMessageLoop(dummyDeps, sid, ws, {
      content: 'first',
      images: [],
      referencePaths: [],
      source: 'implicit',
      ws,
    });
    expect(handleChatMessage).toHaveBeenCalledTimes(1);
    expect(ws.sent.some((m) => (m as { type?: string }).type === 'error')).toBe(true);
    expect(await getTaskQueueManager(getSessionsDir()).list(sid)).toHaveLength(1);
    expect(sessionProcessing.has(sid)).toBe(false);
  });
});
