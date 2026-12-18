import { formatTokenCount } from "./settings-menu.ts";

export type UsageDisplayMode = "detailed" | "compact";

export const USAGE_DISPLAY_MODE_STORAGE_KEY = "hecatos.ui.usageDisplayMode";
export const DEFAULT_USAGE_DISPLAY_MODE: UsageDisplayMode = "detailed";

export const USAGE_DISPLAY_MODE_OPTIONS: readonly { id: UsageDisplayMode; label: string }[] = [
  { id: "detailed", label: "Detailed" },
  { id: "compact", label: "Compact" },
];

const VALID_USAGE_DISPLAY_MODES = new Set<string>(USAGE_DISPLAY_MODE_OPTIONS.map((opt) => opt.id));

export function isUsageDisplayMode(value: unknown): value is UsageDisplayMode {
  return typeof value === "string" && VALID_USAGE_DISPLAY_MODES.has(value);
}

export function loadUsageDisplayMode(
  storage: Pick<Storage, "getItem"> | null | undefined,
): UsageDisplayMode {
  if (!storage) return DEFAULT_USAGE_DISPLAY_MODE;
  let raw: string | null;
  try {
    raw = storage.getItem(USAGE_DISPLAY_MODE_STORAGE_KEY);
  } catch {
    return DEFAULT_USAGE_DISPLAY_MODE;
  }
  return isUsageDisplayMode(raw) ? raw : DEFAULT_USAGE_DISPLAY_MODE;
}

export function saveUsageDisplayMode(
  storage: Pick<Storage, "setItem"> | null | undefined,
  mode: UsageDisplayMode,
): void {
  if (!storage || !isUsageDisplayMode(mode)) return;
  try {
    storage.setItem(USAGE_DISPLAY_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export interface ModelRoute {
  provider: string;
  model: string;
}

export interface AssistantStepUsage {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  billedInputTokens: number;
  totalTokens: number;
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

export type LatestContextSample =
  | { source: "none" }
  | {
      source: "provider";
      lastPromptTokens: number;
      lastOutputTokens: number;
      lastModel?: ModelRoute;
    }
  | {
      source: "estimated";
      estimatedPostCompactionTokens: number;
    };

export interface SessionUsageSummary {
  totals: AssistantStepUsage;
  hasBilledUsage: boolean;
  cacheHitPercent: string | null;
  turns: number;
  steps: number;
  llmMs: number;
  compactions: number;
  latestContext: LatestContextSample;
}

export interface TurnUsageSummary {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  billedInputTokens: number;
  totalTokens: number;
  costTotal: number;
  cacheHitPercent: string | null;
  routes?: readonly ModelRoute[];
}

export interface ContextOccupancyView {
  usedTokens: number;
  contextWindow: number;
  percent: number;
  ringRatio: number;
  tone: "normal" | "warn" | "danger";
  source: "provider" | "estimated";
  lastOutputTokens?: number;
  modelChangedSinceSample: boolean;
  formattedUsed: string;
  formattedWindow: string;
}

export interface TurnUsageStepInput {
  streaming?: boolean;
  bgStep?: unknown;
  stepUsage?: AssistantStepUsage;
  modelRoute?: ModelRoute;
}

const MAX_COMPACTED_USAGE_BYTES = 1024;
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

function addSafeIntCapped(left: number, right: number): number {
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

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

/**
 * Compact decimal token count: `517` / `12.2K` / `517K` / `1M` / `1.2M`.
 * Promotes `>= 999,500` directly into the `M` branch so `"1000K"` never renders.
 */
export function formatCompactTokens(value: number): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "0";
  const rounded = Math.round(value);
  if (rounded < 1_000) return String(rounded);
  const scaled = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10);
  if (rounded < 999_500) return `${scaled(rounded / 1_000)}K`;
  return `${scaled(rounded / 1_000_000)}M`;
}

/** Exact integer token count with US-style comma grouping (e.g., `128,412`). */
export function formatExactTokens(value: number): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "0";
  const digits = String(Math.round(value));
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end));
  }
  return groups.join(",");
}

function formatCacheHitPercentBigInt(
  read: bigint,
  prompt: bigint,
  decimalPlaces: 0 | 1 = 0,
): string | null {
  if (read < 0n || prompt <= 0n) return null;
  const r = read > prompt ? prompt : read;
  const p = prompt;
  const missed = p - r;
  if (missed === 0n) return "100";

  const initScale = decimalPlaces === 0 ? 100n : 1000n;
  const units = (2n * r * initScale + p) / (2n * p);
  if (units < initScale) {
    if (decimalPlaces === 0) return String(units);
    const whole = units / 10n;
    const tenths = units % 10n;
    return tenths === 0n ? String(whole) : `${whole}.${tenths}`;
  }

  let decimals = 1;
  let factor = 10n;
  let scale = 1000n;
  while (2n * missed * scale <= p) {
    decimals += 1;
    factor *= 10n;
    scale *= 10n;
  }
  const hiUnits = (2n * r * scale + p) / (2n * p);
  const whole = hiUnits / factor;
  const frac = String(hiUnits % factor).padStart(decimals, "0");
  return `${whole}.${frac}`;
}

/**
 * Overflow-free adaptive-precision cache hit share using exact `BigInt` math.
 * Never rounds a partial hit up to `"100"`: when rounding at `decimalPlaces`
 * would reach `100%`, increases precision to the minimum number of decimal
 * places needed to stay strictly below `100%` (e.g., `99.5`, `99.95`, `99.995`).
 */
export function formatCacheHitPercent(
  cacheReadTokens: number,
  promptTokens: number,
  decimalPlaces: 0 | 1 = 0,
): string | null {
  const read = normalizeNonNegSafeInt(cacheReadTokens);
  const prompt = normalizeNonNegSafeInt(promptTokens);
  if (read === undefined || prompt === undefined || prompt === 0) return null;
  return formatCacheHitPercentBigInt(BigInt(read), BigInt(prompt), decimalPlaces);
}

/** Compact duration: `<0.1s` / `45.2s` / `2m42s` (no `"60s"` boundary glitch). */
export function formatCompactDuration(ms: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "0s";
  const tenths = Math.round(ms / 100);
  if (tenths === 0) return "<0.1s";
  if (tenths < 600) return `${tenths / 10}s`;
  const wholeSeconds = Math.round(ms / 1_000);
  return `${Math.floor(wholeSeconds / 60)}m${wholeSeconds % 60}s`;
}

/** Compact USD cost; returns `null` when unknown or zero (`<= 0`). */
export function formatUsdCost(usd: number): string | null {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return null;
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 0.9995) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

/**
 * Strictly validate an `AssistantMessage.usage` object into disjoint buckets.
 * Mirrors `control-plane/brain/usage-summary.ts#parseAssistantUsage` 1-to-1.
 */
export function extractAssistantStepUsage(rawMessage: unknown): AssistantStepUsage | undefined {
  if (!rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage)) return undefined;
  const usage = (rawMessage as Record<string, unknown>).usage;
  if (!isPlainObject(usage)) return undefined;

  const uncachedInputTokens = normalizeNonNegSafeInt(usage.input);
  const outputTokens = normalizeNonNegSafeInt(usage.output);
  const cacheReadTokens = normalizeNonNegSafeInt(usage.cacheRead);
  const cacheWriteTokens = normalizeNonNegSafeInt(usage.cacheWrite);
  if (
    uncachedInputTokens === undefined ||
    outputTokens === undefined ||
    cacheReadTokens === undefined ||
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }

  let reasoningTokens = 0;
  if (usage.reasoning !== undefined) {
    const parsedReasoning = normalizeNonNegSafeInt(usage.reasoning);
    if (parsedReasoning === undefined || parsedReasoning > outputTokens) {
      return undefined;
    }
    reasoningTokens = parsedReasoning;
  }

  const billedInputTokens = addSafeIntStrict(
    addSafeIntStrict(uncachedInputTokens, cacheReadTokens) ?? Number.NaN,
    cacheWriteTokens,
  );
  if (billedInputTokens === undefined) return undefined;
  const totalTokens = addSafeIntStrict(billedInputTokens, outputTokens);
  if (totalTokens === undefined) return undefined;

  const costTotal = parseOptionalCostTotal(usage.cost);
  return {
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    billedInputTokens,
    totalTokens,
    costTotal,
  };
}

export function extractAssistantModelRoute(rawMessage: unknown): ModelRoute | undefined {
  if (!rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage)) return undefined;
  const rec = rawMessage as Record<string, unknown>;
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
  const model = typeof rec.model === "string" ? rec.model.trim() : "";
  if (!provider || !model) return undefined;
  return { provider, model };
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
  if (utf8ByteLength(JSON.stringify(snapshot)) > MAX_COMPACTED_USAGE_BYTES) {
    return undefined;
  }
  return snapshot;
}

function estimateCompactionExtraChars(message: Record<string, unknown>): number {
  if (message.role !== "custom" || message.customType !== "context-compaction") return 0;
  const details = message.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return 0;
  const rec = details as Record<string, unknown>;
  let extra = 0;

  const userText = rec.userText;
  if (userText && typeof userText === "object" && !Array.isArray(userText)) {
    const msgs = (userText as Record<string, unknown>).messages;
    if (Array.isArray(msgs)) {
      for (const turn of msgs) {
        if (!Array.isArray(turn)) continue;
        extra += 24;
        for (const part of turn) {
          if (typeof part === "string") extra += part.length + 8;
        }
      }
    }
  }

  const plan = rec.sessionPlan;
  if (plan && typeof plan === "object" && !Array.isArray(plan)) {
    const planRec = plan as Record<string, unknown>;
    if (Array.isArray(planRec.steps) && planRec.steps.length > 0) {
      extra += 120;
      if (typeof planRec.goal === "string") extra += planRec.goal.length + 8;
      for (const step of planRec.steps) {
        if (!step || typeof step !== "object") continue;
        const stepRec = step as Record<string, unknown>;
        if (typeof stepRec.title === "string") extra += stepRec.title.length + 16;
        if (typeof stepRec.note === "string") extra += stepRec.note.length + 4;
      }
    }
  }
  return extra;
}

function estimateMessageChars(message: unknown): number {
  if (!message || typeof message !== "object" || Array.isArray(message)) return 0;
  const rec = message as Record<string, unknown>;
  const extra = estimateCompactionExtraChars(rec);
  const content = rec.content;
  if (typeof content === "string") return content.length + extra;
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (typeof part === "string") {
        total += part.length;
      } else if (part && typeof part === "object") {
        const partRec = part as Record<string, unknown>;
        if (typeof partRec.text === "string") total += partRec.text.length;
        else if (typeof partRec.thinking === "string") total += partRec.thinking.length;
        else {
          try {
            total += JSON.stringify(part).length;
          } catch {
            total += 64;
          }
        }
      }
    }
    return total + extra;
  }
  try {
    return JSON.stringify(content ?? "").length + extra;
  } catch {
    return 64 + extra;
  }
}

/** Heuristic post-compaction token estimate mirroring `context-compaction.ts#estimateHistoryTokens`. */
export function estimateCommittedTokens(committed: readonly unknown[]): number {
  let chars = 0;
  for (const entry of committed) {
    chars += estimateMessageChars(entry) + 24;
  }
  return Math.ceil(chars / 3.5);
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

/**
 * Derive whole-session cumulative token usage, cache hit rate, activity totals,
 * and context-pressure anchor from committed Raft history entries.
 */
export function deriveSessionUsage(committed: readonly unknown[]): SessionUsageSummary {
  const firstEntry = committed.length > 0 && committed[0] && typeof committed[0] === "object" && !Array.isArray(committed[0])
    ? (committed[0] as Record<string, unknown>)
    : undefined;
  const hasCompactionHeader = Boolean(
    firstEntry && firstEntry.role === "custom" && firstEntry.customType === "context-compaction",
  );
  const compactedUsage = hasCompactionHeader && isPlainObject(firstEntry?.details)
    ? readCompactedUsageSnapshot(firstEntry.details.compactedUsage)
    : undefined;
  const compactionTimestamp = hasCompactionHeader && typeof firstEntry?.timestamp === "number" && Number.isFinite(firstEntry.timestamp)
    ? firstEntry.timestamp
    : undefined;

  let uncachedInputTokens = compactedUsage?.uncachedInputTokens ?? 0;
  let outputTokens = compactedUsage?.outputTokens ?? 0;
  let cacheReadTokens = compactedUsage?.cacheReadTokens ?? 0;
  let cacheWriteTokens = compactedUsage?.cacheWriteTokens ?? 0;
  let reasoningTokens = compactedUsage?.reasoningTokens ?? 0;
  let costTotal = compactedUsage?.costTotal ?? 0;
  let turns = compactedUsage?.turns ?? 0;
  let steps = compactedUsage?.steps ?? 0;
  let llmMs = compactedUsage?.llmMs ?? 0;
  let inAssistantTurn = compactedUsage?.openTurnAtCut ?? false;
  const compactions = compactedUsage?.compactions ?? (hasCompactionHeader ? 1 : 0);
  let inputBucketSaturated =
    uncachedInputTokens === Number.MAX_SAFE_INTEGER ||
    cacheReadTokens === Number.MAX_SAFE_INTEGER ||
    cacheWriteTokens === Number.MAX_SAFE_INTEGER;

  let latestProviderContext:
    | {
        source: "provider";
        lastPromptTokens: number;
        lastOutputTokens: number;
        lastModel?: ModelRoute;
      }
    | undefined;

  const startIndex = hasCompactionHeader ? 1 : 0;
  for (let i = startIndex; i < committed.length; i++) {
    const raw = committed[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const msg = raw as Record<string, unknown>;
    const role = msg.role;

    if (role === "assistant") {
      steps = addSafeIntCapped(steps, 1);
      if (!inAssistantTurn) {
        turns = addSafeIntCapped(turns, 1);
      }
      inAssistantTurn = hasAssistantToolCalls(msg) && !isInterruptedAssistantStop(msg.stopReason);
      const durationMs = normalizeNonNegSafeInt(msg.durationMs) ?? 0;
      llmMs = addSafeIntCapped(llmMs, durationMs);

      const parsed = extractAssistantStepUsage(msg);
      if (parsed) {
        if (
          !Number.isSafeInteger(uncachedInputTokens + parsed.uncachedInputTokens) ||
          !Number.isSafeInteger(cacheReadTokens + parsed.cacheReadTokens) ||
          !Number.isSafeInteger(cacheWriteTokens + parsed.cacheWriteTokens)
        ) {
          inputBucketSaturated = true;
        }
        uncachedInputTokens = addSafeIntCapped(uncachedInputTokens, parsed.uncachedInputTokens);
        outputTokens = addSafeIntCapped(outputTokens, parsed.outputTokens);
        cacheReadTokens = addSafeIntCapped(cacheReadTokens, parsed.cacheReadTokens);
        cacheWriteTokens = addSafeIntCapped(cacheWriteTokens, parsed.cacheWriteTokens);
        reasoningTokens = addSafeIntCapped(reasoningTokens, parsed.reasoningTokens);
        costTotal = addSafeCost(costTotal, parsed.costTotal);

        if (parsed.billedInputTokens > 0) {
          let isFreshAfterCompaction = true;
          if (compactedUsage) {
            isFreshAfterCompaction = i > compactedUsage.retainedMessagesAtCut;
          } else if (hasCompactionHeader) {
            const msgTs = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) ? msg.timestamp : undefined;
            isFreshAfterCompaction = msgTs !== undefined && compactionTimestamp !== undefined && msgTs >= compactionTimestamp;
          }
          if (isFreshAfterCompaction) {
            const route = extractAssistantModelRoute(msg);
            latestProviderContext = {
              source: "provider",
              lastPromptTokens: parsed.billedInputTokens,
              lastOutputTokens: parsed.outputTokens,
              ...(route ? { lastModel: route } : {}),
            };
          }
        }
      }
    } else if (role === "toolResult") {
      // Continuation of active tool-using turn; preserve inAssistantTurn.
    } else if (
      role === "custom" &&
      (msg.customType === "node-bg-result" || msg.customType === "node-watcher-progress")
    ) {
      // Mid-turn background watcher events coalesce into the active turn.
    } else {
      inAssistantTurn = false;
    }
  }

  const billedInputTokens = addSafeIntCapped(
    addSafeIntCapped(uncachedInputTokens, cacheReadTokens),
    cacheWriteTokens,
  );
  const totalTokens = addSafeIntCapped(billedInputTokens, outputTokens);
  const hasBilledUsage = billedInputTokens > 0 || outputTokens > 0;
  const exactPromptBigInt =
    BigInt(uncachedInputTokens) + BigInt(cacheReadTokens) + BigInt(cacheWriteTokens);
  const cacheHitPercent = inputBucketSaturated
    ? null
    : formatCacheHitPercentBigInt(BigInt(cacheReadTokens), exactPromptBigInt, 0);

  let latestContext: LatestContextSample;
  if (latestProviderContext) {
    latestContext = latestProviderContext;
  } else if (hasCompactionHeader && committed.length > 0) {
    latestContext = {
      source: "estimated",
      estimatedPostCompactionTokens: estimateCommittedTokens(committed),
    };
  } else {
    latestContext = { source: "none" };
  }

  return {
    totals: {
      uncachedInputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      billedInputTokens,
      totalTokens,
      costTotal,
    },
    hasBilledUsage,
    cacheHitPercent,
    turns,
    steps,
    llmMs,
    compactions,
    latestContext,
  };
}

/**
 * Aggregate exact per-turn token usage across all assistant steps in one
 * coalesced thread turn. Fails closed (`null`) if any step (including trailing
 * `bgStep`) is still streaming, if any assistant step lacks validated usage,
 * on safe-integer overflow, or when the turn consumed zero billed tokens.
 */
export function deriveTurnUsage(steps: readonly TurnUsageStepInput[]): TurnUsageSummary | null {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  if (steps.some((step) => Boolean(step.streaming))) return null;

  const assistantSteps = steps.filter((step) => !step.bgStep);
  if (assistantSteps.length === 0) return null;

  let uncachedInputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let costTotal = 0;

  let allBilledAttributed = true;
  const uniqueRoutes = new Map<string, ModelRoute>();

  for (const step of assistantSteps) {
    const usage = step.stepUsage;
    if (!usage) return null;

    const nextInput = addSafeIntStrict(uncachedInputTokens, usage.uncachedInputTokens);
    const nextOutput = addSafeIntStrict(outputTokens, usage.outputTokens);
    const nextCacheRead = addSafeIntStrict(cacheReadTokens, usage.cacheReadTokens);
    const nextCacheWrite = addSafeIntStrict(cacheWriteTokens, usage.cacheWriteTokens);
    const nextReasoning = addSafeIntStrict(reasoningTokens, usage.reasoningTokens);
    if (
      nextInput === undefined ||
      nextOutput === undefined ||
      nextCacheRead === undefined ||
      nextCacheWrite === undefined ||
      nextReasoning === undefined
    ) {
      return null;
    }

    uncachedInputTokens = nextInput;
    outputTokens = nextOutput;
    cacheReadTokens = nextCacheRead;
    cacheWriteTokens = nextCacheWrite;
    reasoningTokens = nextReasoning;
    costTotal = addSafeCost(costTotal, usage.costTotal);

    if (usage.totalTokens > 0) {
      if (step.modelRoute) {
        uniqueRoutes.set(`${step.modelRoute.provider}\0${step.modelRoute.model}`, step.modelRoute);
      } else {
        allBilledAttributed = false;
      }
    }
  }

  const billedInputTokens = addSafeIntStrict(
    addSafeIntStrict(uncachedInputTokens, cacheReadTokens) ?? Number.NaN,
    cacheWriteTokens,
  );
  if (billedInputTokens === undefined) return null;
  const totalTokens = addSafeIntStrict(billedInputTokens, outputTokens);
  if (totalTokens === undefined || totalTokens === 0) return null;

  const routes = allBilledAttributed && uniqueRoutes.size > 0 ? [...uniqueRoutes.values()] : undefined;

  return {
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    billedInputTokens,
    totalTokens,
    costTotal,
    cacheHitPercent: formatCacheHitPercent(cacheReadTokens, billedInputTokens, 1),
    ...(routes ? { routes } : {}),
  };
}

/**
 * Derive context window occupancy from the latest fresh provider prompt sample
 * (or post-compaction estimate) and the unfiltered catalog's `contextWindow`.
 */
export function deriveContextOccupancy(
  latestContext: LatestContextSample,
  currentModel: { provider: string; id: string } | undefined,
  contextWindow: number | undefined,
): ContextOccupancyView | null {
  if (
    latestContext.source === "none" ||
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return null;
  }

  const usedTokens =
    latestContext.source === "provider"
      ? latestContext.lastPromptTokens
      : latestContext.estimatedPostCompactionTokens;
  if (!Number.isFinite(usedTokens) || usedTokens < 0) return null;

  const rawRatio = usedTokens / contextWindow;
  const percent = Math.round(rawRatio * 100);
  const ringRatio = Math.min(1, Math.max(0, rawRatio));
  const tone: ContextOccupancyView["tone"] =
    percent >= 90 ? "danger" : percent >= 75 ? "warn" : "normal";

  const modelChangedSinceSample = Boolean(
    latestContext.source === "provider" &&
      currentModel &&
      latestContext.lastModel &&
      (currentModel.provider !== latestContext.lastModel.provider ||
        currentModel.id !== latestContext.lastModel.model),
  );

  return {
    usedTokens,
    contextWindow,
    percent,
    ringRatio,
    tone,
    source: latestContext.source,
    ...(latestContext.source === "provider" ? { lastOutputTokens: latestContext.lastOutputTokens } : {}),
    modelChangedSinceSample,
    formattedUsed: formatCompactTokens(usedTokens),
    formattedWindow: formatTokenCount(contextWindow) ?? formatCompactTokens(contextWindow),
  };
}
