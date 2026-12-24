import { parseMemoryPrompt } from './memory-prompt-budget.js';
import { sessionContextWriteEpoch } from './session-context-write-gate.js';
import { estimateMessageTokens } from '../llm/token-estimator.js';

interface Budget {
  window: number;
  input: number;
  output: number;
  removed: number;
  toolCost: number;
}

interface Snapshot extends Budget {
  memoryTokens: number;
  memoryOmitted: boolean;
  memories: { filename: string; method: string; freshness: string; confidence: number }[];
}

// Display-only, bounded and body-free. Never resurrect telemetry after a rollback.
const latest = new Map<string, { epoch: number; snapshot: Snapshot }>();

export function recordRequestBudget(id: string, budget: Budget, sentMemory: string, offered: boolean,
  epoch = sessionContextWriteEpoch(id)) {
  if (epoch !== sessionContextWriteEpoch(id)) return;
  const parsed = parseMemoryPrompt(sentMemory);
  const records = new Map<string, Snapshot['memories'][number]>();
  if (parsed) for (const item of parsed.items) records.set(item.filename, {
    filename: item.filename, method: parsed.method, freshness: item.freshness, confidence: item.confidence,
  });
  latest.delete(id);
  latest.set(id, { epoch, snapshot: {
    ...budget, memoryTokens: sentMemory ? estimateMessageTokens({role: 'user', content: sentMemory}) : 0,
    memoryOmitted: offered && !sentMemory, memories: [...records.values()],
  } });
  if (latest.size > 256) latest.delete(latest.keys().next().value!);
}

export function lastRequestBudget(id: string): Snapshot | undefined {
  const record = latest.get(id);
  return record?.epoch === sessionContextWriteEpoch(id) ? record.snapshot : undefined;
}
