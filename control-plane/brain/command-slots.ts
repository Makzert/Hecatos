import type { CommittedStage, Stage } from "./stage-store.ts";
import { toolInvocations } from "./tool-invocations.ts";

function commandSlot(stage: Stage): { key: string; commandId: string } | undefined {
  if (stage.kind !== "node_request") return;
  const p = stage.payload as any;
  if (typeof p?.node !== "string" || !p.node || typeof p?.journalEpoch !== "string" || !p.journalEpoch || typeof p?.serializedBody !== "string") return;
  let body: any;
  try { body = JSON.parse(p.serializedBody); } catch { return; }
  if (typeof body?.commandId !== "string" || !body.commandId || typeof body.streamId !== "string" || !body.streamId || !Number.isSafeInteger(body.commandSeq) || body.commandSeq < 1) return;
  return { key: JSON.stringify([p.node, p.journalEpoch, body.streamId, body.commandSeq]), commandId: body.commandId };
}

/** Derived from authoritative history, including old snapshots. Terminal calls
 * release allocation; the Node journal still decides actual admission.
 */
export function commandSlotConflict(stage: Stage, committed: readonly CommittedStage[]): string | undefined {
  const proposed = commandSlot(stage);
  if (!proposed) return;
  const toolCallId = (stage.payload as any)?.toolCallId;
  if (typeof toolCallId !== "string" || toolCallId.length === 0) {
    return "journaled node_request requires toolCallId";
  }
  const branches = new Map<string, CommittedStage[]>();
  for (const item of committed) {
    const key = JSON.stringify([item.stage.sessionId, item.stage.branchId]);
    const group = branches.get(key) ?? [];
    group.push(item); branches.set(key, group);
  }
  for (const group of branches.values()) {
    const calls = toolInvocations(group);
    const represented = new Set(calls.flatMap(call => [...call.requests, ...call.releasedRequests].map(item => item.stage.stageId)));
    const unfinished = calls.filter(call => !call.result).flatMap(call => call.requests);
    // Historical stages missing a call identity have no provable completion.
    unfinished.push(...group.filter(item => item.stage.kind === "node_request" && !represented.has(item.stage.stageId)));
    for (const item of unfinished) {
      const existing = commandSlot(item.stage);
      if (existing?.key === proposed.key && existing.commandId !== proposed.commandId) return "Node command sequence belongs to another unfinished confirmed operation";
    }
  }
}
