import { estimateStringTokens } from '../llm/token-estimator.js';
import { readCompactionContextWindowTokens } from './context-window-tier.js';
import { truncateForRecovery } from './compaction-recovery.js';

// estimateStringTokens charges at least 1/4 per code unit. Bound the search
// even if a provider or a session note supplies a very large string.
function edge(text: string, budget: number, tail = false) {
  const part = (n: number) => tail ? text.slice(text.length - n) : text.slice(0, n);
  let low = 0, high = Math.min(text.length, 4 * budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateStringTokens(part(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return part(low).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
}

/** Preserve a bounded slice of historical evidence inside the same summary budget.
 * Never convert summary text or tool output to a current user instruction. */
export function limitSummary(text: string, ratio = 0.12, structural = text) {
  const limit = Math.max(384, Math.min(12000, Math.floor(readCompactionContextWindowTokens() * ratio)));
  const fits = estimateStringTokens(text) <= limit;
  if (structural === text && fits) return text;

  const evidence: string[] = [];
  let room = Math.floor(limit / 3);
  for (const line of structural.split('\n').reverse()) {
    if (!/^(?:  Failed: |- User excerpt: )/.test(line)) continue;
    const item = truncateForRecovery(line, Math.min(300, room - 4));
    const row = line.startsWith('  ') ? '  ' + item : item;
    if (evidence.includes(row)) continue;
    evidence.unshift(row);
    room -= estimateStringTokens(row + '\n');
    if (room < 48) break;
  }
  if (fits) {
    const complete = [text, ...evidence.filter(row => !text.includes(row))].join('\n');
    if (estimateStringTokens(complete) <= limit) return complete;
  }
  // An occurrence in the uncut middle is not evidence in the final view.
  // Reserve it first and deduplicate only against the two surviving edges.
  const extra = evidence.length ? '\n' + evidence.join('\n') : '';
  const omission = '\n… (earlier details omitted) …\n';
  const remaining = limit - estimateStringTokens(omission + extra) - 2;
  const left = Math.floor(remaining / 3);
  const start = edge(text, left);
  const end = edge(text, remaining - left, true);
  const middle = evidence.filter(line => !start.includes(line) && !end.includes(line));
  return [start, ...middle].join('\n') + omission + end;
}
