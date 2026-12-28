import type { ActivityTool } from '../models/tool-activity.ts';
import type { Chapter } from '../models/chapter-directory.ts';
import { t } from '../i18n.ts';

interface ActivitySheetContext {
  readonly snapshotFilesEl: HTMLElement | null;
  readonly hostEl: HTMLElement | null;
  readonly summary: { setActiveList(kind: string): void } | null;
  readonly toolRecords: readonly ActivityTool[];
  readonly sealedChapters: readonly Chapter[];
  openSummaryDetail(target: string, value: unknown, list: string): Promise<void>;
  renderSnapshotFiles(): void;
  safeWarn(where: string, error: unknown): void;
}

export function createActivitySheet(ctx: ActivitySheetContext) {
  let dockSheetKind = '';

  let filesSheetBound = false;
  let filesSheetDocHandler = null;

  function setDockSheet(kind) {
    dockSheetKind = kind === 'files' || kind === 'tools' ? kind : '';
    if (ctx.snapshotFilesEl) {
      const open = !!dockSheetKind;
      ctx.snapshotFilesEl.classList.toggle('hidden', !open);
      ctx.snapshotFilesEl.classList.toggle('etl-files-sheet--open', open);
      if (open) ctx.snapshotFilesEl.setAttribute('data-dock-kind', dockSheetKind);
      else ctx.snapshotFilesEl.removeAttribute('data-dock-kind');
    }
    renderDockSheet();
    ctx.summary?.setActiveList(dockSheetKind);
  }

  function toggleDockSheet(kind) {
    if (document.querySelector('.chat-main > .workspace-switch')) {
      return ctx.openSummaryDetail('execution', undefined, kind);
    }
    setDockSheet(dockSheetKind === kind ? '' : kind);
  }

  function bindFilesSheetControls() {
    if (filesSheetBound) return;
    const closeBtn = ctx.hostEl && ctx.hostEl.querySelector('#etl-files-sheet-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        setDockSheet('');
      });
    }
    filesSheetDocHandler = function (evt) {
      try {
        if (!dockSheetKind) return;
        if (evt.type === 'keydown' && evt.key === 'Escape') {
          setDockSheet('');
          evt.stopPropagation();
          return;
        }
        if (evt.type !== 'click') return;
        const t = evt.target;
        if (!t || !t.closest) return;
        if (t.closest('#etl-snapshot-files')
          || t.closest('#etl-foot-files')
          || t.closest('#etl-foot-tool')) return;
        if (ctx.hostEl && ctx.hostEl.contains(t)) setDockSheet('');
      } catch (e) {
        ctx.safeWarn('filesSheetDoc', e);
      }
    };
    document.addEventListener('click', filesSheetDocHandler, true);
    document.addEventListener('keydown', filesSheetDocHandler, true);
    filesSheetBound = true;
  }

  function unbindFilesSheetControls() {
    if (filesSheetDocHandler) {
      document.removeEventListener('click', filesSheetDocHandler, true);
      document.removeEventListener('keydown', filesSheetDocHandler, true);
    }
    filesSheetDocHandler = null;
    filesSheetBound = false;
    dockSheetKind = '';
  }

  function collectSessionToolUsage() {
    const byName = Object.create(null);
    const order = [];
    const seenCall = Object.create(null);

    function add(name, callId) {
      const toolName = String(name || '').trim();
      if (!toolName) return;
      if (callId) {
        if (seenCall[callId]) return;
        seenCall[callId] = true;
      }
      if (!byName[toolName]) {
        byName[toolName] = { name: toolName, count: 0 };
        order.push(toolName);
      }
      byName[toolName].count += 1;
    }

    function addFromRounds(rounds) {
      if (!Array.isArray(rounds)) return;
      for (let i = 0; i < rounds.length; i++) {
        const tools = (rounds[i] && rounds[i].tools) || [];
        for (let t = 0; t < tools.length; t++) {
          const tool = tools[t];
          if (!tool) continue;
          add(tool.toolName, tool.toolCallId);
        }
      }
    }

    for (let c = 0; c < ctx.sealedChapters.length; c++) {
      addFromRounds(ctx.sealedChapters[c] && ctx.sealedChapters[c].rounds);
    }
    for (let j = 0; j < ctx.toolRecords.length; j++) {
      const rec = ctx.toolRecords[j];
      if (!rec) continue;
      add(rec.toolName, rec.toolCallId);
    }
    const out = [];
    for (let k = 0; k < order.length; k++) out.push(byName[order[k]]);
    return out;
  }

  function renderDockSheet() {
    if (dockSheetKind === 'tools') renderDockTools();
    else ctx.renderSnapshotFiles();
  }

  function buildDockToolItem(entry) {
    const li = document.createElement('li');
    li.className = 'etl-snapshot-file is-static';
    li.setAttribute('role', 'listitem');
    li.setAttribute('data-tool-name', entry.name);

    const badge = document.createElement('span');
    badge.className = 'etl-snapshot-file-badge etl-snapshot-file-badge--tool';
    badge.textContent = `×${entry.count}`;

    const nameEl = document.createElement('span');
    nameEl.className = 'etl-snapshot-file-name';
    nameEl.textContent = entry.name;
    nameEl.title = entry.name;

    li.appendChild(badge);
    li.appendChild(nameEl);
    return li;
  }

  function renderDockTools() {
    if (!ctx.snapshotFilesEl) return;
    try {
      const titleEl = ctx.snapshotFilesEl.querySelector('.etl-files-sheet-title');
      const countEl = ctx.snapshotFilesEl.querySelector('#etl-snapshot-files-count');
      const emptyEl = ctx.snapshotFilesEl.querySelector('.etl-snapshot-files-empty');
      const list = ctx.snapshotFilesEl.querySelector('#etl-snapshot-files-list');
      if (!list) return;
      const tools = collectSessionToolUsage().slice(0, 200);
      if (titleEl) titleEl.textContent = tools.length ? t('etl.sessionToolsCount', { n: tools.length }) : t('etl.sessionTools');
      if (countEl) countEl.textContent = tools.length ? t('etl.toolItems', { n: tools.length }) : t('etl.noTools');
      list.innerHTML = '';
      if (!tools.length) {
        if (emptyEl) {
          emptyEl.textContent = t('etl.noToolCalls');
          emptyEl.classList.remove('hidden');
        }
        list.classList.add('hidden');
        return;
      }
      if (emptyEl) emptyEl.classList.add('hidden');
      list.classList.remove('hidden');
      for (let i = 0; i < tools.length; i++) {
        list.appendChild(buildDockToolItem(tools[i]));
      }
    } catch (e) {
      ctx.safeWarn('renderDockTools', e);
    }
  }

  function activeSheet() { return dockSheetKind; }
  return {
    toggleDockSheet, bindFilesSheetControls, renderDockSheet, unbindFilesSheetControls,
    renderDockTools, setDockSheet, activeSheet,
  };
}
