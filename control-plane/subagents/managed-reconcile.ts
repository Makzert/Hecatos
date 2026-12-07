import { READONLY_OBSERVATION_PATHS } from "../brain/managed-runtime.ts";
import { recoveryOperations } from "../brain/recovery-actions.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import type { CommittedStage } from "../brain/stage-store.ts";
import { toolInvocations } from "../brain/tool-invocations.ts";
import type { BrainRecoveryView, BrainStageStore } from "../brain/http-stage-store.ts";
import {
  callNodeBestEffortCancel,
  callNodeHostReconcileProbe,
  NodeHttpError,
  type NodeConfig,
} from "../gateway/node-client.ts";
import { getNode } from "../gateway/nodes-config.ts";
import { resultMetadata } from "../gateway/result-envelope.ts";
import {
  purgeSettledGatewaySession,
  restoreManagedGatewayReservations,
} from "../node-gateway.ts";
import { countExecutedToolTurns, extractSubagentOutput } from "./gate.ts";
import {
  deterministicSubagentSessionId,
  MAX_TASKS_PER_CALL,
  type ManagedSubagentConfigMeta,
  type SubagentTaskOutcome,
  type SubagentTerminalStatus,
  type SubagentUnresolvedOperationSummary,
} from "./types.ts";
import { formatSubagentBatchEnvelope, truncateUtf8 } from "./utf8.ts";

const TERMINAL_COMMAND_STATUSES = new Set([
  "succeeded",
  "failed",
  "done",
  "error",
  "canceled",
  "timed_out",
  "killed",
]);

function resolveOperationNodeConfig(payload: Record<string, any>): NodeConfig | undefined {
  if (typeof payload?.node !== "string" || !payload.node) return undefined;
  const cfg = getNode(payload.node);
  if (!cfg) return undefined;
  if (
    typeof payload.targetUrl === "string" &&
    cfg.url.replace(/\/$/, "") !== payload.targetUrl.replace(/\/$/, "")
  ) {
    return undefined;
  }
  return cfg;
}

export function isReadonlyObservationRequest(payload: Record<string, any>, body: Record<string, any>): boolean {
  const pathname = payload?.pathname;
  if (typeof pathname !== "string") return false;
  if (body?.commandSeq !== undefined) return false;
  return READONLY_OBSERVATION_PATHS.has(pathname);
}

/**
 * Close unfinished call_only invocations (requests.length === 0 && !result) on the session's
 * single StageCoordinator using the CAS-checked beforeDispatchCancel contract.
 */
export async function closeCallOnlySubagentInvocations(
  sessionId: string,
  coordinator: StageCoordinator,
  getStages: () => Promise<readonly CommittedStage[]> | readonly CommittedStage[],
): Promise<void> {
  const stages = await getStages();
  const own = stages.filter(({ stage }) => stage.sessionId === sessionId && stage.branchId === "main");
  for (const call of toolInvocations(own)) {
    if (call.result || call.requests.length > 0) continue;
    const operationRef = call.validation?.stage.stageId ?? call.id;
    const message = {
      role: "toolResult",
      toolCallId: call.toolCallId,
      callInstanceId: call.id,
      toolName: call.toolName ?? "unknown",
      content: [{ type: "text", text: "Subagent closed before remote dispatch; no Node request was sent." }],
      details: {
        operationRef,
        toolCallId: call.toolCallId,
        decision: "cancel",
        dispatchState: "not_dispatched",
        interrupted: true,
      },
      isError: true,
      timestamp: Date.now(),
    };
    await coordinator.commit(
      sessionId,
      "main",
      "tool_result",
      message,
      message,
      `${sessionId}:close-call-only:${call.id}`,
    );
  }
}

export function collectUnresolvedSubagentSummaries(
  sessionId: string,
  stages: readonly CommittedStage[],
): {
  remainingOps: ReturnType<typeof recoveryOperations>;
  summaries: SubagentUnresolvedOperationSummary[];
  hasUnresolved: boolean;
} {
  const remainingOps = recoveryOperations(stages, sessionId);
  const summaries: SubagentUnresolvedOperationSummary[] = remainingOps.map((op) => ({
    operationRef: op.operationRef,
    node: op.node,
    pathname: op.pathname,
    ...(op.toolName ? { toolName: op.toolName } : {}),
  }));
  return {
    remainingOps,
    summaries,
    hasUnresolved: remainingOps.length > 0,
  };
}

/**
 * Model-free fast reconciliation of in-flight subagent node_requests on retirement/takeover.
 * Strictly obeys At-Most-Once (R-05):
 * - Read-only observation / download requests without commandSeq are closed cleanly.
 * - Mutating requests with commandSeq are ONLY closed when journalEpoch matches AND /command/status
 *   returns a confirmed terminal receipt. 404 not_found NEVER releases a mutating commandSeq slot!
 * - /bg/start requests send best-effort /job/cancel first and commit backgrounded: false when terminal.
 * - Composite /transfer/ calls verify all dispatched commandSeq slots are terminal AND check transfer_plan
 *   completeness so partial multi-file transfers commit isError: true (never falsely succeeded).
 */
export async function tryFastReconcileSubagentOperations(
  sessionId: string,
  coordinator: StageCoordinator,
  getStages: () => Promise<readonly CommittedStage[]> | readonly CommittedStage[],
): Promise<void> {
  const stages = await getStages();
  const own = stages.filter(({ stage }) => stage.sessionId === sessionId && stage.branchId === "main");
  const unfinished = toolInvocations(own).filter((call) => call.requests.length > 0 && !call.result);

  for (const call of unfinished) {
    const parsedReqs: Array<{ stage: CommittedStage["stage"]; payload: Record<string, any>; body: Record<string, any> }> = [];
    let malformed = false;
    for (const { stage } of call.requests) {
      const payload = stage.payload as Record<string, any>;
      if (!payload || typeof payload.serializedBody !== "string" || typeof payload.pathname !== "string") {
        malformed = true;
        break;
      }
      try {
        const body = JSON.parse(payload.serializedBody);
        parsedReqs.push({ stage, payload, body: body && typeof body === "object" ? body : {} });
      } catch {
        malformed = true;
        break;
      }
    }
    if (malformed || parsedReqs.length === 0) continue;

    const mutatingReqs = parsedReqs.filter((r) => !isReadonlyObservationRequest(r.payload, r.body));

    // 1. Pure read-only / download steps (zero commandSeq, zero remote write side effects)
    if (mutatingReqs.length === 0) {
      const message = {
        role: "toolResult",
        toolCallId: call.toolCallId,
        callInstanceId: call.id,
        toolName: call.toolName ?? "unknown",
        content: [{ type: "text", text: "Read-only observation interrupted when subagent closed." }],
        details: { interrupted: true, readonlyObservationClosed: true },
        isError: true,
        timestamp: Date.now(),
      };
      await coordinator.commit(
        sessionId,
        "main",
        "tool_result",
        message,
        message,
        `${sessionId}:fast-reconcile:${call.id}`,
      );
      continue;
    }

    const isTransferCall = mutatingReqs.some(
      (r) => r.payload.pathname.startsWith("/transfer/") || r.payload.pathname.startsWith("/upload/"),
    );

    // 2. Single /bg/start mutating request
    if (!isTransferCall && mutatingReqs.length === 1 && mutatingReqs[0].payload.pathname === "/bg/start") {
      const { stage, payload, body } = mutatingReqs[0];
      if (typeof body.commandId !== "string" || !body.commandId) continue;
      const cfg = resolveOperationNodeConfig(payload);
      if (!cfg) continue;

      await callNodeBestEffortCancel(cfg, { commandId: body.commandId }, 3_000).catch(() => {});

      const health = await callNodeHostReconcileProbe(cfg, "/health", {}, 3_000).catch(() => undefined);
      if (!health || !payload.journalEpoch || health.journalEpoch !== payload.journalEpoch) {
        continue;
      }

      let cmdStatus: any;
      for (let poll = 0; poll < 6; poll++) {
        try {
          cmdStatus = await callNodeHostReconcileProbe(
            cfg,
            "/command/status",
            {
              commandId: body.commandId,
              streamId: body.streamId,
              commandSeq: body.commandSeq,
            },
            3_000,
          );
        } catch (err) {
          if (err instanceof NodeHttpError && [404, 410].includes(err.status)) {
            // At-Most-Once: never release slot on 404 not_found!
            cmdStatus = undefined;
            break;
          }
          cmdStatus = undefined;
          break;
        }
        if (!cmdStatus || TERMINAL_COMMAND_STATUSES.has(String(cmdStatus.status)) || cmdStatus.status === "unknown") {
          break;
        }
        if (poll < 5) await new Promise((resolve) => setTimeout(resolve, 60));
      }

      if (
        !cmdStatus ||
        !TERMINAL_COMMAND_STATUSES.has(String(cmdStatus.status)) ||
        (cmdStatus.journalEpoch !== undefined && cmdStatus.journalEpoch !== payload.journalEpoch)
      ) {
        continue;
      }

      const statusStr = String(cmdStatus.status);
      const isErr = ["failed", "error", "canceled", "timed_out", "killed"].includes(statusStr);
      const message = {
        role: "toolResult",
        toolCallId: call.toolCallId,
        callInstanceId: call.id,
        toolName: call.toolName ?? "node_exec",
        content: [{ type: "text", text: JSON.stringify({ status: statusStr, ...resultMetadata(cmdStatus, cfg.name) }) }],
        details: {
          node: cfg.name,
          operationRef: stage.stageId,
          ...resultMetadata(cmdStatus, cfg.name),
          status: statusStr,
          backgrounded: false,
          fastReconciled: true,
        },
        isError: isErr,
        timestamp: Date.now(),
      };
      await coordinator.commit(
        sessionId,
        "main",
        "tool_result",
        message,
        message,
        `${sessionId}:fast-reconcile:${call.id}`,
      );
      continue;
    }

    // 3. Single mutating command (/write, /edit, /fs/rm|mv|cp, /exec, /session/exec, etc.)
    if (!isTransferCall && mutatingReqs.length === 1 && typeof mutatingReqs[0].body.commandId === "string") {
      const { stage, payload, body } = mutatingReqs[0];
      const cfg = resolveOperationNodeConfig(payload);
      if (!cfg) continue;

      const health = await callNodeHostReconcileProbe(cfg, "/health", {}, 3_000).catch(() => undefined);
      if (!health || !payload.journalEpoch || health.journalEpoch !== payload.journalEpoch) {
        continue;
      }

      let cmdStatus: any;
      try {
        cmdStatus = await callNodeHostReconcileProbe(
          cfg,
          "/command/status",
          {
            commandId: body.commandId,
            streamId: body.streamId,
            commandSeq: body.commandSeq,
          },
          3_000,
        );
      } catch {
        // 404 not_found / 410 / transport error: preserve unresolved fence!
        continue;
      }

      if (
        !cmdStatus ||
        !TERMINAL_COMMAND_STATUSES.has(String(cmdStatus.status)) ||
        (cmdStatus.journalEpoch !== undefined && cmdStatus.journalEpoch !== payload.journalEpoch)
      ) {
        continue;
      }

      const statusStr = String(cmdStatus.status);
      const isErr = ["failed", "error", "canceled", "timed_out", "killed"].includes(statusStr);
      const message = {
        role: "toolResult",
        toolCallId: call.toolCallId,
        callInstanceId: call.id,
        toolName: call.toolName ?? "unknown",
        content: [{ type: "text", text: JSON.stringify({ status: statusStr, ...resultMetadata(cmdStatus, cfg.name) }) }],
        details: {
          node: cfg.name,
          operationRef: stage.stageId,
          ...resultMetadata(cmdStatus, cfg.name),
          status: statusStr,
          fastReconciled: true,
        },
        isError: isErr,
        timestamp: Date.now(),
      };
      await coordinator.commit(
        sessionId,
        "main",
        "tool_result",
        message,
        message,
        `${sessionId}:fast-reconcile:${call.id}`,
      );
      continue;
    }

    // 4. Composite transfer calls containing /transfer/upload/* steps
    if (isTransferCall) {
      const cmdReqs = mutatingReqs.filter(
        (r) => typeof r.body.commandId === "string" && Number.isSafeInteger(r.body.commandSeq),
      );
      const uploadReqs = mutatingReqs.filter((r) => r.payload.pathname.includes("/upload/"));
      if (cmdReqs.length === 0 || uploadReqs.some((r) => !r.body.commandId && !r.body.uploadId)) {
        continue;
      }

      const uniqueCommands = new Map<string, (typeof cmdReqs)[number]>();
      for (const r of cmdReqs) {
        uniqueCommands.set(`${r.payload.node}\0${r.body.commandId}`, r);
      }

      let allConfirmedTerminal = true;
      let anyFailed = false;
      const commandTerminalStatus = new Map<string, string>();

      for (const r of uniqueCommands.values()) {
        const cfg = resolveOperationNodeConfig(r.payload);
        if (!cfg) {
          allConfirmedTerminal = false;
          break;
        }
        const health = await callNodeHostReconcileProbe(cfg, "/health", {}, 3_000).catch(() => undefined);
        if (!health || !r.payload.journalEpoch || health.journalEpoch !== r.payload.journalEpoch) {
          allConfirmedTerminal = false;
          break;
        }
        const knownUploadId =
          r.body.uploadId ??
          uploadReqs.find((u) => u.payload.node === r.payload.node && typeof u.body.uploadId === "string")?.body
            .uploadId;
        if (typeof knownUploadId === "string" && knownUploadId) {
          await callNodeHostReconcileProbe(cfg, "/transfer/upload/status", { uploadId: knownUploadId }, 3_000).catch(
            () => undefined,
          );
        }

        let cmdStatus: any;
        try {
          cmdStatus = await callNodeHostReconcileProbe(
            cfg,
            "/command/status",
            {
              commandId: r.body.commandId,
              streamId: r.body.streamId,
              commandSeq: r.body.commandSeq,
            },
            3_000,
          );
        } catch {
          allConfirmedTerminal = false;
          break;
        }
        if (
          !cmdStatus ||
          !TERMINAL_COMMAND_STATUSES.has(String(cmdStatus.status)) ||
          (cmdStatus.journalEpoch !== undefined && cmdStatus.journalEpoch !== r.payload.journalEpoch)
        ) {
          allConfirmedTerminal = false;
          break;
        }
        const st = String(cmdStatus.status);
        commandTerminalStatus.set(String(r.body.commandId), st);
        if (["failed", "error", "canceled", "timed_out", "killed"].includes(st)) {
          anyFailed = true;
        }
      }

      if (allConfirmedTerminal) {
        const transferPlanStage = own.find(({ stage }) => {
          if (stage.kind !== "context_change") return false;
          const p = stage.payload as Record<string, any>;
          if (p?.action !== "transfer_plan") return false;
          return p.callInstanceId ? p.callInstanceId === call.id : p.toolCallId === call.toolCallId;
        });
        const plannedFiles: Array<{ subId?: string }> | undefined = Array.isArray(
          (transferPlanStage?.stage.payload as any)?.files,
        )
          ? (transferPlanStage!.stage.payload as any).files
          : undefined;
        const committedCommandIds = new Set(
          mutatingReqs
            .filter(
              (r) =>
                ["/transfer/upload/commit", "/transfer/upload/finish", "/upload/commit"].includes(r.payload.pathname) &&
                typeof r.body.commandId === "string",
            )
            .map((r) => String(r.body.commandId)),
        );

        const isCompleteSuccess =
          !anyFailed &&
          (plannedFiles
            ? plannedFiles.length > 0 &&
              plannedFiles.every(
                (f) =>
                  typeof f?.subId === "string" &&
                  committedCommandIds.has(f.subId) &&
                  ["succeeded", "done"].includes(commandTerminalStatus.get(f.subId) ?? ""),
              )
            : uniqueCommands.size > 0 &&
              [...uniqueCommands.values()].every(
                (r) =>
                  committedCommandIds.has(String(r.body.commandId)) &&
                  ["succeeded", "done"].includes(commandTerminalStatus.get(String(r.body.commandId)) ?? ""),
              ));

        const message = {
          role: "toolResult",
          toolCallId: call.toolCallId,
          callInstanceId: call.id,
          toolName: call.toolName ?? "node_transfer",
          content: [
            {
              type: "text",
              text: isCompleteSuccess
                ? "Transfer steps confirmed terminal."
                : "Interrupted or partial transfer; dispatched steps confirmed terminal.",
            },
          ],
          details: {
            fastReconciled: true,
            status: isCompleteSuccess ? "succeeded" : anyFailed ? "failed" : "interrupted",
            ...(isCompleteSuccess ? {} : { partialTransfer: true }),
          },
          isError: !isCompleteSuccess,
          timestamp: Date.now(),
        };
        await coordinator.commit(
          sessionId,
          "main",
          "tool_result",
          message,
          message,
          `${sessionId}:fast-reconcile:${call.id}`,
        );
      }
    }
  }
}

/**
 * Reconcile a non-retired subagent session during Brain leader takeover without
 * instantiating an AgentSession or waking an LLM.
 */
export async function reconcileSubagentOnTakeover(
  view: BrainRecoveryView,
  store: BrainStageStore,
  ownerToken: string,
  activationId: string | undefined,
): Promise<void> {
  const sessionId = view.sessionId;
  const coordinator = new StageCoordinator(store, ownerToken);
  coordinator.seedHead(sessionId, view.branchId, view.history.head);

  if (
    view.queue.steer.some((item) => item.message.role === "user") ||
    view.queue.followUp.some((item) => item.message.role === "user")
  ) {
    await coordinator.clearQueuedUserMessages(sessionId, "main", `${sessionId}:takeover-clear-queue`);
  }

  await closeCallOnlySubagentInvocations(sessionId, coordinator, () => coordinator.readStages(sessionId, "main"));
  await tryFastReconcileSubagentOperations(sessionId, coordinator, () => coordinator.readStages(sessionId, "main"));

  const latestStages = await coordinator.readStages(sessionId, "main");
  const latestHistory = await coordinator.readHistory(sessionId, "main");
  const unresolvedInfo = collectUnresolvedSubagentSummaries(sessionId, latestStages);

  const priorMeta = (view.config?.subagent ?? {}) as Partial<ManagedSubagentConfigMeta>;
  const output = extractSubagentOutput(latestHistory.entries);
  const turnsUsed = countExecutedToolTurns(latestHistory.entries, priorMeta.maxTurns);
  const lastAssistant = [...(latestHistory.entries as any[])].reverse().find((m: any) => {
    const msg = m?.type === "message" ? m.message : m;
    return msg?.role === "assistant";
  });
  const unwrappedLastAsst = lastAssistant?.type === "message" ? lastAssistant.message : lastAssistant;

  if (!unresolvedInfo.hasUnresolved) {
    const terminalStatus: SubagentTerminalStatus =
      priorMeta.terminalStatus && priorMeta.terminalStatus !== "unknown_outcome"
        ? priorMeta.terminalStatus
        : unwrappedLastAsst?.stopReason === "error"
          ? "failed"
          : "interrupted";
    const summaryText = truncateUtf8(output || priorMeta.summary || "Retired during Brain leader takeover", 512).text;
    const nextConfig = JSON.parse(
      JSON.stringify({
        ...view.config,
        subagent: {
          ...priorMeta,
          state: "retired",
          closing: true,
          terminalStatus,
          summary: summaryText,
          completedAt: priorMeta.completedAt ?? Date.now(),
          turnsUsed,
        },
      }),
    );
    await coordinator.commit(
      sessionId,
      "main",
      "context_change",
      { action: "set_config", config: nextConfig },
      undefined,
      `${sessionId}:takeover-retire-config`,
    );
    purgeSettledGatewaySession(sessionId);
    return;
  }

  const unresolvedSummaries = unresolvedInfo.summaries;

  if (priorMeta.state !== "unresolved") {
    const nextConfig = JSON.parse(
      JSON.stringify({
        ...view.config,
        subagent: {
          ...priorMeta,
          state: "unresolved",
          closing: true,
          terminalStatus: "unknown_outcome",
          summary: truncateUtf8(
            `Unresolved operations after failover: ${unresolvedSummaries.map((u) => `${u.node}:${u.pathname}`).join(", ")}`,
            512,
          ).text,
          completedAt: Date.now(),
          turnsUsed,
          unresolvedOperations: unresolvedSummaries,
        },
      }),
    );
    await coordinator.commit(
      sessionId,
      "main",
      "context_change",
      { action: "set_config", config: nextConfig },
      undefined,
      `${sessionId}:takeover-unresolved-config`,
    );
  }

  const postHead = (await coordinator.readHistory(sessionId, "main")).head;
  restoreManagedGatewayReservations(sessionId, latestStages, {
    activationId,
    complete: true,
    head: postHead,
  });
}

/**
 * Close any interrupted parent `subagent` tool invocations during Brain leader failover.
 * Checks store.listSessions() first so uncreated child sessions never trigger 404 recoveryView errors,
 * and handles call_only windows where assistant_message committed before tool_call stage.
 */
export async function finalizeParentSubagentCalls(
  parentSessionId: string,
  coordinator: StageCoordinator,
  getParentStages: () => readonly CommittedStage[],
  store: BrainStageStore,
): Promise<void> {
  const stages = getParentStages();
  const unfinishedSubagentCalls = toolInvocations(stages).filter(
    (call) => call.toolName === "subagent" && !call.result,
  );
  if (unfinishedSubagentCalls.length === 0) return;

  const existingSessions = await store.listSessions();
  const existingIds = new Set<string>(existingSessions.map((s) => s.sessionId));

  for (const call of unfinishedSubagentCalls) {
    let rawTasks: unknown[] = [];
    let parentMode: "readonly" | "act" = "readonly";
    let parentNodes: string[] = [];
    try {
      const input = call.input as Record<string, any> | undefined;
      if (input && typeof input === "object") {
        if (input.mode === "act") parentMode = "act";
        if (Array.isArray(input.nodes)) parentNodes = input.nodes.map(String);
        if (Array.isArray(input.tasks)) {
          rawTasks = input.tasks.slice(0, MAX_TASKS_PER_CALL);
        } else if (typeof input.task === "string") {
          rawTasks = [input.task];
        }
      }
    } catch {
      rawTasks = [];
    }

    const outcomes: SubagentTaskOutcome[] = [];
    if (rawTasks.length === 0) {
      outcomes.push({
        index: 0,
        name: "subagent-1",
        sessionId: deterministicSubagentSessionId(parentSessionId, call.id, 0),
        status: "interrupted",
        mode: parentMode,
        nodes: parentNodes,
        model: "unknown",
        thinkingLevel: "off",
        durationMs: 0,
        turnsUsed: 0,
        output: "Parent subagent call interrupted before child creation (zero remote side effects).",
        error: "Interrupted by Brain leader failover",
      });
    } else {
      for (let index = 0; index < rawTasks.length; index++) {
        const raw = rawTasks[index] as any;
        const fallbackName =
          raw && typeof raw === "object" && typeof raw.name === "string" && raw.name.trim()
            ? raw.name.trim().slice(0, 64)
            : `subagent-${index + 1}`;
        const fallbackMode: "readonly" | "act" =
          raw && typeof raw === "object" && (raw.mode === "act" || raw.mode === "readonly")
            ? raw.mode
            : parentMode;
        const fallbackNodes: string[] =
          raw && typeof raw === "object" && Array.isArray(raw.nodes)
            ? raw.nodes.map(String)
            : parentNodes;
        const childId = deterministicSubagentSessionId(parentSessionId, call.id, index);

        if (!existingIds.has(childId)) {
          outcomes.push({
            index,
            name: fallbackName,
            sessionId: childId,
            status: "interrupted",
            mode: fallbackMode,
            nodes: fallbackNodes,
            model: "not-started",
            thinkingLevel: "off",
            durationMs: 0,
            turnsUsed: 0,
            output: "Child subagent was not created before Brain leader failover (zero remote side effects).",
            error: "Not started before failover",
          });
          continue;
        }

        const childView = await store.recoveryView(childId);
        const meta = childView.config?.subagent as Partial<ManagedSubagentConfigMeta> | undefined;
        const unresolvedInfo = collectUnresolvedSubagentSummaries(childId, childView.stages);
        const unresolvedSummaries =
          unresolvedInfo.summaries.length > 0 ? unresolvedInfo.summaries : (meta?.unresolvedOperations ?? []);
        const isUnresolved = unresolvedInfo.hasUnresolved || meta?.state === "unresolved";
        const output = extractSubagentOutput(childView.history.entries);
        const turnsUsed = countExecutedToolTurns(childView.history.entries, meta?.maxTurns);
        const preservedTerminal =
          meta?.terminalStatus && ["succeeded", "failed", "canceled", "timed_out"].includes(meta.terminalStatus)
            ? meta.terminalStatus
            : undefined;
        const childStatus: SubagentTerminalStatus = isUnresolved
          ? "unknown_outcome"
          : (preservedTerminal ?? "interrupted");

        outcomes.push({
          index,
          name: meta?.name ?? fallbackName,
          sessionId: childId,
          status: childStatus,
          mode: meta?.mode ?? fallbackMode,
          nodes: meta?.allowedNodes ? [...meta.allowedNodes] : fallbackNodes,
          model: childView.config?.model
            ? `${childView.config.model.provider}/${childView.config.model.id}`
            : "unknown",
          thinkingLevel: childView.config?.thinkingLevel ?? "off",
          durationMs: meta?.durationMs ?? 0,
          turnsUsed,
          output:
            output ||
            meta?.summary ||
            (isUnresolved
              ? "Interrupted during failover with unverified remote operations."
              : "Interrupted during Brain leader failover."),
          ...(isUnresolved
            ? {
                ...(unresolvedSummaries.length > 0 ? { unresolvedOperations: unresolvedSummaries } : {}),
                error: "Unverified operations remain fenced on original nodes",
              }
            : childStatus === "succeeded"
              ? {}
              : { error: `Subagent ${childStatus} during Brain leader failover` }),
        });
      }
    }

    const hasUnknown = outcomes.some((o) => o.status === "unknown_outcome");
    const overallStatus: SubagentTerminalStatus = hasUnknown ? "unknown_outcome" : "interrupted";
    const formatted = formatSubagentBatchEnvelope(outcomes, overallStatus);
    const message = {
      role: "toolResult",
      toolCallId: call.toolCallId,
      callInstanceId: call.id,
      toolName: "subagent",
      content: [{ type: "text", text: formatted.text }],
      details: {
        ...formatted.details,
        status: overallStatus,
        recoveredAfterFailover: true,
      },
      isError: true,
      timestamp: Date.now(),
    };
    await coordinator.commit(
      parentSessionId,
      "main",
      "tool_result",
      message,
      message,
      `${parentSessionId}:subagent-takeover:${call.id}`,
    );
  }
}
