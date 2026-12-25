export class AgentScheduler {
  private readonly agentTerminalWaiters = new Map<string, Set<() => void>>();
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number, private readonly isRunning: (id: string) => boolean) {}

  acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(true);
    }
    return new Promise(resolve => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(grant);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve(false);
      };
      const grant = () => {
        signal.removeEventListener('abort', onAbort);
        this.active++;
        resolve(true);
      };
      this.waiters.push(grant);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    next?.();
  }
  waitForTerminal(agentId: string, waitMs: number, signal?: AbortSignal): Promise<void> {
    if (!this.isRunning(agentId)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        const current = this.agentTerminalWaiters.get(agentId);
        if (current) {
          current.delete(finish);
          if (current.size === 0) this.agentTerminalWaiters.delete(agentId);
        }
        resolve();
      };
      const waiters = this.agentTerminalWaiters.get(agentId) ?? new Set<() => void>();
      waiters.add(finish);
      this.agentTerminalWaiters.set(agentId, waiters);
      const timer = setTimeout(finish, waitMs);
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted || !this.isRunning(agentId)) finish();
    });
  }

  notifyTerminal(agentId: string): void {
    const waiters = this.agentTerminalWaiters.get(agentId);
    if (!waiters?.size) return;
    this.agentTerminalWaiters.delete(agentId);
    for (const wake of [...waiters]) wake();
  }

}
