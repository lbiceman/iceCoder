import type { ActivityTool } from './tool-activity.ts';

export interface Chapter {
  messageId?: string;
  live?: boolean;
  preview?: string;
  status?: string;
  goal?: string;
  filesChangedCount?: number;
  testVerdict?: string;
  rounds?: { tools: ActivityTool[] }[];
}

export function chapterKey(chapter?: Chapter) {
  return chapter?.messageId || (chapter?.live ? '__live__' : '');
}

/** Keep the active checkpoint in view while browsing older tool runs. */
export function createChapterDirectory() {
  const initialLimit = 30;
  let limit = initialLimit;
  let key = '';
  let pinned = false;

  function selected<T extends Chapter>(all: T[]) {
    return (key && all.find(item => chapterKey(item) === key)) || all[all.length - 1] || null;
  }

  function select(all: Chapter[], id: string, oneBasedIndex?: string | null) {
    // A stale row must never pick a different checkpoint by a reused index.
    const index = Number(oneBasedIndex) - 1;
    const item = id ? all.find(ch => ch.messageId === id) : all[index];
    if (!item) return false;
    key = chapterKey(item);
    pinned = key !== chapterKey(all[all.length - 1]);
    return true;
  }

  function rows<T extends Chapter>(all: T[]) {
    const current = selected(all);
    const start = Math.max(0, all.length - limit);
    const visible = all.slice(start).map((chapter, i) => ({ chapter, index: start + i }));
    // A deep link should not materialize the entire intervening history.
    if (current && start && !visible.some(row => row.chapter === current)) {
      visible.unshift({ chapter: current, index: all.indexOf(current) });
    }
    return { visible, current };
  }

  return {
    get key() { return key; },
    get pinned() { return pinned; },
    selected, select, rows,
    more() { limit += 8; },
    follow(latest: string) {
      pinned = false;
      key = latest;
    },
    adopt(previous: string, id: string) {
      if (key && (key === previous || key === '__live__')) key = id;
    },
    reset() {
      limit = initialLimit;
      pinned = false;
      key = '';
    },
  };
}
