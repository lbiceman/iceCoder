import { t } from './i18n.ts';
/**
 * ChatPage 的 WS 恢复/确认事件处理（从 chat-page.js 拆分，2026-08-11）。
 * 职责：confirm / confirm_resolved / confirm_timeout / harness_state / checkpoint_message_ids /
 *       checkpoint_captured / runtime_restored / restore_failed / message_deleted / delete_message_failed。
 * 共享状态（activeConfirmId / activeConfirmResolved）保留在本模块闭包；
 * 跨域状态（runtimeRestoreInFlight / isStreaming / userStopped / remoteToken / sessionPet）
 * 留在 chat-page.js，经 ctx.get/set 与专用访问器读写；共享函数（refreshChatHistoryAfterTurn /
 * syncSidebarWorkspace / notifyUser / clearSessionExecutionFlow 等）由 chat-page.js
 * 经 buildRestoreHandlerCtx() 注入，避免双实现分叉。
 * 依赖：window.ChatSession、window.ChatUI、window.Modal、window.ChatExecutionPlan、
 *       window.ChatExecutionPlanBridge、window.ChatExecutionFlowStore。
 * 暴露：window.ChatWsRestoreHandlers.bind(WS, ctx)。
 */

/* exported ChatWsRestoreHandlers */

export const ChatWsRestoreHandlers = (() => {

  let dismissConfirmWithoutReplyFn = null;

  function bind(WS, ctx) {
    const Session = window.ChatSession;
    const UI = window.ChatUI;
    const get = ctx.get;
    const set = ctx.set;

    // ---- confirm 域（模块私有状态） ----
    let activeConfirmId = null;
    let activeConfirmResolved = false;

    function dismissActiveConfirmModal(approved) {
      if (window.Modal && typeof window.Modal.dismissActive === 'function') {
        window.Modal.dismissActive(approved);
      }
    }

    function isForeignSessionEvent(data) {
      if (!data || !data.sessionId) return false;
      const active = Session.getActiveId ? Session.getActiveId() : '';
      return data.sessionId !== active;
    }

    /** 同时到达的确认（多个子 Agent / 并行工具）按到达顺序逐个弹出 */
    const confirmQueue = [];

    function dismissConfirmWithoutReply() {
      confirmQueue.length = 0;
      if (!activeConfirmId) return;
      activeConfirmResolved = true;
      dismissActiveConfirmModal(false);
      activeConfirmId = null;
    }

    dismissConfirmWithoutReplyFn = dismissConfirmWithoutReply;

    function showNextConfirm() {
      const next = confirmQueue.shift();
      if (next) showConfirm(next);
    }

    function agentSourcePrefix(data) {
      const src = data && data.agentSource;
      if (!src || !src.description) return '';
      return t('confirm.agentAsks', { name: src.description });
    }

    function onConfirm(data) {
      if (isForeignSessionEvent(data)) return;
      if (activeConfirmId) {
        const dup = data.confirmId === activeConfirmId
          || confirmQueue.some((q) => q.confirmId === data.confirmId);
        if (!dup) confirmQueue.push(data);
        return;
      }
      showConfirm(data);
    }

    function showConfirm(data) {
      window.ChatPetBridge?.confirmTool?.(true);
      activeConfirmId = data.confirmId || null;
      activeConfirmResolved = false;

      const isShellMandatory = data.confirmKind === 'shell_mandatory';
      const shellInfo = data.shellMandatory || null;
      let modalOpts;

      if (data.toolName === 'browser_screenshot') {
        modalOpts = {
          title: agentSourcePrefix(data) + t('confirm.captureTitle'),
          message: t('confirm.captureHelp'),
          type:'danger', dangerConfirm:true, defaultFocus:'cancel',
          confirmText:t('confirm.sandboxOnce'), cancelText:t('confirm.deny'),
        };
      } else if (data.toolName === 'recovery_receipt' && Array.isArray(data.args?.operations)) {
        modalOpts = {
          title: agentSourcePrefix(data) + t('confirm.receiptTitle'),
          message: [t('confirm.receiptHelp'), '', ...data.args.operations.map((op:string) =>
            /^browser(:|$)/.test(op) ? t('confirm.browserReview') + ' · ' + op.split(':').slice(0,2).join('/') : op)].join('\n'),
          type:'danger', dangerConfirm:true, defaultFocus:'cancel',
          confirmText:t('confirm.receiptAccept'), cancelText:t('confirm.receiptPause'),
        };
      } else if (data.toolName === 'mcp_input' && Array.isArray(data.args?.details)) {
        const {server, tool, message, details, field} = data.args;
        modalOpts = {
          title: agentSourcePrefix(data) + t('confirm.mcpInput'),
          message: [server + ' · ' + tool, '', message, ...details, '', t('confirm.mcpSend', {field})].join('\n'),
          type: 'danger', dangerConfirm: true, defaultFocus:'cancel',
          confirmText:t('confirm.sandboxOnce'), cancelText:t('confirm.deny'),
        };
      } else if (data.toolName === 'sandbox_access' && Array.isArray(data.args?.paths)) {
        const request = data.args;
        const detail = request.mode === 'command' ? 'confirm.sandboxCommand'
          : request.mode === 'read' ? 'confirm.sandboxRead' : 'confirm.sandboxWrite';
        const lines = [
          t('confirm.sandboxWorkspace') + ' · ' + request.workspace,
          [request.tool,request.operation].filter(Boolean).join(' · '),
          ...(request.command ? [request.command] : []),
          '', t(detail), ...request.paths,
        ];
        modalOpts = {
          title: agentSourcePrefix(data) + t('confirm.sandbox'), message: lines.join('\n'),
          type:'danger', dangerConfirm:true, defaultFocus:'cancel',
          confirmText:t('confirm.sandboxOnce'), cancelText:t('confirm.deny'),
        };
      } else if (isShellMandatory && shellInfo) {
        const lines = [
          'Session: ' + (shellInfo.sessionId || ''),
          t('confirm.command') + (shellInfo.command || ''),
          t('confirm.rule') + (shellInfo.matchedPattern || ''),
          t('confirm.category') + (shellInfo.category || ''),
          t('confirm.impact') + (shellInfo.impact || ''),
          '',
          t('confirm.notSkipped'),
        ];
        const prefix = agentSourcePrefix(data);
        modalOpts = {
          title: prefix ? t('confirm.shellTitle', { prefix }) : t('confirm.shell'),
          message: lines.join('\n'),
          type: 'danger',
          dangerConfirm: true,
          confirmText: t('confirm.run'),
          cancelText: t('common.cancel'),
          defaultFocus: 'cancel',
        };
      } else {
        const argsText = data.args ? JSON.stringify(data.args) : '';
        const prefix = agentSourcePrefix(data);
        modalOpts = {
          title: prefix ? `${prefix}${data.toolName}` : t('confirm.dangerTitle'),
          message: t('confirm.tool', { name: data.toolName, args: argsText }),
          type: 'danger',
          dangerConfirm: true,
          confirmText: t('confirm.allow'),
          cancelText: t('confirm.deny'),
        };
      }

      const confirmId = activeConfirmId;
      window.Modal.confirm(modalOpts).then((ok) => {
        if (activeConfirmResolved) {
          activeConfirmId = null;
          activeConfirmResolved = false;
          if (!isForeignSessionEvent(data)) window.ChatPetBridge?.confirmTool?.(false);
          showNextConfirm();
          return;
        }
        WS.sendConfirmReply(ok, confirmId);
        activeConfirmId = null;
        const who = agentSourcePrefix(data) ? t('confirm.agentOf', { name: data.agentSource.description }) : '';
        const tool = data.toolName === 'mcp_input' ? t('confirm.mcpInput') : data.toolName;
        const confirmMsg = {
          role: 'agent',
          content: ok
            ? t('confirm.allowed', { who, tool })
            : t('confirm.denied', { who, tool }),
        };
        Session.appendMessage(confirmMsg);
        UI.appendMessageEl(confirmMsg, Session.stripStatusTag);
        Session.saveMessages();
        window.ChatPetBridge?.confirmTool?.(false);
        showNextConfirm();
      });
    }

    function dropQueuedConfirm(confirmId) {
      for (let i = confirmQueue.length - 1; i >= 0; i--) {
        if (confirmQueue[i].confirmId === confirmId) confirmQueue.splice(i, 1);
      }
    }

    function onConfirmResolved(data) {
      if (!data) return;
      if (isForeignSessionEvent(data)) return;
      // 其它端 first-win 后关闭本地弹窗，避免 PC/移动端各弹各的
      if (activeConfirmId && data.confirmId && data.confirmId !== activeConfirmId) {
        dropQueuedConfirm(data.confirmId);
        return;
      }
      if (!activeConfirmId || data.confirmId === activeConfirmId) {
        activeConfirmResolved = true;
        dismissActiveConfirmModal(!!data.approved);
      }
    }

    function onConfirmTimeout(data) {
      if (!data) return;
      if (isForeignSessionEvent(data)) return;
      if (activeConfirmId && data.confirmId && data.confirmId !== activeConfirmId) {
        dropQueuedConfirm(data.confirmId);
        return;
      }
      if (!activeConfirmId || data.confirmId === activeConfirmId) {
        activeConfirmResolved = true;
        dismissActiveConfirmModal(false);
      }
    }

    // ---- checkpoint / harness 域 ----
    function onHarnessState(data) {
      if (!data) return;
      if (isForeignSessionEvent(data)) return;
      ctx.applyHarnessRestoreUi(!!data.canRestore, data.checkpointMessageIds);
      if (!get('userStopped') || data.state === 'idle') window.ChatPetBridge?.applyHarnessState?.(data.state);
      ctx.refreshSnapshotTimelinePanel();
    }

    function onCheckpointMessageIds(data) {
      if (isForeignSessionEvent(data)) return;
      if (!data || !UI) return;
      if (Array.isArray(data.ids) && data.ids.length
        && typeof UI.setCheckpointMessageIds === 'function') {
        UI.setCheckpointMessageIds(data.ids);
      }
      ctx.refreshSnapshotTimelinePanel();
    }

    // ---- 恢复 / 删除域 ----
    function onRuntimeRestored(data) {
      if (isForeignSessionEvent(data)) return;
      window.ChatPetBridge?.resetToIdle?.();
      set('runtimeRestoreInFlight', false);
      set('isStreaming', false);
      set('userStopped', false);
      WS.setProcessing(false);
      UI.setStreamingState(false);
      UI.clearReasoningStream();
      ctx.clearSessionExecutionFlow();
      if (window.ChatExecutionPlan) window.ChatExecutionPlan.clear();
      if (Session.invalidateStructuredCache) Session.invalidateStructuredCache();
      ctx.refreshChatHistoryAfterTurn(true, null, { force: true });
      ctx.syncSidebarWorkspace({ sessionId: Session.getActiveId ? Session.getActiveId() : 'default' });
      ctx.refreshSnapshotTimelinePanel();
      ctx.notifySnapshotRestoreAvailability();
    }

    function onRestoreFailed(data) {
      if (isForeignSessionEvent(data)) return;
      set('runtimeRestoreInFlight', false);
      ctx.notifySnapshotRestoreAvailability();
      const msg = (data && data.error) ? data.error : t('confirm.rollbackFailed');
      window.ChatPetBridge?.showError?.(msg);
      ctx.notifyUser(msg, 'error', { duration: 5000 });
      ctx.refreshSnapshotTimelinePanel();
    }

    function onMessageDeleted(data) {
      if (isForeignSessionEvent(data)) return;
      set('isStreaming', false);
      UI.setStreamingState(false);
      UI.clearReasoningStream();
      ctx.clearSessionExecutionFlow();
      if (window.ChatExecutionPlan) window.ChatExecutionPlan.clear();
      if (Session.invalidateStructuredCache) Session.invalidateStructuredCache();
      ctx.refreshChatHistoryAfterTurn(true);
      ctx.syncSidebarWorkspace({ sessionId: Session.getActiveId ? Session.getActiveId() : 'default' });
      ctx.refreshSnapshotTimelinePanel();
    }

    function onDeleteMessageFailed(data) {
      const msg = (data && data.error) ? data.error : t('confirm.deleteFailed');
      if (data && data.code === 'DELETE_MESSAGE_NOT_FOUND') {
        ctx.pullServerChatSnapshotAuthoritative((synced) => {
          if (synced) {
            ctx.notifyUser(t('confirm.missingMessage'), 'info', { duration: 4000 });
            return;
          }
          ctx.notifyUser(msg, 'error', { duration: 5000 });
        });
        return;
      }
      ctx.notifyUser(msg, 'error', { duration: 5000 });
    }

    WS.on('confirm', onConfirm);
    WS.on('confirm_resolved', onConfirmResolved);
    WS.on('confirm_timeout', onConfirmTimeout);
    WS.on('harness_state', onHarnessState);
    WS.on('checkpoint_message_ids', onCheckpointMessageIds);
    WS.on('checkpoint_captured', ctx.refreshSnapshotTimelinePanel);
    WS.on('runtime_restored', onRuntimeRestored);
    WS.on('restore_failed', onRestoreFailed);
    WS.on('message_deleted', onMessageDeleted);
    WS.on('delete_message_failed', onDeleteMessageFailed);
  }

  return {
    bind,
    dismissConfirmWithoutReply() {
      if (dismissConfirmWithoutReplyFn) dismissConfirmWithoutReplyFn();
    },
  };
})();

if (typeof window !== 'undefined') {
  window.ChatWsRestoreHandlers = ChatWsRestoreHandlers;
}
