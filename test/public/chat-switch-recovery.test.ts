import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {ChatWebSocket as client} from '../../src/public/js/chat-websocket.ts';

const sockets: Socket[] = [];
class Socket {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = Socket.OPEN;
  onmessage?: (e:{data:string})=>void;
  onclose?: ()=>void;
  constructor(readonly url:string) { sockets.push(this); }
  send() {}
  close() { this.readyState = Socket.CLOSED; this.onclose?.(); }
  frame(data:object) { this.onmessage?.({data:JSON.stringify(data)}); }
}

beforeEach(()=>{
  vi.useFakeTimers();
  let sid = 'A';
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window',{location:{protocol:'http:',host:'localhost',search:''},
    ChatSessionStore:{getActiveSessionId:()=>sid}});
  client.connect();
  sockets[0].frame({type:'connected',activeSessionId:sid,frameSeq:1});
  sid='B';
  client.send({type:'switch_session',sessionId:sid});
});
afterEach(()=>{
  client.disconnect();
  sockets.length=0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('recovers a lost switch acknowledgement even while pongs arrive, ignoring the old connection',()=>{
  vi.advanceTimersByTime(12000);
  sockets[0].frame({type:'pong',frameSeq:2});
  vi.advanceTimersByTime(4100);
  expect(sockets).toHaveLength(2);
  expect(sockets[1].url).toContain('resume=B');
  sockets[1].frame({type:'connected',activeSessionId:'B',frameSeq:1});
  sockets[0].frame({type:'session_switched',sessionId:'A',ok:true,frameSeq:3});
  sockets[0].onclose?.();
  expect(client.isSubscribedTo('B')).toBe(true);
  vi.advanceTimersByTime(17000);
  expect(sockets).toHaveLength(2);
});

it('clears the switch timeout on success and ignores duplicate frames for liveness',()=>{
  sockets[0].frame({type:'session_switched',sessionId:'B',ok:true,frameSeq:2});
  vi.advanceTimersByTime(20000);
  expect(sockets).toHaveLength(1);
  expect(client.isSubscribedTo('B')).toBe(true);
  sockets[0].frame({type:'pong',frameSeq:2});
  vi.advanceTimersByTime(27000);
  expect(sockets).toHaveLength(2);
});
