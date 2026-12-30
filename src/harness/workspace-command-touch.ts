/** Correlate shell calls with their workspace snapshots within the current run. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { remapPathToWorkspace } from './workspace-snapshot.js';
import { inventoryHashCount, type WorkspaceFileInventory } from './workspace-file-inventory.js';

export { extractLikelyWritePathsFromCommand, isShellWorkspaceTouchTool, isWorkspaceReadOnlyShellCommand } from './command-effects.js';
export {
  listWorkspaceFileInventory, readOnlyCommandInventory,
  WORKSPACE_CONTENT_HASH_MAX_BYTES, WORKSPACE_CONTENT_HASH_CACHE_LIMIT,
  type WorkspaceFileInventory, type ListWorkspaceInventoryOptions,
} from './workspace-file-inventory.js';

interface BackgroundInventoryEntry {
  inventory: WorkspaceFileInventory;
  expiresAt: number;
}
interface WorkspaceTouchState {
  preCommandInventories: Map<string, WorkspaceFileInventory>;
  backgroundCommandInventories: Map<string, BackgroundInventoryEntry>;
}

function emptyWorkspaceTouchState(): WorkspaceTouchState {
  return {
    preCommandInventories: new Map(),
    backgroundCommandInventories: new Map(),
  };
}
const workspaceTouchStorage = new AsyncLocalStorage<WorkspaceTouchState>();
/** 没有 run 作用域时的回退，给直接扫清单的测试用。 */
const fallbackWorkspaceTouch = emptyWorkspaceTouchState();

function currentWorkspaceTouch(): WorkspaceTouchState {
  return workspaceTouchStorage.getStore() ?? fallbackWorkspaceTouch;
}

/** 包住一次 run，命令前快照与后台基线不跟其他会话共用。文件哈希按工作区根复用。 */
export function runWithWorkspaceTouchScope<T>(fn: () => T): T {
  return workspaceTouchStorage.run(emptyWorkspaceTouchState(), fn);
}
export const BACKGROUND_INVENTORY_LIMIT = 128;
/** 同一轮并行的 shell 类工具调用远少于此；超出说明有调用没走到 take（异常路径），按最旧淘汰。 */
export const PRE_COMMAND_INVENTORY_LIMIT = 32;
export const BACKGROUND_INVENTORY_TTL_MS = 5 * 60_000;

function inventoryKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}:${toolCallId}`;
}

function backgroundInventoryKey(sessionId: string, taskId: string): string {
  return `${sessionId}:background:${taskId}`;
}
export function rememberPreCommandInventory(
  sessionId: string,
  toolCallId: string,
  inventory: WorkspaceFileInventory,
): void {
  if (!sessionId || !toolCallId) return;
  const inventories = currentWorkspaceTouch().preCommandInventories;
  const key = inventoryKey(sessionId, toolCallId);
  inventories.delete(key);
  while (inventories.size >= PRE_COMMAND_INVENTORY_LIMIT) {
    const oldest = inventories.keys().next().value as string | undefined;
    if (!oldest) break;
    inventories.delete(oldest);
  }
  inventories.set(key, inventory);
}

/** 中断 / 异常时丢弃未被 take 的命令前快照。 */
export function discardPreCommandInventories(sessionId: string, toolCallIds: Iterable<string>): void {
  if (!sessionId) return;
  const inventories = currentWorkspaceTouch().preCommandInventories;
  for (const id of toolCallIds) inventories.delete(inventoryKey(sessionId, id));
}

export function takePreCommandInventory(
  sessionId: string,
  toolCallId: string,
): WorkspaceFileInventory | undefined {
  const key = inventoryKey(sessionId, toolCallId);
  const inventories = currentWorkspaceTouch().preCommandInventories;
  const inv = inventories.get(key);
  inventories.delete(key);
  return inv;
}

export function rememberBackgroundCommandInventory(
  sessionId: string,
  taskId: string,
  inventory: WorkspaceFileInventory,
  nowMs = Date.now(),
): void {
  if (!sessionId || !taskId) return;
  purgeExpiredBackgroundInventories(nowMs);
  const inventories = currentWorkspaceTouch().backgroundCommandInventories;
  const key = backgroundInventoryKey(sessionId, taskId);
  inventories.delete(key);
  while (inventories.size >= BACKGROUND_INVENTORY_LIMIT) {
    const oldest = inventories.keys().next().value as string | undefined;
    if (!oldest) break;
    inventories.delete(oldest);
  }
  inventories.set(key, {
    inventory,
    expiresAt: nowMs + BACKGROUND_INVENTORY_TTL_MS,
  });
}

export function takeBackgroundCommandInventory(
  sessionId: string,
  taskId: string,
  nowMs = Date.now(),
): WorkspaceFileInventory | undefined {
  purgeExpiredBackgroundInventories(nowMs);
  const key = backgroundInventoryKey(sessionId, taskId);
  const inventories = currentWorkspaceTouch().backgroundCommandInventories;
  const entry = inventories.get(key);
  inventories.delete(key);
  return entry?.inventory;
}

function purgeExpiredBackgroundInventories(nowMs: number): void {
  const inventories = currentWorkspaceTouch().backgroundCommandInventories;
  for (const [key, entry] of inventories) {
    if (entry.expiresAt <= nowMs) inventories.delete(key);
  }
}

export function getWorkspaceInventoryDiagnostics(): {
  contentHashCacheSize: number;
  backgroundInventorySize: number;
  preCommandInventorySize: number;
} {
  const touch = currentWorkspaceTouch();
  return {
    contentHashCacheSize: inventoryHashCount(),
    backgroundInventorySize: touch.backgroundCommandInventories.size,
    preCommandInventorySize: touch.preCommandInventories.size,
  };
}

export function diffInventoryTouchedPaths(
  workspaceRoot: string,
  before: WorkspaceFileInventory,
  after: WorkspaceFileInventory,
): { created: string[]; changed: string[]; deleted: string[]; incomplete: boolean } {
  const created: string[] = [];
  const changed: string[] = [];
  const deleted: string[] = [];
  const remap = (rel: string) => remapPathToWorkspace(workspaceRoot, rel) ?? rel;

  for (const [rel, info] of after) {
    const key = remap(rel);
    const prev = before.get(rel) ?? before.get(key);
    if (!prev) created.push(key);
    else if (prev.size !== info.size || prev.contentHash !== info.contentHash) changed.push(key);
  }
  for (const rel of before.keys()) {
    const key = remap(rel);
    if (!after.has(rel) && !after.has(key)) deleted.push(key);
  }
  return {
    created,
    changed,
    deleted,
    incomplete: before.complete !== true || after.complete !== true,
  };
}

/**
 * 单条命令新建文件超过这个数，按批量产物处理（解压素材、git clone、依赖安装）。
 * 这些文件不逐个记为会话/子 Agent 改动：否则每个 intent 归档都要列出全部路径并按文本快照，
 * 会话缓存随消息数成倍增长，回退时二进制文件也会被写成乱码。
 */
export const MAX_TRACKED_CREATED_FILES_PER_COMMAND = 200;

export function limitTrackedCommandDiff<T extends { created: string[] }>(
  diff: T,
): T & { bulkCreatedSkipped: number } {
  if (diff.created.length <= MAX_TRACKED_CREATED_FILES_PER_COMMAND) {
    return { ...diff, bulkCreatedSkipped: 0 };
  }
  return { ...diff, created: [], bulkCreatedSkipped: diff.created.length };
}
