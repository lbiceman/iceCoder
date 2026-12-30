import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ToolCall } from '../../llm/types.js';
import { normalizeWorkRelPath } from '../../tools/read-before-edit.js';
import { collectSessionTouchedPaths } from '../intent-checkpoint-store.js';
import { classifyRunCommandResult, extractRunCommandTaskId, type RunCommandResultClassification } from '../run-command-result.js';
import { countLineChanges, type AgentCommandRecord, type AgentCommandConflict, type AgentFileChange, type AgentView } from './agent-result.js';
import type { AgentToolRecorder } from './agent-tool-executors.js';
import { formatCommandLeaseViolationMessage, type WriteLeaseRegistry, type WriteLeaseHolder } from './write-lease.js';

const FILE_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'append_file', 'patch_file', 'batch_edit_file']);

interface CommandTracking {
  toolCallId: string;
  command: string;
  startedAt: number;
  classification?: RunCommandResultClassification;
  taskId?: string;
  /** 以命令开始时的写序号为准。其它写入不能沿用该命令的验收结果。 */
  writeSeq: number;
  /** 命令开始前其它 Agent 租约文件的内容（null = 不存在） */
  foreignLeases: Array<{ absPath: string; content: string | null }>;
}

export interface TrackedAgent {
  agentId: string;
  view: AgentView;
  workspaceRoot: string;
  conflicts: AgentCommandConflict[];
  /** 首次写入前的原始内容（null = 原本不存在） */
  originals: Map<string, string | null>;
  /** 本 Agent 写过的相对路径 → 是否由命令发现 */
  touched: Map<string, { viaCommand: boolean }>;
  fileStats: Map<string, { additions: number; deletions: number; created: boolean; deleted: boolean }>;
  commands: Map<string | symbol, CommandTracking>;
}

async function readFileOrNull(absPath: string): Promise<string | null> {
  try {
    return await fs.readFile(absPath, 'utf-8');
  } catch {
    return null;
  }
}

export function isTerminalClassification(c: RunCommandResultClassification | undefined): boolean {
  return c?.kind === 'foreground' || c?.kind === 'background_completed' || c?.kind === 'background_failed';
}

function commandRecordFrom(tracking: CommandTracking): AgentCommandRecord | null {
  const c = tracking.classification;
  if (!c) return null;
  if (c.kind === 'background_start' || c.kind === 'background_running') {
    return { toolCallId: tracking.toolCallId, command: c.command, exitCode: null, success: true, pending: true };
  }
  if (c.kind === 'foreground') {
    return {
      toolCallId: tracking.toolCallId,
      command: c.command,
      exitCode: c.exitCode ?? (c.foregroundSuccess ? 0 : null),
      success: c.foregroundSuccess,
    };
  }
  return {
    toolCallId: tracking.toolCallId,
    command: c.command,
    exitCode: c.exitCode ?? (c.kind === 'background_completed' ? 0 : null),
    success: c.kind === 'background_completed',
  };
}

/** An identical command line may have multiple simultaneous background jobs. */
export function collectCommandRecords(run: TrackedAgent): AgentCommandRecord[] {
  const records = new Map<string | CommandTracking, AgentCommandRecord>();
  for (const command of run.commands.values()) {
    const record = commandRecordFrom(command);
    if (!record) continue;
    const key = command.taskId ?? command;
    // Reused provider IDs may move earlier entries in the map. A terminal
    // receipt for a concrete job always wins over its older pending frames.
    if (!record.pending || records.get(key)?.pending !== false) records.set(key,record);
  }
  return [...records.values()];
}

/** One write sequence per parent, shared by all child runs and parent edits. */
export class AgentToolTracking {
  private writeSeq = 0;

  constructor(
    private readonly leases: WriteLeaseRegistry,
    private readonly runs: ReadonlyMap<string, TrackedAgent>,
    private readonly now: () => number,
  ) {}

  get revision() { return this.writeSeq; }
  noteWrite() { this.writeSeq++; }

  writeTargets(run: TrackedAgent, toolCall: ToolCall): string[] {
    if (!FILE_WRITE_TOOLS.has(toolCall.name) && toolCall.name !== 'fs_operation') return [];
    return collectSessionTouchedPaths(toolCall.name, toolCall.arguments)
      .map(p => normalizeWorkRelPath(run.workspaceRoot, p));
  }

  onCommandWorkspaceChange(
    run: TrackedAgent,
    toolCall: ToolCall,
    diff: { created: string[]; changed: string[]; deleted: string[]; bulkCreatedSkipped?: number },
  ): void {
    const tracking = run.commands.get(toolCall.id);
    const startedAt = tracking?.startedAt ?? this.now();
    const command = tracking?.command ?? String(toolCall.arguments?.command ?? toolCall.name);
    let ownMutation = (diff.bulkCreatedSkipped ?? 0) > 0;
    const all = [
      ...diff.created.map(p => ({ p, kind: 'created' as const })),
      ...diff.changed.map(p => ({ p, kind: 'changed' as const })),
      ...diff.deleted.map(p => ({ p, kind: 'deleted' as const })),
    ];
    for (const { p, kind } of all) {
      const rel = normalizeWorkRelPath(run.workspaceRoot, p);
      const holder = this.leases.holderOf(run.workspaceRoot, rel);
      if (holder && holder.agentId !== run.agentId) {
        // 持有者在命令开始前就写过：命令改了别人正在改的文件。
        // 持有者在命令运行期间写入：那是对方自己的改动，不算本命令的。
        if (holder.lastWriteAt < startedAt) {
          const conflict = { path: rel, command, otherAgentId: holder.agentId, otherDescription: holder.description };
          run.conflicts.push(conflict);
          const other = this.runs.get(holder.agentId);
          other?.conflicts.push({
            path: rel,
            command,
            otherAgentId: run.agentId,
            otherDescription: run.view.description,
          });
        }
        continue;
      }
      ownMutation = true;
      if (!run.touched.has(rel)) run.touched.set(rel, { viaCommand: true });
      if (!run.originals.has(rel) && kind === 'created') run.originals.set(rel, null);
      if (kind === 'deleted' && !run.fileStats.has(rel)) {
        run.fileStats.set(rel, { additions: 0, deletions: 0, created: false, deleted: true });
      }
      if (kind === 'created') void this.refreshFileStat(run, rel);
    }
    if (ownMutation) {
      const current = tracking?.writeSeq === this.writeSeq;
      this.writeSeq++;
      if (tracking && current) tracking.writeSeq = this.writeSeq;
    }
  }

  // ─── 工具记录 ───

  createRecorder(run: TrackedAgent): AgentToolRecorder {
    return {
      beforeTool: async (toolCall) => {
        if (toolCall.name === 'run_command' || toolCall.name === 'shell_exec') {
          const args = toolCall.arguments ?? {};
          const foreignLeases = await Promise.all(
            this.leases.leasesHeldByOthers(run.agentId, run.workspaceRoot).map(async ({ absPath }) => ({
              absPath,
              content: await readFileOrNull(absPath),
            })),
          );
          // Provider IDs may repeat in later turns. Keep the earlier invocation
          // in the log so its outstanding job cannot vanish on reuse.
          const previous = run.commands.get(toolCall.id);
          if (previous) {
            run.commands.delete(toolCall.id);
            run.commands.set(Symbol(),previous);
          }
          run.commands.set(toolCall.id, {
            toolCallId: toolCall.id,
            command: String(args.command ?? args.cmd ?? args.action ?? ''),
            startedAt: this.now(),
            writeSeq: this.writeSeq,
            foreignLeases,
          });
        }
        for (const rel of this.writeTargets(run, toolCall)) {
          if (!run.originals.has(rel)) {
            run.originals.set(rel, await readFileOrNull(path.resolve(run.workspaceRoot, rel)));
          }
        }
      },
      afterTool: async (toolCall, result) => {
        if (toolCall.name === 'run_command' || toolCall.name === 'shell_exec') {
          const tracking = run.commands.get(toolCall.id);
          const violations = tracking ? await this.commandLeaseViolations(run, tracking) : [];
          if (toolCall.name === 'run_command') {
            const output = result.success ? result.output : `${result.error ?? ''}\n${result.output}`;
            const classification = classifyRunCommandResult(toolCall.arguments, output, result.success && !violations.length);
            if (tracking && classification) {
              tracking.classification = classification;
              if (classification.kind !== 'foreground') {
                tracking.taskId = extractRunCommandTaskId(toolCall.arguments,output) ?? undefined;
                if (classification.kind !== 'background_start') {
                  // A poll does not start a new verification. Without its
                  // original launch we can display it but cannot reuse it.
                  const launch = tracking.taskId && [...run.commands.values()].reverse().find(c =>
                    c.taskId === tracking.taskId && c.classification?.kind === 'background_start');
                  tracking.writeSeq = launch && launch.command === classification.command ? launch.writeSeq : -1;
                }
              }
              if (violations.length) tracking.writeSeq = -1;
            } else if (tracking) {
              run.commands.delete(toolCall.id);
            }
            run.view.commands = collectCommandRecords(run).map(c => ({ command: c.command, exitCode: c.exitCode }));
          }
          if (violations.length === 0) return;
          const message = formatCommandLeaseViolationMessage(violations);
          return { ...result, success: false, error: result.error ? `${message}\n${result.error}` : message };
        }
        if (!result.success) return;
        const targets = this.writeTargets(run, toolCall);
        if (targets.length === 0) return;
        const now = this.now();
        this.writeSeq++;
        for (const rel of targets) {
          if (!run.touched.has(rel)) run.touched.set(rel, { viaCommand: false });
          this.leases.acquire(run.workspaceRoot, rel, { agentId: run.agentId, description: run.view.description }, now);
          void this.refreshFileStat(run, rel);
        }
      },
    };
  }

  /** 命令改动了其它 Agent 在命令开始前就已写过的租约文件。 */
  private async commandLeaseViolations(
    run: TrackedAgent,
    tracking: CommandTracking,
  ): Promise<Array<{ path: string; holder: WriteLeaseHolder }>> {
    const out: Array<{ path: string; holder: WriteLeaseHolder }> = [];
    for (const snap of tracking.foreignLeases) {
      const holder = this.leases.holderOf(run.workspaceRoot, snap.absPath);
      // 租约已释放，或持有者在命令运行期间自己写入：不算本命令的改动
      if (!holder || holder.agentId === run.agentId || holder.lastWriteAt >= tracking.startedAt) continue;
      if (await readFileOrNull(snap.absPath) === snap.content) continue;
      out.push({ path: normalizeWorkRelPath(run.workspaceRoot, snap.absPath), holder });
    }
    return out;
  }

  private async refreshFileStat(run: TrackedAgent, rel: string): Promise<void> {
    const original = run.originals.get(rel) ?? null;
    const current = await readFileOrNull(path.resolve(run.workspaceRoot, rel));
    const { additions, deletions } = countLineChanges(original, current);
    run.fileStats.set(rel, {
      additions,
      deletions,
      created: original === null && current !== null,
      deleted: original !== null && current === null,
    });
    run.view.filesChanged = this.liveFileList(run);
  }

  private liveFileList(run: TrackedAgent): AgentView['filesChanged'] {
    return [...run.fileStats.entries()]
      .filter(([rel, s]) => run.touched.has(rel) && (s.additions > 0 || s.deletions > 0 || s.created || s.deleted))
      .map(([rel, s]) => ({ path: rel, additions: s.additions, deletions: s.deletions }));
  }

  async finalFileChanges(run: TrackedAgent): Promise<AgentFileChange[]> {
    const out: AgentFileChange[] = [];
    for (const [rel, meta] of run.touched) {
      const original = run.originals.has(rel) ? run.originals.get(rel)! : undefined;
      const current = await readFileOrNull(path.resolve(run.workspaceRoot, rel));
      if (original === undefined) {
        // The inventory proves a change but does not have a line-level baseline.
        out.push({ path: rel, additions: 0, deletions: 0,
          ...(current === null ? { deleted:true } : {}), ...(meta.viaCommand ? { viaCommand:true } : {}) });
        continue;
      }
      if (original === current) continue;
      const { additions, deletions } = countLineChanges(original, current);
      out.push({
        path: rel,
        additions,
        deletions,
        ...(original === null && current !== null ? { created: true } : {}),
        ...(original !== null && current === null ? { deleted: true } : {}),
        ...(meta.viaCommand ? { viaCommand: true } : {}),
      });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }
}
