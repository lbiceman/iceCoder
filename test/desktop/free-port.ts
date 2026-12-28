import { createServer } from 'node:net';
import { once } from 'node:events';

// Let the OS skip ports reserved by Windows or used by other smoke tests.
export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  if (!address || typeof address === 'string') throw new Error('Missing TCP port');
  return address.port;
}
