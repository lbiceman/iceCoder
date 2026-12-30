import { wt } from '../locales/workbench.ts';
import { el } from '../review-ui.ts';
import { action } from './preview-controls.ts';

/** Resolve the active hunk from the scroller. A manual scroll must also move the cursor. */
export function installDiffNavigation(code: HTMLElement, heading: HTMLElement) {
  const hunks = Array.from(code.querySelectorAll<HTMLElement>('.ir-hunk'));
  if (hunks.length < 2) return;
  const group = el('div', 'ir-diff-nav');
  const count = el('small');
  count.setAttribute('aria-live', 'polite');
  let active = -1;
  let clickedAt = -1;
  const previous = action('down', wt('change.previousHunk'), () => step(-1));
  const next = action('down', wt('change.nextHunk'), () => step(1));
  group.append(previous, count, next);
  heading.append(group);
  function select(index: number) {
    if (active === index) return;
    hunks[active]?.removeAttribute('aria-current');
    active = index;
    hunks[index].setAttribute('aria-current', 'true');
    count.textContent = (index + 1) + '/' + hunks.length;
    previous.disabled = index === 0;
    next.disabled = index === hunks.length - 1;
  }
  function inset() {
    return code.querySelector<HTMLElement>('.ir-sides')?.offsetHeight ?? 0;
  }
  function step(delta: number) {
    const target = active + delta;
    if (!hunks[target]) return;
    select(target);
    code.scrollTop += hunks[target].getBoundingClientRect().top - code.getBoundingClientRect().top - inset();
    // Multiple small hunks can fit on the same last page.
    clickedAt = code.scrollTop;
  }
  code.addEventListener('scroll', () => {
    if (code.scrollTop === clickedAt) return;
    clickedAt = -1;
    const top = code.getBoundingClientRect().top + inset() + 2;
    let low = 0, high = hunks.length;
    while (low + 1 < high) {
      const mid = (low + high) >> 1;
      if (hunks[mid].getBoundingClientRect().top <= top) low = mid;
      else high = mid;
    }
    select(low);
  }, { passive: true });
  select(0);
}
