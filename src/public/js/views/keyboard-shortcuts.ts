import { t } from '../i18n.ts';
import { shortcutGroups } from '../locales/shortcuts.ts';
import { button, el, tr } from '../review-ui.ts';
import { mark } from './preview-controls.ts';

function normalize(value: string) {
  return value.toLowerCase()
    .replace(/control/g, 'ctrl').replace(/command(?=\s*\+)|⌘/g, 'cmd')
    .replace(/⇧/g, 'shift').replace(/option(?=\s*\+)|⌥/g, 'alt').replace(/⌫/g, 'backspace')
    .replace(/escape/g, 'esc').replace(/delete/g, 'del')
    .replace(/回车|return/g, 'enter').replace(/空格/g, 'space')
    .replace(/arrowleft/g, '←').replace(/arrowright/g, '→').replace(/arrowup/g, '↑').replace(/arrowdown/g, '↓')
    .replace(/[\s+]/g, '').replace(/^cmdshift/, 'shiftcmd');
}

function keycaps(chord: string) {
  const group = el('span', 'shortcut-chord');
  const parts = chord.replace(/([⇧⌘⌥])(?=[^+])/g, '$1+').split('+');
  parts.forEach((part, index) => {
    if (index && !/[⇧⌘⌥]/.test(parts[index - 1])) group.append('+');
    group.append(el('kbd', '', part));
  });
  return group;
}

export function showKeyboardShortcuts() {
  const title = t('window.shortcuts');
  const input = el('input');
  input.type = 'search';
  input.placeholder = input.ariaLabel = tr('搜索操作或按键', 'Search actions or keys');
  input.autocomplete = 'off';
  const panel = window.Modal.panel({ title, initialFocus: input, returnFocus: document.activeElement });
  const { overlay, toolbar, body }: { overlay: HTMLElement; toolbar: HTMLElement; body: HTMLElement } = panel;
  overlay.classList.add('shortcut-dialog');
  const filter = el('div', 'shortcut-filter');
  const icon = mark(el('span'), 'search', input.placeholder);
  icon.setAttribute('aria-hidden', 'true');
  const count = el('span', 'shortcut-count');
  count.setAttribute('role', 'status');
  filter.append(icon, input, count);
  toolbar.append(filter);
  toolbar.hidden = false;

  const categories = el('nav', 'shortcut-categories');
  categories.ariaLabel = tr('快捷键分类', 'Shortcut categories');
  const list = el('div', 'shortcut-list');
  list.tabIndex = 0;
  list.setAttribute('role', 'region');
  list.ariaLabel = title;
  const empty = el('p', 'shortcut-empty', tr('没有匹配的快捷键', 'No matching shortcuts'));
  const all = button(tr('全部快捷键', 'All shortcuts'), () => {
    input.value = '';
    select(all);
  });
  categories.append(all);
  const groups = shortcutGroups().map(group => {
    const tab = button(group.title, () => select(tab));
    categories.append(tab);
    const section = el('section');
    section.append(el('h4', '', group.title));
    const rows = group.items.map(([label, ...chords]) => {
      const row = el('div', 'shortcut-row');
      const keys = el('span', 'shortcut-keys');
      chords.forEach((chord, index) => {
        if (index) keys.append(' / ');
        keys.append(keycaps(chord));
      });
      row.append(el('span', '', label), keys);
      section.append(row);
      return { row, terms: [group.title, label, ...chords].map(normalize) };
    });
    list.append(section);
    return { tab, section, rows };
  });
  list.append(empty);
  body.append(categories, list);

  function select(tab: HTMLButtonElement) {
    const query = normalize(input.value);
    all.setAttribute('aria-pressed', String(tab === all));
    let matches = 0;
    for (const group of groups) {
      const active = tab === group.tab;
      group.tab.setAttribute('aria-pressed', String(active));
      let shown = 0;
      for (const { row, terms } of group.rows) {
        row.hidden = !terms.some(term => term.includes(query));
        if (!row.hidden) shown++;
      }
      group.tab.disabled = !shown;
      group.section.hidden = !shown || (!active && tab !== all);
      if (!group.section.hidden) matches += shown;
    }
    empty.hidden = matches > 0;
    count.textContent = tr(matches + ' 项', matches + (matches === 1 ? ' shortcut' : ' shortcuts'));
    list.scrollTop = 0;
  }
  // A new search always covers the full reference, even after choosing a category.
  input.oninput = () => select(all);
  select(all);
  overlay.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      panel.close();
    } else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      input.focus();
      input.select();
    } else if (event.key === 'Tab') {
      const close = overlay.querySelector<HTMLButtonElement>('.modal-panel-close')!;
      if ((event.shiftKey && event.target === close) || (!event.shiftKey && event.target === list)) {
        event.preventDefault();
        (event.shiftKey ? list : close).focus();
      }
    }
  });
}
