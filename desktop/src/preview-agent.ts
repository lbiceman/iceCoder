import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { interactWithPage } from './preview-page';
import type { PreviewTab } from './web-preview';

interface Command {
  type: string;
  id: string;
  sessionId: string;
  action: string;
  url?: string;
  ref?: string;
  text?: string;
  direction?: string;
}

interface DispatchState {
  uncertain?: boolean;
  target?: string;
  version?: string;
}

export function bindPreviewAgent(child: ChildProcess, active: () => PreviewTab | undefined,
  open: (session: string, url: string) => string | undefined) {
  const running = new Map<string, AbortController>();
  async function run(request: Command, signal: AbortSignal, state: DispatchState) {
    const { sessionId, action } = request;
    if (!sessionId) throw new Error('Missing session.');
    if (action === 'open') {
      const previous = active();
      const url = open(sessionId, request.url || '');
      if (!url) throw new Error('Invalid or private application URL.');
      const selected = () => {
        const tab = active();
        return tab?.sessionId === sessionId &&
          (tab.view.webContents.getURL() === url || (tab !== previous && tab.requested === url));
      };
      const deadline = Date.now() + 3500;
      while (!selected() && Date.now() < deadline) await delay(40, undefined, { signal });
      if (!selected()) throw new Error('Open this chat in iceCoder first.');
    }
    const tab = active();
    if (!tab || tab.sessionId !== sessionId) throw new Error('No visible browser for this session. Open a page first.');
    const page = tab.view.webContents;
    function check() {
      signal.throwIfAborted();
      if (active() !== tab || page.isDestroyed()) throw new Error('The visible tab changed.');
    }
    if (action === 'network') return { requests: tab.requests.slice(-30) };
    if (action === 'console') return { console: tab.logs.slice(-30).map(line => ({ ...line, text: line.text.slice(0, 300) })) };
    const history = page.navigationHistory;
    if (action === 'back' || action === 'forward') {
      if (action === 'back' && history.canGoBack()) history.goBack();
      else if (action === 'forward' && history.canGoForward()) history.goForward();
      else throw new Error('No navigation history in that direction.');
    } else if (action === 'reload') page.reload();
    else if (!['open', 'snapshot', 'click', 'fill', 'submit', 'scroll', 'screenshot'].includes(action)) throw new Error('Unknown action.');

    if (['open', 'back', 'forward', 'reload'].includes(action)) await delay(80, undefined, { signal });
    const deadline = Date.now() + 12000;
    check();
    while (page.isLoadingMainFrame() && Date.now() < deadline) {
      await delay(80, undefined, { signal });
      check();
    }
    if (tab.failed || page.isLoadingMainFrame() || !/^https?:/.test(page.getURL())) {
      throw new Error('Page failed to load or is still loading. Check the console or try a new snapshot.');
    }
    if (action === 'screenshot') {
      const url = page.getURL();
      const shot = await page.capturePage(undefined, {stayHidden:true,stayAwake:true});
      check();
      if (page.getURL() !== url || shot.isEmpty()) throw new Error('Page changed or capture failed.');
      const size = shot.getSize();
      const image = Math.max(size.width, size.height) > 1280
        ? shot.resize(size.width >= size.height ? { width: 1280 } : { height: 1280 }) : shot;
      return { jpeg: image.toJPEG(78).toString('base64') };
    }
    const current = new URL(page.getURL());
    const step = ['open', 'back', 'forward', 'reload'].includes(action) ? 'snapshot' : action;
    tab.clicking = action === 'click';
    try {
      state.target = tab.identity;
      state.version = tab.revision;
      state.uncertain = step === 'submit' || step === 'click' || step === 'fill';
      const result = await interactWithPage(page, { ...request, action: step });
      if (result.error) {
        // Change handlers may have run even when the final field check failed.
        state.uncertain = result.uncertain === true;
        throw new Error(result.error);
      }
      check();
      state.uncertain = false;
      if (step === 'snapshot') {
        // Fresh refs change on every read. Compare visible content, not ref allocation.
        const labels = result.controls.map(({ tag, name }: {tag:string; name:string}) => [tag, name]);
        tab.revision = state.version = createHash('sha256')
          .update(JSON.stringify([current.origin, current.pathname, result.title, result.text, labels]))
          .digest('hex').slice(0, 24);
      }
      return { url: current.origin + current.pathname, ...result };
    } finally {
      tab.clicking = false;
    }
  }

  function receive(request: Command) {
    if (!request || typeof request.id !== 'string') return;
    if (request.type === 'ice:browser:cancel') return running.get(request.id)?.abort();
    if (request.type !== 'ice:browser' || running.has(request.id)) return;
    const dispatch: DispatchState = {};
    function reply(fields: { output?: string; error?: string }) {
      if (child.connected) child.send({ type: 'ice:browser:result', id: request.id, ...dispatch, ...fields }, () => {});
    }
    if (running.size) return reply({ error: 'The sidebar browser is busy. Wait for the previous action.' });
    const controller = new AbortController();
    running.set(request.id, controller);
    // An unresponsive renderer may never resolve an isolated-world call.
    // Cancellation must still release the queue for other tabs.
    const timer = setTimeout(() => controller.abort(), 17000);
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => {
        const tab = active();
        if (tab) tab.clicking = false;
        reject(new Error('Browser action interrupted. Check page state before retrying.'));
      }, { once: true });
    });
    void Promise.race([run(request, controller.signal, dispatch), cancelled]).then(
      result => reply({ output: JSON.stringify(result) }),
      error => reply({ error: String(error.message || error).slice(0, 300) }),
    ).finally(() => { clearTimeout(timer); running.delete(request.id); });
  }
  child.on('message', receive);
  return () => {
    child.off('message', receive);
    for (const controller of running.values()) controller.abort();
  };
}
