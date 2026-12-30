import path from 'node:path';
import type { UnifiedMessage } from '../llm/types.js';
import { initSessionMemoryState } from '../memory/file-memory/session-memory.js';
import { sessionContextWriteEpoch } from './session-context-write-gate.js';
import { userRequestText } from './harness-message-utils.js';

/** Web creates a Harness per turn. Only keep activation-independent state between turns.
 * Never retain an adapter, tool executor or conversation in idle entries. */
export class SessionMemoryRuntime {
  readonly notes;
  readonly pending = new Set<Promise<void>>();
  private tails = new Map<'extract' | 'notes', Promise<void>>();
  successful = 0;
  throttle = 0;
  notesFailures = 0;
  retryAfter = 0;
  lastConfirmed: { filenames: string[]; timestamp: number; turnCount: number } | null = null;
  readonly notices: string[] = [];

  constructor(dir: string, readonly id: string, readonly epoch: number) {
    this.notes = initSessionMemoryState(dir, id);
  }

  enqueue(lane: 'extract' | 'notes', callback: () => Promise<void>): Promise<void> {
    const prior = this.tails.get(lane);
    const run = async () => {
      if (this.epoch === sessionContextWriteEpoch(this.id)) await callback();
    };
    const job = (prior ? prior.then(run, run) : run()).finally(() => {
      this.pending.delete(job);
      if (this.tails.get(lane) === job) this.tails.delete(lane);
    });
    this.pending.add(job);
    this.tails.set(lane, job);
    return job;
  }
}

const runtimes = new Map<string, SessionMemoryRuntime>();

export function sessionMemoryRuntime(dir: string | undefined, id: string, root: string, memoryDir: string) {
  const epoch = sessionContextWriteEpoch(id);
  if (!dir) return new SessionMemoryRuntime('data/sessions', id, epoch);
  const key = JSON.stringify([path.resolve(dir), id, path.resolve(root), path.resolve(memoryDir)]);
  const existing = runtimes.get(key);
  const runtime = existing?.epoch === epoch ? existing : new SessionMemoryRuntime(dir, id, epoch);
  runtimes.delete(key);
  runtimes.set(key, runtime);
  if (runtimes.size > 256) {
    for (const [oldKey, entry] of runtimes) {
      if (!entry.pending.size && entry !== runtime) runtimes.delete(oldKey);
      if (runtimes.size <= 256) break;
    }
  }
  return runtime;
}

export function forgetSessionMemoryRuntime(id: string) {
  for (const [key, entry] of runtimes) if (entry.id === id) runtimes.delete(key);
}

/** Extraction only sees the current request and its answer. The anchor survives
 * compaction, unlike an offset into an earlier version of the history. */
export function currentTurnMessages(messages: UnifiedMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m.alsoNote && userRequestText(m).trim()) return messages.slice(i);
  }
  return [];
}
