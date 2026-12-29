/**
 * 记忆文件扫描缓存（进程级，TTL 30秒）。
 *
 * 消除重复 I/O：recallRelevantMemories / LLMMemoryExtractor / MemoryDream
 * 等多个模块频繁调用 scanMemoryFiles，每次都遍历目录读取所有文件。
 *
 * 设计：
 * - TTL 缓存：30 秒内复用扫描结果
 * - 主动失效：写入/删除/淘汰记忆文件后，调用 invalidate() 立即失效
 * - 进程级单例：通过 getScannerCache() 获取
 */

import { stat } from 'node:fs/promises';
import type { MemoryHeader } from './types.js';
import { filterMemoriesByWorkspace } from './memory-workspace-filter.js';
import { scanMemoryFiles } from './memory-scanner.js';

/** 缓存条目 */
interface CacheEntry {
  memories: MemoryHeader[];
  timestamp: number;
  limit: number;
  directoryTime?: number;
}

/** 默认 TTL（30 秒） */
const DEFAULT_TTL_MS = 30_000;

/**
 * 记忆扫描缓存。
 */
export class MemoryScannerCache {
  private cache = new Map<string, CacheEntry>();
  private pending = new Map<string, { limit: number; directoryTime?:number; promise: Promise<MemoryHeader[]> }>();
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
    // Scope before truncating or cloning. Watch the directory for new
    // corrections written by other processes between two turns.
    const limit = scope ? Infinity : maxFiles;
    const directoryTime = scope ? await stat(memoryDir).then(s=>s.mtimeMs,()=>-1) : undefined;
    const select = (rows:MemoryHeader[]) => structuredClone(
      (scope ? filterMemoriesByWorkspace(rows,scope.root) : rows).slice(0,maxFiles));
    const cached = this.cache.get(memoryDir);
    if (cached && cached.limit >= limit && (!scope || cached.directoryTime === directoryTime)
        && Date.now() - cached.timestamp < this.ttlMs) {
      return select(cached.memories);
    }

    let scan = this.pending.get(memoryDir);
    if (!scan || scan.limit < limit || (scope && scan.directoryTime !== directoryTime)) {
      const job = { limit, directoryTime, promise: scanMemoryFiles(memoryDir, limit) };
      this.pending.set(memoryDir, job);
      scan = job;
    }
    try {
      const memories = await scan.promise;
      // A write, invalidation or larger scan may have superseded this request.
      if (this.pending.get(memoryDir) === scan) {
        this.cache.set(memoryDir, { memories, limit: scan.limit, directoryTime:scan.directoryTime, timestamp: Date.now() });
      }
      // An exact unscoped scan already applied the limit in the filesystem reader.
      return !scope && scan.limit === maxFiles ? structuredClone(memories) : select(memories);
    } finally {
      if (this.pending.get(memoryDir) === scan) this.pending.delete(memoryDir);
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
    this.pending.delete(memoryDir);
    this.cache.delete(memoryDir);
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
  getManifestHash(memoryDir: string): string {
    const cached = this.cache.get(memoryDir);
    if (!cached || Date.now() - cached.timestamp >= this.ttlMs) return '';

    const sorted = cached.memories
      .map(m => `${m.filename}:${m.mtimeMs}`)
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
