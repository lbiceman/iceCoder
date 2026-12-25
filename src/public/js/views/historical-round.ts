import { t } from '../i18n.ts';

interface HistoricalTool {
  toolName?: string;
  toolCallId?: string;
  intent?: string;
  target?: string;
  detail?: string;
  preview?: string;
  status?: string;
  durationMs?: number;
}

interface HistoricalRound {
  iteration: number;
  status?: string;
  isFinal?: boolean;
  title?: string;
  startTs?: number;
  durationMs?: number;
  tools?: HistoricalTool[];
}

interface RoundViewOptions {
  makeRoundToggle: (open: boolean) => HTMLElement;
  roundStatusLabel: (status: string) => string;
  formatChapterDuration: (ms?: number) => string;
  toolStatusClass: (status: string) => string;
  shortPath: (raw: string) => string;
}

export function createHistoricalRoundView({
  makeRoundToggle, roundStatusLabel, formatChapterDuration, toolStatusClass, shortPath,
}: RoundViewOptions) {
  function formatClockStamp(ts?: number) {
    if (typeof ts !== 'number' || !isFinite(ts) || ts <= 0) return '';
    const d = new Date(ts);
    const pad2 = (n: number) => String(n).padStart(2, '0');
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function toolPreviewLine(tool?: HistoricalTool) {
    if (!tool) return '';
    const name = tool.toolName || '';
    const preview = tool.preview || tool.target || tool.detail || '';
    if (name && preview) return `${name} · ${preview}`;
    return preview || name;
  }

  function makeFrozenRoundNode(round: HistoricalRound) {
    const item = document.createElement('li');
    const status = round.status || 'done';
    item.className = 'etl-round-node etl-round-card status-' + status
      + (round.isFinal ? ' is-final' : '');
    item.dataset.iteration = String(round.iteration);
    item.dataset.frozen = '1';
    const row = document.createElement('div');
    row.className = 'etl-round-row';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.setAttribute('aria-expanded', 'false');
    const marker = document.createElement('span');
    marker.className = 'etl-round-marker';
    marker.textContent = String(round.iteration);
    const summary = document.createElement('div');
    summary.className = 'etl-round-summary';
    const head = document.createElement('div');
    head.className = 'etl-round-head';
    const title = document.createElement('span');
    title.className = 'etl-round-title';
    title.textContent = round.title || t('etl.roundTitle', { n: round.iteration });
    const time = document.createElement('span');
    time.className = 'etl-round-duration';
    const stamp = formatClockStamp(round.startTs);
    time.textContent = stamp || formatChapterDuration(round.durationMs);
    const toggle = makeRoundToggle(false);
    const badge = document.createElement('span');
    badge.className = `etl-round-badge status-${status}`;
    badge.textContent = roundStatusLabel(status);
    head.appendChild(title);
    head.appendChild(time);
    head.appendChild(badge);
    head.appendChild(toggle);
    summary.appendChild(head);
    const meta = document.createElement('div');
    meta.className = 'etl-round-meta';
    const desc = toolPreviewLine(round.tools && round.tools[0]);
    if (desc) {
      const descEl = document.createElement('div');
      descEl.className = 'etl-round-desc';
      descEl.textContent = desc;
      meta.appendChild(descEl);
    }
    summary.appendChild(meta);
    row.appendChild(marker);
    row.appendChild(summary);
    item.appendChild(row);
    const detail = document.createElement('div');
    detail.className = 'etl-round-detail';
    item.appendChild(detail);
    function toggleDetails(evt: Event) {
      evt.preventDefault();
      evt.stopPropagation();
      const open = !item.classList.contains('is-expanded');
      if (open && !detail.hasChildNodes()) renderDetails(detail, round);
      item.classList.toggle('is-expanded', open);
      row.setAttribute('aria-expanded', String(open));
      toggle.textContent = open ? '▴' : '▾';
    }
    row.addEventListener('click', toggleDetails);
    row.addEventListener('keydown', evt => {
      if (!evt.repeat && (evt.key === 'Enter' || evt.key === ' ')) toggleDetails(evt);
    });
    return item;
  }

  function renderDetails(detail: HTMLElement, round: HistoricalRound) {
    const actions = document.createElement('ol');
    actions.className = 'etl-round-actions';
    const tools = round.tools || [];
    const groups = new Map<string, { tool: HistoricalTool; count: number }>();
    for (const tool of tools) {
      // Do not hide an earlier failure behind a successful retry.
      const key = JSON.stringify([tool.toolName, tool.intent, tool.preview || tool.target, tool.status]);
      groups.set(key, { tool, count: (groups.get(key)?.count ?? 0) + 1 });
    }
    for (const { tool, count } of groups.values()) {
      const row = makeFrozenToolRow(tool);
      const name = row.querySelector('.etl-round-action-name');
      if (name && count > 1) name.textContent += ' ×' + count;
      actions.appendChild(row);
    }
    if (!tools.length && round.isFinal) {
      const complete = document.createElement('div');
      complete.className = 'etl-round-complete';
      complete.textContent = t('etl.goalMet');
      detail.appendChild(complete);
    }
    detail.appendChild(actions);
  }

  function makeFrozenToolRow(tool: HistoricalTool) {
    const status = toolStatusClass(tool.status || '');
    const row = document.createElement('li');
    row.className = `etl-round-action etl-round-tool status-${status}`;
    if (tool.toolCallId) {
      row.dataset.toolCallId = tool.toolCallId;
      row.setAttribute('title', t('etl.jump'));
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
    }
    const icon = document.createElement('span');
    icon.className = 'etl-round-action-icon';
    icon.textContent = status === 'interrupted' ? '?' : status === 'failed' ? '×' : status === 'warn' ? '!' : status === 'done' ? '✓' : '…';
    const body = document.createElement('div');
    body.className = 'etl-round-action-body';
    const name = document.createElement('div');
    name.className = 'etl-round-action-name';
    name.textContent = tool.intent || tool.toolName || t('etl.tool');
    body.appendChild(name);
    const previewText = tool.preview ? shortPath(tool.preview) : '';
    if (previewText && name.textContent.indexOf(previewText) < 0) {
      const path = document.createElement('div');
      path.className = 'etl-round-action-target';
      path.textContent = tool.preview || '';
      body.appendChild(path);
    }
    const dur = document.createElement('span');
    dur.className = 'etl-round-action-dur';
    dur.textContent = formatChapterDuration(tool.durationMs);
    row.appendChild(icon);
    row.appendChild(body);
    row.appendChild(dur);
    return row;
  }

  return makeFrozenRoundNode;
}
