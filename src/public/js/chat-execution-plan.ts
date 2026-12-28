import { createPanelLayout } from './views/panel-layout.ts';
import { createPlanSteps } from './views/plan-steps.ts';
import { createRoundStatus } from './models/round-status.ts';
import { createRoundTimeline } from './views/round-timeline.ts';
import { createChapterTimeline } from './views/chapter-timeline.ts';
import { createActivitySheet } from './views/activity-sheet.ts';
import { copyFlowRecords, indexFlowRecords, createFlowPersistence } from './models/flow-snapshot.ts';
import { getLocale, t } from './i18n.ts';
import { chapterKey, createChapterDirectory } from './models/chapter-directory.ts';
import { createHistoricalRoundView } from './views/historical-round.ts';
import { createCheckpointTimeline } from './models/checkpoint-timeline.ts';
import { createSnapshotFilesView } from './views/snapshot-files.ts';
import { createChapterScene } from './views/chapter-scene.ts';
import { createWorkspaceSummary } from './views/workspace-summary.ts';
import { createWorkspaceSwitch } from './views/workspace-switch.ts';
import { countFinished, hasSafePlanShape, isPlanComplete, pickActiveStep, hasRunningStep } from './models/plan-progress.ts';
import { formatElapsedHuman, formatStepDuration, formatToolDuration, formatThousands, formatCompactCount } from './models/plan-format.ts';
import {
  clamp40, extractToolTarget, formatToolArgsPreview,
  inferToolIntent, isWriteTool, shortPath, toolStatusClass,
} from './models/tool-activity.ts';
/**
 * 执行透明层（ETL）— 右侧停靠侧边栏。
 *
 * 结构：头部 → 工作台（上：检查点章节 / 下：本章执行流）→ 文件层 → Footer。
 * 点章节打开下边执行流；回滚按钮在章节标题右侧，逻辑复用现有检查点回滚。
 * Observer 红线：只消费事件、不影响事件；所有入口 try/catch，异常降级为空 UI，绝不 throw 冒泡。
 */

/* exported ChatExecutionPlan */

export const ChatExecutionPlan = (() => {

  const PANEL_ID = 'exec-transparency-panel';

  const MAX_TOOL_HISTORY = 4000;
  const MAX_ROUND_HISTORY = 400;

  function listSep() {
    return getLocale() === 'en' ? ', ' : '、';
  }

  function clauseSep() {
    return getLocale() === 'en' ? '; ' : '；';
  }

  function isRunningPlaceholder(text) {
    return text === '正在执行' || text === 'Working' || text === t('etl.runningNow');
  }

  let currentPlan = null;
  let frozenPlanId = null;
  let visible = false;
  let capabilityEnabled = true;
  let pageActive = true;
  let minimized = false;

  let rootEl = null;
  let summary = null;
  let listEl = null;
  let currentStepEl = null;
  let emptyStateEl = null;
  let llmActivityEl = null;
  let taskOverviewEl = null;
  let roundTimelineEl = null;
  let snapshotFilesEl = null;
  /** 底栏弹出层：'' 关闭；files 变更文件；tools 本会话工具名。 */

  let snapshotRestoreHandler = null;
  let snapshotCanRestoreFn = null;
  const checkpointTimeline = createCheckpointTimeline({
    activeSession: getActiveSessionIdForSnapshot,
    request: (url, init) => fetch(url, init),
    onChange: renderCheckpointTimeline,
    onReset: () => scene.resetChapterSceneCache(),
    onError: safeWarn,
  });
  const {
    hasSnapshotCheckpoint, getSnapshotCheckpointEntries, getSnapshotCursorMessageId,
    isSnapshotCursorMessage, isSnapshotCursorRestored, isSnapshotRestoreHidden,
    schedule: scheduleSnapshotTimelineRefresh,
  } = checkpointTimeline;
  const paintSnapshotFiles = createSnapshotFilesView({
    activeSession: getActiveSessionIdForSnapshot,
    notify: notifySnapshotFileOpen,
    warn: safeWarn,
  });
  const scene = createChapterScene({
    checkpointTimeline, getSelectedChapter, getActiveSessionIdForSnapshot,
    isSyntheticLiveId, renderChapterDirectory: () => renderChapterDirectory(), safeWarn, isWriteTool,
  });
  const { renderChapterScene, fetchChapterScenes, fillChapterSceneLine } = scene;

  // 挂载模式与承载容器：桌面 = 右侧停靠 aside；移动 = 顶部条 + 底部 sheet（设计 §6）。
  let mountedMode = null;      // 'desktop' | 'mobile'
  let workspaceSlot = null;
  let hostEl = null;          // 承载工作台/footer 的容器（桌面=rootEl，移动=mobileSheetEl）
  let mobileBarEl = null;      // 移动端顶部一行入口「执行 X/N ▸」
  let mobileSheetEl = null;    // 移动端底部 sheet
  let mobileBackdropEl = null; // 移动端 sheet 蒙层

  let tickTimer = null;
  let turnStartedAt = null;
  let turnEndedAt = null;
  let resizeBound = false;
  let footerStats = { totalTokenUsage: null, totalToolCalls: null };
  let toolRecords = [];
  let toolRecordById = Object.create(null);
  let toolCallIds = Object.create(null);
  let uniqueToolCallCount = 0;
  let authoritativeToolCalls = null;
  let calibratedUniqueToolCount = 0;

  // LLM 当前动作：仅记录最近一次工具调用及其是否已返回；不读取任何 reasoning/thinking 文本。
  let lastTool = { toolCallId: '', toolName: '', pending: false, ts: 0 };
  // 本轮模型循环，只保存结构化执行信息；绝不保存 thinking/reasoning 正文。
  let roundRecords = [];
  let roundRecordByIteration = Object.create(null);

  const { registerFlowPersist, scheduleFlowPersist, flushFlowPersist, cancelFlowPersist } =
    createFlowPersistence(safeWarn);
  /** 已封存的历史章（不含当前活章）。 */
  let sealedChapters = [];
  /** 当前活章元数据：{ messageId, preview, startedAt, markers, status } */
  let liveChapterMeta = null;
  const directory = createChapterDirectory();
  let chapterTimelineEl = null;
  let sealedToolCount = 0;

  function safeWarn(where, err) {
    try {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn(`[ChatExecutionPlan] ${where} 降级：`, err);
      }
    } catch (_e) { /* ignore */ }
  }

  function safeSetTitle(el, text) {
    if (!el) return;
    try {
      el.title = text == null ? '' : String(text);
    } catch (_e) { /* tooltip 能力缺失时忽略 */ }
  }

  // ── 偏好读取（EtlPrefs）──

  function pref(key, fallback) {
    try {
      if (window.EtlPrefs && typeof window.EtlPrefs.getKey === 'function') {
        const v = window.EtlPrefs.getKey(key);
        return v === undefined ? fallback : v;
      }
    } catch (_e) { /* ignore */ }
    return fallback;
  }

  /** 面板是否被抑制：主开关 showTransparencyPanel 关闭即抑制（默认关）。 */
  function isPanelSuppressed() {
    try {
      return !pref('showTransparencyPanel', false);
    } catch (_e) {
      return true;
    }
  }

  function isMobileShell() {
    try {
      return document.documentElement.getAttribute('data-shell') === 'mobile';
    } catch (_e) {
      return false;
    }
  }

  function grabHostRefs(host) {
    const switches = createWorkspaceSwitch('summary', closeSummary);
    summary = createWorkspaceSummary(switches.group, {
      session: getActiveSessionIdForSnapshot,
      open: openSummaryDetail,
      showList: toggleDockSheet,
    });
    summary.root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || document.documentElement.classList.contains('agent-drawer-open')) return;
      event.stopPropagation();
      closeSummary();
    });
    host.append(summary.root);
    listEl = host.querySelector('#exec-plan-list');
    currentStepEl = host.querySelector('#etl-current-step');
    emptyStateEl = host.querySelector('.etl-plan-empty');
    llmActivityEl = host.querySelector('#etl-llm-activity');
    taskOverviewEl = host.querySelector('#etl-task-overview');
    roundTimelineEl = host.querySelector('#etl-round-timeline');
    chapterTimelineEl = host.querySelector('#etl-chapter-timeline');
    snapshotFilesEl = host.querySelector('#etl-snapshot-files');
    scene.mount(host);
    bindRoundTimelineEvents();
    bindChapterTimelineEvents();
    bindFilesSheetControls();
    bindWorkbenchSplitter();
    renderDockSheet();
    if (window.EtlShellDock && typeof window.EtlShellDock.mount === 'function') {
      const dockHost = host.querySelector('#etl-shell-dock-host');
      if (dockHost) window.EtlShellDock.mount(dockHost);
      if (window.ChatPage && typeof window.ChatPage.syncShellDockOnMount === 'function') {
        window.ChatPage.syncShellDockOnMount();
      }
    }
  }

  function ensureMounted() {
    try {
      const wantMobile = isMobileShell();
      const wantMode = wantMobile ? 'mobile' : 'desktop';
      if (mountedMode === wantMode) return hostEl;
      // 运行时 shell 切换（罕见）：拆除旧挂载后重挂对应形态。
      if (mountedMode) teardownMounts();
      if (wantMobile) mountMobile();
      else mountDesktop();
      bindResize();
      return hostEl;
    } catch (e) {
      safeWarn('ensureMounted', e);
      teardownMounts();
      return null;
    }
  }

  function teardownMounts() {
    summary?.dispose();
    summary = null;
    disposeResizers();
    try {
      stopTick();
      if (rootEl && rootEl.parentNode) rootEl.parentNode.removeChild(rootEl);
      if (mobileBarEl && mobileBarEl.parentNode) mobileBarEl.parentNode.removeChild(mobileBarEl);
      if (mobileSheetEl && mobileSheetEl.parentNode) mobileSheetEl.parentNode.removeChild(mobileSheetEl);
      if (mobileBackdropEl && mobileBackdropEl.parentNode) mobileBackdropEl.parentNode.removeChild(mobileBackdropEl);
      document.body.classList.remove('etl-panel-open', 'etl-msheet-open', 'etl-splitter-dragging', 'pane-resizing');
      syncPetVisibility(false);
    } catch (_e) { /* ignore */ }
    rootEl = null;
    mobileBarEl = null;
    mobileSheetEl = null;
    mobileBackdropEl = null;
    hostEl = null;
    listEl = null;
    currentStepEl = null;
    emptyStateEl = null;
    llmActivityEl = null;
    taskOverviewEl = null;
    roundTimelineEl = null;
    chapterTimelineEl = null;
    snapshotFilesEl = null;
    scene.detach();
    unbindRoundTimelineEvents();
    unbindChapterTimelineEvents();
    unbindFilesSheetControls();
    mountedMode = null;
    if (window.EtlShellDock && typeof window.EtlShellDock.resetMount === 'function') {
      window.EtlShellDock.resetMount();
    }
  }

  function mountDesktop() {
    rootEl = document.createElement('aside');
    rootEl.id = PANEL_ID;
    rootEl.className = 'etl-panel';
    rootEl.setAttribute('role', 'complementary');
    rootEl.setAttribute('aria-label', t('etl.workbench'));
    rootEl.setAttribute('aria-hidden', 'true');

    rootEl.innerHTML =
      `<div class="etl-panel-resizer" role="separator" aria-orientation="vertical" tabindex="0" aria-label="${t('etl.resize')}" aria-valuemin="${PANEL_WIDTH_MIN}" aria-valuemax="${PANEL_WIDTH_MAX}"></div><div class="etl-main-scroll">${sharedBodyHtml()}</div><div class="etl-shell-dock-host" id="etl-shell-dock-host"></div>`;

    document.body.appendChild(rootEl);
    hostEl = rootEl;
    mountedMode = 'desktop';
    grabHostRefs(rootEl);
    bindPanelResizer(rootEl);
  }

  /** 移动端：顶部一行入口 + 底部 sheet（与桌面同一工作台，无 Tab）。 */
  function mountMobile() {

    mobileBarEl = document.createElement('button');
    mobileBarEl.type = 'button';
    mobileBarEl.className = 'etl-mbar';
    mobileBarEl.setAttribute('aria-label', t('etl.expand'));
    mobileBarEl.innerHTML = `<span class="etl-mbar-text">${t('etl.barLabel', { arrow: '▸' })}</span>`;
    mobileBarEl.addEventListener('click', () => {
      if (minimized) expand();
      else minimize();
    });

    mobileBackdropEl = document.createElement('div');
    mobileBackdropEl.className = 'etl-mbackdrop';
    mobileBackdropEl.addEventListener('click', () => {
      minimize();
    });

    mobileSheetEl = document.createElement('aside');
    mobileSheetEl.id = PANEL_ID;
    mobileSheetEl.className = 'etl-msheet';
    mobileSheetEl.setAttribute('role', 'complementary');
    mobileSheetEl.setAttribute('aria-label', t('etl.workbench'));
    mobileSheetEl.setAttribute('aria-hidden', 'true');
    mobileSheetEl.innerHTML =
      `<div class="etl-msheet-handle" aria-hidden="true"></div><div class="etl-main-scroll">${sharedBodyHtml()}</div><div class="etl-shell-dock-host" id="etl-shell-dock-host"></div>`;

    document.body.appendChild(mobileBackdropEl);
    document.body.appendChild(mobileSheetEl);
    document.body.appendChild(mobileBarEl);

    hostEl = mobileSheetEl;
    mountedMode = 'mobile';
    grabHostRefs(mobileSheetEl);
    bindMobileEscape();
    layoutMobileBar();
  }

  let mobileEscapeBound = false;
  function bindMobileEscape() {
    if (mobileEscapeBound) return;
    mobileEscapeBound = true;
    document.addEventListener('keydown', (event) => {
      try {
        if (event.key === 'Escape' && mountedMode === 'mobile' && !document.documentElement.classList.contains('agent-drawer-open')
          && mobileSheetEl && mobileSheetEl.classList.contains('etl-msheet--open')) {
          minimize();
        }
      } catch (e) {
        safeWarn('mobileEscape', e);
      }
    });
  }

  function bindResize() {
    if (resizeBound) return;
    resizeBound = true;
    window.addEventListener('resize', onResizeReflow);
  }

  let resizeTimer = null;
  function onResizeReflow() {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      try {
        if (mountedMode === 'mobile') {
          layoutMobileBar();
        } else if (rootEl && rootEl.classList.contains('etl-panel--open')) {
          layoutTop();
        }
      } catch (_e) { /* ignore */ }
    }, 80);
  }

  /** #top-nav 或窗口顶栏的底缘（都不存在则 0） */
  function navBottom() {
    let top = 0;
    try {
      const nav = document.getElementById('top-nav');
      if (nav && nav.getBoundingClientRect) {
        top = Math.max(0, nav.getBoundingClientRect().bottom);
      }
      const caption = document.querySelector('.window-caption');
      if (caption && caption.getBoundingClientRect) {
        top = Math.max(top, caption.getBoundingClientRect().bottom);
      }
    } catch (_e) { /* ignore */ }
    return top;
  }

  /** 桌面：top 由 #top-nav 底缘决定（不存在则贴顶） */
  function layoutTop() {
    if (!rootEl) return;
    rootEl.style.top = `${navBottom()}px`;
  }

  /** 移动：顶部条贴 #top-nav 底缘。 */
  function layoutMobileBar() {
    if (!mobileBarEl) return;
    mobileBarEl.style.top = `${navBottom()}px`;
  }

  // ── 显隐控制 ──

  /**
   * 面板展开时藏起宠物。
   * panelCoversPet 为真表示面板/抽屉正盖住聊天区。
   */
  function syncPetVisibility(panelCoversPet) {
    document.body.classList.toggle('etl-pet-hidden-by-panel', !!panelCoversPet);
  }

  // The mobile work home shares the chat shell, but opens its summary only on request.
  function summaryPageActive() {
    return pageActive || (document.body.dataset.page === 'work' && document.body.classList.contains('summary-requested'));
  }

  /** 是否应呈现透明层（桌面面板 / 移动顶部条的共同前置条件）。 */
  function shouldShow() {
    if (isPanelSuppressed()) return false;
    if (!capabilityEnabled) return false;
    if (!summaryPageActive()) return false;
    if (!visible) return false;
    return true;
  }

  /** 当前形态是否处于「呈现中」（供 tick 判活）。 */
  function isShowing() {
    if (workspaceSlot && hostEl?.parentNode === workspaceSlot) return !!workspaceSlot.getClientRects().length;
    if (mountedMode === 'mobile') {
      return !!(mobileBarEl && mobileBarEl.classList.contains('etl-mbar--open'));
    }
    return !!(rootEl && rootEl.classList.contains('etl-panel--open'));
  }

  function applyVisibility() {
    try {
      document.body.classList.toggle('summary-disabled', !capabilityEnabled || isPanelSuppressed());
      if (workspaceSlot) {
        const available = capabilityEnabled && !isPanelSuppressed();
        workspaceSlot.dataset.unavailable = !available ? 'true' : 'false';
        // The mobile work home shares the composer but has no standalone activity sheet.
        if (available && (pageActive || document.body.dataset.page === 'work')) {
          const previous = hostEl;
          const panel = ensureMounted();
          if (panel) {
            if (panel.parentNode !== workspaceSlot) workspaceSlot.append(panel);
            closeSheetDom();
            document.body.classList.remove('etl-panel-open');
            syncPetVisibility(false);
            mobileBarEl?.classList.remove('etl-mbar--open');
            panel.classList.remove('etl-panel--open');
            panel.setAttribute('aria-hidden', 'false');
            if (panel !== previous) fullRender();
            startTick();
            return;
          }
          workspaceSlot.dataset.unavailable = 'true';
        }
        if (hostEl?.parentNode === workspaceSlot) document.body.append(hostEl);
      }
      // 主开关关闭时不得残留面板 DOM；计划状态仍保留，重新开启时再按需挂载。
      if (isPanelSuppressed()) {
        teardownMounts();
        return;
      }
      if (!capabilityEnabled || !summaryPageActive()) {
        if (rootEl) {
          rootEl.classList.remove('etl-panel--open');
          rootEl.setAttribute('aria-hidden', 'true');
        }
        if (mobileBarEl) mobileBarEl.classList.remove('etl-mbar--open');
        closeSheetDom();
        document.body.classList.remove('etl-panel-open');
        syncPetVisibility(false);
        stopTick();
        return;
      }
      if (isMobileShell()) {
        applyVisibilityMobile();
        if (shouldShow() && !minimized) summary?.onShow();
        return;
      }
      if (shouldShow()) {
        ensureMounted();
        applyPanelWidth();
        layoutTop();
      }
      if (shouldShow() && !minimized) {
        rootEl.classList.add('etl-panel--open');
        rootEl.setAttribute('aria-hidden', 'false');
        document.body.classList.add('etl-panel-open');
        summary?.onShow();
        syncPetVisibility(true);
        startTick();
      } else {
        if (rootEl) {
          rootEl.classList.remove('etl-panel--open');
          rootEl.setAttribute('aria-hidden', 'true');
        }
        document.body.classList.remove('etl-panel-open');
        syncPetVisibility(false);
        stopTick();
      }
    } catch (e) {
      safeWarn('applyVisibility', e);
      teardownMounts();
    }
  }

  // Reuse the live panel, including its listeners, chapter selection and shell dock.
  // Docking must never change the user's standalone visibility preferences.
  function setWorkspaceSlot(slot) {
    if (!slot && workspaceSlot && hostEl?.parentNode === workspaceSlot) {
      document.body.append(hostEl);
      hostEl.setAttribute('aria-hidden', 'true');
    }
    workspaceSlot = slot;
    applyVisibility();
  }

  /**
   * 移动端：顶部条常驻入口 + 底部 sheet（设计 §6）。
   * `minimized` 复用为「sheet 是否收起」：panelDefaultExpanded=true → 默认展开 sheet；
   * =false 时桥调用 minimize() 收起，仅留顶部条。panelWidth 不适用（sheet 占满宽度）。
   */
  function applyVisibilityMobile() {
    ensureMounted();
    if (shouldShow()) {
      layoutMobileBar();
      if (mobileBarEl) mobileBarEl.classList.add('etl-mbar--open');
      updateMobileBar();
      if (!minimized) openSheetDom();
      else closeSheetDom();
      startTick();
    } else {
      if (mobileBarEl) mobileBarEl.classList.remove('etl-mbar--open');
      closeSheetDom();
      stopTick();
    }
  }

  function openSheetDom() {
    if (!mobileSheetEl) return;
    mobileSheetEl.classList.add('etl-msheet--open');
    mobileSheetEl.setAttribute('aria-hidden', 'false');
    if (mobileBackdropEl) mobileBackdropEl.classList.add('etl-mbackdrop--open');
    document.body.classList.add('etl-msheet-open');
    syncPetVisibility(true);
    if (mobileBarEl) mobileBarEl.classList.add('is-expanded');
  }

  function closeSheetDom() {
    if (mobileSheetEl) {
      mobileSheetEl.classList.remove('etl-msheet--open');
      mobileSheetEl.setAttribute('aria-hidden', 'true');
    }
    if (mobileBackdropEl) mobileBackdropEl.classList.remove('etl-mbackdrop--open');
    document.body.classList.remove('etl-msheet-open');
    if (mobileBarEl) mobileBarEl.classList.remove('is-expanded');
    syncPetVisibility(false);
  }

  function updateMobileBar() {
    if (!mobileBarEl) return;
    const textEl = mobileBarEl.querySelector('.etl-mbar-text');
    if (!textEl) return;
    const arrow = minimized ? '▸' : '▾';
    if (currentPlan && currentPlan.steps && currentPlan.steps.length) {
      const total = currentPlan.steps.length;
      const done = countFinished(currentPlan.steps);
      textEl.textContent = t('etl.progress', { done, total, arrow });
    } else {
      textEl.textContent = t('etl.barLabel', { arrow });
    }
  }

  function startTick() {
    if (tickTimer || (isPlanComplete(currentPlan) && turnStartedAt === null)) return;
    tickTimer = setInterval(() => {
      try {
        if (!isShowing()) {
          stopTick();
          return;
        }
        updateLiveTimes();
        if (isPlanComplete(currentPlan) && !hasRunningStep(currentPlan) && turnEndedAt !== null) {
          stopTick();
        }
      } catch (e) {
        safeWarn('tick', e);
        stopTick();
      }
    }, 1000);
  }

  function stopTick() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function updateLiveTimes() {
    // 当前步骤卡耗时
    if (currentStepEl && currentPlan) {
      const active = pickActiveStep(currentPlan);
      const elapsedEl = currentStepEl.querySelector('.etl-cs-elapsed');
      if (elapsedEl && active) elapsedEl.textContent = formatStepDuration(active);
    }
    // 列表内运行中步骤耗时
    if (listEl && currentPlan && currentPlan.steps) {
      for (let i = 0; i < currentPlan.steps.length; i++) {
        const st = currentPlan.steps[i];
        if (st.status === 'running' && typeof st.startedAt === 'number' && typeof st.endedAt !== 'number') {
          const node = listEl.querySelector(`.exec-plan-step[data-step-id="${st.id}"] .exec-plan-step-dur`);
          if (node) node.textContent = formatStepDuration(st);
        }
      }
    }
    if (roundTimelineEl) {
      for (let rr = 0; rr < roundRecords.length; rr++) {
        const roundNode = roundTimelineEl.querySelector(
          `.etl-round-node[data-iteration="${roundRecords[rr].iteration}"]`,
        );
        const roundTime = roundNode && roundNode.querySelector('.etl-round-duration');
        if (roundTime) roundTime.textContent = roundDuration(roundRecords[rr]);
      }
    }
    patchCurrentChapterChrome();
    // 移动端顶部条进度计数
    if (mountedMode === 'mobile') updateMobileBar();
  }

  // ── 渲染：当前步骤卡 ──

  function hasSealableWork() {
    return roundRecords.length > 0 || uniqueToolCallCount > 0 || !!currentPlan;
  }

  function hasLiveChapterWork() {
    if (liveChapterMeta) return true;
    return hasSealableWork();
  }

  function hasChronicleWork() {
    return sealedChapters.length > 0 || hasLiveChapterWork();
  }

  function renderEmptyState() {
    if (!emptyStateEl) return;
    emptyStateEl.classList.toggle('hidden', !!currentPlan || roundRecords.length > 0 || sealedChapters.length > 0);
  }

  function formatTurnElapsed() {
    return formatElapsedHuman(liveChapterDurationMs());
  }

  function formatTokenStat(compact) {
    const t = footerStats.totalTokenUsage;
    if (!t) return '—';
    const used = typeof t.effectiveUsed === 'number' && t.effectiveUsed > 0 ? t.effectiveUsed : (t.inputTokens || 0);
    const win = typeof t.contextWindow === 'number' ? t.contextWindow : 0;
    const usedTxt = compact ? formatCompactCount(used) : formatThousands(used);
    if (!win) return usedTxt;
    const pct = ((used / win) * 100).toFixed(1);
    const winTxt = compact ? formatCompactCount(win) : formatThousands(win);
    return `${usedTxt}/${winTxt} (${pct}%)`;
  }

  function renderFooter() {
    if (!summary) return;
    const usage = footerStats.totalTokenUsage;
    const used = usage?.effectiveUsed > 0 ? usage.effectiveUsed : (usage?.inputTokens || 0);
    summary.updateStats(formatTokenStat(true), formatTokenStat(false), usage?.contextWindow > 0 ? used / usage.contextWindow : NaN);
    summary.updateTimeline(checkpointTimeline.state());
    patchFooterToolCount();
    summary.setActiveList(activeSheet());
    renderWorkbenchStatus();
  }

  function renderWorkbenchStatus() {
    if (!hostEl) return;
    try {
      const countEl = hostEl.querySelector('#etl-chapter-node-count');
      const n = allChapterViews().length;
      if (countEl) countEl.textContent = n ? t('etl.nodeCount', { n }) : '';
    } catch (e) {
      safeWarn('renderWorkbenchStatus', e);
    }
  }

  function notifyPetFoot() {
    if (typeof window.ChatPetBridge !== 'undefined' && window.ChatPetBridge.syncExecPlanFoot) {
      window.ChatPetBridge.syncExecPlanFoot();
    }
  }

  // ── 渲染：LLM 当前动作（设计 §3.6，仅动作状态，无 reasoning/思维链）──

  /**
   * 由「活动节点 phase/status + 最近 tool_call/tool_result」确定性推导一条动作短语。
   * 绝不读取任何 reasoning / thinking 文本。
   */
  function deriveLlmActivity() {
    // 最近一次 tool_call 尚未收到 tool_result：优先展示等待工具返回
    if (lastTool.pending && lastTool.toolName) {
      return t('etl.waitTool', { name: lastTool.toolName });
    }
    const active = pickActiveStep(currentPlan);
    if (!active) return '';
    const running = active.status === 'running';
    if (active.isVerification && running) return t('etl.verifying');
    const phase = active.phase || '';
    if (phase === 'final') return t('etl.wrapping');
    if (running) {
      if (phase === 'context') return t('etl.analyzing');
      if (phase === 'editing') return t('etl.drafting');
      if (phase === 'intent') return t('etl.understanding');
      if (active.requiresTool) return t('etl.calling');
      return t('etl.executing');
    }
    return '';
  }

  function renderLlmActivity() {
    if (!llmActivityEl) return;
    try {
      if (!currentPlan || isPlanComplete(currentPlan)) {
        llmActivityEl.classList.add('hidden');
        llmActivityEl.textContent = '';
        return;
      }
      const phrase = clamp40(deriveLlmActivity());
      if (!phrase) {
        llmActivityEl.classList.add('hidden');
        llmActivityEl.textContent = '';
        return;
      }
      let label = llmActivityEl.querySelector('.etl-llm-label');
      let text = llmActivityEl.querySelector('.etl-llm-text');
      if (!label || !text) {
        llmActivityEl.textContent = '';
        label = document.createElement('div');
        label.className = 'etl-llm-label';
        label.textContent = t('etl.llmAction');
        text = document.createElement('div');
        text.className = 'etl-llm-text';
        llmActivityEl.appendChild(label);
        llmActivityEl.appendChild(text);
      }
      if (text.textContent !== phrase) text.textContent = phrase;
      llmActivityEl.classList.remove('hidden');
    } catch (e) {
      safeWarn('renderLlmActivity', e);
      try {
        llmActivityEl.classList.add('hidden');
        llmActivityEl.textContent = '';
      } catch (_e) { /* ignore */ }
    }
  }

  // ── 工具执行辅助（供执行流轮次时间轴与 Footer/时间轴消费）──

  // ── 编年史：章节目录 ──

  function chronicleApi() {
    try {
      return window.EtlChronicle || null;
    } catch (_e) {
      return null;
    }
  }

  function lastLiveWorkTs() {
    let last = 0;
    for (let i = 0; i < roundRecords.length; i++) {
      const rec = roundRecords[i];
      if (!rec) continue;
      if (typeof rec.endTs === 'number' && rec.endTs > last) last = rec.endTs;
      if (typeof rec.startTs === 'number' && rec.startTs > last) last = rec.startTs;
    }
    for (let j = 0; j < toolRecords.length; j++) {
      const tool = toolRecords[j];
      if (!tool) continue;
      if (typeof tool.resultTs === 'number' && tool.resultTs > last) last = tool.resultTs;
      if (typeof tool.callTs === 'number' && tool.callTs > last) last = tool.callTs;
    }
    return last || 0;
  }

  function latestUserSentAt() {
    try {
      if (!window.ChatSession || typeof window.ChatSession.getMessages !== 'function') return null;
      const msgs = window.ChatSession.getMessages() || [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i];
        if (!msg || msg.role !== 'user') continue;
        if (typeof msg.sentAt === 'number' && isFinite(msg.sentAt)) return msg.sentAt;
      }
    } catch (_e) { /* ignore */ }
    return null;
  }

  function inferTurnStartTs(fallbackTs) {
    if (typeof turnStartedAt === 'number') return turnStartedAt;
    if (liveChapterMeta && typeof liveChapterMeta.startedAt === 'number') return liveChapterMeta.startedAt;
    const fromUser = latestUserSentAt();
    if (typeof fromUser === 'number') return fromUser;
    if (typeof fallbackTs === 'number' && isFinite(fallbackTs)) return fallbackTs;
    return Date.now();
  }

  /** 任务还在跑但没走过 beginTurnTimer（F5 / 重连 / 同轮封章）时把检查点计时拉起来。 */
  function ensureTurnTimerRunning(ts) {
    if (liveChapterHasStopped()) return;
    if (typeof turnStartedAt !== 'number') {
      turnStartedAt = inferTurnStartTs(ts);
      turnEndedAt = null;
      if (liveChapterMeta && typeof liveChapterMeta.startedAt !== 'number') {
        liveChapterMeta.startedAt = turnStartedAt;
      }
      renderFooter();
      startTick();
      return;
    }
    reopenTurnIfModelStillWorking();
  }

  function liveChapterDurationMs() {
    const start = typeof turnStartedAt === 'number'
      ? turnStartedAt
      : (liveChapterMeta && typeof liveChapterMeta.startedAt === 'number'
        ? liveChapterMeta.startedAt
        : null);
    if (typeof start !== 'number') return 0;
    let end;
    if (typeof turnEndedAt === 'number') {
      end = turnEndedAt;
    } else if (liveChapterStatus() === 'running') {
      end = Date.now();
    } else {
      const work = lastLiveWorkTs();
      end = work > start ? work : start;
    }
    return Math.max(0, end - start);
  }

  function sealedDurationTotal() {
    let total = 0;
    for (let i = 0; i < sealedChapters.length; i++) {
      const ms = sealedChapters[i] && sealedChapters[i].durationMs;
      if (typeof ms === 'number') total += ms;
    }
    return total;
  }

  function sessionWorkMs() {
    return sealedDurationTotal() + liveChapterDurationMs();
  }

  function sessionToolTotal() {
    if (authoritativeToolCalls === null) {
      return sealedToolCount + uniqueToolCallCount;
    }
    return authoritativeToolCalls + Math.max(0, uniqueToolCallCount - calibratedUniqueToolCount);
  }

  function liveMarkersFromState() {
    const markers = (liveChapterMeta && Array.isArray(liveChapterMeta.markers))
      ? liveChapterMeta.markers.slice()
      : [];
    for (let i = 0; i < roundRecords.length; i++) {
      const rec = roundRecords[i];
      if (!rec) continue;
      if (rec.stopReason === 'circuit_breaker' && !markers.includes('circuit')) {
        markers.push('circuit');
      }
    }
    return markers;
  }

  function isTurnInFlight() {
    return typeof turnStartedAt === 'number' && turnEndedAt === null;
  }

  function hasLiveProgress() {
    return roundRecords.length > 0 || uniqueToolCallCount > 0;
  }

  function latestUiUserIdentity() {
    try {
      if (!window.ChatSession || typeof window.ChatSession.getMessages !== 'function') return null;
      const msgs = window.ChatSession.getMessages() || [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i];
        if (!msg || msg.role !== 'user' || !msg.id) continue;
        let preview = '';
        const api = chronicleApi();
        if (api && typeof api.previewFromUser === 'function') {
          preview = api.previewFromUser(msg) || '';
        }
        return { messageId: String(msg.id), preview };
      }
    } catch (_e) { /* ignore */ }
    return null;
  }

  function adoptLiveChapterIdentity(messageId, preview) {
    if (!liveChapterMeta || !messageId) return;
    const prev = liveChapterMeta.messageId || '';
    liveChapterMeta.messageId = String(messageId);
    if (preview) liveChapterMeta.preview = preview;
    directory.adopt(prev, liveChapterMeta.messageId);
  }

  function bindLiveChapterIdentity(meta = null) {
    if (!liveChapterMeta) return;
    if (meta && typeof meta === 'object') {
      if (meta.messageId) adoptLiveChapterIdentity(meta.messageId, meta.preview);
      else if (meta.preview && !liveChapterMeta.preview) liveChapterMeta.preview = meta.preview;
    }
    if (!isSyntheticLiveId(liveChapterMeta.messageId)) {
      if (!liveChapterMeta.preview) {
        const same = latestUiUserIdentity();
        if (same && same.messageId === liveChapterMeta.messageId && same.preview) {
          liveChapterMeta.preview = same.preview;
        }
      }
      return;
    }
    const ident = latestUiUserIdentity();
    if (ident && ident.messageId) adoptLiveChapterIdentity(ident.messageId, ident.preview);
  }

  function markLiveChapterRunning(meta = null) {
    const prevKey = directory.key;
    ensureLiveChapter(meta || {});
    liveChapterMeta.status = 'running';
    bindLiveChapterIdentity(meta);
    if (!directory.pinned) focusNewestChapter();
    if (hostEl && directory.key && directory.key !== prevKey) {
      renderChapterDirectory();
    }
  }

  function mergeLiveIntoChapterList(list, live) {
    list = Array.isArray(list) ? list.slice() : [];
    if (!live) return list;
    if (!isSyntheticLiveId(live.messageId)) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] && list[i].messageId === live.messageId) {
          list[i] = live;
          return list;
        }
      }
      list.push(live);
      return list;
    }
    if (list.length) {
      const last = list[list.length - 1];
      if (last && last.messageId) {
        adoptLiveChapterIdentity(last.messageId, last.preview);
        live.messageId = last.messageId;
        if (last.preview && (!live.preview || isRunningPlaceholder(live.preview))) {
          live.preview = last.preview;
        }
        list[list.length - 1] = live;
        return list;
      }
    }
    list.push(live);
    return list;
  }

  function lastLiveRound() {
    for (let i = roundRecords.length - 1; i >= 0; i--) {
      if (roundRecords[i]) return roundRecords[i];
    }
    return null;
  }

  function stopReasonChapterStatus(reason) {
    if (!reason) return '';
    if (reason === 'circuit_breaker' || reason === 'completion_failed' || reason === 'error') {
      return 'failed';
    }
    if (reason === 'user_stop' || reason === 'cancelled' || reason === 'user_abort') {
      return 'stopped';
    }
    if (reason === 'completion_paused') return 'paused';
    return '';
  }

  function liveChapterHasStopped() {
    const last = lastLiveRound();
    if (!last) return false;
    if (last.isFinal) return true;
    if (stopReasonChapterStatus(last.stopReason)) return true;
    return last.stopReason === 'model_done' || last.stopReason === 'stop_hook';
  }

  function liveChapterStatus() {
    // 任务还在跑、模型未停：目录徽章保持进行中。
    // 某轮工具失败（如测试没过）不能把整章提前标成失败。
    if (!liveChapterHasStopped()) {
      if (isTurnInFlight() || !liveChapterMeta || liveChapterMeta.status === 'running') {
        return 'running';
      }
    }
    if (liveChapterMeta && liveChapterMeta.status && liveChapterMeta.status !== 'running') {
      return liveChapterMeta.status;
    }
    const last = lastLiveRound();
    if (last) {
      const fromStop = stopReasonChapterStatus(last.stopReason);
      if (fromStop) return fromStop;
      if (last.isFinal && last.status === 'done') return 'done';
      if (liveChapterHasStopped() && roundVisualStatus(last) === 'failed') return 'failed';
    }
    if (liveChapterHasStopped() && roundRecords.length && currentPlan && isPlanComplete(currentPlan)) {
      return 'done';
    }
    if (hasLiveChapterWork() && !liveChapterHasStopped()) return 'running';
    return 'done';
  }

  /** WS 闪断等会提前 endTurnTimer；模型还没停、后续工具/轮次到来时把活章重新打开。 */
  function reopenTurnIfModelStillWorking() {
    if (liveChapterHasStopped()) return;
    if (typeof turnStartedAt !== 'number' || turnEndedAt === null) return;
    turnEndedAt = null;
    if (liveChapterMeta) liveChapterMeta.status = 'running';
    startTick();
  }

  function liveFilesChangedCount() {
    const seen = Object.create(null);
    let n = 0;
    for (let i = 0; i < toolRecords.length; i++) {
      const tool = toolRecords[i];
      if (!tool || !isWriteTool(tool.toolName)) continue;
      if (tool.status === 'failed' || tool.status === 'error') continue;
      const pathVal = tool.target || tool.detail || '';
      if (!pathVal || seen[pathVal]) continue;
      seen[pathVal] = true;
      n++;
    }
    return n;
  }

  function ensureLiveChapter(opts = null) {
    opts = opts || {};
    if (!liveChapterMeta) {
      liveChapterMeta = {
        messageId: opts.messageId || (`live-${Date.now()}`),
        preview: opts.preview || '',
        startedAt: typeof turnStartedAt === 'number' ? turnStartedAt : Date.now(),
        markers: [],
        status: opts.status || 'running',
      };
    } else {
      if (opts.messageId) liveChapterMeta.messageId = opts.messageId;
      if (opts.preview) liveChapterMeta.preview = opts.preview;
      if (opts.status) liveChapterMeta.status = opts.status;
    }
    bindLiveChapterIdentity(opts);
    return liveChapterMeta;
  }

  function chapterElapsedLabel(chapter) {
    if (chapter?.status === 'interrupted' && !chapter.durationMs) return '—';
    if (chapter && (chapter.live || (chapterMatchesLive(chapter) && isTurnInFlight()))) {
      return formatTurnElapsed();
    }
    if (chapter && typeof chapter.durationMs === 'number') return formatElapsedHuman(chapter.durationMs);
    return formatElapsedHuman(0);
  }

  function liveChapterViewModel() {
    if (!hasLiveChapterWork()) return null;
    const meta = ensureLiveChapter();
    const files = liveFilesChangedCount();
    let rounds = [];
    let packed = null;
    const api = chronicleApi();
    if (api && typeof api.fromLive === 'function') {
      packed = api.fromLive({
        messageId: meta.messageId,
        preview: meta.preview || t('etl.runningNow'),
        status: liveChapterStatus(),
        startedAt: meta.startedAt || turnStartedAt,
        endedAt: turnEndedAt,
        markers: liveMarkersFromState(),
        roundRecords,
        toolRecords,
        plan: currentPlan,
      });
      if (packed && Array.isArray(packed.rounds)) rounds = packed.rounds;
    }
    return {
      messageId: meta.messageId,
      preview: meta.preview || t('etl.runningNow'),
      status: liveChapterStatus(),
      roundCount: roundRecords.length,
      filesChangedCount: files,
      testVerdict: packed && packed.testVerdict ? packed.testVerdict : 'none',
      durationMs: liveChapterDurationMs(),
      markers: liveMarkersFromState(),
      toolCount: uniqueToolCallCount,
      rounds,
      goal: currentPlan && currentPlan.goal ? currentPlan.goal : '',
      phase: currentPlan && currentPlan.phase ? currentPlan.phase : '',
      progress: currentPlan && typeof currentPlan.progress === 'number' ? currentPlan.progress : null,
      intent: currentPlan && currentPlan.intent ? currentPlan.intent : '',
      startTs: typeof meta.startedAt === 'number' ? meta.startedAt : turnStartedAt,
      live: true,
    };
  }

  function isSyntheticLiveId(id) {
    return !id || String(id).startsWith('live-');
  }

  function reconcileHistoricalChapters(list) {
    if (!list.length) return list;
    // Older saved panels sealed every previous turn as done. A bare checkpoint
    // and the following prompt are not evidence of a successful reply.
    const unanswered = new Set<string>();
    let pending = '';
    const traces = window.ChatSession?.getToolTraces?.() || {};
    const messages = window.ChatSession?.getMessages?.() || [];
    for (const msg of messages) {
      if (msg?.role === 'user' && !msg.alsoNote) {
        if (pending && !traces[pending]?.length) unanswered.add(pending);
        pending = msg.id ? String(msg.id) : '';
      } else if (msg?.role === 'tool_trace' || msg?.role === 'assistant' || msg?.role === 'agent') {
        pending = '';
      }
    }
    return list.map(ch => unanswered.has(ch.messageId) && (ch.status === 'done' || ch.status === 'running')
      ? { ...ch, status: 'interrupted', rounds: [], roundCount: 0, toolCount: 0, filesChangedCount: 0, testVerdict: 'none' }
      : ch);
  }

  function allChapterViews() {
    bindLiveChapterIdentity();
    const list = sealedChapters.length ? sealedChapters.slice() : reconcileHistoricalChapters(checkpointFallbackChapters());
    const live = liveChapterViewModel();
    return live ? mergeLiveIntoChapterList(list, live) : list;
  }

  function checkpointFallbackChapters() {
    const out = [];
    for (const e of checkpointTimeline.state().entries) {
      if (!e || !e.messageId) continue;
      let ts = typeof e.userMessageTime === 'number' ? e.userMessageTime : 0;
      if (!ts && e.createdAt) ts = Date.parse(e.createdAt) || 0;
      out.push({
        messageId: e.messageId,
        preview: e.preview || t('etl.noPreview'),
        status: 'done',
        startTs: ts,
        rounds: [],
        live: false,
      });
    }
    return out;
  }

  function newestChapterKey() {
    const all = allChapterViews();
    return chapterKey(all[all.length - 1]);
  }

  function getSelectedChapter(all = allChapterViews()) {
    return directory.selected(all);
  }

  function chapterMatchesLive(chapter) {
    if (!chapter) return false;
    if (chapter.live) return true;
    return !!(liveChapterMeta && chapter.messageId && liveChapterMeta.messageId === chapter.messageId);
  }

  function selectedChapterIsLive() {
    const ch = getSelectedChapter();
    if (!ch || !hasLiveChapterWork()) return false;
    const followingNewest = !directory.pinned && chapterKey(ch) === newestChapterKey();
    if (!chapterMatchesLive(ch) && !followingNewest) return false;
    return ch.status === 'running'
      || liveChapterStatus() === 'running'
      || hasLiveProgress()
      || isTurnInFlight();
  }

  function hideParkedLiveWidgets() {
    const live = selectedChapterIsLive();
    if (!live) {
      if (taskOverviewEl) {
        const ch = getSelectedChapter();
        if (!(ch && ch.goal)) taskOverviewEl.classList.add('hidden');
      }
      if (currentStepEl) currentStepEl.classList.add('hidden');
    }
  }

  function focusNewestChapter() {
    directory.follow(newestChapterKey());
  }

  function flowPageEl() {
    return hostEl && hostEl.querySelector('#etl-flow-page');
  }

  function detachLiveWidgets() {
    const page = flowPageEl();
    if (!page) return;
    if (taskOverviewEl && taskOverviewEl.parentNode !== page) page.appendChild(taskOverviewEl);
    if (currentStepEl && currentStepEl.parentNode !== page) page.appendChild(currentStepEl);
    if (roundTimelineEl && roundTimelineEl.parentNode !== page) page.appendChild(roundTimelineEl);
  }

  function nowDoingText() {
    if (!lastTool.toolName) return '';
    let target = '';
    const rec = lastTool.toolCallId ? toolRecordById[lastTool.toolCallId] : null;
    if (rec) target = rec.target || rec.detail || '';
    const label = inferToolIntent({
      toolName: lastTool.toolName,
      target,
      detail: target,
    });
    let elapsed = '';
    if (lastTool.ts) {
      elapsed = ` · ${formatToolDuration({
        callTs: lastTool.ts,
        resultTs: lastTool.pending ? Date.now() : rec && rec.resultTs,
      })}`;
    }
    return (lastTool.pending ? t('etl.pendingPrefix') : '') + label + elapsed;
  }

  function makeRoundToggle(expanded) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'etl-round-toggle etl-visually-hidden';
    toggle.tabIndex = -1;
    toggle.setAttribute('aria-hidden', 'true');
    toggle.textContent = expanded ? '▴' : '▾';
    return toggle;
  }

  function resetLiveChapterState() {
    currentPlan = null;
    frozenPlanId = null;
    lastTool = { toolCallId: '', toolName: '', pending: false, ts: 0 };
    toolRecords = [];
    toolRecordById = Object.create(null);
    toolCallIds = Object.create(null);
    uniqueToolCallCount = 0;
    authoritativeToolCalls = null;
    calibratedUniqueToolCount = 0;
    footerStats.totalToolCalls = null;
    roundRecords = [];
    roundRecordByIteration = Object.create(null);
    resetRoundWindow();
    liveChapterMeta = null;
    turnStartedAt = null;
    turnEndedAt = null;
  }

  function restoreInFlightTurnClock(savedStart, savedEnd, resetTimer) {
    if (resetTimer) {
      turnStartedAt = null;
      turnEndedAt = null;
      stopTick();
      return;
    }
    if (typeof savedStart === 'number' && savedEnd === null) {
      turnStartedAt = savedStart;
      turnEndedAt = null;
    }
  }

  function sealLiveChapter(opts) {
    opts = opts || {};
    const resetTimer = !!opts.resetTimer;
    const savedStart = turnStartedAt;
    const savedEnd = turnEndedAt;
    try {
      if (!hasSealableWork()) {
        currentPlan = null;
        frozenPlanId = null;
        restoreInFlightTurnClock(savedStart, savedEnd, resetTimer);
        markLiveChapterRunning(opts.nextMeta || {});
        if (typeof turnStartedAt === 'number' && turnEndedAt === null) startTick();
        focusNewestChapter();
        if (hostEl) {
          renderChapterDirectory();
          renderTaskOverview();
          renderRoundTimeline(true);
          renderCurrentStep();
          renderEmptyState();
          renderFooter();
          renderDockSheet();
          hideParkedLiveWidgets();
        }
        return false;
      }
      ensureLiveChapter();
      let status = liveChapterMeta?.status === 'interrupted' ? 'interrupted' : opts.status || liveChapterStatus();
      if (status === 'running') status = 'done';
      const api = chronicleApi();
      let chapter = null;
      if (api && typeof api.fromLive === 'function') {
        chapter = api.fromLive({
          messageId: liveChapterMeta.messageId,
          preview: liveChapterMeta.preview || t('etl.noPreview'),
          status,
          startedAt: liveChapterMeta.startedAt || turnStartedAt,
          endedAt: typeof turnEndedAt === 'number' ? turnEndedAt : Date.now(),
          markers: liveMarkersFromState(),
          roundRecords,
          toolRecords,
          plan: currentPlan,
        });
      }
      if (chapter) {
        chapter.status = status;
        sealedChapters.push(chapter);
        sealedToolCount += typeof chapter.toolCount === 'number' ? chapter.toolCount : 0;
      }
      resetLiveChapterState();
      restoreInFlightTurnClock(savedStart, savedEnd, resetTimer);
      markLiveChapterRunning(opts.nextMeta || {});
      if (typeof turnStartedAt === 'number' && turnEndedAt === null) startTick();
      focusNewestChapter();
      if (hostEl) {
        renderChapterDirectory();
        renderTaskOverview();
        renderRoundTimeline(true);
        renderCurrentStep();
        renderEmptyState();
        renderFooter();
        renderDockSheet();
        hideParkedLiveWidgets();
      }
      scheduleFlowPersist();
      return true;
    } catch (e) {
      safeWarn('sealLiveChapter', e);
      return false;
    }
  }

  /** Old cached snapshots can outlive their worker. Keep completed tools and file evidence. */
  function reconcileRestoredTools() {
    if (!liveChapterMeta || window.ChatWebSocket?.isProcessing?.() !== false) return;
    const unsettled = toolRecords.filter(tool => ['pending','running','interrupted'].includes(tool.status));
    if (!unsettled.length) return;
    for (const tool of unsettled) tool.status = 'interrupted';
    for (const round of roundRecords) {
      if (!getRoundTools(round).some(tool => tool.status === 'interrupted')) continue;
      round.status = 'interrupted';
      round.isFinal = false;
    }
    liveChapterMeta.status = 'interrupted';
    lastTool.pending = false;
    if (turnEndedAt == null) turnEndedAt = Math.max(turnStartedAt || 0, ...unsettled.map(t => t.callTs || 0));
  }

  function loadChapterIntoLive(chapter) {
    if (!chapter) return;
    resetLiveChapterState();
    liveChapterMeta = {
      messageId: chapter.messageId || (`live-${Date.now()}`),
      preview: chapter.preview || '',
      startedAt: chapter.startTs,
      markers: Array.isArray(chapter.markers) ? chapter.markers.slice() : [],
      status: chapter.status === 'running' ? 'running' : (chapter.status || 'done'),
    };
    /* hydrate 回填的章不要造空任务图，否则总览卡会撑乱目录。 */
    const rounds = chapter.rounds || [];
    const startBase = typeof chapter.startTs === 'number' ? chapter.startTs : Date.now() - rounds.length * 2000;
    for (let r = 0; r < rounds.length; r++) {
      const round = rounds[r];
      const roundTs = startBase + r * 2000;
      const ensured = ensureRoundRecord(round.iteration || (r + 1), roundTs);
      const record = ensured.record;
      record.status = round.status === 'running' ? 'running' : 'done';
      record.isFinal = !!round.isFinal;
      record.endTs = roundTs + (round.durationMs || 1500);
      if (round.stopReason) record.stopReason = round.stopReason;
      if (round.completionReason) record.completionReason = round.completionReason;
      if (round.completionStatus) record.completionStatus = round.completionStatus;
      const tools = round.tools || [];
      for (let t = 0; t < tools.length; t++) {
        const tool = tools[t];
        const callId = tool.toolCallId || (`hydrate-${record.iteration}-${t}`);
        if (toolRecordById[callId]) continue;
        const toolTs = roundTs + t * 200;
        const toolRec = {
          toolCallId: callId,
          toolName: tool.toolName,
          callTs: toolTs,
          resultTs: toolTs + Math.max(100, tool.durationMs || 100),
          status: tool.status || 'done',
          detail: tool.preview || tool.target || '',
          target: tool.target || tool.preview || '',
          iteration: record.iteration,
        };
        toolRecords.push(toolRec);
        toolRecordById[callId] = toolRec;
        if (!record.toolCallIds.includes(callId)) record.toolCallIds.push(callId);
        if (!toolCallIds[callId]) {
          toolCallIds[callId] = true;
          uniqueToolCallCount++;
        }
      }
    }
    if (typeof chapter.startTs === 'number') turnStartedAt = chapter.startTs;
    if (chapter.status === 'running') {
      turnEndedAt = null;
    } else if (typeof chapter.endTs === 'number') {
      turnEndedAt = chapter.endTs;
    } else if (chapter.status && chapter.status !== 'running') {
      turnEndedAt = turnStartedAt ? turnStartedAt + (chapter.durationMs || 0) : Date.now();
    }
    reconcileRestoredTools();
    if (liveChapterMeta.status === 'running' || (typeof turnStartedAt === 'number' && turnEndedAt === null)) {
      startTick();
    } else if (chapter.status && chapter.status !== 'running') {
      stopTick();
    }
  }

  function applyAssembledChapters(chapters, options) {
    options = options || {};
    if (!Array.isArray(chapters)) chapters = [];
    chapters = reconcileHistoricalChapters(chapters);
    const keepLive = !!options.keepLive && (
      hasLiveProgress()
      || isTurnInFlight()
      || !!(liveChapterMeta && liveChapterMeta.status === 'running')
    );
    if (keepLive && !chapters.length) return;
    const liveId = liveChapterMeta && liveChapterMeta.messageId;
    sealedChapters = [];
    sealedToolCount = 0;
    let last = null;
    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      last = ch;
      if (keepLive && liveId && ch.messageId === liveId) continue;
      if (keepLive && isSyntheticLiveId(liveId) && i === chapters.length - 1) continue;
      if (keepLive || i < chapters.length - 1) {
        sealedChapters.push(ch);
        sealedToolCount += typeof ch.toolCount === 'number' ? ch.toolCount : 0;
      }
    }
    if (!keepLive && last) loadChapterIntoLive(last);
    else if (!keepLive && !last) resetLiveChapterState();
    if (!directory.pinned) focusNewestChapter();
  }

  function stampLiveMarker(key) {
    ensureLiveChapter();
    if (!liveChapterMeta.markers) liveChapterMeta.markers = [];
    if (!liveChapterMeta.markers.includes(key)) liveChapterMeta.markers.push(key);
  }

  // ── 渲染：按模型轮次的执行流 ──

  const PHASE_LABELS = {
    get intent() { return t('etl.phase.intent'); },
    get context() { return t('etl.phase.context'); },
    get editing() { return t('etl.phase.editing'); },
    get verification() { return t('etl.phase.verification'); },
    get final() { return t('etl.phase.final'); },
  };

  function normalizeRoundIteration(iteration) {
    if (typeof iteration === 'number' && isFinite(iteration) && iteration > 0) {
      return Math.floor(iteration);
    }
    if (roundRecords.length) return roundRecords[roundRecords.length - 1].iteration;
    return 1;
  }

  function snapshotRoundPlan(record) {
    if (!record || record.activeTitle) return;
    const active = pickActiveStep(currentPlan);
    if (active) {
      record.activeTitle = active.title || '';
      record.phase = active.phase || '';
    } else if (currentPlan) {
      record.phase = currentPlan.phase || '';
    }
  }

  function ensureRoundRecord(iteration, ts) {
    const normalized = normalizeRoundIteration(iteration);
    const key = String(normalized);
    let record = roundRecordByIteration[key];
    let created = false;
    if (!record) {
      created = true;
      let inferredStart = typeof ts === 'number' ? ts : Date.now();
      if (normalized === 1 && typeof turnStartedAt === 'number') {
        inferredStart = turnStartedAt;
      } else {
        for (let previousIndex = 0; previousIndex < roundRecords.length; previousIndex++) {
          const previousRecord = roundRecords[previousIndex];
          if (previousRecord.iteration < normalized && typeof previousRecord.endTs === 'number') {
            inferredStart = previousRecord.endTs;
          }
        }
      }
      record = {
        iteration: normalized,
        startTs: inferredStart,
        endTs: null,
        status: 'running',
        toolCallIds: [],
        branchReasons: [],
        stopReason: '',
        completionStatus: '',
        activeTitle: '',
        phase: '',
      };
      snapshotRoundPlan(record);
      roundRecords.push(record);
      roundRecords.sort((a, b) =>  a.iteration - b.iteration);
      roundRecordByIteration[key] = record;
      if (roundRecords.length > MAX_ROUND_HISTORY) {
        const removed = roundRecords.shift();
        if (removed) delete roundRecordByIteration[String(removed.iteration)];
      }
    } else if (typeof ts === 'number' && ts < record.startTs) {
      record.startTs = ts;
    }
    snapshotRoundPlan(record);
    return { record, created };
  }

  function applyRoundActivity(evt) {
    try {
      if (!evt || !evt.type) return;
      if (evt.type !== 'model_task_final') {
        ensureTurnTimerRunning(typeof evt.ts === 'number' ? evt.ts : undefined);
      }
      markLiveChapterRunning();
      const ts = typeof evt.ts === 'number' ? evt.ts : Date.now();
      const roundResult = ensureRoundRecord(evt.iteration, ts);
      const record = roundResult.record;
      if (evt.type === 'model_round_end' || evt.type === 'model_task_final') {
        record.endTs = ts;
        record.status = 'done';
        if (evt.stopReason) record.stopReason = String(evt.stopReason);
        if (evt.completionReason) record.completionReason = String(evt.completionReason);
        if (evt.completionStatus) record.completionStatus = String(evt.completionStatus);
      }
      if (evt.type === 'model_task_final') {
        // 最终轮：标记任务完成，供轮次卡展示「已完成」结果。
        record.isFinal = true;
        markRoundsComplete(record.iteration);
        endTurnTimer(ts);
      }
      if (evt.reason || evt.message) {
        const branchReason = String(evt.message || evt.reason);
        if (!record.branchReasons.includes(branchReason)) {
          record.branchReasons.push(branchReason);
        }
      }
      syncRoundTimeline({ iteration: record.iteration, insert: roundResult.created });
      renderEmptyState();
      if (typeof turnStartedAt === 'number' && turnEndedAt === null) startTick();
      if (evt.stopReason === 'circuit_breaker') stampLiveMarker('circuit');
      if (evt.type === 'compaction' || evt.kind === 'compaction') stampLiveMarker('compaction');
      ensureLiveChapter();
      patchCurrentChapterChrome();
      scheduleFlowPersist();
    } catch (e) {
      safeWarn('applyRoundActivity', e);
    }
  }

  function sliceCurrentTurnStructured(structured) {
    return Array.isArray(structured) ? structured : [];
  }

  function countAssembledWorkRounds(rounds) {
    let n = 0;
    if (!Array.isArray(rounds)) return 0;
    for (let i = 0; i < rounds.length; i++) {
      if (rounds[i] && !rounds[i].isFinal) n++;
    }
    return n;
  }

  function overlayRicherLiveChapter(chapter) {
    if (!chapter) return;
    let liveWork = 0;
    for (let i = 0; i < roundRecords.length; i++) {
      if (roundRecords[i] && !roundRecords[i].isFinal) liveWork++;
    }
    if (liveWork <= countAssembledWorkRounds(chapter.rounds)) return;
    const api = chronicleApi();
    if (!api || typeof api.fromLive !== 'function') return;
    const packed = api.fromLive({
      messageId: chapter.messageId,
      preview: chapter.preview,
      status: chapter.status,
      startedAt: liveChapterMeta && liveChapterMeta.startedAt,
      endedAt: turnEndedAt,
      markers: liveMarkersFromState(),
      roundRecords,
      toolRecords,
      plan: currentPlan,
    });
    if (!packed || countAssembledWorkRounds(packed.rounds) <= countAssembledWorkRounds(chapter.rounds)) return;
    chapter.rounds = packed.rounds;
    chapter.roundCount = packed.roundCount;
    chapter.toolCount = packed.toolCount;
    chapter.filesChangedCount = packed.filesChangedCount;
    chapter.testVerdict = packed.testVerdict || chapter.testVerdict || 'none';
  }

  /**
   * 从 structured + UI 消息回填整本编年史。
   * 正在跑的活章不覆盖实时 tool/round。
   */
  function hydrateFromStructured(structured, uiMessages, toolTracesOpt) {
    try {
      try {
        scheduleSnapshotTimelineRefresh();
      } catch (fileErr) {
        safeWarn('hydrateFromStructured.files', fileErr);
      }
      const api = chronicleApi();
      let ui = Array.isArray(uiMessages) ? uiMessages : [];
      let traces = (toolTracesOpt && typeof toolTracesOpt === 'object') ? toolTracesOpt : null;
      try {
        if (window.ChatSession) {
          if (!ui.length && typeof window.ChatSession.getMessages === 'function') {
            ui = window.ChatSession.getMessages() || [];
          }
          if (!traces && typeof window.ChatSession.getToolTraces === 'function') {
            traces = window.ChatSession.getToolTraces() || {};
          }
        }
      } catch (_e) { /* ignore */ }
      if (api && typeof api.assemble === 'function') {
        let lastAssembledStatus = '';
        bindLiveChapterIdentity();
        const turnInFlight = isTurnInFlight();
        const liveRunning = (
          liveChapterStatus() === 'running'
          || turnInFlight
          || !!(liveChapterMeta && liveChapterMeta.status === 'running')
        ) && (hasLiveProgress() || turnInFlight || !!liveChapterMeta);
        const assembled = api.assemble({
          uiMessages: ui,
          activeTurn: turnInFlight || !!window.ChatWebSocket?.isProcessing?.(),
          structured,
          toolTraces: traces,
          checkpointEntries: checkpointTimeline.state().entries,
          currentPlan: liveRunning ? currentPlan : null,
        });
        const lastCh = assembled && assembled.chapters && assembled.chapters.length
          ? assembled.chapters[assembled.chapters.length - 1]
          : null;
        lastAssembledStatus = lastCh && lastCh.status ? lastCh.status : '';
        if (lastCh && lastCh.messageId && liveChapterMeta && isSyntheticLiveId(liveChapterMeta.messageId)
          && (lastAssembledStatus === 'running' || turnInFlight)) {
          adoptLiveChapterIdentity(lastCh.messageId, lastCh.preview);
        }
        const hasLiveWork = hasLiveProgress() || turnInFlight;
        const lastIsSameDone = !!(lastCh && liveChapterMeta && lastCh.messageId
          && lastCh.messageId === liveChapterMeta.messageId
          && lastAssembledStatus && lastAssembledStatus !== 'running'
          && !turnInFlight);
        if (lastCh && hasLiveProgress()) overlayRicherLiveChapter(lastCh);
        const keepLive = hasLiveWork && !lastIsSameDone;
        applyAssembledChapters(assembled && assembled.chapters, { keepLive });
        if (typeof turnStartedAt !== 'number' && lastCh && typeof lastCh.startTs === 'number'
          && (keepLive || lastAssembledStatus === 'running')) {
          turnStartedAt = lastCh.startTs;
          turnEndedAt = null;
        }
        if (typeof turnStartedAt === 'number' && turnEndedAt === null) startTick();
        else if (!keepLive && lastAssembledStatus && lastAssembledStatus !== 'running') stopTick();
      } else {
        const slice = sliceCurrentTurnStructured(structured);
        if (!slice.length) return false;
        const baseTs = Date.now() - slice.length * 2000;
        let iteration = 0;
        for (let i = 0; i < slice.length; i++) {
          const msg = slice[i];
          if (!msg || msg.role !== 'assistant') continue;
          iteration++;
          if (roundRecordByIteration[String(iteration)]) continue;
          const roundTs = baseTs + iteration * 2000;
          const roundResult = ensureRoundRecord(iteration, roundTs);
          const record = roundResult.record;
          record.status = 'done';
          record.endTs = roundTs + 1500;
          const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
          for (let ti = 0; ti < toolCalls.length; ti++) {
            const tc = toolCalls[ti];
            if (!tc || !tc.name) continue;
            const callId = typeof tc.id === 'string' && tc.id
              ? tc.id
              : (`hydrate-${iteration}-${ti}`);
            if (toolRecordById[callId]) continue;
            const toolTs = roundTs + ti * 200;
            const toolRec = {
              toolCallId: callId,
              toolName: tc.name,
              callTs: toolTs,
              resultTs: toolTs + 100,
              status: 'done',
              detail: formatToolArgsPreview(tc.name, tc.arguments, window.ToolTraceFormat?.formatToolArgsDetailPreview),
              target: extractToolTarget(tc.name, tc.arguments),
              iteration,
            };
            toolRecords.push(toolRec);
            toolRecordById[callId] = toolRec;
            if (!record.toolCallIds.includes(callId)) record.toolCallIds.push(callId);
            if (!toolCallIds[callId]) {
              toolCallIds[callId] = true;
              uniqueToolCallCount++;
            }
          }
        }
      }
      visible = !isPanelSuppressed() && (hasChronicleWork() || !!currentPlan);
      if (visible || hostEl) {
        ensureMounted();
        if (!directory.pinned) focusNewestChapter();
        renderChapterDirectory({ scrollToLatest: true });
        renderRoundTimeline(true);
        renderTaskOverview();
        renderCurrentStep();
        renderEmptyState();
        patchFooterToolCount();
        renderFooter();
        renderDockSheet();
      }
      scheduleFlowPersist();
      return true;
    } catch (e) {
      safeWarn('hydrateFromStructured', e);
      return false;
    }
  }

  function refreshPreferences() {
    try {
      applyPanelWidth();
      if (isPanelSuppressed()) {
        applyVisibility();
        return;
      }
      const panelOpen = !!(rootEl && rootEl.classList.contains('etl-panel--open'))
        || !!(mobileSheetEl && mobileSheetEl.classList.contains('etl-msheet--open'));
      syncPetVisibility(panelOpen);
      if (!hostEl) return;
      renderLlmActivity();
    } catch (e) {
      safeWarn('refreshPreferences', e);
    }
  }

  function bindPreferenceRefresh() {
    try {
      if (window.EtlPrefs && typeof window.EtlPrefs.onChange === 'function') {
        window.EtlPrefs.onChange(refreshPreferences);
      }
    } catch (e) {
      safeWarn('bindPreferenceRefresh', e);
    }
  }

  /**
   * 消费 tool_call / tool_result 用于推导 LLM 当前动作（不做展示，仅记录最近工具）。
   * 只取 toolName 与到达状态，绝不读取 reasoning/thinking。
   */
  function applyToolActivity(step) {
    try {
      if (!step || !step.type) return;
      recoverPanelAfterFatal();
      ensureTurnTimerRunning(typeof step.ts === 'number' ? step.ts : undefined);
      markLiveChapterRunning();
      if (step.type === 'tool_call') {
        const callId = typeof step.toolCallId === 'string' ? step.toolCallId : '';
        if (!callId) return;
        const toolName = typeof step.toolName === 'string' ? step.toolName : '';
        const callTs = typeof step.ts === 'number' ? step.ts : Date.now();
        const roundResult = ensureRoundRecord(step.iteration, callTs);
        const round = roundResult.record;
        let createdTool = false;
        let historyTrimmed = false;
        if (!toolRecordById[callId]) {
          createdTool = true;
          const record = {
            toolCallId: callId,
            toolName,
            callTs,
            resultTs: null,
            status: 'running',
            detail: formatToolArgsPreview(toolName, step.toolArgs, window.ToolTraceFormat?.formatToolArgsDetailPreview),
            target: extractToolTarget(toolName, step.toolArgs),
            iteration: round.iteration,
          };
          toolRecords.push(record);
          toolRecordById[callId] = record;
          if (!round.toolCallIds.includes(callId)) round.toolCallIds.push(callId);
          if (!toolCallIds[callId]) {
            toolCallIds[callId] = true;
            uniqueToolCallCount++;
          }
          if (toolRecords.length > MAX_TOOL_HISTORY) {
            const removed = toolRecords.shift();
            if (removed) delete toolRecordById[removed.toolCallId];
            historyTrimmed = true;
          }
        }
        lastTool = { toolCallId: callId, toolName, pending: true, ts: callTs };
        if (!historyTrimmed && createdTool && findRoundNode(round.iteration) && !roundResult.created
          && getRoundTools(round).length < MAX_TOOL_HISTORY) {
          syncRoundTimeline({
            iteration: round.iteration,
            mode: 'append',
            tool: toolRecordById[callId],
          });
        } else {
          syncRoundTimeline({
            iteration: round.iteration,
            insert: roundResult.created,
            tool: createdTool ? toolRecordById[callId] : null,
          });
        }
        renderEmptyState();
        if (createdTool) {
          patchFooterToolCount();
          renderLlmActivity();
          if (activeSheet() === 'tools') renderDockTools();
        }
      } else if (step.type === 'tool_result') {
        const resultId = typeof step.toolCallId === 'string' ? step.toolCallId : '';
        const matched = resultId ? toolRecordById[resultId] : null;
        if (matched) {
          matched.resultTs = typeof step.ts === 'number' ? step.ts : Date.now();
          matched.status = typeof step.status === 'string'
            ? step.status
            : (step.toolOutcome === 'policy_block'
              ? 'warn'
              : (step.toolSuccess === false ? 'failed' : 'done'));
          if (!matched.toolName && typeof step.toolName === 'string') {
            matched.toolName = step.toolName;
          }
          const matchedRoundResult = ensureRoundRecord(matched.iteration, matched.callTs);
          const matchedRound = matchedRoundResult.record;
          if (matched.resultTs > (matchedRound.endTs || 0)) matchedRound.endTs = matched.resultTs;
          const roundTools = getRoundTools(matchedRound);
          let allDone = roundTools.length > 0;
          for (let ri = 0; ri < roundTools.length; ri++) {
            if (toolStatusClass(roundTools[ri].status) === 'running') allDone = false;
          }
          if (allDone) matchedRound.status = 'done';
          if (tryPatchRoundToolRow(matched)) {
            const roundNode = findRoundNode(matchedRound.iteration);
            if (roundNode) patchRoundShellSummary(roundNode, matchedRound);
          } else {
            syncRoundTimeline({ iteration: matchedRound.iteration });
          }
        }
        if (lastTool.pending && resultId && lastTool.toolCallId === resultId) {
          lastTool.pending = false;
          renderLlmActivity();
        }
        const resultName = (matched && matched.toolName) || step.toolName || '';
        if (isWriteTool(resultName) && step.toolSuccess !== false) {
          scheduleSnapshotTimelineRefresh();
        }
      }
      ensureLiveChapter();
      if (hostEl && chapterTimelineEl && !chapterTimelineEl.querySelector('.etl-chapter-node.is-current')) {
        renderChapterDirectory();
      } else {
        patchCurrentChapterChrome();
      }
      scheduleFlowPersist();
    } catch (e) {
      safeWarn('applyToolActivity', e);
    }
  }

  /** 新一轮用户输入开始时，仅清空上一轮工具记录与计数，不改执行计划。 */
  function resetToolActivity() {
    try {
      lastTool = { toolCallId: '', toolName: '', pending: false, ts: 0 };
      toolRecords = [];
      toolRecordById = Object.create(null);
      toolCallIds = Object.create(null);
      uniqueToolCallCount = 0;
      authoritativeToolCalls = null;
      calibratedUniqueToolCount = 0;
      footerStats.totalToolCalls = null;
      roundRecords = [];
      roundRecordByIteration = Object.create(null);
      resetRoundWindow();
      renderTaskOverview();
      renderChapterDirectory();
      renderRoundTimeline(true);
      renderEmptyState();
      renderLlmActivity();
      renderFooter();
      renderDockSheet();
      scheduleFlowPersist();
    } catch (e) {
      safeWarn('resetToolActivity', e);
    }
  }

  function beginTurnTimer(ts, meta) {
    try {
      recoverPanelAfterFatal();
      turnStartedAt = typeof ts === 'number' ? ts : Date.now();
      turnEndedAt = null;
      markLiveChapterRunning(meta && typeof meta === 'object' ? meta : {});
      renderFooter();
      startTick();
      if (hostEl) {
        renderChapterDirectory();
        renderRoundTimeline(true);
        renderCurrentStep();
        renderEmptyState();
        hideParkedLiveWidgets();
      }
    } catch (e) {
      safeWarn('beginTurnTimer', e);
    }
  }

  function endTurnTimer(ts) {
    try {
      if (typeof turnStartedAt !== 'number' || typeof turnEndedAt === 'number') return;
      turnEndedAt = typeof ts === 'number' ? Math.max(turnStartedAt, ts) : Date.now();
      if (liveChapterMeta && liveChapterHasStopped()) {
        liveChapterMeta.status = liveChapterStatus();
      }
      renderFooter();
      patchCurrentChapterChrome();
      stopTick();
      scheduleFlowPersist();
    } catch (e) {
      safeWarn('endTurnTimer', e);
    }
  }

  // ── 全量渲染 ──

  function fullRender() {
    if (!ensureMounted()) throw new Error('执行透明层挂载失败');
    renderChapterDirectory({ scrollToLatest: true });
    renderTaskOverview();
    renderRoundTimeline(true);
    renderCurrentStep();
    hideParkedLiveWidgets();
    renderEmptyState();
    renderList();
    renderLlmActivity();
    renderFooter();
    renderDockSheet();
    if (mountedMode === 'mobile') updateMobileBar();
  }

  /** fatal teardown 后由下一条合法事件按当前只读状态重建完整面板。 */
  function recoverPanelAfterFatal() {
    if (hostEl) return true;
    if (!visible || !pageActive || !capabilityEnabled || isPanelSuppressed()) return false;
    fullRender();
    applyVisibility();
    return !!hostEl;
  }

  // ── 对外 API ──

  function setPlan(plan) {
    try {
      if (!plan) {
        clear();
        return;
      }
      if (!hasSafePlanShape(plan)) {
        clear();
        return;
      }
      // 新一轮任务（planId 变化）才重置工具状态；同 plan 的增量更新保留执行流。
      const prevId = currentPlan && currentPlan.planId;
      if (frozenPlanId && prevId === plan.planId && frozenPlanId === plan.planId) {
        recoverPanelAfterFatal();
        return;
      }
      if (!prevId || prevId !== plan.planId) {
        frozenPlanId = null;
      }
      currentPlan = plan;
      ensureLiveChapter();
      if (isPlanComplete(currentPlan)) frozenPlanId = currentPlan.planId;
      visible = !isPanelSuppressed();
      if (isPanelSuppressed()) {
        applyVisibility();
        notifyPetFoot();
        return;
      }
      ensureMounted();
      fullRender();
      applyVisibility();
      notifyPetFoot();
      scheduleFlowPersist();
    } catch (e) {
      safeWarn('setPlan', e);
      teardownMounts();
    }
  }

  function applyPatch(patch) {
    try {
      if (!currentPlan || !patch) return;
      if (frozenPlanId && currentPlan.planId === frozenPlanId) {
        recoverPanelAfterFatal();
        return;
      }
      const wasComplete = isPlanComplete(currentPlan);

      if (Array.isArray(patch.stepPatches)) {
        for (let i = 0; i < patch.stepPatches.length; i++) {
          try {
            const sp = patch.stepPatches[i];
            if (!sp || typeof sp !== 'object' || !sp.id || !Array.isArray(currentPlan.steps)) continue;
            const stepObj = currentPlan.steps.find((s) =>  s && s.id === sp.id);
            if (stepObj) {
              Object.assign(stepObj, sp);
            }
            if (listEl) {
              const stepEl = listEl.querySelector(`.exec-plan-step[data-step-id="${sp.id}"]`);
              applyPatchToStep(stepEl, sp);
            }
          } catch (itemError) {
            safeWarn(`applyPatch.stepPatches[${i}]`, itemError);
          }
        }
      }

      if (patch.activeStepId !== undefined) {
        currentPlan.activeStepId = patch.activeStepId || undefined;
        if (listEl) {
          const actives = listEl.querySelectorAll('.exec-plan-step.active');
          actives.forEach((n) => {
            n.classList.remove('active');
          });
          if (currentPlan.activeStepId) {
            const newActive = listEl.querySelector(
              `.exec-plan-step[data-step-id="${currentPlan.activeStepId}"]`,
            );
            if (newActive) newActive.classList.add('active');
          }
        }
      }

      if (typeof patch.progress === 'number') {
        currentPlan.progress = patch.progress;
      }
      if (typeof patch.updatedAt === 'number') {
        currentPlan.updatedAt = patch.updatedAt;
      }
      if (!wasComplete && isPlanComplete(currentPlan) && typeof patch.updatedAt !== 'number') {
        let terminalEnd = null;
        for (let endIndex = 0; endIndex < currentPlan.steps.length; endIndex++) {
          const endedAt = currentPlan.steps[endIndex] && currentPlan.steps[endIndex].endedAt;
          if (typeof endedAt === 'number' && (terminalEnd === null || endedAt > terminalEnd)) {
            terminalEnd = endedAt;
          }
        }
        currentPlan.updatedAt = terminalEnd === null ? Date.now() : terminalEnd;
      }
      if (isPlanComplete(currentPlan)) frozenPlanId = currentPlan.planId;

      if (!hostEl && recoverPanelAfterFatal()) {
        notifyPetFoot();
        return;
      }

      renderCurrentStep();
      renderTaskOverview();
      renderEmptyState();
      renderLlmActivity();
      renderFooter();

      if (isPlanComplete(currentPlan)) {
        visible = !isPanelSuppressed();
        if (typeof turnStartedAt !== 'number' || typeof turnEndedAt === 'number') stopTick();
        applyVisibility();
      } else if (hasRunningStep(currentPlan) || (typeof turnStartedAt === 'number' && turnEndedAt === null)) {
        startTick();
      }
      notifyPetFoot();
      scheduleFlowPersist();
    } catch (e) {
      safeWarn('applyPatch', e);
      teardownMounts();
    }
  }

  function clear(opts = null) {
    try {
      opts = opts || {};
      if (opts.sealChapter) {
        sealLiveChapter({ status: opts.status || 'done', nextMeta: opts.nextMeta });
        visible = !isPanelSuppressed();
        applyVisibility();
        notifyPetFoot();
        return;
      }
      currentPlan = null;
      frozenPlanId = null;
      visible = !isPanelSuppressed();
      roundRecords = [];
      roundRecordByIteration = Object.create(null);
      resetRoundWindow();
      lastTool = { toolCallId: '', toolName: '', pending: false, ts: 0 };
      toolRecords = [];
      toolRecordById = Object.create(null);
      toolCallIds = Object.create(null);
      uniqueToolCallCount = 0;
      authoritativeToolCalls = null;
      calibratedUniqueToolCount = 0;
      footerStats = { totalTokenUsage: null, totalToolCalls: null };
      sealedChapters = [];
      sealedToolCount = 0;
      liveChapterMeta = null;
      directory.reset();
      setDockSheet('');
      // 文件列表来自 checkpoint；切会话/回滚时清视图，新一轮保留到下次拉取。
      checkpointTimeline.reset(opts.resetSessionFiles === false);
      try {
        if (window.ChatUI && typeof window.ChatUI.setCursorMessageId === 'function') {
          window.ChatUI.setCursorMessageId('');
        }
      } catch (_e) { /* ignore */ }
      if (typeof turnStartedAt !== 'number' || typeof turnEndedAt === 'number') stopTick();
      turnStartedAt = null;
      turnEndedAt = null;
      if (hostEl) {
        if (listEl) listEl.innerHTML = '';
        if (currentStepEl) {
          currentStepEl.innerHTML = '';
          currentStepEl.classList.add('hidden');
        }
        renderEmptyState();
        if (llmActivityEl) {
          llmActivityEl.innerHTML = '';
          llmActivityEl.classList.add('hidden');
        }
        renderTaskOverview();
        renderChapterDirectory();
        renderRoundTimeline(true);
        renderFooter();
        renderDockSheet();
      }
      applyVisibility();
      notifyPetFoot();
      scheduleFlowPersist();
    } catch (e) {
      safeWarn('clear', e);
      teardownMounts();
    }
  }

  function setVisible(v) {
    try {
      visible = !!v && !isPanelSuppressed();
      if (visible && !hostEl) {
        ensureMounted();
        fullRender();
      }
      applyVisibility();
      notifyPetFoot();
    } catch (e) {
      safeWarn('setVisible', e);
      teardownMounts();
    }
  }

  function setPageActive(active) {
    try {
      pageActive = !!active;
      if (pageActive && visible && !hostEl && !isPanelSuppressed()) {
        fullRender();
      }
      applyVisibility();
    } catch (e) {
      safeWarn('setPageActive', e);
      teardownMounts();
    }
  }

  function setCapabilityEnabled(enabled) {
    try {
      capabilityEnabled = !!enabled;
      applyVisibility();
    } catch (e) {
      safeWarn('setCapabilityEnabled', e);
      teardownMounts();
    }
  }

  function minimize() {
    try {
      document.body.classList.remove('summary-requested');
      minimized = true;
      applyVisibility();
    } catch (e) {
      safeWarn('minimize', e);
    }
  }

  function expand() {
    try {
      if (isPanelSuppressed()) return;
      minimized = false;
      if (currentPlan && !isPlanComplete(currentPlan)) visible = true;
      applyVisibility();
    } catch (e) {
      safeWarn('expand', e);
    }
  }

  function closeSummary() {
    minimize();
    document.querySelector<HTMLElement>('.chat-main > .workspace-switch .summary-toggle')?.focus({ preventScroll: true });
  }

  async function openSummaryDetail(target, value, list = '') {
    const session = getActiveSessionIdForSnapshot();
    const { showWorkspace } = await import('./review-ui.ts');
    if (session !== getActiveSessionIdForSnapshot()) return;
    await showWorkspace(target, target === 'file' ? value : undefined);
    if (target !== 'execution' || !workspaceSlot || session !== getActiveSessionIdForSnapshot()) return;
    setDockSheet(list);
    if (value) revealChapter(value);
  }

  /** 双击宠物或点击摘要图标，保留详细工作区的标签及终端。 */
  async function requestExpandFromPet() {
    try {
      if (isPanelSuppressed()) return;
      if (!window.ChatExecutionPlanBridge
        || typeof window.ChatExecutionPlanBridge.isEnabled !== 'function'
        || !window.ChatExecutionPlanBridge.isEnabled()) return;
      if (document.body.classList.contains('preview-open')) {
        const { hideWorkspace } = await import('./workspace-dock.ts');
        hideWorkspace();
      }
      document.body.classList.add('summary-requested');
      minimized = false;
      setVisible(true);
      renderFooter();
      refreshSnapshotTimeline();
      window.ChatAgentCards?.refreshSummary?.();
      summary?.root.querySelector('.summary-toggle')?.focus({ preventScroll: true });
    } catch (e) {
      safeWarn('requestExpandFromPet', e);
    }
  }

  /** 供后续阶段/桥接喂入 Footer 统计（Token/工具）；加性、不改契约。 */
  function applyRuntimeStats(stats) {
    try {
      if (!stats || typeof stats !== 'object') return;
      if (stats.totalTokenUsage !== undefined) footerStats.totalTokenUsage = stats.totalTokenUsage;
      if (typeof stats.totalToolCalls === 'number' && isFinite(stats.totalToolCalls)) {
        footerStats.totalToolCalls = stats.totalToolCalls;
        authoritativeToolCalls = Math.max(0, stats.totalToolCalls);
        calibratedUniqueToolCount = uniqueToolCallCount;
      }
      renderFooter();
      scheduleFlowPersist();
    } catch (e) {
      safeWarn('applyRuntimeStats', e);
    }
  }

  /** 导出可 JSON 序列化的执行流快照（不含 DOM / 偏好）。 */
  function getFlowSnapshot() {
    try {
      const { rounds, tools } = copyFlowRecords(roundRecords, toolRecords);
      return {
        currentPlan: currentPlan ? JSON.parse(JSON.stringify(currentPlan)) : null,
        frozenPlanId,
        roundRecords: rounds,
        toolRecords: tools,
        lastTool: { ...lastTool },
        footerStats: { ...footerStats },
        turnStartedAt,
        turnEndedAt,
        uniqueToolCallCount,
        calibratedUniqueToolCount,
        authoritativeToolCalls: typeof authoritativeToolCalls === 'number'
          ? authoritativeToolCalls
          : null,
        sealedChapters: JSON.parse(JSON.stringify(sealedChapters)),
        liveChapterMeta: liveChapterMeta ? { ...liveChapterMeta } : null,
        sealedToolCount,
      };
    } catch (e) {
      safeWarn('getFlowSnapshot', e);
      return null;
    }
  }

  /**
   * 从本地快照恢复执行流。
   * @param {object} snapshot
   * @param {{ overlayOnly?: boolean }} opts overlayOnly=true 时仅恢复轮次/工具，保留当前 plan。
   */
  function restoreFlowSnapshot(snapshot, opts) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    opts = opts || {};
    try {
      const records = copyFlowRecords(snapshot.roundRecords, snapshot.toolRecords);
      roundRecords = records.rounds;
      toolRecords = records.tools;
      ({ roundRecordByIteration, toolRecordById, toolCallIds, uniqueToolCallCount } = indexFlowRecords(records));

      lastTool = snapshot.lastTool && typeof snapshot.lastTool === 'object'
        ? { toolCallId: '', toolName: '', pending: false, ts: 0, ...snapshot.lastTool }
        : { toolCallId: '', toolName: '', pending: false, ts: 0 };
      footerStats = snapshot.footerStats && typeof snapshot.footerStats === 'object'
        ? { totalTokenUsage: null, totalToolCalls: null, ...snapshot.footerStats }
        : { totalTokenUsage: null, totalToolCalls: null };
      turnStartedAt = typeof snapshot.turnStartedAt === 'number' ? snapshot.turnStartedAt : null;
      turnEndedAt = typeof snapshot.turnEndedAt === 'number' ? snapshot.turnEndedAt : null;
      calibratedUniqueToolCount = typeof snapshot.calibratedUniqueToolCount === 'number'
        ? snapshot.calibratedUniqueToolCount
        : uniqueToolCallCount;
      authoritativeToolCalls = typeof snapshot.authoritativeToolCalls === 'number'
        ? snapshot.authoritativeToolCalls
        : null;
      resetRoundWindow();
      if (Array.isArray(snapshot.sealedChapters)) {
        sealedChapters = reconcileHistoricalChapters(snapshot.sealedChapters);
      }
      if (snapshot.liveChapterMeta && typeof snapshot.liveChapterMeta === 'object') {
        liveChapterMeta = { ...snapshot.liveChapterMeta };
        reconcileRestoredTools();
      }
      if (Array.isArray(snapshot.sealedChapters)) {
        sealedToolCount = sealedChapters.reduce((count, ch) => count + (ch.toolCount || 0), 0);
      } else if (typeof snapshot.sealedToolCount === 'number') {
        sealedToolCount = snapshot.sealedToolCount;
      }

      if (!opts.overlayOnly) {
        currentPlan = snapshot.currentPlan && hasSafePlanShape(snapshot.currentPlan)
          ? snapshot.currentPlan
          : null;
        frozenPlanId = snapshot.frozenPlanId || null;
      }

      visible = !isPanelSuppressed()
        && !!(currentPlan || roundRecords.length || sealedChapters.length);
      if (visible || hostEl) {
        ensureMounted();
        fullRender();
      } else {
        applyVisibility();
      }
      if (typeof turnStartedAt === 'number' && turnEndedAt === null) startTick();
      else if (hasRunningStep(currentPlan)) startTick();
      else if (isPlanComplete(currentPlan)) stopTick();
      notifyPetFoot();
      return true;
    } catch (e) {
      safeWarn('restoreFlowSnapshot', e);
      return false;
    }
  }

  function getPlan() {
    return currentPlan;
  }

  function isVisible() {
    return visible;
  }

  // ── 检查点数据：回滚按钮挂在章节上；变更文件走底栏弹出层 ──

  function notifySnapshotFileOpen(message, type) {
    try {
      if (window.Notification && typeof window.Notification.show === 'function') {
        window.Notification.show(message, type || 'info', { duration: 4000 });
        return;
      }
    } catch (_e) { /* ignore */ }
    try {
      if (window.ChatPage && typeof window.ChatPage.notifyUser === 'function') {
        window.ChatPage.notifyUser(message, type || 'info', { duration: 4000 });
      }
    } catch (_e2) { /* ignore */ }
  }

  function renderSnapshotFiles() {
    if (!snapshotFilesEl || activeSheet() === 'tools') return;
    try {
      paintSnapshotFiles(snapshotFilesEl, checkpointTimeline.state().files);
      renderFooter();
    } catch (e) {
      safeWarn('renderSnapshotFiles', e);
    }
  }

  function getActiveSessionIdForSnapshot() {
    try {
      if (window.ChatSessionStore
        && typeof window.ChatSessionStore.getActiveSessionId === 'function') {
        return window.ChatSessionStore.getActiveSessionId() || 'default';
      }
    } catch (_e) { /* ignore */ }
    return 'default';
  }

  function snapshotRestoreIconHtml() {
    if (window.AppIcon && typeof window.AppIcon.html === 'function') {
      return window.AppIcon.html('restore', { width: 14, className: 'etl-snapshot-restore-icon' });
    }
    return '↩';
  }

  function snapshotRestoreAllowed() {
    return snapshotCanRestoreFn ? !!snapshotCanRestoreFn() : true;
  }

  function syncSnapshotCheckpointsToChatUi() {
    const state = checkpointTimeline.state();
    const ids = Array.from(state.ids);
    try {
      if (window.ChatUI && typeof window.ChatUI.mergeCheckpointMessageIds === 'function') {
        window.ChatUI.mergeCheckpointMessageIds(ids);
      } else if (window.ChatUI && typeof window.ChatUI.setCheckpointMessageIds === 'function') {
        window.ChatUI.setCheckpointMessageIds(ids);
      }
      window.ChatUI?.setCursorMessageId?.(state.cursorMessageId, state.cursorRestored);
    } catch (_e) { /* ignore */ }
  }

  /** 时间轴条目即检查点；聊天气泡内存集合可能滞后，不能单独作为否决。 */
  function snapshotHasCheckpoint(messageId) {
    if (hasSnapshotCheckpoint(messageId)) return true;
    try {
      if (window.ChatUI && typeof window.ChatUI.hasCheckpointForMessage === 'function') {
        return !!window.ChatUI.hasCheckpointForMessage(messageId);
      }
    } catch (_e) { /* ignore */ }
    return false;
  }

  function applySnapshotRestoreButtonState(btn, messageId) {
    if (!btn) return;
    const hasCp = snapshotHasCheckpoint(messageId);
    const can = snapshotRestoreAllowed();
    btn.disabled = !hasCp || !can;
    btn.classList.toggle('etl-snapshot-restore-btn--ready', hasCp);
    const title = !hasCp
      ? t('etl.noCheckpointShort')
      : (can ? t('chat.rollback') : t('etl.waitRollbackShort'));
    btn.title = title;
    btn.setAttribute('aria-label', title);
  }

  function bindSnapshotRestoreButton(btn) {
    if (!btn || btn._snapshotRestoreBound) return;
    btn._snapshotRestoreBound = true;
    btn.addEventListener('click', (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      if (!btn || btn.disabled) return;
      const targetMessageId = btn.getAttribute('data-message-id');
      if (!targetMessageId) return;
      if (typeof snapshotRestoreHandler === 'function') {
        snapshotRestoreHandler(targetMessageId, btn);
      }
    });
  }

  function createSnapshotRestoreButton(messageId) {
    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'etl-snapshot-restore-btn';
    restoreBtn.setAttribute('data-message-id', messageId);
    restoreBtn.innerHTML = snapshotRestoreIconHtml();
    if (window.AppIcon && typeof window.AppIcon.hydrate === 'function') {
      window.AppIcon.hydrate(restoreBtn);
    }
    applySnapshotRestoreButtonState(restoreBtn, messageId);
    bindSnapshotRestoreButton(restoreBtn);
    return restoreBtn;
  }

  function refreshSnapshotTimeline() {
    void checkpointTimeline.refresh();
  }

  function renderCheckpointTimeline() {
    summary?.updateTimeline(checkpointTimeline.state());
    syncSnapshotCheckpointsToChatUi();
    bindLiveChapterIdentity();
    renderDockSheet();
    renderChapterDirectory();
    fetchChapterScenes(getActiveSessionIdForSnapshot());
    renderRoundTimeline(true);
    notifySnapshotRestoreAvailability();
  }

  /**
   * 注册回滚回调（由 chat-page 注入，复用消息气泡回滚逻辑）。
   * @param {{ onRestore?: function, canRestore?: function }} handlers
   */
  function registerSnapshotHandlers(handlers) {
    handlers = handlers || {};
    snapshotRestoreHandler = typeof handlers.onRestore === 'function' ? handlers.onRestore : null;
    snapshotCanRestoreFn = typeof handlers.canRestore === 'function' ? handlers.canRestore : null;
    refreshSnapshotTimeline();
  }

  function notifySnapshotRestoreAvailability() {
    if (!chapterTimelineEl) return;
    const list = chapterTimelineEl.querySelector('.etl-chapter-list');
    if (!list) return;
    const btns = list.querySelectorAll('.etl-snapshot-restore-btn');
    Array.prototype.forEach.call(btns, (btn) => {
      applySnapshotRestoreButtonState(btn, btn.getAttribute('data-message-id') || '');
    });
  }

  const {
    PANEL_WIDTH_MIN, PANEL_WIDTH_MAX, sharedBodyHtml, applyPanelWidth, bindPanelResizer,
    bindWorkbenchSplitter, disposeResizers,
  } = createPanelLayout({
    pref,
    get chapterTimelineEl() { return chapterTimelineEl; },
    get hostEl() { return hostEl; },
  });
  const {
    getRoundTools, roundDuration, markRoundsComplete, roundCompletionText, deriveRoundReason,
    estimateRemainingSeconds, roundVisualStatus, roundStatusLabel, deriveRoundTitle,
  } = createRoundStatus({
    clauseSep, PHASE_LABELS,
    get toolRecordById() { return toolRecordById; },
    get roundRecords() { return roundRecords; },
  });
  const {
    renderCurrentStep, renderList, applyPatchToStep, renderTaskOverview,
  } = createPlanSteps({
    listSep, estimateRemainingSeconds, PHASE_LABELS, safeWarn,
    get currentStepEl() { return currentStepEl; },
    get currentPlan() { return currentPlan; },
    get listEl() { return listEl; },
    get taskOverviewEl() { return taskOverviewEl; },
  });
  const {
    bindRoundTimelineEvents, unbindRoundTimelineEvents, patchFooterToolCount, renderRoundTimeline,
    syncRoundTimeline, findRoundNode, tryPatchRoundToolRow, patchRoundShellSummary,
    resetRoundWindow,
  } = createRoundTimeline({
    safeWarn, makeRoundToggle, sessionToolTotal, selectedChapterIsLive, getSelectedChapter,
    getRoundTools, roundDuration, roundCompletionText, deriveRoundReason, roundVisualStatus,
    roundStatusLabel, deriveRoundTitle,
    get roundRecords() { return roundRecords; },
    get summary() { return summary; },
    get roundTimelineEl() { return roundTimelineEl; },
    get roundRecordByIteration() { return roundRecordByIteration; },
    get authoritativeToolCalls() { return authoritativeToolCalls; },
    get hostEl() { return hostEl; },
    flowPageEl,
    get makeFrozenRoundNode() { return makeFrozenRoundNode; },
    get updateFlowStepCount() { return updateFlowStepCount; },
    get taskOverviewEl() { return taskOverviewEl; },
    get currentStepEl() { return currentStepEl; },
    get jumpToChatTool() { return jumpToChatTool; },
  });
  const {
    renderChapterDirectory, bindChapterTimelineEvents, unbindChapterTimelineEvents,
    patchCurrentChapterChrome, formatChapterDuration, updateFlowStepCount, jumpToChatTool,
    revealChapter,
  } = createChapterTimeline({
    isSnapshotCursorMessage, chapterElapsedLabel, getActiveSessionIdForSnapshot, safeSetTitle,
    isSnapshotRestoreHidden, isSyntheticLiveId, createSnapshotRestoreButton, fillChapterSceneLine,
    detachLiveWidgets, allChapterViews, directory, renderWorkbenchStatus, renderChapterScene,
    safeWarn, liveChapterViewModel, renderTaskOverview, renderCurrentStep, hideParkedLiveWidgets,
    get chapterTimelineEl() { return chapterTimelineEl; },
    get hostEl() { return hostEl; },
    get renderRoundTimeline() { return renderRoundTimeline; },
  });
  const {
    toggleDockSheet, bindFilesSheetControls, renderDockSheet, unbindFilesSheetControls,
    renderDockTools, setDockSheet, activeSheet,
  } = createActivitySheet({
    openSummaryDetail, safeWarn, renderSnapshotFiles,
    get snapshotFilesEl() { return snapshotFilesEl; },
    get summary() { return summary; },
    get hostEl() { return hostEl; },
    get sealedChapters() { return sealedChapters; },
    get toolRecords() { return toolRecords; },
  });
  const makeFrozenRoundNode = createHistoricalRoundView({
    makeRoundToggle, roundStatusLabel, formatChapterDuration, toolStatusClass, shortPath,
  });

  bindPreferenceRefresh();
  applyPanelWidth();

  return {
    setPlan,
    setWorkspaceSlot,
    applyPatch,
    clear,
    setVisible,
    setPageActive,
    setCapabilityEnabled,
    getPlan,
    isVisible,
    isPlanComplete,
    isPanelSuppressed,
    requestExpandFromPet,
    // Phase 4 新增
    minimize,
    expand,
    applyRuntimeStats,
    refreshPreferences,
    // Phase 5 新增：LLM 动作 + 执行流轮次
    applyToolActivity,
    applyRoundActivity,
    resetToolActivity,
    beginTurnTimer,
    endTurnTimer,
    getFlowSnapshot,
    restoreFlowSnapshot,
    hydrateFromStructured,
    sealChapter: sealLiveChapter,
    revealChapter,
    getSealedChapters() { return sealedChapters.slice(); },
    registerFlowPersist,
    flushFlowPersist,
    cancelFlowPersist,
    registerSnapshotHandlers,
    refreshSnapshotTimeline,
    notifySnapshotRestoreAvailability,
    hasSnapshotCheckpoint,
    getSnapshotCheckpointEntries,
    getSnapshotCursorMessageId,
    isSnapshotCursorMessage,
    isSnapshotCursorRestored,
    isSnapshotRestoreHidden,
  };
})();

if (typeof window !== 'undefined') {
  window.ChatExecutionPlan = ChatExecutionPlan;
}
