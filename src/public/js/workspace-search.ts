import { current, button, el, showWorkspace, tr } from './review-ui.ts';
import type { WorkspaceTarget } from './workspace-types.ts';
import { action, mark } from './views/preview-controls.ts';
import { fileQuery } from './models/workspace-history.ts';

type Kind = 'all' | 'files' | 'commands' | 'sessions';
type Result = { label: string; detail: string; run: () => void; icon: 'file' | 'chat' | 'terminal' | 'go' };
let dismiss: (() => void) | undefined;

function chat() {
  const mobile = document.documentElement.dataset.shell === 'mobile';
  if (!['chat', 'work', 'workChat'].includes(document.body.dataset.page)) window.AppRouter?.navigate(mobile ? 'work' : 'chat');
}

export function openQuickSearch(start: Kind = 'all') {
  dismiss?.();
  window.ChatDropdown?.close?.();
  const panel = el('section', 'workspace-quick');
  const owner = current();
  const previous = document.activeElement as HTMLElement;
  const head = el('div', 'workspace-quick-head');
  const input = el('input');
  input.type = 'search';
  input.placeholder = tr('搜索文件、命令和会话', 'Search files, commands and sessions');
  input.ariaLabel = input.placeholder;
  input.autocomplete = 'off';
  head.append(input, action('close', tr('关闭搜索', 'Close search'), () => close()));
  const filters = el('div', 'workspace-quick-filters');
  const list = el('div', 'workspace-quick-results');
  list.id = 'workspace-quick-results';
  list.setAttribute('role', 'listbox');
  list.ariaLabel = input.placeholder;
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-autocomplete', 'list');
  let kind = start;
  let index = 0;
  let openFirst = false;
  let timer: ReturnType<typeof setTimeout>;
  let controller: AbortController;
  let rows: HTMLButtonElement[] = [];
  function close(restoreFocus = true) {
    clearTimeout(timer);
    controller?.abort();
    window.ChatSessionStore?.offChange?.(sessionChanged);
    document.removeEventListener('pointerdown', outside, true);
    panel.remove();
    dismiss = undefined;
    if (restoreFocus && previous?.isConnected) previous.focus({preventScroll:true});
  }
  function outside(event: PointerEvent) {
    if (!panel.contains(event.target as Node)) close();
  }
  function sessionChanged() { if (current() !== owner) close(); }
  function choose(item: Result) {
    if (current() !== owner) return close();
    // Leave focus to the destination, so Ctrl+F after Ctrl+P searches the file.
    close(false);
    chat();
    item.run();
  }
  function select(i: number) {
    rows[index]?.classList.remove('is-current');
    rows[index]?.setAttribute('aria-selected', 'false');
    index = rows.length ? (i + rows.length) % rows.length : 0;
    rows[index]?.classList.add('is-current');
    rows[index]?.setAttribute('aria-selected', 'true');
    rows[index]?.scrollIntoView({block:'nearest'});
    if (rows[index]) input.setAttribute('aria-activedescendant', rows[index].id);
    else input.removeAttribute('aria-activedescendant');
  }
  function draw(items: Result[], empty: string) {
    rows = items.map((item, i) => {
      const row = button('', () => choose(item));
      row.id = 'quick-result-' + i;
      row.tabIndex = -1;
      row.setAttribute('role', 'option');
      mark(row, item.icon, item.label);
      row.append(el('span', '', item.label), el('small', '', item.detail));
      return row;
    });
    list.replaceChildren(...(rows.length ? rows : [el('p','',empty)]));
    select(0);
  }
  function update() {
    clearTimeout(timer);
    controller?.abort();
    openFirst = false;
    const q = input.value.trim();
    input.placeholder = kind === 'files' ? tr('查找文件或输入 文件名:行号', 'Find file or filename:line')
      : kind === 'commands' ? tr('搜索命令', 'Search commands')
      : kind === 'sessions' ? tr('搜索会话', 'Search sessions') : input.ariaLabel;
    const matches = (label:string) => label.toLowerCase().includes(q.toLowerCase());
    const items: Result[] = [];
    const commands: [WorkspaceTarget, string, string][] = [
      ['execution', tr('执行与检查点', 'Activity and checkpoints'), 'execution'],
      ['review', tr('代码审查', 'Review changes'), 'git diff'],
      ['files', tr('项目文件', 'Project files'), 'files'],
      ['terminal', tr('终端', 'Terminal'), 'terminal'],
      ['preview', tr('应用预览', 'App preview'), 'preview'],
      ['context', tr('上下文与记忆', 'Context and memory'), 'context memory'],
      ['trees', tr('工作树', 'Worktrees'), 'worktree'],
      ['delivery', 'PR / CI', 'github'],
    ];
    const command = tr('命令', 'Command');
    if (kind === 'all' || kind === 'commands') {
      for (const [target, label, aliases] of commands) if (matches(label + ' ' + aliases)) {
        items.push({label, detail:command, icon:'go', run:() => void showWorkspace(target)});
      }
      if (kind === 'commands' || q) {
        for (const {value, description} of window.ChatCommands?.paletteCommands?.() || []) {
          if (!matches(value + ' ' + description)) continue;
          items.push({label:value, detail:description, icon:'terminal', run() {
            if (value.startsWith('~')) return window.ChatCommands.runLocal(value);
            const composer = document.querySelector<HTMLTextAreaElement>('#chat-input');
            if (!composer) return;
            if (document.querySelector('.workspace-dock.is-full:not([hidden])')) void showWorkspace('toggle');
            composer.value = value + ' ' + composer.value;
            composer.dispatchEvent(new Event('input', {bubbles:true}));
            composer.focus();
          }});
        }
      }
    }
    if (kind === 'all' || kind === 'sessions') {
      for (const session of window.ChatSessionStore?.getSessions?.() || []) {
        const label = session.title || session.id;
        if (items.length >= 40 || !matches(label)) continue;
        items.push({label, detail:tr('会话', 'Session'), icon:'chat', run:() => window.ChatPage?.openSession(session.id)});
      }
    }
    for (const filter of Array.from(filters.children)) filter.setAttribute('aria-pressed', String((filter as HTMLElement).dataset.kind === kind));
    const empty = tr('没有匹配结果', 'No matches');
    const searchFiles = kind === 'files' || (kind === 'all' && !!q);
    list.setAttribute('aria-busy', String(searchFiles));
    draw(items, searchFiles ? tr('正在查找…', 'Searching…') : empty);
    if (!searchFiles) return;
    controller = new AbortController();
    const { signal } = controller;
    timer = setTimeout(async () => {
      try {
        const {query,line} = fileQuery(q);
        const params = new URLSearchParams({sessionId:owner, q:query});
        const res = await fetch('/api/workspace/' + (q ? 'search' : 'browse') + '?' + params, {signal,cache:'no-store'});
        const data = await res.json();
        if (!res.ok) throw Error(data.error);
        if (signal.aborted || !panel.isConnected || owner !== current()) return;
        const files: Result[] = [];
        for (const entry of data.entries || []) {
          if (entry.isDirectory) continue;
          const label = (entry.relativePath || entry.name).replace(/\\/g,'/');
          files.push({label, detail:line ? ':'+line : tr('文件','File'), icon:'file', run:() => void showWorkspace('file',label,line)});
          if (files.length === 30) break;
        }
        // Existing rows retain their order while asynchronous search is in progress.
        const selected = index;
        draw([...items, ...files], empty);
        select(selected);
        if (openFirst && document.activeElement === input) rows[0]?.click();
      } catch (err) { if (!signal.aborted) draw(items,(err as Error).message); }
      finally { if (!signal.aborted) list.setAttribute('aria-busy', 'false'); }
    }, 140);
  }
  const labels = { all:tr('全部','All'), files:tr('文件','Files'), commands:tr('命令','Commands'), sessions:tr('会话','Sessions') };
  for (const key of Object.keys(labels) as Kind[]) {
    const tab = button(labels[key], () => { kind = key; update(); input.focus(); });
    tab.dataset.kind = key;
    filters.append(tab);
  }
  panel.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      select(index + (event.key === 'ArrowDown' ? 1 : -1));
    }
    if (rows.length && (event.key === 'PageDown' || event.key === 'PageUp')) {
      event.preventDefault();
      const page = Math.max(1, Math.floor(list.clientHeight / Math.max(1, rows[index].offsetHeight)) - 1);
      select(Math.min(rows.length - 1, Math.max(0, index + (event.key === 'PageDown' ? page : -page))));
    }
    if (event.key === 'Enter' && event.target === input) {
      event.preventDefault();
      if (rows.length) rows[index].click();
      else if (input.value.trim() && list.getAttribute('aria-busy') === 'true') openFirst = true;
    }
  };
  input.oninput = update;
  panel.append(head, filters, list);
  document.body.append(panel);
  window.ChatSessionStore?.onChange?.(sessionChanged);
  document.addEventListener('pointerdown', outside, true);
  dismiss = close;
  update();
  input.focus();
}

document.addEventListener('keydown', event => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || event.defaultPrevented) return;
  if ((event.target as Element)?.closest?.('.workspace-console, dialog, .modal-overlay') ||
      document.querySelector('dialog[open], .modal-overlay:not(.hidden):not([hidden])')) return;
  const key = event.key.toLowerCase();
  if (key !== 'k' && key !== 'p') return;
  if (key === 'k' && event.shiftKey) {
    const picker = document.querySelector<HTMLButtonElement>('.workspace-dock:not([hidden]) .workspace-tab-picker');
    if (!picker?.getClientRects().length || document.querySelector('.workspace-quick')) return;
    event.preventDefault();
    if (!event.repeat) picker.click();
    return;
  }
  event.preventDefault();
  openQuickSearch(key === 'k' ? 'all' : event.shiftKey ? 'commands' : 'files');
});
