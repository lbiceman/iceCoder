import { readFile } from 'node:fs/promises';
import type { MemoryHeader } from '../memory/file-memory/types.js';
import type { FactEntry } from '../memory/file-memory/memory-fact-index.js';
import { memoryAge, getMemoryDecayStatus } from '../memory/file-memory/memory-age.js';
import { tokenize } from '../memory/file-memory/memory-tokenizer.js';
import { extractBodyFromMarkdown } from '../memory/file-memory/memory-parser.js';
import {
  STALE_THRESHOLD_DAYS,
  EXPIRED_THRESHOLD_DAYS,
  HIGH_CONFIDENCE_THRESHOLD,
  HIGH_CONFIDENCE_DECAY_MULTIPLIER,
} from '../memory/file-memory/memory-config.js';
import { estimateMessageTokens } from '../llm/token-estimator.js';
import { buildCoNMemoryPrompt, type StructuredMemoryItem } from './memory-prompt-budget.js';

/** 文件粒度内容截断字符数 */
const HARNESS_FILE_CONTENT_TRUNCATE = 2000;

function isExecutionIntent(message: string): boolean {
  const msg = message.toLowerCase();
  return /修(复|好|改)|修改|解决|处理|排查|优化|重构|实现|落地|执行|运行|测试|检查|创建|新增|删除/i.test(msg)
    || /\b(fix|debug|investigate|implement|modify|edit|update|refactor|check|create|delete)\b/i.test(msg)
    || /\b(run|execute)\s+\S+/i.test(msg)
    || /\b(test|verify)\s+\S+|\S+\s+(tests?|verification)\b/i.test(msg);
}

function hasStrongMemoryMatch(q: ReadonlySet<string>, memory: MemoryHeader): boolean {
  if (q.size < 2) return false;

  const text = [
    memory.filename,
    memory.description ?? '',
    memory.tags.join(' '),
    memory.contentPreview ?? '',
  ].join(' ');
  const mt = tokenize(text, { minWordLength: 2 });

  let overlap = 0;
  for (const token of q) {
    if (mt.has(token) && ++overlap === 2) return true;
  }
  return false;
}

export function filterMemoriesForExecutionIntent(query: string, memories: MemoryHeader[]): MemoryHeader[] {
  if (!isExecutionIntent(query)) return memories;

  const tokens = tokenize(query, { minWordLength: 2 });
  const filtered = memories.filter(memory => {
    if (memory.evidenceStrength === 'explicit' && memory.level === 'hard_rule') return true;
    if (memory.type === 'project' || memory.type === 'reference') return true;
    return hasStrongMemoryMatch(tokens, memory);
  });

  // Empty is preferable to injecting unrelated prior tasks into an edit.
  return filtered;
}

/**
 * 简化版衰减状态计算（用于 fact 粒度，只有 mtimeMs 和 confidence）。
 */
function getMemoryDecayStatusFromMs(
  mtimeMs: number,
  confidence: number,
): 'fresh' | 'stale' | 'expired' {
  const daysSinceActive = Math.max(0, Math.floor((Date.now() - mtimeMs) / 86_400_000));
  const multiplier = confidence >= HIGH_CONFIDENCE_THRESHOLD ? HIGH_CONFIDENCE_DECAY_MULTIPLIER : 1;
  if (daysSinceActive >= EXPIRED_THRESHOLD_DAYS * multiplier) return 'expired';
  if (daysSinceActive >= STALE_THRESHOLD_DAYS * multiplier) return 'stale';
  return 'fresh';
}

/** Budget the rendered prompt, including metadata. Only file excerpts may be shortened. */
export function fitMemoryPrompt(items: StructuredMemoryItem[], method: string, budget: number) {
  const accepted: StructuredMemoryItem[] = [];
  const seen = new Set<string>();
  const excerpts = new Map<number, string[]>();
  let prompt = '';
  const fits = (s: string) => estimateMessageTokens({ role: 'user', content: s }) <= budget;

  // Reserve readable excerpts in retrieval order before spending spare tokens
  // on detail. Facts are atomic: truncating a qualifier can reverse its meaning.
  for (const item of items) {
    const key = (item.fact ?? item.content ?? '').trim().replace(/\s+/g, ' ');
    if (!key || seen.has(key)) continue;
    const chars = item.fact || !item.content ? [] : Array.from(item.content);
    const preview = chars.length > 80 ? { ...item, content: chars.slice(0, 80).join('') + '…' } : item;
    const candidate = buildCoNMemoryPrompt([...accepted, preview], method);
    if (!fits(candidate)) continue;
    if (preview !== item) excerpts.set(accepted.length, chars);
    accepted.push(preview);
    seen.add(key);
    prompt = candidate;
  }
  for (const [index, chars] of excerpts) {
    const render = (size: number) => {
      const content = chars.slice(0, size).join('') + (size < chars.length ? '…' : '');
      accepted[index] = { ...accepted[index], content };
      return buildCoNMemoryPrompt(accepted, method);
    };
    const full = render(chars.length);
    if (fits(full)) { prompt = full; continue; }
    let lo = 80, hi = chars.length - 1;
    while (lo < hi) {
      const n = Math.ceil((lo + hi) / 2);
      if (fits(render(n))) lo = n;
      else hi = n - 1;
    }
    prompt = render(lo);
  }
  return { prompt, sources: new Set(accepted.map(item => item.filename)) };
}

/** Prefer facts, falling back to file excerpts for selected sources without facts. */
export async function buildStructuredMemoryItems(
  memories: MemoryHeader[],
  facts: FactEntry[],
): Promise<StructuredMemoryItem[]> {
  // Apply file-level filtering and dedup to the corresponding facts, too.
  const selected = new Map(memories.map(m => [m.filename, m.mtimeMs]));
  const eligible = facts.filter(f => selected.has(f.sourceFile) && selected.get(f.sourceFile) === f.mtimeMs && f.factText.trim());
  if (eligible.length > 0) {
    const covered = new Set(eligible.map(f => f.sourceFile));
    const fallback = await buildFileGranularityItems(memories.filter(m => !covered.has(m.filename)));
    const ranked = eligible.map(fact => {
      const type = fact.type || 'unknown';
      return {
        fact: fact.factText,
        filename: fact.sourceFile,
        mtimeMs: fact.mtimeMs,
        type,
        description: '',
        age: memoryAge(fact.mtimeMs),
        freshness: getMemoryDecayStatusFromMs(fact.mtimeMs, fact.confidence),
        confidence: fact.confidence,
        recallCount: 0,
        tags: fact.tags.length > 0 ? fact.tags : undefined,
        reason: `[相关记忆 - ${type}, 置信度 ${fact.confidence}]`,
      };
    });
    return [...ranked, ...fallback];
  }

  // 回退：文件粒度（和 v5 相同）
  return buildFileGranularityItems(memories);
}

/**
 * 文件粒度的结构化记忆项构建（v5 回退路径）。
 */
async function buildFileGranularityItems(
  memories: MemoryHeader[],
): Promise<StructuredMemoryItem[]> {
  const MAX_CONTENT_CHARS = HARNESS_FILE_CONTENT_TRUNCATE;

  // 并行读取所有文件
  const readResults = await Promise.all(
    memories.map(async (mem) => {
      let content = mem.contentPreview || '';
      try {
        const raw = await readFile(mem.filePath, 'utf-8');
        content = extractBodyFromMarkdown(raw);
        if (content.length > MAX_CONTENT_CHARS) {
          content = content.substring(0, MAX_CONTENT_CHARS) + '...[truncated]';
        }
      } catch {
        // 读取失败时使用 contentPreview 回退
      }
      return { mem, content };
    }),
  );

  return readResults.map(({ mem, content }) => {
    const decayStatus = getMemoryDecayStatus(mem);
    const type = mem.type || 'unknown';
    return {
      filename: mem.filename,
      mtimeMs: mem.mtimeMs,
      type,
      description: content.includes(mem.description ?? '') ? '' : mem.description || '',
      age: memoryAge(mem.mtimeMs),
      freshness: decayStatus,
      confidence: mem.confidence,
      recallCount: mem.recallCount,
      tags: mem.tags.length > 0 ? mem.tags : undefined,
      content,
      reason: `[相关记忆 - ${type}, 置信度 ${mem.confidence}]`,
    };
  });
}
