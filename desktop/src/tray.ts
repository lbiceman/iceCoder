/**
 * tray.ts — 系统托盘
 */
import { Tray, Menu, nativeImage, BrowserWindow } from 'electron';
import path from 'node:path';

export interface TrayCallbacks {
  showMain: () => void;
  quit: () => void;
}

function resolveTrayIcon(): Electron.NativeImage {
  const assetsDir = path.join(__dirname, '..', 'assets');
  const candidates =
    process.platform === 'win32'
      ? ['icon.ico', 'icon.png']
      : ['icon.png', 'icon.ico'];
  for (const name of candidates) {
    const image = nativeImage.createFromPath(path.join(assetsDir, name));
    if (!image.isEmpty()) {
      const traySize = process.platform === 'win32' ? 16 : 22;
      const { width } = image.getSize();
      return width === traySize
        ? image
        : image.resize({ width: traySize, height: traySize, quality: 'best' });
    }
  }
  return nativeImage.createEmpty();
}

export function createTrayMenu(cb: TrayCallbacks, english: boolean): Menu {
  return Menu.buildFromTemplate([
    {
      id: 'show',
      label: english ? 'Show iceCoder' : '显示主窗口',
      click: () => cb.showMain(),
    },
    { type: 'separator' },
    {
      id: 'quit',
      label: english ? 'Quit' : '退出',
      click: () => cb.quit(),
    },
  ]);
}

export function buildTray(cb: TrayCallbacks) {
  const icon = resolveTrayIcon();
  if (icon.isEmpty()) throw new Error('Missing tray icon');
  const tray = new Tray(icon);
  let english = false;
  try {
    tray.setToolTip('iceCoder');
    tray.setContextMenu(createTrayMenu(cb, english));
    tray.on('click', cb.showMain);
    tray.on('double-click', cb.showMain);
  } catch (error) {
    tray.destroy();
    throw error;
  }
  return {
    tray,
    setEnglish(next: boolean) {
      if (next === english || tray.isDestroyed()) return;
      tray.setContextMenu(createTrayMenu(cb, next));
      english = next;
    },
  };
}

export function bindCloseToTray(win: BrowserWindow, quitting: () => boolean, hasTray: () => boolean) {
  win.on('close', event => {
    if (quitting()) return;
    event.preventDefault();
    // If the system tray could not be created, keep a way back via the taskbar.
    if (hasTray()) win.hide();
    else win.minimize();
  });
}

export function restoreMainWindow(win: BrowserWindow) {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}
