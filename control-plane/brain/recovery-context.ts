import type { CommittedStage } from "./stage-store.ts";
import { nativeInvocationId, toolInvocations } from "./tool-invocations.ts";
export interface RecoveryContextOperation {
  operationRef: string;
  phase?: "call_only" | "request_confirmed";
  toolCallId: string;
  callInstanceId?: string;
  toolName?: string;
  input?: unknown;
  node?: string;
  pathname?: string;
  serializedBody?: string;
}

type Message = { role: string; [key: string]: any };

/** A provider view, never a rewrite of the authoritative committed transcript. */
export function buildRecoveryContext(
  history: readonly unknown[], operations: readonly RecoveryContextOperation[],
  leadership: { ownerToken: string; index: number }, stages?: readonly CommittedStage[],
): { messages: Message[]; recovering: boolean; pending: RecoveryContextOperation[] } {
  const source = structuredClone(history) as Message[];
  const known = stages ? toolInvocations(stages).filter(call => call.declaration) : [];
  const used = new Set<string>();
  const calls: Array<{ key: string; part: any; result?: Message }> = [];
  const declarations = new Map<Message, typeof calls>();
  const latest = new Map<string, (typeof calls)[number]>();
  const assigned = new Set<Message>();
  for (const message of source) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const own: typeof calls = [];
      for (const part of message.content) if (part.type === "toolCall") {
        const original = known.find(call => call.toolCallId === part.id && !used.has(call.id));
        const key = original?.id ?? `history:${calls.length}:${part.id}`;
        used.add(key);
        const value = { key, part };
        calls.push(value); own.push(value); latest.set(part.id, value);
      }
      declarations.set(message, own);
    } else if (message.role === "toolResult") {
      const value = typeof message.callInstanceId === "string" ? (calls.find(call => call.key === message.callInstanceId) ?? (!stages ? latest.get(message.toolCallId) : undefined)) : latest.get(message.toolCallId);
      if (value) { value.result = message; assigned.add(message); }
    }
  }
  // Confirmed operation identity takes precedence over any historical result
  // carrying the same provider ID from another invocation.
  const pending = operations.map(operation => {
    const call = (operation.callInstanceId ? calls.find(call => call.key === operation.callInstanceId) : undefined) ?? calls.filter(call => call.part.id === operation.toolCallId && !call.result).at(-1);
    return { ...operation, toolName: operation.toolName ?? call?.part.name, input: operation.input ?? call?.part.arguments };
  });
  for (const call of calls) if (!call.result && !pending.some(operation => operation.callInstanceId && stages ? operation.callInstanceId === call.key : operation.toolCallId === call.part.id && latest.get(call.part.id) === call)) {
    pending.push({ phase: "call_only", operationRef: known.find(value => value.id === call.key)?.validation?.stage.stageId ?? (known.length ? call.key : `tool:${call.part.id}`),
      callInstanceId: call.key, toolCallId: call.part.id, toolName: call.part.name, input: call.part.arguments });
  }
  const messages: Message[] = [];
  const providerId = (call: (typeof calls)[number]) => calls.filter(other => other.part.id === call.part.id).length > 1
    ? nativeInvocationId(call.key).slice(0,48).replace("-", "_") : call.part.id;
  for (const message of source) {
    if (assigned.has(message)) continue;
    const own = declarations.get(message);
    if (!own?.length) { messages.push(message); continue; }
    const content = message.content.filter((part: any) => part.type !== "toolCall" || own.find(call => call.part === part)?.result)
      .map((part: any) => part.type === "toolCall" ? { ...part, id: providerId(own.find(call => call.part === part)!) } : part);
    if (content.length) messages.push({ ...message, content });
    for (const call of own) if (call.result) messages.push({ ...call.result, toolCallId: providerId(call) });
  }
  if (pending.length) messages.push({
    role: "user", timestamp: leadership.index,
    content: [{ type: "text", text: "你正在接替上一任 Brain leader。以下原操作结果待核实（unknown）；尚无 node_request 的调用标为 not_dispatched。所有待核实项必须通过 node_recover({\"operationRef\":\"<operationRef>\",\"action\":\"retry\"|\"adopt\"|\"cancel\"}) 结案（禁止直接重传原业务参数如 command/node/path，否则会被恢复锁拦截）。其中：已派发（unknown）先用 node_status({operationRef}) 或观察工具核实，再选 adopt/cancel/retry；未派发（call_only/not_dispatched）直接调用 node_recover({\"operationRef\":\"<operationRef>\",\"action\":\"retry\"})（按原参数首次执行）或 \"cancel\"（派发前取消）。普通新业务操作暂缓。详情过期不代表原命令未执行。\n"
      + JSON.stringify({ leadership, pending: pending.map((operation) => ({ ...operation, status: operation.serializedBody ? "unknown" : "not_dispatched" })) }) }],
  });
  return { messages, recovering: pending.length > 0, pending };
}
