import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_USAGE_DISPLAY_MODE,
  deriveContextOccupancy,
  deriveSessionUsage,
  deriveTurnUsage,
  estimateCommittedTokens,
  extractAssistantStepUsage,
  formatCacheHitPercent,
  formatCompactDuration,
  formatCompactTokens,
  formatExactTokens,
  formatUsdCost,
  loadUsageDisplayMode,
  readCompactedUsageSnapshot,
  saveUsageDisplayMode,
  USAGE_DISPLAY_MODE_STORAGE_KEY,
} from "./session-usage.ts";

function makeAssistantEntry(overrides: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Done." }],
    provider: "deepseek",
    model: "deepseek-chat",
    stopReason: "stop",
    timestamp: 2000,
    durationMs: 450,
    usage: {
      input: 100,
      output: 50,
      cacheRead: 900,
      cacheWrite: 0,
      totalTokens: 1050,
      cost: { input: 0.0001, output: 0.0002, cacheRead: 0.00005, cacheWrite: 0, total: 0.00035 },
    },
    ...overrides,
  };
}

test("formatCacheHitPercent uses exact BigInt math and never rounds a partial hit up to 100%", () => {
  assert.equal(formatCacheHitPercent(0, 0), null);
  assert.equal(formatCacheHitPercent(0, 1000), "0");
  assert.equal(formatCacheHitPercent(500, 1000), "50");
  assert.equal(formatCacheHitPercent(500, 1000, 1), "50");
  assert.equal(formatCacheHitPercent(853, 1000, 1), "85.3");

  // High cache-hit boundary: 99.49% stays integer 99 at dp=0, 99.5 at dp=1.
  assert.equal(formatCacheHitPercent(9949, 10000, 0), "99");
  assert.equal(formatCacheHitPercent(9949, 10000, 1), "99.5");

  // Half-up partial hits that would round to 100% automatically add minimum distinguishing decimals.
  assert.equal(formatCacheHitPercent(9950, 10000, 0), "99.5");
  assert.equal(formatCacheHitPercent(9995, 10000, 0), "99.95");
  assert.equal(formatCacheHitPercent(9995, 10000, 1), "99.95");
  assert.equal(formatCacheHitPercent(99995, 100000, 0), "99.995");
  assert.equal(formatCacheHitPercent(999_999_999_999, 1_000_000_000_000, 0), "99.9999999999");

  // True 100% hit carries no trailing decimals; cacheRead > prompt clamps safely without looping.
  assert.equal(formatCacheHitPercent(10000, 10000, 0), "100");
  assert.equal(formatCacheHitPercent(10000, 10000, 1), "100");
  assert.equal(formatCacheHitPercent(12000, 10000, 0), "100");

  // Invalid inputs return null.
  assert.equal(formatCacheHitPercent(-1, 100), null);
  assert.equal(formatCacheHitPercent(Number.NaN, 100), null);
  assert.equal(formatCacheHitPercent(10, 10.5), null);
});

test("compact token, exact token, duration, and USD cost formatters handle boundaries cleanly", () => {
  assert.equal(formatCompactTokens(0), "0");
  assert.equal(formatCompactTokens(517), "517");
  assert.equal(formatCompactTokens(1_000), "1K");
  assert.equal(formatCompactTokens(12_200), "12.2K");
  assert.equal(formatCompactTokens(517_400), "517K");
  // No "1000K" glitch.
  assert.equal(formatCompactTokens(999_500), "1M");
  assert.equal(formatCompactTokens(1_240_000), "1.2M");

  assert.equal(formatExactTokens(0), "0");
  assert.equal(formatExactTokens(999), "999");
  assert.equal(formatExactTokens(128_412), "128,412");
  assert.equal(formatExactTokens(1_234_567), "1,234,567");

  assert.equal(formatCompactDuration(0), "0s");
  assert.equal(formatCompactDuration(30), "<0.1s");
  assert.equal(formatCompactDuration(450), "0.5s");
  assert.equal(formatCompactDuration(45_200), "45.2s");
  // No "60s" glitch.
  assert.equal(formatCompactDuration(59_960), "1m0s");
  assert.equal(formatCompactDuration(162_000), "2m42s");

  assert.equal(formatUsdCost(0), null);
  assert.equal(formatUsdCost(-1), null);
  assert.equal(formatUsdCost(Number.NaN), null);
  assert.equal(formatUsdCost(0.00005), "<$0.0001");
  assert.equal(formatUsdCost(0.0042), "$0.0042");
  assert.equal(formatUsdCost(0.1234), "$0.123");
  // No "$1.000" glitch.
  assert.equal(formatUsdCost(0.9996), "$1.00");
  assert.equal(formatUsdCost(12.345), "$12.35");
});

test("extractAssistantStepUsage enforces disjoint buckets, reasoning bounds, and non-fatal cost", () => {
  // Bedrock-like fallback where wire totalTokens omits cache buckets -> derived from 4 disjoint buckets.
  const bedrock = extractAssistantStepUsage({
    role: "assistant",
    usage: { input: 100, output: 40, cacheRead: 900, cacheWrite: 50, totalTokens: 140 },
  });
  assert.deepEqual(bedrock, {
    uncachedInputTokens: 100,
    outputTokens: 40,
    cacheReadTokens: 900,
    cacheWriteTokens: 50,
    reasoningTokens: 0,
    billedInputTokens: 1050,
    totalTokens: 1090,
    costTotal: 0,
  });

  // reasoning === 0 (OpenAI/Google non-reasoning models) accepted; reasoning > output rejected.
  assert.ok(extractAssistantStepUsage({ role: "assistant", usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 } }));
  assert.equal(
    extractAssistantStepUsage({ role: "assistant", usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 21 } }),
    undefined,
  );
  // Negative input (un-clamped Google edge) rejected.
  assert.equal(
    extractAssistantStepUsage({ role: "assistant", usage: { input: -5, output: 10, cacheRead: 100, cacheWrite: 0 } }),
    undefined,
  );
});

test("deriveSessionUsage handles empty/error-only sessions, multi-step turns, length stops, and post-compaction freshness gating", () => {
  // Empty session.
  const empty = deriveSessionUsage([]);
  assert.equal(empty.hasBilledUsage, false);
  assert.equal(empty.cacheHitPercent, null);
  assert.equal(empty.turns, 0);
  assert.equal(empty.steps, 0);
  assert.deepEqual(empty.latestContext, { source: "none" });

  // Error-only session (createErrorAssistantMessage with all-zero usage) hides usage pill & context meter.
  const failedOnly = deriveSessionUsage([
    { role: "user", content: "hi", timestamp: 1000 },
    makeAssistantEntry({
      stopReason: "error",
      errorMessage: "429",
      durationMs: 100,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
    }),
  ]);
  assert.equal(failedOnly.hasBilledUsage, false);
  assert.equal(failedOnly.cacheHitPercent, null);
  assert.equal(failedOnly.turns, 1);
  assert.equal(failedOnly.steps, 1);
  assert.deepEqual(failedOnly.latestContext, { source: "none" });

  // Multi-step turn + trailing zero-usage error must NOT clobber latestContext!
  const withTrailingErr = deriveSessionUsage([
    { role: "user", content: "check nodes", timestamp: 1000 },
    makeAssistantEntry({
      content: [{ type: "toolCall", id: "tc1", name: "node_status", arguments: {} }],
      stopReason: "toolUse",
      usage: { input: 500, output: 40, cacheRead: 4500, cacheWrite: 0, totalTokens: 5040, cost: { total: 0.002 } },
    }),
    { role: "toolResult", toolCallId: "tc1", toolName: "node_status", content: [{ type: "text", text: "ok" }], isError: false },
    makeAssistantEntry({
      stopReason: "length",
      content: [{ type: "toolCall", id: "tc2", name: "node_exec", arguments: {} }],
      usage: { input: 200, output: 100, cacheRead: 5800, cacheWrite: 0, totalTokens: 6100, cost: { total: 0.003 } },
    }),
    // Next turn starts cleanly because stopReason="length" closed the prior turn.
    makeAssistantEntry({
      stopReason: "error",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
    }),
  ]);
  assert.equal(withTrailingErr.turns, 2);
  assert.equal(withTrailingErr.steps, 3);
  assert.equal(withTrailingErr.totals.billedInputTokens, 5000 + 6000);
  assert.equal(withTrailingErr.totals.cacheReadTokens, 4500 + 5800);
  assert.equal(withTrailingErr.cacheHitPercent, "94");
  assert.deepEqual(withTrailingErr.latestContext, {
    source: "provider",
    lastPromptTokens: 6000,
    lastOutputTokens: 100,
    lastModel: { provider: "deepseek", model: "deepseek-chat" },
  });

  // Post-compaction: history[0] is context-compaction with 2 retained pre-compaction messages
  // (including a huge 96K pre-compaction assistant!). ContextMeter MUST fall back to "estimated"
  // until an assistant appears at index > retainedMessagesAtCut!
  const compactedHeader = {
    role: "custom",
    customType: "context-compaction",
    content: "Compact summary of earlier work.",
    timestamp: 5000,
    details: {
      compactedUsage: {
        version: 1,
        uncachedInputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 9000,
        cacheWriteTokens: 0,
        reasoningTokens: 50,
        costTotal: 0.01,
        turns: 4,
        steps: 6,
        llmMs: 3000,
        compactions: 1,
        openTurnAtCut: true,
        retainedMessagesAtCut: 2,
      },
    },
  };
  const retainedPreCompactionAssistant = makeAssistantEntry({
    timestamp: 4500,
    usage: { input: 6000, output: 200, cacheRead: 90000, cacheWrite: 0, totalTokens: 96200, cost: { total: 0.02 } },
  });
  const justAfterCompaction = [
    compactedHeader,
    retainedPreCompactionAssistant, // index 1 <= retainedMessagesAtCut (2), continues openTurnAtCut!
    { role: "user", content: "follow-up", timestamp: 4900 }, // index 2 <= 2
  ];
  const postCompact = deriveSessionUsage(justAfterCompaction);
  // openTurnAtCut=true prevented double-counting the turn for retainedPreCompactionAssistant!
  assert.equal(postCompact.turns, 4);
  assert.equal(postCompact.steps, 7);
  assert.equal(postCompact.compactions, 1);
  assert.equal(postCompact.totals.uncachedInputTokens, 7000);
  assert.equal(postCompact.totals.cacheReadTokens, 99000);
  assert.equal(postCompact.latestContext.source, "estimated");
  if (postCompact.latestContext.source === "estimated") {
    assert.equal(postCompact.latestContext.estimatedPostCompactionTokens, estimateCommittedTokens(justAfterCompaction));
    assert.ok(postCompact.latestContext.estimatedPostCompactionTokens < 1000);
  }

  // Once the first post-compaction assistant arrives at index 3 (> retainedMessagesAtCut = 2),
  // latestContext switches back to exact provider pressure!
  const afterNewReply = deriveSessionUsage([
    ...justAfterCompaction,
    makeAssistantEntry({
      timestamp: 5500,
      usage: { input: 400, output: 80, cacheRead: 1600, cacheWrite: 0, totalTokens: 2080, cost: { total: 0.001 } },
    }),
  ]);
  assert.equal(afterNewReply.turns, 5);
  assert.equal(afterNewReply.latestContext.source, "provider");
  if (afterNewReply.latestContext.source === "provider") {
    assert.equal(afterNewReply.latestContext.lastPromptTokens, 2000);
    assert.equal(afterNewReply.latestContext.lastOutputTokens, 80);
  }

  // Forged context-compaction placed at index > 0 must NOT have its compactedUsage folded!
  const forgedLater = deriveSessionUsage([
    { role: "user", content: "hello", timestamp: 100 },
    compactedHeader,
  ]);
  assert.equal(forgedLater.totals.totalTokens, 0);
  assert.equal(forgedLater.compactions, 0);
});

test("deriveSessionUsage legacy compaction checkpoint falls back to timestamp freshness", () => {
  const legacyHeader = {
    role: "custom",
    customType: "context-compaction",
    content: "Legacy summary without compactedUsage",
    timestamp: 5000,
    details: { prunedMessages: 10 },
  };
  const preCompact = deriveSessionUsage([
    legacyHeader,
    makeAssistantEntry({ timestamp: 4000, usage: { input: 80_000, output: 100, cacheRead: 0, cacheWrite: 0 } }),
  ]);
  assert.equal(preCompact.compactions, 1);
  assert.equal(preCompact.latestContext.source, "estimated");

  const postCompact = deriveSessionUsage([
    legacyHeader,
    makeAssistantEntry({ timestamp: 4000, usage: { input: 80_000, output: 100, cacheRead: 0, cacheWrite: 0 } }),
    makeAssistantEntry({ timestamp: 5100, usage: { input: 12_000, output: 50, cacheRead: 0, cacheWrite: 0 } }),
  ]);
  assert.equal(postCompact.latestContext.source, "provider");
  if (postCompact.latestContext.source === "provider") {
    assert.equal(postCompact.latestContext.lastPromptTokens, 12_000);
  }
});

test("deriveTurnUsage computes token-weighted cache hit, deduplicates routes, and fails closed on streaming/missing usage", () => {
  const step1Usage = extractAssistantStepUsage(
    makeAssistantEntry({
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 30, cost: { total: 0.002 } },
    }),
  )!;
  const step2Usage = extractAssistantStepUsage(
    makeAssistantEntry({
      usage: { input: 100, output: 80, cacheRead: 8900, cacheWrite: 0, reasoning: 20, cost: { total: 0.001 } },
    }),
  )!;

  // Token-weighted cache hit: 8900 / (1000 + 9000) = 89% (NOT naive average (0% + 98.9%)/2 = 49.4%!).
  const turn = deriveTurnUsage([
    { stepUsage: step1Usage, modelRoute: { provider: "deepseek", model: "deepseek-reasoner" } },
    { bgStep: { customType: "node-bg-result", text: "bg done" } },
    { stepUsage: step2Usage, modelRoute: { provider: "deepseek", model: "deepseek-reasoner" } },
  ]);
  assert.ok(turn);
  assert.equal(turn.uncachedInputTokens, 1100);
  assert.equal(turn.cacheReadTokens, 8900);
  assert.equal(turn.billedInputTokens, 10000);
  assert.equal(turn.outputTokens, 180);
  assert.equal(turn.reasoningTokens, 50);
  assert.equal(turn.totalTokens, 10180);
  assert.equal(turn.cacheHitPercent, "89");
  assert.deepEqual(turn.routes, [{ provider: "deepseek", model: "deepseek-reasoner" }]);

  // Trailing streaming bgStep must fail closed BEFORE bgStep filtering!
  assert.equal(
    deriveTurnUsage([
      { stepUsage: step1Usage, modelRoute: { provider: "deepseek", model: "deepseek-chat" } },
      { bgStep: { customType: "node-watcher-progress", text: "still running" }, streaming: true },
    ]),
    null,
  );

  // Uncommitted RUN_ERROR partial (stepUsage === undefined) fails closed!
  assert.equal(
    deriveTurnUsage([
      { stepUsage: step1Usage, modelRoute: { provider: "deepseek", model: "deepseek-chat" } },
      { stepUsage: undefined },
    ]),
    null,
  );

  // Committed zero-usage error stub after billed step1 preserves step1; all-zero turn returns null.
  const zeroUsage = extractAssistantStepUsage(
    makeAssistantEntry({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } }),
  )!;
  const afterZeroErr = deriveTurnUsage([
    { stepUsage: step1Usage, modelRoute: { provider: "deepseek", model: "deepseek-chat" } },
    { stepUsage: zeroUsage },
  ]);
  assert.ok(afterZeroErr);
  assert.equal(afterZeroErr.totalTokens, 1100);
  assert.equal(deriveTurnUsage([{ stepUsage: zeroUsage }]), null);
});

test("deriveContextOccupancy handles provider samples, model switches, post-compaction estimates, and overflow clamping", () => {
  assert.equal(deriveContextOccupancy({ source: "none" }, { provider: "deepseek", id: "deepseek-chat" }, 128_000), null);
  assert.equal(
    deriveContextOccupancy(
      { source: "provider", lastPromptTokens: 64_000, lastOutputTokens: 200 },
      { provider: "deepseek", id: "deepseek-chat" },
      undefined,
    ),
    null,
  );

  const normal = deriveContextOccupancy(
    {
      source: "provider",
      lastPromptTokens: 57_600,
      lastOutputTokens: 400,
      lastModel: { provider: "deepseek", model: "deepseek-chat" },
    },
    { provider: "deepseek", id: "deepseek-chat" },
    128_000,
  );
  assert.ok(normal);
  assert.equal(normal.percent, 45);
  assert.equal(normal.tone, "normal");
  assert.equal(normal.modelChangedSinceSample, false);
  assert.equal(normal.formattedUsed, "57.6K");
  assert.equal(normal.formattedWindow, "128K");

  // Model switched after sample + overflow > 100% clamps ringRatio to 1 and uses danger tone.
  const switched = deriveContextOccupancy(
    {
      source: "provider",
      lastPromptTokens: 150_000,
      lastOutputTokens: 100,
      lastModel: { provider: "anthropic", model: "claude-opus" },
    },
    { provider: "deepseek", id: "deepseek-chat" },
    128_000,
  );
  assert.ok(switched);
  assert.equal(switched.percent, 117);
  assert.equal(switched.ringRatio, 1);
  assert.equal(switched.tone, "danger");
  assert.equal(switched.modelChangedSinceSample, true);

  // Under "estimated", modelChangedSinceSample is always false.
  const estimated = deriveContextOccupancy(
    { source: "estimated", estimatedPostCompactionTokens: 18_400 },
    { provider: "deepseek", id: "deepseek-chat" },
    128_000,
  );
  assert.ok(estimated);
  assert.equal(estimated.source, "estimated");
  assert.equal(estimated.modelChangedSinceSample, false);
});

test("UsageDisplayMode storage persistence handles valid, invalid, missing, and throwing storage", () => {
  const map = new Map<string, string>();
  const storage: Pick<Storage, "getItem" | "setItem"> = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
  };
  assert.equal(loadUsageDisplayMode(null), DEFAULT_USAGE_DISPLAY_MODE);
  assert.equal(loadUsageDisplayMode(storage), "detailed");

  saveUsageDisplayMode(storage, "compact");
  assert.equal(map.get(USAGE_DISPLAY_MODE_STORAGE_KEY), "compact");
  assert.equal(loadUsageDisplayMode(storage), "compact");

  map.set(USAGE_DISPLAY_MODE_STORAGE_KEY, "invalid-value");
  assert.equal(loadUsageDisplayMode(storage), DEFAULT_USAGE_DISPLAY_MODE);

  const throwingStorage: Pick<Storage, "getItem" | "setItem"> = {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("quota"); },
  };
  assert.equal(loadUsageDisplayMode(throwingStorage), DEFAULT_USAGE_DISPLAY_MODE);
  assert.doesNotThrow(() => saveUsageDisplayMode(throwingStorage, "compact"));

  // Strict snapshot validation rejects -0, compactions:0, and extra keys.
  const baseSnap = {
    version: 1,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costTotal: 0,
    turns: 0,
    steps: 0,
    llmMs: 0,
    compactions: 1,
    openTurnAtCut: false,
    retainedMessagesAtCut: 0,
  };
  assert.deepEqual(readCompactedUsageSnapshot(baseSnap), baseSnap);
  assert.equal(readCompactedUsageSnapshot({ ...baseSnap, uncachedInputTokens: -0 }), undefined);
  assert.equal(readCompactedUsageSnapshot({ ...baseSnap, compactions: 0 }), undefined);
  assert.equal(readCompactedUsageSnapshot({ ...baseSnap, extra: true }), undefined);
});

test("deriveSessionUsage uses exact BigInt denominator when total prompt exceeds MAX_SAFE_INTEGER and returns null if an individual input bucket saturates", () => {
  // Individually valid steps whose combined prompt (5e15 + 9_007_199_254_740_991) exceeds MAX_SAFE_INTEGER,
  // while each individual bucket remains exact (< MAX_SAFE_INTEGER):
  // True cache hit rate = 9_007_199_254_740_991 / 14_007_199_254_740_991 ≈ 64.30% -> "64" (NEVER false "100"!).
  const hugeUnsaturated = deriveSessionUsage([
    makeAssistantEntry({
      usage: { input: 5_000_000_000_000_000, output: 0, cacheRead: 4_000_000_000_000_000, cacheWrite: 0 },
    }),
    makeAssistantEntry({
      usage: { input: 0, output: 0, cacheRead: 5_007_199_254_740_990, cacheWrite: 0 },
    }),
  ]);
  assert.equal(hugeUnsaturated.cacheHitPercent, "64");

  // Exact 50% when uncachedInput=5e15 and cacheRead=5e15 (sum 1e16 > MAX_SAFE_INTEGER, each bucket exact).
  const hugeHalf = deriveSessionUsage([
    makeAssistantEntry({ usage: { input: 5_000_000_000_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } }),
    makeAssistantEntry({ usage: { input: 0, output: 0, cacheRead: 5_000_000_000_000_000, cacheWrite: 0 } }),
  ]);
  assert.equal(hugeHalf.cacheHitPercent, "50");

  // If an individual input bucket itself saturates past MAX_SAFE_INTEGER, fail closed to null rather than distorting %.
  const saturatedBucket = deriveSessionUsage([
    makeAssistantEntry({ usage: { input: 1_000, output: 0, cacheRead: 5_000_000_000_000_000, cacheWrite: 0 } }),
    makeAssistantEntry({ usage: { input: 0, output: 0, cacheRead: 5_000_000_000_000_000, cacheWrite: 0 } }),
  ]);
  assert.equal(saturatedBucket.cacheHitPercent, null);
});
