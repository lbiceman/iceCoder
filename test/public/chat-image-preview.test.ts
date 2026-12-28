import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { classicWindowSource } from './classic-window-source.ts';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicRoot = path.join(__dirname, '../../src/public');
const PREVIEW_SOURCE = classicWindowSource(readFileSync(path.join(publicRoot, 'js/chat-image-preview.ts'), 'utf-8'));
const MAIN_SOURCE = readFileSync(path.join(publicRoot, 'js/main.ts'), 'utf-8');
const CHAT_CSS = readFileSync(path.join(publicRoot, 'css/chat.css'), 'utf-8');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let browser: Browser;
const openPages = new Set<Page>();

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser.close();
}, 30_000);

afterEach(async () => {
  await Promise.all([...openPages].map(async (page) => {
    try {
      if (!page.isClosed()) await page.close();
    } finally {
      openPages.delete(page);
    }
  }));
});

describe('聊天气泡图片预览', () => {
  async function picturePage() {
    const page = await browser.newPage({ viewport: { width: 960, height: 680 } });
    openPages.add(page);
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    await page.route('http://127.0.0.1:31415/', route => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><html class="ice-window-chrome"><body><header class="window-caption"></header><div class="msg-images"></div></body></html>',
    }));
    await page.goto('http://127.0.0.1:31415/');
    for (const name of ['tokens','chat','modal','window-chrome']) {
      await page.addStyleTag({path:path.join(publicRoot,'css',name+'.css')});
    }
    await page.addScriptTag({content:PREVIEW_SOURCE});
    const src = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 1600;
      canvas.height = 900;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#289571';
      context.fillRect(0,0,1600,900);
      for (const name of ['first','second']) {
        const img = document.createElement('img');
        img.className = 'pending-image-thumb';
        img.dataset.filename = name + '.jpg';
        img.src = canvas.toDataURL('image/jpeg');
        img.tabIndex = 0;
        img.alt = name;
        document.querySelector('.msg-images')!.append(img);
      }
      return document.querySelector('img')!.src;
    });
    return {page,src};
  }

  it('待发送图片支持键盘打开、滚轮缩放、拖动、复位和同组翻页', async () => {
    const {page} = await picturePage();
    const thumb = page.locator('.pending-image-thumb').first();
    await thumb.press('Enter');
    const full = page.locator('.image-preview-full');
    await full.waitFor();
    const initial = (await full.boundingBox())!;
    await page.mouse.move(530,320);
    await page.mouse.wheel(0,-500);
    await expect.poll(async () => (await full.boundingBox())!.width).toBeGreaterThan(initial.width);
    await full.dblclick();
    expect((await full.boundingBox())!.width).toBe(initial.width);
    await page.locator('.image-zoom-percent').click();
    expect((await full.boundingBox())!.width).toBe(1600);
    const left = (await full.boundingBox())!.x;
    await page.mouse.move(500,310);
    await page.mouse.down();
    await page.mouse.move(580,310,{steps:5});
    await page.mouse.up();
    expect((await full.boundingBox())!.x).toBeGreaterThan(left);
    await page.keyboard.press('ArrowRight');
    expect(await full.getAttribute('alt')).toBe('second');
    expect((await full.boundingBox())!.width).toBe(initial.width);
    await page.keyboard.press('Escape');
    expect(await thumb.evaluate(el => el === document.activeElement)).toBe(true);
  });

  it('缩略图和预览使用同一右键菜单，复制原尺寸、下载原文件、逐层退出', async () => {
    const {page,src} = await picturePage();
    const thumb = page.locator('.pending-image-thumb').first();
    await thumb.click({button:'right'});
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem',{name:'下载图片'}).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('first.jpg');
    expect(readFileSync(await file.path())).toEqual(Buffer.from(src.split(',')[1],'base64'));
    await thumb.click();
    const full = page.locator('.image-preview-full');
    await full.click({button:'right'});
    await page.getByRole('menuitem',{name:'复制图片'}).click();
    await page.getByText('图片已复制').waitFor();
    expect(await page.evaluate(async () => {
      const [entry] = await navigator.clipboard.read();
      const bitmap = await createImageBitmap(await entry.getType('image/png'));
      return [bitmap.width,bitmap.height];
    })).toEqual([1600,900]);
    await full.click({button:'right'});
    await page.keyboard.press('Escape');
    expect(await page.locator('.image-action-menu').count()).toBe(0);
    expect(await full.isVisible()).toBe(true);
    await page.keyboard.press('Escape');
    expect(await full.count()).toBe(0);
  });

  it('入口会加载预览模块，样式支持全图遮罩', () => {
    expect(MAIN_SOURCE).toContain("import './chat-image-preview.ts'");
    expect(CHAT_CSS).toContain('.image-preview-overlay');
    expect(PREVIEW_SOURCE).toContain('msg-image-thumb');
    expect(PREVIEW_SOURCE).toContain('image-preview-frame');
    expect(CHAT_CSS).toContain('.image-preview-frame');
  });

  it('点击气泡缩略图会展开全图，再点遮罩关闭', async () => {
    const page = await browser.newPage();
    openPages.add(page);
    await page.setContent(
      '<div class="message user"><div class="msg-images"><img class="msg-image-thumb" src="' + PNG + '" alt="图片 1"></div></div>',
    );
    await page.addScriptTag({ content: PREVIEW_SOURCE });
    await page.click('.msg-image-thumb');
    await page.waitForSelector('.image-preview-overlay');
    const opened = await page.evaluate(() => {
      const full = document.querySelector('.image-preview-full') as HTMLImageElement | null;
      return {
        hasOverlay: !!document.querySelector('.image-preview-overlay'),
        src: full ? full.getAttribute('src') : '',
      };
    });
    expect(opened.hasOverlay).toBe(true);
    expect(opened.src).toContain('data:image/png');

    await page.click('.image-preview-overlay', { position: { x: 2, y: 2 } });
    await page.waitForFunction(() => !document.querySelector('.image-preview-overlay'));
    await page.close();
  });

  it('关闭按钮贴在图片右上角', async () => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    openPages.add(page);
    await page.setContent('<!doctype html><html class="ice-window-chrome"><body><header class="window-caption"></header></body></html>');
    for (const name of ['tokens', 'chat', 'modal', 'window-chrome']) {
      await page.addStyleTag({ path: path.join(publicRoot, 'css', name + '.css') });
    }
    await page.addScriptTag({ content: PREVIEW_SOURCE });
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 900;
      canvas.height = 900;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#3a6ea5';
        ctx.fillRect(0, 0, 900, 560);
      }
      (window as unknown as { ChatImagePreview: { open: (src: string, alt: string) => void } })
        .ChatImagePreview.open(canvas.toDataURL('image/png'), 'preview');
    });
    await page.waitForFunction(() => {
      const img = document.querySelector('.image-preview-full') as HTMLImageElement | null;
      return !!img && img.complete && img.naturalWidth > 0;
    });
    const box = await page.evaluate(() => {
      const img = document.querySelector('.image-preview-full') as HTMLElement;
      const close = document.querySelector('.image-preview-close') as HTMLElement;
      const image = img.getBoundingClientRect();
      const button = close.getBoundingClientRect();
      const overlay = document.querySelector('.image-preview-overlay')!.getBoundingClientRect();
      return {
        captionBottom: document.querySelector('.window-caption')!.getBoundingClientRect().bottom,
        overlayTop: overlay.top,
        overlayBottom: overlay.bottom,
        imageTop: image.top,
        imageRight: image.right,
        imageWidth: image.width,
        imageHeight: image.height,
        buttonTop: button.top,
        buttonRight: button.right,
        buttonBottom: button.bottom,
        viewportHeight: window.innerHeight,
      };
    });
    expect(box.overlayTop).toBe(box.captionBottom);
    expect(box.overlayBottom).toBe(box.viewportHeight);
    expect(box.imageHeight).toBe(box.viewportHeight - box.overlayTop - 160);
    expect(box.imageWidth).toBeLessThanOrEqual(1200 * 0.8 + 1);
    // 按钮悬在图片右上角外侧（right: -26px）：右缘比图片右缘外伸 26px，底部与图片顶缘齐平
    expect(box.buttonBottom).toBeLessThanOrEqual(box.imageTop);
    expect(box.imageTop - box.buttonBottom).toBeLessThanOrEqual(20);
    expect(box.buttonRight - box.imageRight).toBeGreaterThanOrEqual(24);
    expect(box.buttonRight - box.imageRight).toBeLessThanOrEqual(28);
    await page.close();
  });
});
