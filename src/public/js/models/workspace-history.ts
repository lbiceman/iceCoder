import type { ViewPosition, WorkspaceTool } from '../workspace-types.ts';
import { previewAddress } from './preview-url.ts';

export { fileQuery } from './source-location.ts';

export interface SavedTab {
  tool: Exclude<WorkspaceTool, 'terminal'>;
  file?: string;
  address?: string;
  position?: ViewPosition;
  lastUsed?: number;
}

interface SavedDock { visible: boolean; tabs: SavedTab[]; selected: number }

// Window-local, bounded, and never written to disk. Save neither buffers nor shell state.
const sessions = new Map<string, SavedDock>();
export function rememberDock(key: string, visible: boolean, items: SavedTab[], selected: number) {
  sessions.delete(key);
  if (!items.length) return;
  const start = Math.max(0, Math.min(selected - 12, items.length - 24));
  sessions.set(key, { visible, tabs: items.slice(start, start + 24), selected: Math.max(0, selected - start) });
  if (sessions.size > 32) sessions.delete(sessions.keys().next().value);
}
export function takeDock(key: string) {
  const snapshot = sessions.get(key);
  sessions.delete(key);
  return snapshot;
}
export function restorableAddress(raw?: string) {
  if (!raw) return;
  const url = previewAddress(raw);
  if (!url || url.href !== raw) return;
  return url.origin + url.pathname;
}
