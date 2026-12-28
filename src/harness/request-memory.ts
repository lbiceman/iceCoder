import { getMemoryDecayStatus } from '../memory/file-memory/memory-age.js';
import type { MemoryHeader } from '../memory/file-memory/types.js';
import { updateRecallMetadata } from '../memory/file-memory/memory-recall.js';
import type { UnifiedMessage } from '../llm/types.js';
import { isMemoryPrompt, parseMemoryPrompt, memoryPromptBudget } from './memory-prompt-budget.js';
import { buildStructuredMemoryItems, fitMemoryPrompt } from './memory-recall-view.js';
import type { HarnessStepEvent } from './types.js';

export interface RequestMemory {
  query: string;
  prompt: string;
  confirm?: (accepted: string) => void;
}

/** Project explicit workspace facts and topical results through one renderer and
 * one budget. Never put recalled text into the conversation used by extraction. */
export async function projectMemory(
  query: string, view: UnifiedMessage[], rows: MemoryHeader[], window: number,
  onStep?: (event: HarnessStepEvent) => void,
  record?: (sent: MemoryHeader[]) => void,
): Promise<RequestMemory> {
  const message = view.find(isMemoryPrompt);
  const match = typeof message?.content === 'string' ? parseMemoryPrompt(message.content) : undefined;
  const items = match?.items ?? [];
  const matched = new Set(items.map(item => item.filename));
  const explicit = rows.filter(row => !matched.has(row.filename)
    && row.type === 'project' && row.evidenceStrength === 'explicit'
    && getMemoryDecayStatus(row) !== 'expired'
    && /^ws-[a-f0-9]{20}--/.test(row.filename)).slice(0, 12);
  const pinned = await buildStructuredMemoryItems(explicit, []);
  const method = match?.method ?? 'workspace';
  const { prompt } = fitMemoryPrompt([...items, ...pinned], method, memoryPromptBudget(window));
  const result: RequestMemory = { query, prompt };
  if (!prompt) {
    record?.([]);
    return result;
  }
  result.confirm = accepted => {
    const selected = parseMemoryPrompt(accepted)?.items ?? [];
    const names = new Set(selected.map(item => item.filename));
    const sources = rows.filter(row => names.has(row.filename));
    record?.(sources);
    if (!sources.length) {
      onStep?.({type: 'memory_event', memoryKind: 'recall_skipped', memoryDetail: '本次请求空间不足，已省略召回记忆'});
    } else {
      void updateRecallMetadata(sources);
      const examples = sources.slice(0, 3).map(row => row.name || row.filename).join('、');
      onStep?.({
        type: 'memory_event', memoryKind: method.includes('pre-LLM') ? 'recall_coarse_hit' : 'recall_hit',
        memoryDetail: '本轮已发送 ' + sources.length + ' 条记忆，包含 ' + examples,
      });
    }
    result.confirm = undefined;
  };
  return result;
}
