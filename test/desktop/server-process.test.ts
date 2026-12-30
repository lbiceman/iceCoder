import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServerEnv, startServerProcess } from '../../desktop/src/server-process.js';
import { isPortFree } from '../../desktop/src/port-utils.js';
import { freePort } from './free-port.js';

const BUNDLE_ENTRY = path.join(__dirname, '../../desktop/server-bundle/dist/index.js');

describe('桌面端子进程的命令搜索路径', () => {
  it.runIf(process.platform === 'win32').each(['Path', 'PATH', 'pAtH'])('保留普通对象中的 %s 和自定义安装目录', key => {
    const bin = path.join(os.tmpdir(), '自定义 Git', 'cmd');
    const node = path.dirname(process.execPath);
    const env = { [key]: `"${bin}";${node}` };
    const result = buildServerEnv({ port: 1024, cwd: os.tmpdir(), env });
    expect(Object.keys(result).filter(k => k.toUpperCase() === 'PATH')).toEqual(['PATH']);
    expect(result.PATH?.split(';')).toContain(bin);
    expect(result.ICE_NODE_DIR).toBe(node);
    expect(Object.keys(env)).toEqual([key]);
  });

  it('保留显式 PATH 和调用方指定的 Git', () => {
    const bin = path.dirname(process.execPath);
    const env = { Path: 'other', PATH: bin, ICE_GIT_EXECUTABLE: path.join(bin, 'git') };
    const result = buildServerEnv({ port: 1024, cwd: os.tmpdir(), env });
    expect(result.PATH?.split(path.delimiter)).toContain(bin);
    expect(result.Path).toBe(process.platform === 'win32' ? undefined : 'other');
    expect(result.ICE_GIT_EXECUTABLE).toBe(env.ICE_GIT_EXECUTABLE);
  });
});

describe('startServerProcess（server 子进程管理，bundle 存在时）', () => {
  const bundleExists = (() => {
    try {
      return require('node:fs').existsSync(BUNDLE_ENTRY);
    } catch {
      return false;
    }
  })();

  it.skipIf(!bundleExists)('加载阶段从托盘退出也会停止服务', async () => {
    const port = await freePort();
    const controller = new AbortController();
    const pending = startServerProcess({
      port, cwd: os.tmpdir(), signal: controller.signal, electronRunAsNode: false, nodeBin: process.execPath,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({name:'AbortError'});
    expect(await isPortFree(port)).toBe(true);
  }, 10000);

  it.skipIf(!bundleExists)(
    '启动 server、健康检查通过、stop 后端口释放',
    async () => {
      const port = await freePort();
      const cwd = mkdtempSync(path.join(os.tmpdir(), 'ice-server-cwd-'));

      try {
        const handle = await startServerProcess({
          port,
          cwd,
          electronRunAsNode: false,
          nodeBin: process.execPath,
        });
        expect(handle.port).toBe(port);
        expect(handle.url).toBe(`http://127.0.0.1:${port}`);
        expect(handle.child.pid).toBeGreaterThan(0);

        await handle.stop();
        // 停止后端口应可被再次占用（等待 taskkill 生效）
        await new Promise((r) => setTimeout(r, 1500));
        expect(await isPortFree(port)).toBe(true);
      } finally {
        rmSync(cwd, { recursive: true, force: true, maxRetries:5, retryDelay:100 });
      }
    },
    40_000,
  );
});
