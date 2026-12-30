import type { EditCommand } from '../types/globals.d.ts';

// These labels are shared by the title bar, workspace and shortcut reference.
export function shortcutKeys(platform: string) {
  const mac = /Mac/.test(platform);
  const primary = (key: string) => (mac ? '⌘' : 'Ctrl+') + key;
  const shifted = (key: string) => (mac ? '⇧⌘' : 'Ctrl+Shift+') + key;
  const edit: Record<EditCommand, string> = {
    undo: primary('Z'), redo: mac ? shifted('Z') : primary('Y'),
    cut: primary('X'), copy: primary('C'), paste: primary('V'),
    delete: mac ? '⌫' : 'Del', selectAll: primary('A'),
  };
  return {
    mac, windows: /Win/.test(platform), edit,
    sidebar: primary('B'), search: primary('K'), tabs: shifted('K'), files: primary('P'), commands: shifted('P'),
    find: primary('F'), modifier: mac ? '⌘' : 'Ctrl', caller: mac ? '⌥←' : 'Alt+←',
    pasteTerminal: shifted('V'),
    // The terminal capture handler and SIGINT use Control even on macOS.
    terminal: 'Ctrl+`', interrupt: 'Ctrl+C',
  };
}

export const keys = shortcutKeys(navigator.platform);
