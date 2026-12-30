/**
 * 工作区文件快照 — Intent Checkpoint 捕获与 Restore 写回。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from '../runtime/data-write.js';
import type { CombinedCheckpointFile } from './checkpoint-engine.js';
import type { ProjectCheckpointV3 } from '../types/runtime-checkpoint.js';
import { decodeSnapshotContent, readSnapshotFileContent } from './snapshot-file-content.js';

function toPosixRel(workspaceRoot: string, absPath: string): string | null {
  const root = path.resolve(workspaceRoot);
  const resolved = path.resolve(absPath);
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function stripRedundantWorkspacePrefix(root: string, posixRel: string): string {
  const rootParts = path.resolve(root).replace(/\\/g, '/').split('/').filter(Boolean);
  const pathParts = posixRel.split('/').filter(Boolean);
  if (pathParts.length < 2) return posixRel;
  const max = Math.min(rootParts.length, pathParts.length - 1);
  const basename = (rootParts[rootParts.length - 1] || '').toLowerCase();
  for (let n = max; n >= 1; n--) {
    if (n === 1 && pathParts[0].toLowerCase() !== basename) continue;
    const tail = rootParts.slice(-n).join('/');
    const head = pathParts.slice(0, n).join('/');
    if (tail.toLowerCase() !== head.toLowerCase()) continue;
    const rest = pathParts.slice(n).join('/');
    if (rest) return rest;
  }
  return posixRel;
}

/**
 * 把工具/归档里的路径收成「相对当前工作区根」的 POSIX 路径。
 * 锁定子目录后，模型常给出带父级前缀的 path（如 test/agentToolTest/20260910/empty.txt），
 * 直接 join 会删错套娃路径，真正的 empty.txt 还在根上。
 */
export function remapPathToWorkspace(workspaceRoot: string, storedPath: string): string | null {
  const raw = String(storedPath || '').trim();
  if (!raw) return null;
  const root = path.resolve(workspaceRoot);
  const posix = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const looksAbs = path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw);
  const abs = looksAbs ? path.resolve(raw) : path.resolve(root, posix);
  const inside = toPosixRel(root, abs);
  const stripped = stripRedundantWorkspacePrefix(root, posix);
  if (stripped !== posix) {
    const strippedRel = toPosixRel(root, path.resolve(root, stripped));
    if (strippedRel) return strippedRel;
  }
  return inside ?? posix;
}

export function remapSnapshotToWorkspace(
  workspaceRoot: string,
  snapshot: Record<string, string | null>,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [raw, content] of Object.entries(snapshot)) {
    const key = remapPathToWorkspace(workspaceRoot, raw) ?? raw.replace(/\\/g, '/');
    if (!(key in out) || content === null) out[key] = content;
  }
  return out;
}

/**
 * 把存储路径解析为工作区内的绝对路径；`../`、跨盘绝对路径等落在工作区外时返回 null。
 * 所有对工作区文件的读写删都必须经过这里。
 */
export function resolveInsideWorkspace(workspaceRoot: string, storedPath: string): string | null {
  const root = path.resolve(workspaceRoot);
  const rel = remapPathToWorkspace(root, storedPath);
  if (!rel) return null;
  const abs = path.resolve(root, rel);
  return toPosixRel(root, abs) ? abs : null;
}

function warnOutsideWorkspace(action: string, storedPath: string): void {
  console.warn(`[workspace-snapshot] 跳过工作区外路径 (${action}): ${storedPath}`);
}

export function collectTrackedPathsFromCheckpoint(
  combined: CombinedCheckpointFile | ProjectCheckpointV3 | null,
  extra: string[] = [],
): string[] {
  const paths = new Set<string>();
  for (const p of extra) {
    if (p?.trim()) paths.add(p.replace(/\\/g, '/'));
  }
  if (!combined) return [...paths];
  if (combined.version === 3) {
    for (const p of combined.execution.taskState.filesChanged) paths.add(p.replace(/\\/g, '/'));
    for (const p of combined.execution.taskState.filesRead) paths.add(p.replace(/\\/g, '/'));
    for (const p of combined.workspace.repoContext.filesChanged) paths.add(p.replace(/\\/g, '/'));
    for (const p of combined.workspace.repoContext.filesRead) paths.add(p.replace(/\\/g, '/'));
    return [...paths];
  }
  for (const p of combined.taskState?.filesChanged ?? []) paths.add(p.replace(/\\/g, '/'));
  for (const p of combined.taskState?.filesRead ?? []) paths.add(p.replace(/\\/g, '/'));
  for (const p of combined.repoContext?.filesChanged ?? []) paths.add(p.replace(/\\/g, '/'));
  for (const p of combined.repoContext?.filesRead ?? []) paths.add(p.replace(/\\/g, '/'));
  return [...paths];
}

export function mergeTrackedPathSets(...groups: string[][]): string[] {
  const paths = new Set<string>();
  for (const group of groups) {
    for (const p of group) {
      if (p?.trim()) paths.add(p.replace(/\\/g, '/'));
    }
  }
  return [...paths];
}

/** 捕获 restore 前工作区文件状态（用于 rollback） */
export async function captureWorkspaceFilesForPaths(
  workspaceRoot: string,
  paths: string[],
): Promise<Record<string, string | null>> {
  return captureWorkspaceFileSnapshot(workspaceRoot, paths);
}

export async function captureWorkspaceFileSnapshot(
  workspaceRoot: string,
  trackedPaths: string[],
): Promise<Record<string, string | null>> {
  const snapshot: Record<string, string | null> = {};

  for (const rel of trackedPaths) {
    const key = remapPathToWorkspace(workspaceRoot, rel) ?? rel.replace(/\\/g, '/');
    const abs = resolveInsideWorkspace(workspaceRoot, key);
    if (!abs) {
      warnOutsideWorkspace('capture', rel);
      continue;
    }
    try {
      const stat = await snapshotTarget(workspaceRoot, abs);
      if (stat) {
        snapshot[key] = await readSnapshotFileContent(abs);
      } else {
        snapshot[key] = null;
      }
    } catch {
      // Unknown is not equivalent to absent. Omit it so backup validation fails closed.
      continue;
    }
  }
  return snapshot;
}

// Never follow a directory link while inspecting, replacing or compensating a file.
export async function snapshotTarget(root: string, file: string) {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Invalid snapshot path');
  let parent = path.resolve(root);
  try {
    for (const segment of relative.split(path.sep).slice(0, -1)) {
      parent = path.join(parent, segment);
      if (!(await fs.lstat(parent)).isDirectory()) throw Error('Unsafe snapshot directory');
    }
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe snapshot target');
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

interface SnapshotOptions {
  approvedReadOnly?: ReadonlySet<string>;
  restoreModes?: ReadonlyMap<string, number>;
}

async function replaceSnapshotFile(root: string, file: string, rel: string,
  data: string | Uint8Array | null, options: SnapshotOptions) {
  const stat = await snapshotTarget(root, file);
  if (!stat && data === null) return;
  const mode = stat && (stat.mode & 0o777);
  if (mode !== undefined && !(mode & 0o200) && options.approvedReadOnly && !options.approvedReadOnly.has(rel)) {
    throw new Error('文件已变为只读，请重新预览。');
  }
  const unlock = mode !== undefined && !(mode & 0o200) && process.platform === 'win32';
  if (unlock) await fs.chmod(file, mode | 0o200);
  let committed = false;
  try {
    if (data === null) await fs.unlink(file);
    else await writeFileAtomic(file, data, 'utf8', undefined, 'workspace');
    committed = true;
  } finally {
    // Keep the read-only attribute even when replacement fails. Never change a project ACL.
    const desired = committed ? options.restoreModes?.get(rel) ?? mode : mode;
    if (desired !== undefined && (committed ? data !== null : unlock) && await snapshotTarget(root, file)) {
      await fs.chmod(file, desired);
    }
  }
}

export class RestoreFailedError extends Error {
  readonly code = 'RESTORE_FAILED';
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'RestoreFailedError';
    if (cause instanceof Error) this.cause = cause;
  }
}

/**
 * 每个文件走 tmp + rename，单个文件不会写出半截内容。
 * 某个文件失败不中断其余文件，全部处理完后抛 RestoreFailedError，由调用方整体回滚。
 */
export async function applyWorkspaceFileSnapshot(
  workspaceRoot: string,
  snapshot: Record<string, string | null>,
  pathsToDelete: string[] = [],
  options: SnapshotOptions = {},
): Promise<void> {
  const applied: string[] = [];
  const failures: Array<{ rel: string; error: unknown }> = [];
  const unlinkRel = async (rel: string) => {
    const abs = resolveInsideWorkspace(workspaceRoot, rel);
    if (!abs) {
      warnOutsideWorkspace('delete', rel);
      return;
    }
    try {
      await replaceSnapshotFile(workspaceRoot, abs, rel, null, options);
      applied.push(rel);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push({ rel, error });
    }
  };

  for (const rel of pathsToDelete) {
    await unlinkRel(rel);
  }

  const remapped = remapSnapshotToWorkspace(workspaceRoot, snapshot);
  for (const [rel, content] of Object.entries(remapped)) {
    if (content === null) {
      await unlinkRel(rel);
      continue;
    }
    const abs = resolveInsideWorkspace(workspaceRoot, rel);
    if (!abs) {
      warnOutsideWorkspace('write', rel);
      continue;
    }
    const decoded = decodeSnapshotContent(content);
    if (decoded.kind === 'skip') {
      console.warn(`[workspace-snapshot] 保持现状不写回 ${rel}：${decoded.reason}`);
      continue;
    }
    try {
      await replaceSnapshotFile(workspaceRoot, abs, rel, decoded.kind === 'binary' ? decoded.data : decoded.text, options);
      applied.push(rel);
    } catch (error) {
      failures.push({ rel, error });
    }
  }

  if (failures.length > 0) {
    const detail = failures
      .map(({ rel, error }) => `${rel}: ${error instanceof Error ? error.message : String(error)}`)
      .join('; ');
    throw new RestoreFailedError(
      `工作区文件写回失败（${failures.length} 个）：${detail}。已写入或删除：${applied.join('、') || '无'}`,
      failures[0].error,
    );
  }
}

/**
 * 检查点当时还不存在的路径才进入删除列表。
 * 快照里已有内容（含空文件）必须写回，不能因为会话后来碰过就删掉。
 */
export function collectPathsToDeleteOnRestore(
  targetFiles: Record<string, string | null>,
  laterCreatedPaths: string[],
  workspaceRoot?: string,
): string[] {
  const remap = (raw: string) =>
    workspaceRoot
      ? (remapPathToWorkspace(workspaceRoot, raw) ?? raw.replace(/\\/g, '/'))
      : raw.replace(/\\/g, '/');
  const existedKeys = new Set(
    Object.entries(targetFiles)
      .filter(([, content]) => content !== null)
      .map(([raw]) => remap(raw)),
  );
  const extra: string[] = [];
  const seen = new Set<string>();
  for (const raw of laterCreatedPaths) {
    const p = remap(raw);
    if (!p || existedKeys.has(p) || seen.has(p)) continue;
    seen.add(p);
    extra.push(p);
  }
  return extra;
}

export function absolutizeIfNeeded(workspaceRoot: string, filePath: string): string {
  if (path.isAbsolute(filePath)) return filePath;
  return path.join(workspaceRoot, filePath);
}

export { toPosixRel };

const LIKELY_FILE_PATH_RE =
  /(?:^|[\s`'"(\[])((?:[\w.-]+\/)*[\w.-]+\.(?:tsx?|jsx?|css|scss|less|html|json|md|py|rs|go|yaml|yml|toml|xml|svg|vue|svelte|txt|ts|js))(?:\b|$)/gi;

/** 从用户消息文本中提取可能涉及的相对文件路径（如 tokens.css、src/foo.ts）。 */
export function extractLikelyFilePathsFromText(text: string): string[] {
  if (!text?.trim()) return [];
  const paths = new Set<string>();
  for (const m of text.matchAll(/#([^\s#]+\.(?:md|tsx?|jsx?|css|json|py|rs|go))/gi)) {
    if (m[1]) paths.add(m[1].replace(/\\/g, '/'));
  }
  let match: RegExpExecArray | null;
  const re = new RegExp(LIKELY_FILE_PATH_RE.source, LIKELY_FILE_PATH_RE.flags);
  while ((match = re.exec(text)) !== null) {
    if (match[1]) paths.add(match[1].replace(/\\/g, '/'));
  }
  return [...paths];
}

async function findFileByBasename(
  workspaceRoot: string,
  basename: string,
  maxDepth = 8,
): Promise<string | null> {
  const root = path.resolve(workspaceRoot);
  const target = basename.toLowerCase();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    if (depth > maxDepth) continue;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      const abs = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === target) {
        return abs;
      }
      if (entry.isDirectory()) {
        queue.push({ dir: abs, depth: depth + 1 });
      }
    }
  }
  return null;
}

/** 将消息里提到的路径解析为工作区相对路径。 */
export async function resolveLikelyPathsInWorkspace(
  workspaceRoot: string,
  candidates: string[],
): Promise<string[]> {
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const c = raw.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!c) continue;
    let rel = c;
    if (!c.includes('/')) {
      const abs = await findFileByBasename(workspaceRoot, c);
      if (!abs) continue;
      const posix = toPosixRel(workspaceRoot, abs);
      if (!posix) continue;
      rel = posix;
    }
    if (seen.has(rel)) continue;
    seen.add(rel);
    resolved.push(rel);
  }
  return resolved;
}
