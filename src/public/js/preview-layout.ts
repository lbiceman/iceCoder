import { el, tr } from './review-ui.ts';
import { mark } from './views/preview-controls.ts';

const widthKey = 'ice-preview-width';
const minWidth = 332;
const chatWidth = 360;

export function installPreviewLayout(panel: HTMLElement, onWidth?: (width: number) => void) {
  const divider = el('div', 'preview-divider');
  divider.tabIndex = 0;
  divider.setAttribute('role', 'separator');
  divider.setAttribute('aria-orientation', 'vertical');
  divider.setAttribute('aria-label', tr('调整工作区宽度', 'Resize workspace'));
  divider.title = tr('拖动调整宽度，双击还原', 'Drag to resize, double-click to reset');
  panel.prepend(divider);
  let preferred = 0;
  try { preferred = Number(localStorage.getItem(widthKey)) || 0; } catch { /* private browsing */ }
  let width = 0;
  let maxWidth = 0;
  let maximized = false;
  const expand = el('button', 'preview-icon workspace-maximize');
  expand.type = 'button';
  const expandLabel = tr('放大工作区', 'Maximize workspace');
  const restoreLabel = tr('恢复分栏', 'Restore split view');
  function toggleSize() {
    if (expand.hidden) return;
    maximized = !maximized;
    layout();
  }
  expand.onclick = toggleSize;
  let frame = 0;
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; layout(); });
  }
  const save = () => {
    try { localStorage.setItem(widthKey, String(preferred)); } catch { /* optional */ }
  };
  function layout() {
    const left = document.querySelector('.app-main')?.getBoundingClientRect().left || 0;
    const room = window.innerWidth - left;
    maxWidth = Math.floor(room - chatWidth);
    const compact = maxWidth < minWidth || document.documentElement.dataset.shell === 'mobile';
    expand.hidden = compact;
    if (expand.ariaPressed !== String(maximized)) {
      expand.ariaPressed = String(maximized);
      expand.replaceChildren();
      mark(expand, maximized ? 'restore' : 'maximize', maximized ? restoreLabel : expandLabel);
    }
    const full = compact || maximized;
    const next = full ? window.innerWidth : Math.round(Math.min(maxWidth, Math.max(minWidth, preferred || room * 0.52)));
    panel.classList.toggle('is-full', full);
    divider.hidden = full;
    divider.setAttribute('aria-valuemin', String(minWidth));
    divider.setAttribute('aria-valuemax', String(maxWidth));
    if (width === next) return;
    width = next;
    divider.setAttribute('aria-valuenow', String(width));
    document.body.style.setProperty('--preview-width', width + 'px');
    onWidth?.(width);
  }
  divider.onpointerdown = event => {
    if (event.button !== 0) return;
    divider.setPointerCapture(event.pointerId);
    panel.classList.add('is-resizing');
  };
  divider.onpointermove = event => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    preferred = Math.min(maxWidth, Math.max(minWidth, window.innerWidth - event.clientX));
    schedule();
  };
  divider.onlostpointercapture = () => {
    panel.classList.remove('is-resizing');
    save();
  };
  divider.ondblclick = () => { preferred = 0; layout(); save(); };
  divider.onkeydown = event => {
    const change = event.key === 'ArrowLeft' ? 24 : event.key === 'ArrowRight' ? -24 : 0;
    if (!change) return;
    event.preventDefault();
    preferred = Math.min(maxWidth, Math.max(minWidth, width + change));
    layout();
    save();
  };
  const observer = new ResizeObserver(layout);
  const main = document.querySelector('.app-main');
  if (main) observer.observe(main);
  window.addEventListener('resize', layout);
  return {
    expand,
    restoreSplit() {
      if (!maximized || expand.hidden) return false;
      toggleSize();
      return true;
    },
    show() {
      if (panel.hidden) window.ChatExecutionPlan?.minimize?.();
      panel.hidden = false;
      document.body.classList.add('preview-open');
      layout();
    },
    hide() {
      panel.hidden = true;
      maximized = false;
      document.body.classList.remove('preview-open');
    },
    dispose() {
      cancelAnimationFrame(frame);
      this.hide();
      window.removeEventListener('resize', layout);
      observer.disconnect();
      document.body.style.removeProperty('--preview-width');
    },
  };
}
