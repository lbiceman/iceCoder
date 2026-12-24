import { el, button, tr } from './review-ui.ts';
import type { TabHost } from './workspace-types.ts';

interface Reference { label: string; content: string }
let items: Reference[] = [];
let expanded = -1;

function render() {
  const bar = document.getElementById('workspace-ref-bar');
  if (!bar) return;
  bar.hidden = !items.length;
  bar.replaceChildren();
  for (const [index, ref] of items.entries()) {
    const chip = el('span', 'workspace-ref');
    const show = button(ref.label, () => {
      expanded = expanded === index ? -1 : index;
      render();
      bar.querySelectorAll<HTMLButtonElement>('.workspace-ref-label')[index]?.focus();
    }, 'workspace-ref-label');
    show.title = ref.label;
    show.setAttribute('aria-expanded', String(index === expanded));
    const remove = button('×', () => {
      items.splice(index, 1);
      expanded = -1;
      render();
      document.getElementById('chat-input')?.focus();
    });
    remove.ariaLabel = tr('移除引用 ', 'Remove reference ') + ref.label;
    chip.append(show, remove);
    bar.append(chip);
  }
  if (items[expanded]) bar.append(el('pre', '', items[expanded].content));
  document.getElementById('chat-input')?.dispatchEvent(new Event('input', {bubbles:true}));
}

export function attachReference(host: TabHost, label: string, text = '') {
  if (!host.isOpen()) return;
  const title = text.length > 8000 ? label + tr('（已截断）', ' (truncated)') : label;
  const content = title + (text ? '\n' + text.slice(0, 8000).split(/\r?\n/).map(s => '> ' + s).join('\n') : '');
  if (!items.some(item => item.content === content)) {
    if (items.length >= 10 || items.reduce((n, ref) => n + ref.content.length, content.length) > 24000) {
      window.UI?.notify?.(tr('引用过多，请先移除部分内容。', 'Remove a reference before adding more.'), 'warning');
      return;
    }
    items.push({ label: title, content });
  }
  expanded = -1;
  render();
  host.toChat();
  document.getElementById('chat-input')?.focus();
}

window.WorkspaceReferences = {
  snapshot: () => items.slice(),
  restore(refs?: Reference[]) {
    items = refs?.slice() || [];
    expanded = -1;
    render();
  },
  clear() { if (items.length) this.restore(); },
  text() {
    return items.length ? tr('【引用内容】', '[References]') + '\n' + items.map(r => r.content).join('\n\n') : '';
  },
};
