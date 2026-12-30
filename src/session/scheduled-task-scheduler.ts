import {
  advanceSchedule,
  intervalToMs,
  nextClockRunAt,
  type ScheduledTask,
  type ScheduledTaskStore,
} from './scheduled-task-store.js';
import { processExited } from '../core/process-claims.js';

/** Node 的 setTimeout 上限约 24.8 天；留出余量。 */
export const MAX_TIMEOUT_MS = 2_147_000_000;

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;

export interface ScheduledTaskSchedulerOptions {
  store: Pick<ScheduledTaskStore, 'list' | 'get' | 'replaceNextRunAt' | 'updateRunState' | 'update'>
    & Partial<Pick<ScheduledTaskStore, 'claimDue'>>;
  /** 将任务投递到执行链路（入队）；抛错表示投递失败。 */
  execute: (task: ScheduledTask) => Promise<void>;
  /** 上一次执行尚未结束（仍在跑或仍在队列中）时返回 true：定时触发跳过本次，立即执行报错。 */
  isBusy?: (task: ScheduledTask) => boolean | Promise<boolean>;
  now?: () => number;
}

export const SCHEDULED_TASK_BUSY_MESSAGE = '上一次执行尚未结束，请稍后再试';
export const SCHEDULED_TASK_ONCE_MISSED_MESSAGE = '服务停机错过执行时间，任务已停用';
export const SCHEDULED_TASK_INTERRUPTED_MESSAGE = '服务重启，上次执行已中断';
/** 一次性任务到点时上一次执行仍未结束：保持启用，按该间隔重试直到能执行。 */
export const ONCE_BUSY_RETRY_MS = 10_000;

/** Bound catch-up by wall time, even after a long outage. Never drain a backlog. */
function latestMissed(task: ScheduledTask, cutoff: number): number | undefined {
  if (!task.catchUp || task.nextRunAt === null || task.nextRunAt > cutoff ||
      task.lastStatus === 'queued' || task.lastError === SCHEDULED_TASK_INTERRUPTED_MESSAGE) return;
  const since = cutoff - 86_400_000;
  let at = task.nextRunAt;
  if (!task.once) {
    if (task.scheduleKind === 'interval') {
      at = advanceSchedule(task, at, cutoff) - intervalToMs(task.intervalValue, task.intervalUnit);
    } else {
      at = nextClockRunAt(task, Math.max(since, at) - 1);
      if (at <= cutoff) {
        const following = nextClockRunAt(task, at);
        if (following <= cutoff) at = following;
      }
    }
  }
  return at >= since && at <= cutoff && at > (task.lastRunAt ?? -1) ? at : undefined;
}

export class ScheduledTaskScheduler {
  private readonly store: ScheduledTaskSchedulerOptions['store'];
  private readonly execute: ScheduledTaskSchedulerOptions['execute'];
  private readonly isBusy: NonNullable<ScheduledTaskSchedulerOptions['isBusy']>;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** 每次 start / stop 递增；异步工作捕获自己的 generation，过期后不得再产生副作用。 */
  private generation = 0;
  private retryDelayMs = RETRY_BASE_MS;
  /** 保留启动时刻，扫描失败重试时仍按同一停机窗口处理。 */
  private catchUpBefore: number | null = null;
  private tail: Promise<void> = Promise.resolve();
  /** 正在投递中的任务 id：立即执行与定时唤醒不串行，投递完成前外部 isBusy 还看不到队列项。 */
  private readonly delivering = new Set<string>();
  private readonly manualClaims = new Set<string>();

  constructor(options: ScheduledTaskSchedulerOptions) {
    this.store = options.store;
    this.execute = options.execute;
    this.isBusy = options.isBusy ?? (() => false);
    this.now = options.now ?? (() => Date.now());
  }

  async start(): Promise<void> {
    const gen = ++this.generation;
    this.running = true;
    this.retryDelayMs = RETRY_BASE_MS;
    await this.exclusive(async () => {
      if (!this.isCurrent(gen)) return;
      try {
        const now = this.now();
        this.catchUpBefore = now;
        const tasks = await this.store.list();
        for (const row of tasks) {
          if (!this.isCurrent(gen)) return;
          const task = await this.markInterruptedIfStale(row);
          if (!task.enabled || task.nextRunAt === null || task.nextRunAt > now || !this.isCurrent(gen)) continue;
          await this.handleDowntime(task, now, now, gen);
        }
        await this.armNearest(gen);
        if (this.isCurrent(gen)) this.catchUpBefore = null;
      } catch (err) {
        this.handleScanFailure(gen, err);
      }
    });
  }

  stop(): void {
    this.generation++;
    this.running = false;
    this.clearTimer();
  }

  async reschedule(): Promise<void> {
    const gen = this.generation;
    await this.exclusive(async () => {
      try {
        await this.armNearest(gen);
      } catch (err) {
        this.handleScanFailure(gen, err);
      }
    });
  }

  async runNow(id: string): Promise<void> {
    if (this.manualClaims.has(id) || this.delivering.has(id)) throw new Error(SCHEDULED_TASK_BUSY_MESSAGE);
    this.manualClaims.add(id);
    try {
      const task = await this.store.get(id);
      if (!task) throw new Error(`定时任务不存在: ${id}`);
      if (await this.isBusy(task) || this.delivering.has(id)) throw new Error(SCHEDULED_TASK_BUSY_MESSAGE);
      await this.trigger(task);
    } finally {
      this.manualClaims.delete(id);
    }
  }

  private async checkBusy(task: ScheduledTask): Promise<boolean> {
    if (task.lastStatus === 'queued' && Number.isSafeInteger(task.runOwnerPid) && task.runOwnerPid! > 0
        && !processExited(task.runOwnerPid!)) return true;
    return this.delivering.has(task.id) || this.manualClaims.has(task.id)
      || (await this.isBusy(task)) || this.manualClaims.has(task.id);
  }

  /** 串行化 start / wake / reschedule；前一步失败不阻断后一步。 */
  private exclusive<T>(op: () => Promise<T>): Promise<T> {
    const run = this.tail.then(op, op);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private advance(task: ScheduledTask, now: number): number {
    return advanceSchedule(task, task.nextRunAt!, now);
  }

  /** 到点后先落盘：重复任务推进到下一个未来时间，一次性任务停用。 */
  private async consumeDue(task: ScheduledTask, now: number, missed = false): Promise<boolean> {
    if (this.store.claimDue) return this.store.claimDue(task, task.once ? null : this.advance(task, now), missed);
    if (task.once) await this.store.update(task.id, { enabled: false });
    else await this.store.replaceNextRunAt(task.id, this.advance(task, now));
    return true;
  }

  /** 进程在执行中途退出时状态停在 queued，启动后改记为中断，否则卡片会一直显示执行中。 */
  private async markInterruptedIfStale(task: ScheduledTask): Promise<ScheduledTask> {
    if (task.lastStatus !== 'queued' || (await this.checkBusy(task))) return task;
    return await this.store.updateRunState(task.id, {
      lastStatus: 'error',
      lastError: SCHEDULED_TASK_INTERRUPTED_MESSAGE,
    }, task);
  }

  private async handleDowntime(task: ScheduledTask, now: number, cutoff: number, gen: number) {
    const at = latestMissed(task, cutoff);
    if (at != null && this.store.claimDue && !(await this.checkBusy(task))) {
      if (!this.isCurrent(gen)) return;
      const next = task.once ? null : this.advance(task, now);
      if (!await this.store.claimDue(task, next, false, {startedAt:now, catchUpAt:at})) return;
      await this.deliverClaimed(task, gen);
      return;
    }
    if (this.isCurrent(gen) && await this.consumeDue(task, now, true)
        && task.lastStatus !== 'queued' && task.lastError !== SCHEDULED_TASK_INTERRUPTED_MESSAGE) {
      await this.markMissedIfOnce(task);
    }
  }

  private async deliverClaimed(task: ScheduledTask, gen: number) {
    if (!this.isCurrent(gen)) {
      await this.store.updateRunState(task.id, {lastStatus:'error', lastError:SCHEDULED_TASK_INTERRUPTED_MESSAGE});
      return;
    }
    try { await this.trigger(task, true); }
    catch (err) { console.error('[scheduled-tasks] 任务投递失败', task.id, err); }
  }

  private async markMissedIfOnce(task: ScheduledTask): Promise<void> {
    if (!task.once) return;
    await this.store.updateRunState(task.id, {
      lastStatus: 'error',
      lastError: SCHEDULED_TASK_ONCE_MISSED_MESSAGE,
    });
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private isCurrent(gen: number): boolean {
    return this.running && this.generation === gen;
  }

  private async wake(gen: number): Promise<void> {
    if (!this.isCurrent(gen)) return;
    try {
      const now = this.now();
      const tasks = await this.store.list();
      if (!this.isCurrent(gen)) return;
      const due = tasks.filter(
        (task) => task.enabled && task.nextRunAt !== null && task.nextRunAt <= now,
      );
      // 重试启动扫描时遵循同一条补跑策略。
      const skipBefore = this.catchUpBefore;
      // 先逐个持久化下次时间；失败的任务保持到点状态，留给重试，已持久化的照常触发。
      const persisted: ScheduledTask[] = [];
      let failure: unknown;
      let failed = false;
      for (const row of due) {
        if (!this.isCurrent(gen)) return;
        try {
          const task = await this.markInterruptedIfStale(row);
          if (!task.enabled || task.nextRunAt == null || task.nextRunAt > now || !this.isCurrent(gen)) continue;
          if (skipBefore !== null && task.nextRunAt <= skipBefore) {
            await this.handleDowntime(task, now, skipBefore, gen);
            continue;
          }
          const busy = await this.checkBusy(task);
          if (task.once && busy) {
            if (this.store.claimDue) {
              if (!await this.store.claimDue(task, now + ONCE_BUSY_RETRY_MS)) continue;
            } else await this.store.replaceNextRunAt(task.id, now + ONCE_BUSY_RETRY_MS);
            console.log(`[scheduled-tasks] 「${task.name}」上一次执行尚未结束，${ONCE_BUSY_RETRY_MS / 1000} 秒后重试`);
            continue;
          }
          if (!this.isCurrent(gen)) return;
          if (!busy && this.store.claimDue) {
            if (await this.store.claimDue(task, task.once ? null : this.advance(task, now), false, { startedAt: now })) {
              await this.deliverClaimed(task, gen);
            }
          } else if (await this.consumeDue(task, now) && !busy) persisted.push(task);
        } catch (err) {
          if (!failed) failure = err;
          failed = true;
        }
      }
      if (!this.isCurrent(gen)) return;
      // 一次性任务已在上面确认空闲，不再走「忙碌即跳过」，否则停用后这一次就丢了。
      await Promise.allSettled(persisted.map((task) => (task.once ? this.trigger(task) : this.triggerUnlessBusy(task))));
      // 有持久化失败时不扫描：到点任务会让 delay 变成 0，改走退避重试。
      if (failed) throw failure;
      await this.armNearest(gen);
      if (!this.isCurrent(gen)) return;
      this.catchUpBefore = null;
      this.retryDelayMs = RETRY_BASE_MS;
    } catch (err) {
      this.handleScanFailure(gen, err);
    }
  }

  /** start / reschedule / wake 的 Store 异常统一走这里：记录错误，当前代仍有效则退避重试。 */
  private handleScanFailure(gen: number, err: unknown): void {
    if (!this.isCurrent(gen)) return;
    console.error('[scheduled-tasks] 调度器扫描失败，将退避重试:', err);
    this.scheduleRetry(gen);
  }

  private scheduleRetry(gen: number): void {
    if (!this.isCurrent(gen)) return;
    this.clearTimer();
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(delay * 2, RETRY_MAX_MS);
    this.setWakeTimer(gen, delay);
  }

  private setWakeTimer(gen: number, delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.exclusive(() => this.wake(gen)).catch((err) => {
        console.error('[scheduled-tasks] 调度器唤醒失败:', err);
      });
    }, delay);
    this.timer.unref?.();
  }

  private async armNearest(gen: number): Promise<void> {
    if (!this.isCurrent(gen)) return;
    const tasks = await this.store.list();
    // stop() / 新一代 start() 可能发生在 list 期间；过期的一代不得碰计时器。
    if (!this.isCurrent(gen)) return;
    this.clearTimer();
    const now = this.now();
    let nearest: number | null = null;
    for (const task of tasks) {
      if (!task.enabled || task.nextRunAt === null) continue;
      if (nearest === null || task.nextRunAt < nearest) nearest = task.nextRunAt;
    }
    if (nearest === null) return;
    this.setWakeTimer(gen, Math.min(Math.max(0, nearest - now), MAX_TIMEOUT_MS));
  }

  private async triggerUnlessBusy(task: ScheduledTask): Promise<void> {
    if (await this.checkBusy(task)) {
      console.log(`[scheduled-tasks] 「${task.name}」上一次执行尚未结束，跳过本次触发`);
      return;
    }
    await this.trigger(task);
  }

  private async trigger(task: ScheduledTask, reserved = false): Promise<void> {
    if (this.delivering.has(task.id)) throw new Error(SCHEDULED_TASK_BUSY_MESSAGE);
    this.delivering.add(task.id);
    try {
      if (!reserved) await this.store.updateRunState(task.id, {
        lastRunAt: this.now(),
        lastStatus: 'queued',
        lastError: null,
      });
      try {
        await this.execute(task);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          await this.store.updateRunState(task.id, { lastStatus: 'error', lastError: message });
        } catch {
          // 保留原始投递错误，状态写入失败不覆盖它。
        }
        throw error;
      }
    } finally {
      this.delivering.delete(task.id);
    }
  }
}
