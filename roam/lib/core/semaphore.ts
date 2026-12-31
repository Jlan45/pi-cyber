// AUTO-SYNCED from src/shared by scripts/sync-roam-core.mjs — edit the canonical source and re-run `npm run sync:roam-core`.

/**
 * Bounded async concurrency semaphore with AbortSignal-aware wait cancellation.
 */
export class AsyncSemaphore {
  private readonly maxPermits: number;
  private activeCount = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    cleanup?: () => void;
  }> = [];

  constructor(maxPermits: number) {
    if (!Number.isFinite(maxPermits) || maxPermits < 1) {
      throw new Error(`AsyncSemaphore maxPermits must be >= 1, got ${maxPermits}`);
    }
    this.maxPermits = Math.floor(maxPermits);
  }

  get available(): number {
    return Math.max(0, this.maxPermits - this.activeCount);
  }

  get inFlight(): number {
    return this.activeCount;
  }

  get pending(): number {
    return this.waiters.length;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("Semaphore wait aborted");
    }
    if (this.activeCount < this.maxPermits) {
      this.activeCount += 1;
      return;
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (err: Error) => void;
        cleanup?: () => void;
      } = {
        resolve: () => {
          waiter.cleanup?.();
          this.activeCount += 1;
          resolve();
        },
        reject: (err: Error) => {
          waiter.cleanup?.();
          reject(err);
        },
      };

      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
          }
          waiter.reject(new Error("Semaphore wait aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }

      this.waiters.push(waiter);
    });
  }

  release(): void {
    if (this.activeCount > 0) {
      this.activeCount -= 1;
    }
    while (this.waiters.length > 0 && this.activeCount < this.maxPermits) {
      const next = this.waiters.shift();
      if (next) {
        next.resolve();
        return;
      }
    }
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}
