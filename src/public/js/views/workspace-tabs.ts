import { el, tr } from '../review-ui.ts';
import { mark } from './preview-controls.ts';

/** Keep labels short until another open file has the same name. */
export function fileTabLabel(file: string, paths: string[]) {
  const parts = file.split('/');
  for (let depth = 1; depth < parts.length; depth++) {
    const suffix = parts.slice(-depth).join('/');
    if (!paths.some(path => path !== file && (path === suffix || path.endsWith('/' + suffix)))) return suffix;
  }
  return file;
}

export function createTabStrip() {
  const strip = el('div', 'workspace-strip');
  const list = el('div', 'preview-tabs');
  list.setAttribute('role', 'tablist');
  list.ariaLabel = tr('工作区标签页', 'Workspace tabs');
  const picker = el('label', 'workspace-tab-picker');
  const menu = el('select');
  menu.ariaLabel = tr('全部标签页', 'All tabs');
  mark(picker, 'down', menu.ariaLabel);
  picker.hidden = true;
  picker.append(menu);
  strip.append(list, picker);

  function showCurrent() {
    if (!strip.clientWidth) return;
    picker.hidden = list.scrollWidth <= strip.clientWidth;
    list.querySelector('[aria-selected="true"]')?.parentElement?.scrollIntoView({block:'nearest', inline:'nearest'});
  }
  function update() {
    const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('[role=tab]'));
    menu.replaceChildren(...tabs.map(tab => {
      const option = el('option', '', tab.ariaLabel);
      option.selected = tab.ariaSelected === 'true';
      return option;
    }));
    showCurrent();
  }
  menu.onchange = () => {
    const tab = list.querySelectorAll<HTMLButtonElement>('[role=tab]')[menu.selectedIndex];
    tab?.focus();
    tab?.click();
  };
  list.addEventListener('wheel', event => {
    if (event.ctrlKey || event.deltaX || list.scrollWidth <= list.clientWidth) return;
    list.scrollLeft += event.deltaY;
    event.preventDefault();
  }, { passive: false });
  const observer = new ResizeObserver(showCurrent);
  observer.observe(strip);
  return { strip, list, update, dispose: () => observer.disconnect() };
}
