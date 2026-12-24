import { el, tr } from './review-ui.ts';
import type { TabHost, TabView } from './workspace-types.ts';
import { action } from './views/preview-controls.ts';
import { sourceSyntax } from './models/source-syntax.ts';
import { renderSource } from './views/source-lines.ts';
import { attachReference } from './workspace-references.ts';
import type { ViewPosition } from './workspace-types.ts';

export function mountText(host: TabHost, file: string): TabView {
  const bar = el('div', 'workspace-bar');
  const back = action('back', tr('返回调用位置 · Alt+←', 'Back to caller · Alt+←'), host.returnToSource);
  const syncBackButton = () => { back.hidden = !host.canReturn(); };
  syncBackButton();
  bar.append(back);
  const path = el('strong', 'workspace-path', file);
  path.title = file;
  const code = el('div', 'workspace-source');
  const status = el('div', 'workspace-status');
  const find = el('input', 'workspace-search');
  find.type = 'search';
  find.placeholder = tr('在文件中查找 · Enter 下一处', 'Find in file · Enter for next');
  find.ariaLabel = find.placeholder;
  let controller: AbortController;
  let lines: string[] = [];
  let selected = -1;
  let info = '';
  let requestedLine = 0;
  let matches: number[] = [];
  let source: ReturnType<typeof renderSource>;
  let restored: ViewPosition | undefined;
  let lookup: AbortController;
  let column = 1;
  const searchBar = el('div', 'workspace-find');
  const count = el('small');
  count.setAttribute('role', 'status');
  const prev = action('down', tr('上一匹配行 · Shift+Enter', 'Previous matching line · Shift+Enter'), () => step(-1));
  const next = action('down', tr('下一匹配行 · Enter', 'Next matching line · Enter'), () => step(1));
  prev.classList.add('workspace-prev');
  searchBar.append(find, count, prev, next);
  code.tabIndex = 0;
  code.ariaLabel = file;
  const quote = action('chat', tr('引用文件或选中的代码', 'Attach file or selected code'), () => {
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
  const definition = el('button', 'workspace-definition', tr('定义', 'Definition'));
  definition.title = tr('点击标识符后按 F12，或 Ctrl / ⌘ 点击标识符', 'Select a symbol and press F12, or Ctrl / ⌘ click');
  definition.disabled = true;
  definition.onclick = () => void jump();
  bar.append(path, el('small', '', tr('只读', 'Read only')), definition, action('reload', tr('重新读取', 'Reload file'), load), quote);
  host.page.append(bar, searchBar, code, status);

  function select(index: number, reveal = false) {
    lookup?.abort();
    const old = code.children[selected];
    old?.classList.remove('is-current');
    if (old?.querySelector('mark')) source.paint(selected, old as HTMLElement);
    selected = index;
    definition.disabled = index < 0;
    column = 1;
    if (reveal) source?.reveal(index);
    const row = code.children[selected];
    row?.classList.add('is-current');
    const position = matches.indexOf(selected);
    count.textContent = !find.value ? '' : (position + 1) + ' / ' + matches.length;
    status.textContent = selected < 0 ? info : file + ':' + (selected + 1);
    if (!row) return;
    let target = row;
    if (position >= 0) {
      const text = lines[selected];
      const offset = text.toLowerCase().indexOf(find.value.toLowerCase());
      const end = offset + find.value.length;
      column = offset + 1;
      source.paint(selected, row as HTMLElement, {from:offset, to:end});
      target = row.querySelector('mark');
    }
    if (reveal) target.scrollIntoView({ block: 'center', inline: 'nearest' });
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
    status.textContent = tr('没有匹配项', 'No matches');
  }
  function goToLine(line: number) {
    requestedLine = line;
    if (!lines.length || find.disabled) return;
    requestedLine = 0;
    find.value = '';
    search();
    if (line > lines.length) {
      status.textContent = tr('行号超出预览范围，请检查文件是否已更改。', 'Line outside preview. Check for changes.');
      return;
    }
    select(line - 1, true);
  }
  find.oninput = () => search();
  find.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === 'Enter') step(event.shiftKey ? -1 : 1);
    if (event.key === 'Escape' && find.value) {
      event.preventDefault();
      event.stopPropagation();
      find.value = '';
      search();
    }
  };
  async function jump() {
    if (selected < 0) return;
    lookup?.abort();
    lookup = new AbortController();
    const { signal } = lookup;
    status.textContent = tr('正在查找定义…', 'Looking up definition…');
    try {
      const res = await fetch('/api/workspace/definition', {method:'POST', signal,
        headers:{'Content-Type':'application/json', 'X-Ice-Workspace':'1'},
        body:JSON.stringify({sessionId:host.session, path:file, line:selected + 1, column})});
      const data = await res.json();
      if (signal.aborted || !host.isOpen() || host.page.hidden) return;
      if (!res.ok) throw Error(data.error);
      if (data.definition) {
        status.textContent = file + ':' + (selected + 1);
        host.openFile(data.definition.path, data.definition.line);
      } else status.textContent = tr('未找到项目内的定义', 'No definition in this project');
    } catch (err) {
      if (!signal.aborted) status.textContent = (err as Error).message;
    }
  }
  code.onkeydown = event => {
    if (event.key === 'F12' && selected >= 0) {
      event.preventDefault();
      void jump();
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
    if (event.ctrlKey || event.metaKey) void jump();
  };
  async function load() {
    controller?.abort();
    lookup?.abort();
    controller = new AbortController();
    const { signal } = controller;
    status.textContent = tr('正在读取…', 'Loading…');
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
      const summary = data.bytes.toLocaleString() + ' B · ' + (truncated ? tr('仅显示文件开头', 'Preview truncated') : nextLines.length + tr(' 行', ' lines'));
      if (lines.length === nextLines.length && lines.every((line, i) => line === nextLines[i])) {
        info = summary;
        find.disabled = quote.disabled = false;
        if (requestedLine) goToLine(requestedLine);
        else status.textContent = selected >= 0 ? file + ':' + (selected + 1) : find.value ? tr('没有匹配项', 'No matches') : info;
        return;
      }
      const syntax = await sourceSyntax(file, nextLines).catch(() => ({ tokens: new Map(), ends: new Map() }));
      if (signal.aborted) return;
      const top = restored?.top ?? code.scrollTop;
      const left = restored?.left ?? code.scrollLeft;
      lines = nextLines;
      source = renderSource(code, lines, syntax, restored?.folded || Array.from(source?.folded || []));
      info = summary;
      find.disabled = quote.disabled = false;
      if (requestedLine) goToLine(requestedLine);
      else {
        if (restored) {
          find.value = restored.query || '';
          selected = (restored.line || 0) - 1;
        }
        search(selected < lines.length ? selected : -1);
        code.scrollTo(left, top);
      }
      restored = undefined;
    } catch (err) {
      if (!signal.aborted) {
        code.replaceChildren();
        requestedLine = 0;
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
    refresh: load,
    syncBackButton,
    activate(target) {
      syncBackButton();
      if (target === 'file' && document.activeElement?.id !== 'chat-input') code.focus({ preventScroll: true });
    },
    goToLine,
    position: () => restored || ({ top: code.scrollTop, left: code.scrollLeft, line: selected + 1,
      folded: Array.from(source?.folded || []), query:find.value }),
    restore(position) { restored = position; },
    deactivate() { lookup?.abort(); },
    dispose() { controller?.abort(); lookup?.abort(); },
  };
}
