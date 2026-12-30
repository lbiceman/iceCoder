/**
 * server-process.ts
 * 负责：spawn iceCoder server 子进程、健康检查、终止整棵进程树。
 */
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { getServerRoot } from './constants';
import {
  HEALTHCHECK_MAX_WAIT_MS,
  HEALTHCHECK_PATH,
  HEALTHCHECK_TIMEOUT_MS,
} from './constants';
import { writeConsole } from './console-output';

export interface ServerProcessOptions {
  signal?: AbortSignal;
  port: number;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** spawn 时使用的 node 可执行文件；默认 process.execPath（Electron Node 模式）。 */
  nodeBin?: string;
  /** 是否使用 ELECTRON_RUN_AS_NODE（Electron 环境下默认 true）。 */
  electronRunAsNode?: boolean;
}

export interface ServerProcessHandle {
  child: ChildProcess;
  port: number;
  url: string;
  stop(): Promise<void>;
}

const PATH_SEP = process.platform === 'win32' ? ';' : ':';

function logStartupTiming(phase: string, startedAt: number): void {
  writeConsole(process.stdout, `[startup] server-process ${phase} +${Date.now() - startedAt}ms\n`);
}

/**
 * 在给定 PATH 中定位真实的 node/npx 所在目录。
 * Electron 主进程（用户双击启动）继承完整用户 PATH，因此能找到装在
 * 非标准位置（如 D:\tools\node16）的 Node，再转发给 server 子进程。
 */
function locateNodeDir(dirs: string[]): string | null {
  const candidates = process.platform === 'win32'
    ? ['node.exe', 'npx.cmd', 'npx.exe']
    : ['node', 'npx'];
  for (const dir of dirs) {
    for (const name of candidates) {
      try {
        if (fs.existsSync(path.join(dir, name))) return dir;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

export function buildServerEnv(opts: ServerProcessOptions): NodeJS.ProcessEnv {
  const base = { ...(opts.env ?? process.env) };
  const useElectronNode = opts.electronRunAsNode !== false;
  const pathExtras: string[] = [];
  if (process.platform === 'win32') {
    // 展开 process.env 后普通对象不再忽略大小写。只传一个 PATH，
    // 否则 Node 在生成 Windows 环境块时可能丢掉原来的 Path。
    for (const key of Object.keys(base)) {
      if (key === 'PATH' || key.toUpperCase() !== 'PATH') continue;
      base.PATH ??= base[key];
      delete base[key];
    }
    const systemRoot = (base.SystemRoot || base.windir || 'C:\\Windows').trim();
    const localAppData = base.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    const appData = base.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
    const programFiles = base.ProgramFiles ?? 'C:\\Program Files';
    pathExtras.push(
      path.join(systemRoot, 'System32'),
      path.join(systemRoot, 'SysWOW64'),
      path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
      systemRoot,
      path.join(programFiles, 'nodejs'),
      path.join(localAppData, 'Programs', 'nodejs'),
      path.join(appData, 'npm'),
    );
  }
  // 定位真实 node 目录（含非标准安装位置），置顶并显式转发给 MCP 子进程使用。
  const inherited = (base.PATH ?? '').split(PATH_SEP).map(dir => {
    const value = dir.trim();
    return process.platform === 'win32' ? value.replace(/^"(.*)"$/, '$1') : value;
  }).filter(Boolean);
  const nodeDir = locateNodeDir(inherited);
  const mergedPath = [
    ...(nodeDir ? [nodeDir] : []),
    ...pathExtras,
    ...inherited,
  ];
  const uniquePath = [...new Set(mergedPath)].join(PATH_SEP);

  return {
    ...base,
    PATH: uniquePath,
    NODE_ENV: 'production',
    PORT: String(opts.port),
    ICE_ELECTRON: '1',
    ICE_SERVER_ROOT: getServerRoot(),
    ...(nodeDir ? { ICE_NODE_DIR: nodeDir } : {}),
    ...(useElectronNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  };
}

function httpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      { host, port, path: HEALTHCHECK_PATH, timeout: timeoutMs },
      (res) => {
        res.resume();
        // 任何 HTTP 响应即视为已就绪
        resolve(res.statusCode !== undefined);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(port: number, exited:()=>boolean, host = '127.0.0.1'): Promise<boolean> {
  const start = Date.now();
  while (!exited() && Date.now() - start < HEALTHCHECK_MAX_WAIT_MS) {
    if (await httpProbe(host, port, HEALTHCHECK_TIMEOUT_MS)) return !exited();
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

export async function startServerProcess(
  opts: ServerProcessOptions,
): Promise<ServerProcessHandle> {
  opts.signal?.throwIfAborted();
  const startedAt = Date.now();
  const serverRoot = getServerRoot();
  const entry = path.join(serverRoot, 'dist', 'index.js');
  const useElectronNode = opts.electronRunAsNode !== false;
  const bin = useElectronNode ? process.execPath : (opts.nodeBin || 'node');
  const env = buildServerEnv(opts);

  const child = spawn(bin, [entry], {
    cwd: opts.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    shell: false,
  });
  logStartupTiming('spawned', startedAt);

  const stderrLines: string[] = [];
  const forwardServerLog = (chunk: Buffer, stream: NodeJS.WriteStream) => {
    writeConsole(stream, `[server] ${chunk.toString('utf8')}`);
  };
  child.stdout?.on('data', (b) => forwardServerLog(b, process.stdout));
  child.stderr?.on('data', (b) => {
    const text = b.toString('utf8');
    forwardServerLog(b, process.stderr);
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) stderrLines.push(line.trim());
    }
    if (stderrLines.length > 12) stderrLines.splice(0, stderrLines.length - 12);
  });

  child.on('exit', (code, signal) => {
    writeConsole(process.stderr, `[server] exit code=${code} signal=${signal}\n`);
  });

  let launchError:Error|undefined;
  child.on('error',err=>{ launchError=err; });
  const ready = await waitForServer(opts.port,()=>!!launchError || !!opts.signal?.aborted || child.exitCode!==null || child.signalCode!==null);
  if (!ready || opts.signal?.aborted) {
    if(child.pid) await stopServer(child);
    opts.signal?.throwIfAborted();
    if(launchError)throw launchError;
    const hint = stderrLines.length
      ? `\n最近 server stderr:\n${stderrLines.map((l) => `  ${l}`).join('\n')}`
      : '';
    const bundleHint = !fs.existsSync(entry)
      ? '\n提示：未找到 server-bundle，请先运行 npm run build:desktop:server'
      : '';
    throw new Error(
      `iceCoder server did not become ready on port ${opts.port} within ${HEALTHCHECK_MAX_WAIT_MS}ms${bundleHint}${hint}`,
    );
  }
  logStartupTiming('healthcheck-ready', startedAt);

  return {
    child,
    port: opts.port,
    url: `http://127.0.0.1:${opts.port}`,
    stop: () => stopServer(child),
  };
}

function stopServer(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }

    let settled = false;
    let forceTimer:NodeJS.Timeout|undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };

    child.once('exit', done);

    // 先 SIGTERM，让 server 有机会终止后台 shell / MCP
    try { child.kill('SIGTERM'); } catch { /* ignore */ }

    forceTimer = setTimeout(() => {
      // child.killed only means a signal was sent, not that the process exited.
      // Wait for exit/signalCode; otherwise force-kill the whole server tree.
      if (child.exitCode !== null || child.signalCode !== null) {
        done();
        return;
      }
      if (process.platform === 'win32' && child.pid) {
        try {
          const { spawn: sp } = require('node:child_process') as typeof import('node:child_process');
          const systemRoot = (process.env.SystemRoot || process.env.windir || 'C:\\Windows').trim();
          const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
          sp(taskkill, ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide:true })
            .on('exit', done)
            .on('error', done);
        } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          done();
        }
        return;
      }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done();
    }, 4000);
    forceTimer.unref?.();
  });
}
