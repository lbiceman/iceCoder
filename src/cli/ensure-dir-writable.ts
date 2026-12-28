import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { accessDenied, grantDataModify } from '../runtime/windows-data-access.js';
import { readPersistedDataDirectory } from '../runtime/shell-identity.js';

export async function checkWrite(dir: string) {
  const target = path.join(dir, '.ice-write-' + randomUUID());
  const tmp = target + '.tmp';
  try {
    await fs.writeFile(target, '', { flag: 'wx', mode: 0o600 });
    await fs.writeFile(tmp, 'ok', { flag: 'wx', mode: 0o600 });
    await fs.rename(tmp, target);
    await fs.unlink(target);
  } catch (error) {
    await Promise.all([target, tmp].map(file => fs.unlink(file).catch(() => {})));
    throw error;
  }
}

export async function probeDirAtomicWrite(dir: string): Promise<boolean> {
  try { await checkWrite(dir); return true; }
  catch { return false; }
}

export class DataDirPermissionError extends Error {
  constructor(readonly dataDir: string, cause?: unknown) {
    super(`无法写入数据目录 ${dataDir}。请检查当前用户是否有修改权限，或选择个人目录下的专用文件夹。`, { cause });
    this.name = 'DataDirPermissionError';
  }
}

// A custom path might be an unrelated directory. Only repair an existing
// app data directory, never its parent or an entire tree of user documents.
async function ownedDirectory(dir: string) {
  if (/^(\.icecoder|icecoder|icecodercache)$/i.test(path.basename(dir))) return true;
  if (!process.env.ICE_DATA_DIR) return false;
  const root = path.resolve(process.env.ICE_DATA_DIR);
  const rel = path.relative(root, dir);
  if (rel && !/^(sessions|runtime|agents|skills|memory|memory-files|user-memory|output|imagesCache|mcpCache)$/i.test(rel)) return false;
  const configured = readPersistedDataDirectory();
  if (configured && !path.relative(configured, root)) return true;
  return (await fs.stat(path.join(root, 'config.json')).catch(() => undefined))?.isFile() === true;
}

export async function ensureDirWritable(dir: string): Promise<void> {
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await checkWrite(dir);
  } catch (error) {
    if (!accessDenied(error)) throw error;
    if (process.platform === 'win32' && await ownedDirectory(dir) &&
        await grantDataModify(dir, true).catch(() => false) && await probeDirAtomicWrite(dir)) return;
    throw new DataDirPermissionError(dir, error);
  }
}
