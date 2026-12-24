import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { resolveGitExecutable } from '../tools/builtin/git-tool.js';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  'release',
  'releases',
  'runtime',
  'target',
  'bin',
  'obj',
  'artifacts',
  'tmp',
  'temp',
  '.cache',
  '.turbo',
  '.nx',
  '.gradle',
  '.venv',
  'venv',
  '.ice',
  '__pycache__',
  '.next',
  'vendor',
]);

export interface WorkspaceFileInventory extends Map<string, {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  contentHash: string;
}> {
  /** false 表示扫描期间至少一个目录或候选文件无法读取。 */
  complete: boolean;
  /** 本次扫描实际读取文件内容的次数。元数据未变时为 0。 */
  contentReads: number;
  /**
   * 非空时清单只覆盖这些相对路径（命令能解析出的写入目标）。
   * 未设置表示全树扫描。前后两次对比必须使用同一范围。
   */
  scopeRelPaths?: string[];
  /** 命令判定为不写工作区，没有扫描；命令结束后也不扫，按无改动处理。 */
  readOnlyCommand?: boolean;
}

export interface ListWorkspaceInventoryOptions {
  /** 元数据（size/mtime/ctime）未变时复用 contentHash，不再读文件。 */
  baseline?: WorkspaceFileInventory;
  /** 只扫描这些相对路径；为空则全树。 */
  scopeRelPaths?: readonly string[];
  /**
   * 不计入清单的绝对目录（如会话目录）。checkpoint / 工具输出落盘是 Harness 自己写的，
   * 会话目录在工作区内时，异步写入会被误判为命令改动了工作区。
   */
  excludeDirs?: readonly string[];
}

function normalizeDirKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideExcludedDir(abs: string, excluded: ReadonlySet<string>): boolean {
  if (excluded.size === 0) return false;
  let current = normalizeDirKey(abs);
  for (;;) {
    if (excluded.has(current)) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
interface ContentHashEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  contentHash: string;
}
/** 按工作区根复用：同一进程里后一轮命令不必重读未改文件。校验仍看 size/mtime/ctime。 */
const LAST_FULL_INVENTORY_ROOT_LIMIT = 4;
const lastFullInventories = new Map<string, WorkspaceFileInventory>();
const contentHashCache = new Map<string, ContentHashEntry>();
export const WORKSPACE_CONTENT_HASH_MAX_BYTES = 4 * 1024 * 1024;
export const WORKSPACE_CONTENT_HASH_CACHE_LIMIT = 512;

export const inventoryHashCount = () => contentHashCache.size;

export function readOnlyCommandInventory(): WorkspaceFileInventory {
  return Object.assign(emptyInventory(), { readOnlyCommand: true });
}
function emptyInventory(scopeRelPaths?: string[]): WorkspaceFileInventory {
  return Object.assign(new Map(), {
    complete: true,
    contentReads: 0,
    scopeRelPaths,
  }) as WorkspaceFileInventory;
}

function cloneInventory(source: WorkspaceFileInventory): WorkspaceFileInventory {
  const copy = emptyInventory(source.scopeRelPaths ? [...source.scopeRelPaths] : undefined);
  copy.complete = source.complete;
  for (const [rel, info] of source) copy.set(rel, { ...info });
  return copy;
}

function isEnoent(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: string }).code === 'ENOENT';
}

interface WalkIgnoreRules {
  /** 相对工作区根的目录（posix），进入即跳过 */
  skipDirRels: Set<string>;
  /** 任意层级的目录名 */
  skipDirNames: Set<string>;
  /** 任意层级的后缀，如 `.log` */
  skipSuffixes: Set<string>;
  /** 仅工作区根下的后缀，如 `/*.tgz` */
  rootSkipSuffixes: Set<string>;
}

function parseWalkIgnoreRules(text: string): WalkIgnoreRules {
  const rules: WalkIgnoreRules = {
    skipDirRels: new Set(),
    skipDirNames: new Set(),
    skipSuffixes: new Set(),
    rootSkipSuffixes: new Set(),
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const rooted = line.startsWith('/');
    let pat = rooted ? line.slice(1) : line;
    if (pat.endsWith('/*')) pat = pat.slice(0, -2);
    else if (pat.endsWith('/')) pat = pat.slice(0, -1);
    if (!pat || pat.includes('**') || pat.includes('?') || pat.includes('[')) continue;
    if (pat.startsWith('*.') && !pat.includes('/')) {
      const suffix = pat.slice(1);
      if (rooted) rules.rootSkipSuffixes.add(suffix);
      else rules.skipSuffixes.add(suffix);
      continue;
    }
    if (pat.includes('*')) continue;
    if (pat.includes('/')) {
      rules.skipDirRels.add(pat);
      continue;
    }
    if (!pat.includes('.')) rules.skipDirNames.add(pat);
    else if (pat.startsWith('.')) rules.skipDirNames.add(pat);
  }
  return rules;
}

function mergeWalkIgnoreRules(into: WalkIgnoreRules, extra: WalkIgnoreRules): void {
  for (const v of extra.skipDirRels) into.skipDirRels.add(v);
  for (const v of extra.skipDirNames) into.skipDirNames.add(v);
  for (const v of extra.skipSuffixes) into.skipSuffixes.add(v);
  for (const v of extra.rootSkipSuffixes) into.rootSkipSuffixes.add(v);
}

async function loadWalkIgnoreRules(root: string): Promise<WalkIgnoreRules | null> {
  const files = [path.join(root, '.gitignore'), path.join(root, '.git', 'info', 'exclude')];
  let rules: WalkIgnoreRules | null = null;
  for (const file of files) {
    try {
      const text = await fs.readFile(file, 'utf8');
      const parsed = parseWalkIgnoreRules(text);
      if (!rules) rules = parsed;
      else mergeWalkIgnoreRules(rules, parsed);
    } catch {
      /* 没有 ignore 文件 */
    }
  }
  return rules;
}

function shouldSkipWalkDir(relPosix: string, name: string, rules: WalkIgnoreRules | null): boolean {
  if (SKIP_DIRS.has(name)) return true;
  if (!rules) return false;
  if (rules.skipDirNames.has(name)) return true;
  if (rules.skipDirRels.has(relPosix)) return true;
  return false;
}

function shouldSkipWalkFile(relPosix: string, name: string, rules: WalkIgnoreRules | null): boolean {
  if (!rules) return false;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  const suffix = name.slice(dot);
  if (rules.skipSuffixes.has(suffix)) return true;
  if (!relPosix.includes('/') && rules.rootSkipSuffixes.has(suffix)) return true;
  return false;
}

function isSkippedInventoryRel(rel: string): boolean {
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (SKIP_DIRS.has(part)) return true;
    if (part.startsWith('.') && part !== '.env' && part !== '.gitignore' && i < parts.length - 1) {
      return true;
    }
  }
  return false;
}

const GIT_LS_FILES_TIMEOUT_MS = 4_000;
const GIT_LS_FILES_MAX_BUFFER = 16 * 1024 * 1024;

// A non-repository workspace is common for standalone tasks. Avoid spawning Git
// on every shell command, but honor parent repositories, linked worktrees and git init.
async function mayHaveRepository(root: string) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return true;
  let dir = await fs.realpath(root);
  for (;;) {
    try { await fs.access(path.join(dir, '.git')); return true; }
    catch (error) { if (!isEnoent(error)) return true; }
    const parent = path.dirname(dir);
    if (dir === parent) return false;
    dir = parent;
  }
}

async function listGitInventoryPaths(root: string): Promise<string[] | null> {
  try {
    if (!await mayHaveRepository(root)) return null;
    const { stdout } = await execFileAsync(
      resolveGitExecutable(),
      ['-C', root, '--no-pager', 'ls-files', '-z', '-co', '--exclude-standard'],
      {
        timeout: GIT_LS_FILES_TIMEOUT_MS,
        maxBuffer: GIT_LS_FILES_MAX_BUFFER,
        windowsHide: true,
      },
    );
    const rels: string[] = [];
    for (const rel of String(stdout).split('\0')) {
      if (!rel || isSkippedInventoryRel(rel)) continue;
      rels.push(rel.replace(/\\/g, '/'));
    }
    return rels;
  } catch {
    return null;
  }
}

function rememberLastFullInventory(root: string, inventory: WorkspaceFileInventory): void {
  const key = normalizeDirKey(root);
  lastFullInventories.delete(key);
  lastFullInventories.set(key, cloneInventory(inventory));
  while (lastFullInventories.size > LAST_FULL_INVENTORY_ROOT_LIMIT) {
    const oldest = lastFullInventories.keys().next().value as string | undefined;
    if (!oldest) break;
    lastFullInventories.delete(oldest);
  }
}

function takeLastFullInventory(root: string): WorkspaceFileInventory | undefined {
  const key = normalizeDirKey(root);
  const inventory = lastFullInventories.get(key);
  if (!inventory) return undefined;
  lastFullInventories.delete(key);
  lastFullInventories.set(key, inventory);
  return inventory;
}

function resolveScopePaths(root: string, relPaths: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of relPaths) {
    const normalized = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized || normalized.includes('\0')) continue;
    const abs = path.resolve(root, normalized);
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const posix = rel.split(path.sep).join('/');
    if (seen.has(posix)) continue;
    seen.add(posix);
    out.push(posix);
  }
  return out;
}

async function recordInventoryFile(
  abs: string,
  rel: string,
  out: WorkspaceFileInventory,
  baseline: WorkspaceFileInventory | undefined,
  reads: { n: number },
  missingOk: boolean,
): Promise<void> {
  let stat: import('node:fs').Stats;
  try {
    stat = await fs.stat(abs);
  } catch (error) {
    if (missingOk && isEnoent(error)) return;
    out.complete = false;
    return;
  }
  if (!stat.isFile()) return;
  const prev = baseline?.get(rel);
  let contentHash: string;
  if (
    prev
    && prev.size === stat.size
    && prev.mtimeMs === stat.mtimeMs
    && prev.ctimeMs === stat.ctimeMs
  ) {
    contentHash = prev.contentHash;
  } else if (stat.size > WORKSPACE_CONTENT_HASH_MAX_BYTES) {
    contentHash = `metadata:${stat.size}:${stat.mtimeMs}`;
  } else {
    const cached = takeCachedContentHash(abs, stat);
    if (cached) {
      contentHash = cached;
    } else {
      reads.n += 1;
      try {
        contentHash = createHash('sha256').update(await fs.readFile(abs)).digest('hex');
      } catch {
        out.complete = false;
        return;
      }
    }
    rememberCachedContentHash(abs, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      contentHash,
    });
  }
  out.set(rel, {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    contentHash,
  });
}

async function collectInventoryFiles(
  root: string,
  dir: string,
  out: WorkspaceFileInventory,
  excluded: ReadonlySet<string>,
  rules: WalkIgnoreRules | null,
): Promise<Array<{ abs: string; rel: string }>> {
  const files: Array<{ abs: string; rel: string }> = [];
  const walk = async (current: string): Promise<void> => {
    if (isInsideExcludedDir(current, excluded)) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return;
      out.complete = false;
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.env' && entry.name !== '.gitignore') {
        if (entry.isDirectory()) continue;
      }
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        const relDir = path.relative(root, abs).split(path.sep).join('/');
        if (shouldSkipWalkDir(relDir, entry.name, rules)) continue;
        await walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (!rel || rel.startsWith('..')) continue;
      if (shouldSkipWalkFile(rel, entry.name, rules)) continue;
      files.push({ abs, rel });
    }
  };
  await walk(dir);
  return files;
}

async function fillInventoryFiles(
  files: Array<{ abs: string; rel: string }>,
  out: WorkspaceFileInventory,
  baseline: WorkspaceFileInventory | undefined,
  reads: { n: number },
  missingOk: boolean,
): Promise<void> {
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(32, Math.max(1, files.length)) },
    async () => {
      while (nextIndex < files.length) {
        const file = files[nextIndex++]!;
        await recordInventoryFile(file.abs, file.rel, out, baseline, reads, missingOk);
      }
    },
  );
  await Promise.all(workers);
}

/**
 * 工作区文件清单。
 * 能解析出写入路径时只扫描这些路径；否则全树遍历，但 size/mtime/ctime 未变的文件不读内容。
 */
export async function listWorkspaceFileInventory(
  workspaceRoot: string,
  options?: ListWorkspaceInventoryOptions,
): Promise<WorkspaceFileInventory> {
  const root = path.resolve(workspaceRoot);
  const resolvedScope = options?.scopeRelPaths?.length
    ? resolveScopePaths(root, options.scopeRelPaths)
    : [];
  const scope = resolvedScope.length > 0 ? resolvedScope : undefined;
  const baseline = options?.baseline
    ?? (!scope ? takeLastFullInventory(root) : undefined);
  const out = emptyInventory(scope);
  const reads = { n: 0 };
  const excluded = new Set((options?.excludeDirs ?? []).map(normalizeDirKey));

  if (scope) {
    const files: Array<{ abs: string; rel: string }> = [];
    for (const rel of scope) {
      const abs = path.join(root, ...rel.split('/'));
      if (isInsideExcludedDir(abs, excluded)) continue;
      let stat: import('node:fs').Stats;
      try {
        stat = await fs.stat(abs);
      } catch (error) {
        if (isEnoent(error)) continue;
        out.complete = false;
        continue;
      }
      if (stat.isDirectory()) {
        files.push(...await collectInventoryFiles(root, abs, out, excluded, null));
      } else if (stat.isFile()) {
        files.push({ abs, rel });
      }
    }
    await fillInventoryFiles(files, out, baseline, reads, true);
  } else {
    const gitRels = await listGitInventoryPaths(root);
    let files: Array<{ abs: string; rel: string }>;
    if (gitRels) {
      files = [];
      for (const rel of gitRels) {
        const abs = path.join(root, ...rel.split('/'));
        if (isInsideExcludedDir(abs, excluded)) continue;
        files.push({ abs, rel });
      }
    } else {
      const rules = await loadWalkIgnoreRules(root);
      files = await collectInventoryFiles(root, root, out, excluded, rules);
    }
    await fillInventoryFiles(files, out, baseline, reads, false);
    if (out.complete) rememberLastFullInventory(root, out);
  }

  out.contentReads = reads.n;
  return out;
}

function takeCachedContentHash(
  filePath: string,
  stat: Pick<import('node:fs').Stats, 'size' | 'mtimeMs' | 'ctimeMs'>,
): string | null {
  const cache = contentHashCache;
  const cached = cache.get(filePath);
  if (
    !cached
    || cached.size !== stat.size
    || cached.mtimeMs !== stat.mtimeMs
    || cached.ctimeMs !== stat.ctimeMs
  ) {
    return null;
  }
  cache.delete(filePath);
  cache.set(filePath, cached);
  return cached.contentHash;
}

function rememberCachedContentHash(
  filePath: string,
  entry: {
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    contentHash: string;
  },
): void {
  const cache = contentHashCache;
  cache.delete(filePath);
  cache.set(filePath, entry);
  while (cache.size > WORKSPACE_CONTENT_HASH_CACHE_LIMIT) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    cache.delete(oldest);
  }
}
