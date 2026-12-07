import { toolInvocations } from "../../brain/tool-invocations.ts";
import { bgRetentionHoldId, createBackgroundWatchers } from "./background.ts";
import { createDelivery, watcherDeliveryId } from "./delivery.ts";
import type { BgWatcherRecord, WatcherDependencies } from "./types.ts";
import type { CommittedStage } from "../../brain/stage-store.ts";

/** One instance per gateway module, shared by all its Pi sessions. */
export function createWatchers(deps: WatcherDependencies) {
  const delivery = createDelivery();
  const bg = createBackgroundWatchers(deps, delivery);
  return {
    bg,
    attach: delivery.attach,
    detach: delivery.detach,
    hasSessions: delivery.hasSessions,
    reset() { bg.reset(); delivery.clearRetries(); },
    recover() { bg.recover(); },
    /** Rebuild obligations from confirmed facts; never resubmit a business request. */
    async restoreConfirmed(
      sessionId: string,
      stages: readonly CommittedStage[],
      opts?: { beforeSchedule?: (activeHoldIds: ReadonlySet<string>) => Promise<void> },
    ) {
      bg.clearSession(sessionId);
      const own = stages.filter(({ stage }) => stage.sessionId === sessionId && stage.branchId === "main");
      const invocations = toolInvocations(own);
      const requestCalls = new Map(invocations.flatMap(call => call.requests.map(request => [request.stage.stageId, call] as const)));
      const deliveries = new Set<string>();
      const progress = new Map<string, any>();
      const legacyProgress = new Set<string>();
      const stopped = new Map<string, boolean>();
      const suppressedBg = new Set<string>();
      for (const { stage } of own) {
        const p = stage.payload as any;
        if (stage.kind === "tool_result" && p?.details?.deliverySuppressed && p.details.bgId) suppressedBg.add(`${p.details.node}\0${p.details.bgId}`);
        const message = stage.kind === "queued_input" ? p?.message : stage.kind === "external_event" ? p : undefined;
        if (typeof message?.details?.deliveryId === "string") {
          const d = message.details;
          if (message.customType !== "node-watcher-progress" && ["unknown", "lost", "watcher_timeout"].includes(d.state ?? d.result?.status)) {
            if (d.bgId) legacyProgress.add(`${d.node}\0${d.bgId}`);
          } else deliveries.add(d.deliveryId);
        }
        if (message?.customType === "node-watcher-progress") {
          const d = message.details;
          if (d.bgId) progress.set(`${d.node}\0${d.bgId}`, { deliveryId: d.deliveryId, deliveryTimestamp: d.deliveryTimestamp, state: d.state, result: d.result, notified: true });
        }
        if (stage.kind === "context_change" && p?.action === "watcher_tracking" && p.target?.kind === "bg") {
          stopped.set(`${p.target.node}\0${p.target.bgId}`, p.stopped === true);
        }
      }
      for (const { stage } of own) {
        const p = stage.payload as any;
        if (stage.kind !== "node_request") continue;
        const body = JSON.parse(p.serializedBody);
        if (p.pathname === "/job/cancel" && (requestCalls.get(stage.stageId)?.input as any)?.action === "cancel" && body.jobId) suppressedBg.add(`${p.node}\0${body.jobId}`);
      }
      const seen = new Set<string>();
      const activeHoldIds = new Set<string>();
      const toSchedule: BgWatcherRecord[] = [];
      for (const { stage } of own) {
        const p = stage.payload as any;
        if (stage.kind !== "node_request" || p?.pathname !== "/bg/start") continue;
        const body = JSON.parse(p.serializedBody);
        const identity = `${p.node}\0${body.commandId}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        const details = (requestCalls.get(stage.stageId)?.result?.stage.payload as any)?.details;
        if (details && details.backgrounded !== true) continue;
        const cfg = deps.getNode(p.node);
        if (!cfg || cfg.url.replace(/\/$/, "") !== p.targetUrl.replace(/\/$/, "")) continue;
        // Register the observation obligation before network awaits. A partition
        // during takeover must not drop the only watcher until another restart.
        const meta = { commandId: body.commandId ?? p.toolCallId, commandSessionId: sessionId, executionStreamId: body.streamId ?? `node:${cfg.name}`, commandSeq: body.commandSeq ?? 0 };
        const bgRow = bg.register(cfg, meta, { bgId: details?.bgId ?? `command:${body.commandId}`, status: "running", retention: body.retention ?? "manual", ownerId: body.ownerId }, body.command ?? [body.program,...(body.args??[])].join(" "), body.cwd, false);
        if (!bgRow) continue;
        bgRow.progress = progress.get(bgRow.key);
        bgRow.journalEpoch = p.journalEpoch;
        bgRow.trackingStopped = stopped.get(bgRow.key) ?? false;
        bgRow.legacyProgressTerminalId = legacyProgress.has(bgRow.key);
        bgRow.notified = deliveries.has(watcherDeliveryId("node-bg-result", sessionId, bgRow.key, bgRow.legacyProgressTerminalId ? "terminal-v2" : undefined));
        bgRow.deliverySuppressed = details?.deliverySuppressed === true || suppressedBg.has(`${cfg.name}\0${bgRow.bgId}`);
        if (!bgRow.notified && !bgRow.deliverySuppressed && !bgRow.trackingStopped) {
          activeHoldIds.add(bgRetentionHoldId(bgRow.node, bgRow.bgId));
          toSchedule.push(bgRow);
        }
      }
      if (opts?.beforeSchedule) {
        await opts.beforeSchedule(activeHoldIds);
      }
      for (const bgRow of toSchedule) {
        bg.schedule(bgRow, 0);
      }
    },
    snapshot() {
      const b = bg.snapshot();
      return { bgEpoch: b.epoch, bgTimers: b.timers, bgDeliveryQueued: b.deliveryQueued };
    },
    /** Compatibility hooks for existing lifecycle tests. */
    seedForTest(bgRecord?: BgWatcherRecord) {
      bg.seedForTest(bgRecord);
    },
    clearForTest() { bg.clearForTest(); delivery.clearRetries(); },
  };
}
