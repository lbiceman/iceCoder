import { button, el, tr } from '../review-ui.ts';
import type { Syntax } from '../models/source-syntax.ts';

export function renderSource(code: HTMLElement, lines: string[], syntax: Syntax, initial: number[]) {
  const folded = new Set(initial.filter(n => syntax.ends.has(n)));
  const rows = document.createDocumentFragment();

  function paint(index: number, row: HTMLElement, highlight?: { from: number; to: number }) {
    const text = lines[index];
    row.replaceChildren();
    if (syntax.ends.has(index)) {
      const toggle = button('', () => {
        if (folded.has(index)) folded.delete(index);
        else folded.add(index);
        sync();
      }, 'workspace-fold');
      toggle.title = toggle.ariaLabel = tr('折叠或展开第 ' + (index + 1) + ' 行', 'Fold or expand line ' + (index + 1));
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

  function sync() {
    let end = -1;
    for (let i = 0; i < lines.length; i++) {
      const row = code.children[i] as HTMLElement;
      row.hidden = i <= end;
      if (syntax.ends.has(i)) {
        const closed = folded.has(i);
        row.classList.toggle('is-folded', closed);
        row.firstElementChild?.setAttribute('aria-expanded', String(!closed));
        if (closed) end = Math.max(end, syntax.ends.get(i));
      }
    }
  }
  lines.forEach((_, index) => {
    const row = el('div');
    row.dataset.line = String(index + 1);
    paint(index, row);
    rows.append(row);
  });
  code.replaceChildren(rows);
  if (folded.size) sync();
  return {
    folded,
    paint,
    reveal(index: number) {
      if (!(code.children[index] as HTMLElement)?.hidden) return;
      for (const start of folded) if (start < index && syntax.ends.get(start) >= index) folded.delete(start);
      sync();
    },
  };
}
