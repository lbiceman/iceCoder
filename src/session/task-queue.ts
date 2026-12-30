import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { publishDataFile } from '../runtime/data-write.js';
import path from 'node:path';
import { withStoreClaim } from '../core/process-claims.js';
import { parseReasoningEffort, type ReasoningEffort } from '../llm/reasoning-effort.js';

export interface QueuedTask {
  id: string;
  text: string;
  messageId?: string;
  images?: string[];
  skills?: string[];
  referencePaths?: string[];
  /** 该任务整轮 LLM 调用使用的推理强度（发送时捕获） */
  reasoningEffort?: ReasoningEffort;
  enqueuedAt: number;
  source: 'implicit' | 'explicit';
  /** 后台子 Agent 完成后的自动续跑：不产生用户气泡，只给主 Agent 继续工作。 */
  continuation?: boolean;
  /** 由定时任务投递时的任务 id，用于回写执行结果。 */
  scheduledTaskId?: string;
  autoApprove?: boolean;
}

export type TaskEnqueueInput = Omit<QueuedTask, 'id' | 'enqueuedAt'> & { text: string };

function taskQueueFilePath(sessionsDir: string, sessionId: string): string {
  return path.join(sessionsDir, `${sessionId}.task-queue.json`);
}

function toQueuedTask(task: TaskEnqueueInput, id: string, enqueuedAt: number): QueuedTask {
  const reasoningEffort = parseReasoningEffort(task.reasoningEffort);
  return {
    id,
    text: task.text,
    messageId: task.messageId,
    images: task.images,
    referencePaths: task.referencePaths,
    skills: task.skills,
    enqueuedAt,
    source: task.source,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(task.continuation ? { continuation: true } : {}),
    ...(task.scheduledTaskId ? { scheduledTaskId: task.scheduledTaskId } : {}),
    ...(task.scheduledTaskId && task.autoApprove === true ? { autoApprove: true } : {}),
  };
}

function withParsedReasoningEffort(item: QueuedTask): QueuedTask {
  const reasoningEffort = parseReasoningEffort(item.reasoningEffort);
  if (reasoningEffort) return { ...item, reasoningEffort };
  if (!item.reasoningEffort) return item;
  const { reasoningEffort: _drop, ...rest } = item;
  return rest;
}

export class TaskQueueManager {
  /** 按会话串行化读写，单实例保持提交顺序，跨进程由文件占用记录协调。 */
  private readonly opTails = new Map<string, Promise<void>>();

  constructor(readonly sessionsDir: string) {}

  private runExclusive<T>(sessionId: string, op: () => Promise<T>): Promise<T> {
    const prev = this.opTails.get(sessionId) ?? Promise.resolve();
    const run = prev.then(op, op);
    const tail = run.then(() => undefined, () => undefined);
    this.opTails.set(sessionId, tail);
    void tail.then(() => {
      if (this.opTails.get(sessionId) === tail) this.opTails.delete(sessionId);
    });
    return run;
  }

  /** 测试用：当前仍挂着串行链的会话数。 */
  pendingOpCount(): number {
    return this.opTails.size;
  }

  private async readFromDisk(file: string): Promise<QueuedTask[]> {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    // Never overwrite a damaged queue with an empty one on the next enqueue.
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    if (!Array.isArray(parsed) || !parsed.every(item => item && typeof item.id === 'string'
        && typeof item.text === 'string' && (item.source === 'explicit' || item.source === 'implicit'))) {
      throw new Error('任务队列文件损坏，已保留原文件。请先检查 ' + path.basename(file));
    }
    return parsed.map(withParsedReasoningEffort);
  }

  private async persist(file: string, queue: QueuedTask[]): Promise<void> {
    if (!queue.length) {
      try { await fs.unlink(file); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      return;
    }
    await fs.mkdir(this.sessionsDir, { recursive: true });
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(tmp, JSON.stringify(queue), { flag: 'wx', mode: 0o600, flush: true });
      await publishDataFile(tmp, file);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  /** Load only after acquiring the claim. A failed commit cannot leak into a later operation. */
  private update(sessionId: string, change: (queue: QueuedTask[]) => QueuedTask | undefined) {
    const file = taskQueueFilePath(this.sessionsDir, sessionId);
    return this.runExclusive(sessionId, () => withStoreClaim(file, async () => {
      const queue = await this.readFromDisk(file);
      const item = change(queue);
      if (item) await this.persist(file, queue);
      return item;
    }));
  }

  async load(sessionId: string): Promise<void> {
    await this.list(sessionId);
  }

  list(sessionId: string): Promise<QueuedTask[]> {
    return this.runExclusive(sessionId, () => this.readFromDisk(taskQueueFilePath(this.sessionsDir, sessionId)));
  }

  enqueue(sessionId: string, task: TaskEnqueueInput): Promise<QueuedTask> {
    return this.insertAt(sessionId, Infinity, task);
  }

  dequeue(sessionId: string): Promise<QueuedTask | undefined> {
    return this.update(sessionId, queue => queue.shift());
  }

  removeById(sessionId: string, id: string): Promise<QueuedTask | undefined> {
    return this.update(sessionId, queue => {
      const index = queue.findIndex(item => item.id === id);
      return index < 0 ? undefined : queue.splice(index, 1)[0];
    });
  }

  async insertAt(sessionId: string, index: number, task: TaskEnqueueInput): Promise<QueuedTask> {
    const entry = toQueuedTask(task, randomUUID(), Date.now());
    await this.update(sessionId, queue => {
      queue.splice(Math.max(0, Math.min(index, queue.length)), 0, entry);
      return entry;
    });
    return entry;
  }

  clearSession(sessionId: string): Promise<void> {
    const file = taskQueueFilePath(this.sessionsDir, sessionId);
    return this.runExclusive(sessionId, () => withStoreClaim(file, () => this.persist(file, [])));
  }
}

let sharedTaskQueueManager: TaskQueueManager | null = null;

export function getTaskQueueManager(sessionsDir?: string): TaskQueueManager {
  const dir = sessionsDir ?? path.resolve(process.env.ICE_SESSIONS_DIR!);
  if (!sharedTaskQueueManager || sharedTaskQueueManager.sessionsDir !== dir) {
    sharedTaskQueueManager = new TaskQueueManager(dir);
  }
  return sharedTaskQueueManager;
}

export function resetTaskQueueManagerForTests(): void {
  sharedTaskQueueManager = null;
}
