import { MAX_ACTIVE_SUBAGENTS } from "./types.ts";

export class SubagentAcquireError extends Error {
  constructor(
    readonly reason: "timed_out" | "canceled",
    message: string,
  ) {
    super(message);
    this.name = "SubagentAcquireError";
  }
}

interface Waiter {
  grant: () => void;
  cleanup: () => void;
}

/**
 * FIFO concurrency semaphore for active subagents.
 * Strictly distinguishes parent cancellation ("canceled") from per-task deadline expiry ("timed_out").
 */
export class SubagentSemaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(readonly capacity = MAX_ACTIVE_SUBAGENTS) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error("SubagentSemaphore capacity must be a positive integer");
    }
  }

  get activeCount(): number {
    return this.active;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }

  acquire(options: { deadlineAt?: number; parentSignal?: AbortSignal } = {}): Promise<() => void> {
    const { deadlineAt, parentSignal } = options;
    if (parentSignal?.aborted) {
      return Promise.reject(new SubagentAcquireError("canceled", "Subagent canceled before acquiring concurrency slot"));
    }
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      return Promise.reject(new SubagentAcquireError("timed_out", "Subagent timed out while waiting for concurrency slot"));
    }

    if (this.active < this.capacity && this.waiters.length === 0) {
      this.active++;
      return Promise.resolve(this.createRelease());
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (parentSignal) {
          parentSignal.removeEventListener("abort", onParentAbort);
        }
      };

      const removeFromQueue = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
      };

      const onParentAbort = () => {
        if (settled) return;
        settled = true;
        removeFromQueue();
        cleanup();
        reject(new SubagentAcquireError("canceled", "Subagent canceled while waiting for concurrency slot"));
      };

      if (parentSignal) {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }

      if (deadlineAt !== undefined) {
        const delay = Math.max(0, deadlineAt - Date.now());
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          removeFromQueue();
          cleanup();
          reject(new SubagentAcquireError("timed_out", "Subagent timed out while waiting for concurrency slot"));
        }, delay);
      }

      const waiter: Waiter = {
        cleanup,
        grant: () => {
          if (settled) return;
          settled = true;
          cleanup();
          this.active++;
          resolve(this.createRelease());
        },
      };

      this.waiters.push(waiter);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      while (this.active < this.capacity && this.waiters.length > 0) {
        const next = this.waiters.shift()!;
        next.grant();
      }
    };
  }
}

export const globalSubagentSemaphore = new SubagentSemaphore(MAX_ACTIVE_SUBAGENTS);
