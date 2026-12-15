import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";
import { acquireOsLock } from "../../gateway/os-lock.ts";

const AUTH_CREDENTIALS_LOCK_SCOPE = "hecatos.auth-credentials-lock.v1";

async function canonicalAuthPath(filePath: string): Promise<string> {
  const abs = resolve(filePath);
  await mkdir(dirname(abs), { recursive: true });
  try {
    return await realpath(abs);
  } catch {
    try {
      return join(await realpath(dirname(abs)), abs.split(/[\\/]/).at(-1)!);
    } catch {
      return abs;
    }
  }
}

/**
 * Atomic file-backed CredentialStore compatible with ~/.pi/agent/auth.json
 * (api_key and oauth credentials, using OS-native cross-process locking via os-lock.ts).
 */
export class FileCredentialStore implements CredentialStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(readonly filePath: string) {}

  private enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const runTask = async (): Promise<T> => {
      signal?.throwIfAborted();
      const canonical = await canonicalAuthPath(this.filePath);
      const handle = await acquireOsLock({
        scope: AUTH_CREDENTIALS_LOCK_SCOPE,
        canonicalTarget: canonical,
        lockBase: canonical,
        timeoutMs: 10_000,
        busyMessage: `timed out waiting for auth credential lock on ${this.filePath}`,
        signal,
      });
      try {
        signal?.throwIfAborted();
        return await fn();
      } finally {
        await handle.release();
      }
    };
    const run = this.writeChain.then(runTask, runTask);
    this.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async readAll(): Promise<Record<string, Credential>> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return parsed as Record<string, Credential>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
      throw error;
    }
  }

  private async writeAll(data: Record<string, Credential>): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${randomUUID()}`;
    try {
      await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.filePath);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const all = await this.readAll();
    return all[providerId];
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const all = await this.readAll();
    return Object.entries(all)
      .filter(([, cred]) => cred && (cred.type === "api_key" || cred.type === "oauth"))
      .map(([providerId, cred]) => ({ providerId, type: cred.type }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(async () => {
      const all = await this.readAll();
      const current = all[providerId];
      const next = await fn(current);
      if (next === undefined) return current;
      options?.signal?.throwIfAborted();
      all[providerId] = next;
      await this.writeAll(all);
      return next;
    }, options?.signal);
  }

  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.enqueue(async () => {
      const all = await this.readAll();
      if (!(providerId in all)) return;
      options?.signal?.throwIfAborted();
      delete all[providerId];
      await this.writeAll(all);
    }, options?.signal);
  }

  async deleteApiKey(providerId: string, options?: AuthOperationOptions): Promise<"deleted" | "missing" | "wrong_type"> {
    return this.enqueue(async () => {
      const all = await this.readAll();
      const current = all[providerId];
      if (!current) return "missing";
      if (current.type !== "api_key") return "wrong_type";
      options?.signal?.throwIfAborted();
      delete all[providerId];
      await this.writeAll(all);
      return "deleted";
    }, options?.signal);
  }
}

/**
 * Multi-node fail-closed fallback when HECATOS_CREDENTIALS_KEY / HECATOS_CREDENTIALS_KEY_FILE is unset:
 * permits local static API-key reads with a one-time warning, but rejects OAuth refresh / writes.
 */
export class ReadOnlyClusterFallbackCredentialStore implements CredentialStore {
  private warned = false;

  constructor(private readonly fallback: FileCredentialStore) {}

  private warnOnce(): void {
    if (this.warned) return;
    this.warned = true;
    console.warn(
      "[hecatos-brain] Multi-node cluster detected without HECATOS_CREDENTIALS_KEY / HECATOS_CREDENTIALS_KEY_FILE; credentials are read-only from local auth.json and OAuth refresh/writes are disabled.",
    );
  }

  read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    this.warnOnce();
    return this.fallback.read(providerId, options);
  }

  list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    this.warnOnce();
    return this.fallback.list(options);
  }

  async modify(
    _providerId: string,
    _fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    this.warnOnce();
    throw new Error(
      "Multi-node cluster credential writes and OAuth refresh require HECATOS_CREDENTIALS_KEY or HECATOS_CREDENTIALS_KEY_FILE to be configured on all Brain nodes",
    );
  }

  async delete(_providerId: string, _options?: AuthOperationOptions): Promise<void> {
    this.warnOnce();
    throw new Error(
      "Multi-node cluster credential writes and deletes require HECATOS_CREDENTIALS_KEY or HECATOS_CREDENTIALS_KEY_FILE to be configured on all Brain nodes",
    );
  }
}
