import { current, el, tr } from './review-ui.ts';
import { keys } from './models/shortcut-keys.ts';
import { action, mark } from './views/preview-controls.ts';
import { createTabStrip, fileTabLabel, groupFor } from './views/workspace-tabs.ts';
import { createWorkspaceSwitch } from './views/workspace-switch.ts';
import { previewAddress, previewLabel, workspaceAddress } from './models/preview-url.ts';
import { installPreviewLayout } from './preview-layout.ts';
import { mountPreview } from './app-preview.ts';
import { mountExecution } from './workspace-execution.ts';
import { openQuickSearch } from './workspace-search.ts';
import { rememberDock, restorableAddress, takeDock, type SavedTab } from './models/workspace-history.ts';
import type { TabHost, TabView, WorkspaceTarget, WorkspaceTool } from './workspace-types.ts';

interface Tab {
  tool: WorkspaceTool;
  lastUsed: number;
  pendingLocation?: { line:number; column?:number };
  pendingTarget?: WorkspaceTarget;
  file?: string;
  item: HTMLElement;
  select: HTMLButtonElement;
  host: TabHost;
  view?: TabView;
  stale?: boolean;
  lazy?: SavedTab;
  parked?: SavedTab['position'];
}

let live: ReturnType<typeof createDock>;
let sequence = 0;
let watching = false;
function scope() {
  const id = current();
  return JSON.stringify([id, window.ChatSessionStore?.getSessionWorkspace?.(id) || '']);
}

function onSession() {
  if (live?.key === scope()) return live.updatePhase();
  live?.saveAndDispose();
  const state = takeDock(scope());
  if (state) {
    live = createDock();
    live.restore(state);
  }
}

export function openWorkspace(target: WorkspaceTarget, value?: string, line?: number) {
  if (!watching && window.ChatSessionStore?.onChange) {
    window.ChatSessionStore.onChange(onSession);
    watching = true;
  }
  onSession();
  live ??= createDock();
  live.open(target, value, line);
}

export function hideWorkspace() {
  live?.hide();
}

function createDock() {
  const key = scope();
  const session = current();
  const tabs: Tab[] = [];
  const jumps: {from:Tab; line:number; column?:number; to:string}[] = [];
  let active: Tab;
  let previousFocus: HTMLElement | null = null;
  let terminalCount = 0;
  let previewCount = 0;
  let lastUsed = 0;
  const panel = el('aside', 'app-preview workspace-dock');
  panel.hidden = true;
  panel.id = 'workspace-dock';
  panel.ariaLabel = tr('右侧工作区', 'Side workspace');
  const layout = installPreviewLayout(panel, updateSplit);
  const tools = el('div', 'workspace-tools');
  const strip = createTabStrip(tabs, tab => activate(tab), close, () => open('files'), tool => createTab(tool,tool));
  const pages = el('div', 'preview-pages');
  let wide = false;
  // Update on the same turn as maximize/Escape, before any subsequent file click.
  function updateSplit(width: number) {
    if (panel.hidden) return;
    const next = width >= 760;
    if (next === wide) return;
    wide = next;
    syncExplorer();
  }
  const splitObserver = new ResizeObserver(([entry]) => updateSplit(entry.contentRect.width));
  splitObserver.observe(panel);
  const labels = {
    execution: tr('执行', 'Activity'),
    context: tr('上下文与记忆', 'Context & memory'),
    review: tr('审查', 'Review'), files: tr('文件', 'Files'), terminal: tr('终端', 'Terminal'),
    preview: tr('预览', 'Preview'), file: tr('文件', 'File'),
  };
  const nav = el('nav','workspace-nav');
  nav.ariaLabel = panel.ariaLabel;
  const buttons = new Map<string,HTMLButtonElement>();
  for (const tool of ['execution', 'review', 'files', 'terminal', 'preview'] as const) {
    const btn = action(tool === 'preview' ? 'browser' : tool, labels[tool], () => {
      // Return to the document being read. A second click opens the explorer.
      const last = tool === 'files' && active && groupFor(active.tool) !== tool
        ? recent('files',true) : undefined;
      if (last?.tool === 'file') activate(last, 'file');
      else open(tool);
    });
    btn.className = 'workspace-tool';
    btn.dataset.tool = tool;
    if (tool === 'terminal' && document.documentElement.dataset.shell !== 'mobile') {
      btn.title = labels.terminal + ' · ' + keys.terminal;
      btn.setAttribute('aria-keyshortcuts', 'Control+`');
    }
    btn.append(el('span','',labels[tool]));
    buttons.set(tool, btn);
    nav.append(btn);
  }
  const { group: switches, detail: collapse } = createWorkspaceSwitch('detail', hide);
  tools.append(nav);
  if (!document.querySelector('.caption-search')) {
    tools.append(action('search', tr('搜索文件、命令和会话', 'Search files, commands and sessions') + ' · ' + keys.search, () => openQuickSearch()));
  }
  tools.append(strip.picker, layout.expand, switches);
  panel.append(tools, strip.menu, strip.strip, pages);
  document.body.append(panel);
  // Refresh mounted readers only. The preview and terminal own live user state.
  function invalidateViews(except?: Tab) {
    for (const tab of tabs) {
      if (tab === except || !tab.view?.refresh) continue;
      tab.stale = true;
      if (tab.host.page.hidden || panel.hidden) continue;
      if (tab.tool === 'review' && tab.host.page.querySelector('input:focus, textarea:focus, select:focus')) continue;
      refreshIfStale(tab);
    }
  }
  function refreshIfStale(tab: Tab) {
    if (!tab.stale) return;
    tab.stale = false;
    tab.view?.refresh?.();
  }
  function updatePhase() {
    const previous = panel.dataset.phase;
    panel.dataset.phase = window.ChatSessionStore?.getRunPhase?.(session) || '';
    const phase = panel.dataset.phase;
    if (previous !== phase && (previous === 'running' || phase === 'done' || phase === 'error')) invalidateViews();
    const status = { running: tr('执行中', 'Running'), done: tr('已完成', 'Done'), error: tr('执行失败', 'Failed') }[panel.dataset.phase];
    tools.querySelector<HTMLButtonElement>('[data-tool=execution]').title = status || labels.execution;
  }
  updatePhase();

  function park() {
    if (panel.hidden) return;
    for (const tab of tabs) {
      if (!tab.host.page.hidden && tab.view) tab.parked = tab.view.position?.();
    }
    active?.view?.deactivate?.();
  }
  function hide() {
    if (panel.hidden) return;
    strip.dismiss();
    park();
    layout.hide();
    const returnTo = previousFocus?.getClientRects().length ? previousFocus : document.querySelector<HTMLElement>('#chat-input');
    returnTo?.focus({ preventScroll: true });
  }
  function recent(tool?: WorkspaceTool, includeDocuments = false) {
    let latest: Tab | undefined;
    for (const tab of tabs) {
      if (tool && (includeDocuments ? groupFor(tab.tool) : tab.tool) !== tool) continue;
      if (!latest || tab.lastUsed > latest.lastUsed) latest = tab;
    }
    return latest;
  }
  function nameFiles() {
    const paths = tabs.flatMap(tab => tab.file ? [tab.file] : []);
    for (const tab of tabs) if (tab.file) tab.host.label(fileTabLabel(tab.file, paths), tab.file);
  }
  // Reuse the session's explorer in wide views, including its query, directory
  // and scroll offset. Do not move mounted terminals or preview frames.
  function syncExplorer() {
    if (!active) return;
    const split = wide && active.tool === 'file' && !panel.hidden;
    let files = recent('files');
    if (split && !files) {
      const directory = active.file.split('/').slice(0,-1).join('/');
      createTab('files', 'files', undefined, undefined, undefined, {tool:'files',position:{directory}});
      files = recent('files');
    }
    pages.classList.toggle('with-explorer',split);
    if (files) {
      if (!split && !files.host.page.hidden && files.host.page.classList.contains('workspace-explorer')) {
        files.parked = files.view?.position?.();
      }
      files.host.page.hidden = active !== files && !split;
      files.host.page.classList.toggle('workspace-explorer',split);
      files.item.classList.toggle('is-companion',split);
      if (split && files.lazy) {
        const saved = files.lazy;
        files.lazy = undefined;
        void mount(files, undefined, saved);
      }
      if (split) refreshIfStale(files);
      if (active.file) files.view?.highlightFile?.(active.file);
    }
    strip.update(active);
  }
  function activate(tab: Tab, target?: WorkspaceTarget, line?: number, column?: number) {
    if (tab.tool === 'files' && active?.tool === 'file' && tab.host.page.classList.contains('workspace-explorer') && !panel.hidden) {
      tab.view?.activate?.('files');
      return;
    }
    if (active !== tab) park();
    active = tab;
    tab.lastUsed = ++lastUsed;
    if (target && !(target === 'review' && tab.pendingTarget)) tab.pendingTarget = target;
    if (line) tab.pendingLocation = {line,column};
    for (const item of tabs) {
      const selected = item === tab;
      item.select.tabIndex = selected ? 0 : -1;
      item.select.setAttribute('aria-selected', String(selected));
      item.host.page.hidden = !selected;
    }
    panel.dataset.active = tab.tool;
    for (const [name,btn] of buttons) btn.ariaPressed = String(name === groupFor(tab.tool));
    syncExplorer();
    if (tab.lazy && !panel.hidden) {
      const saved = tab.lazy;
      tab.lazy = undefined;
      void mount(tab, saved.address && previewAddress(saved.address), saved);
    } else if (tab.view && !panel.hidden) present(tab);
  }
  function present(tab: Tab) {
    refreshIfStale(tab);
    tab.view?.activate?.(tab.pendingTarget);
    if (tab.pendingLocation) tab.view?.goToLine?.(tab.pendingLocation.line, tab.pendingLocation.column);
    tab.pendingLocation = undefined;
    tab.pendingTarget = undefined;
  }
  function returnToSource() {
    const previous = jumps.at(-1);
    if (!previous || active?.file !== previous.to) return false;
    jumps.pop();
    activate(previous.from, 'file', previous.line, previous.column);
    return true;
  }
  function close(tab: Tab) {
    const index = tabs.indexOf(tab);
    if (index < 0) return;
    tabs.splice(index, 1);
    for (let i=jumps.length-1; i>=0; i--) {
      if (jumps[i].from === tab || jumps[i].to === tab.file) jumps.splice(i,1);
    }
    tab.view?.dispose?.();
    tab.item.remove();
    tab.host.page.remove();
    if (!tabs.length) {
      hide();
      return dispose();
    }
    if (tab.file) nameFiles();
    if (active === tab) {
      const next = (tab.tool === 'terminal' || tab.tool === 'preview' ? recent(tab.tool) : undefined) || recent();
      active = undefined;
      activate(next);
      if (document.activeElement === document.body) {
        (strip.strip.hidden ? buttons.get(groupFor(next.tool)) : next.select)?.focus({ preventScroll:true });
      }
    } else {
      if (tab.tool === 'files') pages.classList.remove('with-explorer');
      strip.update();
      active?.view?.syncBackButton?.();
    }
  }

  async function mount(tab: Tab, url?: URL, saved?: SavedTab) {
    const { host, tool } = tab;
    try {
      if (tool === 'execution') tab.view = mountExecution(host);
      else if (tool === 'preview') tab.view = mountPreview(host, url);
      else if (tool === 'context') {
        const { mountContext } = await import('./workspace-context.ts');
        if (host.isOpen()) tab.view = mountContext(host);
      } else if (tool === 'review') {
        const { mountReview } = await import('./review-panel.ts');
        if (host.isOpen()) tab.view = mountReview(host);
      } else if (tool === 'terminal') {
        const { mountTerminal } = await import('./workspace-terminal.ts');
        if (host.isOpen()) tab.view = mountTerminal(host);
      } else if (tool === 'file') {
        const mountFile = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(tab.file)
          ? (await import('./workspace-image.ts')).mountImage
          : (await import('./workspace-source.ts')).mountText;
        if (host.isOpen()) tab.view = mountFile(host, tab.file);
      } else {
        const { mountFiles } = await import('./workspace-files.ts');
        if (host.isOpen()) tab.view = mountFiles(host);
      }
      if (host.isOpen() && saved?.position) tab.view?.restore?.(saved.position);
      if (host.isOpen() && tool === 'files' && active?.file) tab.view?.highlightFile?.(active.file);
      if (host.isOpen() && active === tab && !panel.hidden) present(tab);
    } catch (error) {
      if (host.isOpen()) host.page.replaceChildren(el('p', 'preview-error', (error as Error).message));
    }
  }

  function createTab(tool: WorkspaceTool, target: WorkspaceTarget, file?: string, url?: URL, location?: Tab['pendingLocation'], saved?: SavedTab) {
    const id = 'work-tab-' + ++sequence;
    const item = el('div', 'preview-tab');
    const select = el('button', 'preview-select');
    const name = el('span');
    const page = el('div', 'workspace-page');
    select.id = id;
    select.setAttribute('role', 'tab');
    select.tabIndex = -1;
    select.ariaSelected = 'false';
    select.setAttribute('aria-controls', id + '-page');
    page.id = id + '-page';
    page.setAttribute('role', 'tabpanel');
    page.setAttribute('aria-labelledby', id);
    const remove = action('close', tr('关闭标签页', 'Close tab'), () => close(tab));
    const host: TabHost = {
      page, session,
      filesChanged: () => invalidateViews(tab),
      label(text, title = text) {
        name.textContent = text;
        select.title = title;
        select.ariaLabel = text;
        remove.ariaLabel = tr('关闭标签页', 'Close tab') + ' ' + text;
        if (item.isConnected && tool === 'preview') strip.update();
      },
      openFile(path, line, column) {
        if (tab.tool === 'file' && line) {
          const from = tab.view?.position?.();
          if (from?.line) jumps.push({from:tab,line:from.line,column:from.column,to:path.replace(/\\/g,'/').replace(/^\.\//,'')});
          if (jumps.length > 64) jumps.shift();
        }
        open('file', path, line, column);
      },
      canReturn: () => jumps.at(-1)?.to === file,
      returnToSource,
      openPreview: url => open('preview', url.href),
      newTab: tool => createTab(tool, tool),
      isOpen: () => page.isConnected && key === scope(),
      close: () => close(tab),
      toChat: () => { if (panel.classList.contains('is-full')) hide(); },
    };
    const tab: Tab = { tool, file, item, select, host, lastUsed: saved?.lastUsed ?? 0 };
    lastUsed = Math.max(lastUsed,tab.lastUsed);
    mark(select, tool === 'preview' ? 'browser' : tool, labels[tool]);
    select.append(name);
    if (tool === 'terminal') host.label(labels.terminal + ' ' + ++terminalCount);
    else if (tool === 'preview') {
      previewCount++;
      host.label(previewCount === 1 ? labels.preview : labels.preview + ' ' + previewCount);
    }
    else if (tool === 'files') host.label(tr('项目文件','Project files'));
    else host.label(file?.split('/').pop() || labels[tool], file);
    select.onclick = () => activate(tab);
    select.onauxclick = event => { if (event.button === 1) close(tab); };
    select.onkeydown = event => {
      const visible = tabs.filter(t => !t.item.hidden);
      const index = visible.indexOf(tab);
      if (event.key === 'Delete') return close(tab);
      const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: visible.length - 1 }[event.key];
      if (next == null) return;
      event.preventDefault();
      activate(visible[(next + visible.length) % visible.length]);
      active.select.focus();
    };
    item.append(select, remove);
    strip.list.append(item);
    pages.append(page);
    tabs.push(tab);
    if (saved) {
      tab.lazy = saved;
      tab.pendingTarget = saved.position?.section;
      if (saved.address) host.label(previewLabel(new URL(saved.address)), saved.address);
      return;
    }
    if (file) nameFiles();
    activate(tab, target, location?.line, location?.column);
    void mount(tab, url);
  }

  function open(target: WorkspaceTarget, value?: string, line?: number, column?: number) {
    if (target === 'toggle' && !panel.hidden) return hide();
    if (target === 'file') {
      if (!value) return;
      value = value.replace(/\\/g, '/').replace(/^\.\//, '');
    }
    if (!panel.contains(document.activeElement)) previousFocus = document.activeElement as HTMLElement;
    layout.show();
    if (target === 'toggle' && previousFocus?.matches('.workspace-expand')) collapse.focus({ preventScroll: true });
    if (target === 'toggle' && active) return activate(active);
    const tool = target === 'toggle' ? 'execution' : target === 'git' || target === 'trees' ||
      target === 'delivery' || target === 'history' || target === 'branches' ? 'review' : target;
    const url = tool === 'preview' && value ? workspaceAddress(value) : undefined;
    if (tool === 'preview' && url) {
      const match = tabs.find(t => (t.view?.url || t.lazy?.address) === url.href);
      if (match) return activate(match);
      if (active?.tool === 'preview' && !active.view?.url && active.view?.navigate) return active.view.navigate(url);
    }
    if (!url) {
      const match = tool === 'file' ? tabs.find(t => t.file === value) : recent(tool);
      if (match) {
        // Explicit navigation (e.g. from a diff) may follow a change outside a chat turn.
        if (tool === 'file' && match.view) match.stale = true;
        return activate(match, target, line, column);
      }
    }
    createTab(tool, target, tool === 'file' ? value : undefined, url, line ? {line,column} : undefined);
  }

  panel.onkeydown = event => {
    if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey &&
      event.key === 'ArrowLeft' && active?.tool === 'file' && returnToSource()) {
      event.preventDefault();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      if (active.view?.find && !(event.target as Element).closest('.workspace-explorer')) {
        event.preventDefault();
        active.view.find();
        return;
      }
      const input = (event.target as Element).closest('.workspace-page')?.querySelector<HTMLInputElement>('.workspace-search:enabled')
        || active.host.page.querySelector<HTMLInputElement>('.workspace-search:enabled');
      if (input) {
        event.preventDefault();
        input.focus();
        input.select();
      }
      return;
    }
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
    if ((event.target as Element).closest('.workspace-console, select')) return;
    event.stopPropagation();
    if (layout.restoreSplit()) return;
    hide();
  };
  function saveAndDispose() {
    const saved: SavedTab[] = [];
    let selected = 0;
    let latest = -1;
    for (const tab of tabs) {
      if (tab.tool === 'terminal') continue;
      // Never replay web requests or retain private links on a session switch.
      if (tab.tool === 'preview' && tab.view?.url && !restorableAddress(tab.view.url)) continue;
      if (tab.lastUsed > latest) {
        latest = tab.lastUsed;
        selected = saved.length;
      }
      const position = !tab.host.page.hidden && !panel.hidden ? tab.view?.position?.() : tab.parked || tab.view?.position?.();
      saved.push(tab.lazy || { tool: tab.tool, file: tab.file, position, lastUsed:tab.lastUsed,
        address: tab.tool === 'preview' ? restorableAddress(tab.view?.url) : undefined });
    }
    rememberDock(key, !panel.hidden, saved, selected);
    dispose();
  }
  function restore(state: ReturnType<typeof takeDock>) {
    for (const saved of state.tabs) createTab(saved.tool, saved.tool, saved.file, undefined, undefined, saved);
    nameFiles();
    if (state.visible) layout.show();
    activate(tabs[state.selected]);
  }
  window.addEventListener('pagehide', dispose);
  function dispose() {
    window.removeEventListener('pagehide', dispose);
    for (const tab of tabs) tab.view?.dispose?.();
    strip.dispose();
    splitObserver.disconnect();
    layout.dispose();
    panel.remove();
    live = undefined;
  }
  return { key, open, hide, restore, saveAndDispose, updatePhase };
}
