import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ToolCall, ToolDefinition } from '../llm/types.js';
import type { OperationOutcome } from './operation-outcome.js';
import { catalogFields, namespaceOf } from '../mcp/tool-catalog.js';
import { getToolMetadata } from '../tools/tool-metadata.js';

import { isIntentCheckpointWriteTool } from './intent-checkpoint-turn-snapshot.js';

export const MAX_RECOVERY_FILES = 256;

const discovery = new Set(['search_skills','search_mcp_tools','read_skill']);

// Correlate an interrupted operation with a later observation without saving
// raw parameters. Match the complete set of explicit resource identifiers.
function resourceStamp(args: ToolCall['arguments']) {
  const fields = Object.entries(args ?? {}).flatMap(([key,value]) => {
    const field = key.replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase();
    if (!/(?:^|_)(?:id|uid|identifier|uri|url|path|target|ref)$/.test(field) ||
        !(typeof value === 'string' && value.trim() || typeof value === 'number')) return [];
    return [[field,value] as const];
  }).sort(([a],[b]) => a.localeCompare(b,'en'));
  return fields.length ? ':' + createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0,24) : '';
}

function readOnly(def: ToolDefinition) {
  const fields = catalogFields(def);
  return fields.readOnly && !fields.destructive && !fields.mayWrite;
}

function effectName(call: ToolCall, tools: readonly ToolDefinition[]) {
  const {name} = call;
  if (discovery.has(name) || getToolMetadata(name).isReadOnly) return;
  const def = name.startsWith('mcp_') && tools.find(t => t.name === name);
  if (!def) return name.slice(0,100);
  if (readOnly(def)) return;
  const server = namespaceOf(def);
  return ('mcp:' + server + ':' + name.slice(server.length + 5)).slice(0,100) + resourceStamp(call.arguments);
}

export function pendingEffectNames(calls: readonly ToolCall[], tools: readonly ToolDefinition[]) {
  const pending = new Set<string>();
  for (const call of calls) {
    const id = effectName(call, tools);
    if (id) pending.add(id);
  }
  return [...pending];
}

export function pendingEffectSummary(names: readonly string[], separator = ', ') {
  const page = names.slice(0,20).map(name => name.replace(/:[0-9a-f]{24}$/, ''));
  return page.join(separator) + (names.length > page.length ? ' (+' + (names.length - page.length) + ')' : '');
}

// A model may retry a write in the same batch as its first read-back. The
// previous effect must be inspected in a separate round before retrying.
export function repeatsPendingWrite(call: ToolCall, tools: readonly ToolDefinition[], pending?: string[]) {
  if (!pending?.length || !call.name.startsWith('mcp_')) return false;
  const id = effectName(call,tools);
  if (!id) return false;
  // Older checkpoints may lack resource stamps. A retry that omits an
  // identifier must not silently escape an unresolved, stamped operation.
  const operation = id.replace(/:[0-9a-f]{24}$/, '');
  return pending.some(effect => effect === id || effect === operation || effect === call.name ||
    (operation === id && effect.startsWith(operation + ':')));
}

export function outstandingEffects(pending: string[], tools: readonly ToolDefinition[],
  outcomes: OperationOutcome[], mutated: Set<string>, fileTargetsChecked: boolean, calls: readonly ToolCall[] = []) {
  const seen = new Set<string>();
  for (const o of outcomes) {
    if (o.disposition !== 'executed' || o.status !== 'completed' || o.legacySynthetic ||
        mutated.has(o.toolCallId) || discovery.has(o.toolName) || o.toolName === 'agent_team') continue;
    if (o.toolName.startsWith('mcp_')) {
      const def = tools.find(t => t.name === o.toolName);
      if (!def || !readOnly(def)) continue;
      const server = 'mcp:' + namespaceOf(def);
      const call = calls.find(t => t.id === o.toolCallId && t.name === o.toolName);
      seen.add(server);
      if (call) seen.add(server + resourceStamp(call.arguments));
    } else if (o.toolName === 'run_command' || o.effect === 'observe') seen.add(o.toolName);
  }
  return pending.filter(name => {
    if (isIntentCheckpointWriteTool(name)) return !fileTargetsChecked;
    if (name.startsWith('mcp:')) {
      const [,server,,stamp] = name.split(':');
      return !seen.has('mcp:' + server + (stamp ? ':' + stamp : ''));
    }
    if (name.startsWith('mcp_')) {
      const def = tools.find(t => t.name === name);
      return !def || !seen.has('mcp:' + namespaceOf(def));
    }
    if (name === 'run_command') return !seen.has('run_command');
    if (name === 'task') return !seen.has('check_agent') && !seen.has('read_file');
    return !discovery.has(name) && ![...seen].some(key => !key.startsWith('mcp:'));
  });
}

// The prompt is a page of the outstanding work, never the persistence limit.
export function pendingPathSummary(paths: readonly string[]) {
  const page: string[] = [];
  let size = 0;
  for (const file of paths) {
    const item = JSON.stringify(file).replaceAll('<','\\u003c').replaceAll('>','\\u003e');
    if (page.length && (size + item.length > 960 || page.length === 20)) break;
    size += item.length + 1;
    page.push(item);
  }
  return '[' + page.join(',') + ']' + (paths.length > page.length ? ' (+' + (paths.length - page.length) + ')' : '');
}

/** Checkpoints may carry a relative target, never the raw call or file contents. */
function relativeTarget(root: string, value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f]/.test(value)) return;
  const rel = path.relative(root, path.resolve(root, value));
  if (!rel || rel.length > 512 || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return;
  return rel.split(path.sep).join('/');
}

export function boundedTargets(root: string, values: unknown, limit = MAX_RECOVERY_FILES) {
  if (!Array.isArray(values)) return [];
  const targets = new Set<string>();
  for (const value of values.slice(0, limit * 2)) {
    const target = relativeTarget(root, value);
    if (target) targets.add(target);
    if (targets.size === limit) break;
  }
  return [...targets];
}

function fileArgument(call: ToolCall) {
  return call.arguments?.path || call.arguments?.filePath || call.arguments?.file_path;
}

export function pendingWriteTargets(root: string, calls: readonly ToolCall[]) {
  // Keep one overflow item so the pre-dispatch capacity check can refuse the batch.
  const paths = new Set<string>();
  for (const call of calls) {
    if (!isIntentCheckpointWriteTool(call.name)) continue;
    const target = relativeTarget(root, fileArgument(call));
    if (target) paths.add(target);
    if (paths.size > MAX_RECOVERY_FILES) break;
  }
  return [...paths];
}

/** A successful read of an unrelated file cannot clear an uncertain write. */
export function stillUninspected(root: string, targets: string[], calls: readonly ToolCall[], outcomes: OperationOutcome[]) {
  const reads = new Set(outcomes.filter(o => o.toolName === 'read_file' && !o.legacySynthetic
    && o.disposition === 'executed' && o.status === 'completed' && o.effect === 'observe').map(o=>o.toolCallId));
  // A tool batch can run concurrently. A read racing a repair cannot prove
  // which version it observed. Require a subsequent read of that path only.
  const key = (file:string) => process.platform === 'win32' ? file.toLowerCase() : file;
  const wrote = new Set(pendingWriteTargets(root,calls).map(key));
  const inspected = new Set<string>();
  for (const call of calls) {
    if (call.name !== 'read_file' || !reads.has(call.id)) continue;
    const file = relativeTarget(root,fileArgument(call));
    if (file && !wrote.has(key(file))) inspected.add(key(file));
  }
  return targets.filter(file => !inspected.has(key(file)));
}
