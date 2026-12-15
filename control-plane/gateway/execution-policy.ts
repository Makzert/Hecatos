// Shared synchronous wait budgets for command tools.

export const NODE_EXEC_WAIT_DEFAULT_MS = 30_000;

export const NODE_EXEC_WAIT_MAX_MS = 120_000;

export const MCP_EXEC_WAIT_DEFAULT_MS = 25_000;

export const MCP_EXEC_WAIT_MAX_MS = 55_000;

export const NODE_EXEC_POLL_BASE_MS = 500;

export const NODE_EXEC_POLL_MAX_MS = 3_000;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function resolveWaitTimeoutMs(params: any, directGateway = false): number {
  const defaultMs = params?.detached === true
    ? 0
    : (directGateway ? MCP_EXEC_WAIT_DEFAULT_MS : NODE_EXEC_WAIT_DEFAULT_MS);
  const maxMs = directGateway ? MCP_EXEC_WAIT_MAX_MS : NODE_EXEC_WAIT_MAX_MS;
  const raw = params.waitTimeout ?? params.waitTimeoutMs;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return defaultMs;
  return Math.min(Math.floor(n), maxMs);
}

export function resolveExecTimeoutMs(params: any): number | undefined {
  if (params?.detached === true || params?.timeout === 0) return undefined;
  const n = Number(params.timeout);
  if (!Number.isFinite(n) || n <= 0) return 120_000;
  return Math.min(Math.max(Math.floor(n), 120_000), 600_000);
}

export function normalizeQueueWaitMs(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new Error("queueWaitMs must be a finite number >= 0");
  }
  return Math.min(25_000, Math.floor(raw));
}
