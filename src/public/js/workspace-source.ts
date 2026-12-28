import { intlLocale } from './i18n.ts';
import { wt } from './locales/workbench.ts';
import { el, tr } from './review-ui.ts';
import { keys } from './models/shortcut-keys.ts';
import type { TabHost, TabView } from './workspace-types.ts';
import { action } from './views/preview-controls.ts';
import { sourceSyntax } from './models/source-syntax.ts';
import { renderSource } from './views/source-lines.ts';
import { sourceLinks } from './views/source-links.ts';
import { attachReference } from './workspace-references.ts';
import type { ViewPosition } from './workspace-types.ts';

export function mountText(host: TabHost, file: string): TabView {
  const bar = el('div', 'workspace-bar');
  const back = action('back', wt('source.caller'), host.returnToSource);
  const syncBackButton = () => { back.hidden = !host.canReturn(); };
  syncBackButton();
  bar.append(back);
  const path = el('strong', 'workspace-path', file);
  path.title = file;
  const code = el('div', 'workspace-source');
  const status = el('div', 'workspace-status');
  const find = el('input', 'workspace-search');
  find.type = 'search';
  find.placeholder = wt('source.find');
  find.ariaLabel = find.placeholder;
  let controller: AbortController;
  let lines: string[] = [];
  let selected = -1;
  let info = '';
  let requested: {line:number; column?:number} | undefined;
  let matches: number[] = [];
  let source: ReturnType<typeof renderSource>;
  let restored: ViewPosition | undefined;
  let column = 1;
  const links = sourceLinks(host, file, code, status, () => ({ line: selected + 1, column }));
  const searchBar = el('div', 'workspace-find');
  const count = el('small');
  count.setAttribute('role', 'status');
  const prev = action('down', wt('source.previousMatch'), () => step(-1));
  const next = action('down', wt('source.nextMatch'), () => step(1));
  prev.classList.add('workspace-prev');
  const findToggle = action('search',tr('在文件中查找','Find in file') + ' · ' + keys.find, () => {
    if (searchBar.hidden) showFind();
    else hideFind();
  });
  findToggle.ariaExpanded = 'false';
  searchBar.hidden = true;
  function showFind() {
    searchBar.hidden = false;
    findToggle.ariaExpanded = 'true';
    find.focus({preventScroll:true});
    find.select();
  }
  function hideFind() {
    searchBar.hidden = true;
    findToggle.ariaExpanded = 'false';
    find.value = '';
    search(selected);
    code.focus({preventScroll:true});
  }
  searchBar.append(find, count, prev, next, action('close', tr('关闭查找','Close find'), hideFind));
  searchBar.onkeydown = event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    hideFind();
  };
  code.tabIndex = 0;
  code.ariaLabel = file;
  const quote = action('chat', wt('source.quote'), () => {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && code.contains(selection.anchorNode) && code.contains(selection.focusNode)) {
      const range = selection.getRangeAt(0);
      const lineOf = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-line]')?.dataset.line;
      const start = lineOf(range.startContainer), end = lineOf(range.endContainer);
      const ref = start ? ':' + start + (end && end !== start ? '-' + end : '') : '';
      attachReference(host, file + ref, selection.toString());
      selection.removeAllRanges();
      return;
    }
    attachReference(host, file + (selected < 0 ? '' : ':' + (selected + 1)));
  });
  quote.onmousedown = event => event.preventDefault();
  const definition = el('button', 'workspace-definition', wt('source.definition'));
  definition.title = wt('source.definitionHint');
  definition.disabled = true;
  definition.onclick = () => void links.jump();
  bar.append(path, el('small', '', wt('source.readOnly')), definition, links.toggle, findToggle, action('reload', wt('source.reload'), load), quote);
  host.page.append(bar, searchBar, links.panel, code, status);

  function select(index: number, reveal = false, at?: number) {
    links.reset();
    selected = index;
    definition.disabled = links.toggle.disabled = index < 0;
    column = 1;
    const position = matches.indexOf(selected);
    count.textContent = !find.value ? '' : (position + 1) + ' / ' + matches.length;
    status.textContent = selected < 0 ? info : file + ':' + (selected + 1);
    const from = position < 0 ? -1 : lines[selected].toLowerCase().indexOf(find.value.toLowerCase());
    if (from >= 0) column = from + 1;
    let highlight = from < 0 ? undefined : { from, to: from + find.value.length };
    if (at && at > 0 && at <= lines[index]?.length) {
      column = at;
      status.textContent += ':' + column;
      const symbol = lines[index].slice(at - 1).match(/^[\p{ID_Continue}$]+/u)?.[0];
      if (symbol) highlight = {from:at - 1, to:at - 1 + symbol.length};
    }
    source?.select(index, reveal, highlight);
  }

  function step(direction: number) {
    if (!matches.length) return;
    const pos = matches.findIndex(index => index >= selected);
    const base = pos < 0 ? matches.length : pos;
    const offset = direction < 0 ? -1 : matches[base] === selected ? 1 : 0;
    select(matches[(base + offset + matches.length) % matches.length], true);
  }
  function search(prefer = -1) {
    matches = [];
    const query = find.value.toLowerCase();
    if (query) lines.forEach((line, i) => { if (line.toLowerCase().includes(query)) matches.push(i); });
    prev.hidden = next.hidden = !query;
    prev.disabled = next.disabled = !matches.length;
    if (!query) return select(prefer);
    if (matches.length) return select(matches.includes(prefer) ? prefer : matches[0], true);
    select(-1);
    status.textContent = wt('source.noMatches');
  }
  function goToLine(line: number, at?: number) {
    requested = {line, column:at};
    if (!lines.length || find.disabled) return;
    requested = undefined;
    find.value = '';
    search();
    if (line > lines.length) {
      status.textContent = wt('source.outside');
      return;
    }
    select(line - 1, true, at);
  }
  find.oninput = () => search();
  find.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === 'Enter') step(event.shiftKey ? -1 : 1);
  };
  code.onkeydown = event => {
    if (links.navigate(event)) return;
    if (event.key === 'F12' && selected >= 0) {
      event.preventDefault();
      void links.jump(event.shiftKey ? 'references' : 'definition');
    }
  };
  code.onclick = event => {
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>('[data-line]');
    if (!row || target.closest('.workspace-fold') || !window.getSelection()?.isCollapsed) return;
    const point = document.caretRangeFromPoint?.(event.clientX, event.clientY);
    let offset = Number(target.dataset.column || 1);
    if (point && row.contains(point.startContainer)) {
      const prefix = document.createRange();
      prefix.setStart(row, 0);
      prefix.setEnd(point.startContainer, point.startOffset);
      offset = prefix.toString().length + 1;
    }
    select(Number(row.dataset.line) - 1);
    column = Math.min(offset, Math.max(1, lines[selected].length));
    if (event.ctrlKey || event.metaKey) void links.jump();
  };
  async function load() {
    controller?.abort();
    links.reset();
    controller = new AbortController();
    const { signal } = controller;
    status.textContent = wt('source.loading');
    find.disabled = quote.disabled = true;
    try {
      const res = await fetch('/api/workspace/text', {method:'POST', signal,
        headers:{ 'Content-Type':'application/json', 'X-Ice-Workspace':'1' },
        body: JSON.stringify({sessionId:host.session, path:file})});
      const data = await res.json();
      if (signal.aborted) return;
      if (!res.ok) throw Error(data.error);
      const input = data.text.split(/\r\n?|\n/, 10001);
      const truncated = data.truncated || input.length > 10000;
      const nextLines = input.slice(0, 10000);
      const summary = data.bytes.toLocaleString(intlLocale()) + ' B · ' + (truncated ? wt('source.truncated') : wt(nextLines.length === 1 ? 'source.oneLine' : 'source.lineCount', { count: nextLines.length.toLocaleString(intlLocale()) }));
      if (lines.length === nextLines.length && lines.every((line, i) => line === nextLines[i])) {
        info = summary;
        find.disabled = quote.disabled = false;
        if (requested) goToLine(requested.line, requested.column);
        else status.textContent = selected >= 0 ? file + ':' + (selected + 1) : find.value ? wt('source.noMatches') : info;
        return;
      }
      const syntax = await sourceSyntax(file, nextLines).catch(() => ({ tokens: new Map(), ends: new Map() }));
      if (signal.aborted) return;
      const top = restored?.top ?? code.scrollTop;
      const left = restored?.left ?? code.scrollLeft;
      lines = nextLines;
      source?.dispose();
      source = renderSource(code, lines, syntax, restored?.folded || Array.from(source?.folded || []));
      info = summary;
      find.disabled = quote.disabled = false;
      if (requested) goToLine(requested.line, requested.column);
      else {
        if (restored) {
          find.value = restored.query || '';
          searchBar.hidden = !find.value;
          findToggle.ariaExpanded = String(!searchBar.hidden);
          selected = (restored.line || 0) - 1;
        }
        search(selected < lines.length ? selected : -1);
        code.scrollTo(left, top);
      }
      restored = undefined;
    } catch (err) {
      if (!signal.aborted) {
        source?.dispose();
        source = undefined;
        code.replaceChildren();
        requested = undefined;
        lines = [];
        matches = [];
        find.value = '';
        prev.hidden = next.hidden = true;
        info = (err as Error).message;
        select(-1);
      }
    }
  }
  search();
  void load();
  return {
    find: showFind,
    refresh: load,
    syncBackButton,
    activate(target) {
      syncBackButton();
      if (target === 'file' && document.activeElement?.id !== 'chat-input') code.focus({ preventScroll: true });
    },
    goToLine,
    position: () => restored || ({ top: code.scrollTop, left: code.scrollLeft, line: selected + 1, column,
      folded: Array.from(source?.folded || []), query:find.value }),
    restore(position) { restored = position; },
    deactivate() { links.reset(); },
    dispose() { source?.dispose(); controller?.abort(); links.reset(); },
  };
}
