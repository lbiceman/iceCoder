import { getMemoryDecayStatus, retirementReason } from '../memory/file-memory/memory-age.js';
import type { MemoryHeader } from '../memory/file-memory/types.js';
import { updateRecallMetadata } from '../memory/file-memory/memory-recall.js';
import type { UnifiedMessage } from '../llm/types.js';
import { isMemoryPrompt, parseMemoryPrompt, memoryPromptBudget } from './memory-prompt-budget.js';
import { buildStructuredMemoryItems, currentMemoryNames, fitMemoryPrompt } from './memory-recall-view.js';
import type { HarnessStepEvent } from './types.js';
import { relatedTopics, topicScore } from '../memory/file-memory/memory-topic.js';
import { memoryPrefix } from '../memory/file-memory/memory-workspace-filter.js';
import { isMemoryLookupOnly } from '../memory/file-memory/memory-lookup.js';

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
  // The retrieved prompt may predate an edit, retirement or workspace change.
  // Verify the source generation again at the final projection boundary.
  const current = new Map(rows.map(row => [row.filename,row]));
  const topics = relatedTopics(query);
  const overview = isMemoryLookupOnly(query) || /项目(?:规则|约定|规范)|\bproject (?:rules|conventions)\b/i.test(query);
  const relevant = (row: MemoryHeader) => row.level === 'hard_rule' || overview || topicScore(topics, row) > 0 ||
    row.tags?.some(tag => topics.has(tag.replace(/^[^:]+:/,'').toLowerCase()));
  const items = (match?.items ?? []).filter(item => {
    const row = current.get(item.filename);
    if (!row || row.mtimeMs !== item.mtimeMs || retirementReason(row)) return false;
    // Semantic selections have already passed the contextual relevance gate.
    return !match?.method.includes('pre-LLM') || relevant(row);
  });
  const matched = new Set(items.map(item => item.filename));
  const explicit = rows.filter(row => !matched.has(row.filename) && row.evidenceStrength === 'explicit'
    && getMemoryDecayStatus(row) !== 'expired'
    && (row.level === 'hard_rule' || (row.type === 'project' &&
      memoryPrefix(row.filename) && relevant(row))))
    .sort((a,b) => Number(b.level === 'hard_rule') - Number(a.level === 'hard_rule')
      || topicScore(topics,b) - topicScore(topics,a)).slice(0, 12);
  // A short but distinctive subject can be the only overlap in a casual question.
  if (!items.length && !explicit.length && topics.size) {
    const best = rows.filter(r => r.type === 'user' && getMemoryDecayStatus(r) === 'fresh')
      .map(row => ({row, score:topicScore(topics,row)})).sort((a,b)=>b.score-a.score)[0];
    if (best && best.score >= 3) explicit.push(best.row);
  }
  const [valid, pinned] = await Promise.all([
    currentMemoryNames([...matched].map(name => current.get(name)!)),
    buildStructuredMemoryItems(explicit, []),
  ]);
  const method = match?.method ?? 'workspace';
  const priority = (filename: string) => {
    const source = current.get(filename);
    return Number(source?.level === 'hard_rule' && source.evidenceStrength === 'explicit');
  };
  // The UI and recall accounting use the source headers. Do not send a
  // duplicate explanation of type/confidence or internal counters on every turn.
  const candidates = [...items.filter(item => valid.has(item.filename)), ...pinned]
    .sort((a,b) => priority(b.filename) - priority(a.filename))
    .map(({reason,recallCount,...item}) => item);
  const { prompt } = fitMemoryPrompt(candidates, method, memoryPromptBudget(window));
  const result: RequestMemory = { query, prompt };
  if (!prompt) {
    record?.([]);
    return result;
  }
  result.confirm = accepted => {
    const selected = parseMemoryPrompt(accepted)?.items ?? [];
    const names = new Set(selected.filter(item => current.get(item.filename)?.mtimeMs === item.mtimeMs)
      .map(item => item.filename));
    const sources = rows.filter(row => names.has(row.filename) && !retirementReason(row));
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
