import type { createRoundStatus, RoundRecord } from '../models/round-status.ts';
import type { Chapter } from '../models/chapter-directory.ts';
import { t } from '../i18n.ts';
import { formatToolDuration } from '../models/plan-format.ts';
import { actionObjectText, groupedRoundTools, humanizeToolName, inferToolIntent, toolStatusClass } from '../models/tool-activity.ts';

interface RoundTimelineContext extends Pick<ReturnType<typeof createRoundStatus>,
  'getRoundTools' | 'roundDuration' | 'roundCompletionText' | 'deriveRoundReason' |
  'roundVisualStatus' | 'roundStatusLabel' | 'deriveRoundTitle'> {
  readonly roundRecords: readonly RoundRecord[];
  readonly roundRecordByIteration: Record<string, RoundRecord>;
  readonly authoritativeToolCalls: number | null;
  readonly summary: { updateTools(count: string): void } | null;
  readonly hostEl: HTMLElement | null;
  readonly currentStepEl: HTMLElement | null;
  readonly roundTimelineEl: HTMLElement | null;
  readonly taskOverviewEl: HTMLElement | null;
  getSelectedChapter(): Chapter | null;
  selectedChapterIsLive(): boolean;
  makeFrozenRoundNode(round: unknown): HTMLElement;
  makeRoundToggle(expanded: boolean): HTMLElement;
  flowPageEl(): HTMLElement | null;
  sessionToolTotal(): number;
  updateFlowStepCount(count: number): void;
  jumpToChatTool(id: string): void;
  safeWarn(where: string, error: unknown): void;
}

export function createRoundTimeline(ctx: RoundTimelineContext) {
  const MAX_TOOLS_PER_ROUND_DOM = 80;

  let expandedRounds = Object.create(null);
  let roundVisibleLimit = 20;
  let roundTimelineBound = false;
  let roundTimelineBoundEl = null;
  let roundTimelineClickHandler = null;
  let roundTimelineKeydownHandler = null;
  let cachedLoadMoreHidden = -1;

  function buildAllRoundPills(tools) {
    const pills = [];
    const grouped = Object.create(null);
    for (let i = 0; i < tools.length; i++) {
      const tool = tools[i];
      const key = tool.toolName + '|' + (tool.detail || tool.target || '');
      if (!grouped[key]) {
        grouped[key] = { tool, count: 0 };
      }
      grouped[key].count++;
    }
    const keys = Object.keys(grouped);
    for (let k = 0; k < keys.length; k++) {
      const entry = grouped[keys[k]];
      let label = inferToolIntent(entry.tool);
      if (entry.count > 1) label += ` ×${entry.count}`;
      pills.push({
        label,
        raw: entry.tool.toolName + (entry.tool.detail ? ` · ${entry.tool.detail}` : ''),
      });
    }
    return pills;
  }

  /** 折叠态：任意工具类型均只展示首个 +「...」。 */
  function buildCollapsedRoundPill(tools) {
    if (!tools.length) return [];
    const firstTool = tools[0];
    const label = inferToolIntent(firstTool);
    const path = firstTool.detail || firstTool.target || '';
    if (tools.length === 1) {
      return [{
        label,
        raw: firstTool.toolName + (path ? ` · ${path}` : ''),
      }];
    }
    return [{
      label: `${label}...`,
      raw: firstTool.toolName + (path ? ` · ${path}` : ''),
      title: t('etl.toolCount', { n: tools.length }),
    }];
  }

  /** 折叠态合并为一条；展开态展示全部 pill。 */
  function buildRoundPills(tools, collapsed) {
    if (!collapsed) return buildAllRoundPills(tools);
    return buildCollapsedRoundPill(tools);
  }

  function roundPillSignature(tools, collapsed) {
    if (!tools.length) return '0';
    if (collapsed) {
      const first = tools[0];
      return `c:${first.toolCallId}:${tools.length}`;
    }
    return 'e:' + tools.map((tool) =>  tool.toolCallId).join(',');
  }

  function renderRoundPills(summary, tools, record) {
    if (!summary) return;
    const collapsed = !isRoundExpanded(record);
    const title = ctx.deriveRoundTitle(record);
    const pills = buildRoundPills(tools, collapsed).filter((pill) => {
      return pill.label && title.indexOf(pill.label) < 0;
    });
    const host = summary.querySelector('.etl-round-meta') || summary;
    const wrap = host.querySelector('.etl-round-pills');
    if (!pills.length) {
      if (wrap) wrap.parentNode.removeChild(wrap);
      return;
    }
    const nextSig = roundPillSignature(tools, collapsed);
    if (wrap && wrap.dataset.pillSig === nextSig) return;
    if (wrap) wrap.parentNode.removeChild(wrap);
    const pillWrap = document.createElement('div');
    pillWrap.className = 'etl-round-pills' + (collapsed ? ' etl-round-pills--folded' : '');
    pillWrap.dataset.pillSig = nextSig;
    for (let p = 0; p < pills.length; p++) {
      const pill = document.createElement('span');
      pill.className = 'etl-round-pill';
      pill.textContent = pills[p].label;
      pill.title = pills[p].title || pills[p].raw || '';
      pillWrap.appendChild(pill);
    }
    host.appendChild(pillWrap);
  }

  /** 按当前展开态刷新所有可见轮次的摘要 pill（避免旧轮次残留多条工具标签）。 */
  function refreshVisibleRoundPillSummaries() {
    if (!ctx.roundTimelineEl) return;
    try {
      const nodes = ctx.roundTimelineEl.querySelectorAll<HTMLElement>('.etl-round-node');
      Array.prototype.forEach.call(nodes, (node) => {
        const iter = node.dataset.iteration;
        if (!iter) return;
        const record = ctx.roundRecordByIteration[iter];
        if (!record) return;
        const expanded = isRoundExpanded(record);
        node.classList.toggle('is-expanded', expanded);
        if (record.isFinal) node.classList.add('is-final');
        const row = node.querySelector('.etl-round-row');
        if (row) row.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        const toggle = node.querySelector('.etl-round-toggle');
        if (toggle) {
          toggle.textContent = expanded ? '▴' : '▾';
          toggle.setAttribute('aria-label', expanded ? t('etl.collapseRound') : t('etl.expandRound'));
        }
        rebuildRoundPillsInNode(node, record);
      });
    } catch (e) {
      ctx.safeWarn('refreshVisibleRoundPillSummaries', e);
    }
  }

  function paintGroupedRoundActions(actions, tools) {
    if (!actions) return;
    const groups = groupedRoundTools(tools || []);
    actions.innerHTML = '';
    for (let i = 0; i < groups.length; i++) {
      actions.appendChild(makeRoundActionRow(groups[i].tool, groups[i].count, groups[i].ids));
    }
  }

  function makeRoundActionRow(tool, count?: number, ids?: string[]) {
    const status = toolStatusClass(tool.status);
    const row = document.createElement('li');
    row.className = `etl-round-action etl-round-tool status-${status}`;
    row.dataset.toolCallId = tool.toolCallId || '';
    if (tool.toolCallId) {
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
    }
    if (ids && ids.length) row.dataset.toolIds = ids.join(',');
    row.title = t('etl.jump');
    row.dataset.status = tool.status;
    if (typeof tool.callTs === 'number') row.dataset.callTs = String(tool.callTs);
    if (typeof tool.resultTs === 'number') row.dataset.resultTs = String(tool.resultTs);
    const icon = document.createElement('span');
    icon.className = 'etl-round-action-icon etl-round-tool-icon';
    icon.textContent = status === 'interrupted' ? '?' : status === 'failed' ? '×' : '✓';
    const body = document.createElement('div');
    body.className = 'etl-round-action-body';
    const name = document.createElement('div');
    name.className = 'etl-round-action-name';
    name.textContent = actionObjectText(tool, count || 1);
    name.title = humanizeToolName(tool.toolName);
    body.appendChild(name);
    const dur = document.createElement('span');
    dur.className = 'etl-round-action-dur etl-round-tool-duration';
    dur.textContent = formatToolDuration(tool);
    row.appendChild(icon);
    row.appendChild(body);
    row.appendChild(dur);
    return row;
  }

  function getVisibleRoundRecords() {
    return ctx.roundRecords.slice(-roundVisibleLimit);
  }

  function isRoundInVisibleWindow(record) {
    if (!record) return false;
    const visible = getVisibleRoundRecords();
    for (let i = 0; i < visible.length; i++) {
      if (visible[i].iteration === record.iteration) return true;
    }
    return false;
  }

  function findRoundNode(iteration) {
    if (!ctx.roundTimelineEl) return null;
    return ctx.roundTimelineEl.querySelector(`.etl-round-node[data-iteration="${iteration}"]`);
  }

  function getRoundListContext() {
    bindRoundTimelineEvents();
    if (!ctx.roundTimelineEl) return null;
    const empty = ctx.roundTimelineEl.querySelector<HTMLElement>('.etl-round-empty');
    const list = ctx.roundTimelineEl.querySelector<HTMLElement>('.etl-round-list');
    if (empty) empty.classList.add('hidden');
    return { empty, list };
  }

  function syncLoadMoreButton(force = false) {
    if (!ctx.roundTimelineEl) return;
    const loadMore = ctx.roundTimelineEl.querySelector<HTMLElement>('#etl-round-load-more');
    if (!loadMore) return;
    const hiddenCount = Math.max(0, ctx.roundRecords.length - roundVisibleLimit);
    // 前缀缺口与“本地隐藏数量”是两套独立状态；即使按钮数量未变化也必须刷新提示。
    syncPrefixGapHint();
    if (!force && hiddenCount === cachedLoadMoreHidden) return;
    cachedLoadMoreHidden = hiddenCount;
    loadMore.classList.toggle('hidden', hiddenCount <= 0);
    loadMore.textContent = t('etl.olderRounds') + (hiddenCount ? ` (${hiddenCount})` : '');
  }

  /** 前缀缺口提示已废弃：编年史从会话数据回填，不再叫人去聊天区翻历史。 */
  function syncPrefixGapHint() {
    if (!ctx.roundTimelineEl) return;
    const hint = ctx.roundTimelineEl.querySelector<HTMLElement>('#etl-round-prefix-hint');
    if (!hint) return;
    hint.classList.add('hidden');
    hint.textContent = '';
  }

  function isRoundExpanded(record) {
    if (!record) return false;
    const key = String(record.iteration);
    return expandedRounds[key] === true;
  }

  function applyRoundExpandPresentation(roundNode, record) {
    if (!roundNode || !record) return;
    const expanded = isRoundExpanded(record);
    roundNode.classList.toggle('is-expanded', expanded);
    const row = roundNode.querySelector('.etl-round-row');
    if (row) row.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    const toggle = roundNode.querySelector('.etl-round-toggle');
    if (toggle) {
      toggle.textContent = expanded ? '▴' : '▾';
      toggle.setAttribute('aria-label', expanded ? t('etl.collapseRound') : t('etl.expandRound'));
    }
    if (expanded) {
      const pills = roundNode.querySelector('.etl-round-pills');
      if (pills) pills.parentNode.removeChild(pills);
      appendRoundDetailElement(roundNode, record);
      const detail = roundNode.querySelector('.etl-round-detail');
      const actions = detail && detail.querySelector('.etl-round-actions');
      if (actions) paintGroupedRoundActions(actions, ctx.getRoundTools(record));
      patchRoundReason(roundNode, record);
    } else {
      syncRoundToolsPreview(roundNode, record);
    }
  }

  /** 紧凑轮次壳（对齐 chat appendToolAction）：仅 summary + live 工具槽，不建 detail。 */
  function createRoundShell(record) {
    const visualStatus = ctx.roundVisualStatus(record);
    const item = document.createElement('li');
    item.className = 'etl-round-node etl-round-card status-' + visualStatus
      + (record.isFinal ? ' is-final' : '');
    item.dataset.iteration = String(record.iteration);

    const row = document.createElement('div');
    row.className = 'etl-round-row';
    row.setAttribute('role', 'button');
    row.setAttribute('tabindex', '0');
    row.setAttribute('aria-expanded', 'false');

    const marker = document.createElement('span');
    marker.className = 'etl-round-marker';
    marker.textContent = String(record.iteration);

    const summary = document.createElement('div');
    summary.className = 'etl-round-summary';

    const head = document.createElement('div');
    head.className = 'etl-round-head';
    const title = document.createElement('span');
    title.className = 'etl-round-title';
    title.textContent = ctx.deriveRoundTitle(record);
    const time = document.createElement('span');
    time.className = 'etl-round-duration';
    time.textContent = ctx.roundDuration(record);
    const toggle = ctx.makeRoundToggle(false);
    const badge = document.createElement('span');
    badge.className = `etl-round-badge status-${visualStatus}`;
    badge.textContent = ctx.roundStatusLabel(visualStatus);
    head.appendChild(title);
    head.appendChild(time);
    head.appendChild(badge);
    head.appendChild(toggle);
    summary.appendChild(head);

    const meta = document.createElement('div');
    meta.className = 'etl-round-meta';
    summary.appendChild(meta);

    const liveTools = document.createElement('ul');
    liveTools.className = 'etl-round-live-tools';
    summary.appendChild(liveTools);

    row.appendChild(marker);
    row.appendChild(summary);
    item.appendChild(row);
    return item;
  }

  function ensureLiveToolsList(roundNode) {
    if (!roundNode) return null;
    const summary = roundNode.querySelector('.etl-round-summary');
    if (!summary) return null;
    let list = summary.querySelector('.etl-round-live-tools');
    if (list) return list;
    list = document.createElement('ul');
    list.className = 'etl-round-live-tools';
    summary.appendChild(list);
    return list;
  }

  function syncRoundToolsPreview(roundNode, record) {
    if (!roundNode || !record || isRoundExpanded(record)) return;
    const summary = roundNode.querySelector('.etl-round-summary');
    if (!summary) return;
    renderRoundPills(summary, ctx.getRoundTools(record), record);
  }

  function appendToolRowToDetail(roundNode, tool) {
    if (!roundNode || !tool) return;
    appendRoundDetailElement(roundNode, ctx.roundRecordByIteration[roundNode.dataset.iteration]);
    const detail = roundNode.querySelector('.etl-round-detail');
    if (!detail) return;
    const actions = detail.querySelector('.etl-round-actions');
    if (!actions) return;
    const record = ctx.roundRecordByIteration[roundNode.dataset.iteration];
    paintGroupedRoundActions(actions, record ? ctx.getRoundTools(record) : [tool]);
  }

  function syncRoundFinalDetail(roundNode, record) {
    if (!roundNode || !record || !record.isFinal) return;
    const detail = roundNode.querySelector('.etl-round-detail');
    if (!detail || ctx.getRoundTools(record).length) return;
    const actionLabel = detail.querySelector('.etl-round-section-label');
    if (actionLabel) actionLabel.textContent = t('etl.roundResult');
    if (!detail.querySelector('.etl-round-complete')) {
      rebuildRoundDetailBody(detail, record);
    } else {
      const completion = detail.querySelector('.etl-round-complete');
      if (completion) completion.textContent = ctx.roundCompletionText(record);
    }
  }

  /** 对齐 chat appendToolAction：折叠态写入隐藏槽供 patch；展开态只写入 detail。 */
  function appendLiveToolToRound(roundNode, tool) {
    if (!roundNode || !tool || !tool.toolCallId) return;
    const record = ctx.roundRecordByIteration[roundNode.dataset.iteration];
    if (!record) return;
    if (isRoundExpanded(record)) {
      appendToolRowToDetail(roundNode, tool);
      return;
    }
    const list = ensureLiveToolsList(roundNode);
    if (!list || list.querySelector(`[data-tool-call-id="${tool.toolCallId}"]`)) return;
    list.appendChild(makeRoundActionRow(tool));
    while (list.children.length > MAX_TOOLS_PER_ROUND_DOM) {
      list.removeChild(list.firstElementChild);
    }
    syncRoundToolsPreview(roundNode, record);
  }

  function patchRoundShellSummary(roundNode, record) {
    if (!roundNode || !record) return;
    const visualStatus = ctx.roundVisualStatus(record);
    roundNode.classList.remove('status-done', 'status-failed', 'status-running', 'status-paused', 'status-interrupted', 'status-unverified');
    roundNode.classList.add(`status-${visualStatus}`);
    roundNode.classList.toggle('is-final', !!record.isFinal);
    const marker = roundNode.querySelector('.etl-round-marker');
    if (marker) marker.textContent = String(record.iteration);
    const title = roundNode.querySelector('.etl-round-title');
    if (title) title.textContent = ctx.deriveRoundTitle(record);
    const badge = roundNode.querySelector('.etl-round-badge');
    if (badge) {
      badge.className = `etl-round-badge status-${visualStatus}`;
      badge.textContent = ctx.roundStatusLabel(visualStatus);
    }
    const time = roundNode.querySelector('.etl-round-duration');
    if (time) time.textContent = ctx.roundDuration(record);
    applyRoundExpandPresentation(roundNode, record);
    syncRoundFinalDetail(roundNode, record);
  }

  function patchFooterToolCount() {
    if (!ctx.summary) return;
    const count = ctx.sessionToolTotal();
    ctx.summary.updateTools(count > 0 || ctx.authoritativeToolCalls !== null ? String(count) : '—');
  }

  /** 新增可见轮次：≤limit append 壳；>limit remove 首条再 append。 */
  function pushRoundShellToList(list, record) {
    if (!list || !record) return null;
    if (findRoundNode(record.iteration)) return findRoundNode(record.iteration);
    const fresh = createRoundShell(record);
    if (list.children.length >= roundVisibleLimit) {
      const first = list.firstElementChild;
      if (first) list.removeChild(first);
    }
    list.appendChild(fresh);
    return fresh;
  }

  /** 加载更早轮次：在列表头部按时间顺序 prepend 尚未渲染的轮次。 */
  function prependMissingRoundNodes(list, records) {
    if (!list || !records || !records.length) return;
    const missing = [];
    for (let i = 0; i < records.length; i++) {
      if (!findRoundNode(records[i].iteration)) missing.push(records[i]);
    }
    for (let j = missing.length - 1; j >= 0; j--) {
      list.insertBefore(materializeRoundNode(missing[j]), list.firstElementChild);
    }
  }

  function materializeRoundNode(record) {
    const node = createRoundShell(record);
    if (!isRoundExpanded(record)) {
      const tools = ctx.getRoundTools(record);
      for (let i = 0; i < tools.length; i++) {
        const list = ensureLiveToolsList(node);
        if (list && !list.querySelector(`[data-tool-call-id="${tools[i].toolCallId}"]`)) {
          list.appendChild(makeRoundActionRow(tools[i]));
        }
      }
    }
    patchRoundShellSummary(node, record);
    return node;
  }

  function rebuildVisibleRoundList(list) {
    if (!list) return;
    list.innerHTML = '';
    const visible = getVisibleRoundRecords();
    for (let i = 0; i < visible.length; i++) {
      list.appendChild(materializeRoundNode(visible[i]));
    }
  }

  function rebuildRoundPillsInNode(roundNode, record) {
    const summary = roundNode.querySelector('.etl-round-summary');
    if (!summary) return;
    renderRoundPills(summary, ctx.getRoundTools(record), record);
  }

  function patchRoundReason(roundNode, record) {
    const detail = roundNode.querySelector('.etl-round-detail');
    if (!detail) return;
    syncRoundReasonBlock(detail, record);
  }

  function syncRoundReasonBlock(detail, record) {
    if (!detail) return;
    const text = ctx.deriveRoundReason(record);
    const labels = detail.querySelectorAll('.etl-round-section-label');
    let label = null;
    for (let i = 0; i < labels.length; i++) {
      if (labels[i].getAttribute('data-etl-section') === 'why' || labels[i].textContent === t('etl.why') || labels[i].textContent === '为什么这么做') {
        label = labels[i];
        break;
      }
    }
    const reason = label && label.nextElementSibling && label.nextElementSibling.classList.contains('etl-round-reason')
      ? label.nextElementSibling
      : null;
    if (!text) {
      if (reason) reason.parentNode.removeChild(reason);
      if (label) label.parentNode.removeChild(label);
      return;
    }
    let reasonEl = reason;
    if (!label) {
      label = document.createElement('div');
      label.className = 'etl-round-section-label';
      label.setAttribute('data-etl-section', 'why');
      label.textContent = t('etl.why');
      detail.appendChild(label);
    }
    if (!reasonEl) {
      reasonEl = document.createElement('div');
      reasonEl.className = 'etl-round-reason';
      if (label.nextSibling) detail.insertBefore(reasonEl, label.nextSibling);
      else detail.appendChild(reasonEl);
    }
    reasonEl.textContent = text;
  }

  function rebuildRoundDetailBody(detail, record) {
    const label = detail.querySelector('.etl-round-section-label');
    if (!label) return;
    label.textContent = record.isFinal ? t('etl.roundResult') : t('etl.what');
    while (label.nextSibling) detail.removeChild(label.nextSibling);
    const tools = ctx.getRoundTools(record);
    if (tools.length) {
      const actionList = document.createElement('ul');
      actionList.className = 'etl-round-actions';
      paintGroupedRoundActions(actionList, tools);
      detail.appendChild(actionList);
    } else if (record.isFinal) {
      const completion = document.createElement('div');
      completion.className = 'etl-round-complete';
      completion.textContent = ctx.roundCompletionText(record);
      detail.appendChild(completion);
    } else {
      const planning = document.createElement('div');
      planning.className = 'etl-round-reason';
      planning.textContent = t('etl.planNext');
      detail.appendChild(planning);
    }
    syncRoundReasonBlock(detail, record);
  }

  function appendRoundDetailElement(item, record) {
    if (!item || item.querySelector('.etl-round-detail')) return;
    const tools = ctx.getRoundTools(record);
    const detail = document.createElement('div');
    detail.className = 'etl-round-detail';

    const actionLabel = document.createElement('div');
    actionLabel.className = 'etl-round-section-label';
    actionLabel.textContent = record.isFinal ? t('etl.roundResult') : t('etl.what');
    detail.appendChild(actionLabel);

    if (tools.length) {
      const actionList = document.createElement('ul');
      actionList.className = 'etl-round-actions';
      paintGroupedRoundActions(actionList, tools);
      detail.appendChild(actionList);
    } else if (record.isFinal) {
      const completion = document.createElement('div');
      completion.className = 'etl-round-complete';
      completion.textContent = ctx.roundCompletionText(record);
      detail.appendChild(completion);
    } else {
      const planning = document.createElement('div');
      planning.className = 'etl-round-reason';
      planning.textContent = t('etl.planNext');
      detail.appendChild(planning);
    }

    syncRoundReasonBlock(detail, record);
    item.appendChild(detail);
  }

  function patchRoundToolRow(row, tool) {
    if (!row || !tool) return;
    const status = toolStatusClass(tool.status);
    row.className = `etl-round-action etl-round-tool status-${status}`;
    row.dataset.status = tool.status;
    if (typeof tool.callTs === 'number') row.dataset.callTs = String(tool.callTs);
    if (typeof tool.resultTs === 'number') row.dataset.resultTs = String(tool.resultTs);
    const icon = row.querySelector('.etl-round-action-icon');
    if (icon) icon.textContent = status === 'interrupted' ? '?' : status === 'failed' ? '×' : '✓';
    const dur = row.querySelector('.etl-round-action-dur');
    if (dur) dur.textContent = formatToolDuration(tool);
  }

  function tryPatchRoundToolRow(tool) {
    if (!tool || !tool.toolCallId) return false;
    const rows = [];
    if (ctx.roundTimelineEl) {
      const matches = ctx.roundTimelineEl.querySelectorAll(`[data-tool-call-id="${tool.toolCallId}"]`);
      Array.prototype.forEach.call(matches, (row) => { rows.push(row); });
    }
    if (!rows.length && tool && tool.toolCallId && ctx.roundTimelineEl) {
      const grouped = ctx.roundTimelineEl.querySelectorAll<HTMLElement>('[data-tool-ids]');
      for (let g = 0; g < grouped.length; g++) {
        const ids = (grouped[g].dataset.toolIds || '').split(',');
        if (ids.indexOf(tool.toolCallId) >= 0) rows.push(grouped[g]);
      }
    }
    if (!rows.length) return false;
    for (let i = 0; i < rows.length; i++) patchRoundToolRow(rows[i], tool);
    return true;
  }

  function attachLiveTimelineIfRunning() {
    if (!ctx.roundTimelineEl || !ctx.hostEl) return false;
    if (!ctx.selectedChapterIsLive()) return false;
    ctx.roundTimelineEl.classList.remove('hidden');
    const page = ctx.flowPageEl();
    if (page && ctx.roundTimelineEl.parentNode !== page) page.appendChild(ctx.roundTimelineEl);
    return true;
  }

  function renderFrozenSelectedFlow() {
    if (!ctx.roundTimelineEl) return;
    ctx.roundTimelineEl.classList.remove('hidden');
    const list = ctx.roundTimelineEl.querySelector<HTMLElement>('.etl-round-list');
    const empty = ctx.roundTimelineEl.querySelector<HTMLElement>('.etl-round-empty');
    const loadMore = ctx.roundTimelineEl.querySelector<HTMLElement>('#etl-round-load-more');
    if (loadMore) loadMore.classList.add('hidden');
    if (!list) return;
    list.innerHTML = '';
    const ch = ctx.getSelectedChapter();
    const rounds = (ch && ch.rounds) || [];
    if (empty) {
      empty.textContent = ch ? t('etl.emptyChapter') : t('etl.waiting');
      empty.classList.toggle('hidden', rounds.length > 0);
    }
    for (let r = 0; r < rounds.length; r++) {
      list.appendChild(ctx.makeFrozenRoundNode(rounds[r]));
    }
    ctx.updateFlowStepCount(rounds.length);
    if (ctx.taskOverviewEl && !(ch && ch.live)) {
      ctx.taskOverviewEl.classList.add('hidden');
    }
    if (ctx.currentStepEl && !(ch && ch.live && ch.status === 'running')) {
      ctx.currentStepEl.classList.add('hidden');
    }
  }

  function syncRoundTimeline(options) {
    options = options || {};
    if (!attachLiveTimelineIfRunning()) {
      return;
    }
    try {
      const elements = getRoundListContext();
      if (!elements || !elements.list) return;

      if (options.reset) {
        elements.list.innerHTML = '';
        cachedLoadMoreHidden = -1;
      }

      if (options.iteration != null) {
        const rec = ctx.roundRecordByIteration[String(options.iteration)];
        if (!rec || !isRoundInVisibleWindow(rec)) {
          const stale = findRoundNode(options.iteration);
          if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
          syncLoadMoreButton();
          return;
        }
        if (options.tool && options.mode === 'append') {
          const liveNode = findRoundNode(rec.iteration);
          if (liveNode) {
            appendLiveToolToRound(liveNode, options.tool);
            patchRoundShellSummary(liveNode, rec);
            return;
          }
        }
        if (options.insert) {
          const shell = pushRoundShellToList(elements.list, rec);
          if (shell && options.tool) appendLiveToolToRound(shell, options.tool);
          if (shell) patchRoundShellSummary(shell, rec);
          syncLoadMoreButton();
          return;
        }
        const existing = findRoundNode(rec.iteration);
        if (existing) {
          if (options.tool) appendLiveToolToRound(existing, options.tool);
          patchRoundShellSummary(existing, rec);
        }
        return;
      }

      if (options.loadMore) {
        cachedLoadMoreHidden = -1;
        syncLoadMoreButton(true);
        prependMissingRoundNodes(elements.list, getVisibleRoundRecords());
        refreshVisibleRoundPillSummaries();
        return;
      }

      syncLoadMoreButton(true);
      rebuildVisibleRoundList(elements.list);
      refreshVisibleRoundPillSummaries();
      ctx.updateFlowStepCount(ctx.roundRecords.length);
    } catch (e) {
      ctx.safeWarn('syncRoundTimeline', e);
    }
  }

  function renderRoundTimeline(reset) {
    if (attachLiveTimelineIfRunning()) {
      syncRoundTimeline({ reset: !!reset });
      return;
    }
    renderFrozenSelectedFlow();
  }

  function toggleRoundExpanded(iteration) {
    const key = String(iteration);
    const record = ctx.roundRecordByIteration[key];
    expandedRounds[key] = !isRoundExpanded(record);
    const node = findRoundNode(iteration);
    if (!node || !record) return;
    applyRoundExpandPresentation(node, record);
  }

  function handleRoundTimelineInteraction(event) {
    try {
      const target = event.target;
      if (!target || !target.closest) return;
      const loadMore = target.closest('#etl-round-load-more');
      if (loadMore) {
        if (event.type !== 'click') return;
        roundVisibleLimit += 8;
        cachedLoadMoreHidden = -1;
        syncRoundTimeline({ loadMore: true });
        return;
      }
      const action = target.closest('.etl-round-action[data-tool-call-id]');
      if (action && (event.type === 'click' || (!event.repeat && (event.key === 'Enter' || event.key === ' ')))) {
        ctx.jumpToChatTool(action.getAttribute('data-tool-call-id'));
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const row = target.closest('.etl-round-row');
      if (!row) return;
      const node = row.closest('.etl-round-node');
      if (!node || !node.dataset.iteration) return;
      if (node.dataset.frozen === '1') return;
      if (event.type === 'keydown') {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
      } else if (target.closest('.etl-round-toggle')) {
        event.preventDefault();
      }
      toggleRoundExpanded(node.dataset.iteration);
      event.stopPropagation();
    } catch (e) {
      ctx.safeWarn('roundTimelineClick', e);
    }
  }

  function unbindRoundTimelineEvents() {
    if (roundTimelineBoundEl) {
      if (roundTimelineClickHandler) {
        roundTimelineBoundEl.removeEventListener('click', roundTimelineClickHandler);
      }
      if (roundTimelineKeydownHandler) {
        roundTimelineBoundEl.removeEventListener('keydown', roundTimelineKeydownHandler);
      }
    }
    roundTimelineBoundEl = null;
    roundTimelineClickHandler = null;
    roundTimelineKeydownHandler = null;
    roundTimelineBound = false;
  }

  function bindRoundTimelineEvents() {
    if (!ctx.roundTimelineEl) return;
    if (roundTimelineBound && roundTimelineBoundEl === ctx.roundTimelineEl) return;
    unbindRoundTimelineEvents();
    roundTimelineClickHandler = handleRoundTimelineInteraction;
    roundTimelineKeydownHandler = handleRoundTimelineInteraction;
    ctx.roundTimelineEl.addEventListener('click', roundTimelineClickHandler);
    ctx.roundTimelineEl.addEventListener('keydown', roundTimelineKeydownHandler);
    roundTimelineBoundEl = ctx.roundTimelineEl;
    roundTimelineBound = true;
  }

  function resetRoundWindow() {
    expandedRounds = Object.create(null);
    roundVisibleLimit = 20;
    cachedLoadMoreHidden = -1;
  }
  return {
    bindRoundTimelineEvents, unbindRoundTimelineEvents, patchFooterToolCount, renderRoundTimeline,
    syncRoundTimeline, findRoundNode, tryPatchRoundToolRow, patchRoundShellSummary,
    resetRoundWindow,
  };
}
