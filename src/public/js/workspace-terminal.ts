import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { button, el, tr } from './review-ui.ts';
import { localOrigins } from './models/preview-url.ts';
import { action } from './views/preview-controls.ts';
import { attachReference } from './workspace-references.ts';
import type { TabHost, TabView } from './workspace-types.ts';

export function mountTerminal(host: TabHost): TabView {
  const bar = el('div', 'workspace-bar');
  const state = el('span', 'workspace-path');
  state.setAttribute('role', 'status');
  const surface = el('div', 'workspace-console');
  const term = new Terminal({
    fontFamily: 'Cascadia Mono, Consolas, monospace',
    fontSize: 13, lineHeight: 1.25, cursorBlink: true,
    scrollback: 5000, disableStdin: true,
    theme: { background:'#171a1e', foreground:'#e6e9ed', cursor:'#f0f3f6' },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  let socket: WebSocket;
  let ready = false;
  let disposed = false;
  let suggestion: URL | undefined;
  let scan: ReturnType<typeof setTimeout>;
  const preview = button('', () => { if (suggestion) host.openPreview(suggestion); }, 'workspace-open-app');
  preview.hidden = true;
  const retry = button(tr('重启终端', 'Restart'), () => {
    connect();
    term.focus();
  });
  const clear = button(tr('清屏', 'Clear'), () => { term.clear(); term.focus(); });
  const interrupt = button('Ctrl+C', () => { send({data:'\x03'}); term.focus(); });
  const quote = action('chat', tr('引用选中的终端输出', 'Attach selected terminal output'), () => {
    const selected = term.getSelection();
    if (selected) attachReference(host, tr('终端输出', 'Terminal output'), selected);
  });
  quote.onmousedown = event => event.preventDefault();
  quote.disabled = true;
  term.onSelectionChange(() => { quote.disabled = !term.hasSelection(); });
  bar.append(state, preview, quote, clear, interrupt, retry);
  host.page.append(bar, surface);
  term.open(surface);

  function send(packet: object) {
    if (ready && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(packet));
  }
  function resize() {
    if (surface.clientWidth && surface.clientHeight) fit.fit();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(surface);
  term.onData(data => send({ data }));
  term.onResize(({ cols, rows }) => send({ cols, rows }));
  // Read rendered rows so ANSI formatting and split PTY packets don't break links.
  term.onWriteParsed(() => {
    if (scan || disposed) return;
    scan = setTimeout(() => {
      scan = undefined;
      const buffer = term.buffer.active;
      const end = buffer.baseY + buffer.cursorY;
      let text = '';
      for (let n = Math.max(0, end - 20); n <= end; n++) {
        const line = buffer.getLine(n);
        if (line) text += (line.isWrapped ? '' : '\n') + line.translateToString(true);
      }
      const latest = localOrigins(text).at(-1);
      if (!latest || latest.href === suggestion?.href) return;
      suggestion = latest;
      preview.textContent = tr('预览', 'Preview') + ' ' + (latest.port || latest.hostname);
      preview.title = latest.origin;
      preview.hidden = false;
    }, 180);
  });

  function connect() {
    if (disposed || (socket && socket.readyState !== WebSocket.CLOSED)) return;
    if (socket) term.reset();
    suggestion = undefined;
    preview.hidden = true;
    ready = false;
    retry.hidden = true;
    interrupt.disabled = true;
    term.options.disableStdin = true;
    state.textContent = tr('连接本机终端…', 'Connecting to terminal…');
    const url = new URL('/api/workspace/terminal', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('sessionId', host.session);
    socket = new WebSocket(url);
    let end = '';
    socket.onmessage = event => {
      if (disposed) return;
      const packet = JSON.parse(event.data);
      if (packet.ready) {
        ready = true;
        term.options.disableStdin = false;
        interrupt.disabled = false;
        state.textContent = (packet.sandbox ? tr('沙箱', 'Sandbox') : tr('本机', 'Local')) + ' · ' + packet.cwd;
        state.title = packet.shell + ' · ' + packet.cwd;
        resize();
        send({ cols: term.cols, rows: term.rows });
      }
      if (packet.data) term.write(packet.data);
      if (packet.error) end = packet.error;
      if (packet.exitCode != null) end = tr('进程已退出，退出码 ', 'Exited with code ') + packet.exitCode;
    };
    socket.onclose = () => {
      if (disposed) return;
      end ||= ready ? tr('连接中断，未重放输入。', 'Disconnected. No input was replayed.')
        : tr('无法连接，请在本机打开工作区。', 'Unavailable. Open the workspace locally.');
      ready = false;
      term.options.disableStdin = true;
      interrupt.disabled = true;
      state.textContent = state.title = end;
      term.writeln('\r\n' + end);
      retry.hidden = false;
    };
  }
  connect();
  return {
    activate() {
      resize();
      if (surface.clientWidth) term.focus();
    },
    dispose() {
      disposed = true;
      clearTimeout(scan);
      observer.disconnect();
      socket?.close();
      term.dispose();
    },
  };
}
