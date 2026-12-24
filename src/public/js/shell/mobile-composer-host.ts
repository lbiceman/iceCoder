// @ts-nocheck
import { t } from '../i18n.ts';
/**
 * 移动端共享 Composer：复用 ChatPage 完整输入区（+ / 模型 / 命令 / @ / # / 附件）。
 * 通过 DOM  reparent 在工作首页与聊天详情间切换，不复制 Core 逻辑。
 */

/* exported MobileComposerHost */

export const MobileComposerHost = (() => {

  let hostEl = null;

  function ensureHost() {
    if (!hostEl) {
      hostEl = document.createElement('div');
      hostEl.id = 'mobile-chat-host';
      hostEl.className = 'mobile-chat-host mobile-chat-host--work-mode';
    }
    return hostEl;
  }

  function ensureChatPageMounted() {
    const host = ensureHost();
    if (window.ChatPage && typeof window.ChatPage.isMounted === 'function' && !window.ChatPage.isMounted()) {
      window.ChatPage.render(host);
    }
    return host;
  }

  function attachToSlot(slotEl) {
    if (!slotEl) return;
    const host = ensureChatPageMounted();
    host.classList.add('mobile-chat-host--work-mode');
    if (host.parentElement !== slotEl) {
      slotEl.appendChild(host);
    }
    if (window.ChatPage && typeof window.ChatPage.onActivate === 'function') {
      window.ChatPage.onActivate();
    }
  }

  function attachToChatCore(coreEl) {
    if (!coreEl) return;
    const host = ensureChatPageMounted();
    host.classList.remove('mobile-chat-host--work-mode');
    if (host.parentElement !== coreEl) {
      coreEl.appendChild(host);
    }
  }

  // The dashboard and conversation share one composer. Once the session is
  // active, handleSend must proceed immediately so that the first bubble can
  // switch the layout. Waiting for an existing bubble here causes recursion.
  let switching = false;
  function handleWorkPageSend() {
    const store = window.ChatSessionStore;
    if (switching) return true;
    if (!store || store.getActiveSessionId()) return false;
    switching = true;
    const input = hostEl?.querySelector('#chat-input');
    const draft = input?.value ?? input?.textContent;
    store.createSession(t('session.new'), session => {
      if (!session || (store.getActiveSessionId() && store.getActiveSessionId() !== session.id)) {
        switching = false;
        return;
      }
      store.switchSession(session.id, window.ChatWebSocket?.send, ok => {
        switching = false;
        if (!ok || store.getActiveSessionId() !== session.id || !input?.isConnected ||
            document.body.dataset.page !== 'work' || (input.value ?? input.textContent) !== draft) return;
        window.ChatPage?.triggerSend?.();
      });
    });
    return true;
  }

  function getHost() {
    return hostEl;
  }

  return {
    attachToSlot,
    attachToChatCore,
    handleWorkPageSend,
    ensureChatPageMounted,
    getHost,
  };
})();

if (typeof window !== 'undefined') {
  window.MobileComposerHost = MobileComposerHost;
}
