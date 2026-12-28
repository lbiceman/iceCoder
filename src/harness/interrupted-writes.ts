import path from 'node:path';
import type { ToolCall } from '../llm/types.js';
import type { OperationOutcome } from './operation-outcome.js';

const directWrites = new Set(['write_file','append_file','edit_file','batch_edit_file']);

/** Checkpoints may carry a relative target, never the raw call or file contents. */
function relativeTarget(root: string, value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f]/.test(value)) return;
  const rel = path.relative(root, path.resolve(root, value));
  if (!rel || rel.length > 512 || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return;
  return rel.split(path.sep).join('/');
}

export function boundedTargets(root: string, values: unknown) {
  if (!Array.isArray(values)) return [];
  const targets = new Set<string>();
  for (const value of values.slice(0, 64)) {
    const target = relativeTarget(root, value);
    if (target) targets.add(target);
    if (targets.size === 20) break;
  }
  return [...targets];
}

function fileArgument(call: ToolCall) {
  return call.arguments?.path || call.arguments?.filePath || call.arguments?.file_path;
}

export function pendingWriteTargets(root: string, calls: readonly ToolCall[]) {
  return boundedTargets(root, calls.filter(call=>directWrites.has(call.name))
    .map(fileArgument));
}

/** A successful read of an unrelated file cannot clear an uncertain write. */
export function stillUninspected(root: string, targets: string[], calls: readonly ToolCall[], outcomes: OperationOutcome[]) {
  const reads = new Set(outcomes.filter(o => o.toolName === 'read_file' && !o.legacySynthetic
    && o.disposition === 'executed' && o.status === 'completed' && o.effect === 'observe').map(o=>o.toolCallId));
  const inspected = calls.filter(call=>call.name === 'read_file' && reads.has(call.id))
    .map(call=>relativeTarget(root,fileArgument(call)));
  return targets.filter(file=>!inspected.some(read => read && !path.relative(path.resolve(root,file),path.resolve(root,read))));
}
