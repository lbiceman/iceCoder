import { wt } from '../locales/workbench.ts';
import { button, el } from '../review-ui.ts';
import type { Syntax } from '../models/source-syntax.ts';

export function renderSource(code: HTMLElement, lines: string[], syntax: Syntax, initial: number[]) {
  const folded = new Set(initial.filter(n => syntax.ends.has(n)));
  const virtual = lines.length > 300;
  const rowHeight = 22;
  const overscan = 16;
  const rows = new Map<number, HTMLElement>();
  const before = el('i'), after = el('i');
  const visible: number[] = [];
  let selected = -1;
  let highlight: { from: number; to: number } | undefined;
  let start = -1, stop = -1;
  let frame = 0;
  code.classList.toggle('is-virtual', virtual);
  if (virtual) {
    // Keep a stable horizontal range even when the widest line leaves the viewport.
    const widest = lines.reduce((best, line) => line.length > best.length ? line : best, '');
    before.style.minWidth = 'calc(82px + ' + widest.length + 'ch)';
  }
  code.replaceChildren(before, after);

  function paint(index: number, row: HTMLElement, highlight?: { from: number; to: number }) {
    const text = lines[index];
    row.replaceChildren();
    if (syntax.ends.has(index)) {
      const toggle = button('', () => {
        if (folded.has(index)) folded.delete(index);
        else folded.add(index);
        sync();
      }, 'workspace-fold');
      toggle.title = toggle.ariaLabel = wt('source.toggleFold', { line: index + 1 });
      toggle.setAttribute('aria-expanded', String(!folded.has(index)));
      row.append(toggle);
    }
    const tokens = syntax.tokens.get(index) || [];
    function segment(start: number, end: number) {
      let cursor = start;
      for (const token of tokens) {
        if (token.from >= end) break;
        if (token.to <= start) continue;
        const from = Math.max(token.from, start), to = Math.min(token.to, end);
        if (cursor < from) row.append(text.slice(cursor, from));
        const span = el('span', token.css, text.slice(from, to));
        span.dataset.column = String(from + 1);
        row.append(span);
        cursor = to;
      }
      if (cursor < end) row.append(text.slice(cursor, end));
    }
    if (highlight) {
      segment(0, highlight.from);
      row.append(el('mark', '', text.slice(highlight.from, highlight.to)));
      segment(highlight.to, text.length);
    } else if (text) segment(0, text.length);
    else row.append(' ');
  }


  function updateSelection(index: number) {
    const row = rows.get(index);
    if (!row) return;
    row.classList.toggle('is-current', index === selected);
    if (row.querySelector('mark') || (index === selected && highlight)) {
      paint(index, row, index === selected ? highlight : undefined);
    }
  }

  function draw(force = false) {
    const first = virtual ? Math.min(Math.floor(code.scrollTop / rowHeight), Math.max(0, visible.length - 1)) : 0;
    const size = virtual ? Math.ceil(code.clientHeight / rowHeight) + 1 : visible.length;
    let from = Math.max(0, first - overscan);
    let to = Math.min(visible.length, first + size + overscan);
    // Keep native selection endpoints mounted when dragging across the window.
    const selection = window.getSelection();
    if (!force && selection && !selection.isCollapsed && code.contains(selection.anchorNode)) {
      from = Math.min(from, start < 0 ? 0 : start);
      to = Math.max(to, stop);
    }
    if (!force && from === start && to === stop) return;
    start = from;
    stop = to;
    const keep = new Set(visible.slice(from, to));
    for (const [index, row] of rows) if (!keep.has(index)) {
      row.remove();
      rows.delete(index);
    }
    before.style.height = from * rowHeight + 'px';
    after.style.height = (visible.length - to) * rowHeight + 'px';
    let anchor: HTMLElement = after;
    for (let slot = to - 1; slot >= from; slot--) {
      const index = visible[slot];
      let row = rows.get(index);
      if (!row) {
        row = el('div');
        row.dataset.line = String(index + 1);
        row.classList.toggle('is-current', index === selected);
        paint(index, row, index === selected ? highlight : undefined);
        rows.set(index, row);
        code.insertBefore(row, anchor);
      }
      if (syntax.ends.has(index)) {
        row.classList.toggle('is-folded', folded.has(index));
        row.firstElementChild?.setAttribute('aria-expanded', String(!folded.has(index)));
      }
      anchor = row;
    }
  }

  function sync() {
    const top = Math.floor(code.scrollTop / rowHeight);
    const old = visible[top];
    visible.length = 0;
    for (let i = 0; i < lines.length; i++) {
      visible.push(i);
      if (folded.has(i)) i = syntax.ends.get(i)!;
    }
    if (virtual && old !== undefined) {
      const slot = visible.indexOf(old);
      code.scrollTop = Math.min(slot >= 0 ? slot : top, visible.length - 1) * rowHeight;
    }
    draw(true);
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(); });
  }
  const observer = new ResizeObserver(schedule);
  if (virtual) {
    code.addEventListener('scroll', schedule, { passive: true });
    document.addEventListener('selectionchange', schedule);
    observer.observe(code);
  }
  sync();
  return {
    folded,
    select(index: number, reveal: boolean, match?: { from: number; to: number }) {
      const previous = selected;
      selected = index;
      highlight = match;
      if (reveal && index >= 0) {
        let slot = visible.indexOf(index);
        if (slot < 0) {
          for (const start of folded) if (start < index && syntax.ends.get(start)! >= index) folded.delete(start);
          sync();
          slot = visible.indexOf(index);
        }
        if (virtual) {
          code.scrollTop = (slot + 0.5) * rowHeight - code.clientHeight / 2;
          draw();
        }
      }
      if (previous !== selected) updateSelection(previous);
      updateSelection(index);
      const row = rows.get(index);
      if (reveal && row) (row.querySelector('mark') || row).scrollIntoView({ block: 'center', inline: 'nearest' });
    },
    dispose() {
      code.removeEventListener('scroll', schedule);
      document.removeEventListener('selectionchange', schedule);
      observer.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}
