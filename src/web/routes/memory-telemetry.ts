/**
 * 记忆系统遥测 API 路由。
 *
 * GET /api/memory/telemetry — 返回遥测报告（进程内统计 + JSONL 日志汇总）。
 */

import { Router, type Request, type Response } from 'express';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getMemoryTelemetry } from '../../memory/file-memory/memory-telemetry.js';
import { scanMemoryFiles } from '../../memory/file-memory/memory-scanner.js';
import { memoryAgeDays } from '../../memory/file-memory/memory-age.js';
import { getRuntimeMemoryAuxPath } from '../../cli/paths.js';
import { makeTimeBuckets, timeBucketKey } from '../telemetry-series.js';

const DEFAULT_MEMORY_DIR = process.env.ICE_MEMORY_DIR!;
const DEFAULT_TELEMETRY_LOG = getRuntimeMemoryAuxPath('telemetry.jsonl');

// ─── JSONL 日志解析 ───

interface TelemetryLogEntry {
  type: string;
  timestamp: string;
  [key: string]: any;
}

/**
 * 读取 JSONL 日志文件，返回最近 N 天的事件。
 */
async function readTelemetryLog(logPath: string, days: number): Promise<TelemetryLogEntry[]> {
  try {
    const content = await fs.readFile(logPath, 'utf-8');
    const cutoff = Date.now() - days * 86_400_000;
    const entries: TelemetryLogEntry[] = [];

    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as TelemetryLogEntry;
        if (new Date(entry.timestamp).getTime() >= cutoff) {
          entries.push(entry);
        }
      } catch {
        // 跳过损坏的行
      }
    }

    return entries;
  } catch {
    return [];
  }
}

/**
 * 从 JSONL 日志条目中汇总统计。
 */
export interface MemorySeriesBucket {
  key: string;
  timestamp: number;
  recall: number;
  recallSelected: number;
  recallLlm: number;
  /** 读取耗时合计，图表按次数求平均。 */
  recallMs: number;
  extract: number;
  extractCache: number;
  extractMs: number;
  extractSkip: number;
  dream: number;
  dreamModified: number;
  dreamDeleted: number;
  dreamEvicted: number;
  dreamMs: number;
  capEvict: number;
  capFiles: number;
  capMs: number;
  sessionWrote: number;
  sessionReject: number;
  indexRebuild: number;
  /** 写入跳过原因 → 次数 */
  skips: Record<string, number>;
}

function readCount(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function emptyMemorySeriesBucket(key: string, timestamp: number): MemorySeriesBucket {
  return {
    key,
    timestamp,
    recall: 0,
    recallSelected: 0,
    recallLlm: 0,
    recallMs: 0,
    extract: 0,
    extractCache: 0,
    extractMs: 0,
    extractSkip: 0,
    dream: 0,
    dreamModified: 0,
    dreamDeleted: 0,
    dreamEvicted: 0,
    dreamMs: 0,
    capEvict: 0,
    capFiles: 0,
    capMs: 0,
    sessionWrote: 0,
    sessionReject: 0,
    indexRebuild: 0,
    skips: {},
  };
}

export function aggregateMemorySeries(
  entries: TelemetryLogEntry[],
  days: number,
  now = Date.now(),
): MemorySeriesBucket[] {
  const hourly = days <= 1;
  const buckets = makeTimeBuckets(days, now).map((slot) => emptyMemorySeriesBucket(slot.key, slot.timestamp));
  const map = new Map(buckets.map((bucket) => [bucket.key, bucket]));
  const windowStart = now - days * 86_400_000;
  const first = buckets[0];
  const last = buckets[buckets.length - 1];
  for (const entry of entries) {
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts) || ts < windowStart) continue;
    const bucket = map.get(timeBucketKey(ts, hourly))
      || (first && ts < first.timestamp ? first : null)
      || (last && ts > last.timestamp ? last : null);
    if (!bucket) continue;
    if (entry.type === 'memory_recall') {
      bucket.recall += 1;
      bucket.recallSelected += readCount(entry.selectedCount);
      if (entry.usedLLM) bucket.recallLlm += 1;
      bucket.recallMs += readCount(entry.durationMs);
    } else if (entry.type === 'memory_store') {
      bucket.extract += 1;
      bucket.extractMs += readCount(entry.durationMs);
    } else if (entry.type === 'memory_extract') {
      if (entry.skipReason) {
        bucket.extractSkip += 1;
        const reason = String(entry.skipReason);
        bucket.skips[reason] = (bucket.skips[reason] || 0) + 1;
      } else {
        bucket.extract += 1;
        if (entry.usedPromptCache) bucket.extractCache += 1;
        bucket.extractMs += readCount(entry.durationMs);
      }
    } else if (entry.type === 'memory_dream' && entry.executed) {
      bucket.dream += 1;
      bucket.dreamModified += readCount(entry.filesModified);
      bucket.dreamDeleted += readCount(entry.filesDeleted);
      bucket.dreamEvicted += readCount(entry.filesEvicted);
      bucket.dreamMs += readCount(entry.durationMs);
    } else if (entry.type === 'memory_cap_evict') {
      bucket.capEvict += 1;
      bucket.capFiles += readCount(entry.filesEvicted);
      bucket.capMs += readCount(entry.durationMs);
    } else if (entry.type === 'session_memory') {
      if (entry.wrote) bucket.sessionWrote += 1;
      else bucket.sessionReject += 1;
    } else if (entry.type === 'memory_index_rebuild') {
      bucket.indexRebuild += 1;
    }
  }
  return buckets;
}

function aggregateLogEntries(entries: TelemetryLogEntry[]) {
  let recallCount = 0;
  let recallLLMCount = 0;
  let recallTotalMs = 0;
  let recallTotalSelected = 0;

  let extractCount = 0;
  let extractCacheHits = 0;
  let extractTotalMs = 0;
  let extractTotalMemories = 0;
  let explicitWrites = 0;
  let extractSkipCount = 0;
  const extractSkipReasons: Record<string, number> = {};

  let dreamCount = 0;
  let dreamTotalModified = 0;
  let dreamTotalDeleted = 0;
  let dreamTotalEvicted = 0;
  let dreamTotalMs = 0;

  let capEvictCount = 0;
  let capEvictFiles = 0;
  let capEvictMs = 0;

  for (const e of entries) {
    switch (e.type) {
      case 'memory_recall':
        recallCount++;
        if (e.usedLLM) recallLLMCount++;
        recallTotalMs += e.durationMs || 0;
        recallTotalSelected += e.selectedCount || 0;
        break;
      case 'memory_store':
        explicitWrites++;
        break;
      case 'memory_extract':
        if (e.skipReason) {
          extractSkipCount++;
          const reason = String(e.skipReason);
          extractSkipReasons[reason] = (extractSkipReasons[reason] || 0) + 1;
        } else {
          extractCount++;
          if (e.usedPromptCache) extractCacheHits++;
          extractTotalMs += e.durationMs || 0;
          extractTotalMemories += e.extractedCount || 0;
        }
        break;
      case 'memory_dream':
        if (e.executed) {
          dreamCount++;
          dreamTotalModified += e.filesModified || 0;
          dreamTotalDeleted += e.filesDeleted || 0;
          dreamTotalEvicted += e.filesEvicted || 0;
          dreamTotalMs += e.durationMs || 0;
        }
        break;
      case 'memory_cap_evict':
        capEvictCount++;
        capEvictFiles += e.filesEvicted || 0;
        capEvictMs += e.durationMs || 0;
        break;
    }
  }

  return {
    recall: {
      count: recallCount,
      llmRate: recallCount > 0 ? Math.round(recallLLMCount / recallCount * 100) : 0,
      avgMs: recallCount > 0 ? Math.round(recallTotalMs / recallCount) : 0,
      totalSelected: recallTotalSelected,
    },
    extract: {
      count: extractCount,
      cacheHitRate: extractCount > 0 ? Math.round(extractCacheHits / extractCount * 100) : 0,
      avgMs: extractCount > 0 ? Math.round(extractTotalMs / extractCount) : 0,
      totalMemories: extractTotalMemories,
      explicitWrites,
      skipCount: extractSkipCount,
      skipReasons: extractSkipReasons,
    },
    dream: {
      count: dreamCount,
      totalModified: dreamTotalModified,
      totalDeleted: dreamTotalDeleted,
      totalEvicted: dreamTotalEvicted,
      avgMs: dreamCount > 0 ? Math.round(dreamTotalMs / dreamCount) : 0,
    },
    capEvict: {
      count: capEvictCount,
      totalFilesEvicted: capEvictFiles,
      avgMs: capEvictCount > 0 ? Math.round(capEvictMs / capEvictCount) : 0,
    },
  };
}

/**
 * 扫描记忆目录，生成库统计。
 */
async function getMemoryStoreStats(memoryDir: string) {
  try {
    const memories = await scanMemoryFiles(memoryDir);
    if (memories.length === 0) {
      return { totalFiles: 0, byType: {}, avgAgeDays: 0, maxAgeDays: 0 };
    }

    const byType: Record<string, number> = {};
    let totalAge = 0;
    let maxAge = 0;

    for (const m of memories) {
      const t = m.type || 'unknown';
      byType[t] = (byType[t] || 0) + 1;
      const age = memoryAgeDays(m.mtimeMs);
      totalAge += age;
      if (age > maxAge) maxAge = age;
    }

    return {
      totalFiles: memories.length,
      byType,
      avgAgeDays: Math.round(totalAge / memories.length * 10) / 10,
      maxAgeDays: maxAge,
    };
  } catch {
    return { totalFiles: 0, byType: {}, avgAgeDays: 0, maxAgeDays: 0 };
  }
}

/**
 * 生成人类可读的遥测报告文本。
 */
function formatReport(
  log: ReturnType<typeof aggregateLogEntries>,
  store: Awaited<ReturnType<typeof getMemoryStoreStats>>,
  processSummary: Record<string, number>,
  days: number,
): string {
  const lines: string[] = [];

  lines.push(`📊 **记忆系统遥测报告**（最近 ${days} 天）`);
  lines.push('');

  // 召回
  if (log.recall.count > 0 || processSummary.totalRecalls > 0) {
    const count = log.recall.count || processSummary.totalRecalls;
    const llmRate = log.recall.count > 0 ? log.recall.llmRate : processSummary.llmRecallRate;
    const avgMs = log.recall.count > 0 ? log.recall.avgMs : processSummary.avgRecallMs;
    const selected = log.recall.totalSelected || processSummary.totalMemoriesSelected;
    lines.push(`**召回** ${count} 次 | LLM ${llmRate}% / 关键词 ${100 - llmRate}% | 平均 ${avgMs}ms | 共选中 ${selected} 条`);
  } else {
    lines.push('**召回** 暂无数据');
  }

  // 提取
  if (log.extract.count > 0 || processSummary.totalExtracts > 0) {
    const count = log.extract.count || processSummary.totalExtracts;
    const cacheRate = log.extract.count > 0 ? log.extract.cacheHitRate : processSummary.cacheHitRate;
    const avgMs = log.extract.count > 0 ? log.extract.avgMs : processSummary.avgExtractMs;
    const total = log.extract.totalMemories || processSummary.totalMemoriesExtracted;
    const skipPart = log.extract.skipCount > 0
      ? ` | 跳过 ${log.extract.skipCount}`
      : '';
    lines.push(`**提取** ${count} 次 | prompt cache 命中 ${cacheRate}% | 平均 ${avgMs}ms | 共提取 ${total} 条${skipPart}`);
  } else if (log.extract.skipCount > 0) {
    lines.push(`**提取** 0 次 | 跳过 ${log.extract.skipCount}`);
  } else {
    lines.push('**提取** 暂无数据');
  }

  // Dream
  if (log.dream.count > 0 || processSummary.totalDreams > 0) {
    const count = log.dream.count || processSummary.totalDreams;
    const modified = log.dream.totalModified;
    const deleted = log.dream.totalDeleted;
    const evicted = log.dream.totalEvicted;
    const avgMs = log.dream.avgMs;
    const evPart = evicted > 0 ? ` / 淘汰归档 ${evicted}` : '';
    lines.push(`**整合(Dream)** ${count} 次 | 修改 ${modified} / 删除 ${deleted}${evPart} | 平均 ${avgMs}ms`);
  } else {
    lines.push('**整合(Dream)** 暂无数据');
  }

  if (log.capEvict.count > 0) {
    lines.push(
      `**条数淘汰** ${log.capEvict.count} 次 | 共归档 ${log.capEvict.totalFilesEvicted} 条 | 平均 ${log.capEvict.avgMs}ms`,
    );
  }

  // 记忆库
  lines.push('');
  if (store.totalFiles > 0) {
    const typeStr = Object.entries(store.byType)
      .map(([t, n]) => `${t}:${n}`)
      .join(' ');
    lines.push(`**记忆库** ${store.totalFiles} 个文件 | ${typeStr} | 平均 ${store.avgAgeDays} 天 | 最老 ${store.maxAgeDays} 天`);
  } else {
    lines.push('**记忆库** 空（尚未创建记忆文件）');
  }

  return lines.join('\n');
}

/**
 * 创建记忆遥测 API 路由。
 */
export function createMemoryTelemetryRouter(): Router {
  const router = Router();

  /**
   * GET /api/memory/telemetry — 返回遥测报告
   * 查询参数：days（默认 7，最大 365）、format（text | json，默认 text）
   */
  router.get('/', async (req: Request, res: Response): Promise<void> => {
    try {
      const days = Math.min(Math.max(parseInt(req.query.days as string) || 7, 1), 365);
      const format = (req.query.format as string) || 'text';

      // 1. 读取 JSONL 日志
      const logEntries = await readTelemetryLog(DEFAULT_TELEMETRY_LOG, days);
      const logStats = aggregateLogEntries(logEntries);

      // 2. 扫描记忆目录
      const storeStats = await getMemoryStoreStats(DEFAULT_MEMORY_DIR);

      // 3. 获取进程内累计统计
      const processSummary = getMemoryTelemetry().getSummary();

      if (format === 'json') {
        res.json({
          success: true,
          days,
          log: logStats,
          store: storeStats,
          process: processSummary,
          series: aggregateMemorySeries(logEntries, days),
        });
      } else {
        const report = formatReport(logStats, storeStats, processSummary, days);
        res.json({ success: true, report });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误';
      res.status(500).json({ error: `遥测报告生成失败: ${message}` });
    }
  });

  return router;
}
