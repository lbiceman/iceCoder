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
  let noticeTimer = null;
  let awaitingConfirmation = false;
  let toolInFlight = false;
  let runtime = 'idle';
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
  const petViewBySession = new Map();

  function busyPetState(isStreaming, wsProcessing) {
    if (toolInFlight && wsProcessing) return 'tool_calling';
    if (isStreaming) return 'streaming';
    return wsProcessing ? 'running' : 'idle';
  }

  function isToolUseActive() {
    return toolInFlight && lastWsProcessing && !userCheckpointNoticeActive && !modelDoneNoticeActive;
  }

  function cancelNotice() {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }

  function applyHarnessState(state) {
    if (!sessionPet || userCheckpointNoticeActive || modelDoneNoticeActive || awaitingConfirmation) return;
    if (!['idle','running','planning','executing','streaming','tool_calling','recovering','restoring','cancelling'].includes(state)) return;
    // A generic busy update must not erase the more specific step already on screen.
    if (state === 'running' && runtime !== 'idle') return;
    if (state === 'idle' && noticeTimer) return;
    cancelNotice();
    runtime = state;
    if (state === 'idle') {
      toolInFlight = false;
      sessionPet.setBubbleText('');
    }
    sessionPet.setState(state);
  }

  function confirmTool(pending) {
    awaitingConfirmation = pending;
    if (!sessionPet || userCheckpointNoticeActive || modelDoneNoticeActive) return;
    cancelNotice();
    sessionPet.setState(pending ? 'tool_confirm' : busyPetState(lastIsStreaming,lastWsProcessing));
    sessionPet.setBubbleText(pending ? t('confirm.danger') : '');
  }

  function temporary(state, text) {
    if (!sessionPet || awaitingConfirmation || userCheckpointNoticeActive || modelDoneNoticeActive) return;
    cancelNotice();
    sessionPet.setState(state);
    sessionPet.setBubbleText(text);
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      sessionPet.setState('idle');
      sessionPet.setBubbleText('');
    }, 5200);
  }

  /** 记录最近一次用户提示词（用于任务完成通知摘要）。 */
  function setLastUserPrompt(text) {
    lastUserPrompt = String(text || '').split(/(?:^|\n)(?:【引用内容】|\[References\])\r?\n/)[0].replace(/\s+/g, ' ').trim();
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
    petViewBySession.delete(sessionId);
    petViewBySession.set(sessionId,{lastUserPrompt,turnHadToolCall,userCheckpointNoticeActive});
    if (petViewBySession.size > 64) petViewBySession.delete(petViewBySession.keys().next().value);
  }

  function restoreSnapshot(sessionId, runningTurn) {
    const snap = petViewBySession.get(sessionId);
    petViewBySession.delete(sessionId);
    resetToIdle();
    if (!runningTurn?.isProcessing) {
      if (snap?.userCheckpointNoticeActive) applyUserCheckpointNotice();
      return;
    }
    lastUserPrompt = snap?.lastUserPrompt || '';
    turnHadToolCall = !!snap?.turnHadToolCall || !!runningTurn.toolTimeline?.length;
    petUiSessionActive = lastWsProcessing = true;
    runtime = runningTurn.petState || 'running';
    toolInFlight = runtime === 'tool_calling';
    if (runtime === 'user_checkpoint') applyUserCheckpointNotice();
    else sessionPet?.setState(runtime);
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
    lastUserPrompt = '';
    runtime = 'idle';
    awaitingConfirmation = toolInFlight = false;
    cancelNotice();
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
      if (opts.sessionId) Object.assign(payload, { sessionId: opts.sessionId });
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
  function maybeNotifyTaskDone(opts = null) {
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
      if (opts.sessionId) Object.assign(payload, { sessionId: opts.sessionId });
      else if (window.ChatSessionStore && typeof window.ChatSessionStore.getActiveSessionId === 'function') {
        const sid = window.ChatSessionStore.getActiveSessionId();
        if (sid) Object.assign(payload, { sessionId: sid });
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
      // Expire transient state even while hidden so enabling the pet shows the current task.
      if (!sessionPet) return;
      sessionPet.setState('idle');
      sessionPet.setBubbleText('');
      syncExecPlanFoot();
    }, MODEL_DONE_NOTICE_MS);
  }

  function showThinking(withFile) {
    cancelNotice();
    awaitingConfirmation = toolInFlight = false;
    lastToolProgressHint = '';
    runtime = 'running';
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
    runtime = 'idle';
    awaitingConfirmation = toolInFlight = false;
    if (noticeTimer) {
      sessionPet?.setTurnLabel('');
      return;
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
    cancelNotice();
    clearModelDoneNotice();
    userCheckpointNoticeActive = true;
    if (!sessionPet) return;
    sessionPet.setVisible(true);
    sessionPet.setState('user_checkpoint');
    sessionPet.setBubbleText(userCheckpointBubble());
    sessionPet.setTurnLabel(userCheckpointTurn());
  }

  function updateStatusText(text, isStreaming, wsProcessing) {
    if (!sessionPet || awaitingConfirmation || modelDoneNoticeActive || userCheckpointNoticeActive) return;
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
    if (modelDoneNoticeActive && ['memory_event','execution_plan_update'].includes(step.type)) return;
    if (awaitingConfirmation && !['final','tool_result','tool_denied'].includes(step.type)) return;
    if (step.type === 'final') awaitingConfirmation = toolInFlight = false;
    if (['thinking','tool_call','tool_progress','compaction','execution_plan_init','memory_event','final','stream_retry_discard'].includes(step.type)) {
      cancelNotice();
      if (step.type !== 'final') clearModelDoneNotice();
    }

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
      case 'stream_retry_discard':
        runtime = 'recovering';
        sessionPet.setState(runtime);
        break;
      case 'thinking':
        runtime = toolInFlight ? 'tool_calling' : 'running';
        sessionPet.setState(runtime);
        if (step.content) bubble(step.content);
        break;
      case 'tool_call':
        toolInFlight = turnHadToolCall = true;
        runtime = 'tool_calling';
        lastToolProgressHint = '';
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
        toolInFlight = awaitingConfirmation = false;
        runtime = 'running';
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
        toolInFlight = awaitingConfirmation = false;
        sessionPet.setState('error');
        bubble(step.content || t('pet.denied'));
        break;
      case 'tool_confirm':
        runtime = 'tool_confirm';
        sessionPet.setState('tool_confirm');
        bubble(step.content || t('pet.confirm'));
        break;
      case 'tool_progress':
        toolInFlight = true;
        runtime = 'tool_calling';
        sessionPet.setState('tool_calling');
        bubble(step.content || '');
        break;
      case 'compaction':
        runtime = 'restoring';
        sessionPet.setState('restoring');
        bubble(step.content || t('pet.compacting'));
        break;
      case 'final':
        {
          const notice = taskStopNotice(step);
          const sr = step.stopReason;
          const cs = step.completionStatus;
          runtime = 'idle';
          if (sr === 'user_checkpoint') {
            applyUserCheckpointNotice();
          } else if (sr === 'task_recovery') {
            temporary('recovering', step.content || '');
          } else if (sr === 'user_abort') {
            temporary('cancelling','');
          } else if (notice || cs === 'failed' || step.completionReason === 'verification_failed'
            || ['error','circuit_breaker','token_budget','max_output_tokens','timeout','max_rounds','completion_failed','stop_hook'].includes(sr)) {
            temporary('error', notice?.summary || step.content || t('pet.error'));
          } else if (cs === 'paused' || sr === 'completion_paused') {
            temporary('idle', step.content || t('pet.paused'));
          } else if (cs === 'completed_unverified') {
            temporary('idle', t('pet.doneUnverified'));
          } else if (sr === 'model_done') {
            applyModelDoneNotice();
          } else {
            temporary('clap', step.content || modelDoneBubble());
          }
        }
        break;
      case 'stream_delta':
      case 'reasoning_stream_delta':
        if (!modelDoneNoticeActive && !noticeTimer) {
          runtime = toolInFlight ? 'tool_calling' : step.type === 'stream_delta' ? 'streaming' : 'running';
          sessionPet.setState(runtime);
        }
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
          if (mk === 'recall_hit' || mk === 'recall_coarse_hit' || mk === 'recall_empty'
            || (typeof step.memoryDetail === 'string' && step.memoryDetail.includes('记忆并入'))) {
            sessionPet.setState('memory');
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
          runtime = 'planning';
          sessionPet.setState(runtime);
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
            runtime = toolInFlight ? 'tool_calling' : 'executing';
            sessionPet.setState(runtime);
          } else if (typeof patch?.progress === 'number' && patch.progress === 100) {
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

  // Background readiness announcements must not interrupt an active run or linger into the next one.
  function canAnnounce(ctx) {
    return sessionPet && !noticeTimer && !petUiSessionActive && !ctx?.wsProcessing && !ctx?.isStreaming && runtime === 'idle'
      && !modelDoneNoticeActive && !userCheckpointNoticeActive && !awaitingConfirmation;
  }

  function applyMcpReadyToPet(payload, ctx) {
    if (!canAnnounce(ctx)) return;
    if (!payload || payload.ok === false) {
      const err = String(payload?.errorMessage || '');
      temporary('error',err ? t('pet.mcpFailed',{message:err.slice(0,22)}) : t('pet.mcpLoadFailed'));
    } else if (payload.toolCount > 0) temporary('clap',t('pet.mcpReady',{n:payload.toolCount}));
    else temporary('idle',t('pet.mcpReadyEmpty'));
  }

  function applyTunnelReadyToPet(payload, ctx) {
    if (!canAnnounce(ctx) || !payload?.url) return;
    let host;
    try { host = new URL(String(payload.url)).hostname; } catch { return; }
    temporary('clap',t('pet.tunnelReady',{host}));
  }

  function applyMemoryNoticesToPet(notices, ctx) {
    if (!canAnnounce(ctx) || !notices?.length) return;
    temporary('memory',ctx?.showBubble === false ? '' : String(notices[0] || t('pet.memoryUpdated')));
  }

  return {
    init,
    applyHarnessState,
    confirmTool,
    showError(text) { temporary('error', text); },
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
