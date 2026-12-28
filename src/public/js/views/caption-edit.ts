import { t } from '../i18n.ts';
import { keys } from '../models/shortcut-keys.ts';
import type { EditCommand } from '../types/globals.d.ts';

export type CaptionItem = [label: string, run: () => unknown, key?: string, disabled?: boolean] | null;

// xterm 的选区在滚动缓冲区里，隐藏的 textarea 只接收输入。
export const terminalSelections = new WeakMap<HTMLElement, { hasSelection(): boolean; selectAll(): void }>();

export function editItems(target: HTMLElement): CaptionItem[] {
  const terminal = terminalSelections.get(target);
  const field = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
  const selected = () => field ? target.selectionStart !== target.selectionEnd : window.getSelection()?.isCollapsed === false;
  const writable = target.matches(':read-write') && !terminal;
  const copyable = field && target.type === 'password' ? false : selected();

  function run(command: EditCommand) {
    return () => {
      if (!target.isConnected || !target.getClientRects().length) return;
      if (target !== document.activeElement) target.focus({ preventScroll: true });
      if (terminal && command === 'selectAll') return terminal.selectAll();
      if ((command === 'delete' || command === 'cut') && !selected()) return;
      window.iceDesktop?.windowEdit?.(command);
    };
  }

  const edit = keys.edit;
  return [
    [t('window.undo'), run('undo'), edit.undo, !writable || !document.queryCommandEnabled('undo')],
    [t('window.redo'), run('redo'), edit.redo, !writable || !document.queryCommandEnabled('redo')],
    null,
    [t('window.cut'), run('cut'), edit.cut, !writable || !copyable],
    [t('window.copy'), run('copy'), edit.copy, !(terminal?.hasSelection() ?? copyable)],
    [t('window.paste'), run('paste'), edit.paste, !writable && !terminal],
    [t('common.delete'), run('delete'), edit.delete, !writable || !selected()],
    null,
    [t('window.selectAll'), run('selectAll'), edit.selectAll],
  ];
}
