import { watcherDeliveryId, type Delivery, type WatcherDeliveryChannel } from "./delivery.ts";

export interface WatcherProgress {
  deliveryId: string;
  deliveryTimestamp: number;
  state: "watcher_timeout" | "unknown" | "lost";
  result: unknown;
  notified: boolean;
}
export interface TrackedWatcher {
  key: string;
  commandSessionId: string;
  trackingStopped?: boolean;
  notified?: boolean;
  legacyProgressTerminalId?: boolean;
  progress?: WatcherProgress;
}

/** Progress is an immutable event; it never consumes the operation's terminal ID. */
export function createProgressDelivery<T extends TrackedWatcher>(delivery: Delivery, options: {
  kind: "bg";
  live(row: T): boolean;
  details(row: T): Record<string, unknown>;
}) {
  const queued = new Set<string>();
  const channel: WatcherDeliveryChannel<T> = {
    queued,
    shouldQueue: (row) => options.live(row) && !row.notified && !row.trackingStopped && !!row.progress && !row.progress.notified,
    shouldSend: (row) => options.live(row) && !row.notified && !row.trackingStopped && !!row.progress && !row.progress.notified,
    customType: "node-watcher-progress",
    display: true,
    buildMessage: (row) => `原 ${options.kind} 操作的结果仍待核实（${row.progress!.state}）。将继续低频观察原操作；不要因此重复启动业务。\n${JSON.stringify(options.details(row))}`,
    buildDetails: (row) => ({ ...options.details(row), ...row.progress, notified: undefined, tracking: true }),
    claimIds() {},
    markSent: (row) => { row.progress!.notified = true; },
    onSendError() {},
    wrapChain: (promise, key) => promise.finally(() => queued.delete(key)),
  };
  return {
    notify(row: T, state: WatcherProgress["state"], result: unknown) {
      row.progress ??= { state, result: structuredClone(result), notified: false,
        deliveryId: watcherDeliveryId(`node-${options.kind}-progress`, row.commandSessionId, row.key), deliveryTimestamp: Date.now() };
      delivery.queue(channel, row);
    },
    queue(row: T) { if (row.progress) delivery.queue(channel, row); },
  };
}
