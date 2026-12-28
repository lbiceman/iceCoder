import { t } from '../i18n.ts';
import { button, el, showWorkspace } from '../review-ui.ts';
import { editItems, type CaptionItem } from './caption-edit.ts';
import { keys } from '../models/shortcut-keys.ts';

const foldedKey = 'ice:sidebar-folded';
const root = document.documentElement;
const narrow = window.matchMedia('(max-width: 768px)');
let bound = false;

const work = (run: () => unknown) => () => {
  window.AppRouter?.navigate('chat');
  if (!window.AppRouter?.isSetupRequired?.()) return run();
};
const openTerminal = work(() => showWorkspace('terminal'));

function isModal() {
  return Array.from(document.querySelectorAll('dialog[open], [aria-modal="true"]'))
    .some(dialog => dialog.getClientRects().length && !dialog.closest('.modal-overlay:not(.visible)'));
}

function syncSidebar() {
  const trigger = document.querySelector<HTMLButtonElement>('.caption-sidebar');
  if (!trigger) return;
  const open = narrow.matches ? !!document.querySelector('#desktop-sessions.is-narrow-open') : !root.classList.contains('sidebar-folded');
  trigger.setAttribute('aria-expanded', String(open));
  trigger.title = trigger.ariaLabel = t(open ? 'window.hideSidebar' : 'window.showSidebar', { key: keys.sidebar });
}

function toggleSidebar() {
  if (isModal()) return;
  if (narrow.matches) document.querySelector<HTMLButtonElement>('.narrow-session-toggle')?.click();
  else {
    const folded = root.classList.toggle('sidebar-folded');
    try { localStorage.setItem(foldedKey, String(folded)); } catch { /* optional */ }
  }
  syncSidebar();
}

export function bindWindowShortcuts() {
  if (bound) return;
  bound = true;
  try { root.classList.toggle('sidebar-folded', localStorage.getItem(foldedKey) === 'true'); } catch { /* optional */ }
  narrow.addEventListener('change', syncSidebar);
  window.addEventListener('ice:sidebar-state', syncSidebar);
  // 在 xterm 的键盘处理之前拦截，避免把快捷键输入到正在运行的 shell。
  document.addEventListener('keydown', event => {
    if (!event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.isComposing || event.defaultPrevented ||
        (event.code !== 'Backquote' && event.key !== '`') || root.dataset.shell === 'mobile' || isModal()) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void openTerminal();
  }, true);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
        !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'b' || root.dataset.shell === 'mobile' ||
        (event.target instanceof Element && event.target.closest('.xterm, [contenteditable=true]')) || isModal()) return;
    event.preventDefault();
    if (!event.repeat) toggleSidebar();
  });
}

// Desktop routes use replaceState, and changing conversations doesn't change the URL.
function bindHistory(back: HTMLButtonElement, forward: HTMLButtonElement) {
  const entries: { page: string; session: string }[] = [];
  let cursor = -1;
  let navigating = false;
  const activeSession = () => window.ChatSessionStore?.getActiveSessionId?.() || '';
  const sync = () => {
    back.disabled = cursor <= 0;
    forward.disabled = cursor >= entries.length - 1;
  };
  function record() {
    if (navigating) return;
    const page = location.hash.replace(/^#\//, '').split('/')[0] || 'chat';
    if (page === 'm') return;
    const session = page === 'chat' ? activeSession() : '';
    const last = entries[cursor];
    if (last?.page === page && last.session === session) return;
    if (page === 'chat' && last?.page === page && !last.session) last.session = session;
    else {
      entries.splice(cursor + 1, Infinity, { page, session });
      if (entries.length > 100) entries.shift();
      cursor = entries.length - 1;
    }
    sync();
  }
  function move(direction: number) {
    if (isModal()) return;
    const sessions = window.ChatSessionStore?.getSessions?.() || [];
    let next = cursor + direction;
    while (entries[next]?.session && sessions.length && !sessions.some((s: { id: string }) => s.id === entries[next].session)) {
      entries.splice(next, 1);
      if (direction < 0) next = --cursor - 1;
    }
    const dest = entries[next];
    if (dest) {
      cursor = next;
      // Changing pages synchronously emits hashchange before the session ACK arrives.
      navigating = true;
      try {
        if (dest.session && dest.session !== activeSession()) window.AppRouter?.navigateWorkChat(dest.session);
        else window.AppRouter?.navigate(dest.page);
      } finally { navigating = false; }
    }
    sync();
  }
  back.onclick = () => move(-1);
  forward.onclick = () => move(1);
  sync();
  window.addEventListener('hashchange', record);
  // The store is loaded after the chrome module on a warm start.
  const init = () => {
    record();
    window.ChatSessionStore?.onChange(record);
  };
  if (document.readyState === 'complete') init();
  else window.addEventListener('load', init, { once: true });
}

async function about() {
  const info = await window.iceDesktop?.windowGetChromeState?.().catch(() => undefined);
  if (isModal()) return;
  const message = [info?.version ? t('window.version', { version: info.version }) : t('window.versionMissing'),
    info?.electron && 'Electron ' + info.electron, info?.chrome && 'Chromium ' + info.chrome].filter(Boolean).join('\n');
  await window.Modal.alert({ title: t('window.about'), message, type: 'info', confirmText: t('common.close') });
}

export function mountCaptionActions(caption: HTMLElement) {
  const strip = el('nav', 'caption-actions');
  strip.ariaLabel = t('window.navigation');
  const icon = (label: string, path: string) => {
    const item = button('', () => {}, 'caption-icon');
    item.title = item.ariaLabel = label;
    item.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="' + path + '"/></svg>';
    strip.append(item);
    return item;
  };
  const sidebar = icon('', 'M2.5 3.5h15v13h-15z M7.5 4v12');
  sidebar.classList.add('caption-sidebar');
  sidebar.setAttribute('aria-controls', 'desktop-sessions');
  sidebar.onclick = toggleSidebar;
  const search = icon(t('window.search', { key: keys.search }), 'M14 14l4 4M15 8.75a6.25 6.25 0 1 1-12.5 0 6.25 6.25 0 1 1 12.5 0');
  search.classList.add('caption-search');
  search.setAttribute('aria-keyshortcuts', 'Control+K Meta+K');
  search.onclick = async () => {
    if (isModal() || window.AppRouter?.isSetupRequired?.()) return;
    const { openQuickSearch } = await import('../workspace-search.ts');
    if (!isModal()) openQuickSearch();
  };
  const back = icon(t('window.back'), 'M16 10H4m6-6-6 6 6 6');
  const forward = icon(t('window.forward'), 'M4 10h12m-6-6 6 6-6 6');
  back.classList.add('caption-back');
  forward.classList.add('caption-forward');
  bindHistory(back, forward);

  let active: HTMLElement | undefined;
  let beforeMenu: HTMLElement | undefined;
  strip.addEventListener('focusin', event => {
    if (event.relatedTarget instanceof HTMLElement && !strip.contains(event.relatedTarget)) beforeMenu = event.relatedTarget;
  });
  let timer: number;
  function close(restore = false) {
    clearTimeout(timer);
    if (!active) return;
    const trigger = active.querySelector('button')!;
    trigger.setAttribute('aria-expanded', 'false');
    active.querySelector<HTMLElement>('.caption-popup')!.hidden = true;
    active = undefined;
    if (restore) trigger.focus();
  }
  function menu(title: string, items: CaptionItem[] | typeof editItems) {
    const group = el('div', 'caption-menu');
    const popup = el('div', 'caption-popup');
    popup.hidden = true;
    const trigger = button(title, () => open());
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-haspopup', 'menu');
    popup.setAttribute('role', 'menu');
    popup.ariaLabel = title;
    // 点击编辑菜单不能让输入框失焦或清空正文选区。
    if (typeof items === 'function') group.onmousedown = event => event.preventDefault();
    function open() {
      if (isModal()) return;
      clearTimeout(timer);
      if (active === group) return;
      const focus = document.activeElement;
      const target = focus instanceof HTMLElement && !strip.contains(focus) ? focus : beforeMenu ?? document.body;
      close();
      active = group;
      popup.replaceChildren();
      for (const entry of typeof items === 'function' ? items(target) : items) {
        if (!entry) {
          popup.append(el('hr'));
          continue;
        }
        const [name, run, key, disabled] = entry;
        const item = button(name, async () => {
          close(typeof items !== 'function');
          try { await run(); }
          catch (e) { void window.Modal.alert({ title: name, message: (e as Error).message }); }
        });
        item.disabled = !!disabled;
        if (key) item.append(el('kbd', '', key));
        item.setAttribute('role', 'menuitem');
        popup.append(item);
      }
      trigger.setAttribute('aria-expanded', 'true');
      popup.hidden = false;
    }
    group.append(trigger, popup);
    group.onmouseenter = open;
    group.onmouseleave = () => { timer = window.setTimeout(() => { if (active === group) close(); }, 160); };
    group.onkeydown = event => {
      if (event.key === 'Escape') { event.stopPropagation(); close(true); return; }
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      if (popup.hidden) open();
      const rows = Array.from(popup.querySelectorAll<HTMLButtonElement>('button:enabled'));
      if (!rows.length) return;
      const i = rows.indexOf(document.activeElement as HTMLButtonElement);
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      rows[(i < 0 ? (delta > 0 ? 0 : rows.length - 1) : (i + delta + rows.length) % rows.length)].focus();
    };
    group.addEventListener('focusout', event => {
      if (active === group && !group.contains(event.relatedTarget as Node)) close();
    });
    strip.append(group);
  }
  menu(t('window.file'), [
    [t('window.newChat'), work(() => document.querySelector<HTMLButtonElement>('.chat-sidebar-new-btn')?.click())],
    [t('window.openProject'), work(async () => (await import('../review-actions.ts')).openProject())],
    [t('window.findFile'), work(async () => (await import('../workspace-search.ts')).openQuickSearch('files')), keys.files],
    [t('window.browseFiles'), work(() => showWorkspace('files'))],
    [t('window.terminal'), openTerminal, keys.terminal],
    [t('nav.settings'), () => window.AppRouter?.navigate('settings')],
    ...(window.iceDesktop?.quit ? [null, [t('window.quit'), () => window.iceDesktop?.quit?.()] as CaptionItem] : []),
  ]);
  menu(t('common.edit'), editItems);
  menu(t('window.help'), [
    [t('window.shortcuts'), async () => {
      const { showKeyboardShortcuts } = await import('./keyboard-shortcuts.ts');
      if (!isModal()) showKeyboardShortcuts();
    }],
    [t('window.about'), about],
  ]);
  document.addEventListener('pointerdown', event => { if (!active?.contains(event.target as Node)) close(); }, true);
  document.addEventListener('keydown', event => {
    if (!active) return;
    if (event.key === 'Escape') { event.stopPropagation(); close(active.contains(document.activeElement)); }
    else if (event.defaultPrevented || !active.contains(document.activeElement)) close();
  }, true);
  window.addEventListener('blur', () => close());
  caption.prepend(strip);
  syncSidebar();
}
