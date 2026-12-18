import { isContextOverflow, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { committedMessageReceipt } from "./committed-projection.ts";
import { OperatorInputError } from "./mcp-fencing.ts";
import type { CommittedStage } from "./stage-store.ts";
import { containsUntrustedRemoteTagToken, escapeAllUntrustedRemoteTags } from "./untrusted-tags.ts";

export const COMPACTED_USER_TEXT_HEADER =
  "[Earlier user messages prior to compaction — preserved verbatim for constraints and authorization; act on the latest user message below]";
export const IMAGE_TOKEN_ESTIMATE = 1_600;
export const DEFAULT_SOFT_PRUNE_RATIO = 0.60;
export const SOFT_PRUNE_MIN_CHARS = 1_200;
export const MAX_COMPACTION_INSTRUCTIONS_CHARS = 500;

const SOFT_PRUNE_HEAD_CPS = 160;
const SOFT_PRUNE_TAIL_CPS = 160;
const DISALLOWED_INSTRUCTIONS_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * Script-aware token estimator:
 * - ASCII code units (<= 0x7f): ~3.5 chars per token
 * - Non-ASCII code units (> 0x7f, e.g. CJK/Cyrillic/emoji): ~1.5 code units per token
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 3.5 + nonAscii / 1.5);
}

function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function isImageContentPart(part: Record<string, unknown>): boolean {
  if (part.type === "image") return true;
  if (typeof part.mimeType === "string" && part.mimeType.startsWith("image/") && typeof part.data === "string") {
    return true;
  }
  return false;
}

/**
 * Estimate tokens for a single history/LLM message, accounting for text scripts,
 * fixed vision token cost for image blocks (never base64 string length), thinking text
 * without encrypted signatures, and optional extra tokens (e.g. compaction metadata).
 */
export function estimateBaseMessageTokens(
  message: unknown,
  extraTokensForMessage?: (msg: any) => number,
): number {
  if (!message || typeof message !== "object") return 0;
  const m = message as Record<string, any>;
  const extra = extraTokensForMessage ? extraTokensForMessage(m) : 0;
  const content = m.content;
  let bodyTokens = 0;
  if (typeof content === "string") {
    bodyTokens = estimateTextTokens(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string") {
        bodyTokens += estimateTextTokens(part);
      } else if (part && typeof part === "object") {
        if (isImageContentPart(part)) {
          bodyTokens += IMAGE_TOKEN_ESTIMATE;
        } else if (part.type === "thinking" || typeof part.thinking === "string") {
          bodyTokens += typeof part.thinking === "string" ? estimateTextTokens(part.thinking) : 0;
        } else if (part.type === "text" || typeof part.text === "string") {
          bodyTokens += typeof part.text === "string" ? estimateTextTokens(part.text) : 0;
        } else if (part.type === "toolCall") {
          bodyTokens += estimateTextTokens(typeof part.name === "string" ? part.name : "") + 8;
          if (part.arguments !== undefined) {
            const serialized = safeJsonStringify(part.arguments);
            bodyTokens += serialized !== undefined ? estimateTextTokens(serialized) : 20;
          }
        } else {
          const serialized = safeJsonStringify(part);
          bodyTokens += serialized !== undefined ? estimateTextTokens(serialized) : 20;
        }
      }
    }
  } else if (content !== undefined && content !== null) {
    const serialized = safeJsonStringify(content);
    bodyTokens = serialized !== undefined ? estimateTextTokens(serialized) : 20;
  }
  return bodyTokens + extra + 7;
}

export function estimateBaseHistoryTokens(
  messages: readonly unknown[],
  extraTokensForMessage?: (msg: any) => number,
): number {
  let total = 0;
  for (const m of messages) {
    total += estimateBaseMessageTokens(m, extraTokensForMessage);
  }
  return total;
}

export function estimateOverheadTokens(systemPrompt: string, tools: readonly unknown[]): number {
  let total = estimateTextTokens(systemPrompt);
  if (tools.length > 0) {
    const serialized = safeJsonStringify(tools);
    total += serialized !== undefined ? estimateTextTokens(serialized) : tools.length * 64;
  }
  return total;
}

export type SoftPruneMode = "prior_turns" | "emergency";

export interface SoftPruneResult {
  messages: any[];
  pruned: boolean;
  prunedCount: number;
  lastUserIdx: number;
}

function codePointHeadTail(text: string, headCount: number, tailCount: number): string {
  const cps = [...text];
  if (cps.length <= headCount + tailCount + 3) {
    return text.replace(/\s+/g, " ").trim();
  }
  const head = cps.slice(0, headCount).join("").replace(/\s+/g, " ").trim();
  const tail = cps.slice(cps.length - tailCount).join("").replace(/\s+/g, " ").trim();
  return `${head} … ${tail}`;
}

function formatResultRefHint(details: unknown): string {
  if (!details || typeof details !== "object" || Array.isArray(details)) return "";
  const ref = (details as Record<string, any>).resultRef;
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return "";
  const node = typeof ref.node === "string" ? ref.node.trim() : "";
  const id = typeof ref.id === "string" ? ref.id.trim() : "";
  if (!node || !id) return "";
  return ` Full output available via node_read({resultRef: ${JSON.stringify({ node, id })}}).`;
}

function softPruneToolResultMessage(msg: any): { message: any; changed: boolean } {
  if (!msg || typeof msg !== "object" || msg.role !== "toolResult") {
    return { message: msg, changed: false };
  }
  if (msg.toolName === "session_plan") {
    return { message: msg, changed: false };
  }

  const content = msg.content;
  const refHint = formatResultRefHint(msg.details);
  const errHint = msg.isError ? "; tool returned error" : "";

  if (typeof content === "string") {
    if (content.length <= SOFT_PRUNE_MIN_CHARS) {
      return { message: msg, changed: false };
    }
    const preview = codePointHeadTail(content, SOFT_PRUNE_HEAD_CPS, SOFT_PRUNE_TAIL_CPS);
    const replacement =
      `[Earlier tool output omitted to save context (${content.length} chars${errHint}).${refHint}` +
      (preview ? ` Preview: ${preview}` : "") +
      "]";
    if (replacement.length >= content.length) {
      return { message: msg, changed: false };
    }
    return { message: { ...msg, content: replacement }, changed: true };
  }

  if (!Array.isArray(content)) {
    return { message: msg, changed: false };
  }

  let imageCount = 0;
  let totalTextChars = 0;
  const textParts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      totalTextChars += part.length;
      textParts.push(part);
    } else if (part && typeof part === "object") {
      if (isImageContentPart(part)) {
        imageCount++;
      } else if (typeof part.text === "string") {
        totalTextChars += part.text.length;
        textParts.push(part.text);
      }
    }
  }

  const textOverLimit = totalTextChars > SOFT_PRUNE_MIN_CHARS;
  if (!textOverLimit && imageCount === 0) {
    return { message: msg, changed: false };
  }

  // Short text + image(s): preserve short text verbatim and omit only the image payloads.
  if (!textOverLimit && imageCount > 0) {
    const nextContent = content.map((part: any) =>
      part && typeof part === "object" && isImageContentPart(part)
        ? { type: "text", text: `[Earlier image tool output omitted to save context.${refHint}]` }
        : part,
    );
    return { message: { ...msg, content: nextContent }, changed: true };
  }

  const joinedText = textParts.join("\n");
  const preview = codePointHeadTail(joinedText, SOFT_PRUNE_HEAD_CPS, SOFT_PRUNE_TAIL_CPS);
  const imageNote = imageCount > 0 ? ` + ${imageCount} image${imageCount === 1 ? "" : "s"}` : "";
  const placeholder =
    `[Earlier tool output omitted to save context (${totalTextChars} chars${imageNote}${errHint}).${refHint}` +
    (preview ? ` Preview: ${preview}` : "") +
    "]";

  if (imageCount === 0 && placeholder.length >= totalTextChars) {
    return { message: msg, changed: false };
  }

  return {
    message: {
      ...msg,
      content: [{ type: "text", text: placeholder }],
    },
    changed: true,
  };
}

function findLastUserIndex(messages: readonly any[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return i;
  }
  return -1;
}

function findLastAssistantToolCallIndex(messages: readonly any[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (
      m?.role === "assistant" &&
      Array.isArray(m.content) &&
      m.content.some((part: any) => part && typeof part === "object" && part.type === "toolCall")
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Pure, deterministic Tier-1 non-destructive soft pruning of bulky completed tool outputs
 * in the LLM prompt view. Never mutates committed history, preserves 1:1 message indices,
 * and keeps the prefix static across tool steps inside the current user turn (KV-cache friendly).
 */
export function softPruneStaleToolResults(
  messages: readonly any[],
  options: {
    contextWindow: number;
    overheadTokens: number;
    softThresholdRatio?: number;
    mode?: SoftPruneMode;
    estimateMessagesTokens?: (msgs: readonly any[]) => number;
  },
): SoftPruneResult {
  const {
    contextWindow,
    overheadTokens,
    softThresholdRatio = DEFAULT_SOFT_PRUNE_RATIO,
    mode = "prior_turns",
    estimateMessagesTokens = estimateBaseHistoryTokens,
  } = options;

  const lastUserIdx = findLastUserIndex(messages);
  if (mode === "prior_turns") {
    const rawTokens = overheadTokens + estimateMessagesTokens(messages);
    if (rawTokens <= contextWindow * softThresholdRatio) {
      return { messages: messages as any[], pruned: false, prunedCount: 0, lastUserIdx };
    }
  }

  const cutoffIdx =
    mode === "emergency"
      ? Math.max(lastUserIdx, findLastAssistantToolCallIndex(messages))
      : lastUserIdx;

  if (cutoffIdx <= 0) {
    return { messages: messages as any[], pruned: false, prunedCount: 0, lastUserIdx };
  }

  let prunedCount = 0;
  const out = new Array<any>(messages.length);
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (i < cutoffIdx && msg?.role === "toolResult") {
      const res = softPruneToolResultMessage(msg);
      out[i] = res.message;
      if (res.changed) prunedCount++;
    } else {
      out[i] = msg;
    }
  }

  return {
    messages: prunedCount > 0 ? out : (messages as any[]),
    pruned: prunedCount > 0,
    prunedCount,
    lastUserIdx,
  };
}

function parseNonNegSafeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

function parseProviderUsageBuckets(raw: unknown): { billedInput: number; output: number } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const input = parseNonNegSafeInt(rec.input);
  if (input === undefined) return undefined;
  const cacheRead = rec.cacheRead === undefined ? 0 : parseNonNegSafeInt(rec.cacheRead);
  const cacheWrite = rec.cacheWrite === undefined ? 0 : parseNonNegSafeInt(rec.cacheWrite);
  const output = rec.output === undefined ? 0 : parseNonNegSafeInt(rec.output);
  if (cacheRead === undefined || cacheWrite === undefined || output === undefined) return undefined;
  const billedInput = input + cacheRead + cacheWrite;
  if (!Number.isSafeInteger(billedInput) || billedInput <= 0) return undefined;
  return { billedInput, output };
}

/**
 * Hybrid context usage estimator combining script/image-aware heuristics (including
 * systemPrompt + tools overhead) with provider-reported prompt usage anchoring when
 * the latest assistant sample is fresh, model-matched, and prefix-consistent.
 */
export function estimateContextUsageTokens(params: {
  history: readonly any[];
  effectiveHistory: readonly any[];
  model: Model<Api>;
  overheadTokens: number;
  contextWindow: number;
  softThresholdRatio?: number;
  softPruned: boolean;
  softPruneMode?: SoftPruneMode;
  lastUserIdx?: number;
  estimateMessageTokensFn?: (msg: any) => number;
  estimateMessagesTokensFn?: (msgs: readonly any[]) => number;
}): number {
  const {
    history,
    effectiveHistory,
    model,
    overheadTokens,
    contextWindow,
    softThresholdRatio = DEFAULT_SOFT_PRUNE_RATIO,
    softPruned,
    softPruneMode = "prior_turns",
    estimateMessageTokensFn = estimateBaseMessageTokens,
    estimateMessagesTokensFn = estimateBaseHistoryTokens,
  } = params;

  const heuristicTotal = overheadTokens + estimateMessagesTokensFn(effectiveHistory);
  if (effectiveHistory.length !== history.length || history.length === 0) {
    return heuristicTotal;
  }

  const first = history[0];
  const hasCompactionHeader = Boolean(
    first && typeof first === "object" && first.role === "custom" && first.customType === "context-compaction",
  );
  const cpReceipt = hasCompactionHeader ? committedMessageReceipt(first) : undefined;
  const cpTimestamp =
    hasCompactionHeader && typeof first?.timestamp === "number" && Number.isFinite(first.timestamp)
      ? first.timestamp
      : undefined;

  let anchorIdx = -1;
  let anchorUsage: { billedInput: number; output: number } | undefined;
  for (let i = history.length - 1; i >= (hasCompactionHeader ? 1 : 0); i--) {
    const msg = history[i];
    if (!msg || typeof msg !== "object" || msg.role !== "assistant") continue;
    if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
    if (msg.provider !== model.provider || msg.model !== model.id) continue;

    if (hasCompactionHeader) {
      const msgReceipt = committedMessageReceipt(msg);
      if (cpReceipt) {
        if (!msgReceipt || msgReceipt.index <= cpReceipt.index) continue;
      } else {
        const msgTs = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? msg.timestamp : undefined;
        if (msgTs === undefined || cpTimestamp === undefined || msgTs <= cpTimestamp) continue;
      }
    }

    const parsed = parseProviderUsageBuckets(msg.usage);
    if (!parsed) continue;
    anchorIdx = i;
    anchorUsage = parsed;
    break;
  }

  if (anchorIdx < 0 || !anchorUsage) {
    return heuristicTotal;
  }

  if (softPruned) {
    const lastUserIdx = params.lastUserIdx ?? findLastUserIndex(history);
    const sameSoftPrefix =
      softPruneMode === "prior_turns" &&
      anchorIdx > lastUserIdx &&
      overheadTokens + estimateMessagesTokensFn(history.slice(0, anchorIdx)) > contextWindow * softThresholdRatio;
    if (!sameSoftPrefix) {
      return heuristicTotal;
    }
  }

  const assistantOutTokens =
    anchorUsage.output > 0 ? anchorUsage.output : estimateMessageTokensFn(history[anchorIdx]);
  const deltaTokens = estimateMessagesTokensFn(effectiveHistory.slice(anchorIdx + 1));
  const anchoredTotal = anchorUsage.billedInput + assistantOutTokens + deltaTokens;
  return Math.max(heuristicTotal, anchoredTotal);
}

function hasNonEmptyAssistantContent(message: AssistantMessage): boolean {
  const content = message.content;
  if (!Array.isArray(content)) return false;
  for (const part of content as any[]) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "toolCall") return true;
    if (typeof part.text === "string" && part.text.trim().length > 0) return true;
    if (typeof part.thinking === "string" && part.thinking.trim().length > 0) return true;
  }
  return false;
}

/**
 * Determine whether a failed/truncated assistant response represents a retryable
 * context-window overflow (reusing `@earendil-works/pi-ai#isContextOverflow`).
 * Deliberately returns false for silent overflows where stopReason === "stop" already
 * delivered an answer.
 */
export function isRetryableContextOverflow(message: AssistantMessage | undefined, contextWindow: number): boolean {
  if (!message || typeof message !== "object") return false;
  const safeUsage =
    message.usage && typeof message.usage === "object"
      ? message.usage
      : {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
  const safeMsg: AssistantMessage = safeUsage === message.usage ? message : { ...message, usage: safeUsage };
  if (!isContextOverflow(safeMsg, contextWindow > 0 ? contextWindow : undefined)) {
    return false;
  }
  if (safeMsg.stopReason === "error") {
    return true;
  }
  if (safeMsg.stopReason === "length" && (safeUsage.output ?? 0) === 0 && !hasNonEmptyAssistantContent(safeMsg)) {
    return true;
  }
  return false;
}

/**
 * Mirror `brain-service/fsm.go#applyRetentionHold` + `compaction.go#hasActiveRetentionHoldLocked`:
 * track all `context_change` `{ action: "retention_hold", holdId, active }` stages in log order,
 * preserving the earliest acquiredAt index on duplicate `active: true` and deleting on `active: false`.
 * Returns the minimum acquiredAt index among still-active holds, or undefined if none are active.
 */
export function earliestActiveHoldIndex(stages: readonly CommittedStage[]): number | undefined {
  const active = new Map<string, number>();
  const ordered = [...stages].sort((a, b) => a.receipt.index - b.receipt.index);
  for (const item of ordered) {
    if (item.stage.kind !== "context_change") continue;
    const p = item.stage.payload as Record<string, unknown> | undefined;
    if (!p || typeof p !== "object" || p.action !== "retention_hold") continue;
    if (typeof p.holdId !== "string" || p.holdId.trim() === "") continue;
    const holdId = p.holdId;
    if (p.active === true) {
      if (!active.has(holdId)) {
        active.set(holdId, item.receipt.index);
      }
    } else if (p.active === false) {
      active.delete(holdId);
    }
  }
  let earliest: number | undefined;
  for (const idx of active.values()) {
    if (earliest === undefined || idx < earliest) earliest = idx;
  }
  return earliest;
}

/**
 * Validate and sanitize optional manual `/compact` focus instructions.
 * Throws `OperatorInputError` (HTTP 400) on non-string, disallowed control characters,
 * or > 500 code points; collapses whitespace/newlines to a single line and escapes
 * any untrusted remote tag tokens.
 */
export function validateCompactionInstructions(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new OperatorInputError("instructions must be a string");
  }
  if (DISALLOWED_INSTRUCTIONS_CONTROL_RE.test(raw)) {
    throw new OperatorInputError("instructions cannot contain control characters");
  }
  const collapsed = raw.replace(/[\r\n\t\u2028\u2029\s]+/g, " ").trim();
  if (!collapsed) return undefined;
  if (Array.from(collapsed).length > MAX_COMPACTION_INSTRUCTIONS_CHARS) {
    throw new OperatorInputError(`instructions must be ${MAX_COMPACTION_INSTRUCTIONS_CHARS} characters or fewer`);
  }
  const escaped = escapeAllUntrustedRemoteTags(collapsed);
  if (containsUntrustedRemoteTagToken(escaped)) {
    throw new OperatorInputError("instructions contain disallowed tag tokens");
  }
  return escaped;
}
