import { resultMetadata } from "../result-envelope.ts";
import type { BgWatcherRecord } from "./types.ts";
import type { TrackedWatcher } from "./progress.ts";

function acknowledged(row: TrackedWatcher): boolean {
  return row.notified === true && !row.trackingStopped && (!row.progress || row.progress.notified);
}
function progressReceipt(row: TrackedWatcher) {
  return row.progress ? { ...row.progress, result: undefined } : undefined;
}
function resultReceipt(value: any) {
  return { ...resultMetadata(value),
    ...(typeof value.error === "string" ? { error: value.error.slice(0, 256) } : {}) };
}

/** Keep identity evidence after delivery, rather than retaining a second body. */
export function bgReceipt(row: BgWatcherRecord): BgWatcherRecord {
  if (!acknowledged(row) || !["done", "canceled", "timed_out", "killed"].includes(row.state)) return row;
  return { ...row, command: "", lastError: undefined, progress: progressReceipt(row),
    result: row.result ? resultReceipt(row.result) as BgWatcherRecord["result"] : undefined };
}
