/**
 * 记忆文件扫描缓存（进程级，TTL 30秒）。
 *
 * 消除重复 I/O：recallRelevantMemories / LLMMemoryExtractor / MemoryDream
 * 等多个模块频繁调用 scanMemoryFiles，每次都遍历目录读取所有文件。
 *
 * 设计：
 * - 全局扫描使用 30 秒 TTL，工作区召回逐文件校验后复用头信息
 * - 主动失效：写入/删除/淘汰记忆文件后，调用 invalidate() 立即失效
 * - 进程级单例：通过 getScannerCache() 获取
 */

import type { MemoryHeader } from './types.js';
import { filterMemoriesByWorkspace, workspaceMemoryPrefix } from './memory-workspace-filter.js';
import { scanMemoryFiles, type MemoryFileIndex } from './memory-scanner.js';

/** 缓存条目 */
interface CacheEntry {
  memories: MemoryHeader[];
  timestamp: number;
  limit: number;
  index?: MemoryFileIndex;
}

/** 默认 TTL（30 秒） */
const DEFAULT_TTL_MS = 30_000;

/**
 * 记忆扫描缓存。
 */
export class MemoryScannerCache {
  private cache = new Map<string, CacheEntry>();
  private pending = new Map<string, { limit: number; index?: MemoryFileIndex; promise: Promise<MemoryHeader[]> }>();
  private ttlMs: number;

  constructor(ttlMs: number = DEFAULT_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  /**
   * 扫描记忆文件（带缓存）。
   *
   * 如果缓存未过期，直接返回缓存结果；
   * 否则调用 scanMemoryFiles 重新扫描，并更新缓存。
   */
  async scan(memoryDir: string, maxFiles: number = 200, scope?: { root?:string }): Promise<MemoryHeader[]> {
    if (maxFiles <= 0) return [];
    const prefix = scope && workspaceMemoryPrefix(scope.root);
    const key = scope ? memoryDir + '\0' + prefix : memoryDir;
    const limit = scope ? Infinity : maxFiles;
    const cached = this.cache.get(key);
    const fresh = cached && Date.now() - cached.timestamp < this.ttlMs;
    if (!scope && fresh && cached.limit >= limit) return structuredClone(cached.memories.slice(0,maxFiles));

    // Directory timestamps cannot detect in-place corrections or nested deletes.
    // Coalesce concurrent readers, but re-check local signatures on the next turn.
    let scan = this.pending.get(key);
    if (!scan || scan.limit < limit) {
      const index: MemoryFileIndex = new Map();
      const promise = scope
        ? scanMemoryFiles(memoryDir,limit,{prefix:prefix!,previous:fresh ? cached.index : undefined,next:index})
          .then(rows=>filterMemoriesByWorkspace(rows,scope.root))
        : scanMemoryFiles(memoryDir,limit);
      scan = {limit,promise,index:scope ? index : undefined};
      this.pending.set(key, scan);
    }
    try {
      const memories = await scan.promise;
      if (this.pending.get(key) === scan) {
        // Workspace-specific caches must not accumulate over long desktop sessions.
        this.cache.delete(key);
        if (this.cache.size >= 64) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(key,{memories,limit:scan.limit,index:scan.index,timestamp:Date.now()});
      }
      // For an exact unscoped scan the reader already applied this limit.
      return structuredClone(!scope && scan.limit === maxFiles ? memories : memories.slice(0,maxFiles));
    } finally {
      if (this.pending.get(key) === scan) this.pending.delete(key);
    }
  }

  /**
   * 获取缓存中的记忆文件数量（不触发扫描，仅检查缓存）。
   * 缓存未命中时返回 -1。
   */
  getCachedCount(memoryDir: string): number {
    const cached = this.cache.get(memoryDir);
    if (!cached) return -1;
    const now = Date.now();
    if ((now - cached.timestamp) >= this.ttlMs) return -1; // 过期
    return cached.memories.length;
  }

  /**
   * 使指定目录的缓存失效。
   *
   * 在写入/删除/淘汰记忆文件后调用。
   */
  invalidate(memoryDir: string): void {
    for (const map of [this.cache,this.pending]) {
      for (const key of map.keys()) if (key === memoryDir || key.startsWith(memoryDir+'\0')) map.delete(key);
    }
  }

  /**
   * 使所有目录的缓存失效。
   */
  invalidateAll(): void {
    this.pending.clear();
    this.cache.clear();
  }

  /**
   * 获取缓存统计。
   */
  getStats(): { dirCount: number; entries: Array<{ dir: string; age: number; memoryCount: number }> } {
    const now = Date.now();
    const entries = Array.from(this.cache.entries()).map(([dir, entry]) => ({
      dir,
      age: now - entry.timestamp,
      memoryCount: entry.memories.length,
    }));
    return { dirCount: this.cache.size, entries };
  }

  /**
   * 计算指定目录的记忆 manifest 指纹。
   *
   * 基于 filenames + mtimeMs 排序后拼接的快速 hash，
   * 用于检测 manifest 是否变化（触发去重 Set 清空）。
   * 如果缓存中没有该目录，返回空字符串。
   */
  getManifestHash(memoryDir: string, scope?: {root?:string}): string {
    const cached = this.cache.get(scope ? memoryDir+'\0'+workspaceMemoryPrefix(scope.root) : memoryDir);
    if (!cached || Date.now() - cached.timestamp >= this.ttlMs) return '';

    const sorted = cached.memories
      .map(m => `${m.filename}:${cached.index?.get(m.filename)?.identity ?? m.mtimeMs}`)
      .sort()
      .join('|');

    let hash = 0;
    for (let i = 0; i < sorted.length; i++) {
      hash = ((hash << 5) - hash + sorted.charCodeAt(i)) | 0;
    }
    return `${cached.memories.length}:${Math.abs(hash).toString(36)}`;
  }
}

// ─── 全局单例 ───

let globalScannerCache: MemoryScannerCache | null = null;

/**
 * 获取全局 MemoryScannerCache 实例。
 */
export function getScannerCache(): MemoryScannerCache {
  if (!globalScannerCache) {
    globalScannerCache = new MemoryScannerCache();
  }
  return globalScannerCache;
}

/**
 * 重置全局缓存（用于测试）。
 */
export function resetScannerCache(): void {
  globalScannerCache = null;
}
