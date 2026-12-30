/**
 * chat-ws 多端 confirm：first-win 协议（普通工具确认 + shell mandatory）。
 * 无订阅者时暂停超时；新订阅者在 session_switched / connected 之后再 replay。
 */

import type { WebSocket } from 'ws';
import type { ShellMandatoryConfirmRequest } from '../harness/harness-permission-runtime.js';
import { redactToolArguments } from '../tools/tool-argument-redaction.js';
import {
  broadcastToSession,
  hasSessionSubscribers,
  onAfterSubscribe,
  onAfterUnsubscribe,
  sendJSON,
} from './chat-ws-broadcast.js';

const CONFIRM_TIMEOUT_MS = 60_000;

interface PendingConfirm {
  sessionId: string;
  toolName: string;
  resolve: (approved: boolean) => void;
  releaseAbort?: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  deadline: number;
  paused: boolean;
  confirmKind?: 'shell_mandatory';
  payload: Record<string, unknown>;
}

const pendingConfirms = new Map<string, PendingConfirm>();
/** Approval is scoped to the scheduled turn, including child agents. */
const unattendedSessions = new Map<string, { approve: boolean; lastDenied?: string }>();
export function lastUnattendedDenial(id: string) {
  return unattendedSessions.get(id)?.lastDenied;
}
let nextConfirmIdCounter = 1;
let hooksWired = false;

export function setSessionUnattended(sessionId: string, unattended: boolean, approve = false): void {
  if (unattended) unattendedSessions.set(sessionId, { approve });
  else unattendedSessions.delete(sessionId);
}

export function isSessionUnattended(sessionId: string): boolean {
  return unattendedSessions.has(sessionId);
}

function nextConfirmId(): string {
  return `c-${Date.now().toString(36)}-${(nextConfirmIdCounter++).toString(36)}`;
}

function armTimer(confirmId: string, entry: PendingConfirm): void {
  entry.timer = setTimeout(() => {
    if (!pendingConfirms.has(confirmId)) return;
    broadcastToSession(entry.sessionId, {
      type: 'confirm_timeout',
      confirmId,
      toolName: entry.toolName,
      ...(entry.confirmKind ? { confirmKind: entry.confirmKind } : {}),
    });
    resolveConfirm(confirmId, false, 'timeout');
  }, entry.remainingMs);
  entry.deadline = Date.now() + entry.remainingMs;
  entry.paused = false;
}

function pauseSessionConfirmTimers(sessionId: string): void {
  for (const [, entry] of pendingConfirms) {
    if (entry.sessionId !== sessionId || entry.paused || !entry.timer) continue;
    clearTimeout(entry.timer);
    entry.timer = null;
    entry.remainingMs = Math.max(0, entry.deadline - Date.now());
    entry.paused = true;
  }
}

function resumeSessionConfirmTimers(sessionId: string): void {
  for (const [confirmId, entry] of pendingConfirms) {
    if (entry.sessionId !== sessionId || !entry.paused) continue;
    armTimer(confirmId, entry);
  }
}

export function replayPendingConfirmsToWs(ws: WebSocket, sessionId: string): void {
  for (const entry of pendingConfirms.values()) {
    if (entry.sessionId !== sessionId) continue;
    sendJSON(ws, entry.payload);
  }
}

function tryWireConfirmHooks(): void {
  if (hooksWired) return;
  if (typeof onAfterSubscribe !== 'function' || typeof onAfterUnsubscribe !== 'function') return;
  hooksWired = true;
  onAfterSubscribe((_ws, sessionId) => {
    const wasPaused = [...pendingConfirms.values()].some(
      (e) => e.sessionId === sessionId && e.paused,
    );
    if (wasPaused) resumeSessionConfirmTimers(sessionId);
  });
  onAfterUnsubscribe((_ws, sessionId) => {
    if (!hasSessionSubscribers(sessionId)) {
      pauseSessionConfirmTimers(sessionId);
    }
  });
}

tryWireConfirmHooks();

function startPendingConfirm(
  sessionId: string,
  toolName: string,
  payload: Record<string, unknown>,
  resolve: (approved: boolean) => void,
  confirmKind?: 'shell_mandatory',
): string {
  tryWireConfirmHooks();
  const confirmId = nextConfirmId();
  const unattended = unattendedSessions.get(sessionId);
  if (unattended && (toolName === 'browser_screenshot' || toolName === 'sandbox_access' || toolName === 'mcp_input' || toolName === 'recovery_receipt')) {
    unattended.lastDenied = toolName;
    resolve(false);
    return confirmId;
  }
  if (unattended) {
    if (!unattended.approve) unattended.lastDenied = toolName;
    const outcome = unattended.approve ? '自动通过' : '拒绝需要确认的操作';
    broadcastToSession(sessionId, { type: 'info', message: `⏱ 定时任务无人值守，已${outcome}：${toolName}` });
    resolve(unattended.approve);
    return confirmId;
  }
  const entry: PendingConfirm = {
    sessionId,
    toolName,
    resolve,
    timer: null,
    remainingMs: CONFIRM_TIMEOUT_MS,
    deadline: Date.now() + CONFIRM_TIMEOUT_MS,
    paused: true,
    payload: { ...payload, confirmId, sessionId },
    ...(confirmKind ? { confirmKind } : {}),
  };
  pendingConfirms.set(confirmId, entry);
  if (typeof hasSessionSubscribers === 'function' && hasSessionSubscribers(sessionId)) {
    armTimer(confirmId, entry);
  }
  broadcastToSession(sessionId, entry.payload);
  return confirmId;
}

export function resolveConfirm(
  confirmId: string,
  approved: boolean,
  reason: 'reply' | 'timeout' | 'cancelled',
): void {
  const entry = pendingConfirms.get(confirmId);
  if (!entry) return;
  pendingConfirms.delete(confirmId);
  entry.releaseAbort?.();
  if (entry.timer) clearTimeout(entry.timer);
  broadcastToSession(entry.sessionId, {
    type: 'confirm_resolved',
    confirmId,
    toolName: entry.toolName,
    approved,
    reason,
    ...(entry.confirmKind ? { confirmKind: entry.confirmKind } : {}),
  });
  entry.resolve(approved);
}

export function handleConfirmReply(
  confirmId: string,
  approved: boolean,
  subscribedSid: string,
): void {
  const pending = confirmId ? pendingConfirms.get(confirmId) : undefined;
  if (pending && pending.sessionId === subscribedSid) {
    resolveConfirm(confirmId, approved, 'reply');
  } else if (!confirmId && pendingConfirms.size > 0) {
    for (const [k, entry] of pendingConfirms) {
      if (entry.sessionId === subscribedSid) {
        if (entry.toolName === 'recovery_receipt' || entry.toolName === 'browser_screenshot') return;
        resolveConfirm(k, approved, 'reply');
        break;
      }
    }
  }
}

function formatShellMandatoryConfirmToolName(request: ShellMandatoryConfirmRequest): string {
  const short = request.commandDisplay.length > 60
    ? `${request.commandDisplay.substring(0, 57)}...`
    : request.commandDisplay;
  return `${request.toolName} (${short})`;
}

export function createShellMandatoryConfirmHandler(
  runSessionId: string,
): (request: ShellMandatoryConfirmRequest, signal?: AbortSignal) => Promise<boolean> {
  return (request, signal) => new Promise<boolean>((resolve) => {
    const toolName = formatShellMandatoryConfirmToolName(request);
    const confirmId = startPendingConfirm(runSessionId, toolName, {
      type: 'confirm',
      toolName,
      args: {
        ...redactToolArguments(request.toolName, request.args),
        command: request.commandDisplay,
      },
      confirmKind: 'shell_mandatory',
      shellMandatory: {
        sessionId: request.sessionId,
        taskId: request.taskId,
        command: request.commandDisplay,
        matchedPattern: request.risk.matchedPattern,
        category: request.risk.category,
        impact: request.risk.impact,
        normalizedCommandHash: request.normalizedCommandHash,
      },
    }, resolve, 'shell_mandatory');
    cancelConfirmOnAbort(confirmId, signal);
  });
}

/** handleChatMessage 使用的普通工具确认；与 shell mandatory 共用 pendingConfirms / first-win。 */
export function createToolConfirmHandler(
  runSessionId: string,
): (toolName: string, args: Record<string, any>, signal?: AbortSignal) => Promise<boolean> {
  return (toolName, args, signal) => {
    return new Promise<boolean>((resolve) => {
      const confirmId = startPendingConfirm(runSessionId, toolName, {
        type: 'confirm',
        toolName,
        args,
      }, resolve);
      cancelConfirmOnAbort(confirmId, signal);
    });
  };
}

/** 确认弹窗上展示的发起方子 Agent。 */
export interface ConfirmAgentSource {
  agentId: string;
  description: string;
  type: string;
}

/** 调用方（如子 Agent）停止后撤掉它挂着的确认，按拒绝处理。 */
function cancelConfirmOnAbort(confirmId: string, signal?: AbortSignal): void {
  if (!signal) return;
  if (signal.aborted) {
    resolveConfirm(confirmId, false, 'cancelled');
    return;
  }
  const entry = pendingConfirms.get(confirmId);
  if (!entry) return;
  const cancel = () => resolveConfirm(confirmId, false, 'cancelled');
  signal.addEventListener('abort', cancel, { once: true });
  entry.releaseAbort = () => signal.removeEventListener('abort', cancel);
}

export function createAgentToolConfirmHandler(
  runSessionId: string,
): (source: ConfirmAgentSource, toolName: string, args: Record<string, any>, signal?: AbortSignal) => Promise<boolean> {
  return (source, toolName, args, signal) => new Promise<boolean>((resolve) => {
    const confirmId = startPendingConfirm(runSessionId, toolName, {
      type: 'confirm',
      toolName,
      args,
      agentSource: source,
    }, resolve);
    cancelConfirmOnAbort(confirmId, signal);
  });
}

export function createAgentShellMandatoryConfirmHandler(
  runSessionId: string,
): (source: ConfirmAgentSource, request: ShellMandatoryConfirmRequest, signal?: AbortSignal) => Promise<boolean> {
  return (source, request, signal) => new Promise<boolean>((resolve) => {
    const toolName = formatShellMandatoryConfirmToolName(request);
    const confirmId = startPendingConfirm(runSessionId, toolName, {
      type: 'confirm',
      toolName,
      args: {
        ...redactToolArguments(request.toolName, request.args),
        command: request.commandDisplay,
      },
      confirmKind: 'shell_mandatory',
      agentSource: source,
      shellMandatory: {
        sessionId: request.sessionId,
        taskId: request.taskId,
        command: request.commandDisplay,
        matchedPattern: request.risk.matchedPattern,
        category: request.risk.category,
        impact: request.risk.impact,
        normalizedCommandHash: request.normalizedCommandHash,
      },
    }, resolve, 'shell_mandatory');
    cancelConfirmOnAbort(confirmId, signal);
  });
}

export function purgeSessionConfirms(sessionId: string): void {
  unattendedSessions.delete(sessionId);
  for (const [cid, entry] of pendingConfirms) {
    if (entry.sessionId !== sessionId) continue;
    if (entry.timer) clearTimeout(entry.timer);
    pendingConfirms.delete(cid);
    entry.releaseAbort?.();
    try { entry.resolve(false); } catch { /* ignore */ }
  }
}

export function clearAllConfirms(): void {
  unattendedSessions.clear();
  for (const [cid, entry] of pendingConfirms) {
    if (entry.timer) clearTimeout(entry.timer);
    pendingConfirms.delete(cid);
    entry.releaseAbort?.();
    try { entry.resolve(false); } catch { /* ignore */ }
  }
}
