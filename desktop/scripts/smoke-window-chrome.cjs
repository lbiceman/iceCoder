/**
 * Windows 原生回归。先构建 Web 和 desktop，再运行 npm --prefix desktop run smoke:window-chrome。
 * 普通浏览器点击会绕过 WM_NCHITTEST，无法发现启动页遗留的拖动区域。
 */
const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { mainWindowChromeFields, loadStartupDocument } = require('../dist/window-chrome');
const { hwndFromNativeHandle, installThinWindowResizeBorder } = require('../dist/win32-resize-border');
const { HTCLIENT } = require('../dist/window-resize-hit');
const { IPC } = require('../dist/constants');
const { bindCloseToTray, buildTray, createTrayMenu, restoreMainWindow } = require('../dist/tray');

const HTCAPTION = 2;
const WM_NCHITTEST = 0x0084;
function nativeHitTest(win) {
  const user32 = require('koffi').load('user32.dll');
  const toScreen = user32.func('int __stdcall ClientToScreen(uintptr_t hwnd, _Inout_ uint8_t *point)');
  const send = user32.func('intptr_t __stdcall SendMessageW(uintptr_t hwnd, uint32_t msg, uintptr_t wp, intptr_t lp)');
  const hwnd = hwndFromNativeHandle(win.getNativeWindowHandle());
  return (x, y) => {
    const point = Buffer.alloc(8);
    point.writeInt32LE(Math.round(x));
    point.writeInt32LE(Math.round(y), 4);
    assert(toScreen(hwnd, point));
    const pos = (point.readInt32LE(4) << 16) | (point.readInt32LE(0) & 0xffff);
    return Number(send(hwnd, WM_NCHITTEST, 0, pos));
  };
}

async function check(win, startup) {
  const hit = nativeHitTest(win);
  // Chromium 异步将布局后的拖动区交给原生窗口。
  let hits;
  for (let retry = 0; retry < 50; retry++) {
    await delay(60);
    const points = await win.webContents.executeJavaScript(`
      [...document.querySelectorAll('.caption-icon, .caption-menu > button, .window-caption-drag')].map(el => {
        const r = el.getBoundingClientRect();
        return [el.ariaLabel || el.textContent || 'middle', (r.x + r.width / 2) * devicePixelRatio, (r.y + r.height / 2) * devicePixelRatio];
      })
    `);
    hits = points.map(([label, x, y]) => [label, hit(x, y)]);
    if (hits.length >= (startup ? 1 : 8) && hits.every(([label, value]) => value === (label === 'middle' ? HTCAPTION : HTCLIENT))) {
      console.log('PASS', startup ? 'startup' : 'workbench', hits);
      return;
    }
  }
  assert.fail('Unexpected native hit regions ' + JSON.stringify(hits));
}

async function run() {
  if (process.platform !== 'win32') return console.log('SKIP Windows only');
  Menu.setApplicationMenu(null);
  const web = express();
  web.use('/api', (_req, res) => res.json({}));
  web.use(express.static(path.resolve(__dirname, '../../dist/public')));
  const server = web.listen(0, '127.0.0.1');
  const win = new BrowserWindow({
    ...mainWindowChromeFields(), width: 1120, height: 780, show: false,
    webPreferences: { preload: path.resolve(__dirname, '../dist/preload.js'), sandbox: false, partition: 'caption-test' },
  });
  ipcMain.handle(IPC.WINDOW_CHROME_STATE, () => ({ focused: true, maximized: false }));
  let quitting = false;
  const actions = {
    showMain: () => restoreMainWindow(win),
    quit: () => { quitting = true; win.close(); },
  };
  const {tray} = buildTray(actions);
  bindCloseToTray(win, () => quitting, () => !tray.isDestroyed());
  app.on('window-all-closed', () => {});
  installThinWindowResizeBorder(win);
  try {
    await loadStartupDocument(win, 'iceCoder');
    win.showInactive();
    await check(win, true);
    await win.loadURL('http://127.0.0.1:' + server.address().port);
    await check(win, false);
    win.setSize(960, 680);
    win.webContents.setZoomFactor(1.2);
    await check(win, false);
    const before = win.webContents.id;
    win.close();
    await delay(150);
    assert(!win.isDestroyed() && !win.isVisible());
    tray.emit('click');
    await delay(150);
    assert(win.isVisible() && win.webContents.id === before);
    win.close();
    await delay(150);
    const menu = createTrayMenu(actions, false);
    const quit = menu.getMenuItemById('quit');
    assert.equal(quit.label, '退出');
    quit.click();
    await delay(200);
    assert(quitting && win.isDestroyed());
    console.log('PASS close to tray, restore same renderer, quit from menu');
  } finally {
    server.close();
    tray.destroy();
    if (!win.isDestroyed()) win.destroy();
  }
}

app.whenReady().then(run).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
