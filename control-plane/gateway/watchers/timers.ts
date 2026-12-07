import { exitDirectGatewayContext, exitToolStageContext } from "../../brain/managed-runtime.ts";

type WatcherTimerTable<T extends { key: string }> = {
  timers: Map<string, ReturnType<typeof setTimeout>>;
  has(key: string): boolean;
  clear(key: string): void;
  clearAll(): void;
  schedule(item: T, delayMs: number, epoch: number): void;
};

// Scheduling/clearing/fire skeleton for background watcher timers. A per-key
// epoch map is validated inside the timer callback so a stale fire silently
// returns before deleting.
export function createWatcherTimerTable<T extends { key: string }>(options: {
  timers: Map<string, ReturnType<typeof setTimeout>>;
  fireEpochs: Map<string, number>;
  currentEpoch: () => number;
  reject: (item: T) => boolean;
  clampDelay: (item: T, delayMs: number) => number;
  fire: (item: T, epoch: number) => void;
}): WatcherTimerTable<T> {
  const { timers, fireEpochs } = options;
  return {
    timers,
    has: (key) => timers.has(key),
    clear(key): void {
      const timer = timers.get(key);
      if (timer !== undefined) clearTimeout(timer);
      timers.delete(key);
      fireEpochs.delete(key);
    },
    clearAll(): void {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      fireEpochs.clear();
    },
    schedule(item, delayMs, epoch): void {
      const key = item.key;
      if (epoch !== options.currentEpoch() || options.reject(item) || timers.has(key)) return;
      const delay = options.clampDelay(item, delayMs);
      const timer = exitDirectGatewayContext(() =>
        exitToolStageContext(() =>
          setTimeout(() => {
            if (fireEpochs.get(key) !== epoch) return;
            timers.delete(key);
            fireEpochs.delete(key);
            options.fire(item, epoch);
          }, delay),
        ),
      );
      timer.unref?.();
      timers.set(key, timer);
      fireEpochs.set(key, epoch);
    },
  };
}
