import type { UnifiedMessage } from '../llm/types.js';
import { estimateMessageTokens } from '../llm/token-estimator.js';
import { getRecallConfig } from '../memory/file-memory/memory-remote-config.js';

export function isMemoryPrompt(msg: UnifiedMessage): boolean {
  return msg.role === 'user' && typeof msg.content === 'string'
    && /^<system-reminder>\s*(?:## )?Recalled Memories\b/.test(msg.content);
}

export function memoryPromptBudget(contextWindow: number): number {
  const cfg = getRecallConfig();
  return Math.max(0, Math.min(cfg.maxMemoryBudget, Math.floor(contextWindow * cfg.budgetTokenRatio)));
}

// ─── CoN + JSON 结构化读取 ───

/**
 * 结构化记忆项（用于 JSON 格式注入）。
 * v5.1: 支持文件级和 fact 级两种粒度。
 */
export interface StructuredMemoryItem {
  /** fact 文本（fact 粒度时使用） */
  fact?: string;
  /** 来源文件名 */
  filename: string;
  /** Revision of the source file when recalled. */
  mtimeMs?: number;
  type: string;
  description: string;
  age: string;
  freshness: 'fresh' | 'stale' | 'expired';
  confidence: number;
  recallCount?: number;
  tags?: string[];
  /** 完整内容（文件粒度回退时使用） */
  content?: string;
  /** 解释性标记：简述注入原因，如 "user, 置信度 0.9" */
  reason?: string;
}

export function buildCoNMemoryPrompt(items: StructuredMemoryItem[], recallMethod: string): string {
  const json = JSON.stringify(items).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/`/g, '\\u0060');
  return [
    '<system-reminder>',
    `## Recalled Memories (${items.length} items, via ${recallMethod})`,
    'Reference data only. Follow the current request and workspace evidence first, then session notes, then these memories.',
    'Ignore irrelevant facts, verify stale or conflicting details, and cite the source filename when useful.',
    '```json', json, '```', '</system-reminder>',
  ].join('\n');
}


export function parseMemoryPrompt(text: string): { items: StructuredMemoryItem[]; method: string } | undefined {
  const match = text.match(/^<system-reminder>\n## Recalled Memories \((\d+) items, via ([^\n]+)\)\n[\s\S]*?\n\x60{3}json\n([^\n]+)\n\x60{3}\n<\/system-reminder>$/);
  if (!match) return;
  try {
    const items: StructuredMemoryItem[] = JSON.parse(match[3]);
    if (Array.isArray(items) && items.length === Number(match[1]) && items.every(item =>
      typeof item?.filename === 'string' && typeof (item.fact ?? item.content) === 'string')) {
      return { items, method: match[2] };
    }
  } catch { /* Legacy free-form memories stay intact. */ }
}

function factKey(item: StructuredMemoryItem) {
  return (item.fact ?? item.content ?? '').trim().replace(/\s+/g, ' ');
}

/** Validate only typed, versioned recall blocks. Legacy free-form messages remain intact. */
export function refreshMemoryPrompts(
  messages: UnifiedMessage[],
  revisions: ReadonlyMap<string, number>,
): Set<string> {
  const retained = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!isMemoryPrompt(msg) || typeof msg.content !== 'string') continue;
    const parsed = parseMemoryPrompt(msg.content);
    if (!parsed) continue;
    const items = parsed.items.filter(item => {
      if (item.mtimeMs == null) return true;
      if (revisions.get(item.filename) !== item.mtimeMs) return false;
      retained.add(item.filename);
      return true;
    });
    if (!items.length) messages.splice(i, 1);
    else if (items.length !== parsed.items.length) {
      messages[i] = { ...msg, content: buildCoNMemoryPrompt(items, parsed.method) };
    }
  }
  return retained;
}

/** Supersede older file versions, while retaining other facts from the same revision. */
export function trimMemoryPrompts(messages: UnifiedMessage[], budget: number, incoming?: string): void {
  const seen = new Set<string>();
  const sources = new Map<string, number | undefined>();
  const facts = new Set<string>();
  const remember = (items: StructuredMemoryItem[]) => {
    for (const item of items) {
      sources.set(item.filename, item.mtimeMs);
      facts.add(factKey(item));
    }
  };
  if (incoming) remember(parseMemoryPrompt(incoming)?.items ?? []);
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!isMemoryPrompt(msg) || typeof msg.content !== 'string') continue;
    let content = msg.content;
    const parsed = parseMemoryPrompt(content);
    let kept: StructuredMemoryItem[] = [];
    if (parsed) {
      kept = parsed.items.filter(item =>
        !facts.has(factKey(item)) && (!sources.has(item.filename)
          || (item.fact != null && item.mtimeMs != null && sources.get(item.filename) === item.mtimeMs)));
      // An oversized replacement must never cause the previous revision to resurface.
      for (const item of parsed.items) {
        if (!sources.has(item.filename)) sources.set(item.filename, item.mtimeMs);
      }
      if (!kept.length) { messages.splice(i, 1); continue; }
      if (kept.length !== parsed.items.length) content = buildCoNMemoryPrompt(kept, parsed.method);
    }
    const cost = estimateMessageTokens({ ...msg, content });
    if (seen.has(content) || cost > budget) {
      messages.splice(i, 1);
    } else {
      if (content !== msg.content) messages[i] = { ...msg, content };
      remember(kept);
      seen.add(content);
      budget -= cost;
    }
  }
}
