import { button, el, tr } from '../review-ui.ts';
import { wt } from '../locales/workbench.ts';
import { action } from './preview-controls.ts';
import type { TabHost } from '../workspace-types.ts';

type Relation = 'references' | 'callers' | 'callees';
type Location = { path: string; line: number; column: number; label?: string };

export function sourceLinks(host: TabHost, file: string, code: HTMLElement, status: HTMLElement,
  position: () => { line: number; column: number }) {
  const panel = el('section', 'workspace-links');
  const bar = el('div', 'workspace-bar');
  const list = el('div', 'workspace-link-list');
  const filter = el('input', 'workspace-link-filter');
  filter.type = 'search';
  filter.placeholder = tr('筛选文件或符号', 'Filter files or symbols');
  filter.ariaLabel = filter.placeholder;
  const count = el('small');
  count.setAttribute('role', 'status');
  const toggle = action('references', tr('查找引用和调用关系', 'Find references and calls') + ' · Shift+F12',
    () => panel.hidden ? void jump('references') : close());
  let pending: AbortController | undefined;

  const labels = {
    references: tr('引用', 'References'), callers: tr('调用方', 'Callers'), callees: tr('调用目标', 'Callees'),
  };
  const choices = (Object.keys(labels) as Relation[]).map(key => {
    const item = button(labels[key], () => void jump(key));
    item.dataset.relation = key;
    return item;
  });
  bar.append(...choices, count, action('close', tr('关闭结果', 'Close results'), close));
  panel.append(bar, filter, list);
  function reset() {
    pending?.abort();
    panel.hidden = true;
    filter.value = '';
    filter.hidden = true;
    filter.oninput = null;
    toggle.ariaExpanded = 'false';
    list.replaceChildren();
  }
  function close() {
    reset();
    code.focus({ preventScroll: true });
  }
  function navigate(event: KeyboardEvent) {
    if (panel.hidden || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return true;
    }
    const first = event.key === 'Home', last = event.key === 'End';
    const down = event.key === 'ArrowDown', up = event.key === 'ArrowUp';
    const enter = event.key === 'Enter' && event.target === filter;
    if (!(down || up || enter || ((first || last) && list.contains(event.target as Node)))) return false;
    const rows = Array.from(list.querySelectorAll<HTMLButtonElement>('button:not([hidden])'));
    if (!rows.length) return false;
    const current = rows.indexOf(event.target as HTMLButtonElement);
    const next = first ? 0 : last ? rows.length - 1 : current < 0 ? (down ? 0 : rows.length - 1)
      : (current + (down ? 1 : -1) + rows.length) % rows.length;
    event.preventDefault();
    event.stopPropagation();
    if (enter) rows[0].click();
    else rows[next].focus();
    return true;
  }
  // A false return from an onkeydown handler would cancel native Enter/Space on buttons.
  panel.onkeydown = toggle.onkeydown = event => { navigate(event); };

  async function jump(kind: Relation | 'definition' = 'definition') {
    const { line, column } = position();
    if (line < 1) return;
    reset();
    pending = new AbortController();
    const { signal } = pending;
    const definition = kind === 'definition';
    status.textContent = definition ? wt('source.finding') : file + ':' + line;
    if (!definition) {
      panel.hidden = false;
      toggle.ariaExpanded = 'true';
      for (const choice of choices) choice.ariaPressed = String(choice.dataset.relation === kind);
      count.textContent = '…';
    }
    try {
      const res = await fetch('/api/workspace/' + (definition ? 'definition' : 'relations'), {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'X-Ice-Workspace': '1' },
        body: JSON.stringify({ sessionId: host.session, path: file, line, column, action: kind }),
      });
      const data = await res.json();
      if (signal.aborted || !host.isOpen() || host.page.hidden) return;
      if (!res.ok) throw Error(data.error);
      if (definition) {
        status.textContent = data.definition ? file + ':' + line : wt('source.noDefinition');
        if (data.definition) host.openFile(data.definition.path, data.definition.line, data.definition.column);
        return;
      }
      const results: Location[] = data.locations;
      const empty = el('p', '', wt('source.noMatches'));
      const rows = results.map(hit => {
        const target = hit.path + ':' + hit.line + ':' + hit.column;
        const row = button('', () => host.openFile(hit.path, hit.line, hit.column));
        row.append(el('span', '', target));
        if (hit.label) row.append(el('code', '', hit.label));
        row.title = target + (hit.label ? '\n' + hit.label : '');
        return row;
      });
      list.replaceChildren(...rows, empty);
      function applyFilter() {
        const query = filter.value.trim().toLowerCase();
        let visible = 0;
        for (const row of rows) {
          row.hidden = !!query && !row.title.toLowerCase().includes(query);
          if (!row.hidden) visible++;
        }
        empty.hidden = visible > 0;
        count.textContent = visible < data.total ? visible + '/' + data.total : String(visible);
        list.scrollTop = 0;
      }
      filter.hidden = rows.length < 6;
      filter.oninput = applyFilter;
      applyFilter();
    } catch (err) {
      if (signal.aborted) return;
      if (definition) status.textContent = (err as Error).message;
      else {
        count.textContent = '';
        list.append(el('p', '', (err as Error).message));
      }
    }
  }
  reset();
  return { toggle, panel, jump, reset, navigate };
}
