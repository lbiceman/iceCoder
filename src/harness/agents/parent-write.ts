import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { ToolCall } from '../../llm/types.js';
import type { ToolResult } from '../../tools/types.js';
import { collectSessionTouchedPaths } from '../intent-checkpoint-store.js';
import { WriteLeaseRegistry } from '../../core/workspace-coordinator.js';

interface ParentTurn {
  id: string;
  registries: Set<WriteLeaseRegistry>;
  closed: boolean;
}
const turns = new AsyncLocalStorage<ParentTurn>();

/** Keep successfully edited files reserved through verification and the final
 * answer. Separate turns, including two runs of one session, never share a key. */
export async function withParentTurnLeases<T>(run: () => Promise<T>): Promise<T> {
  const turn: ParentTurn = { id: 'parent-' + randomUUID(), registries: new Set(), closed: false };
  try {
    return await turns.run(turn, run);
  } finally {
    turn.closed = true;
    for (const registry of turn.registries) registry.releaseAgent(turn.id);
    turn.registries.clear();
  }
}

function writeTargets(root: string, call: ToolCall) {
  const args = call.arguments ?? {};
  const raw = (value: unknown) => typeof value === 'string' && value.trim() ? [path.resolve(root, value)] : [];
  if (/^(?:mcp_.+_)?(?:write_file|edit_file|append_file|patch_file|batch_edit_file|create_directory)$/.test(call.name)) {
    return raw(args.path ?? args.filePath ?? args.file_path);
  }
  if (/^mcp_.+_move_file$/.test(call.name)) return [...raw(args.source), ...raw(args.destination)];
  if (call.name === 'fs_operation') {
    if (args.operation === 'list') return [];
    return [...(args.operation === 'copy' ? [] : raw(args.path ?? args.filePath)), ...raw(args.target)];
  }
  return collectSessionTouchedPaths(call.name, args);
}

/** Also used when delegation is disabled. Child scopes already hold their own leases. */
export async function runWithParentLeases(leases: WriteLeaseRegistry, root: string, call: ToolCall,
  execute: () => Promise<ToolResult>, written?: () => void): Promise<ToolResult> {
  const paths = writeTargets(root, call);
  const command = ['run_command', 'shell_exec', 'git'].includes(call.name);
  if (!paths.length && !command) return execute();
  const turn = turns.getStore();
  if (turn?.closed) return {success:false, output:'', error:'本轮已结束，未执行过期写入。'};
  const agentId = turn?.id ?? 'parent-' + randomUUID();
  const commandId = 'command-' + randomUUID();
  const acquired: string[] = [];
  let keep = false;
  try {
    for (const target of paths) {
      const lease = leases.acquire(root, target, { agentId, description: 'Parent agent' });
      if (!lease.ok) {
        const owner = [lease.holder.sessionId, lease.holder.agentId].filter(Boolean).join('/');
        return { success: false, output: '', error: 'File ' + target + ' is held by ' + owner
          + '. 文件被其他任务占用，请等对方完成后重新读取。不要换用命令或其他工具覆盖。' };
      }
      if (!lease.refreshed) acquired.push(target);
    }
    if (command) {
      const conflict = leases.trackCommand(root, commandId);
      if (conflict) return { success:false, output:'', error:conflict };
    }
    const result = await execute();
    if (result.success) {
      if (turn && !turn.closed && paths.length) {
        turn.registries.add(leases);
        keep = true;
      }
      written?.();
    }
    return result;
  } finally {
    if (command) leases.releaseAgent(commandId);
    if (!keep) {
      if (!turn || turn.closed) leases.releaseAgent(agentId);
      else for (const target of acquired) leases.release(root, target, agentId);
    }
  }
}
