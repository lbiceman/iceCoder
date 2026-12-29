import path from 'node:path';
import type { AgentBackgroundHub, DrainedBackgroundResult } from './agent-background-hub.js';
import { agentOwnerExited, listAgentMetas, loadAgentMeta, saveAgentMeta, type AgentMetaRecord } from './agent-store.js';

/** Scope report delivery to the parent session and its active workspace. */
export class AgentReports {
  private root?: string;
  private readonly roots = new Map<string, string>();
  private tail = Promise.resolve();

  constructor(
    private readonly hub: AgentBackgroundHub,
    private readonly sessionsDir: string,
    private readonly session: string,
    private readonly persist: () => boolean,
    private readonly now: () => number,
  ) {}

  register(id: string, root: string) {
    this.roots.set(id, root);
  }

  private matches(root?: string) {
    return !root || !this.root || path.relative(this.root, root) === '';
  }

  visible(id: string) {
    return this.matches(this.roots.get(id));
  }

  // A slow disk read must not republish an output after a later acknowledgement.
  private enqueue(operation: () => Promise<void>) {
    const task = this.tail.then(operation);
    this.tail = task.catch(() => {});
    return task;
  }

  restore(workspace: string, live: (id: string) => boolean, accept: (meta: AgentMetaRecord, pending: boolean) => void,
    recoverForeground = false) {
    const root = path.resolve(workspace);
    this.root = root;
    return this.enqueue(async () => {
      if (!this.persist() || root !== this.root) return;
      const records = await listAgentMetas(this.sessionsDir, this.session);
      for (const meta of records) {
        if (root !== this.root) return;
        const running = meta.status === 'running' || meta.status === 'queued';
        if (!meta.parentToolCallId
          || typeof meta.workspaceRoot !== 'string' || !meta.workspaceRoot || !this.matches(meta.workspaceRoot)
          || live(meta.agentId)) continue;
        if (!meta.background && !meta.interrupted && !running) {
          // Crash between a worker saving its receipt and the parent saving its
          // tool round. Make prior results inspectable, never redeliver edits.
          if (recoverForeground) {
            this.register(meta.agentId,meta.workspaceRoot);
            accept(meta,false);
          }
          continue;
        }
        if (running) {
          if (!agentOwnerExited(meta)) continue;
          meta.status = 'cancelled';
          meta.interrupted = true;
          if (meta.worktreeRoot) meta.worktreeState = 'retained';
          meta.finishedAt = meta.updatedAt = this.now();
          meta.pendingOutput = `[Agent ${meta.agentId}] interrupted before completion: ${meta.description}. Inspect ${meta.worktreeRoot || meta.workspaceRoot} before resuming. Do not replay commands blindly.`;
          await saveAgentMeta(this.sessionsDir, meta).catch(err => console.warn('[agents] Failed to record interruption', err));
          if (root !== this.root || live(meta.agentId)) continue;
        }
        this.register(meta.agentId, meta.workspaceRoot);
        if (!meta.pendingOutput || typeof meta.pendingOutput !== 'string') {
          accept(meta, false);
          continue;
        }
        const existing = this.hub.get(meta.agentId);
        if (existing) {
          const same = existing.sessionId === this.session && existing.toolCallId === meta.parentToolCallId
            && this.matches(existing.workspaceRoot) && existing.output === meta.pendingOutput;
          accept(meta, same);
          continue;
        }
        this.hub.register({
          agentId: meta.agentId, sessionId: this.session, toolCallId: meta.parentToolCallId,
          type: meta.type, description: meta.description, startedAt: meta.startedAt ?? meta.updatedAt, workspaceRoot: root,
        });
        this.hub.finish(meta.agentId, meta.status, meta.pendingOutput);
        accept(meta, true);
      }
    });
  }

  pending(): DrainedBackgroundResult[] {
    return this.hub.list(this.session).flatMap(({ agentId, toolCallId, output, workspaceRoot }) =>
      output !== undefined && this.matches(workspaceRoot) ? [{ agentId, toolCallId, output }] : []);
  }

  nextBatch(delivered?: ReadonlySet<string>) {
    const batch: DrainedBackgroundResult[] = [];
    let remaining = 24000;
    for (const item of this.pending()) {
      if (delivered?.has(item.agentId)) continue;
      if (batch.length && (item.output.length > remaining || batch.length >= 6)) break;
      batch.push(item);
      remaining -= item.output.length;
    }
    return batch;
  }

  drain() {
    const batch = this.pending();
    this.hub.acknowledgeOutputs(this.session, batch);
    return batch;
  }

  acknowledge(delivered: readonly DrainedBackgroundResult[]) {
    const pending = new Map(this.pending().map(item => [item.agentId, item]));
    const batch = delivered.filter(item => {
      const active = pending.get(item.agentId);
      return active && active.toolCallId === item.toolCallId && active.output === item.output;
    });
    return this.enqueue(async () => {
      await Promise.all(batch.map(async item => {
        if (this.persist()) {
          const meta = await loadAgentMeta(this.sessionsDir, this.session, item.agentId);
          if (meta?.pendingOutput !== undefined) {
            if (meta.agentId !== item.agentId || meta.parentSessionId !== this.session ||
              meta.parentToolCallId !== item.toolCallId || meta.pendingOutput !== item.output) return;
            delete meta.pendingOutput;
            try {
              await saveAgentMeta(this.sessionsDir, meta);
            } catch (error) {
              console.warn('[agents] Failed to persist delivery receipt', item.agentId, error);
              return;
            }
          }
        }
        this.hub.acknowledgeOutputs(this.session, [item]);
      }));
    });
  }
}
