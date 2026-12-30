import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const user = createHash('sha256').update(homedir()).digest('hex').slice(0, 16);
const base = path.join(tmpdir(), 'icecoder-claims-' + user);
const instance = process.pid + '-' + randomUUID();
const owned = new Set<string>();

// Windows reports a file being unlinked as EPERM until other readers release
// their handles. Retry briefly, treating only a confirmed ENOENT as absence.
// This path is synchronous so callers cannot observe a partially held lease.
const pause = new Int32Array(new SharedArrayBuffer(4));
function duringRemoval<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || attempt === 4 ||
          (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      Atomics.wait(pause, 0, 0, 1 << attempt);
    }
  }
}

function remove(file: string) {
  try { duringRemoval(() => unlinkSync(file)); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export function processExited(pid: number) {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/** Local host only. A unique filename prevents cleanup of a dead writer from
 * accidentally deleting its successor. Never expire a live, suspended process. */
export function readClaims<T>(group: string, skipOwn = true, exclude?: string): T[] {
  const dir = path.join(base, group);
  const rows: T[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return rows;
    throw err;
  }
  for (const name of names) {
    if (!/^\d+-[a-f0-9-]+\.json(?:\.tmp)?$/.test(name)) continue;
    const file = path.join(dir, name);
    if (file === exclude || (skipOwn && owned.has(file))) continue;
    if (processExited(Number(name.split('-', 1)[0]))) {
      remove(file);
      continue;
    }
    // A crash between write and rename leaves an unpublished file. Never read
    // a live writer's temporary record or reclaim it just because it is old.
    if (name.endsWith('.tmp')) continue;
    try { rows.push(JSON.parse(duringRemoval(() => readFileSync(file, 'utf8'))) as T); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  }
  return rows;
}

// Publish before scanning. Overlapping contenders can both back off, but
// cannot both enter. The temporary file is invisible until fully written.
export function tryClaim<T>(group: string, value: T, conflicts: (other: T) => boolean, skipOwn = true) {
  const dir = path.join(base, group);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, instance + '-' + randomUUID() + '.json');
  const release = () => {
    if (!owned.has(file)) return;
    remove(file);
    owned.delete(file);
  };
  try {
    writeFileSync(file + '.tmp', JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    renameSync(file + '.tmp', file);
    owned.add(file);
    const conflict = readClaims<T>(group, skipOwn, file).find(conflicts);
    if (conflict !== undefined) {
      release();
      return { ok: false as const, conflict };
    }
    return { ok: true as const, release };
  } catch (err) {
    release();
    remove(file + '.tmp');
    throw err;
  }
}

/** Serialize read-modify-replace transactions, including distinct store instances. */
export async function withStoreClaim<T>(file: string, operation: () => Promise<T>,
  { timeoutMs = 5000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
  let parent = path.dirname(path.resolve(file));
  while (true) {
    try {
      parent = path.join(realpathSync.native(parent), path.relative(parent, file));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(parent) === parent) throw err;
      parent = path.dirname(parent);
    }
  }
  const key = parent;
  const group = createHash('sha256').update(process.platform === 'win32' ? key.toLowerCase() : key).digest('hex');
  const end = performance.now() + timeoutMs;
  let backoff = 10;
  do {
    signal?.throwIfAborted();
    const claim = tryClaim(group, true, () => true, false);
    if (claim.ok) {
      try { return await operation(); } finally { claim.release(); }
    }
    const remaining = end - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(remaining, backoff + Math.floor(Math.random() * 20)), undefined, { signal });
    if (timeoutMs > 5000) backoff = Math.min(100, backoff * 2);
  } while (performance.now() < end);
  throw Error('等待数据文件写入超时，请稍后重试。');
}
