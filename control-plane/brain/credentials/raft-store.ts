import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, open, readFile, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";
import { acquireOsLock } from "../../gateway/os-lock.ts";
import type { BrainStageStore, EncryptedCredentialRecord, ReplicatedCredentialsRegistry } from "../http-stage-store.ts";
import { StageCommitUnavailableError, StageConflictError } from "../stage-store.ts";
import { decryptCredentialRecord, encryptCredentialRecord, type CredentialsMasterKey } from "./crypto.ts";

export interface RaftCredentialStoreDeps {
  store: BrainStageStore;
  masterKey: CredentialsMasterKey;
  getClusterId: () => string | undefined;
  getOwnerToken: () => string | undefined;
  isExecutable: () => boolean;
  assertDispatchReady: () => Promise<void>;
  localFallbackPath?: string;
  recoveryJournalPath?: string;
  maxCommitAttempts?: number;
  commitRetryBaseMs?: number;
  commitRetryMaxMs?: number;
  pendingFlushDelayMs?: number;
  maxPendingFlushAttempts?: number;
}

const CREDENTIALS_RECOVERY_JOURNAL_LOCK_SCOPE = "hecatos.credentials-recovery-journal.v1";
const MAX_RECOVERY_JOURNAL_ENTRIES = 256;
const DEFAULT_MAX_COMMIT_ATTEMPTS = 4;
const DEFAULT_COMMIT_RETRY_BASE_MS = 100;
const DEFAULT_COMMIT_RETRY_MAX_MS = 1_000;
const DEFAULT_PENDING_FLUSH_DELAY_MS = 250;
const DEFAULT_PENDING_FLUSH_MAX_MS = 5_000;
const DEFAULT_MAX_PENDING_FLUSH_ATTEMPTS = 20;

interface DiskRecoveryJournalEntry {
  clusterId: string;
  providerId: string;
  baseRecordVersion: number;
  baseNonceB64?: string;
  record: EncryptedCredentialRecord;
}

interface DiskRecoveryJournal {
  version: 1;
  entries: DiskRecoveryJournalEntry[];
}

interface PendingJournalEntry extends DiskRecoveryJournalEntry {
  credential: Credential;
}

type FlushPendingResult =
  | { status: "committed"; credential: Credential; record?: EncryptedCredentialRecord }
  | { status: "deleted" }
  | { status: "aborted" };

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

function isValidDiskJournalEntry(raw: unknown): raw is DiskRecoveryJournalEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.clusterId !== "string" || !entry.clusterId.trim()) return false;
  if (typeof entry.providerId !== "string" || !entry.providerId.trim()) return false;
  if (typeof entry.baseRecordVersion !== "number" || !Number.isSafeInteger(entry.baseRecordVersion) || entry.baseRecordVersion < 0) {
    return false;
  }
  if (entry.baseNonceB64 !== undefined && (typeof entry.baseNonceB64 !== "string" || !entry.baseNonceB64)) {
    return false;
  }
  const rec = entry.record as Record<string, unknown> | undefined;
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
  if (typeof rec.providerId !== "string" || rec.providerId !== entry.providerId) return false;
  if (typeof rec.nonceB64 !== "string" || !rec.nonceB64) return false;
  if (typeof rec.cipherB64 !== "string" || !rec.cipherB64) return false;
  return true;
}

function enforceJournalCap<T extends DiskRecoveryJournalEntry>(entries: Map<string, T>): void {
  if (entries.size <= MAX_RECOVERY_JOURNAL_ENTRIES) return;
  const sorted = [...entries.entries()].sort(
    ([, a], [, b]) => (b.record.updatedAt ?? 0) - (a.record.updatedAt ?? 0),
  );
  entries.clear();
  for (const [key, entry] of sorted.slice(0, MAX_RECOVERY_JOURNAL_ENTRIES)) {
    entries.set(key, entry);
  }
}

/**
 * Cluster-replicated encrypted CredentialStore backed by brain-service Raft (credentials-registry-v1).
 * - Red Line 1: Client-side AES-256-GCM encryption (AAD = clusterId\0providerId\0v1); Raft never sees plaintext.
 * - Red Line 2: Single-Leader OAuth refresh (majority barrier BEFORE fn(current)) + per-provider version CAS.
 * - #11 Durability: Encrypted write-ahead recovery journal + singleflight read/refresh + lost-ACK reconciliation.
 */
export class RaftCredentialStore implements CredentialStore {
  private readonly cache = new Map<string, EncryptedCredentialRecord>();
  private readonly providerChains = new Map<string, Promise<void>>();
  private readonly activeProviderContext = new AsyncLocalStorage<ReadonlySet<string>>();
  private readonly pendingByProvider = new Map<string, PendingJournalEntry>();
  private readonly recoveryJournalPath?: string;
  private readonly maxCommitAttempts: number;
  private readonly commitRetryBaseMs: number;
  private readonly commitRetryMaxMs: number;
  private readonly pendingFlushDelayMs: number;
  private readonly maxPendingFlushAttempts: number;
  private inFlightFetch?: Promise<ReplicatedCredentialsRegistry>;
  private journalDiskChain: Promise<void> = Promise.resolve();
  private journalLoaded = false;
  private journalLoadPromise?: Promise<void>;
  private pendingFlushTimer?: ReturnType<typeof setTimeout>;
  private pendingFlushAttempts = 0;
  private flushEpoch = 0;
  private lastIndex = 0;
  private hydrated = false;

  constructor(private readonly deps: RaftCredentialStoreDeps) {
    const rawJournal =
      deps.recoveryJournalPath !== undefined
        ? deps.recoveryJournalPath
        : deps.localFallbackPath
          ? `${deps.localFallbackPath}.refresh-journal.json`
          : undefined;
    this.recoveryJournalPath = rawJournal ? resolve(rawJournal) : undefined;
    this.maxCommitAttempts =
      typeof deps.maxCommitAttempts === "number" && Number.isFinite(deps.maxCommitAttempts)
        ? Math.max(1, Math.floor(deps.maxCommitAttempts))
        : DEFAULT_MAX_COMMIT_ATTEMPTS;
    this.commitRetryBaseMs =
      typeof deps.commitRetryBaseMs === "number" && Number.isFinite(deps.commitRetryBaseMs)
        ? Math.max(0, Math.floor(deps.commitRetryBaseMs))
        : DEFAULT_COMMIT_RETRY_BASE_MS;
    this.commitRetryMaxMs =
      typeof deps.commitRetryMaxMs === "number" && Number.isFinite(deps.commitRetryMaxMs)
        ? Math.max(0, Math.floor(deps.commitRetryMaxMs))
        : DEFAULT_COMMIT_RETRY_MAX_MS;
    this.pendingFlushDelayMs =
      typeof deps.pendingFlushDelayMs === "number" && Number.isFinite(deps.pendingFlushDelayMs)
        ? Math.max(1, Math.floor(deps.pendingFlushDelayMs))
        : DEFAULT_PENDING_FLUSH_DELAY_MS;
    this.maxPendingFlushAttempts =
      typeof deps.maxPendingFlushAttempts === "number" && Number.isFinite(deps.maxPendingFlushAttempts)
        ? Math.max(1, Math.floor(deps.maxPendingFlushAttempts))
        : DEFAULT_MAX_PENDING_FLUSH_ATTEMPTS;
  }

  /**
   * Reusable timer/epoch cleanup for shutdown and leader->follower->leader failover.
   * Deliberately omits any permanent stopped latch so re-promotion can schedule flushes again.
   */
  stop(): void {
    this.flushEpoch++;
    if (this.pendingFlushTimer) {
      clearTimeout(this.pendingFlushTimer);
      this.pendingFlushTimer = undefined;
    }
    this.pendingFlushAttempts = 0;
  }

  applyRegistry(reg: ReplicatedCredentialsRegistry, fallbackIndex = 0): void {
    const idx = typeof reg.index === "number" && Number.isSafeInteger(reg.index) ? reg.index : fallbackIndex;
    if (this.hydrated && idx > 0 && idx < this.lastIndex) return;
    this.cache.clear();
    for (const rec of reg.credentials ?? []) {
      this.cache.set(rec.providerId, structuredClone(rec));
    }
    if (idx > this.lastIndex) this.lastIndex = idx;
    this.hydrated = true;
  }

  private hasDivergedFromRaft(
    existingRec: EncryptedCredentialRecord | undefined,
    pending: DiskRecoveryJournalEntry,
  ): boolean {
    const raftVersion = existingRec?.recordVersion ?? 0;
    if (raftVersion !== pending.baseRecordVersion) return true;
    if (
      pending.baseRecordVersion > 0 &&
      pending.baseNonceB64 !== undefined &&
      existingRec?.nonceB64 !== pending.baseNonceB64
    ) {
      return true;
    }
    return false;
  }

  private pendingKey(clusterId: string, providerId: string): string {
    return `${clusterId}\0${providerId}`;
  }

  private isReentrantFor(providerId: string): boolean {
    return this.activeProviderContext.getStore()?.has(providerId) === true;
  }

  private commitBackoffMs(retryIndex: number): number {
    if (this.commitRetryBaseMs <= 0) return 0;
    const raw = this.commitRetryBaseMs * 2 ** Math.min(retryIndex, 10);
    return this.commitRetryMaxMs > 0 ? Math.min(this.commitRetryMaxMs, raw) : raw;
  }

  private enqueueProvider<T>(providerId: string, task: () => Promise<T>): Promise<T> {
    if (this.isReentrantFor(providerId)) {
      return task();
    }
    const runWithContext = () => {
      const nextSet = new Set(this.activeProviderContext.getStore());
      nextSet.add(providerId);
      return this.activeProviderContext.run(nextSet, task);
    };
    const prev = this.providerChains.get(providerId) ?? Promise.resolve();
    const run = prev.then(runWithContext, runWithContext);
    const tail = run.then(() => undefined, () => undefined);
    this.providerChains.set(providerId, tail);
    void tail.finally(() => {
      if (this.providerChains.get(providerId) === tail) {
        this.providerChains.delete(providerId);
      }
    });
    return run;
  }

  private async awaitChainWithAbort(chain: Promise<void>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!signal) {
      await chain;
      return;
    }
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolveWait, rejectWait) => {
        onAbort = () => {
          rejectWait(signal.reason ?? new Error("Aborted"));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        void chain.then(resolveWait, resolveWait);
      });
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
    signal.throwIfAborted();
  }

  private async withJournalLock<T>(fn: (absPath: string) => Promise<T>): Promise<T> {
    const absPath = this.recoveryJournalPath!;
    const run = this.journalDiskChain.then(async () => {
      await mkdir(dirname(absPath), { recursive: true, mode: 0o700 });
      const canonical = join(await realpath(dirname(absPath)), basename(absPath));
      const handle = await acquireOsLock({
        scope: CREDENTIALS_RECOVERY_JOURNAL_LOCK_SCOPE,
        canonicalTarget: canonical,
        lockBase: canonical,
        timeoutMs: 10_000,
        busyMessage: `timed out waiting for credentials recovery journal lock on ${absPath}`,
      });
      try {
        return await fn(absPath);
      } finally {
        await handle.release();
      }
    });
    this.journalDiskChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async readDiskJournalEntries(absPath: string): Promise<DiskRecoveryJournalEntry[]> {
    try {
      const raw = await readFile(absPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<DiskRecoveryJournal>;
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries)) {
        console.warn(`[hecatos-brain] ignoring malformed credentials recovery journal at "${absPath}"`);
        return [];
      }
      const valid: DiskRecoveryJournalEntry[] = [];
      for (const item of parsed.entries.slice(0, MAX_RECOVERY_JOURNAL_ENTRIES)) {
        if (!isValidDiskJournalEntry(item)) {
          console.warn(`[hecatos-brain] skipping malformed entry in credentials recovery journal "${absPath}"`);
          continue;
        }
        valid.push(structuredClone(item));
      }
      return valid;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      console.warn(
        `[hecatos-brain] ignoring unreadable credentials recovery journal "${absPath}": ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  private async mutateDiskJournal(
    mutator: (entries: Map<string, DiskRecoveryJournalEntry>) => boolean | void,
  ): Promise<void> {
    if (!this.recoveryJournalPath) return;
    await this.withJournalLock(async (absPath) => {
      const entries = new Map<string, DiskRecoveryJournalEntry>();
      if (existsSync(absPath)) {
        for (const item of await this.readDiskJournalEntries(absPath)) {
          entries.set(this.pendingKey(item.clusterId, item.providerId), item);
        }
      }
      if (mutator(entries) === false) {
        return;
      }
      enforceJournalCap(entries);
      if (entries.size === 0) {
        await unlink(absPath).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
        });
        return;
      }
      const payload: DiskRecoveryJournal = {
        version: 1,
        entries: [...entries.values()],
      };
      const tmp = `${absPath}.tmp-${randomUUID()}`;
      let fh: FileHandle | undefined;
      try {
        fh = await open(tmp, "wx", 0o600);
        await fh.writeFile(JSON.stringify(payload, null, 2) + "\n", "utf8");
        await fh.sync();
        await fh.close();
        fh = undefined;
        await chmod(tmp, 0o600);
        await rename(tmp, absPath);
      } catch (error) {
        if (fh) await fh.close().catch(() => {});
        await unlink(tmp).catch(() => {});
        throw error;
      }
    });
  }

  private async loadJournalOnce(force = false): Promise<void> {
    if (this.journalLoaded && !force) return;
    if (this.journalLoadPromise) {
      await this.journalLoadPromise;
      if (!force) return;
    }
    const run = (async () => {
      if (!this.recoveryJournalPath || !existsSync(this.recoveryJournalPath)) {
        this.journalLoaded = true;
        return;
      }
      const rawEntries = await this.withJournalLock(async (absPath) => {
        if (!existsSync(absPath)) return [];
        return this.readDiskJournalEntries(absPath);
      });
      for (const item of rawEntries) {
        try {
          const credential = decryptCredentialRecord(item.record, this.deps.masterKey, item.clusterId);
          const key = this.pendingKey(item.clusterId, item.providerId);
          const existing = this.pendingByProvider.get(key);
          if (
            !existing ||
            item.baseRecordVersion > existing.baseRecordVersion ||
            (item.record.updatedAt ?? 0) > (existing.record.updatedAt ?? 0)
          ) {
            this.pendingByProvider.set(key, {
              ...item,
              credential,
            });
          }
        } catch (error) {
          console.warn(
            `[hecatos-brain] skipping undecryptable credentials recovery journal entry for provider "${item.providerId}": ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      enforceJournalCap(this.pendingByProvider);
      this.journalLoaded = true;
    })().finally(() => {
      if (this.journalLoadPromise === run) {
        this.journalLoadPromise = undefined;
      }
    });
    this.journalLoadPromise = run;
    return run;
  }

  private async recordPendingEntry(
    clusterId: string,
    providerId: string,
    baseRecordVersion: number,
    baseNonceB64: string | undefined,
    credential: Credential,
  ): Promise<PendingJournalEntry> {
    const record = encryptCredentialRecord(providerId, credential, this.deps.masterKey, clusterId, Date.now());
    const normalizedBaseNonceB64 = baseRecordVersion > 0 && baseNonceB64 ? baseNonceB64 : undefined;
    const entry: PendingJournalEntry = {
      clusterId,
      providerId,
      baseRecordVersion,
      ...(normalizedBaseNonceB64 !== undefined ? { baseNonceB64: normalizedBaseNonceB64 } : {}),
      record,
      credential: structuredClone(credential),
    };
    const key = this.pendingKey(clusterId, providerId);
    this.pendingByProvider.set(key, entry);
    enforceJournalCap(this.pendingByProvider);
    await this.mutateDiskJournal((diskEntries) => {
      diskEntries.set(key, {
        clusterId: entry.clusterId,
        providerId: entry.providerId,
        baseRecordVersion: entry.baseRecordVersion,
        ...(entry.baseNonceB64 !== undefined ? { baseNonceB64: entry.baseNonceB64 } : {}),
        record: structuredClone(entry.record),
      });
    });
    return entry;
  }

  private async clearPendingEntry(
    clusterId: string,
    providerId: string,
    expectedNonceB64: string,
  ): Promise<void> {
    const key = this.pendingKey(clusterId, providerId);
    const currentInMemory = this.pendingByProvider.get(key);
    let existedMatchedInMemory = false;
    if (currentInMemory && currentInMemory.record.nonceB64 === expectedNonceB64) {
      existedMatchedInMemory = this.pendingByProvider.delete(key);
    }
    if (this.pendingByProvider.size === 0 && this.pendingFlushTimer) {
      clearTimeout(this.pendingFlushTimer);
      this.pendingFlushTimer = undefined;
      this.pendingFlushAttempts = 0;
    }
    if (!this.recoveryJournalPath) return;
    if (!existedMatchedInMemory && !existsSync(this.recoveryJournalPath)) return;
    await this.mutateDiskJournal((diskEntries) => {
      const diskEntry = diskEntries.get(key);
      if (!diskEntry || diskEntry.record.nonceB64 !== expectedNonceB64) {
        return false;
      }
      diskEntries.delete(key);
      return true;
    });
  }

  private schedulePendingFlush(): void {
    if (this.pendingFlushTimer || this.pendingByProvider.size === 0) return;
    if (this.pendingFlushAttempts >= this.maxPendingFlushAttempts) return;
    const epoch = this.flushEpoch;
    const delayMs = Math.min(
      DEFAULT_PENDING_FLUSH_MAX_MS,
      this.pendingFlushDelayMs * 2 ** Math.min(this.pendingFlushAttempts, 4),
    );
    const timer = this.activeProviderContext.exit(() =>
      setTimeout(() => {
        if (this.pendingFlushTimer === timer) {
          this.pendingFlushTimer = undefined;
        }
        if (epoch !== this.flushEpoch) return;
        void this.flushPendingEntries(epoch).catch(() => {});
      }, delayMs),
    );
    timer.unref?.();
    this.pendingFlushTimer = timer;
  }

  private async flushPendingEntries(epoch: number): Promise<void> {
    if (epoch !== this.flushEpoch) return;
    if (!this.journalLoaded) await this.loadJournalOnce();
    if (epoch !== this.flushEpoch) return;
    const clusterId = this.deps.getClusterId();
    const token = this.deps.getOwnerToken();
    if (!clusterId || !token || !this.deps.isExecutable() || !this.deps.store.upsertCredential || !this.deps.store.getCredentialsRegistry) {
      if (this.pendingByProvider.size > 0 && epoch === this.flushEpoch) {
        this.pendingFlushAttempts++;
        if (this.pendingFlushAttempts < this.maxPendingFlushAttempts) {
          this.schedulePendingFlush();
        }
      }
      return;
    }
    const matching = [...this.pendingByProvider.values()].filter((e) => e.clusterId === clusterId);
    if (matching.length === 0) {
      this.pendingFlushAttempts = 0;
      return;
    }
    let hadFailure = false;
    for (const entry of matching) {
      if (epoch !== this.flushEpoch) return;
      try {
        await this.enqueueProvider(entry.providerId, async () => {
          if (epoch !== this.flushEpoch) return;
          const cur = this.pendingByProvider.get(this.pendingKey(clusterId, entry.providerId));
          if (!cur) return;
          await this.flushPendingEntry(cur, {
            checkDispatchReady: true,
            maxAttempts: 1,
            onEpochCheck: () => epoch === this.flushEpoch,
          });
        });
      } catch {
        hadFailure = true;
      }
    }
    if (epoch !== this.flushEpoch) return;
    const stillRemaining = [...this.pendingByProvider.values()].some((e) => e.clusterId === clusterId);
    if (!stillRemaining) {
      this.pendingFlushAttempts = 0;
      return;
    }
    if (hadFailure || stillRemaining) {
      this.pendingFlushAttempts++;
      if (this.pendingFlushAttempts < this.maxPendingFlushAttempts) {
        this.schedulePendingFlush();
      }
    }
  }

  private async flushPendingEntry(
    pending: PendingJournalEntry,
    opts: {
      checkDispatchReady: boolean;
      maxAttempts: number;
      initialRegistry?: ReplicatedCredentialsRegistry;
      onEpochCheck?: () => boolean;
    },
  ): Promise<FlushPendingResult> {
    if (!this.deps.store.upsertCredential || !this.deps.store.getCredentialsRegistry) {
      throw new Error("Brain stage store does not support credentials-registry-v1 mutations");
    }
    const { clusterId, providerId } = pending;
    let lastError: unknown;
    let reg = opts.initialRegistry;

    for (let attempt = 0; attempt < opts.maxAttempts; attempt++) {
      if (attempt > 0) {
        const delayMs = this.commitBackoffMs(attempt - 1);
        if (delayMs > 0) await sleepMs(delayMs);
      }
      if (opts.onEpochCheck && !opts.onEpochCheck()) {
        return { status: "aborted" };
      }
      try {
        if (attempt > 0 || !reg) {
          reg = await this.fetchFreshRegistry();
        }
        const existingRec = reg.credentials.find((r) => r.providerId === providerId);
        if (this.hasDivergedFromRaft(existingRec, pending)) {
          if (!existingRec) {
            await this.clearPendingEntry(clusterId, providerId, pending.record.nonceB64);
            return { status: "deleted" };
          }
          let decrypted: Credential;
          try {
            decrypted = decryptCredentialRecord(existingRec, this.deps.masterKey, clusterId);
          } catch (error) {
            console.warn(
              `[hecatos-brain] discarding obsolete pending credential for provider "${providerId}" because diverged Raft record is undecryptable: ${error instanceof Error ? error.message : String(error)}`,
            );
            await this.clearPendingEntry(clusterId, providerId, pending.record.nonceB64);
            return { status: "aborted" };
          }
          await this.clearPendingEntry(clusterId, providerId, pending.record.nonceB64);
          if (isDeepStrictEqual(decrypted, pending.credential)) {
            return { status: "committed", credential: structuredClone(pending.credential), record: existingRec };
          }
          return { status: "committed", credential: decrypted, record: existingRec };
        }
        if (opts.checkDispatchReady) {
          await this.deps.assertDispatchReady();
        }
        const token = this.deps.getOwnerToken();
        if (!token) {
          throw new StageCommitUnavailableError("credentials-flush", new Error("Brain leader activation is unavailable"));
        }
        const freshEncrypted = encryptCredentialRecord(
          providerId,
          pending.credential,
          this.deps.masterKey,
          clusterId,
          Date.now(),
        );
        const updated = await this.deps.store.upsertCredential(
          { expectedRecordVersion: pending.baseRecordVersion, record: freshEncrypted },
          token,
        );
        this.applyRegistry(updated);
        await this.clearPendingEntry(clusterId, providerId, pending.record.nonceB64);
        const committedRec = updated.credentials.find((r) => r.providerId === providerId);
        return { status: "committed", credential: structuredClone(pending.credential), record: committedRec };
      } catch (error) {
        lastError = error;
        reg = undefined;
        if (error instanceof StageConflictError && !/version conflict/i.test(error.message)) {
          throw new StageCommitUnavailableError("credentials-flush", error);
        }
      }
    }
    throw lastError instanceof StageCommitUnavailableError
      ? lastError
      : new StageCommitUnavailableError("credentials-flush", lastError);
  }

  /**
   * One-shot encrypted migration from local auth.json if Raft registry is empty & unmigrated,
   * plus pre-open encrypted recovery journal flush to Raft before runtime.open().
   */
  async hydrate(): Promise<void> {
    await this.loadJournalOnce(true);
    if (!this.deps.store.getCredentialsRegistry) return;
    const token = this.deps.getOwnerToken();
    const clusterId = this.deps.getClusterId();
    if (!token || !clusterId) return;
    let reg = await this.deps.store.getCredentialsRegistry();
    if (
      !reg.credentialsMigrated &&
      reg.credentials.length === 0 &&
      this.deps.store.importCredentialsIfEmpty &&
      this.deps.localFallbackPath
    ) {
      const localEntries = await this.readLocalAuthJson(this.deps.localFallbackPath);
      const encrypted: EncryptedCredentialRecord[] = [];
      const now = Date.now();
      for (const [providerId, cred] of Object.entries(localEntries)) {
        if (!cred || (cred.type !== "api_key" && cred.type !== "oauth")) continue;
        encrypted.push(encryptCredentialRecord(providerId, cred, this.deps.masterKey, clusterId, now));
      }
      if (encrypted.length > 0) {
        reg = await this.deps.store.importCredentialsIfEmpty(encrypted, token);
      }
    }
    this.applyRegistry(reg);

    // Flush any pending recovery journal entries for this cluster directly via ownerToken
    // WITHOUT calling assertDispatchReady()/isExecutable() since hydrate() runs pre-open.
    const matching = [...this.pendingByProvider.values()].filter((e) => e.clusterId === clusterId);
    if (matching.length === 0 || !this.deps.store.upsertCredential) return;
    let latestReg: ReplicatedCredentialsRegistry | undefined = reg;
    for (const entry of matching) {
      await this.enqueueProvider(entry.providerId, async () => {
        const currentPending = this.pendingByProvider.get(this.pendingKey(clusterId, entry.providerId));
        if (!currentPending) return;
        try {
          await this.flushPendingEntry(currentPending, {
            checkDispatchReady: false,
            maxAttempts: this.maxCommitAttempts,
            initialRegistry: latestReg,
          });
          latestReg = undefined;
        } catch (error) {
          this.schedulePendingFlush();
          throw error;
        }
      });
    }
  }

  private async readLocalAuthJson(filePath: string): Promise<Record<string, Credential>> {
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return parsed as Record<string, Credential>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
      throw error;
    }
  }

  private async fetchFreshRegistry(): Promise<ReplicatedCredentialsRegistry> {
    if (!this.deps.store.getCredentialsRegistry) {
      throw new Error("Brain stage store does not support credentials-registry-v1");
    }
    const reg = await this.deps.store.getCredentialsRegistry();
    this.applyRegistry(reg);
    return reg;
  }

  /** Singleflight-coalesced fetch for concurrent read()/list() fan-out (e.g. listAvailableModels() across 38+ providers, P1-1). */
  private fetchSharedRegistry(): Promise<ReplicatedCredentialsRegistry> {
    if (this.inFlightFetch) return this.inFlightFetch;
    const run = this.fetchFreshRegistry().finally(() => {
      if (this.inFlightFetch === run) this.inFlightFetch = undefined;
    });
    this.inFlightFetch = run;
    return run;
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    if (!this.journalLoaded) await this.loadJournalOnce();
    options?.signal?.throwIfAborted();
    const clusterId = this.deps.getClusterId();
    if (!clusterId) return undefined;
    const isReentrant = this.isReentrantFor(providerId);
    if (!isReentrant) {
      let chain = this.providerChains.get(providerId);
      while (chain) {
        await this.awaitChainWithAbort(chain, options?.signal);
        const nextChain = this.providerChains.get(providerId);
        if (!nextChain || nextChain === chain) break;
        chain = nextChain;
      }
    }

    const key = this.pendingKey(clusterId, providerId);
    let record: EncryptedCredentialRecord | undefined;
    let queriedRaft = false;
    if (this.deps.isExecutable() && this.deps.store.getCredentialsRegistry) {
      try {
        const reg = await this.fetchSharedRegistry();
        queriedRaft = true;
        options?.signal?.throwIfAborted();
        record = reg.credentials.find((r) => r.providerId === providerId);
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        const pendingFallback = this.pendingByProvider.get(key);
        if (pendingFallback) {
          return structuredClone(pendingFallback.credential);
        }
        if (error instanceof StageCommitUnavailableError || error instanceof StageConflictError) {
          throw error;
        }
        throw new StageCommitUnavailableError("credentials-read", error);
      }
    } else {
      record = this.cache.get(providerId);
    }

    const pending = this.pendingByProvider.get(key);
    if (pending) {
      if (queriedRaft) {
        if (this.hasDivergedFromRaft(record, pending)) {
          if (!isReentrant) {
            await this.clearPendingEntry(clusterId, providerId, pending.record.nonceB64);
          }
          if (!record) return undefined;
          return decryptCredentialRecord(record, this.deps.masterKey, clusterId);
        }
        if (this.deps.isExecutable() && this.deps.getOwnerToken() && !isReentrant && this.deps.store.upsertCredential) {
          try {
            const flushed = await this.enqueueProvider(providerId, async () => {
              const cur = this.pendingByProvider.get(key);
              if (!cur) {
                const cached = this.cache.get(providerId);
                return cached
                  ? { status: "committed" as const, credential: decryptCredentialRecord(cached, this.deps.masterKey, clusterId) }
                  : { status: "deleted" as const };
              }
              return this.flushPendingEntry(cur, { checkDispatchReady: true, maxAttempts: 1 });
            });
            if (flushed.status === "deleted") return undefined;
            if (flushed.status === "committed") return structuredClone(flushed.credential);
            if (flushed.status === "aborted") {
              const cached = this.cache.get(providerId);
              if (!cached) return undefined;
              return decryptCredentialRecord(cached, this.deps.masterKey, clusterId);
            }
          } catch {
            this.schedulePendingFlush();
          }
        }
        return structuredClone(pending.credential);
      } else {
        const raftVersion = record?.recordVersion ?? 0;
        if (!this.hasDivergedFromRaft(record, pending) || !record || raftVersion < pending.baseRecordVersion) {
          return structuredClone(pending.credential);
        }
      }
    }

    if (!record) return undefined;
    return decryptCredentialRecord(record, this.deps.masterKey, clusterId);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    if (!this.journalLoaded) await this.loadJournalOnce();
    options?.signal?.throwIfAborted();
    const clusterId = this.deps.getClusterId();
    if (!clusterId) return [];
    let records: readonly EncryptedCredentialRecord[];
    let queriedRaft = false;
    if (this.deps.isExecutable() && this.deps.store.getCredentialsRegistry) {
      const reg = await this.fetchSharedRegistry();
      queriedRaft = true;
      options?.signal?.throwIfAborted();
      records = reg.credentials;
    } else {
      records = [...this.cache.values()];
    }
    const out: CredentialInfo[] = [];
    const seenProviders = new Set<string>();
    for (const rec of records) {
      const pending = this.pendingByProvider.get(this.pendingKey(clusterId, rec.providerId));
      const usePendingForRec =
        pending !== undefined &&
        (queriedRaft
          ? !this.hasDivergedFromRaft(rec, pending)
          : !this.hasDivergedFromRaft(rec, pending) || pending.baseRecordVersion > rec.recordVersion);
      if (usePendingForRec) {
        out.push({ providerId: rec.providerId, type: pending.credential.type });
        seenProviders.add(rec.providerId);
        continue;
      }
      try {
        const cred = decryptCredentialRecord(rec, this.deps.masterKey, clusterId);
        out.push({ providerId: rec.providerId, type: cred.type });
        seenProviders.add(rec.providerId);
      } catch (error) {
        console.warn(
          `[hecatos-brain] skipping undecryptable credential record for provider "${rec.providerId}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    for (const pending of this.pendingByProvider.values()) {
      if (pending.clusterId !== clusterId || seenProviders.has(pending.providerId)) continue;
      if (pending.baseRecordVersion === 0 || !queriedRaft) {
        out.push({ providerId: pending.providerId, type: pending.credential.type });
        seenProviders.add(pending.providerId);
      }
    }
    return out;
  }

  private async commitModifyPendingLoop(
    initialPending: PendingJournalEntry,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    initialToken: string,
  ): Promise<Credential | undefined> {
    const { clusterId, providerId } = initialPending;
    let pending = initialPending;
    let lastError: unknown;

    for (let attempt = 0; attempt < this.maxCommitAttempts; attempt++) {
      if (attempt > 0) {
        const delayMs = this.commitBackoffMs(attempt - 1);
        if (delayMs > 0) await sleepMs(delayMs);
      }
      try {
        if (attempt > 0) {
          const reg = await this.fetchFreshRegistry();
          const existingRec = reg.credentials.find((r) => r.providerId === providerId);
          if (this.hasDivergedFromRaft(existingRec, pending)) {
            await this.clearPendingEntry(clusterId, providerId, pending.record.nonceB64);
            if (!existingRec) {
              const rerunNext = await fn(undefined);
              if (rerunNext === undefined) return undefined;
              pending = await this.recordPendingEntry(clusterId, providerId, 0, undefined, rerunNext);
            } else {
              const decrypted = decryptCredentialRecord(existingRec, this.deps.masterKey, clusterId);
              if (isDeepStrictEqual(decrypted, pending.credential)) {
                return structuredClone(pending.credential);
              }
              const rerunNext = await fn(decrypted);
              if (rerunNext === undefined) return decrypted;
              pending = await this.recordPendingEntry(
                clusterId,
                providerId,
                existingRec.recordVersion,
                existingRec.nonceB64,
                rerunNext,
              );
            }
          }
        }

        await this.deps.assertDispatchReady();
        const activeToken = this.deps.getOwnerToken();
        if (!activeToken || (attempt === 0 && activeToken !== initialToken)) {
          this.schedulePendingFlush();
          throw new StageCommitUnavailableError(
            "credentials-modify",
            new Error(!activeToken ? "Brain leader activation is unavailable" : "Brain leadership changed during credential refresh"),
          );
        }
        const freshEncrypted = encryptCredentialRecord(
          providerId,
          pending.credential,
          this.deps.masterKey,
          clusterId,
          Date.now(),
        );
        const updated = await this.deps.store.upsertCredential!(
          { expectedRecordVersion: pending.baseRecordVersion, record: freshEncrypted },
          activeToken,
        );
        this.applyRegistry(updated);
        await this.clearPendingEntry(clusterId, providerId, pending.record.nonceB64);
        return structuredClone(pending.credential);
      } catch (error) {
        lastError = error;
        const stillPending = this.pendingByProvider.get(this.pendingKey(clusterId, providerId));
        if (!stillPending) {
          throw error;
        }
        if (error instanceof StageConflictError && !/version conflict/i.test(error.message)) {
          this.schedulePendingFlush();
          throw new StageCommitUnavailableError("credentials-modify", error);
        }
        if (
          error instanceof StageCommitUnavailableError &&
          error.stageId === "credentials-modify" &&
          (!this.deps.getOwnerToken() || (attempt === 0 && this.deps.getOwnerToken() !== initialToken))
        ) {
          throw error;
        }
      }
    }
    this.schedulePendingFlush();
    throw lastError instanceof StageCommitUnavailableError
      ? lastError
      : new StageCommitUnavailableError("credentials-modify", lastError);
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueueProvider(providerId, async () => {
      if (!this.deps.store.upsertCredential || !this.deps.store.getCredentialsRegistry) {
        throw new Error("Brain stage store does not support credentials-registry-v1 mutations");
      }
      if (!this.journalLoaded) await this.loadJournalOnce();
      options?.signal?.throwIfAborted();
      // Red Line 2: Enforce majority Leader dispatch readiness BEFORE invoking fn(current) / oauth.refresh()!
      await this.deps.assertDispatchReady();
      const token = this.deps.getOwnerToken();
      const clusterId = this.deps.getClusterId();
      if (!token || !clusterId) {
        throw new StageCommitUnavailableError("credentials-modify", new Error("Brain leader activation is unavailable for credential refresh"));
      }
      let reg: ReplicatedCredentialsRegistry;
      try {
        reg = await this.fetchFreshRegistry();
      } catch (error) {
        if (error instanceof StageCommitUnavailableError || error instanceof StageConflictError) throw error;
        throw new StageCommitUnavailableError("credentials-modify", error);
      }
      let existingRec = reg.credentials.find((r) => r.providerId === providerId);
      const pendingKey = this.pendingKey(clusterId, providerId);
      const existingPending = this.pendingByProvider.get(pendingKey);
      let current: Credential | undefined;

      if (existingPending) {
        if (this.hasDivergedFromRaft(existingRec, existingPending)) {
          await this.clearPendingEntry(clusterId, providerId, existingPending.record.nonceB64);
          current = existingRec ? decryptCredentialRecord(existingRec, this.deps.masterKey, clusterId) : undefined;
        } else {
          try {
            const flushed = await this.flushPendingEntry(existingPending, {
              checkDispatchReady: true,
              maxAttempts: this.maxCommitAttempts,
              initialRegistry: reg,
            });
            if (flushed.status === "deleted") {
              current = undefined;
              existingRec = undefined;
            } else if (flushed.status === "committed") {
              current = flushed.credential;
              existingRec = flushed.record;
            } else if (flushed.status === "aborted") {
              existingRec = this.cache.get(providerId);
              current = existingRec
                ? decryptCredentialRecord(existingRec, this.deps.masterKey, clusterId)
                : undefined;
            }
          } catch (error) {
            this.schedulePendingFlush();
            throw error;
          }
        }
      } else {
        current = existingRec ? decryptCredentialRecord(existingRec, this.deps.masterKey, clusterId) : undefined;
      }

      options?.signal?.throwIfAborted();
      const next = await fn(current);
      if (next === undefined) return current;

      // Once fn(current) has returned a rotated credential, NEVER abort before write-ahead durability!
      const baseRecordVersion = existingRec?.recordVersion ?? 0;
      const baseNonceB64 = baseRecordVersion > 0 ? existingRec?.nonceB64 : undefined;
      const pending = await this.recordPendingEntry(clusterId, providerId, baseRecordVersion, baseNonceB64, next);
      return await this.commitModifyPendingLoop(pending, fn, token);
    });
  }

  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.deleteCredential(providerId, undefined, options);
  }

  async deleteApiKey(providerId: string, options?: AuthOperationOptions): Promise<"deleted" | "missing" | "wrong_type"> {
    return this.deleteCredential(providerId, "api_key", options);
  }

  private async deleteCredential(
    providerId: string,
    expectedType: Credential["type"] | undefined,
    options?: AuthOperationOptions,
  ): Promise<"deleted" | "missing" | "wrong_type"> {
    return this.enqueueProvider(providerId, async () => {
      if (!this.deps.store.deleteCredential || !this.deps.store.getCredentialsRegistry) {
        throw new Error("Brain stage store does not support credentials-registry-v1 mutations");
      }
      if (!this.journalLoaded) await this.loadJournalOnce();
      for (let attempt = 0; attempt < this.maxCommitAttempts; attempt++) {
        options?.signal?.throwIfAborted();
        await this.deps.assertDispatchReady();
        const token = this.deps.getOwnerToken();
        const clusterId = this.deps.getClusterId();
        if (!token || !clusterId) {
          throw new StageCommitUnavailableError("credentials-delete", new Error("Brain leader activation is unavailable"));
        }
        let reg: ReplicatedCredentialsRegistry;
        try {
          reg = await this.fetchFreshRegistry();
        } catch (error) {
          if (error instanceof StageCommitUnavailableError || error instanceof StageConflictError) throw error;
          throw new StageCommitUnavailableError("credentials-delete", error);
        }
        const existingRec = reg.credentials.find((r) => r.providerId === providerId);
        const pending = this.pendingByProvider.get(this.pendingKey(clusterId, providerId));
        const pendingNonce = pending?.record.nonceB64;
        if (!existingRec) {
          if (pending && pendingNonce) {
            if (this.hasDivergedFromRaft(undefined, pending)) {
              await this.clearPendingEntry(clusterId, providerId, pendingNonce);
              return "missing";
            }
            let deletedPendingApiKey = false;
            if (expectedType) {
              const credential = decryptCredentialRecord(pending.record, this.deps.masterKey, clusterId);
              if (credential.type !== expectedType) return "wrong_type";
              deletedPendingApiKey = true;
            }
            await this.clearPendingEntry(clusterId, providerId, pendingNonce);
            if (deletedPendingApiKey) return "deleted";
          }
          return "missing";
        }
        if (expectedType && decryptCredentialRecord(existingRec, this.deps.masterKey, clusterId).type !== expectedType) {
          return "wrong_type";
        }
        if (
          expectedType &&
          pending &&
          !this.hasDivergedFromRaft(existingRec, pending) &&
          pending.credential.type !== expectedType
        ) {
          return "wrong_type";
        }
        try {
          const updated = await this.deps.store.deleteCredential(
            { providerId, expectedRecordVersion: existingRec.recordVersion },
            token,
          );
          this.applyRegistry(updated);
          if (pendingNonce) {
            await this.clearPendingEntry(clusterId, providerId, pendingNonce);
          }
          return "deleted";
        } catch (error) {
          if (
            error instanceof StageConflictError &&
            /version conflict/i.test(error.message)
          ) {
            if (attempt + 1 < this.maxCommitAttempts) continue;
            throw new StageConflictError(`credential "${providerId}" delete CAS failed after ${this.maxCommitAttempts} attempts`);
          }
          if (error instanceof StageCommitUnavailableError) throw error;
          throw new StageCommitUnavailableError("credentials-delete", error);
        }
      }
      throw new StageConflictError(`credential "${providerId}" delete CAS failed after ${this.maxCommitAttempts} attempts`);
    });
  }
}
