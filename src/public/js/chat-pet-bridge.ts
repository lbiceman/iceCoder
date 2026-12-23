// @ts-nocheck
import { t } from './i18n.ts';
/**
 * 冰豆状态桥接模块
 * 负责：将 Harness StepEvent 映射到表情状态 + 气泡文案
 */

/* exported ChatPetBridge */

export const ChatPetBridge = (() => {

  let sessionPet = null;
  let currentTurnCount = 0;
  let petUiSessionActive = false;
  let lastIsStreaming = false;
  let lastWsProcessing = false;
  let lastToolProgressHint = '';
  let memoryNoticeResetTimer = null;
  const MEMORY_NOTICE_MS = 5200;
  let mcpReadyResetTimer = null;
  const MCP_READY_NOTICE_MS = 5200;
  let tunnelReadyResetTimer = null;
  const TUNNEL_READY_NOTICE_MS = 5200;
  let userCheckpointNoticeActive = false;
  function userCheckpointBubble() { return t('pet.checkpointBubble'); }
  function userCheckpointTurn() { return t('pet.turnPaused'); }
  let modelDoneNoticeActive = false;
  let modelDoneResetTimer = null;
  const MODEL_DONE_NOTICE_MS = 5200;
  function modelDoneBubble() { return t('pet.done'); }
  let lastUserPrompt = '';
  const USER_PROMPT_MAX_CHARS = 30;
  let turnHadToolCall = false;
  const petViewBySession = {};

  /** 忙碌回落：本轮已用工具且仍在跑 → 扳手；处理中 → 速度线；真正写回复 → 流式 */
  function busyPetState(isStreaming, wsProcessing) {
    if (turnHadToolCall && wsProcessing) return 'tool_calling';
    if (isStreaming && !wsProcessing) return 'streaming';
    if (wsProcessing) return 'running';
    if (isStreaming) return 'streaming';
    return 'idle';
  }

  function isToolUseActive() {
    return !!(turnHadToolCall && lastWsProcessing
      && !userCheckpointNoticeActive && !modelDoneNoticeActive);
  }

  /** 记录最近一次用户提示词（用于任务完成通知摘要）。 */
  function setLastUserPrompt(text) {
    lastUserPrompt = String(text || '').replace(/\s+/g, ' ').trim();
  }

  /** 用户提示词摘要：取开头 N 字，超出加省略号。 */
  function summarizeUserPrompt() {
    if (!lastUserPrompt) return '';
    if (lastUserPrompt.length <= USER_PROMPT_MAX_CHARS) return lastUserPrompt;
    return `${lastUserPrompt.slice(0, USER_PROMPT_MAX_CHARS)}…`;
  }

  function init(pet) {
    sessionPet = pet;
  }

  function clearFinishedPlan() {
    const P = window.ChatExecutionPlan;
    if (!P || typeof P.clear !== 'function' || typeof P.getPlan !== 'function') return;
    const plan = P.getPlan();
    if (!plan) return;
    if (typeof P.isPlanComplete === 'function' && P.isPlanComplete(plan)) {
      P.clear();
    }
  }

  function isUserCheckpointActive() {
    return userCheckpointNoticeActive;
  }

  function isModelDoneNoticeActive() {
    return modelDoneNoticeActive;
  }

  /** 冰豆底部「第 N 轮」；需要用户介入时改为接管提示。 */
  function syncExecPlanFoot() {
    if (!sessionPet) return;
    if (userCheckpointNoticeActive) {
      sessionPet.setState('user_checkpoint');
      sessionPet.setBubbleText(userCheckpointBubble());
      sessionPet.setTurnLabel(userCheckpointTurn());
      return;
    }
    const active = petUiSessionActive || lastWsProcessing || lastIsStreaming;
    sessionPet.setTurnLabel(active && currentTurnCount ? t('pet.round', { n: currentTurnCount }) : '');
  }

  function clearModelDoneNotice() {
    modelDoneNoticeActive = false;
    if (modelDoneResetTimer) {
      clearTimeout(modelDoneResetTimer);
      modelDoneResetTimer = null;
    }
  }

  function captureSnapshot(sessionId) {
    if (!sessionId) return;
    petViewBySession[sessionId] = {
      lastUserPrompt,
      currentTurnCount,
      lastToolProgressHint,
      lastIsStreaming,
      lastWsProcessing,
      turnHadToolCall,
    };
  }

  function restoreSnapshot(sessionId) {
    const snap = sessionId ? petViewBySession[sessionId] : null;
    if (!snap) {
      resetToIdle();
      return;
    }
    lastUserPrompt = snap.lastUserPrompt || '';
    currentTurnCount = snap.currentTurnCount || 0;
    lastToolProgressHint = snap.lastToolProgressHint || '';
    lastIsStreaming = !!snap.lastIsStreaming;
    lastWsProcessing = !!snap.lastWsProcessing;
    turnHadToolCall = !!snap.turnHadToolCall;
  }

  function resetToIdle() {
    lastIsStreaming = false;
    lastWsProcessing = false;
    lastToolProgressHint = '';
    currentTurnCount = 0;
    turnHadToolCall = false;
    userCheckpointNoticeActive = false;
    petUiSessionActive = false;
    clearModelDoneNotice();
    if (memoryNoticeResetTimer) {
      clearTimeout(memoryNoticeResetTimer);
      memoryNoticeResetTimer = null;
    }
    if (mcpReadyResetTimer) {
      clearTimeout(mcpReadyResetTimer);
      mcpReadyResetTimer = null;
    }
    if (tunnelReadyResetTimer) {
      clearTimeout(tunnelReadyResetTimer);
      tunnelReadyResetTimer = null;
    }
    if (!sessionPet) return;
    sessionPet.setState('idle');
    sessionPet.setBubbleText('');
    sessionPet.setTurnLabel('');
  }

  /**
   * 后台会话结束：不画当前视口冰豆，窗口失焦时仍可发系统通知。
   */
  function notifyBackgroundTaskDone(opts) {
    opts = opts || {};
    try {
      const prefs = window.EtlPrefs && typeof window.EtlPrefs.get === 'function'
        ? window.EtlPrefs.get()
        : null;
      if (!prefs || prefs.taskDoneNotification !== true) return;
      if (!window.iceDesktop || typeof window.iceDesktop.notifyTaskDone !== 'function') return;
      if (document.hasFocus()) return;
      const payload = {
        success: opts.success !== false,
        summary: typeof opts.summary === 'string' ? opts.summary : '',
      };
      if (opts.sessionId) payload.sessionId = opts.sessionId;
      window.iceDesktop.notifyTaskDone(payload);
    } catch (_e) { /* 通知失败不影响主流程 */ }
  }

  /**
   * 任务完成时按配置发送桌面系统通知。
   * 不注册任何常驻监听器（一次性读取配置后即发），无内存泄漏风险。
   */
  function taskStopNotice(step) {
    const api = window.TaskStopNotice;
    if (!api || typeof api.describe !== 'function' || !step) return null;
    try {
      return api.describe({
        stopReason: step.stopReason,
        completionStatus: step.completionStatus,
        completionReason: step.completionReason,
      });
    } catch (_e) {
      return null;
    }
  }

  /**
   * 任务结束时按配置发送桌面系统通知。
   * 成功只报真正跑过工具的任务；失败把停因放进摘要。
   * 不注册任何常驻监听器（一次性读取配置后即发），无内存泄漏风险。
   */
  function maybeNotifyTaskDone(opts) {
    opts = opts || {};
    const success = opts.success !== false;
    try {
      const prefs = window.EtlPrefs && typeof window.EtlPrefs.get === 'function'
        ? window.EtlPrefs.get()
        : null;
      if (!prefs || prefs.taskDoneNotification !== true) return;
      // 纯闲聊（本轮无工具调用）不报成功；失败停因仍然要响
      if (success && !turnHadToolCall) return;
      if (!window.iceDesktop || typeof window.iceDesktop.notifyTaskDone !== 'function') return;
      // 仅后台弹通知：主窗口处于前台/可见时用户正在看，不打扰
      if (document.hasFocus()) return;
      const payload = {
        success,
        summary: success
          ? summarizeUserPrompt()
          : (typeof opts.summary === 'string' ? opts.summary : ''),
      };
      if (opts.sessionId) payload.sessionId = opts.sessionId;
      else if (window.ChatSessionStore && typeof window.ChatSessionStore.getActiveSessionId === 'function') {
        const sid = window.ChatSessionStore.getActiveSessionId();
        if (sid) payload.sessionId = sid;
      }
      window.iceDesktop.notifyTaskDone(payload);
    } catch (_e) { /* 通知失败不影响主流程 */ }
  }

  function applyModelDoneNotice() {
    clearModelDoneNotice();
    modelDoneNoticeActive = true;
    maybeNotifyTaskDone();
    if (!sessionPet) return;
    sessionPet.setVisible(true);
    sessionPet.setState('clap');
    sessionPet.setBubbleText(modelDoneBubble());
    sessionPet.setTurnLabel('');
    modelDoneResetTimer = setTimeout(() => {
      modelDoneResetTimer = null;
      modelDoneNoticeActive = false;
      if (!sessionPet || !sessionPet.isVisible()) return;
      sessionPet.setState('idle');
      sessionPet.setBubbleText('');
      syncExecPlanFoot();
    }, MODEL_DONE_NOTICE_MS);
  }

  function showThinking(withFile) {
    userCheckpointNoticeActive = false;
    clearModelDoneNotice();
    turnHadToolCall = false;
    clearFinishedPlan();
    currentTurnCount = 0;
    petUiSessionActive = true;
    lastIsStreaming = false;
    lastWsProcessing = true;
    if (!sessionPet) return;
    sessionPet.setVisible(true);
    sessionPet.setState('running');
    sessionPet.setBubbleText(withFile ? t('pet.parsing') : '');
    syncExecPlanFoot();
  }

  function updateTurnCounter(turn, isStreaming, wsProcessing) {
    lastIsStreaming = !!isStreaming;
    lastWsProcessing = !!wsProcessing;
    if (turn > currentTurnCount) {
      currentTurnCount = turn;
    }
    if (sessionPet) {
      syncExecPlanFoot();
    }
  }

  function removeThinking(isStreaming, wsProcessing) {
    currentTurnCount = 0;
    lastToolProgressHint = '';
    petUiSessionActive = false;
    lastIsStreaming = !!isStreaming;
    lastWsProcessing = !!wsProcessing;
    if (memoryNoticeResetTimer) {
      clearTimeout(memoryNoticeResetTimer);
      memoryNoticeResetTimer = null;
    }
    if (!sessionPet) return;
    if (userCheckpointNoticeActive) {
      applyUserCheckpointNotice();
      return;
    }
    if (modelDoneNoticeActive) {
      return;
    }
    sessionPet.setState('idle');
    sessionPet.setBubbleText('');
    sessionPet.setTurnLabel('');
    syncExecPlanFoot();
  }

  function applyUserCheckpointNotice() {
    userCheckpointNoticeActive = true;
    if (!sessionPet) return;
    sessionPet.setVisible(true);
    sessionPet.setState('user_checkpoint');
    sessionPet.setBubbleText(userCheckpointBubble());
    sessionPet.setTurnLabel(userCheckpointTurn());
  }

  function updateStatusText(text, isStreaming, wsProcessing) {
    if (!sessionPet) return;
    if (!petUiSessionActive && !wsProcessing && !isStreaming) return;
    sessionPet.setBubbleText(text || '');
  }

  function setLastToolProgressHint(hint) {
    lastToolProgressHint = hint || '';
  }

  function applyHarnessStepToPet(step, isStreaming, wsProcessing) {
    if (step && step.type === 'final') {
      const notice = taskStopNotice(step);
      if (notice) maybeNotifyTaskDone({ success: false, summary: notice.summary });
    }
    if (!sessionPet || !step) return;
    lastIsStreaming = !!isStreaming;
    lastWsProcessing = !!wsProcessing;
    if (userCheckpointNoticeActive && step.type !== 'final') return;

    function recoverThinkingOrIdle() {
      sessionPet.setState(busyPetState(isStreaming, wsProcessing));
    }

    function bubble(txt) {
      if (txt === undefined || txt === null) return;
      if (txt === '') {
        sessionPet.setBubbleText('');
        return;
      }
      if (!petUiSessionActive && !wsProcessing && !isStreaming) return;
      sessionPet.setBubbleText(String(txt));
    }

    switch (step.type) {
      case 'thinking':
        sessionPet.setState(busyPetState(isStreaming, wsProcessing));
        if (step.content) bubble(step.content);
        break;
      case 'tool_call':
        turnHadToolCall = true;
        sessionPet.setState('tool_calling');
        {
          let toolHint = step.toolName || '';
          if (step.toolArgs) {
            const argHint =
              step.toolArgs.path ||
              step.toolArgs.file ||
              step.toolArgs.command ||
              step.toolArgs.query ||
              '';
            if (argHint) toolHint = (toolHint ? `${toolHint} · ` : '') + argHint;
          }
          bubble(step.content || toolHint || t('pet.calling'));
        }
        break;
      case 'tool_result':
        if (step.toolOutcome === 'policy_block') {
          sessionPet.setState('cancelling');
          bubble(step.toolError || step.content || t('pet.blocked'));
        } else if (step.toolSuccess === false) {
          sessionPet.setState('error');
          bubble(step.toolError || step.content || t('pet.toolFailed'));
        } else {
          recoverThinkingOrIdle();
          const okMsg = lastToolProgressHint || step.content;
          if (okMsg) bubble(okMsg);
        }
        break;
      case 'tool_denied':
        sessionPet.setState('error');
        bubble(step.content || t('pet.denied'));
        break;
      case 'tool_confirm':
        sessionPet.setState('tool_confirm');
        bubble(step.content || t('pet.confirm'));
        break;
      case 'tool_progress':
        sessionPet.setState('tool_calling');
        bubble(step.content || '');
        break;
      case 'compaction':
        sessionPet.setState('restoring');
        bubble(step.content || t('pet.compacting'));
        break;
      case 'final':
        {
          const notice = taskStopNotice(step);
          if (notice) {
            sessionPet.setState('error');
            bubble(notice.summary);
            break;
          }
          const sr = step.stopReason;
          const cs = step.completionStatus;
          if (step.completionReason === 'verification_failed') {
            sessionPet.setState('error');
            bubble(t('etl.verificationFailed'));
          } else if (cs === 'failed') {
            sessionPet.setState('error');
            bubble(step.content || t('pet.notDone'));
          } else if (cs === 'paused') {
            sessionPet.setState('idle');
            bubble(step.content || t('pet.paused'));
          } else if (cs === 'completed_unverified') {
            sessionPet.setState('idle');
            bubble(t('pet.doneUnverified'));
          } else if (sr === 'error') {
            sessionPet.setState('error');
            bubble(step.content || t('pet.error'));
          } else if (sr === 'circuit_breaker') {
            sessionPet.setState('error');
            bubble(step.content || t('pet.circuit'));
          } else if (sr === 'user_abort') {
            recoverThinkingOrIdle();
            sessionPet.setBubbleText('');
          } else if (sr === 'token_budget' || sr === 'max_output_tokens' || sr === 'timeout' || sr === 'max_rounds' || sr === 'completion_paused' || sr === 'completion_failed') {
            sessionPet.setState('error');
            if (step.content) bubble(step.content);
          } else if (sr === 'task_recovery') {
            sessionPet.setState('recovering');
            if (step.content) bubble(step.content);
          } else if (sr === 'user_checkpoint') {
            applyUserCheckpointNotice();
          } else if (sr === 'stop_hook') {
            sessionPet.setState('error');
            if (step.content) bubble(step.content);
          } else if (sr === 'model_done') {
            applyModelDoneNotice();
          } else {
            sessionPet.setState('clap');
            if (step.content) bubble(step.content);
          }
        }
        break;
      case 'stream_delta':
      case 'reasoning_stream_delta':
        sessionPet.setState(busyPetState(isStreaming, wsProcessing));
        break;
      case 'tool_output':
        break;
      case 'memory_event':
        {
          const mk = step.memoryKind;
          const memDefaults = {
            recall_hit: t('pet.recall'),
            recall_coarse_hit: t('pet.recallCoarse'),
            recall_empty: t('pet.recallEmpty'),
            recall_skipped: t('pet.recallSkipped'),
            session_hydrate: t('pet.hydrated'),
          };
          if (mk === 'recall_hit' || mk === 'recall_coarse_hit'
            || (typeof step.memoryDetail === 'string' && step.memoryDetail.includes('记忆并入'))) {
            sessionPet.setState('memory');
          } else if (mk === 'recall_empty') {
            sessionPet.setState('cancelling');
          } else if (mk === 'recall_skipped') {
            sessionPet.setState('idle');
          } else if (mk === 'session_hydrate') {
            sessionPet.setState('restoring');
          } else {
            recoverThinkingOrIdle();
          }
          const memLine = step.memoryDetail || (mk ? memDefaults[mk] : '') || '';
          if (memLine) bubble(memLine);
        }
        break;
      case 'execution_plan_init':
        {
          sessionPet.setState('planning');
          const planIntent = step.plan && step.plan.intent;
          const planIntros = {
            edit: t('pet.planEdit'),
            debug: t('pet.planDebug'),
            test: t('pet.planTest'),
            refactor: t('pet.planRefactor'),
            inspect: t('pet.planInspect'),
            docs: t('pet.planDocs'),
          };
          bubble(planIntros[planIntent] || t('pet.planReady'));
        }
        break;
      case 'execution_plan_update':
        {
          const patch = step.patch;
          const sp = patch && patch.stepPatches && patch.stepPatches[0];
          if (sp && sp.status === 'failed') {
            sessionPet.setState('error');
            if (sp.error) bubble(sp.error);
          } else if (sp && sp.status === 'running') {
            sessionPet.setState('tool_calling');
          } else if (typeof patch.progress === 'number' && patch.progress === 100) {
            sessionPet.setState('clap');
            bubble(t('pet.planDone'));
            syncExecPlanFoot();
          } else if (sp && sp.status === 'done') {
            sessionPet.setState('idle');
          }
        }
        break;
      default:
        break;
    }
  }

  function getSessionPet() {
    return sessionPet;
  }

  function isSessionActive() {
    return petUiSessionActive;
  }

  /**
   * MCP 后台加载完成（WebSocket mcp_ready）：表情 + 气泡，数秒后复原
   */
  function applyMcpReadyToPet(payload, ctx) {
    if (userCheckpointNoticeActive) return;
    if (!sessionPet) return;
    ctx = ctx || {};
    if (mcpReadyResetTimer) {
      clearTimeout(mcpReadyResetTimer);
      mcpReadyResetTimer = null;
    }
    sessionPet.setVisible(true);
    const ok = payload && payload.ok !== false;
    const n = payload && typeof payload.toolCount === 'number' ? payload.toolCount : 0;
    let bubble;
    if (!ok) {
      sessionPet.setState('error');
      const err = payload && payload.errorMessage ? String(payload.errorMessage) : '';
      bubble = err ? t('pet.mcpFailed', { message: err.slice(0, 22) }) : t('pet.mcpLoadFailed');
    } else if (n > 0) {
      sessionPet.setState('clap');
      bubble = t('pet.mcpReady', { n });
    } else {
      sessionPet.setState('idle');
      bubble = t('pet.mcpReadyEmpty');
    }
    sessionPet.setBubbleText(bubble);
    const wsProcessing = !!ctx.wsProcessing;
    const isStreaming = !!ctx.isStreaming;
    mcpReadyResetTimer = setTimeout(() => {
      mcpReadyResetTimer = null;
      if (!sessionPet || !sessionPet.isVisible()) return;
      sessionPet.setState(busyPetState(isStreaming, wsProcessing));
      sessionPet.setBubbleText('');
    }, MCP_READY_NOTICE_MS);
  }

  /**
   * Cloudflare Quick Tunnel 就绪（WebSocket tunnel_ready）
   */
  function applyTunnelReadyToPet(payload, ctx) {
    if (userCheckpointNoticeActive) return;
    if (!sessionPet || !payload || !payload.url) return;
    ctx = ctx || {};
    if (tunnelReadyResetTimer) {
      clearTimeout(tunnelReadyResetTimer);
      tunnelReadyResetTimer = null;
    }
    sessionPet.setVisible(true);
    sessionPet.setState('clap');
    let hostHint = '';
    try {
      const u = new URL(String(payload.url));
      hostHint = u.hostname;
      if (hostHint.length > 26) hostHint = `${hostHint.slice(0, 24)}…`;
    } catch (_e) {
      hostHint = String(payload.url).slice(0, 26);
    }
    sessionPet.setBubbleText(t('pet.tunnelReady', { host: hostHint }));
    const wsProcessing = !!ctx.wsProcessing;
    const isStreaming = !!ctx.isStreaming;
    tunnelReadyResetTimer = setTimeout(() => {
      tunnelReadyResetTimer = null;
      if (!sessionPet || !sessionPet.isVisible()) return;
      sessionPet.setState(busyPetState(isStreaming, wsProcessing));
      sessionPet.setBubbleText('');
    }, TUNNEL_READY_NOTICE_MS);
  }

  /**
   * 回合结束 passive 记忆提取（WebSocket memory_notice）：表情 + 气泡，数秒后复原
   */
  function applyMemoryNoticesToPet(notices, ctx) {
    if (userCheckpointNoticeActive || modelDoneNoticeActive) return;
    if (!sessionPet || !notices || !notices.length) return;
    ctx = ctx || {};
    const isStreaming = !!ctx.isStreaming;
    const wsProcessing = !!ctx.wsProcessing;
    if (memoryNoticeResetTimer) {
      clearTimeout(memoryNoticeResetTimer);
      memoryNoticeResetTimer = null;
    }
    sessionPet.setVisible(true);
    const first = String(notices[0] || '');
    if (/💾|记住|已记录|已更新记忆/.test(first)) {
      sessionPet.setState('memory');
    } else {
      sessionPet.setState('idle');
    }
    // 回合结束才推送，此时会话活跃标志往往已清空，仍应展示摘要气泡
    if (ctx.showBubble !== false) {
      sessionPet.setBubbleText(first || t('pet.memoryUpdated'));
    }
    memoryNoticeResetTimer = setTimeout(() => {
      memoryNoticeResetTimer = null;
      if (!sessionPet || !sessionPet.isVisible()) return;
      sessionPet.setState(busyPetState(isStreaming, wsProcessing));
      sessionPet.setBubbleText('');
    }, MEMORY_NOTICE_MS);
  }

  return {
    init,
    showThinking,
    updateTurnCounter,
    removeThinking,
    updateStatusText,
    setLastToolProgressHint,
    applyHarnessStepToPet,
    applyMemoryNoticesToPet,
    applyMcpReadyToPet,
    applyTunnelReadyToPet,
    getSessionPet,
    isSessionActive,
    syncExecPlanFoot,
    isUserCheckpointActive,
    isModelDoneNoticeActive,
    isToolUseActive,
    resolveBusyPetState: busyPetState,
    setLastUserPrompt,
    captureSnapshot,
    restoreSnapshot,
    resetToIdle,
    notifyBackgroundTaskDone,
  };
})();

if (typeof window !== 'undefined') {
  window.ChatPetBridge = ChatPetBridge;
}
