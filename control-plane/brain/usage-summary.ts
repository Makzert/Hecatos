import type { CommittedStage } from "./stage-store.ts";

export interface ParsedAssistantUsage {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costTotal: number;
}

export interface CompactedUsageSnapshot {
  version: 1;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costTotal: number;
  turns: number;
  steps: number;
  llmMs: number;
  compactions: number;
  openTurnAtCut: boolean;
  retainedMessagesAtCut: number;
}

export const MAX_COMPACTED_USAGE_BYTES = 1024;

const COMPACTED_USAGE_KEYS = new Set<string>([
  "version",
  "uncachedInputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "costTotal",
  "turns",
  "steps",
  "llmMs",
  "compactions",
  "openTurnAtCut",
  "retainedMessagesAtCut",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeNonNegSafeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return undefined;
  }
  return value === 0 ? 0 : value;
}

function isStrictCanonicalNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function isStrictCanonicalNonNegFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && !Object.is(value, -0);
}

function addSafeInt(left: number, right: number): number {
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) return Number.MAX_SAFE_INTEGER;
  return sum === 0 ? 0 : sum;
}

function addSafeIntStrict(left: number, right: number): number | undefined {
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) return undefined;
  return sum === 0 ? 0 : sum;
}

function addSafeCost(left: number, right: number): number {
  const sum = left + right;
  if (!Number.isFinite(sum)) return Number.MAX_VALUE;
  return sum === 0 ? 0 : sum;
}

function parseOptionalCostTotal(raw: unknown): number {
  if (!isPlainObject(raw)) return 0;
  const total = raw.total;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return 0;
  return total === 0 ? 0 : total;
}

function parseOptionalDurationMs(message: Record<string, unknown>): number {
  return normalizeNonNegSafeInt(message.durationMs) ?? 0;
}

/**
 * Strictly validate and normalize an `AssistantMessage.usage` object into four
 * mutually disjoint prompt/output token buckets plus bounded reasoning and
 * non-fatal cost metadata.
 */
export function parseAssistantUsage(raw: unknown): ParsedAssistantUsage | undefined {
  if (!isPlainObject(raw)) return undefined;
  const uncachedInputTokens = normalizeNonNegSafeInt(raw.input);
  const outputTokens = normalizeNonNegSafeInt(raw.output);
  const cacheReadTokens = normalizeNonNegSafeInt(raw.cacheRead);
  const cacheWriteTokens = normalizeNonNegSafeInt(raw.cacheWrite);
  if (
    uncachedInputTokens === undefined ||
    outputTokens === undefined ||
    cacheReadTokens === undefined ||
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }
  let reasoningTokens = 0;
  if (raw.reasoning !== undefined) {
    const parsedReasoning = normalizeNonNegSafeInt(raw.reasoning);
    if (parsedReasoning === undefined || parsedReasoning > outputTokens) {
      return undefined;
    }
    reasoningTokens = parsedReasoning;
  }
  const promptWithCache = addSafeIntStrict(uncachedInputTokens, cacheReadTokens);
  if (promptWithCache === undefined) return undefined;
  const billedInputTokens = addSafeIntStrict(promptWithCache, cacheWriteTokens);
  if (billedInputTokens === undefined) return undefined;
  if (addSafeIntStrict(billedInputTokens, outputTokens) === undefined) return undefined;
  const costTotal = parseOptionalCostTotal(raw.cost);
  return {
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    costTotal,
  };
}

export function readCompactedUsageSnapshot(raw: unknown): CompactedUsageSnapshot | undefined {
  if (!isPlainObject(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== COMPACTED_USAGE_KEYS.size) return undefined;
  for (const key of keys) {
    if (!COMPACTED_USAGE_KEYS.has(key)) return undefined;
  }
  const version = raw.version;
  const uncachedInputTokens = raw.uncachedInputTokens;
  const outputTokens = raw.outputTokens;
  const cacheReadTokens = raw.cacheReadTokens;
  const cacheWriteTokens = raw.cacheWriteTokens;
  const reasoningTokens = raw.reasoningTokens;
  const costTotal = raw.costTotal;
  const turns = raw.turns;
  const steps = raw.steps;
  const llmMs = raw.llmMs;
  const compactions = raw.compactions;
  const openTurnAtCut = raw.openTurnAtCut;
  const retainedMessagesAtCut = raw.retainedMessagesAtCut;

  if (version !== 1) return undefined;
  if (
    !isStrictCanonicalNonNegSafeInt(uncachedInputTokens) ||
    !isStrictCanonicalNonNegSafeInt(outputTokens) ||
    !isStrictCanonicalNonNegSafeInt(cacheReadTokens) ||
    !isStrictCanonicalNonNegSafeInt(cacheWriteTokens) ||
    !isStrictCanonicalNonNegSafeInt(reasoningTokens) ||
    !isStrictCanonicalNonNegSafeInt(turns) ||
    !isStrictCanonicalNonNegSafeInt(steps) ||
    !isStrictCanonicalNonNegSafeInt(llmMs) ||
    !isStrictCanonicalNonNegSafeInt(compactions) ||
    compactions < 1 ||
    !isStrictCanonicalNonNegSafeInt(retainedMessagesAtCut)
  ) {
    return undefined;
  }
  if (reasoningTokens > outputTokens) return undefined;
  if (!isStrictCanonicalNonNegFinite(costTotal)) return undefined;
  if (typeof openTurnAtCut !== "boolean") return undefined;

  const snapshot: CompactedUsageSnapshot = {
    version: 1,
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    costTotal,
    turns,
    steps,
    llmMs,
    compactions,
    openTurnAtCut,
    retainedMessagesAtCut,
  };
  if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_COMPACTED_USAGE_BYTES) {
    return undefined;
  }
  return snapshot;
}

/**
 * Read a validated `CompactedUsageSnapshot` from a `context-compaction` summary
 * message. Authenticity is provided by Raft `compaction_checkpoint` stage origin;
 * this deliberately does not couple billing totals to summary prose formatting.
 */
export function readCompactedUsageFromMessage(message: unknown): CompactedUsageSnapshot | undefined {
  if (!isPlainObject(message)) return undefined;
  if (message.role !== "custom" || message.customType !== "context-compaction") return undefined;
  if (!isPlainObject(message.details)) return undefined;
  return readCompactedUsageSnapshot(message.details.compactedUsage);
}

function hasAssistantToolCalls(message: Record<string, unknown>): boolean {
  if (!Array.isArray(message.content)) return false;
  return message.content.some(
    (block) => Boolean(block && typeof block === "object" && (block as Record<string, unknown>).type === "toolCall"),
  );
}

function isInterruptedAssistantStop(stopReason: unknown): boolean {
  return stopReason === "error" || stopReason === "aborted" || stopReason === "length";
}

function extractStageHistoryMessages(item: CommittedStage): unknown[] {
  const out: unknown[] = [];
  if (item.stage.historyDelta !== undefined) {
    out.push(item.stage.historyDelta);
  }
  if (item.receipt.queueEffect?.kind === "take") {
    for (const entry of item.receipt.queueEffect.items) {
      out.push(entry.message);
    }
  }
  return out;
}

function readPriorPruneUpToIndex(payload: unknown): number {
  if (!isPlainObject(payload)) return 0;
  const direct = normalizeNonNegSafeInt(payload.pruneUpToIndex);
  if (direct !== undefined) return direct;
  const legacyCompacted = normalizeNonNegSafeInt(payload.compactedBeforeIndex);
  if (legacyCompacted !== undefined) return legacyCompacted;
  if (isPlainObject(payload.summaryMessage) && isPlainObject(payload.summaryMessage.details)) {
    const nested = normalizeNonNegSafeInt(payload.summaryMessage.details.pruneUpToIndex);
    if (nested !== undefined) return nested;
  }
  return 0;
}

/**
 * Fold prior compacted totals, all pruned stages up to `cutIndex`, and the
 * compaction summarizer call's own usage (tokens & cost only, not turns/steps)
 * into a canonical O(1) `CompactedUsageSnapshot`.
 */
export function collectCompactedUsage(
  stages: readonly CommittedStage[],
  cutIndex: number,
  retainedMessagesAtCut: number,
  summaryUsage?: unknown,
): CompactedUsageSnapshot {
  const sorted = [...stages].sort((a, b) => a.receipt.index - b.receipt.index);
  let priorCheckpoint: CommittedStage | undefined;
  for (const item of sorted) {
    if (item.stage.kind === "compaction_checkpoint") {
      priorCheckpoint = item;
    }
  }
  const priorPayload = priorCheckpoint?.stage.payload;
  const priorPruneUpToIndex = readPriorPruneUpToIndex(priorPayload);
  const prior = isPlainObject(priorPayload)
    ? readCompactedUsageFromMessage(priorPayload.summaryMessage)
    : undefined;

  let uncachedInputTokens = prior?.uncachedInputTokens ?? 0;
  let outputTokens = prior?.outputTokens ?? 0;
  let cacheReadTokens = prior?.cacheReadTokens ?? 0;
  let cacheWriteTokens = prior?.cacheWriteTokens ?? 0;
  let reasoningTokens = prior?.reasoningTokens ?? 0;
  let costTotal = prior?.costTotal ?? 0;
  let turns = prior?.turns ?? 0;
  let steps = prior?.steps ?? 0;
  let llmMs = prior?.llmMs ?? 0;
  let inAssistantTurn = prior?.openTurnAtCut ?? false;
  const priorCompactions = prior?.compactions ?? (priorCheckpoint ? 1 : 0);

  for (const item of sorted) {
    if (item.stage.kind === "compaction_checkpoint") continue;
    if (item.receipt.index <= priorPruneUpToIndex || item.receipt.index > cutIndex) continue;

    for (const rawMsg of extractStageHistoryMessages(item)) {
      if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) continue;
      const msg = rawMsg as Record<string, unknown>;
      const role = msg.role;
      if (role === "assistant") {
        steps = addSafeInt(steps, 1);
        if (!inAssistantTurn) {
          turns = addSafeInt(turns, 1);
        }
        inAssistantTurn = hasAssistantToolCalls(msg) && !isInterruptedAssistantStop(msg.stopReason);
        llmMs = addSafeInt(llmMs, parseOptionalDurationMs(msg));
        const parsed = parseAssistantUsage(msg.usage);
        if (parsed) {
          uncachedInputTokens = addSafeInt(uncachedInputTokens, parsed.uncachedInputTokens);
          outputTokens = addSafeInt(outputTokens, parsed.outputTokens);
          cacheReadTokens = addSafeInt(cacheReadTokens, parsed.cacheReadTokens);
          cacheWriteTokens = addSafeInt(cacheWriteTokens, parsed.cacheWriteTokens);
          reasoningTokens = addSafeInt(reasoningTokens, parsed.reasoningTokens);
          costTotal = addSafeCost(costTotal, parsed.costTotal);
        }
      } else if (role === "toolResult") {
        // Continuation of the active tool-using turn; preserve inAssistantTurn.
      } else if (
        role === "custom" &&
        (msg.customType === "node-bg-result" || msg.customType === "node-watcher-progress")
      ) {
        // Mid-turn background watcher events coalesce into the active turn.
      } else {
        inAssistantTurn = false;
      }
    }
  }

  if (summaryUsage !== undefined) {
    const parsedSummary = parseAssistantUsage(summaryUsage);
    if (parsedSummary) {
      uncachedInputTokens = addSafeInt(uncachedInputTokens, parsedSummary.uncachedInputTokens);
      outputTokens = addSafeInt(outputTokens, parsedSummary.outputTokens);
      cacheReadTokens = addSafeInt(cacheReadTokens, parsedSummary.cacheReadTokens);
      cacheWriteTokens = addSafeInt(cacheWriteTokens, parsedSummary.cacheWriteTokens);
      reasoningTokens = addSafeInt(reasoningTokens, parsedSummary.reasoningTokens);
      costTotal = addSafeCost(costTotal, parsedSummary.costTotal);
    }
  }

  return {
    version: 1,
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    costTotal,
    turns,
    steps,
    llmMs,
    compactions: addSafeInt(priorCompactions, 1),
    openTurnAtCut: inAssistantTurn,
    retainedMessagesAtCut: normalizeNonNegSafeInt(retainedMessagesAtCut) ?? 0,
  };
}
