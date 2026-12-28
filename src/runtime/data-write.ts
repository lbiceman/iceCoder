import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { accessDenied, isRuntimeFile, prepareDataFile, repairTarget } from './windows-data-access.js';

/** Never replace a configuration created by another process at first launch. */
export async function seedDataFile(file: string, contents: string): Promise<boolean> {
  try {
    await fs.writeFile(file, contents, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

function retryable(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return process.platform === 'win32' && (accessDenied(error) || code === 'EBUSY' || code === 'EEXIST');
}

type WriteScope = 'auto' | 'session' | 'workspace';

/** Keep the previous file in place on every failure, including sharing violations. */
export async function publishDataFile(tmp: string, file: string, canCommit?: () => boolean, scope: WriteScope = 'auto') {
  const waits = [25, 75, 175, 325];
  for (let attempt = 0; ; attempt++) {
    if (canCommit && !canCommit()) throw new Error('stale_memory_commit');
    try {
      await fs.rename(tmp, file);
      return;
    } catch (error) {
      if (!retryable(error) || attempt >= waits.length) throw error;
      if (attempt === 0 && accessDenied(error) && scope !== 'workspace') {
        if (isRuntimeFile(file)) await prepareDataFile(file).catch(() => {});
        else if (scope === 'session') {
          // Custom session stores may be outside ICE_DATA_DIR. Never grant ACLs there.
          const stat = await repairTarget(file, false).catch(() => undefined);
          if (stat && !(stat.mode & 0o200)) await fs.chmod(file, stat.mode | 0o200);
        }
      }
      await delay(waits[attempt]);
    }
  }
}

export async function writeFileAtomic(
  file: string, data: string | Uint8Array, encoding: BufferEncoding = 'utf-8',
  canCommit?: () => boolean, scope: WriteScope = 'auto',
) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, '.ice-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(tmp, data, { encoding, flag: 'wx', mode: 0o600 });
    await publishDataFile(tmp, file, canCommit, scope);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

export function writeSessionFileAtomic(file: string, data: string | Uint8Array) {
  return writeFileAtomic(file, data, 'utf8', undefined, 'session');
}

export async function appendDataLog(file: string, line: string) {
  // Retry only opening a denied log. A partial write must not duplicate an event.
  const handle = await fs.open(file, 'a', 0o600).catch(async error => {
    if (process.platform !== 'win32' || !accessDenied(error) || !isRuntimeFile(file)) throw error;
    await prepareDataFile(file);
    return fs.open(file, 'a', 0o600);
  });
  try { await handle.writeFile(line, 'utf8'); }
  finally { await handle.close(); }
}
