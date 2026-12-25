import net from 'node:net';

function canListen(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = net.createServer()
      .once('error', () => resolve(false))
      .once('listening', () => tester.close(() => resolve(true)))
      .listen(port, host);
  });
}

export async function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  if (!await canListen(port, host)) return false;
  // Windows 允许 127.0.0.1 和已有的双栈通配监听同时绑定。
  // 再按后台服务的监听方式探测，避免新窗口连到旧实例的工作区。
  return process.platform !== 'win32' || host !== '127.0.0.1' || canListen(port);
}

/** 从 start 开始（含）顺序探测空闲端口，最多 tryLimit 次。 */
export async function getAvailablePort(
  start: number,
  tryLimit = 50,
  host = '127.0.0.1',
): Promise<number> {
  for (let i = 0; i < tryLimit; i++) {
    const candidate = start + i;
    // skip(0)
    if (await isPortFree(candidate, host)) {
      return candidate;
    }
  }
  throw new Error(`No free port found in [${start}, ${start + tryLimit})`);
}
