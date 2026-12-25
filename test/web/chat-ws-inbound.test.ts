import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createInboundMessageHandler } from '../../src/web/chat-ws-inbound.js';
import { deliveryServerId } from '../../src/web/chat-delivery.js';
import { subscribeWsToSession, clearBroadcastState, getSubscribedSessionId, addChatClient } from '../../src/web/chat-ws-broadcast.js';
import {
  getSessionFile,
  getSessionsDir,
  sessionAbortControllers,
  sessionProcessing,
  setActiveSessionId,
  getActiveSessionId,
  getCachedMessages,
  setCachedMessages,
  setSessionRunPhase,
  getSessionRunPhase,
} from '../../src/web/chat-ws-runtime.js';
import {
  ensureRunningTurn,
  clearRunningTurn,
  getRunningTurn,
} from '../../src/web/chat-ws-running-turn.js';
import { createToolConfirmHandler, handleConfirmReply } from '../../src/web/chat-ws-confirm.js';
import { PENDING_NOTE_USAGE_MESSAGE } from '../../src/session/pending-note.js';
import { resetAgentModeStoreForTests } from '../../src/session/agent-mode-store.js';
import { ensureDefaultPlanAgent } from '../../src/agents/agent-store.js';
import { getTaskQueueManager } from '../../src/session/task-queue.js';
import {
  enqueueAndMaybeKickoff,
  persistImplicitQueuedUserMessage,
  runSessionMessageLoop,
} from '../../src/web/chat-ws-loop.js';

vi.mock('../../src/web/chat-ws-loop.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/web/chat-ws-loop.js')>();
  return {
    ...actual,
    enqueueAndMaybeKickoff: vi.fn(async () => {}),
    persistImplicitQueuedUserMessage: vi.fn(async () => {}),
    runSessionMessageLoop: vi.fn(async () => {}),
  };
});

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

const dummyDeps = {
  orchestrator: {} as never,
  toolRegistry: {} as never,
  toolExecutor: {} as never,
};

const usedSids: string[] = [];
function uniqueSid(prefix: string): string {
  const sid = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  usedSids.push(sid);
  return sid;
}

afterEach(async () => {
  clearBroadcastState();
  vi.mocked(enqueueAndMaybeKickoff).mockClear();
  vi.mocked(persistImplicitQueuedUserMessage).mockClear();
  vi.mocked(runSessionMessageLoop).mockClear();
  for (const sid of usedSids.splice(0)) {
    clearRunningTurn(sid);
    sessionProcessing.delete(sid);
    sessionAbortControllers.delete(sid);
    setSessionRunPhase(sid, 'idle');
    await fs.unlink(getSessionFile(sid)).catch(() => {});
    await fs.unlink(getSessionFile(sid).replace(/\.json$/, '.structured.json')).catch(() => {});
    await fs.unlink(getSessionFile(sid).replace(/\.json$/, '.agent-mode.json')).catch(() => {});
    resetAgentModeStoreForTests();
    await getTaskQueueManager(getSessionsDir()).clearSession(sid).catch(() => {});
  }
});

describe('chat-ws-inbound', () => {
  it('停止时不会在回执文件创建后又开始执行尚未分发的消息', async () => {
    const ws = fakeWs();
    const sessionId = uniqueSid('stop-before-route');
    subscribeWsToSession(ws, sessionId);
    const handle = createInboundMessageHandler(dummyDeps);
    const send = (deliveryId: string) => handle(ws, Buffer.from(JSON.stringify({
      type: 'message', sessionId, content: 'hello', serverId: deliveryServerId, deliveryId,
    })));
    const id = '8bd34a43-df5f-4ef0-ad86-27e94a37f749';
    const pending = send(id);
    await handle(ws, Buffer.from('{"type":"stop"}'));
    await pending;
    await send(id);
    expect(enqueueAndMaybeKickoff).not.toHaveBeenCalled();
    expect(ws.sent.at(-1)).toMatchObject({ type: 'delivery_ack', state: 'uncertain' });
    await send('8bd34a43-df5f-4ef0-ad86-27e94a37f750');
    expect(enqueueAndMaybeKickoff).toHaveBeenCalledTimes(1);
  });

  it('confirms a retried message once and refuses a different subscription', async () => {
    const ws = fakeWs();
    const sid = uniqueSid('receipt');
    subscribeWsToSession(ws, sid);
    const handle = createInboundMessageHandler(dummyDeps);
    const msg = { type: 'message', sessionId: sid, content: 'hello', serverId: deliveryServerId,
      deliveryId: '8bd34a43-df5f-4ef0-ad86-27e94a37f748' };
    const submit = () => handle(ws, Buffer.from(JSON.stringify(msg)));
    await Promise.all([submit(),submit()]);
    expect(enqueueAndMaybeKickoff).toHaveBeenCalledTimes(1);
    expect(ws.sent.filter((row:any) => row.type === 'delivery_ack' && row.state === 'accepted')).toHaveLength(2);
    subscribeWsToSession(ws, uniqueSid('other'));
    await submit();
    expect(ws.sent.at(-1)).toMatchObject({type:'delivery_ack', state:'session_changed'});
    expect(enqueueAndMaybeKickoff).toHaveBeenCalledTimes(1);
  });
  it('ping → pong', async () => {
    const ws = fakeWs();
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'ping' })));
    expect(ws.sent).toEqual([{ type: 'pong' }]);
  });

  it('非法 JSON → 消息格式错误', async () => {
    const ws = fakeWs();
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from('not-json'));
    expect(ws.sent).toEqual([{ type: 'error', message: '消息格式错误' }]);
  });

  it('未知 type 不回包', async () => {
    const ws = fakeWs();
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'not_a_real_type' })));
    expect(ws.sent).toEqual([]);
  });

  it('空 message 不入队', async () => {
    const ws = fakeWs();
    subscribeWsToSession(ws, uniqueSid('inbound-empty'));
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '   ' })));
    expect(ws.sent).toEqual([]);
    expect(enqueueAndMaybeKickoff).not.toHaveBeenCalled();
  });

  it('只发 /plan 不启动回合，并收回 Stop 状态', async () => {
    const agentsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-plan-agent-'));
    process.env.ICE_AGENTS_DIR = agentsDir;
    await ensureDefaultPlanAgent(agentsDir);
    const ws = fakeWs();
    subscribeWsToSession(ws, uniqueSid('inbound-plan'));
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '/plan' })));
    expect(enqueueAndMaybeKickoff).not.toHaveBeenCalled();
    expect(ws.sent.some((row) => (row as { type?: string }).type === 'agent_mode_entered')).toBe(true);
    expect(ws.sent.some((row) => {
      const msg = row as { type?: string; status?: string };
      return msg.type === 'status' && msg.status === 'idle';
    })).toBe(true);
    delete process.env.ICE_AGENTS_DIR;
    await fs.rm(agentsDir, { recursive: true, force: true });
  });

  it('/plan 带提示词仍进入回合，不提前发 idle', async () => {
    const agentsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-plan-agent-'));
    process.env.ICE_AGENTS_DIR = agentsDir;
    await ensureDefaultPlanAgent(agentsDir);
    const ws = fakeWs();
    subscribeWsToSession(ws, uniqueSid('inbound-plan-prompt'));
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '/plan 写一份方案' })));
    expect(enqueueAndMaybeKickoff).toHaveBeenCalledTimes(1);
    expect(ws.sent.some((row) => {
      const msg = row as { type?: string; status?: string };
      return msg.type === 'status' && msg.status === 'idle';
    })).toBe(false);
    delete process.env.ICE_AGENTS_DIR;
    await fs.rm(agentsDir, { recursive: true, force: true });
  });

  it('/next 无正文返回用法', async () => {
    const ws = fakeWs();
    subscribeWsToSession(ws, uniqueSid('inbound-next'));
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '/next' })));
    expect(ws.sent[0]).toMatchObject({ type: 'info', message: '用法: /next <任务描述>' });
    expect(enqueueAndMaybeKickoff).not.toHaveBeenCalled();
  });

  it('/also 无运行中任务被拒绝', async () => {
    const sid = uniqueSid('inbound-also-idle');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '/also 补充约束' })));
    expect(ws.sent[0]).toMatchObject({
      type: 'also_rejected',
      sessionId: sid,
    });
  });

  it('getRunningTurn 在 also 拒绝路径不会被误创建', async () => {
    const sid = uniqueSid('inbound-also-no-create');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    expect(getRunningTurn(sid)).toBeUndefined();
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '/also x' })));
    expect(getRunningTurn(sid)).toBeUndefined();
  });

  it('/also 无文本返回用法', async () => {
    const ws = fakeWs();
    subscribeWsToSession(ws, uniqueSid('inbound-also-usage'));
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '/also' })));
    expect(ws.sent[0]).toMatchObject({ type: 'info', message: PENDING_NOTE_USAGE_MESSAGE });
  });

  it('/also 在运行中任务上广播 also_note_appended', async () => {
    const sid = uniqueSid('inbound-also-run');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    ensureRunningTurn(sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '/also 用 pnpm' })));
    const note = ws.sent.find((m) => (m as { type?: string }).type === 'also_note_appended') as {
      message: { content: string; alsoNote?: boolean };
    };
    expect(note.message.content).toBe('用 pnpm');
    expect(note.message.alsoNote).toBe(true);
  });

  it('~open 在 processing 时拒绝', async () => {
    const sid = uniqueSid('inbound-open-busy');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    sessionProcessing.add(sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '~open' })));
    expect(ws.sent[0]).toMatchObject({ type: 'info', message: '当前有任务进行中，请稍后再试 /open' });
    expect(runSessionMessageLoop).not.toHaveBeenCalled();
  });

  it('~open 空闲时走 runSessionMessageLoop 不入队', async () => {
    const sid = uniqueSid('inbound-open-idle');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '~open' })));
    expect(runSessionMessageLoop).toHaveBeenCalledTimes(1);
    expect(enqueueAndMaybeKickoff).not.toHaveBeenCalled();
  });

  it('/open 空闲时走 runSessionMessageLoop 不入队', async () => {
    const sid = uniqueSid('inbound-slash-open-idle');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'message', content: '/open' })));
    expect(runSessionMessageLoop).toHaveBeenCalledTimes(1);
    expect(enqueueAndMaybeKickoff).not.toHaveBeenCalled();
  });

  it('普通 message 会 persist + enqueue', async () => {
    const sid = uniqueSid('inbound-msg');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({
      type: 'message',
      content: 'hello world',
      messageId: '550e8400-e29b-41d4-a716-446655440000',
    })));
    expect(persistImplicitQueuedUserMessage).toHaveBeenCalledTimes(1);
    expect(enqueueAndMaybeKickoff).toHaveBeenCalledTimes(1);
    const enqueueArgs = vi.mocked(enqueueAndMaybeKickoff).mock.calls[0];
    expect(enqueueArgs[1]).toBe(sid);
    expect(enqueueArgs[3]).toMatchObject({
      text: 'hello world',
      source: 'implicit',
      messageId: '550e8400-e29b-41d4-a716-446655440000',
    });
  });

  it('普通 message 会把合法 reasoningEffort 带入队列', async () => {
    const sid = uniqueSid('inbound-effort');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({
      type: 'message',
      content: 'think hard',
      reasoningEffort: 'xhigh',
    })));
    expect(vi.mocked(enqueueAndMaybeKickoff).mock.calls[0]?.[3]).toMatchObject({
      text: 'think hard',
      reasoningEffort: 'xhigh',
    });
  });

  it('非法 reasoningEffort 不会写入队列', async () => {
    const sid = uniqueSid('inbound-effort-bad');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({
      type: 'message',
      content: 'hello',
      reasoningEffort: '!!!',
    })));
    const task = vi.mocked(enqueueAndMaybeKickoff).mock.calls[0]?.[3] as { reasoningEffort?: string };
    expect(task.reasoningEffort).toBeUndefined();
  });

  it('显式 /next 按当前订阅 sid 入队', async () => {
    const sid = uniqueSid('inbound-explicit-next');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({
      type: 'message',
      content: '/next 修登录页',
      source: 'explicit',
      command: 'next',
    })));
    expect(enqueueAndMaybeKickoff).toHaveBeenCalledTimes(1);
    const enqueueArgs = vi.mocked(enqueueAndMaybeKickoff).mock.calls[0];
    expect(enqueueArgs[1]).toBe(sid);
    expect(enqueueArgs[3]).toMatchObject({
      text: '修登录页',
      source: 'implicit',
    });
  });

  it('stop 会 abort 当前会话 harness', async () => {
    const sid = uniqueSid('inbound-stop');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const ctrl = new AbortController();
    sessionAbortControllers.set(sid, ctrl);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'stop' })));
    expect(ctrl.signal.aborted).toBe(true);
    expect(sessionAbortControllers.has(sid)).toBe(true);
  });

  it('switch_session 目标等于当前订阅时直接 ok', async () => {
    const ws = fakeWs();
    const sid = uniqueSid('inbound-switch-same');
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({
      type: 'switch_session',
      sessionId: sid,
    })));
    expect(ws.sent[0]).toMatchObject({ type: 'session_switched', ok: true, sessionId: sid });
    expect(sessionAbortControllers.has(sid)).toBe(false);
  });

  it('switch_session 空 sessionId 视为当前会话', async () => {
    const ws = fakeWs();
    const sid = uniqueSid('inbound-switch-empty');
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'switch_session', sessionId: '' })));
    expect(ws.sent[0]).toMatchObject({ type: 'session_switched', ok: true, sessionId: sid });
  });

  it('switch_session 切走不 abort leaving 会话', async () => {
    const leaving = uniqueSid('inbound-leave');
    const target = uniqueSid('inbound-target');
    const ws = fakeWs();
    subscribeWsToSession(ws, leaving);
    sessionProcessing.add(leaving);
    const ctrl = new AbortController();
    sessionAbortControllers.set(leaving, ctrl);
    const prevFocused = getActiveSessionId();
    const handler = createInboundMessageHandler(dummyDeps);
    try {
      await handler(ws, Buffer.from(JSON.stringify({ type: 'switch_session', sessionId: target })));
      expect(ctrl.signal.aborted).toBe(false);
      expect(sessionAbortControllers.get(leaving)).toBe(ctrl);
      const switched = ws.sent.find((m) =>
        (m as { type?: string; ok?: boolean }).type === 'session_switched'
        && (m as { ok?: boolean }).ok === true,
      ) as { sessionId: string; canRestore?: boolean };
      expect(switched.sessionId).toBe(target);
      expect(typeof switched.canRestore).toBe('boolean');
    } finally {
      setActiveSessionId(prevFocused);
    }
  });

  it('serializes rapid switches without replacing live messages with a stale disk snapshot', async () => {
    const previous = getActiveSessionId();
    const first = uniqueSid('first');
    const second = uniqueSid('last');
    const ws = fakeWs();
    subscribeWsToSession(ws,uniqueSid('start'));
    const handler = createInboundMessageHandler(dummyDeps);
    const go = (sessionId:string) => handler(ws,Buffer.from(JSON.stringify({type:'switch_session',sessionId})));
    try {
      setCachedMessages(second,[{role:'user',content:'newer than disk'}]);
      await Promise.all([go(first),go(second)]);
      expect(getSubscribedSessionId(ws)).toBe(second);
      expect(getCachedMessages(second)?.[0]?.content).toBe('newer than disk');
      await go('../bad');
      expect(ws.sent.at(-1)).toMatchObject({ok:false,reason:'invalid_session'});
      expect(getSubscribedSessionId(ws)).toBe(second);
    } finally {
      setActiveSessionId(previous);
    }
  });

  it('switch_session 幂等看订阅 id，不看进程级 activeSessionId', async () => {
    const leaving = uniqueSid('inbound-sub');
    const focused = uniqueSid('inbound-focused');
    const target = uniqueSid('inbound-goto');
    const ws = fakeWs();
    subscribeWsToSession(ws, leaving);
    const prevFocused = getActiveSessionId();
    setActiveSessionId(focused);
    try {
      const handler = createInboundMessageHandler(dummyDeps);
      await handler(ws, Buffer.from(JSON.stringify({ type: 'switch_session', sessionId: target })));
      expect(getSubscribedSessionId(ws)).toBe(target);
      expect(ws.sent.some((m) =>
        (m as { type?: string; ok?: boolean }).type === 'session_switched'
        && (m as { ok?: boolean }).ok === true,
      )).toBe(true);
    } finally {
      setActiveSessionId(prevFocused);
    }
  });

  it('restore_runtime / delete_user_message 缺少 messageId', async () => {
    const ws = fakeWs();
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'restore_runtime' })));
    await handler(ws, Buffer.from(JSON.stringify({ type: 'delete_user_message' })));
    expect(ws.sent[0]).toMatchObject({ type: 'restore_failed', error: '缺少 messageId。' });
    expect(ws.sent[1]).toMatchObject({ type: 'delete_message_failed', error: '缺少 messageId。' });
  });

  it('bg_task_stop 缺少 taskId', async () => {
    const ws = fakeWs();
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'bg_task_stop' })));
    expect(ws.sent[0]).toMatchObject({ type: 'bg_task_stop_result', ok: false, error: 'missing taskId' });
  });

  it('restore_runtime 在运行中被拒绝', async () => {
    const sid = uniqueSid('inbound-restore-busy');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    ensureRunningTurn(sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({
      type: 'restore_runtime',
      messageId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    })));
    expect(ws.sent[0]).toMatchObject({
      type: 'restore_failed',
      error: '运行中，请等待当前任务完成后再回滚。',
    });
  });

  it('delete_user_message 在运行中被拒绝', async () => {
    const sid = uniqueSid('inbound-del-busy');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    ensureRunningTurn(sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({
      type: 'delete_user_message',
      messageId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    })));
    expect(ws.sent[0]).toMatchObject({
      type: 'delete_message_failed',
      error: '运行中，请等待当前任务完成后再删除。',
    });
  });

  it('confirm_reply 走 first-win 并广播 confirm_resolved', async () => {
    const sid = uniqueSid('inbound-confirm');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const pending = createToolConfirmHandler(sid)('fs_operation', { path: '/tmp' });
    const confirmEvt = ws.sent.find((m) => (m as { type?: string }).type === 'confirm') as { confirmId: string };
    expect(confirmEvt.confirmId).toBeTruthy();
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({
      type: 'confirm_reply',
      confirmId: confirmEvt.confirmId,
      approved: true,
    })));
    await expect(pending).resolves.toBe(true);
    expect(ws.sent.some((m) => (m as { type?: string }).type === 'confirm_resolved')).toBe(true);
    handleConfirmReply(confirmEvt.confirmId, false, sid);
  });

  it('clear_session 回 session_cleared', async () => {
    const sid = uniqueSid('inbound-clear');
    const ws = fakeWs();
    subscribeWsToSession(ws, sid);
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'clear_session' })));
    expect(ws.sent[0]).toMatchObject({ type: 'session_cleared', ok: true, sessionId: sid, bgTasks: [] });
  });

  it('ack_session_run 将 done 广播为 idle，全员可见', async () => {
    const sid = uniqueSid('inbound-ack-done');
    const ws = fakeWs();
    const watcher = fakeWs();
    subscribeWsToSession(ws, sid);
    addChatClient(watcher);
    setSessionRunPhase(sid, 'done');
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'ack_session_run', sessionId: sid })));
    expect(getSessionRunPhase(sid)).toBe('idle');
    expect(watcher.sent.some((m) => {
      const row = m as { type?: string; sessionId?: string; phase?: string };
      return row.type === 'session_run_state' && row.sessionId === sid && row.phase === 'idle';
    })).toBe(true);
  });

  it('ack_session_run 不能清 running，也不能清未订阅会话', async () => {
    const a = uniqueSid('inbound-ack-run');
    const b = uniqueSid('inbound-ack-other');
    const ws = fakeWs();
    subscribeWsToSession(ws, a);
    setSessionRunPhase(a, 'running');
    setSessionRunPhase(b, 'error');
    const handler = createInboundMessageHandler(dummyDeps);
    await handler(ws, Buffer.from(JSON.stringify({ type: 'ack_session_run', sessionId: a })));
    expect(getSessionRunPhase(a)).toBe('running');
    await handler(ws, Buffer.from(JSON.stringify({ type: 'ack_session_run', sessionId: b })));
    expect(getSessionRunPhase(b)).toBe('error');
  });
});
