import { bgReceipt } from "./receipts.ts";
import { isDeterministicQueueReject, NodeHttpError, NodeTransportError, type NodeConfig } from "../node-client.ts";
import { createWatcherTimerTable } from "./timers.ts";
import { watcherDeliveryId, type Delivery, type WatcherDeliveryChannel } from "./delivery.ts";
import type { NodeCommandMeta, BgWatcherState, BgWatcherResult, BgWatcherRecord, PendingBgStart, WatcherDependencies } from "./types.ts";
import { assertNodeOutcomeKnown, assertSessionExecution, commitSessionRetentionHold, exitDirectGatewayContext, exitToolStageContext } from "../../brain/managed-runtime.ts";
import { resultMetadata } from "../result-envelope.ts";
import { createProgressDelivery } from "./progress.ts";
import { isSubagentSessionId } from "../../subagents/types.ts";
import {
  BG_WATCHER_REQUEST_TIMEOUT_MS,
  bgRetentionHoldId,
  bgStatusToExecResult,
  bgWatcherKey,
  formatBgWatcherMessage,
  isTerminalBgStatus,
  isTerminalBgWatcher,
  parseBgTimestamp,
} from "./bg-format.ts";

export { BG_WATCHER_REQUEST_TIMEOUT_MS, bgRetentionHoldId, bgStatusToExecResult, formatBgWatcherMessage, isTerminalBgStatus };

export function createBackgroundWatchers(deps: WatcherDependencies, delivery: Delivery) {
  const { callNode, getNode } = deps;
  const queueWatcherDeliveryOn = delivery.queue;
  const state = {
    watchers: new Map<string, BgWatcherRecord>(),
    pendingStarts: new Map<string, PendingBgStart>(),
    timers: new Map<string, ReturnType<typeof setTimeout>>(),
    timerEpochs: new Map<string, number>(),
    polling: new Set<string>(),
    deliveryQueued: new Set<string>(),
    epoch: 0,
    recoveryTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    recoveryDelayMs: 2_000,
  };
  const BG_WATCHER_BASE_DELAY_MS = 2_000;
  const BG_WATCHER_MAX_DELAY_MS = 30_000;
  const BG_WATCHER_HARD_DEADLINE_MS = 24 * 60 * 60 * 1_000;
  const BG_WATCHER_MAX_UNCERTAIN_RETRIES = 20;
  const BG_WATCHER_MAX_TERMINAL_RECORDS = 512;
  const bgWatchers = state.watchers;
  // Track the in-flight /bg/start hand-off in memory so a lost HTTP response
  // reconciles by durable commandId via /bg/list without issuing a second start.
  const pendingBgStarts = state.pendingStarts;
  const bgWatcherTimers = state.timers;
  const bgWatcherTimerEpochs = state.timerEpochs;
  const bgWatcherPolling = state.polling;
  // A terminal watcher can be observed by more than one path (the timer, a
  // reload recovery pass, or a duplicate registration). Keep queueing state
  // outside the persisted record so a process restart still retries an
  // undelivered record, while one process cannot enqueue the same delivery twice.
  const bgDeliveryQueued = state.deliveryQueued;
  const bgTimerTable = createWatcherTimerTable<BgWatcherRecord>({
    timers: bgWatcherTimers,
    fireEpochs: bgWatcherTimerEpochs,
    currentEpoch: () => state.epoch,
    reject: (row) => isTerminalBgWatcher(row) || row.trackingStopped === true,
    clampDelay: (_record, delayMs) => Math.max(0, Math.min(BG_WATCHER_MAX_DELAY_MS, Math.floor(delayMs))),
    fire: (record, epoch) => { void pollBgWatcher(record, epoch); },
  });

  const bgResultDeliveryChannel: WatcherDeliveryChannel<BgWatcherRecord> = {
    queued: bgDeliveryQueued,
    shouldQueue: (record) => bgWatchers.get(record.key) === record && isTerminalBgWatcher(record) && !record.notified && !record.deliverySuppressed && !record.trackingStopped,
    shouldSend: (record) => bgWatchers.get(record.key) === record && !record.notified && !record.deliverySuppressed && !record.trackingStopped,
    customType: "node-bg-result",
    display: true,
    buildMessage: formatBgWatcherMessage,
    buildDetails: (record) => ({
      node: record.node,
      bgId: record.bgId,
      commandId: record.commandId,
      commandSessionId: record.commandSessionId,
      executionStreamId: record.executionStreamId,
      commandSeq: record.commandSeq,
      deliveryId: record.deliveryId,
      deliveryTimestamp: record.startedAt,
      state: record.state,
      result: record.result,
    }),
    claimIds: (record) => { record.deliveryId = watcherDeliveryId("node-bg-result", record.commandSessionId, record.key, record.legacyProgressTerminalId ? "terminal-v2" : undefined); },
    afterSent: async (record) => {
      if (isTerminalBgWatcher(record) && !record.retentionHoldReleased) {
        await commitSessionRetentionHold(record.commandSessionId, bgRetentionHoldId(record.node, record.bgId), false);
        record.retentionHoldReleased = true;
      }
    },
    markSent: (record) => {
      record.notified = true;
      record.lastError = undefined;
      Object.assign(record, bgReceipt(record));
      pruneTerminalBgWatchers();
    },
    onSendError: (record, error) => {
      // The session may have been replaced/reloaded between the check and the
      // send. Keep the pending record; the next session_start retries it.
      record.lastError = `delivery failed: ${error instanceof Error ? error.message : error}`;
    },
    wrapChain: (chained, key) => chained
      .catch((error) => {
        console.warn(`[node-gateway] background result delivery failed: ${error instanceof Error ? error.message : error}`);
      })
      .finally(() => {
        bgDeliveryQueued.delete(key);
      }),
  };

  const progress = createProgressDelivery<BgWatcherRecord>(delivery, {
    kind: "bg", live: (row) => bgWatchers.get(row.key) === row,
    details: (row) => ({ node: row.node, bgId: row.bgId, commandId: row.commandId, commandSessionId: row.commandSessionId }),
  });

  function clearBgWatcherTimer(key: string): void {
    bgTimerTable.clear(key);
  }

  function resetBgWatcherRuntime(): void {
    state.epoch++;
    bgTimerTable.clearAll();
    if (state.recoveryTimer !== undefined) clearTimeout(state.recoveryTimer);
    state.recoveryTimer = undefined;
    state.recoveryDelayMs = BG_WATCHER_BASE_DELAY_MS;
  }

  function queueBgDelivery(record: BgWatcherRecord): void {
    queueWatcherDeliveryOn(bgResultDeliveryChannel, record);
  }

  function pruneTerminalBgWatchers(): void {
    const settled: BgWatcherRecord[] = [];
    for (const row of bgWatchers.values()) {
      if (row.trackingStopped === true || (isTerminalBgWatcher(row) && (row.notified || row.deliverySuppressed))) {
        settled.push(row);
      }
    }
    if (settled.length <= BG_WATCHER_MAX_TERMINAL_RECORDS) return;
    settled.sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
    for (let i = 0; i < settled.length - BG_WATCHER_MAX_TERMINAL_RECORDS; i++) {
      const row = settled[i]!;
      clearBgWatcherTimer(row.key);
      bgWatchers.delete(row.key);
    }
  }

  function releaseBgRetentionHoldBestEffort(record: BgWatcherRecord): void {
    if (record.retentionHoldReleased) return;
    record.retentionHoldReleased = true;
    void exitDirectGatewayContext(() =>
      exitToolStageContext(() =>
        commitSessionRetentionHold(record.commandSessionId, bgRetentionHoldId(record.node, record.bgId), false),
      ),
    ).catch((error) => {
      record.retentionHoldReleased = false;
      console.warn(`[node-gateway] retention_hold release failed for ${record.node}:${record.bgId}: ${error instanceof Error ? error.message : error}`);
    });
  }

  function finishBgWatcher(record: BgWatcherRecord, state: Exclude<BgWatcherState, "watching">, result: BgWatcherResult): void {
    if (isTerminalBgWatcher(record)) { queueBgDelivery(record); return; }
    if (["unknown", "lost", "watcher_timeout"].includes(state)) {
      record.state = state;
      record.nextDelayMs = BG_WATCHER_MAX_DELAY_MS;
      record.uncertainRetries = (record.uncertainRetries ?? 0) + 1;
      progress.notify(record, state as "unknown" | "lost" | "watcher_timeout", result);
      clearBgWatcherTimer(record.key);
      if (record.uncertainRetries <= BG_WATCHER_MAX_UNCERTAIN_RETRIES) {
        scheduleBgWatcher(record, record.nextDelayMs);
      } else {
        record.trackingStopped = true;
        record.finishedAt = Date.now();
        record.result = result;
        releaseBgRetentionHoldBestEffort(record);
        pruneTerminalBgWatchers();
      }
      return;
    }
    record.state = state;
    record.finishedAt = Date.now();
    record.result = result;
    record.nextDelayMs = 0;
    clearBgWatcherTimer(record.key);
    if (record.deliverySuppressed === true) {
      releaseBgRetentionHoldBestEffort(record);
    }
    queueBgDelivery(record);
    pruneTerminalBgWatchers();
  }

  function scheduleBgWatcher(record: BgWatcherRecord, delayMs = record.nextDelayMs, epoch = state.epoch): void {
    bgTimerTable.schedule(record, delayMs, epoch);
  }

  // The durable journal survives registry eviction/restart. Its status is
  // authoritative; an old result payload alone never establishes completion.
  async function journalBgStatus(cfg: NodeConfig, commandId: string, streamId?: string, commandSeq?: number): Promise<any> {
    if (!commandId) return { status: "unknown", error: "background record has no commandId" };
    let journal: any;
    try {
      journal = await callNode(cfg, "/command/status", { commandId, streamId, commandSeq }, BG_WATCHER_REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof NodeHttpError && [404, 410].includes(error.status)) return { status: "unknown", errorCode: error.body?.errorCode, error: "background registry and command journal no longer contain this operation" };
      throw error;
    }
    let result = journal.result;
    if (typeof result === "string") { try { result = JSON.parse(result); } catch { result = {}; } }
    const status = String(journal.status ?? "unknown");
    return {
      ...(result && typeof result === "object" ? result : {}),
      ...resultMetadata(journal, cfg.name),
      status: status === "succeeded" || status === "failed" ? "done" : status === "accepted" ? "running" : status,
      exitCode: journal.exitCode ?? result?.exitCode ?? null,
      error: journal.error ?? (status === "unknown" ? "command outcome is unknown; do not restart" : status === "failed" ? "background command failed" : undefined),
    };
  }

  function buildTerminalBgResult(nodeName: string, status: any) {
    const statusName = String(status.status ?? "unknown");
    const stdoutBytes = Number.isFinite(Number(status.stdoutBytes)) ? Number(status.stdoutBytes) : undefined;
    const stderrBytes = Number.isFinite(Number(status.stderrBytes)) ? Number(status.stderrBytes) : undefined;
    const normalized = bgStatusToExecResult(status);
    const terminalState: Exclude<BgWatcherState, "watching" | "lost" | "watcher_timeout"> =
      statusName === "canceled" ? "canceled" : statusName === "timed_out" ? "timed_out" : statusName === "killed" ? "killed" : "done";
    return {
      terminalState,
      result: {
        ...resultMetadata(status, nodeName),
        status: statusName,
        error: typeof status.error === "string" ? status.error : undefined,
        exitCode: status.exitCode === undefined ? null : status.exitCode,
        runningMs: Number.isFinite(Number(status.runningMs)) ? Number(status.runningMs) : undefined,
        stdout: typeof status.stdout === "string" ? status.stdout : undefined,
        stderr: typeof status.stderr === "string" ? status.stderr : undefined,
        stdoutHead: normalized.stdoutHead,
        stderrHead: normalized.stderrHead,
        stdoutBytes,
        stderrBytes,
        stdoutTextBytes: normalized.stdoutTextBytes,
        stderrTextBytes: normalized.stderrTextBytes,
        outputTruncated: normalized.truncated,
        tailTruncated: normalized.tailTruncated,
        stopReason: typeof status.stopReason === "string" ? status.stopReason : undefined,
      },
    };
  }

  async function pollBgWatcher(record: BgWatcherRecord, epoch: number): Promise<void> {
    try { assertSessionExecution(record.commandSessionId); } catch { return; }
    const pollKey = `${record.key}:${epoch}`;
    if ((epoch !== state.epoch || bgWatchers.get(record.key) !== record) || isTerminalBgWatcher(record) || record.trackingStopped || bgWatcherPolling.has(pollKey)) return;
    bgWatcherPolling.add(pollKey);
    try {
      if (Date.now() >= record.deadlineAt && !record.progress) {
        progress.notify(record, "watcher_timeout", { status: "watcher_timeout", error: "watcher observation deadline exceeded" });
      }
      progress.queue(record);
      const cfg = getNode(record.node);
      if (!cfg) {
        finishBgWatcher(record, "lost", { status: "lost", error: `node configuration not found: ${record.node}` });
        return;
      }
      let status: any;
      try {
        if (record.journalEpoch && (await callNode(cfg, "/health", {}, BG_WATCHER_REQUEST_TIMEOUT_MS)).journalEpoch !== record.journalEpoch) {
          finishBgWatcher(record, "unknown", { status: "unknown", error: "original Node journal epoch does not match" }); return;
        }
        try {
          status = await callNode(cfg, "/bg/status", { bgId: record.bgId }, BG_WATCHER_REQUEST_TIMEOUT_MS);
        } catch (error) {
          if (!(error instanceof NodeHttpError) || error.status !== 404) throw error;
          status = await journalBgStatus(cfg, record.commandId, record.executionStreamId, record.commandSeq);
        }
      } catch (error) {
        if ((epoch !== state.epoch || bgWatchers.get(record.key) !== record)) return;
        if (Date.now() >= record.deadlineAt) {
          finishBgWatcher(record, "watcher_timeout", { status: "watcher_timeout", error: String(error instanceof Error ? error.message : error) });
          return;
        }
        record.failureCount++;
        record.lastError = String(error instanceof Error ? error.message : error);
        record.nextDelayMs = Math.min(BG_WATCHER_MAX_DELAY_MS, BG_WATCHER_BASE_DELAY_MS * 2 ** Math.min(record.failureCount, 4));
        scheduleBgWatcher(record, record.nextDelayMs, epoch);
        return;
      }
      if ((epoch !== state.epoch || bgWatchers.get(record.key) !== record)) return;
      const statusName = String(status.status ?? "unknown");
      if (statusName === "unknown") {
        finishBgWatcher(record, "unknown", { status: "unknown", error: status.error ?? "background outcome is unknown; do not restart" });
        return;
      }
      const stdoutBytes = Number.isFinite(Number(status.stdoutBytes)) ? Number(status.stdoutBytes) : undefined;
      const stderrBytes = Number.isFinite(Number(status.stderrBytes)) ? Number(status.stderrBytes) : undefined;
      if (isTerminalBgStatus(statusName) && status.finalizing !== true && status.journalPending !== true) {
        if (status.stopReason === "lease_expired") record.deliverySuppressed = true;
        const { terminalState, result } = buildTerminalBgResult(cfg.name, status);
        finishBgWatcher(record, terminalState, result);
        return;
      }
      const progressed = record.lastStatus !== statusName || record.lastStdoutBytes !== stdoutBytes || record.lastStderrBytes !== stderrBytes;
      record.lastStatus = statusName;
      record.lastStdoutBytes = stdoutBytes;
      record.lastStderrBytes = stderrBytes;
      record.failureCount = 0;
      record.uncertainRetries = 0;
      record.unchangedPolls = progressed ? 0 : record.unchangedPolls + 1;
      record.state = "watching";
      record.nextDelayMs = record.progress ? BG_WATCHER_MAX_DELAY_MS : progressed
        ? BG_WATCHER_BASE_DELAY_MS
        : Math.min(BG_WATCHER_MAX_DELAY_MS, BG_WATCHER_BASE_DELAY_MS * 2 ** Math.min(record.unchangedPolls, 4));
      scheduleBgWatcher(record, record.nextDelayMs, epoch);
    } finally {
      bgWatcherPolling.delete(pollKey);
    }
  }

  function registerBgWatcher(cfg: NodeConfig, meta: NodeCommandMeta, result: any, command: string, cwd?: string, armTimer = true): BgWatcherRecord | undefined {
    assertNodeOutcomeKnown();
    const bgId = String(result?.bgId ?? "").trim();
    if (!bgId) return;
    const key = bgWatcherKey(cfg.name, bgId);
    const existing = bgWatchers.get(key);
    const lease = {
      retention: (result.retention === "auto" || result.retention === "manual" ? result.retention : existing?.retention ?? "manual") as "auto" | "manual",
      ownerId: typeof result.ownerId === "string" ? result.ownerId : existing?.ownerId,
    };
    if (existing) {
      Object.assign(existing, lease);
      if (!isTerminalBgWatcher(existing)) {
        if (armTimer) scheduleBgWatcher(existing, existing.nextDelayMs, state.epoch);
      }
      else queueBgDelivery(existing);
      return existing;
    }
    const now = Date.now();
    const startedAt = parseBgTimestamp(result.startedAt, now);
    const record: BgWatcherRecord = {
      key,
      node: cfg.name,
      bgId,
      ...lease,
      commandId: meta.commandId,
      commandSessionId: meta.commandSessionId,
      executionStreamId: meta.executionStreamId,
      commandSeq: meta.commandSeq,
      command,
      launchSignature: typeof result.launchSignature === "string" ? result.launchSignature : undefined,
      cwd: cwd ? String(cwd) : undefined,
      osPid: Number.isInteger(Number(result.osPid)) ? Number(result.osPid) : undefined,
      startedAt,
      deadlineAt: now + BG_WATCHER_HARD_DEADLINE_MS,
      state: "watching",
      notified: false,
      lastStatus: String(result.status ?? "running"),
      unchangedPolls: 0,
      failureCount: 0,
      nextDelayMs: BG_WATCHER_BASE_DELAY_MS,
    };
    bgWatchers.set(key, record);
    // armTimer=false lets node_exec own polling during its sync-wait window and
    // arm the watcher only when it backgrounds (or neutralize it on sync return),
    // so the timer-driven poll cannot race ahead and deliver a duplicate
    // node-bg-result for a command node_exec is about to return synchronously.
    if (armTimer) scheduleBgWatcher(record);
    return record;
  }

  function pendingBgStartKey(node: string, commandId: string): string {
    return `${node}\u0000${commandId}`;
  }

  function rememberPendingBgStart(cfg: NodeConfig, meta: NodeCommandMeta, command: string, cwd?: string): void {
    const key = pendingBgStartKey(cfg.name, meta.commandId);
    pendingBgStarts.set(key, {
      key,
      node: cfg.name,
      commandId: meta.commandId,
      commandSessionId: meta.commandSessionId,
      executionStreamId: meta.executionStreamId,
      commandSeq: meta.commandSeq,
      command,
      cwd,
      createdAt: Date.now(),
    });
  }

  function forgetPendingBgStart(cfg: NodeConfig, commandId: string): void {
    if (pendingBgStarts.delete(pendingBgStartKey(cfg.name, commandId))) {
      if (pendingBgStarts.size === 0 && state.recoveryTimer !== undefined) {
        clearTimeout(state.recoveryTimer);
        state.recoveryTimer = undefined;
        state.recoveryDelayMs = BG_WATCHER_BASE_DELAY_MS;
      }
    }
  }

  async function findBgByCommandId(cfg: NodeConfig, commandId: string): Promise<any | undefined> {
    const listing = await callNode(cfg, "/bg/list", {});
    const jobs = Array.isArray(listing?.jobs) ? listing.jobs : [];
    return jobs.find((job: any) => String(job?.commandId ?? "") === commandId);
  }

  function schedulePendingBgRecovery(epoch = state.epoch): void {
    if (state.recoveryTimer !== undefined || pendingBgStarts.size === 0) return;
    const delay = state.recoveryDelayMs;
    state.recoveryTimer = exitDirectGatewayContext(() =>
      exitToolStageContext(() =>
        setTimeout(() => {
          state.recoveryTimer = undefined;
          if (epoch !== state.epoch) return;
          void recoverPendingBgStarts(epoch);
        }, delay),
      ),
    );
    state.recoveryTimer.unref?.();
    state.recoveryDelayMs = Math.min(BG_WATCHER_MAX_DELAY_MS, state.recoveryDelayMs * 2);
  }

  async function recoverPendingBgStarts(epoch = state.epoch): Promise<void> {
    if (epoch !== state.epoch) return;
    for (const pending of [...pendingBgStarts.values()]) {
      if (epoch !== state.epoch) return;
      if (pendingBgStarts.get(pending.key) !== pending) continue;
      try { assertSessionExecution(pending.commandSessionId); } catch { continue; }
      const cfg = getNode(pending.node);
      if (!cfg) continue;
      try {
        const job = await findBgByCommandId(cfg, pending.commandId);
        if (epoch !== state.epoch || pendingBgStarts.get(pending.key) !== pending) continue;
        if (job?.bgId) {
          registerBgWatcher(cfg, {
            commandId: pending.commandId,
            commandSessionId: pending.commandSessionId,
            executionStreamId: pending.executionStreamId,
            commandSeq: pending.commandSeq,
          }, job, pending.command, pending.cwd);
          forgetPendingBgStart(cfg, pending.commandId);
          continue;
        }
        const recovered = await journalBgStatus(cfg, pending.commandId, pending.executionStreamId, pending.commandSeq);
        if (epoch !== state.epoch || pendingBgStarts.get(pending.key) !== pending) continue;
        const record = registerBgWatcher(cfg, {
          commandId: pending.commandId,
          commandSessionId: pending.commandSessionId,
          executionStreamId: pending.executionStreamId,
          commandSeq: pending.commandSeq,
        }, { ...recovered, bgId: recovered.bgId || `command:${pending.commandId}` }, pending.command, pending.cwd, false);
        if (record && !record.notified && !isTerminalBgWatcher(record)) {
          const status = String(recovered.status);
          if (status === "unknown") {
            finishBgWatcher(record, "unknown", recovered);
          } else if (isTerminalBgStatus(status)) {
            if (recovered.stopReason === "lease_expired") record.deliverySuppressed = true;
            const { terminalState, result } = buildTerminalBgResult(cfg.name, recovered);
            finishBgWatcher(record, terminalState, result);
          } else {
            scheduleBgWatcher(record, BG_WATCHER_BASE_DELAY_MS, epoch);
          }
        }
        forgetPendingBgStart(cfg, pending.commandId);
      } catch {
        // Keep the durable pending row for the next session_start/recovery pass.
      }
    }
    if (pendingBgStarts.size > 0) schedulePendingBgRecovery(epoch);
    else {
      if (state.recoveryTimer !== undefined) {
        clearTimeout(state.recoveryTimer);
        state.recoveryTimer = undefined;
      }
      state.recoveryDelayMs = BG_WATCHER_BASE_DELAY_MS;
    }
  }

  // Shared detached /bg/start launch for node_exec and node_bg. Every start
  // goes through the same four launch guards:
  //   1. pre-persist a pending-start row so a crash or lost response stays
  //      recoverable across reloads;
  //   2. on a lost HTTP response, reconcile by commandId via /bg/list instead
  //      of re-launching (shell commands are at-most-once);
  //   3. an errored start did not start a job (the node-agent finished its
  //      journal row as failed at start time) — forget the pending row and
  //      surface the error;
  //   4. a bgId-less start cannot be watched — arm pending-start recovery and
  //      surface the error.
  // Returns the start snapshot with a guaranteed non-empty bgId; throws otherwise.
  async function startDetachedBg(
    cfg: NodeConfig,
    meta: NodeCommandMeta,
    command: string | undefined,
    cwd: string | undefined,
    timeout: number | undefined,
    options: {
      program?: string;
      args?: string[];
      env?: Record<string, string>;
      stdin?: boolean;
      stdinData?: string;
      sessionId?: string;
      retention?: string;
      ownerId?: string;
      sourceEncoding?: string;
      shellProfile?: string;
      mutationLane?: string;
      queueWaitMs?: number;
      leaseHoldMs?: number;
      httpTimeoutMs?: number;
    } = {},
  ): Promise<any> {
    const { httpTimeoutMs, ...wireOptions } = options;
    rememberPendingBgStart(cfg, meta, command ?? [options.program, ...(options.args ?? [])].join(" "), cwd);
    let start: any;
    try {
      start = await callNode(cfg, "/bg/start", {
        commandId: meta.commandId,
        commandSessionId: meta.commandSessionId,
        streamId: meta.executionStreamId,
        commandSeq: meta.commandSeq,
        command,
        cwd,
        timeout,
        ...wireOptions,
      }, httpTimeoutMs ?? 60_000);
    } catch (error) {
      assertNodeOutcomeKnown();
      const definitePreLaunchFailure =
        isDeterministicQueueReject(error) ||
        (error instanceof NodeHttpError && (
          (error.status >= 400 && error.status < 500 && !(
            error.status === 409 &&
            ["accepted", "running", "unknown"].includes(String(error.body?.existing?.status ?? ""))
          )) ||
          (error.status === 503 && error.body?.errorCode === "bg_journal_unavailable")
        )) ||
        (error instanceof NodeTransportError && (
          error.kind === "tls_error" ||
          (error.kind === "caller_aborted" && !error.dispatched)
        ));
      if (definitePreLaunchFailure) {
        forgetPendingBgStart(cfg, meta.commandId);
        throw error;
      }
      // A lost HTTP response may mean the detached process already
      // launched. Reconcile by commandId/list; never issue /bg/start a
      // second time because shell commands are at-most-once.
      const recovered = await findBgByCommandId(cfg, meta.commandId).catch(() => undefined);
      if (recovered?.bgId) return recovered;
      if (isSubagentSessionId(meta.commandSessionId)) forgetPendingBgStart(cfg, meta.commandId);
      else schedulePendingBgRecovery();
      throw error;
    }
    if (start?.error) {
      forgetPendingBgStart(cfg, meta.commandId);
      throw new Error(String(start.error));
    }
    const bgId = String(start?.bgId ?? "").trim();
    if (!bgId) {
      if (isSubagentSessionId(meta.commandSessionId)) forgetPendingBgStart(cfg, meta.commandId);
      else schedulePendingBgRecovery();
      throw new Error(`/bg/start on "${cfg.name}" did not return a bgId`);
    }
    return start;
  }

  function wakeBgWatcher(node: string, bgId: string): void {
    const record = bgWatchers.get(bgWatcherKey(node, bgId));
    if (!record || isTerminalBgWatcher(record)) return;
    record.unchangedPolls = 0;
    record.nextDelayMs = 0;
    clearBgWatcherTimer(record.key);
    scheduleBgWatcher(record, 0, state.epoch);
  }

  function suppressBgDelivery(node: string, bgId: string): BgWatcherRecord | undefined {
    const record = bgWatchers.get(bgWatcherKey(node, bgId));
    if (!record) return undefined;
    if (record.notified) return record;
    // Mark suppression before asking the node to kill the process. If the
    // process exits in that tiny window, recovery still cannot emit a stale
    // node-bg-result.
    record.deliverySuppressed = true;
    record.cancelRequestedAt = Date.now();
    record.lastError = undefined;
    clearBgWatcherTimer(record.key);
    scheduleBgWatcher(record, 0, state.epoch);
    return record;
  }

  // Neutralize a watcher that node_exec already reported synchronously: mark it
  // terminal + notified so neither the timer-driven poll nor recovery can later
  // deliver a duplicate node-bg-result for the same command. Used only on the
  // sync-return path of node_exec (command finished within the wait budget).
  function neutralizeBgWatcher(node: string, bgId: string, ownerEpoch: number, status?: any): void {
    if (!bgId) return;
    // A node_exec call can outlive session_shutdown/reload. Its late synchronous
    // result must not mark a watcher notified after the new session has
    // taken ownership; recovery must remain responsible for delivery.
    if (ownerEpoch !== state.epoch) return;
    const record = bgWatchers.get(bgWatcherKey(node, bgId));
    if (!record) return;
    const statusName = String(status?.status ?? "done");
    record.state = statusName === "canceled" ? "canceled" : statusName === "timed_out" ? "timed_out" : statusName === "killed" ? "killed" : "done";
    record.finishedAt = record.finishedAt ?? Date.now();
    record.notified = true;
    record.nextDelayMs = 0;
    record.lastError = undefined;
    Object.assign(record, bgReceipt(record));
    bgDeliveryQueued.delete(record.key);
    clearBgWatcherTimer(record.key);
    pruneTerminalBgWatchers();
  }

  function recoverBgWatchers(): void {
    for (const [key, record] of bgWatchers) {
      if (isSubagentSessionId(record.commandSessionId) || record.commandSessionId.startsWith("mcp:")) {
        bgWatchers.delete(key);
        bgTimerTable.clear(key);
      }
    }
    for (const [key, pending] of pendingBgStarts) {
      if (isSubagentSessionId(pending.commandSessionId) || pending.commandSessionId.startsWith("mcp:")) {
        pendingBgStarts.delete(key);
      }
    }
    for (const record of bgWatchers.values()) {
      if (isTerminalBgWatcher(record)) {
        queueBgDelivery(record);
      } else {
        if (Date.now() >= record.deadlineAt && !record.progress) progress.notify(record, "watcher_timeout", { status: "watcher_timeout" });
        progress.queue(record);
        record.nextDelayMs = BG_WATCHER_BASE_DELAY_MS;
        scheduleBgWatcher(record, 0, state.epoch);
      }
    }
    void recoverPendingBgStarts();
  }

  function normalizeCommandPart(value: unknown): string {
    return String(value ?? "").trim();
  }

  function findActiveDuplicateBgWatcher(node: string, commandSessionId: string, command: string, cwd?: string, signature?: string, legacyCompatible = false): BgWatcherRecord | undefined {
    const normalizedCommand = normalizeCommandPart(command);
    const normalizedCwd = normalizeCommandPart(cwd);
    for (const record of bgWatchers.values()) {
      if (record.state !== "watching") continue;
      if (record.node !== node || record.commandSessionId !== commandSessionId) continue;
      if (signature !== undefined && record.launchSignature !== signature && !(legacyCompatible && record.launchSignature === undefined)) continue;
      if (normalizeCommandPart(record.command) !== normalizedCommand) continue;
      if (normalizeCommandPart(record.cwd) !== normalizedCwd) continue;
      return record;
    }
    return undefined;
  }

  return {
    setTracking(node: string, bgId: string, stopped: boolean) {
      const row = bgWatchers.get(bgWatcherKey(node, bgId));
      if (!row) return false;
      row.trackingStopped = stopped;
      if (!stopped && !row.notified && !row.deliverySuppressed) row.retentionHoldReleased = false;
      clearBgWatcherTimer(row.key);
      if (!stopped) { progress.queue(row); if (isTerminalBgWatcher(row)) queueBgDelivery(row); else scheduleBgWatcher(row, 0); }
      return true;
    },
    clearSession(sessionId: string) {
      for (const [key, record] of bgWatchers) {
        if (record.commandSessionId === sessionId) {
          bgWatchers.delete(key);
          bgTimerTable.clear(key);
        }
      }
      for (const [key, row] of pendingBgStarts) {
        if (row.commandSessionId === sessionId) {
          pendingBgStarts.delete(key);
        }
      }
      if (pendingBgStarts.size === 0 && state.recoveryTimer !== undefined) {
        clearTimeout(state.recoveryTimer);
        state.recoveryTimer = undefined;
        state.recoveryDelayMs = BG_WATCHER_BASE_DELAY_MS;
      }
    },
    hasActiveForSession(sessionId: string): boolean {
      for (const record of bgWatchers.values()) {
        if (record.commandSessionId !== sessionId) continue;
        if (!record.notified && !record.deliverySuppressed && !record.trackingStopped) {
          return true;
        }
      }
      for (const row of pendingBgStarts.values()) {
        if (row.commandSessionId === sessionId) return true;
      }
      return false;
    },
    register: registerBgWatcher,
    schedule: scheduleBgWatcher,
    poll: pollBgWatcher,
    recover: recoverBgWatchers,
    reset: resetBgWatcherRuntime,
    startDetached: startDetachedBg,
    forgetPendingStart: forgetPendingBgStart,
    findDuplicate: findActiveDuplicateBgWatcher,
    suppressDelivery: suppressBgDelivery,
    neutralize: neutralizeBgWatcher,
    wake: wakeBgWatcher,
    get: (node: string, bgId: string) => bgWatchers.get(bgWatcherKey(node, bgId)),
    epoch: () => state.epoch,
    snapshot: () => ({ epoch: state.epoch, timers: bgWatcherTimers.size, deliveryQueued: bgDeliveryQueued.size }),
    seedForTest(record?: BgWatcherRecord) {
      bgWatchers.clear(); pendingBgStarts.clear();
      if (record) bgWatchers.set(record.key, record);
    },
    clearForTest() { resetBgWatcherRuntime(); bgWatchers.clear(); pendingBgStarts.clear(); },
  };
}
