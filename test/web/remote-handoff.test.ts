import { expect, it, vi } from 'vitest';
import express from 'express';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

it('binds the QR to the selected chat without disclosing its id and honors later reconnects', async () => {
  const dir = await mkdtemp(path.join(tmpdir(),'ice-remote-'));
  vi.stubEnv('ICE_DATA_DIR',dir);
  vi.stubEnv('ICE_SESSIONS_DIR',dir);
  vi.stubEnv('ICE_TUNNEL_DEV','0');
  vi.stubEnv('TUNNEL_URL','');
  const app = express();
  const server = createServer(app);
  const sockets = new Set<WebSocket>();
  const { createRemoteRouter } = await import('../../src/web/routes/remote.js');
  const { attachChatWebSocket,cleanupChatResources } = await import('../../src/web/chat-ws.js');
  try {
    const meta = ['default','chosen-chat'].map(id=>({id,title:id,createdAt:1,updatedAt:1,messageCount:0}));
    await writeFile(path.join(dir,'index.json'), JSON.stringify(meta));
    app.use(express.json());
    app.use('/api/remote',createRemoteRouter({} as never));
    attachChatWebSocket(server,{} as never);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const host = '127.0.0.1:'+ (server.address() as {port:number}).port;
    const issue = (chatSessionId?:string) => fetch('http://'+host+'/api/remote/session',{
      method:'POST', headers:{'content-type':'application/json'},body:JSON.stringify({chatSessionId}),
    });
    const link = await (await issue('chosen-chat')).json();
    expect(link.url).not.toContain('chosen-chat');
    expect(link.qrDataUrl).toMatch(/^data:image/);
    expect((await issue('../bad')).status).toBe(400);
    async function open(resume='') {
      const socket = new WebSocket('ws://'+host+'/api/chat/ws?token='+encodeURIComponent(link.token)+resume);
      sockets.add(socket);
      const [data] = await once(socket,'message',{signal:AbortSignal.timeout(10000)});
      socket.close();
      return JSON.parse(data.toString());
    }
    expect(await open()).toMatchObject({type:'connected',activeSessionId:'chosen-chat'});
    expect(await open('&resume=default')).toMatchObject({activeSessionId:'default'});
    expect(await open('&resume=deleted')).toMatchObject({features:{resumeUnavailable:true}});
    const legacy = await (await issue()).json();
    link.token = legacy.token;
    expect(await open()).toMatchObject({activeSessionId:'default'});
  } finally {
    for (const socket of sockets) socket.terminate();
    cleanupChatResources();
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    vi.unstubAllEnvs();
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
},30000);
