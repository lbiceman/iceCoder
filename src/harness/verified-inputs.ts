import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BigIntStats } from 'node:fs';
import { resolveGitExecutable } from '../tools/builtin/git-tool.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProjectCheckpointV3 } from '../types/runtime-checkpoint.js';

export interface InputStamp { receipt: string; digest: string | null; checkpoint?:string; reason?:string }

/** A progress record can bypass a command on resume even before the entire plan passes. */
export function receiptOf(project: ProjectCheckpointV3): string | undefined {
  return verificationReceipt(project.completion.verificationState);
}

export function verificationReceipt(state: ProjectCheckpointV3['completion']['verificationState']): string | undefined {
  if (state?.lastResult?.status !== 'passed' && !state?.commandProgress?.some(p => p.status === 'passed')
      && state?.verifiedMutationVersion == null) return;
  return createHash('sha256').update(JSON.stringify([state.lastResult, state.commandProgress,
    state.verifiedMutationVersion, state.verifiedPlanFingerprint])).digest('hex');
}

// Keep content digests only. Re-enumerate names on every scan so added, deleted
// and ignored local inputs remain visible. Cache identity includes ctime as well as mtime.
const memo = new Map<string, { identity: string; hash: string; entries?: string[] }>();
function remember(file: string, identity: string, hash: string, entries?: string[]) {
  if (memo.size >= 65536) memo.delete(memo.keys().next().value!);
  memo.set(file, { identity, hash, entries });
}

export interface ScanMetrics {
  elapsedMs: number;
  enumerationMs: number;
  files: number;
  metadataOnly: number;
  cacheHits: number;
  bytesRead: number;
  reason?: string;
  directories: Record<string, { bytesRead: number; files: number; readMs: number }>;
}

function packagedOutput(key: string) {
  return /(^|\/)(?:server-bundle|releases?\/(?:[^/]+\/)*?(?:win(?:-\w+)?-unpacked|linux(?:-\w+)?-unpacked))\//i.test(key);
}

function isGenerated(key: string, visible?: Set<string>) {
  if (!visible || visible.has(key)) return false;
  if (packagedOutput(key)) return true;
  if (/(^|\/)node_modules\//.test(key)) return false;
  return /(^|\/)(dist|coverage|\.next)\//.test(key) ||
    /(^|\/)(releases?|\.cache)\/.*\.(exe|dll|dmg|zip|msi|asar|pak|deb|rpm|AppImage|tgz|7z)$/i.test(key);
}
function budget(key: string, fallback: number, ceiling: number) {
  const value = Number(process.env[key]);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, ceiling) : fallback;
}
const signature = (s: BigIntStats) => [s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs].join(':');
function fingerprint(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

// The timeout is always measured from scan start. Allow larger installations
// more time for their extra stat calls, without extending an explicit limit.
export function scanTimeoutMs(entries: number) {
  const automatic = Math.max(6000, Math.min(12000, Math.ceil(entries * 0.15)));
  return budget('ICE_VERIFICATION_TIMEOUT_MS', automatic, 30000);
}

async function fileRow(absolute: string, name: string, stat: BigIntStats, deadline: number, chunk: number) {
  const identity = signature(stat);
  if (!stat.isFile()) throw Error('unsupported file type');
  const saved = memo.get(absolute);
  if (saved?.identity === identity) return [name, String(stat.mode), saved.hash];
  const handle = await fs.open(absolute,'r');
  try {
    const size = Number(stat.size);
    const buffer = Buffer.allocUnsafe(Math.min(size, chunk));
    const digest = createHash('sha256');
    for (let at = 0; at < size;) {
      if (performance.now() > deadline) throw Error('time limit');
      const {bytesRead} = await handle.read(buffer,0,Math.min(size - at, buffer.length),at);
      if (!bytesRead) throw Error('input truncated during scan');
      digest.update(buffer.subarray(0, bytesRead));
      at += bytesRead;
    }
    if (identity !== signature(await handle.stat({bigint:true})) ||
        identity !== signature(await fs.lstat(absolute,{bigint:true}))) {
      throw Error('input changed during scan');
    }
    const hash = digest.digest('hex');
    remember(absolute, identity, hash);
    return [name, String(stat.mode), hash];
  } finally { await handle.close(); }
}

/** One shared byte and wall time allowance for the whole checkpoint, including parallel reads. */
export function createFileDigester(root: string) {
  const deadline = performance.now() + budget('ICE_VERIFICATION_TIMEOUT_MS', 6000, 30000);
  const chunk = budget('ICE_VERIFICATION_CHUNK_KIB', 128, 1024) * 1024;
  let remaining = budget('ICE_VERIFICATION_MAX_MIB', 256, 4096) * 1024 * 1024;
  return async (file: string): Promise<string> => {
    const target = path.resolve(root, file);
    const rel = path.relative(root, target);
    if (!rel || rel === '..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel) || performance.now() > deadline) return '?';
    try {
      if (path.relative(target, await fs.realpath(target))) return '?';
      const stat = await fs.lstat(target, { bigint: true });
      if (!stat.isFile() || (remaining -= Number(stat.size)) < 0) return '?';
      const row = await fileRow(target, rel, stat, deadline, chunk);
      return row[1] + ':' + row[2];
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : '?';
    }
  };
}

// Track ordinary entry points in addition to lockfiles. Never execute a package to resolve it.
function entryCandidates(base: string, pkg: string, raw: string): string[] {
  const entries = new Set(['index.js', 'index.cjs', 'index.mjs']);
  let meta;
  try { meta = JSON.parse(raw); } catch { return []; } // still hash the manifest itself
  const defaults = meta?.exports?.['.'] ?? meta?.exports;
  for (const name of [meta?.main, meta?.module, defaults, defaults?.default, defaults?.import, defaults?.require]) {
    if (typeof name !== 'string' || !name || name.length > 512) continue;
    const resolved = path.resolve(base, pkg, name);
    const relative = path.relative(path.join(base, pkg), resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    entries.add(relative);
    if (!path.extname(relative)) entries.add(relative + '.js');
  }
  return [...entries];
}

async function dependencyEntries(base: string, pkg: string, manifest: string, reserve: (name: string, size: number) => void) {
  const file = path.join(base, manifest);
  const stat = await fs.lstat(file, {bigint:true});
  if (!stat.isFile() || stat.size > 256 * 1024) throw Error('unsafe dependency metadata');
  const identity = signature(stat);
  const saved = memo.get(file);
  let entries = saved?.identity === identity ? saved.entries : undefined;
  if (!entries) {
    reserve(manifest, Number(stat.size));
    const raw = await fs.readFile(file);
    if (identity !== signature(await fs.lstat(file, {bigint:true}))) throw Error('unstable manifest');
    entries = entryCandidates(base, pkg, raw.toString('utf8'));
    remember(file, identity, fingerprint(raw), entries);
  }
  // Cache candidates, not their existence. New implicit entry points must invalidate old receipts.
  const found = [];
  for (const entry of entries) {
    const name = path.join(pkg, entry);
    if (name === manifest) continue;
    const target = path.join(base, name);
    try {
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || path.relative(target, await fs.realpath(target))) throw Error('linked dependency entry');
      if (stat.isFile()) found.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return found;
}

// A session can be rooted inside a monorepo or a linked worktree. Look for
// the marker only. Git commands and file enumeration stay scoped to root.
async function hasGitAncestor(root: string) {
  while (path.dirname(root) !== root) {
    root = path.dirname(root);
    try {
      await fs.lstat(path.join(root,'.git'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}

async function gitIdentity(root:string, deadline:number) {
  const env = {...process.env, GIT_TERMINAL_PROMPT:'0', GIT_OPTIONAL_LOCKS:'0'};
  for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR']) delete (env as NodeJS.ProcessEnv)[key];
  const read = async (args:string[]) => (await promisify(execFile)(resolveGitExecutable(), args, {
    cwd:root, env, timeout:Math.max(1,Math.floor(deadline-performance.now())),
    windowsHide:true, encoding:'buffer', maxBuffer:8*1024*1024,
  })).stdout;
  const [head,index,visible] = await Promise.all([
    read(['status','--porcelain=v2','--branch','--untracked-files=no','-z','--','.']),
    read(['ls-files','--stage','-z','--','.']),
    read(['ls-files','--cached','--others','--exclude-standard','-z','--','.']),
  ]);
  const branch = head.toString('utf8').split('\0').filter(row => /^# branch\.(oid|head) /.test(row));
  if (!branch.length) throw Error('Missing Git state');
  return { revision: fingerprint(Buffer.concat([Buffer.from(JSON.stringify(branch)),index])),
    visible: new Set(visible.toString('utf8').split('\0')) };
}

export async function scanInputs(root: string, checkpoint?:string, report?: (metrics: ScanMetrics) => void): Promise<{digest:string|null;reason?:string}> {
  const start = performance.now();
  const metrics: ScanMetrics = { elapsedMs:0, enumerationMs:0, files:0, metadataOnly:0,
    cacheHits:0, bytesRead:0, directories:Object.create(null) };
  const limit = budget('ICE_VERIFICATION_MAX_MIB', 256, 4096) * 1024 * 1024;
  const fail = (reason:string) => { metrics.reason = reason; return {digest:null,reason}; };
  const directory = (file:string) => {
    const key = file.split(path.sep, 2)[0];
    return metrics.directories[key] ??= { bytesRead:0, files:0, readMs:0 };
  };
  const reserve = (file:string, bytes:number) => {
    if (bytes + metrics.bytesRead > limit) throw Error('byte limit');
    metrics.bytesRead += bytes;
    if (report) directory(file).bytesRead += bytes;
  };
  const hash = createHash('sha256').update('workspace-inputs-v7');
  const chunk = budget('ICE_VERIFICATION_CHUNK_KIB', 128, 1024) * 1024;
  const maxDependencies = budget('ICE_VERIFICATION_MAX_DEPENDENCIES', 8192, 65536);
  let dependencies = 0;
  const maxEntries = budget('ICE_VERIFICATION_MAX_ENTRIES', 131072, 262144);
  let deadline = start + scanTimeoutMs(0);
  const files: string[] = [];
  const dirs = [''];
  // Hash package manifests and declared entries. Cover the rest of each installed
  // package by file identity, including dynamic imports and non-code assets.
  const installed = new Set<string>();
  const content = new Set<string>();
  const packageRoots = new Set<string>();
  const packageLists = new Set<string>();
  const shims: string[] = [];
  const stateFiles = new Set<string>();
  let sessionLogs: string | undefined;
  if (typeof checkpoint === 'string' && checkpoint.endsWith('.checkpoint.json')) {
    const prefix = checkpoint.slice(0,-'.checkpoint.json'.length);
    const session = path.basename(prefix).replace(/[^A-Za-z0-9._-]/g, '_').slice(0,80);
    if (session && session !== '.' && session !== '..') {
      sessionLogs = path.join(path.dirname(prefix), 'tool-output', session);
    }
    for (const suffix of ['','.previous','.lock','.replace','.replace.json','.legacy.backup.json']) stateFiles.add(checkpoint+suffix);
    for (const suffix of ['.checkpoint-index.json','.telemetry.jsonl','.structured.json']) stateFiles.add(prefix+suffix);
  }
  try {
    const base = await fs.realpath(root);
    const atRoot = await fs.readdir(base, {withFileTypes:true});
    let visible: Set<string> | undefined;
    if (atRoot.some(item => item.name === '.git') || await hasGitAncestor(base)) {
      try {
        const state = await gitIdentity(base, deadline);
        hash.update(state.revision);
        visible = state.visible;
      } catch { return fail(performance.now() >= deadline ? 'time limit' : 'Git revision or index unavailable'); }
    }
    // Bound directory concurrency separately from package and file IO.
    for (let offset = 0; offset < dirs.length;) {
      deadline = start + scanTimeoutMs(dirs.length + files.length + shims.length);
      if (performance.now() > deadline) return fail('time limit');
      const batch = dirs.slice(offset, offset + 32);
      offset += batch.length;
      const pages = await Promise.all(batch.map(async dir => {
        const absolute = path.join(base, dir);
        if (!dir) return atRoot;
        if (path.relative(absolute, await fs.realpath(absolute))) throw Error('linked directory');
        const items = await fs.readdir(absolute, {withFileTypes:true});
        if (packageRoots.has(dir) && items.some(item => item.name === 'package.json')) {
          const manifest = path.join(dir,'package.json');
          for (const entry of await dependencyEntries(base,dir,manifest,reserve)) content.add(entry);
        }
        return items;
      }));
      for (const [index, dir] of batch.entries()) {
        for (const item of pages[index]) {
          if (item.name === '.git') continue;
          const file = path.join(dir,item.name);
          if (stateFiles.has(file)) continue;
          // A failed inspection can spill its diagnostic output between a pass
          // and the final answer. Limit this exclusion to the active session.
          if (dir === sessionLogs && item.isFile() && /^[A-Za-z0-9._-]{1,80}\.log$/.test(item.name)) continue;
          const dependency = installed.has(dir);
          const modules = item.name === 'node_modules' && !packagedOutput(file.split(path.sep).join('/') + '/');
          if (item.isDirectory()) {
            // Unlinked package-manager stores and volatile caches are not installed
            // packages. A link from an installed package always fails closed below.
            if (packageLists.has(dir) && ['.pnpm','.cache','.vite','.vite-temp'].includes(item.name)) continue;
            if (modules) {
              files.push(file);
              packageLists.add(file);
            } else if (packageLists.has(dir)) {
              if (item.name.startsWith('@')) packageLists.add(file);
              else if (!item.name.startsWith('.')) {
                if (++dependencies > maxDependencies) return fail('dependency limit');
                packageRoots.add(file);
              }
            }
            if (dependency || modules) installed.add(file);
            dirs.push(file);
          } else if (item.isSymbolicLink() && dependency && path.basename(dir) === '.bin'
              && packageLists.has(path.dirname(dir))) {
            // POSIX npm shims normally point directly at a script in a sibling package.
            shims.push(file);
          } else if (item.isFile()) {
            if (dependency && (item.name === 'package.json' || packageLists.has(dir))) content.add(file);
            files.push(file);
          } else return fail(dependency || modules ? 'linked dependency' : 'link or special file');
          if (dirs.length + files.length + shims.length > maxEntries) return fail('entry limit');
        }
      }
    }
    deadline = start + scanTimeoutMs(dirs.length + files.length + shims.length);
    if (shims.length) {
      const covered = new Set(files);
      for (const shim of shims.sort()) {
        if (performance.now() > deadline) return fail('time limit');
        const absolute = path.join(base,shim);
        const link = await fs.readlink(absolute);
        const target = path.relative(base,path.resolve(path.dirname(absolute),link));
        // No link chains, external paths, unscanned caches or directory aliases.
        if (!covered.has(target) || !installed.has(path.dirname(target)) ||
            path.basename(target) === 'node_modules') return fail('linked dependency');
        content.add(target);
        hash.update(JSON.stringify([shim,link]));
      }
    }
    metrics.enumerationMs = Math.round(performance.now() - start);
    files.sort();
    metrics.files = files.length;
    for (let i = 0; i < files.length; i += 128) {
      if (performance.now() > deadline) return fail('time limit');
      const names = files.slice(i,i+128);
      const paths = names.map(name => path.join(base, name));
      const stats = await Promise.all(paths.map(file => fs.lstat(file,{bigint:true})));
      const metadataOnly = names.map(name => {
        const key = name.split(path.sep).join('/');
        return isGenerated(key,visible) || (installed.has(path.dirname(name)) &&
          !content.has(name) && !visible?.has(key));
      });
      stats.forEach((stat,j) => {
        if (report) directory(names[j]).files++;
        if (metadataOnly[j] || !stat.isFile()) metrics.metadataOnly++;
        else if (memo.get(paths[j])?.identity === signature(stat)) metrics.cacheHits++;
        else reserve(names[j], Number(stat.size));
      });
      // Most installed files only need their stat signature. Avoid opening them
      // or scheduling a second async operation for every metadata record.
      const rows = await Promise.all(names.map((name,j) => {
        const stat = stats[j];
        if ((stat.isDirectory() && path.basename(name) === 'node_modules') ||
            (stat.isFile() && metadataOnly[j])) return [name, signature(stat)];
        const at = report ? performance.now() : 0;
        const result = fileRow(paths[j],name,stat,deadline,chunk);
        return report ? result.then(row => {
          directory(name).readMs += Math.round(performance.now() - at);
          return row;
        }) : result;
      }));
      hash.update(JSON.stringify(rows));
    }
    if (performance.now() > deadline) return fail('time limit');
    return {digest:hash.digest('hex')};
  } catch (error) {
    if (error instanceof Error && ['byte limit','linked directory','linked dependency entry','unsafe dependency metadata'].includes(error.message)) return fail(error.message);
    return fail(performance.now() > deadline ? 'time limit' : 'unreadable or unstable input');
  } finally {
    metrics.elapsedMs = Math.round(performance.now() - start);
    report?.(metrics);
  }
}

export async function inputDigest(root:string, checkpoint?:string) {
  return (await scanInputs(root, checkpoint)).digest;
}
