import { t } from '../i18n.ts';
import { matchCheckpoint, messageAliases } from '../models/checkpoint-match.ts';

type Action = 'delete' | 'restore' | 'reuse';
type Handler = (id: string, button: HTMLButtonElement) => void;
type ActionButton = HTMLButtonElement & { _actionBound?: boolean };
interface Handlers { onDelete?: Handler; onRestore?: Handler; onReuse?: Handler }

/** Coordinates checkpoint aliases, availability and action bindings on virtualized rows. */
export function createMessageActions(messagesRoot: () => HTMLElement | null) {
  const restoreUiState = { canRestore: true, checkpointIds: Object.create(null) as Record<string, boolean>, cursorMessageId: '', cursorRestored: false };
  const messageActionHandlers: Handlers = { onDelete: null, onRestore: null, onReuse: null };

  function rebindExistingMessageActionButtons() {
    const elMessages = messagesRoot();
    if (!elMessages) return;
    const deleteBtns = elMessages.querySelectorAll<ActionButton>('.msg-delete-btn');
    for (let i = 0; i < deleteBtns.length; i++) {
      const del = deleteBtns[i];
      if (!del._actionBound) bindMessageActionButton(del, 'delete', del.dataset.messageId || '');
    }
    const restoreBtns = elMessages.querySelectorAll<ActionButton>('.msg-restore-btn');
    for (let j = 0; j < restoreBtns.length; j++) {
      const res = restoreBtns[j];
      if (!res._actionBound) bindMessageActionButton(res, 'restore', res.dataset.messageId || '');
    }
    const reuseBtns = elMessages.querySelectorAll<ActionButton>('.msg-reuse-btn');
    for (let k = 0; k < reuseBtns.length; k++) {
      const reuse = reuseBtns[k];
      if (!reuse._actionBound) bindMessageActionButton(reuse, 'reuse', reuse.dataset.messageId || '');
    }
  }

  function setMessageActionHandlers(handlers: Handlers) {
    handlers = handlers || {};
    messageActionHandlers.onDelete = typeof handlers.onDelete === 'function' ? handlers.onDelete : null;
    messageActionHandlers.onRestore = typeof handlers.onRestore === 'function' ? handlers.onRestore : null;
    messageActionHandlers.onReuse = typeof handlers.onReuse === 'function' ? handlers.onReuse : null;
    rebindExistingMessageActionButtons();
  }

  function bindMessageActionButton(btn: ActionButton, type: Action, messageId: string) {
    if (!btn || btn._actionBound) return;
    btn._actionBound = true;
    let lastInvokeAt = 0;
    let touchMoved = false;

    function invoke(e: Event) {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      const now = Date.now();
      if (now - lastInvokeAt < 350) return;
      lastInvokeAt = now;
      const fn = type === 'delete'
        ? messageActionHandlers.onDelete
        : (type === 'reuse' ? messageActionHandlers.onReuse : messageActionHandlers.onRestore);
      if (typeof fn === 'function') fn(messageId, btn);
    }

    btn.addEventListener('click', invoke);
    btn.addEventListener('touchstart', () => {
      touchMoved = false;
    }, { passive: true });
    btn.addEventListener('touchmove', () => {
      touchMoved = true;
    }, { passive: true });
    btn.addEventListener('touchend', (e) => {
      if (touchMoved) return;
      invoke(e);
    });
  }

  function restoreButtonIconSvg() {
    return window.AppIcon ? window.AppIcon.html('restore', { width: 12, className: 'msg-restore-icon' }) : '';
  }

  function deleteButtonIconSvg() {
    return window.AppIcon ? window.AppIcon.html('trash', { width: 12, className: 'msg-delete-icon' }) : '';
  }

  function reuseButtonIconSvg() {
    return window.AppIcon ? window.AppIcon.html('reinput', { width: 12, className: 'msg-reuse-icon' }) : '';
  }

  function createRestoreButton(messageId: string, sentAt: number | null | undefined) {
    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'msg-restore-btn';
    restoreBtn.innerHTML = restoreButtonIconSvg();
    if (window.AppIcon) window.AppIcon.hydrate(restoreBtn);
    restoreBtn.dataset.messageId = messageId;
    if (sentAt) restoreBtn.dataset.sentAt = String(sentAt);
    restoreBtn.setAttribute('aria-label', t('chat.rollback'));
    bindMessageActionButton(restoreBtn, 'restore', messageId);
    applyRestoreButtonState(restoreBtn);
    return restoreBtn;
  }

  function createReuseButton(messageId: string, sentAt: number | null | undefined) {
    const reuseBtn = document.createElement('button');
    reuseBtn.type = 'button';
    reuseBtn.className = 'msg-reuse-btn';
    reuseBtn.innerHTML = reuseButtonIconSvg();
    if (window.AppIcon) window.AppIcon.hydrate(reuseBtn);
    reuseBtn.dataset.messageId = messageId;
    if (sentAt) reuseBtn.dataset.sentAt = String(sentAt);
    reuseBtn.setAttribute('aria-label', t('chat.reuse'));
    reuseBtn.title = t('chat.reuseTip');
    bindMessageActionButton(reuseBtn, 'reuse', messageId);
    return reuseBtn;
  }

  function createDeleteButton(messageId: string, sentAt: number | null | undefined) {
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'msg-delete-btn';
    deleteBtn.innerHTML = deleteButtonIconSvg();
    if (window.AppIcon) window.AppIcon.hydrate(deleteBtn);
    deleteBtn.dataset.messageId = messageId;
    if (sentAt) deleteBtn.dataset.sentAt = String(sentAt);
    deleteBtn.setAttribute('aria-label', t('chat.deleteMessage'));
    deleteBtn.title = t('chat.deleteMessage');
    bindMessageActionButton(deleteBtn, 'delete', messageId);
    return deleteBtn;
  }

  function createUserMessageActions(messageId: string, sentAt: number | null | undefined) {
    const actions = document.createElement('div');
    actions.className = 'msg-label-actions';
    actions.appendChild(createReuseButton(messageId, sentAt));
    actions.appendChild(createDeleteButton(messageId, sentAt));
    actions.appendChild(createRestoreButton(messageId, sentAt));
    return actions;
  }

  function ensureUserMessageActionButtons() {
    const elMessages = messagesRoot();
    if (!elMessages) return;
    const userEls = elMessages.querySelectorAll('.message.user[data-message-id]');
    for (let i = 0; i < userEls.length; i++) {
      const el = userEls[i];
      const mid = el.getAttribute('data-message-id');
      if (!mid) continue;
      const row = el.querySelector('.msg-label-row');
      if (!row) continue;
      const existingActions = row.querySelector('.msg-label-actions');
      if (existingActions) {
        if (!existingActions.querySelector('.msg-reuse-btn')) {
          const timeEl = row.querySelector<HTMLTimeElement>('.msg-time');
          const sentAt = timeEl && timeEl.dateTime ? Date.parse(timeEl.dateTime) : null;
          existingActions.insertBefore(createReuseButton(mid, sentAt), existingActions.firstChild);
        }
        continue;
      }
      const looseDelete = row.querySelector('.msg-delete-btn');
      const looseRestore = row.querySelector('.msg-restore-btn');
      if (looseDelete) looseDelete.remove();
      if (looseRestore) looseRestore.remove();
      const sentAt = el.querySelector<HTMLTimeElement>('.msg-time') && el.querySelector<HTMLTimeElement>('.msg-time').dateTime
        ? Date.parse(el.querySelector<HTMLTimeElement>('.msg-time').dateTime)
        : null;
      row.appendChild(createUserMessageActions(mid, sentAt));
    }
  }

  function ensureRestoreButtonsOnUserMessages() {
    ensureUserMessageActionButtons();
  }

  let refreshQueued = false;
  function refreshRestoreButtonsAfterVirtual() {
    ensureRestoreButtonsOnUserMessages();
    refreshRestoreButtonsVisibility();
    // 虚拟历史 refresh 是 rAF 异步重绘；不要为了改按钮态去拆 DOM。
    // 若别处触发了重绘，下一帧再刷一次，避免 --ready 被冲掉。
    if (!refreshQueued && typeof requestAnimationFrame === 'function') {
      refreshQueued = true;
      requestAnimationFrame(() => {
        refreshQueued = false;
        ensureRestoreButtonsOnUserMessages();
        refreshRestoreButtonsVisibility();
      });
    }
  }

  function setCheckpointMessageIds(ids: string[]) {
    const map: Record<string, boolean> = Object.create(null);
    if (Array.isArray(ids)) {
      for (let i = 0; i < ids.length; i++) {
        if (ids[i]) map[ids[i]] = true;
      }
    }
    restoreUiState.checkpointIds = map;
    refreshRestoreButtonsAfterVirtual();
  }

  function setCursorMessageId(messageId: string, restored: boolean) {
    const next = messageId ? String(messageId) : '';
    const nextRestored = !!next && !!restored;
    if (restoreUiState.cursorMessageId === next && restoreUiState.cursorRestored === nextRestored) {
      refreshRestoreButtonsVisibility();
      return;
    }
    restoreUiState.cursorMessageId = next;
    restoreUiState.cursorRestored = nextRestored;
    refreshRestoreButtonsAfterVirtual();
  }

  function getCursorMessageId() {
    if (restoreUiState.cursorMessageId) return restoreUiState.cursorMessageId;
    try {
      if (window.ChatExecutionPlan
        && typeof window.ChatExecutionPlan.getSnapshotCursorMessageId === 'function') {
        return window.ChatExecutionPlan.getSnapshotCursorMessageId() || '';
      }
    } catch (_e) { /* ignore */ }
    return '';
  }

  function isCursorRestored() {
    if (restoreUiState.cursorRestored) return true;
    try {
      if (window.ChatExecutionPlan
        && typeof window.ChatExecutionPlan.isSnapshotCursorRestored === 'function') {
        return !!window.ChatExecutionPlan.isSnapshotCursorRestored();
      }
    } catch (_e) { /* ignore */ }
    return false;
  }

  function isCurrentRestoreCursor(messageId: string, sentAt: number | null | undefined) {
    const cursor = getCursorMessageId();
    if (!cursor || !messageId) return false;
    const aliases = collectMessageIdAliases(messageId);
    if (aliases.includes(cursor)) return true;
    const cursorAliases = collectMessageIdAliases(cursor);
    for (let i = 0; i < aliases.length; i++) {
      if (cursorAliases.includes(aliases[i])) return true;
    }
    try {
      if (window.ChatExecutionPlan
        && typeof window.ChatExecutionPlan.isSnapshotCursorMessage === 'function'
        && window.ChatExecutionPlan.isSnapshotCursorMessage(messageId)) {
        return true;
      }
    } catch (_e) { /* ignore */ }
    const resolved = resolveCheckpointMessageId(messageId, sentAt);
    return !!(resolved && (resolved === cursor || cursorAliases.includes(resolved)));
  }

  /** 已回滚到该节点才隐藏回滚；仅「当前位置」仍展示。 */
  function shouldHideRestoreAtCursor(messageId: string, sentAt: number | null | undefined) {
    if (!isCursorRestored()) return false;
    if (isCurrentRestoreCursor(messageId, sentAt)) return true;
    try {
      if (window.ChatExecutionPlan
        && typeof window.ChatExecutionPlan.isSnapshotRestoreHidden === 'function') {
        return !!window.ChatExecutionPlan.isSnapshotRestoreHidden(messageId);
      }
    } catch (_e) { /* ignore */ }
    return false;
  }

  /** 把时间轴等权威来源的 id 并入，不覆盖已有集合。 */
  function mergeCheckpointMessageIds(ids: string[]) {
    if (!Array.isArray(ids) || !ids.length) {
      refreshRestoreButtonsVisibility();
      return;
    }
    let changed = false;
    for (let i = 0; i < ids.length; i++) {
      if (!ids[i] || restoreUiState.checkpointIds[ids[i]]) continue;
      restoreUiState.checkpointIds[ids[i]] = true;
      changed = true;
    }
    if (!changed) {
      refreshRestoreButtonsVisibility();
      return;
    }
    refreshRestoreButtonsAfterVirtual();
  }

  // Share the same immutable list while updating all visible buttons, then release it.
  let renderUsers: Parameters<typeof messageAliases>[1] | undefined;
  function collectUserMessages() {
    if (renderUsers) return renderUsers;
    try {
      if (!window.ChatSession || typeof window.ChatSession.getMessages !== 'function') return [];
      const msgs = window.ChatSession.getMessages() || [];
      const users: Parameters<typeof messageAliases>[1][number][] = [];
      for (let i = 0; i < msgs.length; i++) {
        if (msgs[i] && msgs[i].role === 'user') users.push(msgs[i]);
      }
      return users;
    } catch (_e) {
      return [];
    }
  }

  function collectMessageIdAliases(messageId: string) {
    return messageAliases(messageId, collectUserMessages());
  }

  function getSnapshotCheckpointEntriesSafe() {
    try {
      if (window.ChatExecutionPlan
        && typeof window.ChatExecutionPlan.getSnapshotCheckpointEntries === 'function') {
        const entries = window.ChatExecutionPlan.getSnapshotCheckpointEntries();
        return Array.isArray(entries) ? entries : [];
      }
    } catch (_e) { /* ignore */ }
    return [];
  }

  function idHasKnownCheckpoint(id: string) {
    if (!id) return false;
    if (restoreUiState.checkpointIds[id]) return true;
    try {
      if (window.ChatExecutionPlan
        && typeof window.ChatExecutionPlan.hasSnapshotCheckpoint === 'function') {
        return !!window.ChatExecutionPlan.hasSnapshotCheckpoint(id);
      }
    } catch (_e) { /* ignore */ }
    return false;
  }

  function findCheckpointId(messageId: string, sentAt: number | null | undefined) {
    const users = collectUserMessages();
    const aliases = messageAliases(messageId, users);
    const known = aliases.find(idHasKnownCheckpoint);
    if (known) return known;
    return matchCheckpoint(messageId, sentAt, users, getSnapshotCheckpointEntriesSafe(), aliases)?.messageId;
  }

  function hasCheckpointForMessage(messageId: string, sentAt: number | null | undefined) {
    return !!findCheckpointId(messageId, sentAt);
  }

  function resolveCheckpointMessageId(messageId: string, sentAt: number | null | undefined) {
    return findCheckpointId(messageId, sentAt) || messageId;
  }

  /** 与状态快照同一套门闩：WS.canRestoreRuntime = harnessCanRestore && !processing。 */
  function isChatRestoreAllowed() {
    try {
      if (window.ChatWebSocket && typeof window.ChatWebSocket.canRestoreRuntime === 'function') {
        return !!window.ChatWebSocket.canRestoreRuntime();
      }
    } catch (_e) { /* ignore */ }
    return !!restoreUiState.canRestore;
  }

  function applyRestoreButtonState(btn: ActionButton) {
    if (!btn) return;
    const mid = btn.dataset.messageId || btn.getAttribute('data-message-id') || '';
    const sentAtRaw = btn.dataset.sentAt || btn.getAttribute('data-sent-at') || '';
    const sentAt = sentAtRaw ? Number(sentAtRaw) : NaN;
    const atCursor = shouldHideRestoreAtCursor(mid, isFinite(sentAt) ? sentAt : undefined);
    btn.hidden = atCursor;
    if (atCursor) {
      btn.disabled = true;
      btn.classList.remove('msg-restore-btn--ready');
      btn.title = t('chat.alreadyThereLabel');
      btn.setAttribute('aria-label', t('chat.alreadyThereLabel'));
      return;
    }
    const visible = hasCheckpointForMessage(mid, isFinite(sentAt) ? sentAt : undefined);
    const can = isChatRestoreAllowed();
    btn.classList.toggle('msg-restore-btn--ready', visible);
    btn.disabled = !visible || !can;
    btn.title = !visible
      ? t('etl.noCheckpointShort')
      : (can ? t('chat.rollback') : t('etl.waitRollbackShort'));
    btn.setAttribute('aria-label', btn.title);
  }

  function refreshRestoreButtonsVisibility() {
    const elMessages = messagesRoot();
    if (!elMessages) return;
    const restoreButtons = elMessages.querySelectorAll<ActionButton>('.msg-restore-btn');
    renderUsers = collectUserMessages();
    try {
      for (const button of restoreButtons) applyRestoreButtonState(button);
    } finally { renderUsers = undefined; }
    const can = isChatRestoreAllowed();
    const deleteButtons = elMessages.querySelectorAll<ActionButton>('.msg-delete-btn');
    for (let j = 0; j < deleteButtons.length; j++) {
      const delBtn = deleteButtons[j];
      delBtn.disabled = !can;
      delBtn.title = can
        ? t('chat.deleteAndReply')
        : t('chat.waitDeleteBare');
    }
  }

  function setRestoreAvailability(canRestore: boolean) {
    restoreUiState.canRestore = !!canRestore;
    refreshRestoreButtonsVisibility();
  }

  return {
    setRestoreAvailability,
    setCheckpointMessageIds,
    mergeCheckpointMessageIds,
    setCursorMessageId,
    isCurrentRestoreCursor,
    shouldHideRestoreAtCursor,
    isCursorRestored,
    hasCheckpointForMessage,
    resolveCheckpointMessageId,
    isChatRestoreAllowed,
    refreshRestoreButtonsVisibility,
    setMessageActionHandlers,
    createUserMessageActions,
  };
}
