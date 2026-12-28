/**
 * chat-ws 入站路由器：消化全部 msg.type（含 message 内 /also /shell /next /open，以及用户 Agent 命令）。
 */

import path from 'path';
import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  parseNextCommand,
  parseAlsoCommand,
  parseShellCommand,
  PENDING_NOTE_USAGE_MESSAGE,
  queueAlsoNote,
  clearPendingNotesForSession,
} from '../session/pending-note.js';
import { getTaskQueueManager } from '../session/task-queue.js';
import { clearSessionBgTasks } from '../session/bg-tasks-store.js';
import { persistLastActiveSessionId } from './last-active-session.js';
import { updateSessionMetadataAfterMessageDelete } from './session-title.js';
import { writeStructuredMessagesFile } from './session-structured-io.js';
import { enqueueFileWrite, writeJsonArrayAtomic } from './session-json-file.js';
import { clearHarnessRuntimeState } from '../harness/harness-runtime-registry.js';
import { loadCheckpointMessageIds } from '../harness/intent-checkpoint-store.js';
import {
  getRuntimeRestoreCoordinator,
  RestoreFailedError,
  RestoreNotAllowedError,
} from '../harness/runtime-restore-coordinator.js';
import {
  deleteUserMessageConversation,
  DeleteMessageNotFoundError,
} from '../harness/conversation-delete.js';
import { canAcceptRuntimeRestore } from './session-runtime-busy.js';
import { resolveShellCollabActive } from '../session/shell-collab-store.js';
import { loadAgentModeForSession, getAgentModeState } from '../session/agent-mode-store.js';
import {
  stopAllShellWorkForSession,
  stopForegroundShellWorkForSession,
} from '../tools/session-shell-control.js';
import { isSafeSessionId } from './session-id-guard.js';
import { parseReasoningEffort } from '../llm/reasoning-effort.js';
import { parseClientMessageId, isOpenLegacyCommand } from './chat-ws-helpers.js';
import { DeliveryReceipts, deliveryServerId } from './chat-delivery.js';
import { handleBgTaskStop, rebindBgTaskPusher, unwireBgTasksDiskSync, buildBgTasksForSession } from './chat-ws-bg-tasks.js';
import {
  broadcastSessionRunState,
  broadcastSessionUpdated,
  broadcastToSession,
  getSubscribedSessionId,
  sendJSON,
  subscribeWsToSession,
} from './chat-ws-broadcast.js';
import { handleConfirmReply, replayPendingConfirmsToWs } from './chat-ws-confirm.js';
import { stopSessionAgent } from './chat-ws-agents.js';
import {
  appendMessages,
  broadcastHarnessState,
  buildConnectedPayloadExtras,
  buildEnqueueInput,
  flushStructuredMessagesNow,
  getOrLoadCachedMessages,
  cancelPendingStructuredSave,
} from './chat-ws-persist.js';
import { handleShellCollabRoute, queueShellCollabTransition, waitForShellCollabTransition } from './chat-ws-shell.js';
import {
  handleAgentModeRoute,
  handleAgentModeExit,
  matchAgentCommand,
  queueAgentModeTransition,
  waitForAgentModeTransition,
} from './chat-ws-agent.js';
import {
  clearRunningTurn,
  getRunningTurn,
  snapshotRunningTurn,
} from './chat-ws-running-turn.js';
import {
  DEFAULT_WORK_DIR,
  SESSIONS_DIR,
  abortSession,
  getActiveSessionId,
  getCachedMessages,
  isSessionProcessing,
  resolveSessionWorkspacePayload,
  sessionProcessing,
  setActiveSessionId,
  setCachedMessages,
  setSessionRunPhase,
  getSessionRunPhase,
} from './chat-ws-runtime.js';
import {
  enqueueAndMaybeKickoff,
  persistImplicitQueuedUserMessage,
  runSessionMessageLoop,
  type ChatRunDeps,
  type PendingChatMessage,
} from './chat-ws-loop.js';

const NEXT_USAGE_MESSAGE = '用法: /next <任务描述>';

export function createInboundMessageHandler(deps: ChatRunDeps) {
  const receipts = new DeliveryReceipts(SESSIONS_DIR);
  const switches = new WeakMap<WebSocket, Promise<void>>();
  return async function handleInboundMessage(ws: WebSocket, data: WebSocket.RawData): Promise<void> {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'switch_session') {
        // Serialize only subscription changes. Stop, ping and receipts must stay responsive.
        const previous = switches.get(ws) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(() => switchSubscription(ws, msg));
        switches.set(ws, next);
        try { await next; } finally { if (switches.get(ws) === next) switches.delete(ws); }
        return;
      }
      if (msg.deliveryId !== undefined) {
        const deliveryId = parseClientMessageId(msg.deliveryId);
        const sessionId = getSubscribedSessionId(ws);
        const ack = { type: 'delivery_ack', deliveryId, sessionId: msg.sessionId };
        if (!deliveryId || (msg.type !== 'delivery_check' &&
            (msg.type !== 'message' || msg.serverId !== deliveryServerId || (!msg.content && !msg.images?.length)))) {
          sendJSON(ws, { ...ack, state: 'rejected' });
          return;
        }
        if (!sessionId || msg.sessionId !== sessionId) {
          sendJSON(ws, { ...ack, state: 'session_changed' });
          return;
        }
        const state = msg.type === 'delivery_check'
          ? await receipts.lookup(sessionId, deliveryId, parseClientMessageId(msg.serverId) ?? '')
          : await receipts.accept(sessionId, deliveryId, data.toString(), () => dispatch(ws, msg, sessionId));
        sendJSON(ws, { ...ack, state });
        return;
      }
      await dispatch(ws, msg);
    } catch {
      sendJSON(ws, { type: 'error', message: '消息格式错误' });
    }
  };

  async function switchSubscription(ws: WebSocket, msg: { sessionId?: string }) {
    const targetId = String(msg.sessionId || '');
    const subscribedId = getSubscribedSessionId(ws);
    if (targetId && !isSafeSessionId(targetId)) {
      sendJSON(ws, {type:'session_switched', ok:false, reason:'invalid_session', targetId, sessionId:subscribedId});
      return;
    }
    if (!targetId || targetId === subscribedId) {
      sendJSON(ws, { type: 'session_switched', ok: true, sessionId: subscribedId || getActiveSessionId() });
      return;
    }
    const leavingSessionId = subscribedId;
    const prevFocused = getActiveSessionId();
    try {
      if (leavingSessionId) {
        await flushStructuredMessagesNow(leavingSessionId);
      }
    } catch (err) {
      console.error('[chat-ws] switch_session flush failed:', err);
      sendJSON(ws, {
        type: 'session_switched',
        ok: false,
        reason: 'flush_failed', targetId,
        sessionId: leavingSessionId || prevFocused,
      });
      return;
    }
    try {
      await getOrLoadCachedMessages(targetId);
      if (ws.readyState !== 1) return;
      try {
        await rebindBgTaskPusher(targetId);
      } catch (rebindErr) {
        console.warn('[chat-ws] switch_session rebind bg task failed:', rebindErr);
      }
      const workspace = await resolveSessionWorkspacePayload(targetId);
      const bgTasks = await buildBgTasksForSession(targetId);
      const shellCollabActive = await resolveShellCollabActive(targetId, SESSIONS_DIR);
      await loadAgentModeForSession(targetId, SESSIONS_DIR);
      const agentState = getAgentModeState(targetId);
      const agentMode = agentState?.active
        ? { id: agentState.agentId, name: agentState.name }
        : null;
      const runtimeExtras = await buildConnectedPayloadExtras(targetId);
      if (ws.readyState !== 1) return;
      const newRunningTurn = snapshotRunningTurn(targetId);
      subscribeWsToSession(ws, targetId);
      setActiveSessionId(targetId);
      void persistLastActiveSessionId(targetId);
      sendJSON(ws, {
        type: 'session_switched',
        ok: true,
        sessionId: targetId,
        shellCollabActive,
        agentMode,
        ...workspace,
        ...runtimeExtras,
        ...(newRunningTurn ? { runningTurn: newRunningTurn } : {}),
        bgTasks,
      });
      replayPendingConfirmsToWs(ws, targetId);
      console.log(`[chat-ws] 切换到会话 ${targetId}`);
    } catch (err) {
      console.error('[chat-ws] switch_session failed:', err);
      sendJSON(ws, {
        type: 'session_switched',
        ok: false,
        reason: 'switch_failed', targetId,
        sessionId: leavingSessionId || prevFocused,
      });
    }
    return;
  }

  async function dispatch(ws: WebSocket, msg: any, acceptedSession?: string): Promise<void> {
    if (msg.type === 'ping') {
      sendJSON(ws, { type: 'pong' });
      return;
    }

    if (msg.type === 'ack_session_run') {
      const sid = getSubscribedSessionId(ws);
      if (!sid) return;
      const target = typeof msg.sessionId === 'string' && msg.sessionId.trim()
        ? msg.sessionId.trim()
        : sid;
      if (target !== sid) return;
      const phase = getSessionRunPhase(target);
      if (phase !== 'done' && phase !== 'error') return;
      setSessionRunPhase(target, 'idle');
      broadcastSessionRunState({ type: 'session_run_state', sessionId: target, phase: 'idle' });
      return;
    }

    if (msg.type === 'clear_session') {
      const sid = getSubscribedSessionId(ws);
      if (!sid) {
        sendJSON(ws, { type: 'session_cleared', ok: false, error: '未订阅会话' });
        return;
      }
      try {
        receipts.cancelPending(sid);
        stopAllShellWorkForSession(sid, 'clear_session');
        abortSession(sid);
        sessionProcessing.delete(sid);
        setSessionRunPhase(sid, 'idle');
        broadcastSessionRunState({ type: 'session_run_state', sessionId: sid, phase: 'idle' });
        clearRunningTurn(sid);
        setCachedMessages(sid, []);
        await writeStructuredMessagesFile(SESSIONS_DIR, sid, [], { replaceCorrupt: true });
        const uiFile = path.join(SESSIONS_DIR, `${sid}.json`);
        await enqueueFileWrite(uiFile, () => writeJsonArrayAtomic(uiFile, [], { replaceCorrupt: true }));
        await getTaskQueueManager(SESSIONS_DIR).clearSession(sid);
        clearPendingNotesForSession(sid);
        await clearSessionBgTasks(SESSIONS_DIR, sid);
        unwireBgTasksDiskSync(sid);
        sendJSON(ws, { type: 'session_cleared', ok: true, sessionId: sid, bgTasks: [] });
      } catch (err) {
        console.error('[chat-ws] clear_session failed:', err);
        sendJSON(ws, {
          type: 'session_cleared',
          ok: false,
          sessionId: sid,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === 'confirm_reply') {
      const cid = typeof msg.confirmId === 'string' ? msg.confirmId : '';
      const subscribedSid = getSubscribedSessionId(ws);
      if (!subscribedSid) return;
      handleConfirmReply(cid, !!msg.approved, subscribedSid);
      return;
    }

    if (msg.type === 'agent_mode_exit') {
      const sid = getSubscribedSessionId(ws);
      if (!sid) {
        sendJSON(ws, { type: 'error', message: '未订阅会话' });
        return;
      }
      await queueAgentModeTransition(sid, async () => {
        await handleAgentModeExit(ws, sid, { persistUserMessage: false });
      });
      return;
    }

    if (msg.type === 'stop') {
      const sid = getSubscribedSessionId(ws);
      if (!sid) return;
      receipts.cancelPending(sid);
      stopForegroundShellWorkForSession(sid, 'chat stop');
      if (abortSession(sid)) {
        console.log(`[chat-ws] 用户请求中断任务 session=${sid}`);
      }
      return;
    }

    if (msg.type === 'agent_stop') {
      const sid = getSubscribedSessionId(ws);
      const agentId = typeof msg.agentId === 'string' ? msg.agentId.trim() : '';
      if (!sid || !agentId) {
        sendJSON(ws, { type: 'agent_stop_result', agentId, ok: false, error: '缺少 agentId 或未订阅会话' });
        return;
      }
      const ok = stopSessionAgent(sid, agentId);
      sendJSON(ws, {
        type: 'agent_stop_result',
        agentId,
        ok,
        ...(ok ? {} : { error: '该子 Agent 已结束或不在运行中' }),
      });
      return;
    }

    if (msg.type === 'bg_task_stop') {
      const taskId = typeof msg.taskId === 'string' ? msg.taskId.trim() : '';
      await handleBgTaskStop(ws, taskId);
      return;
    }

    if (msg.type === 'restore_runtime') {
      const messageId = typeof msg.messageId === 'string' ? msg.messageId.trim() : '';
      if (!messageId) {
        sendJSON(ws, { type: 'restore_failed', error: '缺少 messageId。' });
        return;
      }
      const sid = getSubscribedSessionId(ws);
      if (!sid) {
        sendJSON(ws, { type: 'restore_failed', error: '未订阅会话' });
        return;
      }
      if (!canAcceptRuntimeRestore(sid)) {
        sendJSON(ws, {
          type: 'restore_failed',
          error: '运行中，请等待当前任务完成后再回滚。',
        });
        return;
      }
      console.log(`[chat-ws] restore_runtime session=${sid} messageId=${messageId}`);
      try {
        cancelPendingStructuredSave(sid);
        const result = await getRuntimeRestoreCoordinator().restore({
          requireWriteReceipts: true,
          approvedReadOnly: Array.isArray(msg.approvedReadOnly)
            ? msg.approvedReadOnly.filter((file: unknown): file is string => typeof file === 'string')
            : [],
          sessionDir: SESSIONS_DIR,
          sessionId: sid,
          messageId,
          defaultWorkDir: DEFAULT_WORK_DIR,
          getStructuredMessages: () => getCachedMessages(sid),
          setStructuredMessages: (m) => setCachedMessages(sid, m),
        });
        const systemMsgId = randomUUID();
        await appendMessages([{
          role: 'system',
          content: result.systemEventContent,
          id: systemMsgId,
          sentAt: Date.now(),
        }], sid);
        broadcastToSession(sid, {
          type: 'runtime_restored',
          sessionId: sid,
          messageId,
          checkpointMessageIds: await loadCheckpointMessageIds(SESSIONS_DIR, sid),
          systemEvent: {
            id: systemMsgId,
            content: result.systemEventContent,
            sentAt: Date.now(),
          },
          userMessageTime: result.userMessageTime,
        });
        broadcastHarnessState(sid);
        broadcastSessionUpdated('runtime_restored', { sessionId: sid }, ws);
      } catch (err) {
        const message = err instanceof RestoreNotAllowedError || err instanceof RestoreFailedError
          ? err.message
          : '回滚失败，运行时状态未改变。';
        console.error('[chat-ws] restore_runtime failed:', err);
        sendJSON(ws, { type: 'restore_failed', error: message });
      }
      return;
    }

    if (msg.type === 'delete_user_message') {
      const messageId = typeof msg.messageId === 'string' ? msg.messageId.trim() : '';
      if (!messageId) {
        sendJSON(ws, { type: 'delete_message_failed', error: '缺少 messageId。' });
        return;
      }
      const sid = getSubscribedSessionId(ws);
      if (!sid) {
        sendJSON(ws, { type: 'delete_message_failed', error: '未订阅会话' });
        return;
      }
      if (!canAcceptRuntimeRestore(sid)) {
        sendJSON(ws, {
          type: 'delete_message_failed',
          error: '运行中，请等待当前任务完成后再删除。',
        });
        return;
      }
      try {
        cancelPendingStructuredSave(sid);
        const deletion = await deleteUserMessageConversation({
          sessionDir: SESSIONS_DIR,
          sessionId: sid,
          messageId,
          getStructuredMessages: () => getCachedMessages(sid),
          setStructuredMessages: (m) => setCachedMessages(sid, m),
        });
        clearHarnessRuntimeState(sid);
        let updatedTitle: string | null = null;
        try {
          updatedTitle = await updateSessionMetadataAfterMessageDelete(sid, {
            deletedPrompt: deletion.deletedUserContent,
            firstRemainingPrompt: deletion.firstRemainingUserContent,
            remainingUserCount: deletion.remainingUserCount,
          });
        } catch (metadataErr) {
          console.warn('[chat-ws] 删除后同步会话元数据失败:', metadataErr);
        }
        broadcastToSession(sid, {
          type: 'message_deleted',
          sessionId: sid,
          messageId,
          checkpointMessageIds: await loadCheckpointMessageIds(SESSIONS_DIR, sid),
        });
        broadcastHarnessState(sid);
        broadcastSessionUpdated(
          'message_deleted',
          updatedTitle ? { sessionId: sid, title: updatedTitle } : { sessionId: sid },
          ws,
        );
      } catch (err) {
        const message = err instanceof DeleteMessageNotFoundError
          ? err.message
          : '删除消息失败，请稍后重试。';
        console.error('[chat-ws] delete_user_message failed:', err);
        sendJSON(ws, {
          type: 'delete_message_failed',
          error: message,
          ...(err instanceof DeleteMessageNotFoundError ? { code: err.code } : {}),
        });
      }
      return;
    }

    if (msg.type === 'message' && (msg.content || (msg.images && msg.images.length > 0))) {
      const runSid = acceptedSession ?? getSubscribedSessionId(ws);
      if (!runSid) {
        sendJSON(ws, { type: 'error', message: '未订阅会话' });
        return;
      }
      const content = typeof msg.content === 'string' ? msg.content : '';
      const images = Array.isArray(msg.images) ? msg.images : [];
      const referencePaths = Array.isArray(msg.referencePaths)
        ? msg.referencePaths.filter((p: unknown): p is string => typeof p === 'string' && p.trim().length > 0)
        : [];
      const skills = Array.isArray(msg.skills)
        ? msg.skills.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
        : [];
      const messageId = parseClientMessageId(msg.messageId) ?? undefined;
      const queueInsertIndex = typeof msg.queueInsertIndex === 'number'
        ? msg.queueInsertIndex
        : undefined;
      const hasAttachments = images.length > 0;
      const reasoningEffort = parseReasoningEffort(msg.reasoningEffort);

      const alsoCmd = parseAlsoCommand(content);
      if (alsoCmd.matched) {
        if (!alsoCmd.text) {
          sendJSON(ws, { type: 'info', sessionId: runSid, message: PENDING_NOTE_USAGE_MESSAGE });
          return;
        }
        const runningTurn = getRunningTurn(runSid);
        if (!runningTurn) {
          sendJSON(ws, {
            type: 'also_rejected',
            sessionId: runSid,
            message: '当前没有运行中的任务，/also 只对当前任务的下一轮 LLM 调用生效',
          });
          return;
        }
        const alsoMessageId = messageId ?? randomUUID();
        const sentAt = Date.now();
        queueAlsoNote(runSid, {
          text: alsoCmd.text,
          runId: runningTurn.runId,
          messageId: alsoMessageId,
        });
        const uiMessage = {
          role: 'user',
          content: alsoCmd.text,
          id: alsoMessageId,
          alsoNote: true,
          sentAt,
        };
        void appendMessages([uiMessage], runSid);
        console.log(`[chat-ws] /also 备注已入队 session=${runSid.slice(0, 8)} note="${alsoCmd.text.slice(0, 60)}"`);
        broadcastToSession(runSid, {
          type: 'also_note_appended',
          sessionId: runSid,
          message: uiMessage,
        });
        return;
      }

      const shellCmd = parseShellCommand(content);
      if (shellCmd.matched && shellCmd.action) {
        const shellMessageId = messageId ?? randomUUID();
        let shellRouteOk = false;
        await queueShellCollabTransition(runSid, async () => {
          shellRouteOk = await handleShellCollabRoute(
            ws,
            runSid,
            shellCmd.action!,
            content,
            shellMessageId,
            shellCmd.prompt,
            referencePaths,
            skills,
            images,
          );
        });
        if (shellRouteOk && shellCmd.action === 'enter' && shellCmd.prompt.trim()) {
          const taskInput = await buildEnqueueInput(
            runSid,
            shellCmd.prompt,
            images,
            referencePaths,
            shellMessageId,
            'implicit',
            skills,
            reasoningEffort,
          );
          await enqueueAndMaybeKickoff(deps, runSid, ws, taskInput, queueInsertIndex);
        }
        return;
      }

      const agentCmd = await matchAgentCommand(content);
      if (agentCmd.matched && agentCmd.action) {
        const agentMessageId = messageId ?? randomUUID();
        let agentRouteOk = false;
        await queueAgentModeTransition(runSid, async () => {
          agentRouteOk = await handleAgentModeRoute(
            ws,
            runSid,
            agentCmd.action!,
            agentCmd.agentId,
            content,
            agentMessageId,
            agentCmd.prompt,
            referencePaths,
            skills,
            images,
          );
        });
        const continueAgentPrompt = agentRouteOk
          && agentCmd.action === 'enter'
          && agentCmd.prompt.trim().length > 0;
        if (continueAgentPrompt) {
          const taskInput = await buildEnqueueInput(
            runSid,
            agentCmd.prompt,
            images,
            referencePaths,
            agentMessageId,
            'implicit',
            skills,
            reasoningEffort,
          );
          await enqueueAndMaybeKickoff(deps, runSid, ws, taskInput, queueInsertIndex);
        } else if (!isSessionProcessing(runSid)) {
          broadcastToSession(runSid, { type: 'status', status: 'idle' });
        }
        return;
      }
      await waitForShellCollabTransition(runSid);
      await waitForAgentModeTransition(runSid);

      if (isOpenLegacyCommand(content)) {
        if (isSessionProcessing(runSid)) {
          sendJSON(ws, { type: 'info', sessionId: runSid, message: '当前有任务进行中，请稍后再试 /open' });
          return;
        }
        const direct: PendingChatMessage = {
          content,
          images,
          referencePaths,
          messageId,
          source: 'implicit',
          ws,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        };
        void runSessionMessageLoop(deps, runSid, ws, direct);
        return;
      }

      const nextCmd = parseNextCommand(content);
      const taskText = nextCmd.matched ? nextCmd.text : content;
      if (nextCmd.matched && !taskText.trim() && !hasAttachments) {
        sendJSON(ws, { type: 'info', sessionId: runSid, message: NEXT_USAGE_MESSAGE });
        return;
      }
      if (!taskText.trim() && !hasAttachments) {
        return;
      }

      const taskInput = await buildEnqueueInput(
        runSid,
        taskText,
        images,
        referencePaths,
        messageId,
        'implicit',
        skills,
        reasoningEffort,
      );
      await persistImplicitQueuedUserMessage(runSid, ws, taskInput);
      await enqueueAndMaybeKickoff(deps, runSid, ws, taskInput, queueInsertIndex);
    }
  }
}
