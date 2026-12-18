import { Type } from "typebox";
import type { HecatosSessionWaitResult, HecatosToolDefinition } from "../../runtime/tool-contract.ts";

export interface SessionEventWaitSource {
  waitForSessionEvent?(timeoutMs: number, signal?: AbortSignal): Promise<HecatosSessionWaitResult>;
}

/** Session control, deliberately not a Node operation and not a node_bg action. */
export function createSessionWaitTool(
  waitSource: SessionEventWaitSource | undefined,
): HecatosToolDefinition {
  return {
    name: "session_wait",
    label: "Session Wait",
    description: "Suspend the current session's Agent until any background tool result arrives, an accepted user steering message arrives, or timeoutMs expires. Does not launch, poll, cancel, or restart any Node job. Waiting itself makes no model requests.",
    promptSnippet: "Pause the current session until a background tool event or timeout",
    promptGuidelines: [
      "After a tool is accepted in background, continue independent work first. When no independent work remains and a result is still needed, call session_wait instead of polling, repeatedly reasoning, or restarting the task.",
      "session_wait waits for any background tool event in this session, across Nodes. It does not wait for all jobs to finish.",
      "Call session_wait alone, not in the same tool batch as other calls. Supply a sensible timeoutMs; repeated very short waits cause unnecessary model resumptions.",
      "A session_wait timeout ends only the wait, not the background job. Stop obsolete jobs explicitly with node_bg action=cancel or action=kill.",
    ],
    parameters: Type.Object({ timeoutMs: Type.Integer({ minimum: 1, maximum: 86400000, description: "Maximum wait duration in milliseconds (1..86400000). An event can wake the session earlier. This is not a job's execution timeout." }) }),
    async execute(_toolCallId, params: any, signal, _onUpdate, ctx) {
      const waitFn = ctx.waitForSessionEvent ?? waitSource?.waitForSessionEvent?.bind(waitSource);
      if (typeof waitFn !== "function") throw new Error("session_wait requires a session event-inbox runtime; reload/restart the host");
      const branch = ctx.getBranch();
      const assistant = [...branch].reverse().find((entry: any) => entry.type === "message" && entry.message?.role === "assistant") as any;
      const calls = assistant?.message?.content?.filter((block: any) => block.type === "toolCall") ?? [];
      if (calls.length > 1) throw new Error("session_wait must be the only tool call in its batch; finish independent work first");
      signal?.throwIfAborted();
      const result = await waitFn(params.timeoutMs, signal);
      const hasNodeBg = Boolean(ctx.activeTools?.includes("node_bg"));
      return { content: [{ type: "text", text: result.reason === "event"
        ? "Session wait ended: background tool event(s) are ready. The actual event(s) are delivered into this continuation; analyze them without restarting the original task."
        : result.reason === "user_input" ? "Session wait ended: a user steering message was accepted. Process the new instruction."
        : hasNodeBg
          ? "Session wait timed out. No job was canceled or restarted. Continue independent work or call session_wait again if a result is still needed (avoid polling node_bg status unless you need live output; tracked jobs deliver final receipts automatically)."
          : "Session wait timed out. No job was canceled or restarted. Continue independent work or call session_wait again if a result is still needed (tracked jobs deliver final receipts automatically)." }], details: result };
    },
  };
}
