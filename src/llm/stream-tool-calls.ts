import { randomUUID } from 'node:crypto';
import { safeParseToolArguments } from './text-sanitize.js';
import { normalizeToolArguments } from '../tools/tool-arguments-normalizer.js';
import type { ToolCall } from './types.js';

export interface ToolFragment { id: string; name: string; json: string }
interface Delta { index?: number; id?: string; function?: { name?: string; arguments?: string } }

export function incompleteToolStream(): Error {
  return Object.assign(new Error('Incomplete or ambiguous tool stream. No calls dispatched.'), { code: 'INCOMPLETE_TOOL_STREAM' });
}

/** Compatible gateways sometimes omit index. Never guess between parallel calls. */
export function appendToolDelta(calls: Map<number, ToolFragment>, delta: Delta) {
  let index = delta.index;
  if (index == null) {
    const match = delta.id && [...calls].find(([, item]) => item.id === delta.id);
    if (match) index = match[0];
    else if (!calls.size) index = 0;
    else if (calls.size === 1 && (!delta.id || ![...calls.values()][0].id)) index = [...calls.keys()][0];
    else if (delta.id && delta.function?.name) index = Math.max(...calls.keys()) + 1;
    else throw incompleteToolStream();
  }
  if (!Number.isSafeInteger(index) || index < 0) throw incompleteToolStream();
  const item = calls.get(index) ?? { id: '', name: '', json: '' };
  if (delta.id && item.id && delta.id !== item.id) throw incompleteToolStream();
  if (delta.id) item.id = delta.id;
  const name = delta.function?.name;
  if (name && item.name !== name) {
    if (item.name && item.json) throw incompleteToolStream();
    item.name = name.startsWith(item.name) ? name : item.name + name;
  }
  item.json += delta.function?.arguments ?? '';
  calls.set(index, item);
}

/** Finish the batch atomically, preserving provider order and the harness's length recovery. */
export function finishToolStream(calls: Map<number, ToolFragment>, stopReason?: string | null): ToolCall[] {
  const seen = new Set<string>();
  return [...calls].sort(([a], [b]) => a - b).map(([, item]) => {
    if (!stopReason || stopReason === 'error' || !item.name || (item.id && seen.has(item.id))) throw incompleteToolStream();
    if (item.id) seen.add(item.id);
    const id = item.id || 'call_' + randomUUID();
    if (stopReason === 'length') return { id, name: item.name, arguments: safeParseToolArguments(item.json || '{}') };
    let args: unknown;
    try { args = JSON.parse(item.json || '{}'); } catch { throw incompleteToolStream(); }
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw incompleteToolStream();
    return { id, name: item.name, arguments: normalizeToolArguments(args as Record<string, unknown>) };
  });
}
