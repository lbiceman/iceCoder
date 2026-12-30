import type { Chapter, createChapterDirectory } from '../models/chapter-directory.ts';
import { getLocale, t } from '../i18n.ts';
import { formatClock } from '../models/plan-format.ts';

interface ChapterTimelineContext {
  readonly hostEl: HTMLElement | null;
  readonly chapterTimelineEl: HTMLElement | null;
  readonly directory: ReturnType<typeof createChapterDirectory>;
  isSnapshotCursorMessage(id: string): boolean;
  isSnapshotRestoreHidden(id: string): boolean;
  isSyntheticLiveId(id: string): boolean;
  chapterElapsedLabel(chapter: Chapter): string;
  getActiveSessionIdForSnapshot(): string;
  createSnapshotRestoreButton(id: string): HTMLElement;
  fillChapterSceneLine(el: Element, chapter: Chapter): void;
  allChapterViews(): Chapter[];
  liveChapterViewModel(): Chapter | null;
  renderRoundTimeline(force: boolean): void;
  detachLiveWidgets(): void;
  hideParkedLiveWidgets(): void;
  renderWorkbenchStatus(): void;
  renderChapterScene(): void;
  renderTaskOverview(): void;
  renderCurrentStep(): void;
  safeSetTitle(el: Element, title: string): void;
  safeWarn(where: string, error: unknown): void;
}

export function createChapterTimeline(ctx: ChapterTimelineContext) {
  let chapterTimelineBound = false;
  let chapterClickHandler = null;

  function chapterStatusLabel(status) {
    if (status === 'running') return t('etl.status.running');
    if (status === 'failed') return t('etl.status.failed');
    if (status === 'paused') return t('etl.status.paused');
    if (status === 'stopped') return t('etl.status.stopped');
    if (status === 'interrupted') return t('etl.status.interrupted');
    return t('etl.status.done');
  }

  function chapterRunPhase(status) {
    if (status === 'running') return 'running';
    if (status === 'failed' || status === 'interrupted') return 'error';
    return 'done';
  }

  function applyChapterRunDot(dot, status) {
    if (!dot) return;
    const phase = chapterRunPhase(status);
    dot.className = `chat-sidebar-item-run-dot is-${phase}`;
    dot.setAttribute('aria-label', chapterStatusLabel(status));
  }

  function makeChapterRunDot(status) {
    const dot = document.createElement('span');
    applyChapterRunDot(dot, status);
    return dot;
  }

  function chapterMarkerLabel(key) {
    if (key === 'compaction') return t('etl.marker.compaction');
    if (key === 'circuit') return t('etl.marker.circuit');
    if (key === 'subagent') return t('etl.marker.subagent');
    return '';
  }

  function formatChapterDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '';
    if (ms < 60000) return `${Math.max(1, Math.round(ms / 1000))}s`;
    return formatClock(ms);
  }

  function makeChapterNode(chapter, index, isCurrent, selected) {
    const isCursor = !!(chapter.messageId && ctx.isSnapshotCursorMessage(chapter.messageId));
    const li = document.createElement('li');
    li.className = 'etl-chapter-node etl-snapshot-node'
      + (isCurrent ? ' is-current' : '')
      + (selected ? ' is-selected' : '')
      + (isCursor ? ' is-cursor' : '')
      + ' status-' + (chapter.status || 'done');
    if (chapter.messageId) li.setAttribute('data-message-id', chapter.messageId);
    li.setAttribute('data-chapter-index', String(index));

    const rail = document.createElement('div');
    rail.className = 'etl-snapshot-rail';
    rail.setAttribute('aria-hidden', 'true');
    const marker = document.createElement('span');
    marker.className = 'etl-chapter-marker etl-snapshot-index etl-chapter-index';
    marker.textContent = String(index);
    const line = document.createElement('span');
    line.className = 'etl-snapshot-line';
    rail.appendChild(marker);
    rail.appendChild(line);

    const card = document.createElement('div');
    card.className = 'etl-snapshot-card etl-chapter-row';
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.setAttribute('aria-selected', selected ? 'true' : 'false');

    const main = document.createElement('div');
    main.className = 'etl-chapter-main';
    const timeEl = document.createElement('time');
    timeEl.className = 'etl-snapshot-time etl-chapter-clock';
    timeEl.textContent = ctx.chapterElapsedLabel(chapter);
    timeEl.setAttribute('title', t('etl.roundTime', { time: timeEl.textContent }));
    const clockRow = document.createElement('div');
    clockRow.className = 'etl-chapter-clock-row';
    clockRow.appendChild(timeEl);
    clockRow.appendChild(makeChapterRunDot(chapter.status));
    if (chapter.status === 'interrupted') {
      const sid = ctx.getActiveSessionIdForSnapshot();
      const review = document.createElement('button');
      review.type = 'button';
      review.className = 'etl-interrupted-review';
      review.textContent = getLocale() === 'en' ? 'Review interruption' : '核对中断任务';
      review.addEventListener('click', event => {
        event.stopPropagation();
        const input = document.querySelector<HTMLTextAreaElement>('#chat-input');
        if (!input || sid !== ctx.getActiveSessionIdForSnapshot()) return;
        const title = String(chapter.preview || '').slice(0, 160);
        const prompt = getLocale() === 'en'
          ? 'Read-only review of interrupted task ' + JSON.stringify(title) + '. Check files, Git changes and receipts. Report completed, uncertain and remaining steps. Do not replay actions or write files.'
          : '只读核对中断的任务' + JSON.stringify(title) + '。请检查文件、Git 差异和已有回执，分别列出已完成、结果未知和待执行的步骤。不要重放操作或写入文件。';
        if (document.documentElement.dataset.shell === 'mobile') window.ChatExecutionPlan?.minimize?.();
        input.value += (input.value ? '\n' : '') + prompt;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      });
      clockRow.appendChild(review);
    }

    const titleRow = document.createElement('div');
    titleRow.className = 'etl-chapter-title-row';
    const preview = document.createElement('div');
    preview.className = 'etl-snapshot-preview etl-chapter-title';
    preview.textContent = chapter.preview || t('etl.noPreview');
    ctx.safeSetTitle(preview, preview.textContent);
    titleRow.appendChild(preview);
    if (chapter.messageId && ctx.isSnapshotRestoreHidden(chapter.messageId)) {
      card.classList.add('etl-snapshot-card--no-restore');
    } else if (chapter.messageId && !ctx.isSyntheticLiveId(chapter.messageId)) {
      titleRow.appendChild(ctx.createSnapshotRestoreButton(chapter.messageId));
    }
    main.appendChild(clockRow);
    main.appendChild(titleRow);
    const sceneLine = document.createElement('div');
    sceneLine.className = 'etl-chapter-scene-line';
    ctx.fillChapterSceneLine(sceneLine, chapter);
    main.appendChild(sceneLine);
    card.appendChild(main);
    li.appendChild(rail);
    li.appendChild(card);
    return li;
  }

  function syncChapterEmptyAndLoadMore(allCount, visibleCount) {
    if (!ctx.chapterTimelineEl) return;
    const empty = ctx.chapterTimelineEl.querySelector<HTMLElement>('.etl-chapter-empty');
    if (empty) empty.classList.toggle('hidden', allCount > 0);
    const loadMore = ctx.chapterTimelineEl.querySelector<HTMLElement>('#etl-chapter-load-more');
    if (!loadMore) return;
    const hiddenCount = Math.max(0, allCount - visibleCount);
    loadMore.classList.toggle('hidden', hiddenCount <= 0);
    loadMore.textContent = hiddenCount
      ? t('etl.olderChaptersCount', { n: hiddenCount })
      : t('etl.olderChapters');
  }

  function updateFlowStepCount(n) {
    const el = ctx.hostEl && ctx.hostEl.querySelector<HTMLElement>('#etl-flow-step-count');
    if (!el) return;
    el.textContent = n > 0 ? String(n) : '';
    el.title = n > 0 ? t('etl.stepCount', { n }) : '';
  }

  function renderChapterDirectory(options?: { focus?: boolean; reveal?: boolean; scrollToLatest?: boolean }) {
    options = options || {};
    if (!ctx.chapterTimelineEl) return;
    try {
      ctx.detachLiveWidgets();
      const list = ctx.chapterTimelineEl.querySelector<HTMLElement>('.etl-chapter-list');
      if (!list) return;
      list.innerHTML = '';
      const all = ctx.allChapterViews();
      const { visible, current: selected } = ctx.directory.rows(all);
      syncChapterEmptyAndLoadMore(all.length, visible.length);
      ctx.renderWorkbenchStatus();

      for (let i = 0; i < visible.length; i++) {
        const { chapter, index } = visible[i];
        const isCurrent = !!chapter.live || chapter === all[all.length - 1];
        if (i > 0 && index > visible[i - 1].index + 1) {
          const gap = document.createElement('li');
          gap.className = 'etl-chapter-gap';
          gap.textContent = t('etl.chapterGap', { n: index - visible[i - 1].index - 1 });
          list.appendChild(gap);
        }
        list.appendChild(makeChapterNode(chapter, index + 1, isCurrent, chapter === selected));
      }

      if (options.scrollToLatest && !ctx.directory.pinned && list.lastElementChild && list.lastElementChild.scrollIntoView) {
        list.lastElementChild.scrollIntoView({ block: 'nearest' });
      }
      ctx.renderChapterScene();
      if (options.reveal) {
        const target = list.querySelector<HTMLElement>('.etl-chapter-node.is-selected');
        target?.scrollIntoView?.({ block: 'nearest' });
        if (options.focus) target?.querySelector<HTMLElement>('.etl-chapter-row')?.focus({ preventScroll: true });
      }
    } catch (e) {
      ctx.safeWarn('renderChapterDirectory', e);
    }
  }

  function patchCurrentChapterChrome() {
    if (!ctx.chapterTimelineEl) return;
    const live = ctx.liveChapterViewModel();
    if (!live) return;
    const node = ctx.chapterTimelineEl.querySelector<HTMLElement>('.etl-chapter-node.is-current');
    if (!node) {
      renderChapterDirectory();
      return;
    }
    const title = node.querySelector<HTMLElement>('.etl-chapter-title');
    if (title && live.preview) {
      title.textContent = live.preview;
      ctx.safeSetTitle(title, live.preview);
    }
    const statusEl = node.querySelector<HTMLElement>('.chat-sidebar-item-run-dot');
    if (statusEl) applyChapterRunDot(statusEl, live.status);
    node.classList.remove('status-running', 'status-done', 'status-failed', 'status-paused', 'status-stopped', 'status-interrupted');
    node.classList.add('status-' + (live.status || 'done'));
    const clock = node.querySelector<HTMLElement>('.etl-chapter-clock');
    if (clock) {
      clock.textContent = ctx.chapterElapsedLabel(live);
      clock.setAttribute('title', t('etl.roundTime', { time: clock.textContent }));
      clock.classList.remove('hidden');
    }
    const sceneLine = node.querySelector<HTMLElement>('.etl-chapter-scene-line');
    if (sceneLine) ctx.fillChapterSceneLine(sceneLine, live);
    ctx.renderWorkbenchStatus();
  }

  function selectChapter(messageId, indexAttr, focus = false) {
    if (!ctx.directory.select(ctx.allChapterViews(), messageId, indexAttr)) return;
    renderChapterDirectory({ reveal: true, focus });
    ctx.renderTaskOverview();
    ctx.renderCurrentStep();
    ctx.renderRoundTimeline(true);
    ctx.hideParkedLiveWidgets();
  }

  function revealChapter(messageId) {
    if (messageId) selectChapter(messageId, null);
  }

  function jumpToChatTool(toolCallId) {
    if (!toolCallId) return;
    try {
      if (window.ChatUI && typeof window.ChatUI.scrollToToolCall === 'function') {
        window.ChatUI.scrollToToolCall(toolCallId);
      }
    } catch (e) {
      ctx.safeWarn('jumpToChatTool', e);
    }
  }

  function handleChapterTimelineInteraction(event) {
    try {
      const target = event.target;
      if (!target || !target.closest) return;
      if (target.closest('.etl-snapshot-restore-btn, .etl-interrupted-review')) return;
      const loadMore = target.closest('#etl-chapter-load-more');
      if (loadMore) {
        if (event.type !== 'click') return;
        ctx.directory.more();
        renderChapterDirectory();
        return;
      }
      const row = target.closest('.etl-chapter-row');
      if (!row) return;
      const node = row.closest('.etl-chapter-node');
      if (!node) return;
      if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
      if (event.type === 'keydown') event.preventDefault();
      selectChapter(node.getAttribute('data-message-id') || '', node.getAttribute('data-chapter-index'), event.type === 'keydown');
    } catch (e) {
      ctx.safeWarn('chapterTimelineClick', e);
    }
  }

  function unbindChapterTimelineEvents() {
    if (ctx.chapterTimelineEl && chapterClickHandler) {
      ctx.chapterTimelineEl.removeEventListener('click', chapterClickHandler);
      ctx.chapterTimelineEl.removeEventListener('keydown', chapterClickHandler);
    }
    chapterClickHandler = null;
    chapterTimelineBound = false;
  }

  function bindChapterTimelineEvents() {
    if (!ctx.chapterTimelineEl) return;
    if (chapterTimelineBound) return;
    chapterClickHandler = handleChapterTimelineInteraction;
    ctx.chapterTimelineEl.addEventListener('click', chapterClickHandler);
    ctx.chapterTimelineEl.addEventListener('keydown', chapterClickHandler);
    chapterTimelineBound = true;
  }

  return {
    renderChapterDirectory, bindChapterTimelineEvents, unbindChapterTimelineEvents,
    patchCurrentChapterChrome, formatChapterDuration, updateFlowStepCount, jumpToChatTool,
    revealChapter,
  };
}
