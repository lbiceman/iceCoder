import { button, el, tr } from '../review-ui.ts';
import type { TabHost, WorkspaceTool } from '../workspace-types.ts';
import { action, mark } from './preview-controls.ts';

/** Keep labels short until another open file has the same name. */
export function fileTabLabel(file: string, paths: string[]) {
  const parts = file.split('/');
  for (let depth = 1; depth < parts.length; depth++) {
    const suffix = parts.slice(-depth).join('/');
    if (!paths.some(path => path !== file && (path === suffix || path.endsWith('/' + suffix)))) return suffix;
  }
  return file;
}

export function groupFor(tool: WorkspaceTool) {
  return tool === 'file' ? 'files' : tool;
}

interface TabItem {
  tool: WorkspaceTool;
  lastUsed: number;
  select: HTMLButtonElement;
  item: HTMLElement;
}

function addButton(tool: 'terminal' | 'preview', add: TabHost['newTab']) {
  return action('add', tool === 'terminal' ? tr('新建终端', 'New terminal') : tr('新建预览标签页', 'New preview tab'), () => add(tool));
}

/** Keep both actions available even when a single tab has no separate strip. */
export function singleTabActions(tool: 'terminal' | 'preview', host: TabHost) {
  const group = el('div','workspace-inline-tabs');
  const close = action('close', tool === 'terminal'
    ? tr('关闭标签页并结束终端', 'Close tab and end terminal')
    : tr('关闭标签页', 'Close tab'), host.close);
  group.append(addButton(tool,host.newTab), close);
  return group;
}

/** The horizontal strip is local to a tool. The switcher lists every live tab. */
export function createTabStrip<T extends TabItem>(
  tabs: T[], select: (tab: T) => void, close: (tab: T) => void,
  openFiles: () => void, add: (tool: 'terminal' | 'preview') => void,
) {
  const strip = el('div', 'workspace-strip');
  const list = el('div', 'preview-tabs');
  list.setAttribute('role', 'tablist');
  list.ariaLabel = tr('工作区标签页', 'Workspace tabs');
  const browse = action('files', tr('浏览项目文件', 'Browse project files'), openFiles);
  const terminal = addButton('terminal',add);
  const preview = addButton('preview',add);
  strip.append(browse, list, terminal, preview);
  const picker = action('tabs', tr('全部标签页', 'All tabs'), toggle);
  picker.classList.add('workspace-tab-picker');
  picker.setAttribute('aria-haspopup','dialog');
  picker.ariaExpanded = 'false';
  const menu = el('div', 'workspace-tab-menu');
  menu.setAttribute('role', 'dialog');
  menu.ariaLabel = picker.title;
  menu.hidden = true;
  const search = el('input');
  search.type = 'search';
  search.ariaLabel = search.placeholder = tr('查找已打开的标签页', 'Find an open tab');
  const rows = el('div', 'workspace-tab-results');
  menu.append(search, rows);
  let active: T;
  function showCurrent() {
    if (strip.hidden || !active || !list.clientWidth) return;
    const bounds = active.item.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (bounds.right > viewport.right) list.scrollLeft += bounds.right - viewport.right;
    else if (bounds.left < viewport.left) list.scrollLeft -= viewport.left - bounds.left;
  }
  function update(current: T = active) {
    if (!current) return;
    active = current;
    const group = groupFor(active.tool);
    for (const tab of tabs) tab.item.hidden = groupFor(tab.tool) !== group || tab.item.classList.contains('is-companion');
    strip.hidden = group === 'files' ? !tabs.some(t => t.tool === 'file')
      : tabs.filter(t => t.tool === active.tool).length === 1;
    browse.hidden = group !== 'files' || tabs.some(t => t.tool === 'files');
    terminal.hidden = group !== 'terminal';
    preview.hidden = group !== 'preview';
    showCurrent();
    if (!menu.hidden) render();
  }

  function render() {
    const query = search.value.trim().toLowerCase();
    const found = tabs.filter(tab => (tab.select.title + ' ' + tab.select.ariaLabel).toLowerCase().includes(query));
    const fragment = document.createDocumentFragment();
    for (const tab of found.sort((a,b) => b.lastUsed - a.lastUsed)) {
      const row = el('div','workspace-tab-choice');
      const name = tab.select.ariaLabel || tab.select.title;
      const go = button('', () => {
        dismiss();
        select(tab);
        if (document.activeElement === document.body) picker.focus();
      });
      mark(go, tab.tool === 'preview' ? 'browser' : tab.tool, name);
      go.title = tab.select.title;
      go.append(el('span', '', name));
      go.ariaCurrent = String(tab === active);
      const remove = action('close', tr('关闭标签页', 'Close tab') + ' ' + name, () => {
        close(tab);
        if (menu.isConnected && !menu.hidden) search.focus();
      });
      row.append(go,remove);
      fragment.append(row);
    }
    if (!found.length) fragment.append(el('p', '', tr('没有匹配的标签页', 'No matching tabs')));
    rows.replaceChildren(fragment);
  }
  function dismiss() {
    menu.hidden = true;
    picker.ariaExpanded = 'false';
    rows.replaceChildren();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside, true);
  }
  function outside(event: Event) {
    const node = event.target as Node;
    if (!menu.contains(node) && !picker.contains(node)) dismiss();
  }
  function toggle() {
    if (!menu.hidden) return dismiss();
    menu.hidden = false;
    picker.ariaExpanded = 'true';
    search.value = '';
    render();
    rows.scrollTop = 0;
    if (!matchMedia('(pointer: coarse)').matches) search.focus();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
  }
  search.oninput = render;
  menu.onkeydown = event => {
    if (event.isComposing) return;
    const entries = Array.from(rows.querySelectorAll<HTMLButtonElement>('.workspace-tab-choice > button:first-child'));
    const index = entries.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape') {
      dismiss();
      picker.focus();
    } else if (event.key === 'Enter' && event.target === search) entries[0]?.click();
    else if (event.key === 'ArrowDown') (entries[index+1] || search).focus();
    else if (event.key === 'ArrowUp') (index < 0 ? entries.at(-1) : entries[index-1] || search)?.focus();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  list.addEventListener('wheel', event => {
    if (event.ctrlKey || event.deltaX || list.scrollWidth <= list.clientWidth) return;
    list.scrollLeft += event.deltaY;
    event.preventDefault();
  }, { passive: false });
  const observer = new ResizeObserver(showCurrent);
  observer.observe(list);
  return { strip, list, picker, menu, update, dismiss, dispose() { dismiss(); observer.disconnect(); } };
}
