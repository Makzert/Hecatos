import { once } from "node:events";
import { createServer } from "node:net";

export interface WaitOptions {
  description?: string;
  timeoutMs?: number;
  intervalMs?: number;
}

export async function freePort(): Promise<number> {
  const socket = createServer();
  try {
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const addr = socket.address();
    if (!addr || typeof addr === "string") {
      throw new Error("failed to allocate ephemeral TCP port");
    }
    return addr.port;
  } finally {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
}

/**
 * Poll a boolean predicate until it returns true.
 * Propagates exceptions thrown by `predicate` immediately without swallowing.
 */
export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  options: WaitOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 8_000;
  const intervalMs = options.intervalMs ?? 10;
  const description = options.description ?? "condition";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${description}`);
}

/**
 * Poll an async probe until it returns a defined value.
 * Swallows transient errors while retrying and reports the last error on timeout.
 */
export async function waitForValue<T>(
  fn: () => Promise<T | undefined>,
  options: WaitOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 30;
  const description = options.description ?? "value";
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const detail =
    lastError instanceof Error
      ? ` (last error: ${lastError.message})`
      : lastError !== undefined
        ? ` (last error: ${String(lastError)})`
        : "";
  throw new Error(`timed out waiting for ${description}${detail}`);
}
