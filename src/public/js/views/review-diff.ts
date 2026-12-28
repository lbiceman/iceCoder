import { wt } from '../locales/workbench.ts';
import { button, el } from '../review-ui.ts';

type Line = { text: string; before?: number; after?: number; note?: string };
type DiffActions = { quote: (line: number, old: boolean, code: string) => void; jump?: (line: number) => void };

/** Group runs of deletions and insertions without shifting later context lines. */
export function parseHunk(lines: string[], old: number, next: number, split: boolean) {
  const rows: [Line?, Line?][] = [];
  let deleted: Line[] = [], added: Line[] = [];
  let last: Line | undefined;
  function flush() {
    for (let i = 0; i < Math.max(deleted.length, added.length); i++) rows.push([deleted[i], added[i]]);
    deleted = [];
    added = [];
  }
  for (const text of lines) {
    if (text.startsWith('\\')) {
      if (last) last.note = text;
      continue;
    }
    const plus = text.startsWith('+'), minus = text.startsWith('-');
    last = { text, before: plus ? undefined : old++, after: minus ? undefined : next++ };
    if (!split) rows.push([last]);
    else if (minus) deleted.push(last);
    else if (plus) added.push(last);
    else {
      flush();
      rows.push([last, last]);
    }
  }
  flush();
  return rows;
}

export function appendDiff(parent: DocumentFragment, lines: string[], old: number, next: number, split: boolean, actions: DiffActions) {
  function render(data: Line | undefined, left = false) {
    if (!data) return el('div', 'ir-gap');
    const { before, after, text, note } = data;
    const original = left || after === undefined;
    const n = original ? before! : after!;
    const row = el('div', 'ir-line' + (before === undefined ? ' ir-add' : after === undefined ? ' ir-del' : ''));
    const quote = button('↗', () => actions.quote(n, original, text.slice(1)), 'ir-comment');
    quote.title = wt('diff.quoteLine');
    quote.ariaLabel = quote.title + ' ' + n;
    row.append(quote);
    if (!split || left) row.append(el('span', '', before === undefined ? '' : String(before)));
    if (!split || !left) {
      const number = el('span', '', after === undefined ? '' : String(after));
      if (after !== undefined && actions.jump) {
        const jump = button(String(after), () => actions.jump!(after), 'ir-open-line');
        jump.ariaLabel = jump.title = wt('diff.viewLine', { line: after });
        number.replaceChildren(jump);
      }
      row.append(number);
    }
    row.append(el('code', '', split ? text.slice(1) : text));
    if (note) row.lastElementChild!.append(el('small', 'ir-eol', note));
    return row;
  }
  for (const [a, b] of parseHunk(lines, old, next, split)) {
    if (split) {
      const pair = el('div', 'ir-pair');
      pair.append(render(a, true), render(b));
      parent.append(pair);
    } else parent.append(render(a));
  }
}
