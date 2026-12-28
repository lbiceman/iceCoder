import { t } from '../i18n.ts';

interface PanelLayoutContext {
  readonly hostEl: HTMLElement | null;
  readonly chapterTimelineEl: HTMLElement | null;
  pref(name: string, fallback: number): number;
}

export function createPanelLayout(ctx: PanelLayoutContext) {

  const PANEL_WIDTH_MIN = 240;
  const PANEL_WIDTH_MAX = 640;
  const PANEL_WIDTH_DEFAULT = 320;
  let endPanelDrag = null;

  function clampPanelWidth(value) {
    const w = typeof value === 'number' ? value : parseInt(value, 10);
    const base = isFinite(w) ? w : PANEL_WIDTH_DEFAULT;
    const room = Math.max(PANEL_WIDTH_MIN, (window.innerWidth || PANEL_WIDTH_MAX) - 280);
    const max = Math.min(PANEL_WIDTH_MAX, room);
    return Math.round(Math.min(max, Math.max(PANEL_WIDTH_MIN, base)));
  }

  function applyPanelWidth(value?: number) {
    try {
      let w = value;
      if (w == null) w = ctx.pref('panelWidth', PANEL_WIDTH_DEFAULT);
      w = clampPanelWidth(w);
      document.documentElement.style.setProperty('--etl-w', `${w}px`);
      const handle = ctx.hostEl && ctx.hostEl.querySelector<HTMLElement>('.etl-panel-resizer');
      if (handle) handle.setAttribute('aria-valuenow', String(w));
      return w;
    } catch (_e) {
      return PANEL_WIDTH_DEFAULT;
    }
  }

  function commitPanelWidth(value) {
    const next = applyPanelWidth(value);
    if (!window.EtlPrefs || typeof window.EtlPrefs.set !== 'function') return;
    const stored = ctx.pref('panelWidth', PANEL_WIDTH_DEFAULT);
    if (next === stored) return;
    window.EtlPrefs.set({ panelWidth: next }).catch(() => {
      applyPanelWidth(ctx.pref('panelWidth', PANEL_WIDTH_DEFAULT));
    });
  }

  function bindPanelResizer(panel) {
    if (!panel) return;
    const handle = panel.querySelector('.etl-panel-resizer');
    if (!handle || handle.dataset.bound === '1') return;
    handle.dataset.bound = '1';
    applyPanelWidth();

    let dragging = false;
    const stop = () => {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove('pane-resizing');
      const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--etl-w'), 10);
      commitPanelWidth(current);
      if (endPanelDrag === stop) endPanelDrag = null;
    };
    endPanelDrag = stop;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      dragging = true;
      handle.setPointerCapture(event.pointerId);
      document.body.classList.add('pane-resizing');
      applyPanelWidth(panel.getBoundingClientRect().right - event.clientX);
      event.preventDefault();
    });
    handle.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      applyPanelWidth(panel.getBoundingClientRect().right - event.clientX);
    });
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
    handle.addEventListener('keydown', (event) => {
      const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--etl-w'), 10) || PANEL_WIDTH_DEFAULT;
      const step = event.shiftKey ? 32 : 16;
      if (event.key === 'ArrowLeft') commitPanelWidth(current + step);
      else if (event.key === 'ArrowRight') commitPanelWidth(current - step);
      else if (event.key === 'Home') commitPanelWidth(PANEL_WIDTH_DEFAULT);
      else return;
      event.preventDefault();
    });
  }

  // ── 时间格式化 ──

  // ── 挂载 ──

  function minimizeIconHtml() {
    return '<span class="etl-min-icon" aria-hidden="true"></span>';
  }

  function filesSheetHtml() {
    return `<div class="etl-files-sheet hidden" id="etl-snapshot-files"><div class="etl-files-sheet-head"><span class="etl-files-sheet-title">${t('etl.changedFiles')}</span><span class="etl-snapshot-header-count" id="etl-snapshot-files-count">${t('etl.noFiles')}</span><button type="button" class="etl-files-sheet-close" id="etl-files-sheet-close" title="${t('common.collapse')}" aria-label="${t('common.collapse')}">${minimizeIconHtml()}</button></div><div class="etl-files-sheet-body"><div class="etl-empty etl-snapshot-files-empty">${t('etl.noChanges')}</div><ol class="etl-snapshot-files-list hidden" id="etl-snapshot-files-list"></ol></div></div>`;
  }

  /** 单工作台：上检查点章节，下边用分段切换执行流和本章改动。 */
  function workbenchHtml() {
    return `<div class="etl-body etl-workbench"><section class="etl-wb-chapters" id="etl-chapter-timeline"><div class="etl-wb-section-head"><div class="etl-wb-section-header"><span class="etl-wb-section-title">${t('etl.checkpoints')}</span><span class="etl-wb-section-count" id="etl-chapter-node-count"></span></div></div><div class="etl-chapter-empty etl-empty">${t('etl.waiting')}</div><button type="button" class="etl-chapter-load-more hidden" id="etl-chapter-load-more">${t('etl.olderChapters')}</button><ol class="etl-chapter-list"></ol></section><div class="etl-wb-splitter" id="etl-wb-splitter" role="separator" aria-orientation="horizontal" tabindex="0" aria-label="${t('etl.resizeSplit')}"></div><section class="etl-wb-flow is-showing-flow" id="etl-panel-flow"><div class="etl-wb-section-head"><div class="etl-flow-tabs" role="tablist"><button type="button" class="etl-flow-tab is-active" data-flow-tab="flow" role="tab" aria-selected="true" id="etl-flow-tab-flow"><span>${t('etl.flow')}</span><span class="etl-flow-tab-count" id="etl-flow-step-count"></span></button><button type="button" class="etl-flow-tab" data-flow-tab="scene" role="tab" aria-selected="false" id="etl-flow-tab-scene"><span>${t('etl.scene.tab')}</span><span class="etl-flow-tab-count" id="etl-scene-tab-count"></span></button></div></div><div class="etl-flow-page is-active" data-flow-page="flow" id="etl-flow-page"><div class="etl-task-overview hidden" id="etl-task-overview"></div><div class="etl-current-step hidden" id="etl-current-step"></div><div class="etl-round-timeline" id="etl-round-timeline"><div class="etl-round-empty etl-empty hidden">${t('etl.waiting')}</div><div class="etl-round-prefix-hint hidden" id="etl-round-prefix-hint" role="note"></div><button type="button" class="etl-round-load-more hidden" id="etl-round-load-more">${t('etl.olderRounds')}</button><ol class="etl-round-list"></ol></div><div class="etl-empty etl-plan-empty hidden">${t('etl.noPlan')}</div><ol class="exec-plan-list" id="exec-plan-list"></ol><div class="etl-llm-activity hidden" id="etl-llm-activity" aria-live="polite"></div></div><div class="etl-chapter-scene etl-flow-page" id="etl-chapter-scene" data-flow-page="scene"></div></section>${filesSheetHtml()}</div>`;
  }

  function sharedBodyHtml() {
    return workbenchHtml();
  }

  /** 从 host 抓取渲染所需元素引用（模块级变量，后续渲染均以此为准）。 */


  // 检查点 / 执行流分隔线。比例只留在内存，整页刷新回到 46/54；面板重建会重新绑定。
  const WB_TOP_DEFAULT_RATIO = 46;
  const WB_MIN_PX = 72;
  let wbTopRatio = WB_TOP_DEFAULT_RATIO;
  let splitterBound = false;
  let endSplitterDrag = null;

  function applyWorkbenchRatio() {
    const top = ctx.chapterTimelineEl;
    const flow = ctx.hostEl && ctx.hostEl.querySelector<HTMLElement>('#etl-panel-flow');
    if (!top || !flow) return;
    // 按分隔线以外的剩余高度分配，避免固定高度的分隔线把底栏挤出容器
    top.style.flex = `${wbTopRatio} 1 0px`;
    flow.style.flex = `${100 - wbTopRatio} 1 0px`;
  }

  function workbenchBox(bench) {
    const rect = bench.getBoundingClientRect();
    const splitter = bench.querySelector('#etl-wb-splitter');
    const splitterPx = splitter ? splitter.offsetHeight : 0;
    return {
      top: rect.top,
      height: rect.height,
      splitterPx,
      available: Math.max(1, rect.height - splitterPx),
    };
  }

  function clampWorkbenchRatio(available, ratio) {
    const min = Math.min(50, (WB_MIN_PX / available) * 100);
    return Math.min(100 - min, Math.max(min, ratio));
  }

  function resetWorkbenchRatio() {
    wbTopRatio = WB_TOP_DEFAULT_RATIO;
    applyWorkbenchRatio();
  }

  function bindWorkbenchSplitter() {
    if (splitterBound || !ctx.hostEl) return;
    const splitter = ctx.hostEl.querySelector<HTMLElement>('#etl-wb-splitter');
    const bench = ctx.hostEl.querySelector<HTMLElement>('.etl-workbench');
    if (!splitter || !bench) return;
    splitterBound = true;
    applyWorkbenchRatio();

    const ratioFromClientY = (clientY) => {
      const box = workbenchBox(bench);
      if (box.height <= 0) return wbTopRatio;
      const raw = ((clientY - box.top - box.splitterPx / 2) / box.available) * 100;
      return clampWorkbenchRatio(box.available, raw);
    };

    let dragging = false;
    const stop = () => {
      if (!dragging) return;
      dragging = false;
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', stop);
      document.removeEventListener('pointercancel', stop);
      document.body.classList.remove('etl-splitter-dragging');
    };
    endSplitterDrag = stop;
    const onMove = (event) => {
      if (!dragging) return;
      wbTopRatio = ratioFromClientY(event.clientY);
      applyWorkbenchRatio();
      event.preventDefault();
    };
    const start = (event) => {
      if (event.button !== undefined && event.button !== 0) return;
      dragging = true;
      document.body.classList.add('etl-splitter-dragging');
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', stop);
      document.addEventListener('pointercancel', stop);
      event.preventDefault();
    };

    splitter.addEventListener('pointerdown', start);
    splitter.addEventListener('dblclick', resetWorkbenchRatio);
    splitter.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 10 : 2;
      if (event.key === 'ArrowUp') wbTopRatio -= step;
      else if (event.key === 'ArrowDown') wbTopRatio += step;
      else if (event.key === 'Home') wbTopRatio = WB_TOP_DEFAULT_RATIO;
      else return;
      wbTopRatio = clampWorkbenchRatio(workbenchBox(bench).available, wbTopRatio);
      applyWorkbenchRatio();
      event.preventDefault();
    });
  }

  function disposeResizers() {
    endSplitterDrag?.();
    endSplitterDrag = null;
    splitterBound = false;
    endPanelDrag?.();
    endPanelDrag = null;
  }
  return {
    PANEL_WIDTH_MIN, PANEL_WIDTH_MAX, sharedBodyHtml, applyPanelWidth, bindPanelResizer,
    bindWorkbenchSplitter, disposeResizers,
  };
}
