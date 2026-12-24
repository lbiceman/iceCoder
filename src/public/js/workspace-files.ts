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
  const path = el('span', 'workspace-path');
  const list = el('div', 'workspace-file-list');
  const status = el('div', 'workspace-status');
  status.setAttribute('role', 'status');
  let directory = '';
  let timer: ReturnType<typeof setTimeout>;
  let controller: AbortController;
  let openFirst = false;
  let scrollTop = 0;
  const up = button('←', () => browse(directory.split('/').slice(0, -1).join('/')), 'preview-icon');
  up.ariaLabel = up.title = tr('上一级', 'Parent folder');
  head.append(up, path, action('reload', tr('刷新文件', 'Refresh files'), refresh));
  host.page.append(head, filter, list, status);

  function browse(next: string) {
    directory = next;
    openFirst = false;
    filter.value = '';
    if (list.contains(document.activeElement) && !window.matchMedia('(pointer: coarse)').matches) filter.focus();
    list.replaceChildren();
    refresh();
  }
  async function refresh() {
    clearTimeout(timer);
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const {query,line} = fileQuery(filter.value);
    const params = new URLSearchParams({ sessionId: host.session });
    params.set(query ? 'q' : 'dir', query || directory);
    up.disabled = !directory;
    path.textContent = query ? tr('搜索结果', 'Search results') : directory || tr('项目文件', 'Project files');
    path.title = path.textContent;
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
        row.append(el('span', '', query ? file : item.name));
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
