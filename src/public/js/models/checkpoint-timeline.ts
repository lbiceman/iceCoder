interface Checkpoint {
  messageId: string;
  isCursor: boolean;
  isRestoredCursor: boolean;
  userMessageTime: number | null;
  createdAt: string;
  preview: string;
}

interface ChangedFile {
  path: string;
  op: string;
  ts: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function changedFiles(files: unknown): ChangedFile[] {
  if (!Array.isArray(files)) return [];
  const output: ChangedFile[] = [];
  for (const file of files) {
    if (!record(file) || typeof file.path !== 'string') continue;
    const path = file.path.trim().split(/\r?\n/)[0].replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    if (path) output.push({
      path,
      op: typeof file.op === 'string' && file.op ? file.op : '修改',
      ts: typeof file.ts === 'number' ? file.ts : 0,
    });
  }
  return output;
}

function timelineState(files: ChangedFile[] = []) {
  return {
    ids: new Set<string>(),
    entries: [] as Checkpoint[],
    cursorMessageId: '',
    cursorRestored: false,
    files,
  };
}

function parseTimeline(payload: unknown) {
  if (!record(payload) || !Array.isArray(payload.entries)) return null;
  const state = timelineState(changedFiles(payload.changedFiles));
  state.cursorMessageId = typeof payload.cursorMessageId === 'string' ? payload.cursorMessageId : '';
  state.cursorRestored = !!payload.cursorRestored;
  for (const item of payload.entries) {
    if (!record(item) || typeof item.messageId !== 'string' || !item.messageId) continue;
    const { messageId } = item;
    state.ids.add(messageId);
    if (item.isCursor) state.cursorMessageId = messageId;
    if (item.isRestoredCursor) state.cursorRestored = true;
    state.entries.push({
      messageId,
      userMessageTime: typeof item.userMessageTime === 'number' ? item.userMessageTime : null,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
      preview: typeof item.preview === 'string' ? item.preview : '',
      isCursor: !!item.isCursor,
      isRestoredCursor: !!item.isRestoredCursor,
    });
  }
  return state;
}

interface TimelineCallbacks {
  activeSession: () => string;
  request: (url: string, init: RequestInit) => Promise<Response>;
  onChange: () => void;
  onReset?: () => void;
  onError: (where: string, error: unknown) => void;
}

type Resource = 'checkpoints' | 'summary' | 'detail' | 'diff';

// 同一面板的四种请求独立更新。切会话、回滚时即使 fetch 不支持取消，旧响应也会失效。
export function createCheckpointTimeline({ activeSession, request, onChange, onReset, onError }: TimelineCallbacks) {
  let session = '';
  let current = timelineState();
  const pending = new Map<Resource, { url: string; controller?: AbortController }>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancelTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function reset(keepFiles = false) {
    cancelTimer();
    for (const item of pending.values()) item.controller?.abort();
    pending.clear();
    const sid = activeSession();
    current = timelineState(keepFiles && session === sid ? current.files : []);
    session = sid;
    onReset?.();
  }

  function state() {
    if (session !== activeSession()) reset();
    return current;
  }

  async function load<T = unknown>(resource: Resource, url: string, apply: (payload: T | null) => void) {
    state();
    const sid = session;
    const previous = pending.get(resource);
    if (resource === 'detail' && previous?.url === url) return;
    previous?.controller?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
    const item = { url, controller };
    pending.set(resource, item);
    const valid = () => pending.get(resource) === item && sid === activeSession();
    try {
      const response = await request(url, {
        credentials: 'same-origin', cache: 'no-store', signal: controller?.signal,
      });
      if (!valid()) return;
      const payload = response?.ok ? await response.json() : null;
      if (valid()) apply(payload as T);
    } catch (error) {
      if (valid()) {
        onError(resource, error);
        if (resource === 'diff') apply(null);
      }
    } finally {
      if (pending.get(resource) === item) pending.delete(resource);
    }
  }

  function refresh() {
    cancelTimer();
    const sid = activeSession();
    return load('checkpoints', '/api/sessions/' + encodeURIComponent(sid) + '/checkpoints', payload => {
      // 请求失败不等于空时间轴，保留当前会话最近一次有效快照。
      const next = parseTimeline(payload);
      if (!next) return;
      current = next;
      onChange();
    });
  }

  function schedule() {
    cancelTimer();
    const sid = activeSession();
    timer = setTimeout(() => {
      timer = undefined;
      if (sid === activeSession()) void refresh();
    }, 400);
  }

  return {
    state, refresh, schedule, reset, load,
    hasSnapshotCheckpoint: (id: string) => !!id && state().ids.has(id),
    getSnapshotCheckpointEntries: () => state().entries.map(entry => ({ ...entry })),
    getSnapshotCursorMessageId: () => state().cursorMessageId,
    isSnapshotCursorRestored: () => state().cursorRestored,
    isSnapshotCursorMessage: (id: string) => !!id && id === state().cursorMessageId,
    isSnapshotRestoreHidden: (id: string) => !!id && id === state().cursorMessageId && state().cursorRestored,
  };
}
