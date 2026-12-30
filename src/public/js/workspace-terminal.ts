import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { button, el, tr } from './review-ui.ts';
import { openProject } from './review-actions.ts';
import { localOrigins, workspaceAddress } from './models/preview-url.ts';
import { terminalLinks } from './models/terminal-links.ts';
import { action } from './views/preview-controls.ts';
import { singleTabActions } from './views/workspace-tabs.ts';
import { terminalSelections } from './views/caption-edit.ts';
import { attachReference } from './workspace-references.ts';
import type { TabHost, TabView } from './workspace-types.ts';

export function mountTerminal(host: TabHost): TabView {
  const bar = el('div', 'workspace-bar');
  const state = el('span', 'workspace-path');
  state.setAttribute('role', 'status');
  const notice = el('div', 'workspace-terminal-notice');
  notice.setAttribute('role', 'status');
  const reason = el('span');
  const project = button(tr('打开项目', 'Open project'), () => {
    void openProject().catch(error => window.alert(error.message));
  });
  project.title = tr('选择项目并创建新会话', 'Choose a project and create a new session');
  notice.append(reason, project);
  const surface = el('div', 'workspace-console');
  function openLink(href: string) {
    const url = workspaceAddress(href);
    if (url) host.openPreview(url);
  }
  const term = new Terminal({
    linkHandler: { activate: (_event, href) => openLink(href) },
    fontFamily: 'Cascadia Mono, Consolas, monospace',
    fontSize: 13, lineHeight: 1.25, cursorBlink: true,
    scrollback: 5000, scrollOnUserInput: true,
    // Keep ANSI directory, branch and change colors readable on the dark surface.
    theme: {
      background:'#171a1e', foreground:'#e6e9ed', cursor:'#f0f3f6',
      red:'#ff8585', green:'#82d6a5', yellow:'#edc579',
      blue:'#83b7ff', magenta:'#cf9af1', cyan:'#71d7df',
      brightRed:'#ffa09a', brightGreen:'#9ae8b7', brightYellow:'#ffda90',
      brightBlue:'#a1caff', brightMagenta:'#dfafff', brightCyan:'#94e9ed',
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  let socket: WebSocket;
  let reconnect: ReturnType<typeof setTimeout>;
  let ready = false;
  // Scope type-ahead to the current connection, never replay it on restart.
  let pendingInput = '';
  let focusFrame = 0;
  let resizeTimer: ReturnType<typeof setTimeout>;
  let sentCols = 0;
  let sentRows = 0;
  let gitBash = false;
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
  const interrupt = button('Ctrl+C', () => { writeInput('\x03'); term.focus(); });
  const quote = action('chat', tr('引用选中的终端输出', 'Attach selected terminal output'), () => {
    const selected = term.getSelection();
    if (selected) attachReference(host, tr('终端输出', 'Terminal output'), selected);
  });
  quote.onmousedown = event => event.preventDefault();
  quote.disabled = true;
  term.onSelectionChange(() => { quote.disabled = !term.hasSelection(); });
  bar.classList.add('workspace-terminal-bar');
  bar.append(state, preview, quote, clear, interrupt, retry, singleTabActions('terminal',host));
  host.page.append(bar, notice, surface);
  term.open(surface);
  term.registerLinkProvider(terminalLinks(() => term.buffer.active, openLink));
  if (term.textarea) {
    term.textarea.ariaLabel = tr('终端输入', 'Terminal input');
    terminalSelections.set(term.textarea, term);
  }
  surface.addEventListener('mousedown', event => {
    if (event.target === surface) {
      event.preventDefault();
      term.focus();
    }
  });
  surface.addEventListener('keydown', event => event.stopPropagation());
  term.attachCustomKeyEventHandler(event => {
    if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.isComposing) return true;
    const key = event.key.toLowerCase();
    // Let the browser deliver native copy/paste events to xterm. Without a
    // selection, Ctrl+C must reach the foreground process as SIGINT.
    if (key === 'c' && term.hasSelection()) return false;
    if (key === 'v' && !event.shiftKey) return false;
    if (key === 'v' && event.shiftKey && event.type === 'keydown' && navigator.clipboard) {
      event.preventDefault();
      const connection = socket;
      void navigator.clipboard.readText().then(text => {
        if (ready && !disposed && connection === socket && surface.contains(document.activeElement)) term.paste(text);
      }).catch(() => { state.title = tr('请用系统粘贴快捷键', 'Use the system paste shortcut'); });
      return false;
    }
    return true;
  });

  function send(packet: object) {
    if (ready && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(packet));
  }
  function resize() {
    if (surface.clientWidth && surface.clientHeight) fit.fit();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(surface);
  function writeInput(data: string) {
    // A pasted command may exceed the 128 KiB JSON frame limit. Account for
    // escaped control characters, and don't split a UTF-16 surrogate pair.
    for (let i = 0; i < data.length;) {
      let end = Math.min(i + 16384, data.length);
      if (end < data.length && /[\uD800-\uDBFF]/.test(data[end-1])) end--;
      send({ data:data.slice(i, end) });
      i = end;
    }
    if (gitBash && /[\r\n\x03]/.test(data)) schedulePtyResize();
  }
  // A hidden tab can switch between two layouts during a drag. Fit xterm
  // immediately, but only resize ConPTY once the visible layout settles.
  function syncSize() {
    if (!ready || (term.cols === sentCols && term.rows === sentRows) || !surface.clientWidth) return;
    sentCols = term.cols;
    sentRows = term.rows;
    send({ cols:sentCols, rows:sentRows });
  }
  function schedulePtyResize() {
    if (!ready || (term.cols === sentCols && term.rows === sentRows)) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      // Git Bash on Windows can swallow a keystroke if ConPTY redraws
      // a prompt, even just after Enter. Retry when the command runs.
      const buffer = term.buffer.active;
      if (gitBash && buffer.type === 'normal') {
        const line = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) || '';
        if (/^\$(?: |$)/.test(line)) return;
      }
      syncSize();
    }, 160);
  }
  term.onData(data => {
    if (resizeTimer) schedulePtyResize();
    if (ready) return writeInput(data);
    if (disposed || term.options.disableStdin) return;
    if (pendingInput.length + data.length > 128 * 1024) {
      // Never submit a truncated paste when the server becomes ready.
      pendingInput = '';
      term.writeln(tr('连接中输入过长，已取消。请连接后重新粘贴。', 'Input discarded while connecting. Paste again when connected.'));
      return;
    }
    pendingInput += data;
  });
  term.onResize(schedulePtyResize);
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

  function connect(resume = '', attempt = 0) {
    if (disposed || (socket && socket.readyState !== WebSocket.CLOSED)) return;
    clearTimeout(scan);
    scan = undefined;
    if (!resume) {
      if (socket) term.reset();
      suggestion = undefined;
      preview.hidden = true;
    }
    ready = false;
    retry.hidden = true;
    interrupt.disabled = true;
    pendingInput = '';
    term.options.disableStdin = !!resume;
    notice.hidden = true;
    state.textContent = state.title = resume ? tr('正在重连原终端…', 'Reconnecting to terminal…')
      : tr('连接本机终端…', 'Connecting to terminal…');
    const url = new URL('/api/workspace/terminal', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('sessionId', host.session);
    resize();
    sentCols = term.cols;
    sentRows = term.rows;
    url.searchParams.set('cols',String(term.cols));
    url.searchParams.set('rows',String(term.rows));
    const connection = socket = resume ? new WebSocket(url,resume) : new WebSocket(url);
    let ticket = resume;
    let end = '';
    socket.onmessage = event => {
      if (disposed || connection !== socket) return;
      const packet = JSON.parse(event.data);
      if (packet.ready) {
        ticket = packet.resume || '';
        attempt = 0;
        if (packet.clipped) term.writeln(tr('断线期间的部分输出已省略。','Some output during disconnection was omitted.'));
        if (resume) sentCols = sentRows = 0;
        ready = true;
        term.options.disableStdin = false;
        interrupt.disabled = false;
        const mode = packet.sandbox ? tr('沙箱', 'Sandbox') : tr('本机', 'Local');
        const name = String(packet.shell || '').split(/[\\/]/).pop().replace(/\.exe$/i,'').toLowerCase();
        const shell = name === 'bash' ? 'Bash' : name === 'cmd' ? 'CMD' : name;
        gitBash = shell === 'Bash' && /bash\.exe$/i.test(packet.shell);
        state.textContent = [shell, mode, packet.cwd].filter(Boolean).join(' · ');
        state.title = [packet.shell,mode,packet.cwd].filter(Boolean).join(' · ');
        const hints: string[] = [];
        if (packet.standalone) {
          hints.push(tr('当前目录受限，已使用会话独立目录。', 'The current folder is restricted. Using a separate folder for this session.'));
          // Input typed before the location was known could modify the wrong files.
          if (pendingInput) {
            pendingInput = '';
            hints.push(tr('请重新输入命令。', 'Please re-enter your command.'));
          }
        }
        if (shell === 'CMD') {
          hints.push(packet.sandbox
            ? tr('沙箱内无法启动 Bash，已使用 CMD。', 'Bash is unavailable in the sandbox. Using CMD.')
            : tr('未找到可用的 Bash，已使用 CMD。', 'No working Bash found. Using CMD.'));
        }
        reason.textContent = hints.join(' ');
        project.hidden = !packet.standalone;
        notice.hidden = !hints.length;
        resize();
        schedulePtyResize();
        writeInput(pendingInput);
        pendingInput = '';
      }
      if (packet.data) term.write(packet.data);
      if (packet.error) end = packet.error;
      if (packet.exitCode != null) end = tr('进程已退出，退出码 ', 'Exited with code ') + packet.exitCode;
    };
    socket.onclose = event => {
      if (disposed || connection !== socket) return;
      clearTimeout(resizeTimer);
      resizeTimer = undefined;
      pendingInput = '';
      // Only reattach to this exact process. Never launch a replacement
      // shell or replay an unacknowledged paste after transport loss.
      if (!end && ticket && event.code === 1006 && attempt < 4) {
        ready = false;
        term.options.disableStdin = true;
        interrupt.disabled = true;
        state.textContent = state.title = tr('正在重连原终端…', 'Reconnecting to terminal…');
        reconnect = setTimeout(() => connect(ticket,attempt+1), 400 * 2 ** attempt);
        return;
      }
      end ||= ready ? tr('连接中断，未重放输入。', 'Disconnected. No input was replayed.')
        : tr('无法连接，请在本机打开工作区。', 'Unavailable. Open the workspace locally.');
      ready = false;
      notice.hidden = true;
      term.options.disableStdin = true;
      interrupt.disabled = true;
      state.textContent = state.title = end;
      term.writeln('\r\n' + end);
      retry.hidden = false;
      if (surface.contains(document.activeElement)) retry.focus({preventScroll:true});
    };
  }
  connect();
  return {
    activate() {
      cancelAnimationFrame(focusFrame);
      const focus = () => {
        if (disposed || !surface.clientWidth) return;
        resize();
        schedulePtyResize();
        if (retry.hidden) term.focus();
        else retry.focus({preventScroll:true});
      };
      if (surface.clientWidth) focus();
      else focusFrame = requestAnimationFrame(focus);
    },
    deactivate() {
      cancelAnimationFrame(focusFrame);
      clearTimeout(resizeTimer);
      resizeTimer = undefined;
      term.blur();
    },
    dispose() {
      cancelAnimationFrame(focusFrame);
      pendingInput = '';
      disposed = true;
      clearTimeout(reconnect);
      clearTimeout(scan);
      clearTimeout(resizeTimer);
      observer.disconnect();
      socket?.close(1000);
      if (term.textarea) terminalSelections.delete(term.textarea);
      term.dispose();
    },
  };
}
