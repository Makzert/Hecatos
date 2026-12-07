import type { callNode, NodeConfig } from "../node-client.ts";

export interface WatcherEventSink {
  postEvent?(message: {
    customType: string;
    content: any;
    display?: boolean;
    details?: Record<string, unknown>;
  }): Promise<{ sessionId: string; deliveryId: string; accepted: boolean }>;
}

export type { NodeCommandMeta } from "../command-types.ts";

export type BgWatcherState = "watching" | "unknown" | "done" | "canceled" | "timed_out" | "killed" | "lost" | "watcher_timeout";

export type BgWatcherResult = {
  resultRef?: { node?: string; id: string };
  resultMode?: string;
  resultBytes?: number;
  resultState?: string;
  captureComplete?: boolean;
  status: string;
  exitCode?: number | null;
  runningMs?: number;
  stdout?: string;
  stderr?: string;
  stdoutHead?: string;
  stderrHead?: string;
  stdoutBytes?: number;
  stderrBytes?: number;
  stdoutTextBytes?: number;
  stderrTextBytes?: number;
  outputTruncated?: boolean;
  tailTruncated?: boolean;
  error?: string;
  stopReason?: string;
};

export type BgWatcherRecord = import("./progress.ts").TrackedWatcher & {
  journalEpoch?: string;
  key: string;
  node: string;
  bgId: string;
  retention?: "auto" | "manual";
  ownerId?: string;
  commandId: string;
  commandSessionId: string;
  executionStreamId: string;
  commandSeq: number;
  command: string;
  cwd?: string;
  osPid?: number;
  startedAt: number;
  deadlineAt: number;
  state: BgWatcherState;
  notified: boolean;
  deliveryId?: string;
  deliverySuppressed?: boolean;
  retentionHoldReleased?: boolean;
  cancelRequestedAt?: number;
  finishedAt?: number;
  lastStatus?: string;
  lastStdoutBytes?: number;
  lastStderrBytes?: number;
  unchangedPolls: number;
  failureCount: number;
  uncertainRetries?: number;
  nextDelayMs: number;
  lastError?: string;
  result?: BgWatcherResult;
  launchSignature?: string;
};

export type PendingBgStart = {
  key: string;
  node: string;
  commandId: string;
  commandSessionId: string;
  executionStreamId: string;
  commandSeq: number;
  command: string;
  cwd?: string;
  createdAt: number;
};

export type ActiveBgSession = { sessionId: string; pi: WatcherEventSink };

export interface WatcherDependencies {
  getNode(name: string): NodeConfig | undefined;
  callNode: typeof callNode;
}
