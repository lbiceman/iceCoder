import { button, el, tr } from '../review-ui.ts';
import { workspaceAddress } from '../models/preview-url.ts';
import { mark } from './workspace-icons.ts';

let sequence = 0;

interface WebControls {
  session: string;
  stage: HTMLElement;
  back: HTMLButtonElement;
  forward: HTMLButtonElement;
  reload: HTMLButtonElement;
  toggle: HTMLButtonElement;
  onAddress: (url: URL) => void;
  onFailure: (failed: boolean) => void;
}

// The native browser is positioned over the surface, never the toolbar.
// Resizing to zero (hidden tabs, dialogs, etc.) hides the WebContentsView.
export function mountWebPreview(url: URL, controls: WebControls) {
  const { stage, back, forward, reload, toggle } = controls;
  const bridge = window.iceDesktop.webPreview;
  const id = ++sequence;
  const surface = el('div', 'preview-native');
  const panel = el('section', 'preview-console');
  const title = tr('控制台', 'Console');
  const lines = el('div', 'preview-log');
  lines.tabIndex = 0;
  lines.ariaLabel = title;
  const header = el('div', 'preview-console-head');
  header.append(el('strong', '', title), button(tr('清空', 'Clear'), () => bridge.send(id, 'clear')));
  panel.append(header, lines);
  panel.hidden = true;
  toggle.hidden = false;
  toggle.ariaPressed = 'false';
  stage.replaceChildren(surface, panel);
  let logs: { level: string; text: string }[] = [];
  function renderLogs() {
    const follow = lines.scrollHeight - lines.scrollTop - lines.clientHeight < 20;
    const rows = logs.map(log => {
      const row = el('div', 'preview-log-' + log.level, log.text);
      const html = window.ChatMarkdown?.textLinks?.(log.text);
      if (html) row.innerHTML = html;
      return row;
    });
    lines.replaceChildren(...(rows.length ? rows : [el('span', '', tr('暂无日志', 'No messages'))]));
    if (follow) lines.scrollTop = lines.scrollHeight;
  }
  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    toggle.ariaPressed = String(!panel.hidden);
    if (!panel.hidden) renderLogs();
  };
  let busy = false;
  const unsubscribe = bridge.subscribe(id, state => {
    if (state.logs || state.reset) {
      logs = state.logs || [];
      toggle.classList.toggle('has-errors', logs.some(log => log.level === 'error'));
      if (!panel.hidden) renderLogs();
    }
    if (state.busy !== undefined && state.busy !== busy) {
      busy = state.busy;
      if (busy) stage.setAttribute('aria-busy', 'true');
      else stage.removeAttribute('aria-busy');
      reload.replaceChildren();
      mark(reload, busy ? 'close' : 'reload', busy ? tr('停止加载', 'Stop loading') : tr('重新加载', 'Reload'));
    }
    if (state.back !== undefined) back.disabled = !state.back;
    if (state.forward !== undefined) forward.disabled = !state.forward;
    const next = state.url && workspaceAddress(state.url);
    if (next) controls.onAddress(next);
    if (state.failed !== undefined || state.busy) controls.onFailure(!!state.failed);
  });
  back.onclick = () => bridge.send(id, 'back');
  forward.onclick = () => bridge.send(id, 'forward');
  bridge.send(id, 'open', { sessionId: controls.session, url: url.href });

  function place() {
    const { x, y, width, height } = surface.getBoundingClientRect();
    bridge.send(id, 'bounds', { x, y, width, height });
  }
  const observer = new ResizeObserver(place);
  observer.observe(surface);
  observer.observe(document.documentElement);
  // A picker may open before the newly selected tab's first resize callback.
  const overlays = new MutationObserver(place);
  const menu = stage.closest('.workspace-dock')?.querySelector('.workspace-tab-menu');
  if (menu) overlays.observe(menu, { attributes: true, attributeFilter: ['hidden'] });
  overlays.observe(document.body, { childList: true, attributeFilter: ['data-page'] });
  return {
    place,
    hide() { bridge.send(id, 'bounds'); },
    navigate(next: URL) { bridge.send(id, 'navigate', next.href); },
    reload() { bridge.send(id, busy ? 'stop' : 'reload'); },
    dispose() {
      overlays.disconnect();
      observer.disconnect();
      unsubscribe();
      bridge.send(id, 'close');
    },
  };
}
