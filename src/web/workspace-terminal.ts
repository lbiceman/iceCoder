import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { InteractiveShellManager } from '../tools/interactive-shell-manager.js';
import { windowsSandboxBash } from '../tools/workspace-terminal-shell.js';
import { sandboxEnabled } from '../tools/sandbox/policy.js';
import { resolveEffectiveWorkspaceRoot } from '../harness/session-workspace-store.js';
import { terminalDirectory } from './workspace-terminal-directory.js';
import { isSafeSessionId } from './session-id-guard.js';
import { loadSessionIndex } from './session-index-store.js';
import { isLocalWorkbenchRequest } from './workspace-access.js';

// An abnormal disconnect may outlive its socket briefly. Reconnect only
// with the single-use secret sent on the prior local socket, never by tab ID.
const live = new Map<WebSocket, string>();
interface Detached {
  id:string;
  dir:string;
  cwd:string;
  sandbox:boolean;
  attach:(ws:WebSocket)=>void;
  dispose:()=>void;
}
const detached = new Map<string, Detached>();

export function closeWorkspaceTerminals(sessionId?: string) {
  for (const [ws, id] of live) if (!sessionId || sessionId === id) {
    live.delete(ws);
    ws.terminate();
  }
  for (const item of detached.values()) if (!sessionId || item.id === sessionId) item.dispose();
}

export function attachWorkspaceTerminals(server: Server, sessionsDir: string, setupRequired?: () => boolean) {
  const terminals = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.split('?')[0] !== '/api/workspace/terminal') return;
    const params = new URL(req.url, 'http://localhost').searchParams;
    const id = params.get('sessionId') || '';
    const resume = req.headers['sec-websocket-protocol'];
    if (!isLocalWorkbenchRequest(req) || setupRequired?.() || !isSafeSessionId(id) ||
        live.size >= 12 || (resume ? !detached.has(resume) : live.size + detached.size >= 12)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    terminals.handleUpgrade(req, socket, head, ws => {
      live.set(ws, id);
      ws.once('close', () => live.delete(ws));
      ws.on('error', () => ws.terminate());
      void runTerminal(ws, id, sessionsDir, params).catch(error => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ error: (error as Error).message }));
          ws.close();
        }
      });
    });
  });
}

function validSize(cols:number, rows:number) {
  return Number.isInteger(cols) && cols >= 2 && cols <= 500 &&
    Number.isInteger(rows) && rows >= 1 && rows <= 250;
}

async function runTerminal(ws: WebSocket, id: string, sessionsDir: string, params: URLSearchParams) {
  if (id !== 'default' && !(await loadSessionIndex()).some(s => s.id === id)) throw Error('会话已失效。');
  const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(sessionsDir, id);
  if (ws.readyState !== WebSocket.OPEN) return;
  const { cwd, sandbox, standalone } = terminalDirectory(workspaceRoot, sessionsDir, id);
  if (ws.protocol) {
    const item = detached.get(ws.protocol);
    if (!item || item.id !== id || item.dir !== sessionsDir || item.cwd !== cwd ||
        item.sandbox !== sandbox || sandbox !== sandboxEnabled()) throw Error('Terminal session expired.');
    item.attach(ws);
    return;
  }
  const bash = sandbox ? await windowsSandboxBash(cwd) : undefined;
  if (ws.readyState !== WebSocket.OPEN) return;
  if (sandbox !== sandboxEnabled()) throw Error('沙箱设置已更改，请重新启动终端。');
  const cols = Number(params.get('cols'));
  const rows = Number(params.get('rows'));
  const size = validSize(cols, rows) ? { cols, rows } : { cols:80, rows:24 };
  const shell = new InteractiveShellManager(cwd, id, {
    logDir:false, workspaceTerminal: { ...size, windowsSandboxBash: bash },
  });
  const start = shell.start();
  const proc = shell.getActiveTask()?.pty;
  if (!proc || start.error) {
    shell.dispose();
    throw Error(start.error || '终端启动失败。');
  }
  let owner:WebSocket | undefined;
  let key = '';
  let timer:NodeJS.Timeout | undefined;
  let tail = '';
  let clipped = false;
  let ended = false;
  const dispose = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    detached.delete(key);
    shell.dispose();
  };
  const send = (packet: object) => {
    if (owner?.readyState !== WebSocket.OPEN) return;
    if (owner.bufferedAmount > 4 * 1024 * 1024) return owner.close(1013, 'slow client');
    owner.send(JSON.stringify(packet));
  };
  proc.onData(data => {
    if (owner) return send({data});
    tail += data;
    if (tail.length > 65536) {
      clipped = true;
      tail = tail.slice(-65536);
    }
  });
  proc.onExit(({ exitCode }) => {
    send({ exitCode });
    owner?.close();
    dispose();
  });
  const attach = (socket:WebSocket) => {
    clearTimeout(timer);
    detached.delete(key);
    owner = socket;
    key = 'resume.' + randomUUID();
    socket.prependOnceListener('close', code => {
      owner = undefined;
      if (ended || code !== 1006 || !live.has(socket)) return dispose();
      detached.set(key, {id, dir:sessionsDir, cwd, sandbox, attach, dispose});
      timer = setTimeout(dispose,15_000).unref();
    });
    socket.on('message', raw => {
      if (owner !== socket || ended) return;
      try {
        const { data, cols, rows } = JSON.parse(raw.toString());
        if (typeof data === 'string') {
          const result = shell.writeRaw(start.taskId, data);
          if (!result.ok) throw Error(result.error);
        } else if (validSize(cols,rows)) {
          if (cols !== proc.cols || rows !== proc.rows) proc.resize(cols, rows);
        } else throw Error('无效的终端消息。');
      } catch (error) {
        send({ error: (error as Error).message });
        socket.close();
      }
    });
    send({ ready:true, cwd:start.cwd, shell:start.shell, sandbox:!!shell.getActiveTask()?.sandboxRoot,
      standalone, resume:key, clipped });
    if (tail) send({data:tail});
    tail = '';
    clipped = false;
  };
  attach(ws);
}
