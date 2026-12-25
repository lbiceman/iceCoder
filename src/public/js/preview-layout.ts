import { el, tr } from './review-ui.ts';

const widthKey = 'ice-preview-width';
const minWidth = 332;
const chatWidth = 360;

export function installPreviewLayout(panel: HTMLElement) {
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
  const save = () => {
    try { localStorage.setItem(widthKey, String(preferred)); } catch { /* optional */ }
  };
  function layout() {
    const left = document.querySelector('.app-main')?.getBoundingClientRect().left || 0;
    const room = window.innerWidth - left;
    maxWidth = Math.floor(room - chatWidth);
    const full = maxWidth < minWidth || document.documentElement.dataset.shell === 'mobile';
    width = full ? window.innerWidth : Math.round(Math.min(maxWidth, Math.max(minWidth, preferred || room * 0.52)));
    panel.classList.toggle('is-full', full);
    divider.hidden = full;
    divider.setAttribute('aria-valuemin', String(minWidth));
    divider.setAttribute('aria-valuemax', String(maxWidth));
    divider.setAttribute('aria-valuenow', String(width));
    document.body.style.setProperty('--preview-width', width + 'px');
  }
  divider.onpointerdown = event => {
    if (event.button !== 0) return;
    divider.setPointerCapture(event.pointerId);
    panel.classList.add('is-resizing');
  };
  divider.onpointermove = event => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    preferred = Math.min(maxWidth, Math.max(minWidth, window.innerWidth - event.clientX));
    layout();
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
    show() {
      if (panel.hidden) window.ChatExecutionPlan?.minimize?.();
      panel.hidden = false;
      document.body.classList.add('preview-open');
      layout();
    },
    hide() {
      panel.hidden = true;
      document.body.classList.remove('preview-open');
    },
    dispose() {
      this.hide();
      window.removeEventListener('resize', layout);
      observer.disconnect();
      document.body.style.removeProperty('--preview-width');
    },
  };
}
