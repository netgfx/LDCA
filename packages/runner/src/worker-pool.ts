/** Simple FIFO async semaphore (used to limit concurrent headless Chromium checks). */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}

/**
 * Circuit breaker for container runtime (Podman/Docker) outages.
 * Prevents a stopped engine from consuming task retry attempts across queues.
 */
export class RuntimeCircuitBreaker {
  private consecutiveFailures = 0;
  private openUntilMs = 0;

  constructor(
    private readonly failureThreshold = 2,
    private readonly cooldownMs = 30_000
  ) {}

  isOpen(nowMs = Date.now()): boolean {
    return nowMs < this.openUntilMs;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openUntilMs = 0;
  }

  recordRuntimeFailure(nowMs = Date.now()): boolean {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openUntilMs = nowMs + this.cooldownMs;
      return true;
    }
    return false;
  }

  get state(): "closed" | "open" {
    return this.isOpen() ? "open" : "closed";
  }
}

export interface ActiveRunHandle {
  taskId: string;
  workspaceId: string;
  containerName: string;
  leaseEpoch: number;
  memoryMb: number;
  abort: AbortController;
}

export class ActiveRunRegistry {
  private readonly runs = new Map<string, ActiveRunHandle>();

  register(handle: ActiveRunHandle): void {
    this.runs.set(handle.taskId, handle);
  }

  unregister(taskId: string): void {
    this.runs.delete(taskId);
  }

  get(taskId: string): ActiveRunHandle | undefined {
    return this.runs.get(taskId);
  }

  list(): ActiveRunHandle[] {
    return [...this.runs.values()];
  }

  get size(): number {
    return this.runs.size;
  }

  get usedMemoryMb(): number {
    let total = 0;
    for (const run of this.runs.values()) {
      total += run.memoryMb;
    }
    return total;
  }

  ownedTaskIds(): Set<string> {
    return new Set(this.runs.keys());
  }
}

export function isRuntimeOutageError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /neither podman nor docker|cannot connect to podman|failed to connect|enoent|econnrefused|podman machine/i.test(
    msg
  );
}
