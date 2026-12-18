import { createHash } from "node:crypto";
import type { CommittedStage } from "./stage-store.ts";

export interface ToolInvocation {
  id: string;
  toolCallId: string;
  toolName?: string;
  input?: unknown;
  declaration?: CommittedStage;
  validation?: CommittedStage;
  requests: CommittedStage[];
  releasedRequests: CommittedStage[];
  result?: CommittedStage;
}

export function invocationId(stageId: string, toolCallId: string): string {
  return JSON.stringify(["call", stageId, toolCallId]);
}

export interface ToolInvocationTracker {
  readonly instances: Map<string, ToolInvocation>;
  readonly latest: Map<string, ToolInvocation>;
  observe(item: CommittedStage): void;
  openCount(): number;
}

export function createToolInvocationTracker(): ToolInvocationTracker {
  const instances = new Map<string, ToolInvocation>();
  const latest = new Map<string, ToolInvocation>();
  const byRequestId = new Map<string, ToolInvocation>();
  let open = 0;

  const make = (item: CommittedStage, toolCallId: string, declared: boolean): ToolInvocation => {
    const id = declared ? invocationId(item.stage.stageId, toolCallId) : item.stage.stageId;
    const prev = instances.get(id);
    if (!prev) {
      open++;
    } else if (prev.result) {
      open++;
    }
    const value: ToolInvocation = { id, toolCallId, requests: [], releasedRequests: [], ...(declared ? { declaration: item } : {}) };
    instances.set(id, value);
    latest.set(toolCallId, value);
    return value;
  };

  const observe = (item: CommittedStage): void => {
    const { stage } = item;
    const p = stage.payload as any;
    if (stage.kind === "assistant_message" && Array.isArray(p?.content)) {
      for (const part of p.content) {
        if (part.type === "toolCall" && typeof part.id === "string" && part.id.length > 0) {
          const value = make(item, part.id, true);
          value.toolName = part.name;
          value.input = part.arguments;
        }
      }
      return;
    }
    if (stage.kind === "context_change") {
      if (p?.action === "node_request_not_dispatched" && typeof p.operationRef === "string" && p.operationRef.length > 0) {
        const owner = byRequestId.get(p.operationRef);
        if (owner) {
          const idx = owner.requests.findIndex((req) => req.stage.stageId === p.operationRef);
          if (idx >= 0) {
            const [released] = owner.requests.splice(idx, 1);
            owner.releasedRequests.push(released);
            byRequestId.delete(p.operationRef);
          }
        }
      }
      return;
    }
    if (!["tool_call", "node_request", "tool_result"].includes(stage.kind) || typeof p?.toolCallId !== "string" || p.toolCallId.length === 0) return;
    const explicit = typeof p.callInstanceId === "string" && p.callInstanceId.length > 0 ? p.callInstanceId : undefined;
    let value = explicit !== undefined ? instances.get(explicit) : latest.get(p.toolCallId);
    if (explicit !== undefined && value && value.toolCallId !== p.toolCallId) return;
    if (!value) {
      if (explicit !== undefined) {
        value = { id: explicit, toolCallId: p.toolCallId, requests: [], releasedRequests: [] };
        instances.set(explicit, value);
        open++;
      } else {
        value = make(item, p.toolCallId, false);
      }
    } else if (stage.kind === "tool_call" && explicit === undefined && !value.declaration) {
      value = make(item, p.toolCallId, false);
    }
    if (stage.kind === "tool_call") {
      value.validation = item;
      value.toolName = p.toolName;
      value.input = p.input;
    } else if (stage.kind === "node_request") {
      value.requests.push(item);
      byRequestId.set(item.stage.stageId, value);
    } else if (!value.result) {
      value.result = item;
      open = Math.max(0, open - 1);
    }
  };

  return {
    instances,
    latest,
    observe,
    openCount: () => open,
  };
}

function reduceToolInvocations(stages: readonly CommittedStage[]): {
  instances: Map<string, ToolInvocation>;
  latest: Map<string, ToolInvocation>;
} {
  const tracker = createToolInvocationTracker();
  for (const item of [...stages].sort((a, b) => a.receipt.index - b.receipt.index)) {
    tracker.observe(item);
  }
  return { instances: tracker.instances, latest: tracker.latest };
}

/** One reducer for recovery, reservations and native resource reconstruction.
 * Old logs infer the instance from ordered declarations; new effects also carry
 * its ID so a late recovered result cannot complete a later provider ID reuse.
 */
export function toolInvocations(stages: readonly CommittedStage[]): ToolInvocation[] {
  return [...reduceToolInvocations(stages).instances.values()];
}

export function latestToolInvocation(stages: readonly CommittedStage[], toolCallId: string): ToolInvocation | undefined {
  return reduceToolInvocations(stages).latest.get(toolCallId);
}

export function nativeInvocationId(id: string): string {
  return `brain-${createHash("sha256").update(id).digest("hex")}`;
}
