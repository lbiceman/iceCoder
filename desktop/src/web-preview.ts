import { randomBytes } from 'node:crypto';
import { type BrowserWindow, session, shell, WebContentsView } from 'electron';
import type { ChildProcess } from 'node:child_process';
import { IPC } from './constants';
import { bindPreviewAgent } from './preview-agent';

export interface PreviewTab {
  view: WebContentsView;
  readonly identity: string;
  revision?: string;
  requests: { method: string; origin: string; type: string; status: number | string }[];
  sessionId: string;
  requested: string;
  failed: boolean;
  clicking?: boolean;
  logs: { level: string; text: string }[];
}

function local(url: URL) {
  return /^(?:.*\.)?localhost$|^127\.|^0\.0\.0\.0$|^\[::(?:1|ffff:.*)?\]$/.test(url.hostname.replace(/\.+$/, ''));
}

export function previewURL(raw: unknown, app: URL) {
  if (typeof raw !== 'string' || !/^https?:\/\/[^/]/i.test(raw) || /[\s\\\x00-\x1f]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.port === '0' ||
        (url.port === app.port && (url.hostname === app.hostname || local(url)))) return;
    return url.href;
  } catch { return; }
}

export function bindWebPreviews(win: BrowserWindow, appURL: string, child?: ChildProcess) {
  const host = win.webContents;
  const app = new URL(appURL);
  const views = new Map<number, PreviewTab>();
  let active: PreviewTab | undefined;
  const valid = (raw: unknown) => previewURL(raw, app);
  function requestOpen(sessionId: string, raw: string) {
    const url = valid(raw);
    if (url && !host.isDestroyed()) host.send(IPC.WEB_PREVIEW_OPEN, sessionId, url);
    return url;
  }
  const release = child && bindPreviewAgent(child, () => active, requestOpen);

  // No app preload, cookies or permissions in guest web contents. Keep each
  // chat's web storage in a separate, non-persistent Chromium partition.
  const partitions = new Map<string, Electron.Session>();
  function partition(sessionId: string) {
    const existing = partitions.get(sessionId);
    if (existing) return existing;
    const isolated = session.fromPartition('web-preview-' + host.id + '-' + partitions.size);
    partitions.set(sessionId, isolated);
    isolated.setPermissionCheckHandler(() => false);
    isolated.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
    isolated.on('will-download', event => event.preventDefault());
    isolated.webRequest.onBeforeRequest(({ url, resourceType, webContents }, respond) => {
      if (resourceType === 'mainFrame') return respond({ cancel: !valid(url) });
      if (!/^(?:https?|wss?):/i.test(url)) return respond({});
      const dest = new URL(url);
      const source = webContents?.getURL();
      respond({ cancel: local(dest) && (dest.port === app.port || !source || !local(new URL(source))) });
    });
    // Do not expose request bodies, paths, query strings, cookies or headers.
    const record = (event: { webContentsId?: number; method: string; url: string; resourceType: string },
      status: number | string) => {
      const tab = [...views.values()].find(t => t.view.webContents.id === event.webContentsId);
      if (!tab || !/^https?:/i.test(event.url)) return;
      tab.requests.push({ method: event.method, origin: new URL(event.url).origin, type: event.resourceType, status });
      if (tab.requests.length > 40) tab.requests.shift();
    };
    isolated.webRequest.onCompleted(event => record(event, event.statusCode));
    isolated.webRequest.onErrorOccurred(event => record(event, event.error));
    return isolated;
  }

  function close(id: number) {
    const tab = views.get(id);
    if (!tab) return;
    if (active === tab) active = undefined;
    views.delete(id);
    if (!win.isDestroyed()) win.contentView.removeChildView(tab.view);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
  }
  function closeAll() {
    for (const id of views.keys()) close(id);
  }
  host.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) closeAll();
  });
  host.on('render-process-gone', closeAll);
  win.once('closed', () => { release?.(); closeAll(); });

  function navigate(tab: PreviewTab, url: string) {
    tab.requested = url;
    // did-fail-load reports real errors. Superseded requests may reject with ERR_ABORTED.
    void tab.view.webContents.loadURL(url).catch(() => {});
  }
  function open(id: number, sessionId: string, url: string) {
    const view = new WebContentsView({ webPreferences: {
      session: partition(sessionId), sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, disableDialogs: true, webviewTag: false,
    } });
    const tab: PreviewTab = { sessionId, view, requested: url, failed: false, logs: [],
      identity: randomBytes(12).toString('hex'), requests: [] };
    views.set(id, tab);
    view.setVisible(false);
    win.contentView.addChildView(view);
    const page = view.webContents;
    const history = page.navigationHistory;
    function send(state: object) {
      if (views.get(id) === tab && !host.isDestroyed()) host.send(IPC.WEB_PREVIEW_STATE, id, state);
    }
    function update() {
      if (page.isDestroyed()) return;
      send({ url: valid(page.getURL()), busy: !tab.failed && page.isLoadingMainFrame(), failed: tab.failed,
        back: history.canGoBack(), forward: history.canGoForward() });
    }
    const blocked = (next: string) => !valid(next) ||
      (local(new URL(next)) && !local(new URL(page.getURL() || tab.requested)));
    page.setWindowOpenHandler(details => {
      if (active === tab && !blocked(details.url) && (tab.clicking || page.isFocused())) {
        requestOpen(sessionId, details.url);
      }
      return { action: 'deny' };
    });
    page.on('will-navigate', event => { if (blocked(event.url)) event.preventDefault(); });
    page.on('will-redirect', event => { if (event.isMainFrame && blocked(event.url)) event.preventDefault(); });
    page.on('did-start-navigation', event => {
      if (!event.isMainFrame || event.isSameDocument) return;
      // Match the original request even when an HTTP redirect commits before
      // the agent receives the selected tab. The toolbar uses the final URL.
      tab.requested = event.url;
      tab.failed = false;
      tab.logs.length = 0;
      tab.requests.length = 0;
      tab.revision = undefined;
      send({ reset: true, busy: true });
    });
    page.on('did-navigate', update);
    page.on('did-navigate-in-page', (_event, _href, main) => { if (main) update(); });
    page.on('did-stop-loading', update);
    page.on('did-fail-load', (_event, code, _reason, _url, main) => {
      if (main && code !== -3) { tab.failed = true; update(); }
    });
    page.on('render-process-gone', () => { tab.failed = true; update(); });

    let flush: ReturnType<typeof setTimeout> | undefined;
    page.on('console-message', (_event, level, message, line, source) => {
      const file = source.split(/[?#]/, 1)[0].split('/').pop()?.slice(-80);
      const text = message.slice(0, 1024) + (file && line ? '  (' + file + ':' + line + ')' : '');
      tab.logs.push({ level: ['debug', 'info', 'warn', 'error'][level] || 'info', text });
      if (tab.logs.length > 100) tab.logs.shift();
      if (!flush) flush = setTimeout(() => { flush = undefined; send({ logs: tab.logs }); }, 100);
    });
    page.once('destroyed', () => clearTimeout(flush));
    navigate(tab, url);
  }

  host.ipc.on(IPC.WEB_PREVIEW, (event, id: number, action: string, value) => {
    if (!event.senderFrame || event.senderFrame !== host.mainFrame || !event.senderFrame.url.startsWith(app.origin + '/') ||
        !Number.isSafeInteger(id) || id < 0) return;
    if (action === 'external') {
      const url = valid(value);
      if (url) void shell.openExternal(url).catch(() => {});
      return;
    }
    if (action === 'open') {
      const url = valid(value?.url);
      if (!url || views.has(id) || typeof value.sessionId !== 'string' || !value.sessionId) return;
      open(id, value.sessionId, url);
      return;
    }
    const tab = views.get(id);
    if (!tab) return;
    if (action === 'close') return close(id);
    const view = tab.view;
    if (action === 'bounds') {
      if (!value || ![value.x, value.y, value.width, value.height].every(Number.isFinite) ||
          value.width <= 0 || value.height <= 0) {
        if (active === tab) active = undefined;
        return view.setVisible(false);
      }
      const zoom = host.getZoomFactor();
      const { width, height } = win.getContentBounds();
      const x = Math.max(0, Math.round(value.x * zoom));
      const y = Math.max(0, Math.round(value.y * zoom));
      if (x >= width || y >= height) {
        if (active === tab) active = undefined;
        return view.setVisible(false);
      }
      if (active && active !== tab) active.view.setVisible(false);
      active = tab;
      view.setBounds({ x, y, width: Math.min(width - x, Math.round(value.width * zoom)),
        height: Math.min(height - y, Math.round(value.height * zoom)) });
      view.setVisible(true);
      return;
    }
    const page = view.webContents;
    const history = page.navigationHistory;
    if (action === 'navigate') {
      const url = valid(value);
      if (url) navigate(tab, url);
    }
    if (action === 'back' && history.canGoBack()) history.goBack();
    if (action === 'forward' && history.canGoForward()) history.goForward();
    if (action === 'reload') page.reload();
    if (action === 'stop') page.stop();
    if (action === 'clear') { tab.logs.length = 0; host.send(IPC.WEB_PREVIEW_STATE, id, { reset: true }); }
  });
}
