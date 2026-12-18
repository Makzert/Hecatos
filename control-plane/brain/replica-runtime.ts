import { randomUUID, randomBytes } from "node:crypto";
import type { BrainLeadership, BrainStageStore, HostActivation, HostActivationRequest } from "./http-stage-store.ts";
import { StageCommitUnavailableError, StageConflictError } from "./stage-store.ts";

export interface ReplicaRuntimeOptions {
  expectedClusterId?: string;
  expectedReplicaId?: string;
  replaceActivationIndex?: number;
  leaseTtlMs?: number;
  leaseRenewIntervalMs?: number;
  takeoverPollIntervalMs?: number;
  transientPollFailureLimit?: number;
  /**
   * When true, if this host's own lease expires (409 "host activation lease has expired")
   * without another host replacing it, cleanly tear down the old incarnation and re-bind
   * with a fresh hostInstanceId/fenceToken via expectedActivationIndex + allowExpiredTakeover.
   */
  autoRebindOnLeaseExpiry?: boolean;
}

const DEFAULT_HOST_LEASE_TTL_MS = 15_000;
const DEFAULT_HOST_LEASE_RENEW_INTERVAL_MS = 4_000;
const DEFAULT_TAKEOVER_POLL_INTERVAL_MS = 500;
const DEFAULT_TRANSIENT_POLL_FAILURE_LIMIT = 3;
const LEASE_SAFETY_MARGIN_MS = 1_000;

function capsSignature(capabilities?: readonly string[]): string {
  if (!capabilities || capabilities.length === 0) return "";
  return [...new Set(capabilities)].sort().join(",");
}

function computeLeaseDeadlineMonoMs(
  reqStartedMono: number,
  activation: { leaseRemainingMs?: number; leaseExpiresUnixMs?: number },
  info: { serverNowUnixMs?: number },
  leaseTtlMs: number,
): number | undefined {
  if (typeof activation.leaseRemainingMs === "number" && Number.isFinite(activation.leaseRemainingMs)) {
    return reqStartedMono + Math.max(0, activation.leaseRemainingMs);
  }
  if (typeof activation.leaseExpiresUnixMs === "number" && activation.leaseExpiresUnixMs > 0) {
    const remaining =
      typeof info.serverNowUnixMs === "number" && info.serverNowUnixMs > 0
        ? Math.max(0, Math.min(leaseTtlMs, activation.leaseExpiresUnixMs - info.serverNowUnixMs))
        : Math.max(0, Math.min(leaseTtlMs, activation.leaseExpiresUnixMs - Date.now()));
    return reqStartedMono + remaining;
  }
  return undefined;
}

/** Public leadership observation never carries the process-exclusive credential. */
export class ReplicaRuntime {
  leadership?: BrainLeadership;
  hostInstanceId = randomUUID();
  private bindNonce = randomBytes(32).toString("hex");
  private activation?: HostActivation;
  private pendingBinding?: HostActivationRequest;
  private expiredLeaseRebind?: { activationIndex: number; term: number; leadershipIndex: number };
  private readyToken?: string;
  private checkedAt = 0;
  private lastRenewedMonoMs = 0;
  private consecutivePollFailures = 0;
  private leaseDeadlineMonoMs?: number;
  private timer?: ReturnType<typeof setInterval>;
  private checking?: Promise<void>;
  private stopped = false;
  private retired = false;
  private _observedRemoteLeader = false;
  private replacementUsed = false;
  private readonly listeners = new Set<(leadership: BrainLeadership | undefined) => void>();
  private readonly capabilityListeners = new Set<(leadership: BrainLeadership) => void>();

  constructor(readonly store: BrainStageStore, readonly validityMs = 3000, readonly options: ReplicaRuntimeOptions = {}) {}
  get ownerToken(): string | undefined { return this.activation?.ownerToken; }
  get activationId(): string | undefined { return this.activation ? `${this.activation.clusterId}:${this.activation.replicaId}:${this.activation.activationIndex}` : undefined; }
  get fenceToken(): string | undefined {
    const act = this.activation;
    if (!act) return undefined;
    const { clusterId, term, activationIndex } = act;
    if (
      typeof clusterId !== "string"
      || clusterId.length === 0
      || Buffer.byteLength(clusterId, "utf8") > 128
      || /[\s\x00-\x1f\x7f-\x9f:]/.test(clusterId)
    ) {
      return undefined;
    }
    if (!Number.isSafeInteger(term) || term <= 0 || !Number.isSafeInteger(activationIndex) || activationIndex <= 0) {
      return undefined;
    }
    return `${clusterId}:${term}:${activationIndex}`;
  }
  get observedRemoteLeader(): boolean { return this._observedRemoteLeader; }
  get isRetired(): boolean { return this.retired; }
  get executable(): boolean {
    return !this.stopped && !this.retired && this.leadership?.role === "leader" && !this.leadership.retiring && !!this.readyToken
      && this.readyToken === this.ownerToken && Date.now() - this.checkedAt < this.validityMs;
  }
  assertExecution = (): void => {
    if (!this.executable) throw new StageCommitUnavailableError("leadership", new Error("Brain leader execution gate is closed"));
  };
  private get transientPollFailureLimit(): number {
    const raw = this.options.transientPollFailureLimit;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return Math.max(1, Math.floor(raw));
    }
    return DEFAULT_TRANSIENT_POLL_FAILURE_LIMIT;
  }

  private get effectiveLeaseTtlMs(): number {
    const raw = this.options.leaseTtlMs;
    const ttl = typeof raw === "number" && Number.isFinite(raw) ? raw : DEFAULT_HOST_LEASE_TTL_MS;
    return Math.min(Math.max(ttl, 1_000), 300_000);
  }

  assertBackendReady = async (): Promise<void> => {
    await this.check();
    if (
      this.stopped
      || this.retired
      || this.leadership?.role !== "leader"
      || this.leadership.retiring
      || !this.ownerToken
      || this.consecutivePollFailures > 0
      || Date.now() - this.checkedAt >= this.validityMs
    ) {
      throw new StageCommitUnavailableError("leadership", new Error("no verified majority Host activation"));
    }
  };
  open(token: string): void {
    if (this.stopped || this.retired || !this.ownerToken || token !== this.ownerToken || this.leadership?.role !== "leader" || this.leadership.retiring || Date.now() - this.checkedAt >= this.validityMs) throw new Error("activation changed during recovery");
    this.readyToken = token;
  }
  close(): void {
    this.readyToken = undefined;
    this.leaseDeadlineMonoMs = undefined;
  }
  onChange(listener: (leadership: BrainLeadership | undefined) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  onCapabilitiesChanged(listener: (leadership: BrainLeadership) => void): () => void {
    this.capabilityListeners.add(listener);
    return () => { this.capabilityListeners.delete(listener); };
  }
  private notify(): void { for (const listener of this.listeners) listener(this.leadership); }
  private notifyCapabilitiesChanged(info: BrainLeadership): void {
    for (const listener of this.capabilityListeners) listener(info);
  }

  private async tryExpiredLeaseTakeover(
    initialInfo: BrainLeadership,
  ): Promise<{ activation: HostActivation; info: BrainLeadership; reqStartedMono: number } | undefined> {
    const incumbent = initialInfo.activation;
    if (!incumbent || typeof incumbent.leaseExpiresUnixMs !== "number" || incumbent.leaseExpiresUnixMs <= 0) {
      return undefined;
    }
    const targetActivationIndex = incumbent.activationIndex;
    const observedLeaseExpires = incumbent.leaseExpiresUnixMs;
    const initialRemainingMs =
      typeof initialInfo.hostLeaseRemainingMs === "number"
        ? Math.max(0, initialInfo.hostLeaseRemainingMs)
        : Math.max(
            0,
            observedLeaseExpires -
              (typeof initialInfo.serverNowUnixMs === "number" && initialInfo.serverNowUnixMs > 0
                ? initialInfo.serverNowUnixMs
                : Date.now()),
          );
    const pollIntervalMs = Math.max(20, this.options.takeoverPollIntervalMs ?? DEFAULT_TAKEOVER_POLL_INTERVAL_MS);
    const maxWaitMs = Math.min(Math.max(initialRemainingMs + 5_000, 3_000), 305_000);
    const deadline = performance.now() + maxWaitMs;
    let cur = initialInfo;
    let firstPoll = true;

    while (!this.stopped && !this.retired) {
      if (!firstPoll) {
        const waitMs =
          typeof cur.hostLeaseRemainingMs === "number" && cur.hostLeaseRemainingMs > 0
            ? Math.max(20, Math.min(pollIntervalMs, cur.hostLeaseRemainingMs))
            : pollIntervalMs;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        if (this.stopped || this.retired) return undefined;
        cur = await this.store.leadership();
      }
      firstPoll = false;

      if (cur.role !== "leader" || cur.ready === false || cur.retiring || cur.term !== initialInfo.term || cur.index !== initialInfo.index) {
        return undefined;
      }
      if (!cur.activation || cur.activation.retired) {
        const normalReq: HostActivationRequest = {
          clusterId: cur.clusterId,
          replicaId: cur.replicaId,
          hostInstanceId: this.hostInstanceId,
          leadershipIndex: cur.index,
          term: cur.term,
          bindNonce: this.bindNonce,
          ...(this.options.leaseTtlMs !== undefined ? { leaseTtlMs: this.options.leaseTtlMs } : {}),
        };
        this.pendingBinding = normalReq;
        try {
          const reqStartedMono = performance.now();
          const bound = await this.store.bindHost(normalReq);
          this.pendingBinding = undefined;
          return { activation: bound, info: cur, reqStartedMono };
        } catch (err) {
          if (err instanceof StageConflictError) this.pendingBinding = undefined;
          throw err;
        }
      }
      if (cur.activation.activationIndex !== targetActivationIndex) {
        throw new StageConflictError("another host replaced activation during lease takeover");
      }
      if (typeof cur.activation.leaseExpiresUnixMs === "number" && cur.activation.leaseExpiresUnixMs > observedLeaseExpires) {
        throw new StageConflictError("active host is alive and renewing its lease");
      }
      const leaseExpired =
        typeof cur.hostLeaseRemainingMs === "number"
          ? cur.hostLeaseRemainingMs === 0
          : (typeof cur.serverNowUnixMs === "number" && cur.serverNowUnixMs > 0 ? cur.serverNowUnixMs : Date.now()) >
            observedLeaseExpires;
      if (leaseExpired) {
        const takeoverReq: HostActivationRequest = {
          clusterId: cur.clusterId,
          replicaId: cur.replicaId,
          hostInstanceId: this.hostInstanceId,
          leadershipIndex: cur.index,
          term: cur.term,
          bindNonce: this.bindNonce,
          expectedActivationIndex: targetActivationIndex,
          allowExpiredTakeover: true,
          ...(this.options.leaseTtlMs !== undefined ? { leaseTtlMs: this.options.leaseTtlMs } : {}),
        };
        this.pendingBinding = takeoverReq;
        try {
          const reqStartedMono = performance.now();
          const taken = await this.store.bindHost(takeoverReq);
          this.pendingBinding = undefined;
          return { activation: taken, info: cur, reqStartedMono };
        } catch (err) {
          if (err instanceof StageConflictError) {
            this.pendingBinding = undefined;
            if (/lease has not expired/i.test(String(err.message)) && performance.now() < deadline) {
              continue;
            }
          }
          throw err;
        }
      }
      if (performance.now() >= deadline) {
        throw new StageConflictError("timed out waiting for incumbent host lease to expire");
      }
    }
    return undefined;
  }

  private async checkNow(): Promise<void> {
    if (this.stopped || this.retired) return;
    const before = this.ownerToken;
    const wasRetired = this.retired;
    const prevLeadership = this.leadership;
    const wasLeader = prevLeadership?.role === "leader";
    const wasRetiring = prevLeadership?.retiring;
    const prevCapsSig = capsSignature(prevLeadership?.capabilities);
    try {
      const leadershipReqStartedMono = performance.now();
      const info = await this.store.leadership();
      if (info.protocolVersion !== 2 || !info.capabilities?.includes("host-activation-v1")) throw new StageConflictError("Host activation protocol capability is required");
      if ((this.options.expectedClusterId && info.clusterId !== this.options.expectedClusterId)
        || (this.options.expectedReplicaId && info.replicaId !== this.options.expectedReplicaId)) throw new StageConflictError("Host attached to unexpected cluster/replica");
      this.leadership = info;
      if (info.role !== "leader" && Boolean(info.leaderUrl || info.leaderHostUrl)) {
        this._observedRemoteLeader = true;
      }
      if (info.role !== "leader" || info.ready === false || info.retiring) {
        this.close();

      } else {
        const prior = this.activation;
        const scope = prior ?? this.pendingBinding;
        if (scope && (info.term !== scope.term || info.index !== scope.leadershipIndex)) {
          this.close(); this.activation = undefined; this.pendingBinding = undefined; this.expiredLeaseRebind = undefined;
          this.hostInstanceId = randomUUID(); this.bindNonce = randomBytes(32).toString("hex");
          // A replacement CAS belongs to its original leadership. An unknown
          // old-period bind cannot be reused or retried into this new period.
          this.replacementUsed = true;
        } else if (prior && (info.activation?.activationIndex !== prior.activationIndex || info.activation?.retired)) {
          this.close(); this.retired = true; this.activation = undefined; this.expiredLeaseRebind = undefined;
        }
        if (
          this.expiredLeaseRebind &&
          (info.term !== this.expiredLeaseRebind.term || info.index !== this.expiredLeaseRebind.leadershipIndex)
        ) {
          this.expiredLeaseRebind = undefined;
          this.pendingBinding = undefined;
          this.hostInstanceId = randomUUID();
          this.bindNonce = randomBytes(32).toString("hex");
        }
        if (!this.activation && !this.retired) {
          let activationReqStartedMono = performance.now();
          let activationRefInfo: BrainLeadership = info;
          if (this.expiredLeaseRebind) {
            const rebind = this.expiredLeaseRebind;
            const pendingSameHost =
              this.pendingBinding !== undefined &&
              this.pendingBinding.term === info.term &&
              this.pendingBinding.leadershipIndex === info.index &&
              Boolean(info.activation && !info.activation.retired && info.activation.hostInstanceId === this.pendingBinding.hostInstanceId);
            if (
              !pendingSameHost &&
              info.activation &&
              info.activation.activationIndex !== rebind.activationIndex
            ) {
              this.close();
              this.retired = true;
              this.pendingBinding = undefined;
              this.expiredLeaseRebind = undefined;
              throw new StageConflictError("another host replaced expired activation");
            }
            const request: HostActivationRequest = this.pendingBinding ?? {
              clusterId: info.clusterId,
              replicaId: info.replicaId,
              hostInstanceId: this.hostInstanceId,
              leadershipIndex: info.index,
              term: info.term,
              bindNonce: this.bindNonce,
              ...(info.activation && info.activation.activationIndex === rebind.activationIndex
                ? { expectedActivationIndex: rebind.activationIndex, allowExpiredTakeover: true }
                : {}),
              ...(this.options.leaseTtlMs !== undefined ? { leaseTtlMs: this.options.leaseTtlMs } : {}),
            };
            this.pendingBinding = request;
            try {
              const bindStartedMono = performance.now();
              activationReqStartedMono = bindStartedMono;
              this.activation = await this.store.bindHost(request);
              this.pendingBinding = undefined;
              this.expiredLeaseRebind = undefined;
              this.replacementUsed = true;
              this.lastRenewedMonoMs = bindStartedMono;
            } catch (bindErr) {
              if (bindErr instanceof StageConflictError) {
                this.close();
                this.retired = true;
                this.pendingBinding = undefined;
                this.expiredLeaseRebind = undefined;
              }
              throw bindErr;
            }
          } else {
            const replace = !this.replacementUsed ? this.options.replaceActivationIndex : undefined;
            const request = this.pendingBinding ?? {
              clusterId: info.clusterId,
              replicaId: info.replicaId,
              hostInstanceId: this.hostInstanceId,
              leadershipIndex: info.index,
              term: info.term,
              bindNonce: this.bindNonce,
              ...(replace === undefined ? {} : { expectedActivationIndex: replace }),
              ...(this.options.leaseTtlMs !== undefined ? { leaseTtlMs: this.options.leaseTtlMs } : {}),
            };
            this.pendingBinding = request;
            try {
              const bindStartedMono = performance.now();
              activationReqStartedMono = bindStartedMono;
              this.activation = await this.store.bindHost(request);
              this.pendingBinding = undefined;
              this.replacementUsed = true;
              this.lastRenewedMonoMs = bindStartedMono;
            } catch (bindErr) {
              if (bindErr instanceof StageConflictError) {
                this.pendingBinding = undefined;
              }
              if (
                bindErr instanceof StageConflictError &&
                replace === undefined &&
                String(bindErr.message).includes("another host is bound")
              ) {
                let targetInfo = info;
                if (!targetInfo.activation || targetInfo.activation.retired || !targetInfo.activation.leaseExpiresUnixMs) {
                  targetInfo = await this.store.leadership();
                }
                if (
                  targetInfo.role === "leader" &&
                  targetInfo.ready !== false &&
                  !targetInfo.retiring &&
                  targetInfo.term === info.term &&
                  targetInfo.index === info.index &&
                  targetInfo.activation &&
                  !targetInfo.activation.retired &&
                  typeof targetInfo.activation.leaseExpiresUnixMs === "number" &&
                  targetInfo.activation.leaseExpiresUnixMs > 0
                ) {
                  const taken = await this.tryExpiredLeaseTakeover(targetInfo);
                  if (!taken) {
                    throw bindErr;
                  }
                  this.activation = taken.activation;
                  activationReqStartedMono = taken.reqStartedMono;
                  activationRefInfo = taken.info;
                  this.replacementUsed = true;
                  this.lastRenewedMonoMs = taken.reqStartedMono;
                } else {
                  throw bindErr;
                }
              } else {
                throw bindErr;
              }
            }
          }
          const computedDeadline = computeLeaseDeadlineMonoMs(
            activationReqStartedMono,
            this.activation,
            activationRefInfo,
            this.effectiveLeaseTtlMs,
          );
          if (computedDeadline !== undefined) {
            this.leaseDeadlineMonoMs = computedDeadline;
          } else {
            this.leaseDeadlineMonoMs = undefined;
          }
          this.leadership = {
            ...activationRefInfo,
            activation: {
              clusterId: this.activation.clusterId,
              replicaId: this.activation.replicaId,
              hostInstanceId: this.activation.hostInstanceId,
              term: this.activation.term,
              leadershipIndex: this.activation.leadershipIndex,
              activationIndex: this.activation.activationIndex,
              ...(this.activation.leaseExpiresUnixMs !== undefined ? { leaseExpiresUnixMs: this.activation.leaseExpiresUnixMs } : {}),
            },
          };
        } else if (this.activation && !this.retired) {
          // Refresh leaseDeadlineMonoMs from server-reported leadership state BEFORE evaluating
          // shouldRenew or calling renewHost, so near-expiry leases renew proactively on this tick
          // and a transient renewHost failure on an expired lease fails closed immediately.
          if (typeof info.hostLeaseRemainingMs === "number" && Number.isFinite(info.hostLeaseRemainingMs)) {
            this.leaseDeadlineMonoMs = leadershipReqStartedMono + Math.max(0, info.hostLeaseRemainingMs);
          } else if (typeof info.activation?.leaseExpiresUnixMs === "number" && info.activation.leaseExpiresUnixMs > 0) {
            const nowRef = typeof info.serverNowUnixMs === "number" && info.serverNowUnixMs > 0
              ? info.serverNowUnixMs
              : Date.now();
            const remaining = Math.max(0, info.activation.leaseExpiresUnixMs - nowRef);
            this.leaseDeadlineMonoMs = leadershipReqStartedMono + remaining;
          }
          if (
            info.capabilities?.includes("host-lease-v1") &&
            this.store.renewHost &&
            this.activation.ownerToken
          ) {
            const renewIntervalMs = Math.max(50, this.options.leaseRenewIntervalMs ?? DEFAULT_HOST_LEASE_RENEW_INTERVAL_MS);
            const safetyMarginMs = Math.min(LEASE_SAFETY_MARGIN_MS, Math.floor(this.effectiveLeaseTtlMs / 2));
            const nowMono = performance.now();
            const shouldRenew =
              nowMono - this.lastRenewedMonoMs >= renewIntervalMs ||
              info.hostLeaseRemainingMs === 0 ||
              (this.leaseDeadlineMonoMs !== undefined && nowMono >= this.leaseDeadlineMonoMs - safetyMarginMs);
            if (shouldRenew) {
              try {
                const renewStartedMono = performance.now();
                const renewed = await this.store.renewHost(this.activation.ownerToken, this.options.leaseTtlMs);
                this.activation = {
                  ...this.activation,
                  ...(renewed.leaseExpiresUnixMs !== undefined ? { leaseExpiresUnixMs: renewed.leaseExpiresUnixMs } : {}),
                };
                this.lastRenewedMonoMs = renewStartedMono;
                const computedDeadline = computeLeaseDeadlineMonoMs(
                  renewStartedMono,
                  renewed,
                  info,
                  this.effectiveLeaseTtlMs,
                );
                if (computedDeadline !== undefined) {
                  this.leaseDeadlineMonoMs = computedDeadline;
                }
              } catch (renewErr) {
                if (renewErr instanceof StageConflictError) {
                  if (
                    this.options.autoRebindOnLeaseExpiry === true &&
                    /host activation lease has expired/i.test(renewErr.message)
                  ) {
                    this.expiredLeaseRebind = {
                      activationIndex: this.activation.activationIndex,
                      term: this.activation.term,
                      leadershipIndex: this.activation.leadershipIndex,
                    };
                    this.close();
                    this.activation = undefined;
                    this.pendingBinding = undefined;
                    this.hostInstanceId = randomUUID();
                    this.bindNonce = randomBytes(32).toString("hex");
                    this.replacementUsed = true;
                  } else {
                    this.close();
                    this.retired = true;
                    this.activation = undefined;
                    this.expiredLeaseRebind = undefined;
                  }
                }
                throw renewErr;
              }
            }
          }
        }
      }
      this.consecutivePollFailures = 0;
      this.checkedAt = Date.now();
      const nextCapsSig = capsSignature(this.leadership?.capabilities);
      if (
        before !== this.ownerToken ||
        wasLeader !== (info.role === "leader") ||
        Boolean(wasRetiring) !== Boolean(info.retiring) ||
        (!wasRetired && this.retired)
      ) {
        this.readyToken = undefined;
        if (info.role !== "leader" || info.ready === false || info.retiring || this.retired || !this.activation) {
          this.leaseDeadlineMonoMs = undefined;
        }
        this.notify();
      } else if (this.leadership && prevCapsSig !== nextCapsSig) {
        this.notifyCapabilitiesChanged(this.leadership);
      }
    } catch (error) {
      const failureLimit = this.transientPollFailureLimit;
      const withinTransientGrace =
        !(error instanceof StageConflictError)
        && Boolean(before)
        && this.readyToken === before
        && prevLeadership?.role === "leader"
        && !prevLeadership.retiring
        && ++this.consecutivePollFailures < failureLimit
        && Date.now() - this.checkedAt < this.validityMs
        && (this.leaseDeadlineMonoMs === undefined || performance.now() < this.leaseDeadlineMonoMs - LEASE_SAFETY_MARGIN_MS);
      if (withinTransientGrace) {
        this.leadership = prevLeadership;
        throw error;
      }
      this.close();
      this.leadership = undefined;
      this.leaseDeadlineMonoMs = undefined;
      this.consecutivePollFailures = 0;
      if (before || (!wasRetired && this.retired)) this.notify();
      throw error;
    }
  }
  async check(throwOnFailure = false): Promise<void> {
    if (!this.checking) this.checking = this.checkNow().finally(() => { this.checking = undefined; });
    try { await this.checking; } catch (error) { if (throwOnFailure) throw error; }
  }
  async start(intervalMs = 500): Promise<void> {
    if (this.retired) throw new Error("retired Host runtime cannot restart; create a new instance");
    this.stopped = false;
    try { await this.check(true); } catch (error) {
      // An unknown bind ACK retains this incarnation and retries its original
      // identity. Only a definitive conflict ends this startup attempt.
      if (error instanceof StageConflictError) { await this.stop().catch(() => {}); throw error; }
    }
    this.timer = setInterval(() => { void this.check().catch(() => {}); }, intervalMs); this.timer.unref();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.close();
    this.consecutivePollFailures = 0;
    if (this.timer) clearInterval(this.timer); this.timer = undefined;
    if (this.checking) await this.checking.catch(() => {});
    const token = this.ownerToken; this.activation = undefined; this.pendingBinding = undefined; this.expiredLeaseRebind = undefined; this.retired = true;
    if (token) await this.store.retireHost(token);
  }
}
