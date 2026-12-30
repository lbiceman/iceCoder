import { describe, expect, it } from 'vitest';
import net from 'node:net';
import { getAvailablePort, isPortFree } from '../../desktop/src/port-utils.js';

function occupyPort(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

const release = (server: net.Server) => new Promise<void>(resolve => server.close(() => resolve()));

// Reserve the actual range before testing it. Retry only fixture setup,
// never a failed assertion, and close partial reservations on collisions.
async function reserveRange(count: number) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const servers = [await occupyPort(0)];
    const { port } = servers[0].address() as net.AddressInfo;
    try {
      if (port + count <= 65536) {
        while (servers.length < count) servers.push(await occupyPort(port + servers.length));
        return {port, servers};
      }
    } catch (err) {
      if (!['EADDRINUSE','EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) {
        await Promise.all(servers.map(release));
        throw err;
      }
    }
    await Promise.all(servers.map(release));
  }
  throw new Error('Unable to reserve consecutive loopback ports');
}

describe('port-utils', () => {
  it('避开已经运行的桌面后台使用的通配监听端口', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, resolve);
    });
    try {
      const { port } = server.address() as net.AddressInfo;
      expect(await isPortFree(port)).toBe(false);
    } finally {
      server.close();
    }
  });

  it('isPortFree 对空闲端口返回 true', async () => {
    const {port, servers} = await reserveRange(1);
    await release(servers[0]);
    expect(await isPortFree(port)).toBe(true);
  });

  it('isPortFree 对被占用端口返回 false', async () => {
    const server = await occupyPort(0);
    const { port } = server.address() as net.AddressInfo;
    try {
      expect(await isPortFree(port)).toBe(false);
    } finally {
      server.close();
    }
  });

  it('getAvailablePort 跳过被占端口、返回首个空闲端口', async () => {
    const {port, servers: [occupied, next]} = await reserveRange(2);
    try {
      await release(next);
      const found = await getAvailablePort(port, 3);
      expect(found).toBe(port + 1);
      expect(await isPortFree(found)).toBe(true);
    } finally {
      occupied.close();
    }
  });

  it('getAvailablePort 全部被占时抛错', async () => {
    const {port:start, servers} = await reserveRange(3);
    try {
      await expect(getAvailablePort(start, 3)).rejects.toThrow(/No free port/);
    } finally {
      await Promise.all(servers.map(release));
    }
  });
});
