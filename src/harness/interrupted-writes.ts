import { isBrowserMutation } from '../tools/browser-actions.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { ToolCall, ToolDefinition, ToolResultMeta } from '../llm/types.js';
import { readVersion } from './file-read-freshness.js';
import type { ToolResult } from '../tools/types.js';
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
  if (name === 'browser') {
    const action = call.arguments?.action;
    if (!isBrowserMutation(action)) return;
    return 'browser:' + action + ':' + createHash('sha256').update(call.id).digest('hex').slice(0,16);
  }
  if (name === 'run_command') {
    const {action, command, cmd} = call.arguments ?? {};
    if (action === 'check' || action === 'list') return;
    // An interrupted launch has no durable process ID. Keep only a fingerprint,
    // never the shell text. Checking any other process cannot settle this call.
    const text = typeof command === 'string' ? command.trim() : '';
    const input = text || (typeof cmd === 'string' ? cmd.trim() : '');
    return input ? name + ':' + createHash('sha256').update(input).digest('hex').slice(0,16) : name;
  }
  const def = name.startsWith('mcp_') && tools.find(t => t.name === name);
  if (!def) return name.slice(0,100);
  if (readOnly(def)) return;
  const server = namespaceOf(def);
  return ('mcp:' + server + ':' + name.slice(server.length + 5)).slice(0,100) + resourceStamp(call.arguments);
}

export function isPendingTask(name: string) {
  return name === 'task' || name.startsWith('task:');
}

const resourceSuffix = /:[0-9a-f]{24}$/;
const unknownSuffix = /:unknown-[0-9a-f]{12}$/;
/** Keep acknowledged dispatches separate from lost replies. Only a new snapshot
 * of the original tab can show a change. Its business meaning still needs review. */
export function browserFollowUp(call: ToolCall, result?: ToolResult): string | undefined {
  if (call.name !== 'browser' || !isBrowserMutation(call.arguments?.action)) return;
  if (result?.uncertain) return effectName(call, []);
  if (!result?.success || call.arguments.action === 'fill') return;
  const {target, version} = result.receipt ?? {};
  if (target && version && /^[a-f0-9]{24}$/.test(target) && /^[a-f0-9]{24}$/.test(version)) {
    return 'browser:review:' + target + ':' + version;
  }
  return effectName(call, []);
}

function browserPending(name: string) {
  // Legacy versions persisted only the tool name. Never settle it with arbitrary reads.
  return name === 'browser' || name.startsWith('browser:');
}

export function needsManualReceipt(name: string) {
  if (browserPending(name)) return true;
  return isPendingTask(name) || name === 'run_command' || name.startsWith('run_command:') || name.startsWith('mcp_') ||
    (name.startsWith('mcp:') && !resourceSuffix.test(name));
}

export function pendingEffectNames(calls: readonly ToolCall[], tools: readonly ToolDefinition[],
  reserveTask?: (call: ToolCall) => string) {
  const pending = new Set<string>();
  for (const call of calls) {
    const id = effectName(call, tools);
    if (!id) continue;
    // Provider call IDs may repeat between requests. Allocate an identity
    // before the durable marker, and pass that same ID to the actual worker.
    if (id === 'task') pending.add('task:' + (reserveTask?.(call) ?? randomUUID().slice(0,8)));
    else if (id.startsWith('mcp:') && !resourceSuffix.test(id)) {
      pending.add(id + ':unknown-' + randomUUID().replaceAll('-','').slice(0,12));
    } else pending.add(id);
  }
  return [...pending];
}

export function pendingEffectSummary(names: readonly string[], separator = ', ') {
  const page = names.slice(0,20).map(name => name.replace(resourceSuffix, ''));
  return page.join(separator) + (names.length > page.length ? ' (+' + (names.length - page.length) + ')' : '');
}

// A model may retry a write in the same batch as its first read-back. The
// previous effect must be inspected in a separate round before retrying.
export function repeatsPendingWrite(call: ToolCall, tools: readonly ToolDefinition[], pending?: string[]) {
  if (!pending?.length) return false;
  if (call.name === 'browser') return isBrowserMutation(call.arguments?.action) && pending.some(browserPending);
  if (call.name === 'task') return pending.some(isPendingTask);
  if (!call.name.startsWith('mcp_') && call.name !== 'run_command') return false;
  const id = effectName(call,tools);
  if (!id) return false;
  if (call.name === 'run_command') return pending.includes(id) || pending.includes(call.name);
  // Older checkpoints may lack resource stamps. A retry that omits an
  // identifier must not silently escape an unresolved, stamped operation.
  const operation = id.replace(resourceSuffix, '');
  return pending.some(effect => effect === id || effect.replace(unknownSuffix,'') === operation ||
    effect === call.name || (operation === id && effect.startsWith(operation + ':')));
}

export function outstandingEffects(pending: string[], tools: readonly ToolDefinition[],
  outcomes: OperationOutcome[], mutated: Set<string>, fileTargetsChecked: boolean, calls: readonly ToolCall[] = [],
  completedAgents?: ReadonlyMap<string, readonly {agentId:string; requiresInspection?:boolean}[]>) {
  const reviewed = new Map<string, string>();
  const seen = new Set<string>();
  for (const o of outcomes) {
    if (o.disposition !== 'executed' || o.status !== 'completed' || o.legacySynthetic ||
        mutated.has(o.toolCallId) || discovery.has(o.toolName) || o.toolName === 'agent_team') continue;
    if (o.toolName === 'browser') {
      const call = calls.find(c => c.id === o.toolCallId && c.name === o.toolName);
      if (call?.arguments.action === 'snapshot' && o.effect === 'observe' && o.receipt?.target && o.receipt.version) {
        reviewed.set(o.receipt.target, o.receipt.version);
      }
      continue;
    }
    if (o.toolName.startsWith('mcp_')) {
      const def = tools.find(t => t.name === o.toolName);
      if (!def || !readOnly(def)) continue;
      const server = 'mcp:' + namespaceOf(def);
      const call = calls.find(t => t.id === o.toolCallId && t.name === o.toolName);
      const stamp = call && resourceStamp(call.arguments);
      if (stamp) seen.add(server + stamp);
    } else if (o.toolName === 'check_agent') {
      for (const agent of completedAgents?.get(o.toolCallId) ?? []) {
        if (!agent.requiresInspection) seen.add('task:' + agent.agentId);
      }
    } else if (o.toolName === 'run_command' || o.effect === 'observe') seen.add(o.toolName);
  }
  return pending.filter(name => {
    if (isIntentCheckpointWriteTool(name)) return !fileTargetsChecked;
    if (isPendingTask(name)) return !seen.has(name);
    if (name.startsWith('browser:review:')) {
      const [, , tab, version] = name.split(':');
      return !reviewed.has(tab) || reviewed.get(tab) === version;
    }
    if (needsManualReceipt(name)) return true;
    if (name.startsWith('mcp:')) {
      const [,server,,stamp] = name.split(':');
      return !stamp || !seen.has('mcp:' + server + ':' + stamp);
    }
    return !discovery.has(name) && ![...seen].some(key => !key.startsWith('mcp:') && !isPendingTask(key));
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
export function stillUninspected(root: string, targets: string[], calls: readonly ToolCall[], outcomes: OperationOutcome[],
  evidence?: { visible: Map<string, ToolResultMeta>; versions: Map<string, string> }) {
  const reads = new Set(outcomes.filter(o => o.toolName === 'read_file' && !o.legacySynthetic
    && o.disposition === 'executed' && o.status === 'completed' && o.effect === 'observe').map(o=>o.toolCallId));
  // A tool batch can run concurrently. A read racing a repair cannot prove
  // which version it observed. Require a subsequent read of that path only.
  const key = (file:string) => process.platform === 'win32' ? file.toLowerCase() : file;
  const wrote = new Set(pendingWriteTargets(root,calls).map(key));
  const requested = new Map(targets.map(file => [key(file), file]));
  const inspected = new Set<string>();
  for (const call of calls) {
    if (call.name !== 'read_file' || !reads.has(call.id)) continue;
    const file = relativeTarget(root,fileArgument(call));
    if (!file || wrote.has(key(file))) continue;
    const name = requested.get(key(file));
    if (!name) continue;
    const meta = evidence?.visible.get(call.id);
    if (meta) {
      if (meta.success === false || meta.strategy === 'omitted') continue;
      if (meta.path && key(relativeTarget(root, meta.path) ?? '') !== key(file)) continue;
      // An explicitly restricted excerpt cannot settle a whole output. The
      // default read may still be automatically paged for a large artifact.
      if (meta.lines && (meta.lines.start !== 1 || meta.lines.end < meta.lines.total) &&
          (call.arguments.offset != null || call.arguments.limit != null)) continue;
      if (meta.readVersion) evidence!.versions.set(name, meta.readVersion);
    }
    inspected.add(key(file));
  }
  return targets.filter(file => !inspected.has(key(file)));
}

/** Recheck only file identity, never reread contents outside the tool policy. */
export async function changedAfterInspection(root: string, versions: ReadonlyMap<string,string>) {
  const stale: string[] = [];
  for (const [file, expected] of versions) {
    if (await readVersion(path.resolve(root, file)) !== expected) stale.push(file);
  }
  return stale;
}
