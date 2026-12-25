/** Child process with its own ICE_DATA_DIR. Only the local /also usage help is exercised. */
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import WebSocket from 'ws';
import {once} from 'node:events';
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {attachChatWebSocket, cleanupChatResources} from '../../src/web/chat-ws.ts';
import {parseAlsoCommand} from '../../src/session/pending-note.ts';

const server = createServer();
const command = parseAlsoCommand('/also');
assert(command.matched && !command.text);
attachChatWebSocket(server, {orchestrator:{}, toolRegistry:{}, toolExecutor:{}});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const mode = process.argv[2];
const storageFile = path.join(process.env.ICE_DATA_DIR, 'tab-storage.json');
globalThis.window = {
  sessionStorage: {
    getItem: () => mode === 'recover' ? readFileSync(storageFile,'utf8') : null,
    setItem: (_, value) => writeFileSync(storageFile,value),
    removeItem: () => writeFileSync(storageFile, '[]'),
  },
  ChatSessionStore: {getActiveSessionId: () => 'default'},
  location: {protocol:'http:', host:'127.0.0.1:' + server.address().port},
};

const sent = [];
let probes = 0;
let receipts = 0;
let usages = 0;
let connections = 0;
globalThis.WebSocket = class extends WebSocket {
  emit(event, ...args) {
    if (event === 'message') {
      const packet = JSON.parse(args[0].toString());
      if (packet.type === 'connected') connections++;
      if (packet.type === 'info' && packet.message?.includes('/also')) usages++;
      if (packet.type === 'delivery_ack' && ++receipts === 1 && mode !== 'recover') {
        assert.equal(packet.state, 'accepted');
        if (mode === 'crash') process.exit(73);
        // Simulate the connection failing immediately before the ACK reaches the client.
        this.terminate();
        return true;
      }
    }
    return super.emit(event,...args);
  }
  send(data,...rest) {
    const packet = JSON.parse(data);
    if (packet.type === 'message') sent.push({connection: connections, id: packet.deliveryId});
    if (packet.type === 'delivery_check') {
      assert.deepEqual(Object.keys(packet).sort(), ['deliveryId','serverId','sessionId','type']);
      probes++;
    }
    return super.send(data,...rest);
  }
};
const {ChatWebSocket:client} = await import('../../src/public/js/chat-websocket.ts');
try {
  if (mode === 'recover') assert.equal(client.deliveryState().count,1);
  else assert(client.sendMessage('/also', {}));
  client.connect();
  const deadline = Date.now() + 15_000;
  while (client.deliveryState().count && Date.now() < deadline) await delay(20);
  assert.equal(client.deliveryState().count,0);
  if (mode === 'recover') {
    assert.equal(probes,1);
    assert.equal(receipts,1);
    assert.equal(usages,0);
    assert.equal(sent.length,0);
    console.log('receipt recovered without replay');
  } else {
    assert.equal(receipts,2);
    assert.equal(usages,1);
    assert.deepEqual(sent.map(p => p.connection),[1,2]);
    assert(sent[0].id && sent[0].id === sent[1].id);
    console.log('reconnected and delivered once');
  }
} finally {
  client.disconnect();
  cleanupChatResources();
  server.close();
}
// The application normally retains background timers until desktop shutdown.
process.exit(0);
