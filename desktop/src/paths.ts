/**
 * 桌面端路径解析（与 src/cli/paths.ts 解耦，独立编译）。
 * 数据目录指针、默认工作区写入与 npm 包相同的共享壳目录（%APPDATA%/iceCoder），
 * 不得只用 Electron userData，否则 iceCoder start 读不到。
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { app } from 'electron';
import { getServerRoot } from './constants';

const WORKSPACE_FILE = 'workspace.json';
const DATA_DIR_FILE = 'data-directory.json';

/** 必须与 src/runtime/shell-identity.ts 的 resolveSharedShellDir 保持一致。 */
export function resolveSharedShellDir(): string {
  const override = process.env.ICE_SHELL_IDENTITY_DIR?.trim();
  if (override) return path.resolve(override);
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim()
      || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'iceCoder');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'iceCoder');
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(xdg, 'iceCoder');
}

function identityReadCandidates(fileName: string): string[] {
  const shared = path.join(resolveSharedShellDir(), fileName);
  if (process.env.ICE_SHELL_IDENTITY_DIR?.trim()) return [shared];
  const base = path.dirname(resolveSharedShellDir());
  return [...new Set([shared,
    path.join(base, 'iceCoder消息', fileName),
    path.join(base, 'icecoder-desktop', fileName),
    path.join(app.getPath('userData'), fileName),
  ])];
}

function readIdentityJson(fileName: string): unknown | null {
  for (const file of identityReadCandidates(fileName)) {
    if (!fs.existsSync(file)) continue;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // 尝试下一候选
    }
  }
  return null;
}

export function writeIdentityJson(fileName: 'workspace.json' | 'data-directory.json' | 'screen-ping.json', value: unknown): void {
  const file = path.join(resolveSharedShellDir(), fileName);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
    if (process.platform === 'win32') {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.nlink === 1 && !(stat.mode & 0o200)
        && !path.relative(file, fs.realpathSync.native(file))) fs.chmodSync(file, stat.mode | 0o200);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* Keep the original error. */ }
    throw error;
  }
}

/** 用户选定的工作区目录（绝对路径），未设置时返回 null。 */
export function readWorkspace(): string | null {
  try {
    const raw = readIdentityJson(WORKSPACE_FILE) as { workspace?: unknown } | null;
    const ws = typeof raw?.workspace === 'string' ? raw.workspace : null;
    if (!ws) return null;
    if (!fs.existsSync(ws)) return null;
    return path.resolve(ws);
  } catch {
    return null;
  }
}

export function writeWorkspace(workspace: string | null): void {
  writeIdentityJson(WORKSPACE_FILE, { workspace });
}

/** 用户选择的 iceCoder 数据目录；未设置时返回 null（使用 ~/\.iceCoder）。 */
export function readDataDirectory(): string | null {
  try {
    const raw = readIdentityJson(DATA_DIR_FILE) as { dataDir?: unknown } | null;
    const dataDir = typeof raw?.dataDir === 'string' ? raw.dataDir.trim() : '';
    if (!dataDir || !path.isAbsolute(dataDir)) return null;
    return path.resolve(dataDir);
  } catch {
    return null;
  }
}

/** 保存用户选择的 iceCoder 数据目录；传 null 可恢复默认 ~/\.iceCoder。 */
export function writeDataDirectory(dataDir: string | null): void {
  const normalized = dataDir?.trim();
  if (normalized && !path.isAbsolute(normalized)) {
    throw new Error('数据目录必须是绝对路径');
  }
  writeIdentityJson(
    DATA_DIR_FILE,
    { dataDir: normalized ? path.resolve(normalized) : null },
  );
}

/** iceCoder 数据目录（设置页配置，未设置时 ~/\.iceCoder）。 */
export function resolveDataDirectory(): string {
  return readDataDirectory() ?? path.join(os.homedir(), '.iceCoder');
}

/** 启动 server 的子进程 cwd：数据目录存在则使用它，否则用用户目录兜底。 */
export function resolveServerCwd(): string {
  const dataDir = resolveDataDirectory();
  try {
    if (fs.statSync(dataDir).isDirectory()) return dataDir;
  } catch {
    // 数据目录不存在或不可访问时，使用稳定存在的用户目录启动 server。
  }
  return os.homedir();
}

/** server-bundle 是否就绪（dist/index.js 存在）。 */
export function isServerBundleReady(): boolean {
  const entry = path.join(getServerRoot(), 'dist', 'index.js');
  return fs.existsSync(entry);
}
