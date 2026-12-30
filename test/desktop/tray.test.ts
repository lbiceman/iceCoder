import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { bindCloseToTray, buildTray, restoreMainWindow } from '../../desktop/src/tray.js';
import { nativeImage, Tray } from './electron-stub.js';

describe('桌面托盘', () => {
  it('托盘图标和中英文菜单都能恢复主窗，只有退出菜单触发关闭', () => {
    const icon = vi.spyOn(nativeImage, 'createFromPath').mockReturnValue({
      isEmpty: () => false, getSize: () => ({width:16,height:16}), resize: () => ({isEmpty: () => false}),
    });
    try {
      const showMain = vi.fn();
      const quit = vi.fn();
      const control = buildTray({showMain,quit});
      const tray = control.tray as unknown as Tray;
      expect(tray).toBeInstanceOf(Tray);
      tray.emit('click');
      tray.emit('double-click');
      tray.menu.find(item => item.id === 'show')!.click!();
      expect(showMain).toHaveBeenCalledTimes(3);
      expect(quit).not.toHaveBeenCalled();
      expect(tray.menu.at(-1)?.label).toBe('退出');
      control.setEnglish(true);
      expect(tray.menu.at(-1)?.label).toBe('Quit');
      tray.menu.at(-1)!.click!();
      expect(quit).toHaveBeenCalledOnce();
    } finally { icon.mockRestore(); }
  });

  it('关闭后保留原窗口，托盘不可用时退回任务栏，明确退出时放行', () => {
    const win = Object.assign(new EventEmitter(), {
      hide:vi.fn(), minimize:vi.fn(), isMinimized:()=>true, isVisible:()=>false,
      isDestroyed:()=>false, show:vi.fn(), focus:vi.fn(), restore:vi.fn(),
    });
    const event = {preventDefault:vi.fn()};
    let tray = true;
    let quitting = false;
    bindCloseToTray(win as never, () => quitting, () => tray);
    win.emit('close',event);
    expect(win.hide).toHaveBeenCalledOnce();
    restoreMainWindow(win as never);
    for (const action of [win.restore,win.show,win.focus]) expect(action).toHaveBeenCalledOnce();
    tray = false;
    win.emit('close',event);
    expect(win.minimize).toHaveBeenCalledOnce();
    quitting = true;
    win.emit('close',event);
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    expect(win.hide).toHaveBeenCalledOnce();
  });
});
