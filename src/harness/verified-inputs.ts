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
  const state = project.completion.verificationState;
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

async function fileRow(root: string, name: string, stat: BigIntStats, generated: boolean, deadline: number, chunk: number) {
  const absolute = path.join(root, name);
  const identity = signature(stat);
  if ((stat.isDirectory() && path.basename(name) === 'node_modules') ||
      (stat.isFile() && generated)) {
    return [name, identity];
  }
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
      const row = await fileRow(root, rel, stat, false, deadline, chunk);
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

async function gitIdentity(root:string, deadline:number) {
  const env = {...process.env, GIT_TERMINAL_PROMPT:'0', GIT_OPTIONAL_LOCKS:'0'};
  for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR']) delete (env as NodeJS.ProcessEnv)[key];
  const read = async (args:string[]) => (await promisify(execFile)(resolveGitExecutable(), args, {
    cwd:root, env, timeout:Math.max(1,Math.floor(deadline-performance.now())),
    windowsHide:true, encoding:'buffer', maxBuffer:8*1024*1024,
  })).stdout;
  const [head,index,visible] = await Promise.all([
    read(['status','--porcelain=v2','--branch','--untracked-files=no','-z']),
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
  const hash = createHash('sha256').update('workspace-inputs-v6');
  const chunk = budget('ICE_VERIFICATION_CHUNK_KIB', 128, 1024) * 1024;
  const maxDependencies = budget('ICE_VERIFICATION_MAX_DEPENDENCIES', 8192, 65536);
  let dependencies = 0;
  const maxEntries = budget('ICE_VERIFICATION_MAX_ENTRIES', 65536, 262144);
  const deadline = performance.now() + budget('ICE_VERIFICATION_TIMEOUT_MS', 6000, 30000);
  const files: string[] = [];
  const dirs = [''];
  const stateFiles = new Set<string>();
  if (typeof checkpoint === 'string' && checkpoint.endsWith('.checkpoint.json')) {
    const prefix = checkpoint.slice(0,-'.checkpoint.json'.length);
    for (const suffix of ['','.previous','.lock','.replace','.replace.json','.legacy.backup.json']) stateFiles.add(checkpoint+suffix);
    for (const suffix of ['.checkpoint-index.json','.telemetry.jsonl','.structured.json']) stateFiles.add(prefix+suffix);
  }
  try {
    const base = await fs.realpath(root);
    const atRoot = await fs.readdir(base, {withFileTypes:true});
    let visible: Set<string> | undefined;
    if (atRoot.some(item => item.name === '.git')) {
      try {
        const state = await gitIdentity(base, deadline);
        hash.update(state.revision);
        visible = state.visible;
      } catch { return fail(performance.now() >= deadline ? 'time limit' : 'Git revision or index unavailable'); }
    }
    // Bound directory concurrency separately from package and file IO.
    for (let offset = 0; offset < dirs.length;) {
      if (performance.now() > deadline) return fail('time limit');
      const batch = dirs.slice(offset, offset + 32);
      offset += batch.length;
      const pages = await Promise.all(batch.map(async dir => {
        const absolute = path.join(base, dir);
        if (!dir) return atRoot;
        if (path.relative(absolute, await fs.realpath(absolute))) throw Error('linked directory');
        return fs.readdir(absolute, {withFileTypes:true});
      }));
      for (const [index, dir] of batch.entries()) {
        for (const item of pages[index]) {
          if (item.name === '.git') continue;
          const file = path.join(dir,item.name);
          if (stateFiles.has(file)) continue;
          if (item.isDirectory() && item.name === 'node_modules'
              && !(visible && packagedOutput(file.split(path.sep).join('/')))) {
            files.push(file);
            // A package can be replaced in-place without touching the root lockfile.
            // Include installed manifests, including scoped and nested dependencies.
            const packageDirs = [file];
            for (const folder of packageDirs) {
              if (performance.now() > deadline) return fail('time limit');
              const children = await fs.readdir(path.join(base,folder),{withFileTypes:true});
              const packages: string[] = [];
              for (const child of children) {
                if (child.name.startsWith('.')) continue;
                const packagePath = path.join(folder,child.name);
                if (child.isSymbolicLink()) return fail('linked dependency');
                if (!child.isDirectory()) continue;
                if (++dependencies > maxDependencies) return fail('dependency limit');
                if (child.name.startsWith('@')) packageDirs.push(packagePath);
                else packages.push(packagePath);
              }
              for (let i=0; i<packages.length; i+=32) {
                if (performance.now() > deadline) return fail('time limit');
                await Promise.all(packages.slice(i,i+32).map(async pkg => {
                  for (const leaf of ['package.json','node_modules']) {
                    const relative = path.join(pkg,leaf);
                    try {
                      if (leaf === 'package.json') {
                        files.push(relative, ...await dependencyEntries(base, pkg, relative, reserve));
                      }
                      else if ((await fs.lstat(path.join(base,relative))).isDirectory()) packageDirs.push(relative);
                      else throw Error('unsafe dependency metadata');
                    } catch (err) {
                      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
                    }
                  }
                }));
                if (dirs.length + files.length > maxEntries) return fail('entry limit');
              }
            }
            // Detect in-place package manager changes without walking every dependency.
            for (const manifest of ['.package-lock.json','.modules.yaml','.yarn-integrity']) {
              const relative = path.join(file,manifest);
              try {
                if (!(await fs.lstat(path.join(base,relative))).isFile()) return fail('linked dependency metadata');
                files.push(relative);
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
              }
            }
          }
          else if (item.isDirectory()) dirs.push(file);
          else if (item.isFile()) files.push(file);
          else return fail('link or special file');
          if (dirs.length + files.length > maxEntries) return fail('entry limit');
        }
      }
    }
    metrics.enumerationMs = Math.round(performance.now() - start);
    files.sort();
    metrics.files = files.length;
    for (let i = 0; i < files.length; i += 64) {
      if (performance.now() > deadline) return fail('time limit');
      const names = files.slice(i,i+64);
      const stats = await Promise.all(names.map(n => fs.lstat(path.join(base,n),{bigint:true})));
      // Only known, Git-ignored build outputs use full stat identity instead
      // of reading bytes. Local configuration and other ignored inputs are hashed.
      const generated = names.map(name => isGenerated(name.split(path.sep).join('/'), visible));
      stats.forEach((stat,j) => {
        if (report) directory(names[j]).files++;
        if (generated[j] || !stat.isFile()) metrics.metadataOnly++;
        else if (memo.get(path.join(base,names[j]))?.identity === signature(stat)) metrics.cacheHits++;
        else reserve(names[j], Number(stat.size));
      });
      const rows = await Promise.all(names.map(async (name,j) => {
        const at = report ? performance.now() : 0;
        const row = await fileRow(base,name,stats[j],generated[j],deadline,chunk);
        if (report) directory(name).readMs += Math.round(performance.now() - at);
        return row;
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
