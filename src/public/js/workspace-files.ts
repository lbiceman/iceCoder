import { button, el, tr } from './review-ui.ts';
import type { TabHost, TabView } from './workspace-types.ts';
import { action, mark } from './views/preview-controls.ts';
import { fileQuery } from './models/workspace-history.ts';

interface Entry { name: string; path: string; relativePath?: string; isDirectory: boolean }
const normalize = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '');
const relative = (path: string, root: string) => normalize(path).slice(normalize(root).length).replace(/^\/+/, '');

export function mountFiles(host: TabHost): TabView {
  const filter = el('input', 'workspace-search');
  filter.type = 'search';
  filter.placeholder = tr('查找文件或输入 文件名:行号', 'Find file or filename:line');
  filter.ariaLabel = filter.placeholder;
  const head = el('div', 'workspace-bar');
  const path = el('nav', 'workspace-path workspace-breadcrumbs');
  path.ariaLabel = tr('项目路径','Project path');
  const list = el('div', 'workspace-file-list');
  const status = el('div', 'workspace-status');
  status.setAttribute('role', 'status');
  let directory = '';
  let timer: ReturnType<typeof setTimeout>;
  let controller: AbortController;
  let openFirst = false;
  let scrollTop = 0;
  let currentFile = '';
  let inSearch = false;
  const offsets = new Map<string,number>();
  const parent = () => directory.split('/').slice(0, -1).join('/');
  const up = action('back',tr('上一级', 'Parent folder'), () => browse(filter.value ? directory : parent()));
  head.append(up, path, action('reload', tr('刷新文件', 'Refresh files'), refresh));
  host.page.append(head, filter, list, status);

  function browse(next: string) {
    if (!filter.value) offsets.set(directory,list.scrollTop);
    scrollTop = offsets.get(next) || 0;
    directory = next;
    openFirst = false;
    filter.value = '';
    if (list.contains(document.activeElement) && !window.matchMedia('(pointer: coarse)').matches) filter.focus();
    list.replaceChildren();
    refresh();
  }
  function showPath(searching: boolean) {
    inSearch = searching;
    up.hidden = !directory && !searching;
    if (searching) {
      path.textContent = tr('搜索结果','Search results');
      return;
    }
    const parts = directory.split('/').filter(Boolean);
    path.replaceChildren();
    [tr('项目文件','Project files'), ...parts].forEach((name,index) => {
      if (index) path.append(el('span','','/'));
      if (index === parts.length) {
        const leaf = el('strong','',name);
        leaf.title = directory || name;
        path.append(leaf);
      } else {
        const crumb = button(name, () => browse(parts.slice(0,index).join('/')));
        crumb.title = parts.slice(0,index).join('/') || name;
        path.append(crumb);
      }
    });
    path.scrollLeft = path.scrollWidth;
  }
  function highlightFile(file: string) {
    if (file === currentFile) return;
    currentFile = file;
    for (const row of list.querySelectorAll('button')) row.ariaCurrent = String(row.title === file);
  }
  async function refresh() {
    clearTimeout(timer);
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const {query,line} = fileQuery(filter.value);
    const params = new URLSearchParams({ sessionId: host.session });
    params.set(query ? 'q' : 'dir', query || directory);
    showPath(!!query);
    status.textContent = tr('正在读取…', 'Loading…');
    try {
      const response = await fetch('/api/workspace/' + (query ? 'search' : 'browse') + '?' + params, {signal, cache:'no-store'});
      const data = await response.json();
      if (signal.aborted) return;
      if (!response.ok) throw Error(data.error);
      const rows = document.createDocumentFragment();
      for (const item of data.entries as Entry[]) {
        const file = item.relativePath || relative(item.path, data.workspaceRoot);
        const row = button('', () => item.isDirectory ? browse(file) : host.openFile(file,line), 'workspace-file');
        mark(row, item.isDirectory ? 'files' : 'file', file);
        row.ariaCurrent = String(currentFile === file);
        if (item.isDirectory) row.dataset.folder = 'true';
        row.append(el('span', '', item.name || file.split('/').pop()));
        if (query && file.includes('/')) row.append(el('small','workspace-parent',file.slice(0,file.lastIndexOf('/'))));
        if (item.isDirectory) row.append(el('small', '', '›'));
        else if (line) row.append(el('small', '', ':'+line));
        rows.append(row);
      }
      list.replaceChildren(rows);
      if (list.clientHeight) {
        list.scrollTop = scrollTop;
        scrollTop = 0;
      }
      status.textContent = data.truncated ? tr('仅显示部分匹配，请缩小搜索范围。', 'Partial results. Narrow your search.')
        : data.entries.length ? String(data.entries.length) + tr(' 项', ' items') : tr('没有文件', 'No files');
      if (openFirst && host.isOpen() && host.page.getClientRects().length && filter === document.activeElement) {
        list.querySelector('button')?.click();
      }
    } catch (err) {
      if (!signal.aborted) {
        list.replaceChildren();
        status.textContent = (err as Error).message;
      }
    } finally {
      if (!signal.aborted) openFirst = false;
    }
  }
  filter.oninput = () => {
    clearTimeout(timer);
    controller?.abort();
    openFirst = false;
    if (filter.value && list.childElementCount && !inSearch) offsets.set(directory,list.scrollTop);
    scrollTop = filter.value ? 0 : offsets.get(directory) || 0;
    list.replaceChildren();
    status.textContent = tr('搜索中…', 'Searching…');
    timer = setTimeout(refresh, 180);
  };
  filter.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      list.querySelector('button')?.focus();
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const row = list.querySelector('button');
      if (row) row.click();
      else if (filter.value.trim()) {
        openFirst = true;
        void refresh();
      }
    }
    if (event.key === 'Escape' && filter.value) {
      event.preventDefault();
      event.stopPropagation();
      browse(directory);
    }
  };
  list.onkeydown = event => {
    const row = (event.target as HTMLElement).closest('button');
    if (!row || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'ArrowLeft' && (directory || filter.value)) {
      event.preventDefault();
      up.click();
      return;
    }
    if (event.key === 'ArrowRight' && row.dataset.folder) {
      event.preventDefault();
      row.click();
      return;
    }
    if (event.key === 'Escape') {
      event.stopPropagation();
      filter.focus();
      filter.select();
      return;
    }
    const next = { ArrowDown: row.nextElementSibling, ArrowUp: row.previousElementSibling || filter,
      Home: list.firstElementChild, End: list.lastElementChild }[event.key] as HTMLElement;
    if (next) {
      event.preventDefault();
      next.focus();
    }
  };
  void refresh();
  return {
    highlightFile,
    refresh() {
      scrollTop = list.scrollTop || scrollTop;
      void refresh();
    },
    position: () => ({ directory, query: filter.value, top: list.scrollTop || scrollTop }),
    restore(saved) {
      directory = saved.directory || '';
      filter.value = saved.query || '';
      scrollTop = saved.top || 0;
      void refresh();
    },
    activate(target) {
      if (scrollTop && list.children.length) {
        list.scrollTop = scrollTop;
        scrollTop = 0;
      }
      if (target && document.activeElement?.id !== 'chat-input' && !window.matchMedia('(pointer: coarse)').matches) {
        filter.focus({preventScroll:true});
        filter.select();
      }
    },
    dispose() { clearTimeout(timer); controller?.abort(); },
  };
}
