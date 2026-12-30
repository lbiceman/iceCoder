import { readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { WINDOW_CAPTION_HEIGHT } from '../../desktop/src/window-chrome.js';

const styles = ['tokens', 'shell', 'modal', 'todos', 'mobile-shell', 'chat-agent-cards',
  'chat-execution-plan', 'window-chrome', 'review']
  .map(name => readFileSync(new URL(`../../src/public/css/${name}.css`, import.meta.url), 'utf8'))
  .join('\n');

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); }, 30_000);
afterAll(async () => { await browser.close(); });

it.each([
  { width: 1280, height: 860, caption: WINDOW_CAPTION_HEIGHT },
  { width: 560, height: 380, caption: 42 },
  { width: 1280, height: 860, caption: 0 },
  { width: 390, height: 844, caption: 0 },
])('蒙版只覆盖内容区 $width × $height，顶栏 $caption px', async ({ width, height, caption }) => {
  const page = await browser.newPage({ viewport: { width, height } });
  try {
    await page.setContent(`<!doctype html>
      <html class="${caption ? 'ice-window-chrome' : ''}" data-shell="${width <= 768 ? 'mobile' : 'desktop'}">
      <body><div id="app">${caption ? '<header class="window-caption">iceCoder</header>' : ''}</div>
      <dialog class="ice-review"><header class="ir-top">上下文与记忆</header></dialog>
      </body></html>`);
    await page.addStyleTag({ content: styles });
    if (caption && caption !== WINDOW_CAPTION_HEIGHT) {
      await page.addStyleTag({ content: `html.ice-window-chrome { --window-caption-height: ${caption}px; }` });
    }
    const top = await page.evaluate(() => document.querySelector('.window-caption')?.getBoundingClientRect().bottom ?? 0);
    expect(top).toBe(caption);
    const capture = () => page.screenshot({ clip: { x: 0, y: 0, width, height: top } });
    const before = top ? await capture() : null;
    const dialog = page.locator('dialog');
    for (const project of [false, true]) {
      const bounds = await dialog.evaluate((el: HTMLDialogElement, isProject) => {
        el.classList.toggle('ir-open-project', isProject);
        el.showModal();
        const mask = getComputedStyle(el, '::backdrop');
        const rect = el.getBoundingClientRect();
        return { top: mask.top, bottom: mask.bottom, y: rect.y, end: rect.bottom };
      }, project);
      expect(bounds.top).toBe(top + 'px');
      expect(bounds.bottom).toBe('0px');
      expect(bounds.y - top).toBeCloseTo(height - bounds.end, 0);
      expect(bounds.y).toBeGreaterThanOrEqual(top);
      if (!project && width <= 720) expect(bounds.y).toBe(top);
      // 阴影和模糊越界时，单查 DOM 矩形无法发现。
      if (before) expect((await capture()).equals(before)).toBe(true);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
    }

    await page.locator('body').evaluate(el => el.insertAdjacentHTML('beforeend', `
      <div class="modal-overlay visible"><section class="modal-box"><div class="modal-body" style="height:1500px"></div></section></div>
      <div class="agent-drawer"><div class="agent-drawer__backdrop"></div><div class="agent-drawer__panel"></div></div>
      <div class="mobile-session-drawer is-open"><div class="mobile-session-drawer-backdrop"></div></div>
      <div class="modal-overlay visible image-preview-overlay"></div>
      <div class="etl-mbackdrop etl-mbackdrop--open"></div>`));
    for (const selector of ['.modal-overlay:not(.image-preview-overlay)', '.agent-drawer__backdrop', '.mobile-session-drawer-backdrop',
      '.image-preview-overlay', '.etl-mbackdrop']) {
      expect(await page.locator(selector).boundingBox(), selector).toEqual({ x: 0, y: top, width, height: height - top });
    }
    const box = await page.locator('.modal-box').boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(top + 24);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height - 24);
    if (before) expect((await capture()).equals(before)).toBe(true);
  } finally {
    await page.close();
  }
});
