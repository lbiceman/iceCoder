/**
 * 记忆目录扫描器。
 *
 * 扫描记忆目录中的 .md 文件，读取 frontmatter，
 * 返回按修改时间排序的记忆头信息列表。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { MemoryHeader, FileMemoryType, FileMemoryConfig, MemoryLevel, EvidenceStrength } from './types.js';
import { EVIDENCE_STRENGTHS, FILE_MEMORY_TYPES, MEMORY_LEVELS } from './types.js';
import { memoryPrefix } from './memory-workspace-filter.js';
import { logicalMemoryMtime } from './memory-revision.js';
import { extractBodyFromMarkdown } from './memory-parser.js';
import { DEFAULT_CONFIDENCE_FALLBACK, isExcludedFromActiveMemoryScan } from './memory-config.js';

/** frontmatter 最大读取行数 */
const FRONTMATTER_MAX_LINES = 30;

/** 正文预览最大字符数 */
const CONTENT_PREVIEW_MAX_CHARS = 300;

/**
 * 解析 frontmatter 中的记忆类型。
 * 无效或缺失的值返回 undefined。
 */
export function parseMemoryType(raw: unknown): FileMemoryType | undefined {
  if (typeof raw !== 'string') return undefined;
  return FILE_MEMORY_TYPES.find(t => t === raw);
}

export function parseMemoryLevel(raw: unknown, type?: FileMemoryType): MemoryLevel {
  if (typeof raw === 'string') {
    const parsed = MEMORY_LEVELS.find(t => t === raw);
    if (parsed) return parsed;
  }
  if (type === 'feedback') return 'preference';
  if (type === 'project' || type === 'reference') return 'project_fact';
  return 'observation';
}

export function parseEvidenceStrength(raw: unknown, confidence?: number): EvidenceStrength {
  if (typeof raw === 'string') {
    const parsed = EVIDENCE_STRENGTHS.find(t => t === raw);
    if (parsed) return parsed;
  }
  if ((confidence ?? 0) >= 0.95) return 'explicit';
  if ((confidence ?? 0) >= 0.75) return 'repeated';
  if ((confidence ?? 0) >= 0.45) return 'inferred';
  return 'weak';
}

/**
 * 从 Markdown 文件内容中解析 frontmatter。
 * 支持 YAML 风格的 --- 分隔符。
 */
export function parseFrontmatter(content: string): Record<string, string> {
  const lines = content.split('\n');
  const result: Record<string, string> = {};

  if (lines[0]?.trim() !== '---') return result;

  for (let i = 1; i < lines.length && i < FRONTMATTER_MAX_LINES; i++) {
    const line = lines[i].trim();
    if (line === '---') break;

    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      const key = line.substring(0, colonIdx).trim();
      const value = line.substring(colonIdx + 1).trim();
      result[key] = value;
    }
  }

  return result;
}

export type MemoryFileIndex = Map<string, { identity:string; header:MemoryHeader }>;

/**
 * 扫描记忆目录，返回记忆头信息列表。
 *
 * 单次遍历：读取文件内容时同时获取 mtime，
 * 避免额外的 stat 调用。按修改时间降序排列，
 * 最多返回 maxFiles 条。
 */
export async function scanMemoryFiles(
  memoryDir: string,
  maxFiles: number = 200,
  scope?: { prefix:string; previous?:MemoryFileIndex; next:MemoryFileIndex },
): Promise<MemoryHeader[]> {
  try {
    const entries = await fs.readdir(memoryDir, { recursive:true, withFileTypes:true });
    const mdFiles: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name === 'MEMORY.md') continue;
      // Host-assigned workspace names are authoritative. Avoid even opening
      // unrelated workspaces. Legacy files are still filtered by their tags.
      const bound = scope && memoryPrefix(entry.name);
      if (bound && bound !== scope?.prefix) continue;
      const file = path.relative(memoryDir, path.join(entry.parentPath,entry.name));
      if (!isExcludedFromActiveMemoryScan(file)) mdFiles.push(file);
    }

    // Avoid opening an entire multi-workspace library at once. One missing
    // or unreadable file does not invalidate the rest of the snapshot.
    const headers: MemoryHeader[] = [];
    for (let i = 0; i < mdFiles.length; i += 16) {
      const batch = await Promise.allSettled(mdFiles.slice(i,i+16).map(async (relativePath): Promise<MemoryHeader> => {
        const filePath = path.join(memoryDir, relativePath as string);
        const stat = await fs.lstat(filePath);
        if (!stat.isFile()) throw new Error('Not a regular memory file');
        const identity = [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
        const saved = scope?.previous?.get(relativePath);
        if (scope && saved?.identity === identity) {
          scope.next.set(relativePath,saved);
          return saved.header;
        }
        const content = await fs.readFile(filePath, 'utf-8');

        // 只读取前 N 行用于解析 frontmatter
        const truncatedContent = content.split('\n').slice(0, FRONTMATTER_MAX_LINES).join('\n');
        const frontmatter = parseFrontmatter(truncatedContent);

        // 解析新增元数据字段
        const confidence = frontmatter.confidence ? parseFloat(frontmatter.confidence) : DEFAULT_CONFIDENCE_FALLBACK;
        const recallCount = frontmatter.recallCount ? parseInt(frontmatter.recallCount, 10) : 0;
        const lastRecalledAt = frontmatter.lastRecalledAt;
        const createdAt = frontmatter.createdAt;
        const type = parseMemoryType(frontmatter.type);
        const tagsRaw = frontmatter.tags;
        const tags = tagsRaw ? tagsRaw.split(',').map(t => t.trim()).filter(Boolean) : [];
        const eventDate = frontmatter.eventDate;
        const eventDateMs = eventDate ? new Date(eventDate).getTime() || 0 : 0;
        const expires = Date.parse(frontmatter.expiresAt ?? '');
        const supersedes = (frontmatter.supersedes ?? '').replace(/^\[|\]$/g,'').split(',')
          .map(s=>s.trim().replace(/^['"]|['"]$/g,'')).filter(s=>/^[^\\/]{1,180}\.md$/i.test(s)).slice(0,16);
        const level = parseMemoryLevel(frontmatter.level ?? frontmatter.memoryLevel, type);
        const evidenceStrength = parseEvidenceStrength(frontmatter.evidenceStrength, confidence);
        const rawName = frontmatter.name?.trim();
        const name = rawName || null;

        const header: MemoryHeader = {
          filename: relativePath,
          filePath,
          mtimeMs: logicalMemoryMtime(content, stat.mtimeMs),
          fileMtimeMs: stat.mtimeMs,
          name,
          description: frontmatter.description || null,
          type,
          level,
          evidenceStrength,
          confidence: Number.isFinite(confidence) ? confidence : DEFAULT_CONFIDENCE_FALLBACK,
          recallCount: Number.isFinite(recallCount) ? recallCount : 0,
          lastRecalledMs: lastRecalledAt ? new Date(lastRecalledAt).getTime() || 0 : 0,
          createdMs: createdAt ? new Date(createdAt).getTime() || stat.birthtimeMs : stat.birthtimeMs,
          tags,
          source: frontmatter.source || undefined,
          contentPreview: extractContentPreview(content),
          eventDateMs: Number.isFinite(eventDateMs) ? eventDateMs : 0,
          ...(Number.isFinite(expires) ? {expiresAtMs:expires} : {}),
          ...(supersedes.length ? {supersedes} : {}),
        };
        scope?.next.set(relativePath,{identity,header});
        return header;
      }));
      for (const result of batch) if (result.status === 'fulfilled') headers.push(result.value);
    }
    return headers
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.filename.localeCompare(b.filename))
      .slice(0, maxFiles);
  } catch {
    return [];
  }
}

/**
 * 从 Markdown 文件内容中提取正文预览（跳过 frontmatter）。
 * 返回 frontmatter 之后的前 N 个字符，去除空行和 Markdown 格式标记。
 */
function extractContentPreview(content: string): string {
  const body = extractBodyFromMarkdown(content, { keepTimestampLines: false });
  // extractBodyFromMarkdown 返回换行分隔的正文，这里用空格连接
  const joined = body.replace(/\n/g, ' ');
  return joined.length > CONTENT_PREVIEW_MAX_CHARS
    ? joined.substring(0, CONTENT_PREVIEW_MAX_CHARS)
    : joined;
}

/**
 * 将记忆头信息格式化为文本清单。
 * 每行一个文件：[类型] 文件名 (时间戳): 描述 | 正文预览
 *
 * contentPreview 附在描述后面，用 | 分隔，帮助 LLM 看到更多上下文。
 */
export function formatMemoryManifest(memories: MemoryHeader[]): string {
  return memories
    .map(m => {
      const tag = m.type ? `[${m.type}] ` : '';
      const v2 = m.level && m.evidenceStrength ? ` {level=${m.level}, evidence=${m.evidenceStrength}}` : '';
      const ts = new Date(m.mtimeMs).toISOString();
      const desc = m.description || '';
      // 附上 contentPreview（截取前 150 字符，避免 manifest 过大）
      const preview = m.contentPreview
        ? ` | ${m.contentPreview.substring(0, 150)}`
        : '';
      return desc
        ? `- ${tag}${m.filename} (${ts}): ${desc}${v2}${preview}`
        : `- ${tag}${m.filename} (${ts})${v2}${preview}`;
    })
    .join('\n');
}
