import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { InteractiveShellManager } from '../tools/interactive-shell-manager.js';
import { resolveEffectiveWorkspaceRoot } from '../harness/session-workspace-store.js';
import { isSafeSessionId } from './session-id-guard.js';
import { loadSessionIndex } from './session-index-store.js';
import { isLocalWorkbenchRequest } from './workspace-access.js';

// One user-owned PTY per socket. Never attach to a shell used by the agent.
const live = new Map<WebSocket, string>();

export function closeWorkspaceTerminals(sessionId?: string) {
  for (const [ws, id] of live) if (!sessionId || sessionId === id) ws.terminate();
}

export function attachWorkspaceTerminals(server: Server, sessionsDir: string, setupRequired?: () => boolean) {
  const terminals = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.split('?')[0] !== '/api/workspace/terminal') return;
    const id = new URL(req.url, 'http://localhost').searchParams.get('sessionId') || '';
    if (!isLocalWorkbenchRequest(req) || setupRequired?.() || !isSafeSessionId(id) || live.size >= 12) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    terminals.handleUpgrade(req, socket, head, ws => {
      live.set(ws, id);
      ws.once('close', () => live.delete(ws));
      ws.on('error', () => ws.terminate());
      void runTerminal(ws, id, sessionsDir).catch(error => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ error: (error as Error).message }));
          ws.close();
        }
      });
    });
  });
}

async function runTerminal(ws: WebSocket, id: string, sessionsDir: string) {
  if (id !== 'default' && !(await loadSessionIndex()).some(s => s.id === id)) throw Error('会话已失效。');
  const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(sessionsDir, id);
  if (ws.readyState !== WebSocket.OPEN) return;
  const shell = new InteractiveShellManager(workspaceRoot, id, { logDir: false });
  ws.once('close', () => shell.dispose());
  const start = shell.start();
  const proc = shell.getActiveTask()?.pty;
  if (!proc || start.error) throw Error(start.error || '终端启动失败。');
  const send = (packet: object) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 4 * 1024 * 1024) return ws.close(1013, 'slow client');
    ws.send(JSON.stringify(packet));
  };
  proc.onData(data => send({ data }));
  proc.onExit(({ exitCode }) => {
    send({ exitCode });
    ws.close();
  });
  ws.on('message', raw => {
    try {
      const { data, cols, rows } = JSON.parse(raw.toString());
      if (typeof data === 'string') {
        const result = shell.writeRaw(start.taskId, data);
        if (!result.ok) throw Error(result.error);
      } else if (Number.isInteger(cols) && cols >= 2 && cols <= 500 &&
                 Number.isInteger(rows) && rows >= 1 && rows <= 250) {
        proc.resize(cols, rows);
      } else throw Error('无效的终端消息。');
    } catch (error) {
      send({ error: (error as Error).message });
      ws.close();
    }
  });
  send({ ready: true, cwd: start.cwd, shell: start.shell, sandbox: !!shell.getActiveTask()?.sandboxRoot });
}
