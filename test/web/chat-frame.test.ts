import { afterEach, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  addChatClient, broadcastBgTaskJson, broadcastToSessionExcept,
  clearBroadcastState, sendJSON, subscribeWsToSession,
} from '../../src/web/chat-ws-broadcast.js';

function connect(sequenced = true, backlog = 0) {
  const frames: { frameSeq?: number }[] = [];
  const terminate = vi.fn();
  const ws = { readyState: 1, bufferedAmount: backlog, terminate,
    send: (body:string) => frames.push(JSON.parse(body)) } as unknown as WebSocket;
  addChatClient(ws, sequenced);
  subscribeWsToSession(ws,'room');
  return { ws, frames, terminate };
}
afterEach(clearBroadcastState);

it('keeps independent socket sequences across mixed private, shared and background updates', () => {
  const a = connect(), b = connect(), legacy = connect(false);
  sendJSON(a.ws, {type:'connected'});
  broadcastToSessionExcept('room',{type:'delta'},a.ws);
  broadcastBgTaskJson('room','{"type":"bg_task_update"}');
  sendJSON(a.ws, {});
  expect(a.frames.map(x=>x.frameSeq)).toEqual([1,2,3]);
  expect(b.frames.map(x=>x.frameSeq)).toEqual([1,2]);
  expect(legacy.frames).toHaveLength(2);
  expect(legacy.frames.every(x=>!('frameSeq' in x))).toBe(true);
});

it('only disconnects the stalled or failed consumer, once', () => {
  const slow = connect(true, 5*1024*1024), broken = connect(), healthy = connect();
  broken.ws.send = () => {throw Error('disconnected');};
  for (let i=0;i<2;i++) broadcastToSessionExcept('room',{type:'delta'});
  expect(slow.terminate).toHaveBeenCalledOnce();
  expect(broken.terminate).toHaveBeenCalledOnce();
  expect(healthy.frames.map(x=>x.frameSeq)).toEqual([1,2]);
});
