import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('开发隧道入口', () => {
  it('默认入口即使读到开发环境变量也不会探测网络、推送地址或启动进程', async () => {
    vi.stubEnv('ICE_TUNNEL_DEV', '1');
    vi.stubEnv('TUNNEL_URL', 'https://sample.example.org');
    vi.stubEnv('ICE_TUNNEL_METRICS_PORT', '34102');
    const metrics = await import('../../src/web/quicktunnel-url.js');
    const watcher = await import('../../src/web/tunnel-ready-watcher.js');
    const launcher = await import('../../src/cli/tunnel/cloudflared-tunnel.js');
    const onReady = vi.fn();
    const stop = watcher.startTunnelReadyWatcher({ onReady });
    expect(metrics.resolveTunnelMetricsListenAddress()).toBe('127.0.0.1:20241');
    expect(await metrics.fetchQuickTunnelPublicUrl()).toBeNull();
    expect(await launcher.startTunnel(1024)).toBeNull();
    stop();
    expect(onReady).not.toHaveBeenCalled();
  });

  it('开发入口注册后，已加载的 API、WebSocket 和 CLI 使用同一套实现', async () => {
    vi.stubEnv('TUNNEL_URL', 'https://sample.example.org');
    vi.stubEnv('ICE_TUNNEL_WS_NOTIFY', '1');
    vi.stubEnv('ICE_TUNNEL_METRICS_HOST', 'localhost');
    vi.stubEnv('ICE_TUNNEL_METRICS_PORT', '34102');
    const metrics = await import('../../src/web/quicktunnel-url.js');
    const watcher = await import('../../src/web/tunnel-ready-watcher.js');
    const launcher = await import('../../src/cli/tunnel/cloudflared-tunnel.js');
    await import('../../src/dev/tunnel/register.js');
    const dev = await import('../../src/dev/tunnel/cloudflared-tunnel.js');
    expect(metrics.resolveTunnelMetricsListenAddress()).toBe('localhost:34102');
    expect(launcher.startTunnel).toBe(dev.startTunnel);
    const onReady = vi.fn();
    const stop = watcher.startTunnelReadyWatcher({ onReady });
    await Promise.resolve();
    stop();
    expect(onReady).toHaveBeenCalledExactlyOnceWith('https://sample.example.org');
  });

  it('停止监听后丢弃已排队的地址通知', async () => {
    vi.stubEnv('TUNNEL_URL', 'https://sample.example.org');
    vi.stubEnv('ICE_TUNNEL_WS_NOTIFY', '1');
    const watcher = await import('../../src/dev/tunnel/tunnel-ready-watcher.js');
    const onReady = vi.fn();
    const stop = watcher.startTunnelReadyWatcher({ onReady });
    stop();
    await Promise.resolve();
    expect(onReady).not.toHaveBeenCalled();
  });
});

describe('构建和发布', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

  it('日常构建与验收不会自增版本、打包或执行入口改写', () => {
    const scripts = Object.entries(pkg.scripts)
      .filter(([name]) => /^(?:pre|post)?(?:check|dev|build(?::server|:web)?)$/.test(name))
      .map(([, script]) => script).join('\n');
    expect(scripts).not.toMatch(/bump-pack-version|npm (?:pack|publish|run release)|tunnel-\w+-entry/);
    expect(pkg.scripts.release).toMatch(/npm run build.*bump-pack-version.*npm pack.*copy-release-tgz/);
    expect(pkg.scripts.release).not.toContain('npm publish');
  });

  it('排除旧版编译遗留的开发隧道产物', () => {
    expect(pkg.files).toContain('!dist/dev/**');
    const config = JSON.parse(readFileSync(new URL('../../tsconfig.pack.json', import.meta.url), 'utf8'));
    expect(config.exclude).toContain('src/dev/tunnel/**');
  });
});
