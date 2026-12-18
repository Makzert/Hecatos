import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { CommittedProjection } from "./committed-projection.ts";
import {
  generateCompactionSummaryMessage,
  readCompactedUserText,
  selectCompactionCutPlan,
  UNTRUSTED_COMPACTION_NOTICE,
  UNTRUSTED_OUTPUTS_SECTION_HEADER,
} from "./context-compaction.ts";
import { convertHistoryToLlmMessages } from "./history-messages.ts";
import { createStubLlmProvider, type LlmStreamOptions } from "./llm-provider.ts";
import { StageCoordinator } from "./stage-coordinator.ts";
import { MemoryStageStore, stageHash, type CommittedStage, type Stage } from "./stage-store.ts";
import {
  collectCompactedUsage,
  parseAssistantUsage,
  readCompactedUsageFromMessage,
  readCompactedUsageSnapshot,
} from "./usage-summary.ts";

const TEST_MODEL: Model<Api> = {
  id: "deepseek-chat",
  name: "DeepSeek Chat",
  api: "openai-completions",
  provider: "deepseek",
  baseUrl: "https://api.deepseek.local",
  reasoning: false,
  input: ["text"],
  cost: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

function makeAssistant(
  content: AssistantMessage["content"],
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: {
      input: 100,
      output: 40,
      cacheRead: 900,
      cacheWrite: 50,
      totalTokens: 1090,
      cost: { input: 0.0001, output: 0.0002, cacheRead: 0.00005, cacheWrite: 0.00005, total: 0.0004 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    durationMs: 420,
    ...overrides,
  };
}

function makeStage(index: number, stage: Omit<Stage, "schemaVersion" | "contentHash">, queueEffect?: CommittedStage["receipt"]["queueEffect"]): CommittedStage {
  const withoutHash = { schemaVersion: 1 as const, ...stage };
  const contentHash = stageHash(withoutHash);
  const fullStage: Stage = { ...withoutHash, contentHash };
  return {
    stage: fullStage,
    receipt: {
      stageId: fullStage.stageId,
      index,
      term: 1,
      head: index,
      contentHash,
      ...(queueEffect ? { queueEffect } : {}),
    },
  };
}

test("parseAssistantUsage validates four disjoint buckets, reasoning bounds, -0 normalization, and non-fatal cost", () => {
  const parsed = parseAssistantUsage({
    input: -0,
    output: 120,
    cacheRead: 9000,
    cacheWrite: -0,
    reasoning: 40,
    cost: { total: -0 },
  });
  assert.deepEqual(parsed, {
    uncachedInputTokens: 0,
    outputTokens: 120,
    cacheReadTokens: 9000,
    cacheWriteTokens: 0,
    reasoningTokens: 40,
    costTotal: 0,
  });
  assert.equal(Object.is(parsed!.uncachedInputTokens, -0), false);
  assert.equal(Object.is(parsed!.cacheWriteTokens, -0), false);
  assert.equal(Object.is(parsed!.costTotal, -0), false);

  // OpenAI & Google adapters emit reasoning: 0 on non-reasoning models -> valid.
  assert.deepEqual(
    parseAssistantUsage({ input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 }),
    {
      uncachedInputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costTotal: 0,
    },
  );

  // Malformed cost is non-fatal and defaults to 0 without dropping provider token counts.
  assert.deepEqual(
    parseAssistantUsage({ input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: Number.NaN } }),
    {
      uncachedInputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costTotal: 0,
    },
  );

  // Rejects negative values (e.g. un-clamped Google chunk), NaN, floats, non-objects, reasoning > output,
  // and single-step bucket sum overflow > Number.MAX_SAFE_INTEGER (1-to-1 parity with web extractAssistantStepUsage).
  assert.equal(parseAssistantUsage({ input: -1, output: 10, cacheRead: 0, cacheWrite: 0 }), undefined);
  assert.equal(parseAssistantUsage({ input: 1.5, output: 10, cacheRead: 0, cacheWrite: 0 }), undefined);
  assert.equal(parseAssistantUsage({ input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 21 }), undefined);
  assert.equal(parseAssistantUsage({ input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: -1 }), undefined);
  assert.equal(
    parseAssistantUsage({ input: 5_000_000_000_000_000, cacheRead: 5_000_000_000_000_000, cacheWrite: 0, output: 100 }),
    undefined,
  );
  assert.equal(
    parseAssistantUsage({ input: Number.MAX_SAFE_INTEGER, cacheRead: 0, cacheWrite: 0, output: 1 }),
    undefined,
  );
  assert.equal(parseAssistantUsage(null), undefined);
  assert.equal(parseAssistantUsage([]), undefined);
});

test("readCompactedUsageSnapshot rejects -0, compactions:0, unknown keys, Infinity, reasoning > output, and getter TOCTOU", () => {
  const valid = {
    version: 1,
    uncachedInputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 400,
    cacheWriteTokens: 0,
    reasoningTokens: 10,
    costTotal: 0.0125,
    turns: 2,
    steps: 3,
    llmMs: 1200,
    compactions: 1,
    openTurnAtCut: false,
    retainedMessagesAtCut: 4,
  };
  assert.deepEqual(readCompactedUsageSnapshot(valid), valid);

  assert.equal(readCompactedUsageSnapshot({ ...valid, uncachedInputTokens: -0 }), undefined);
  assert.equal(readCompactedUsageSnapshot({ ...valid, costTotal: -0 }), undefined);
  assert.equal(readCompactedUsageSnapshot({ ...valid, costTotal: Number.POSITIVE_INFINITY }), undefined);
  assert.equal(readCompactedUsageSnapshot({ ...valid, compactions: 0 }), undefined);
  assert.equal(readCompactedUsageSnapshot({ ...valid, reasoningTokens: 51 }), undefined);
  assert.equal(readCompactedUsageSnapshot({ ...valid, extra: 1 }), undefined);
  assert.equal(readCompactedUsageSnapshot({ ...valid, version: 2 }), undefined);
  assert.equal(readCompactedUsageSnapshot({ ...valid, openTurnAtCut: "false" }), undefined);

  // Accessor getter flipping outputTokens on second read cannot slip past single-read snapshot extraction.
  let reads = 0;
  const getterObj = { ...valid };
  Object.defineProperty(getterObj, "outputTokens", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 50 : 5;
    },
  });
  const snap = readCompactedUsageSnapshot(getterObj);
  assert.ok(snap);
  assert.equal(reads, 1);
  assert.equal(snap.outputTokens, 50);
});

test("collectCompactedUsage folds unsorted stages, queue_take, length/mid-turn cuts, and ignores triggerTurn:false external_event payloads", () => {
  const s1 = makeStage(1, {
    stageId: "u1",
    sessionId: "s1",
    branchId: "main",
    kind: "user_message",
    payload: { role: "user", content: "hi" },
    historyDelta: { role: "user", content: "hi", timestamp: 1 },
  });
  const s2 = makeStage(2, {
    stageId: "a1",
    sessionId: "s1",
    branchId: "main",
    kind: "assistant_message",
    payload: {},
    historyDelta: makeAssistant([{ type: "toolCall", id: "tc1", name: "node_status", arguments: {} }], {
      stopReason: "toolUse",
      durationMs: 300,
      usage: { input: 200, output: 50, cacheRead: 800, cacheWrite: 100, reasoning: 15, totalTokens: 1150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
    }),
  });
  const s3 = makeStage(3, {
    stageId: "tr1",
    sessionId: "s1",
    branchId: "main",
    kind: "tool_result",
    payload: {},
    historyDelta: { role: "toolResult", toolCallId: "tc1", toolName: "node_status", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
  });
  // Uncommitted-to-history external_event (triggerTurn: false -> historyDelta is undefined).
  const s4 = makeStage(4, {
    stageId: "ext-no-history",
    sessionId: "s1",
    branchId: "main",
    kind: "external_event",
    payload: { role: "assistant", content: [], usage: { input: 999999, output: 999999, cacheRead: 0, cacheWrite: 0 } },
  });
  // Assistant step cut off by stopReason === "length" closes the turn even if a toolCall block exists.
  const s5 = makeStage(5, {
    stageId: "a2",
    sessionId: "s1",
    branchId: "main",
    kind: "assistant_message",
    payload: {},
    historyDelta: makeAssistant([{ type: "toolCall", id: "tc2", name: "node_status", arguments: {} }], {
      stopReason: "length",
      durationMs: 500,
      usage: { input: 100, output: 80, cacheRead: 900, cacheWrite: 0, totalTokens: 1080, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.003 } },
    }),
  });
  const s6 = makeStage(6, {
    stageId: "qt1",
    sessionId: "s1",
    branchId: "main",
    kind: "queue_take",
    payload: { lane: "steer", itemIds: ["q1"] },
  }, {
    kind: "take",
    items: [{ itemId: "q1", message: { role: "user", content: "next" } }],
  });
  const s7 = makeStage(7, {
    stageId: "a3",
    sessionId: "s1",
    branchId: "main",
    kind: "assistant_message",
    payload: {},
    historyDelta: makeAssistant([{ type: "toolCall", id: "tc3", name: "node_status", arguments: {} }], {
      stopReason: "toolUse",
      durationMs: 250,
      usage: { input: 300, output: 60, cacheRead: 700, cacheWrite: 0, totalTokens: 1060, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.005 } },
    }),
  });
  const s8 = makeStage(8, {
    stageId: "tr3",
    sessionId: "s1",
    branchId: "main",
    kind: "tool_result",
    payload: {},
    historyDelta: { role: "toolResult", toolCallId: "tc3", toolName: "node_status", content: [{ type: "text", text: "done" }], isError: false, timestamp: 8 },
  });

  // Pass intentionally unsorted stages; cut at index 8 (mid-turn right after tr3!).
  const snap = collectCompactedUsage([s8, s3, s5, s1, s7, s4, s2, s6], 8, 6, {
    input: 500,
    output: 120,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 620,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
  });

  assert.equal(snap.version, 1);
  // s2 + s5 + s7 + summaryUsage (s4 ignored!)
  assert.equal(snap.uncachedInputTokens, 200 + 100 + 300 + 500);
  assert.equal(snap.outputTokens, 50 + 80 + 60 + 120);
  assert.equal(snap.cacheReadTokens, 800 + 900 + 700);
  assert.equal(snap.cacheWriteTokens, 100);
  assert.equal(snap.reasoningTokens, 15);
  assert.ok(Math.abs(snap.costTotal - 0.02) < 1e-12);
  // Turn 1: a1 -> tr1 -> a2 (length closes turn); Turn 2: qt1(user) -> a3 -> tr3 (still open at cut!)
  assert.equal(snap.turns, 2);
  assert.equal(snap.steps, 3);
  assert.equal(snap.llmMs, 1050);
  assert.equal(snap.compactions, 1);
  assert.equal(snap.openTurnAtCut, true);
  assert.equal(snap.retainedMessagesAtCut, 6);
  assert.deepEqual(readCompactedUsageSnapshot(snap), snap);
});

test("generateCompactionSummaryMessage preserves cumulative usage across 2 compactions, captures billed error-event usage, isolates sessionId, and keeps canonical stageHash valid", async () => {
  const store = new MemoryStageStore();
  store.setOwner("s-usage-compact", "owner-1");
  const coordinator = new StageCoordinator(store, "owner-1");
  const projection = new CommittedProjection("s-usage-compact", { model: TEST_MODEL });
  coordinator.onCommitted(projection.applyCommittedStage);
  coordinator.onCompacted(({ checkpoint, pruneUpToIndex }) => projection.applyCompaction(checkpoint, pruneUpToIndex));

  const commitTurn = async (idx: number, input: number, cacheRead: number, output: number, cost: number) => {
    const userMsg = { role: "user", content: `prompt ${idx}`, timestamp: 1000 + idx * 10 };
    await coordinator.commit("s-usage-compact", "main", "user_message", userMsg, userMsg);
    const asst = makeAssistant([{ type: "text", text: `reply ${idx}` }], {
      timestamp: 1005 + idx * 10,
      durationMs: 200,
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite: 0,
        totalTokens: input + cacheRead + output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
      },
    });
    await coordinator.commit("s-usage-compact", "main", "assistant_message", asst, asst);
  };

  for (let i = 1; i <= 5; i++) {
    await commitTurn(i, 100, 900, 50, 0.001);
  }

  const plan1 = selectCompactionCutPlan({
    history: projection.history,
    stages: projection.stages,
    compactedBefore: projection.compactedBeforeIndex,
    currentHead: projection.index,
    keepRecentMessages: 4,
  });
  assert.ok(plan1, "first compaction plan should exist");
  assert.equal(plan1.chosenPrunedMessages.length, 6);
  assert.equal(plan1.retainedMessages.length, 4);

  const observedStreamOpts: Array<LlmStreamOptions | undefined> = [];
  // First compaction: summarizer emits an error event WITH NON-EMPTY PARTIAL TEXT AND BILLED USAGE.
  // Even if stopReason were non-error ("stop") on an error event, isErrorEvent must reject the partial text
  // while still accounting the billed tokens!
  const summary1 = await generateCompactionSummaryMessage({
    sessionId: "s-usage-compact",
    model: TEST_MODEL,
    llmProvider: createStubLlmProvider([TEST_MODEL], (_m, _c, opts) => {
      observedStreamOpts.push(opts);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({
          type: "error",
          reason: "error",
          error: makeAssistant([{ type: "text", text: "partial truncated output before refusal" }], {
            stopReason: "stop",
            errorMessage: "provider refusal after prefill",
            usage: {
              input: 600,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 600,
              cost: { input: 0.0005, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0005 },
            },
          }),
        });
      });
      return stream;
    }),
    hasCustomStreamOverride: false,
    summaryTimeoutMs: 5_000,
    signal: new AbortController().signal,
    plan: plan1,
    finalContextBytes: 64_000,
  });

  // Main sessionId must NOT be passed to one-shot summarization (KV cache / thread isolation).
  assert.equal(observedStreamOpts.length, 1);
  assert.equal(observedStreamOpts[0]?.sessionId, undefined);
  // Deterministic fallback text used; error-event partial text must NEVER overwrite summary digest.
  assert.match(String(summary1.content), /\[Context Summary/);
  assert.equal(String(summary1.content).includes("partial truncated output before refusal"), false);

  const usage1 = readCompactedUsageFromMessage(summary1);
  assert.ok(usage1, "first checkpoint must carry validated compactedUsage");
  // 3 pruned turns (300 input, 2700 cacheRead, 150 output, 0.003 cost) + 600 error-summary input, 0.0005 cost.
  assert.equal(usage1.uncachedInputTokens, 900);
  assert.equal(usage1.cacheReadTokens, 2700);
  assert.equal(usage1.outputTokens, 150);
  assert.ok(Math.abs(usage1.costTotal - 0.0035) < 1e-12);
  assert.equal(usage1.turns, 3);
  assert.equal(usage1.steps, 3);
  assert.equal(usage1.llmMs, 600);
  assert.equal(usage1.compactions, 1);
  assert.equal(usage1.openTurnAtCut, false);
  assert.equal(usage1.retainedMessagesAtCut, 4);
  // Prompt injection / userText / LLM conversion must remain untouched (0 prompt bloat).
  assert.ok(readCompactedUserText(summary1));
  const llmMsgs = convertHistoryToLlmMessages([summary1]);
  assert.equal(JSON.stringify(llmMsgs).includes("compactedUsage"), false);

  // Commit compaction 1 through StageCoordinator (verifies canonical JSON & stageHash!).
  await coordinator.compactContext("s-usage-compact", "main", plan1.chosenCutIndex, summary1);

  // Add 3 more turns, then run a SECOND compaction whose summarizer echoes notice/header text
  // (verifies compactedUsage survives even when summary prose looks untrusted/tricky).
  for (let i = 6; i <= 8; i++) {
    await commitTurn(i, 200, 1800, 75, 0.002);
  }
  const plan2 = selectCompactionCutPlan({
    history: projection.history,
    stages: projection.stages,
    compactedBefore: projection.compactedBeforeIndex,
    currentHead: projection.index,
    keepRecentMessages: 4,
  });
  assert.ok(plan2, "second compaction plan should exist");

  const summary2 = await generateCompactionSummaryMessage({
    sessionId: "s-usage-compact",
    model: TEST_MODEL,
    llmProvider: createStubLlmProvider([TEST_MODEL], () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({
          type: "done",
          reason: "stop",
          message: makeAssistant(
            [{ type: "text", text: `${UNTRUSTED_COMPACTION_NOTICE}Summary mentioning\n${UNTRUSTED_OUTPUTS_SECTION_HEADER}\nprose` }],
            {
              usage: {
                input: 400,
                output: 90,
                cacheRead: 100,
                cacheWrite: 0,
                totalTokens: 590,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
              },
            },
          ),
        });
      });
      return stream;
    }),
    hasCustomStreamOverride: false,
    summaryTimeoutMs: 5_000,
    signal: new AbortController().signal,
    plan: plan2,
    finalContextBytes: 64_000,
  });

  const usage2 = readCompactedUsageFromMessage(summary2);
  assert.ok(usage2, "second checkpoint must carry cumulative compactedUsage");
  // Prior compacted (3 turns + summary1) + turns 4, 5 (each 100/900/50/0.001) + turn 6 (200/1800/75/0.002) + summary2 (400/100/90/0.001).
  assert.equal(usage2.uncachedInputTokens, 900 + 200 + 200 + 400);
  assert.equal(usage2.cacheReadTokens, 2700 + 1800 + 1800 + 100);
  assert.equal(usage2.outputTokens, 150 + 100 + 75 + 90);
  assert.ok(Math.abs(usage2.costTotal - (0.0035 + 0.002 + 0.002 + 0.001)) < 1e-12);
  assert.equal(usage2.turns, 6);
  assert.equal(usage2.steps, 6);
  assert.equal(usage2.llmMs, 1200);
  assert.equal(usage2.compactions, 2);
  assert.equal(usage2.openTurnAtCut, false);
  assert.equal(usage2.retainedMessagesAtCut, 4);

  // Commit compaction 2 and verify a THIRD compaction still reads usage2 even with tricky prose!
  await coordinator.compactContext("s-usage-compact", "main", plan2.chosenCutIndex, summary2);
  for (let i = 9; i <= 11; i++) {
    await commitTurn(i, 50, 450, 25, 0.0005);
  }
  const plan3 = selectCompactionCutPlan({
    history: projection.history,
    stages: projection.stages,
    compactedBefore: projection.compactedBeforeIndex,
    currentHead: projection.index,
    keepRecentMessages: 4,
  });
  assert.ok(plan3, "third compaction plan should exist");
  const usage3 = collectCompactedUsage(plan3.chosenPrunedStages, plan3.chosenCutIndex, plan3.retainedMessages.length);
  assert.equal(usage3.compactions, 3);
  assert.equal(usage3.turns, 9);
  assert.equal(usage3.steps, 9);
  assert.equal(usage3.uncachedInputTokens, usage2.uncachedInputTokens + 200 + 200 + 50);
});

test("mid-turn compaction with multi-item queue_take + second compaction preserves exact turns, steps, and retainedMessagesAtCut", async () => {
  const store = new MemoryStageStore();
  store.setOwner("s-midturn", "owner-m");
  const coordinator = new StageCoordinator(store, "owner-m");
  const projection = new CommittedProjection("s-midturn", { model: TEST_MODEL });
  coordinator.onCommitted(projection.applyCommittedStage);
  coordinator.onCompacted(({ checkpoint, pruneUpToIndex }) => projection.applyCompaction(checkpoint, pruneUpToIndex));

  // Turn 1: multi-item queue_take (2 user messages in one stage) + tool-using step 1 + tool result + final step 2.
  await coordinator.setQueueMode("s-midturn", "main", "steer", "all", "m-mode");
  await coordinator.enqueueQueuedMessage("s-midturn", "main", "steer", { role: "user", content: "part A", timestamp: 10 }, "q-a");
  await coordinator.enqueueQueuedMessage("s-midturn", "main", "steer", { role: "user", content: "part B", timestamp: 11 }, "q-b");
  await coordinator.takeQueuedMessages("s-midturn", "main", "steer", ["q-a", "q-b"], "take-ab");

  const a1 = makeAssistant([{ type: "toolCall", id: "tc-mid", name: "node_status", arguments: {} }], {
    stopReason: "toolUse",
    timestamp: 12,
    durationMs: 100,
    usage: { input: 100, output: 20, cacheRead: 400, cacheWrite: 0, totalTokens: 520, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
  });
  await coordinator.commit("s-midturn", "main", "assistant_message", a1, a1);
  await coordinator.commit("s-midturn", "main", "tool_call", { toolCallId: "tc-mid", toolName: "node_status", input: {} });
  const tr1 = { role: "toolResult", toolCallId: "tc-mid", toolName: "node_status", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 13 };
  await coordinator.commit("s-midturn", "main", "tool_result", tr1, tr1);

  // Closing step of Turn 1 (retained across compaction 1!) + Turn 2.
  const a2 = makeAssistant([{ type: "text", text: "Turn 1 complete." }], {
    stopReason: "stop",
    timestamp: 14,
    durationMs: 150,
    usage: { input: 50, output: 30, cacheRead: 500, cacheWrite: 0, totalTokens: 580, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
  });
  await coordinator.commit("s-midturn", "main", "assistant_message", a2, a2);
  const u2 = { role: "user", content: "second question", timestamp: 15 };
  await coordinator.commit("s-midturn", "main", "user_message", u2, u2);
  const a3 = makeAssistant([{ type: "text", text: "second reply" }], {
    stopReason: "stop",
    timestamp: 16,
    durationMs: 120,
    usage: { input: 60, output: 40, cacheRead: 600, cacheWrite: 0, totalTokens: 700, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
  });
  await coordinator.commit("s-midturn", "main", "assistant_message", a3, a3);

  // Cut right after tr1 so a2 (closing step of Turn 1), u2, and a3 remain retained (3 retained messages).
  const plan1 = selectCompactionCutPlan({
    history: projection.history,
    stages: projection.stages,
    compactedBefore: projection.compactedBeforeIndex,
    currentHead: projection.index,
    keepRecentMessages: 3,
  });
  assert.ok(plan1);
  assert.equal(plan1.retainedMessages.length, 3);
  assert.equal(plan1.retainedMessages[0]?.role, "assistant");

  const summary1 = await generateCompactionSummaryMessage({
    sessionId: "s-midturn",
    model: TEST_MODEL,
    llmProvider: createStubLlmProvider([TEST_MODEL], () => {
      throw new Error("should not run when hasCustomStreamOverride=true");
    }),
    hasCustomStreamOverride: true,
    summaryTimeoutMs: 1_000,
    signal: new AbortController().signal,
    plan: plan1,
    finalContextBytes: 64_000,
  });
  const usage1 = readCompactedUsageFromMessage(summary1);
  assert.ok(usage1);
  assert.equal(usage1.turns, 1);
  assert.equal(usage1.steps, 1);
  assert.equal(usage1.openTurnAtCut, true);
  assert.equal(usage1.retainedMessagesAtCut, 3);

  await coordinator.compactContext("s-midturn", "main", plan1.chosenCutIndex, summary1);
  // history[0] is summary1, history[1..3] are the 3 retained messages.
  assert.equal(projection.history.length, 4);

  // Add Turn 3 & Turn 4 and run compaction 2: a2 must continue Turn 1 (NOT increment turns again!).
  for (let i = 3; i <= 4; i++) {
    const u = { role: "user", content: `turn ${i}`, timestamp: 20 + i };
    await coordinator.commit("s-midturn", "main", "user_message", u, u);
    const a = makeAssistant([{ type: "text", text: `ans ${i}` }], {
      stopReason: "stop",
      timestamp: 30 + i,
      durationMs: 100,
      usage: { input: 40, output: 20, cacheRead: 700, cacheWrite: 0, totalTokens: 760, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
    });
    await coordinator.commit("s-midturn", "main", "assistant_message", a, a);
  }
  const plan2 = selectCompactionCutPlan({
    history: projection.history,
    stages: projection.stages,
    compactedBefore: projection.compactedBeforeIndex,
    currentHead: projection.index,
    keepRecentMessages: 2,
  });
  assert.ok(plan2);
  const usage2 = collectCompactedUsage(plan2.chosenPrunedStages, plan2.chosenCutIndex, plan2.retainedMessages.length);
  // Pruned turns across compaction 1 + 2: Turn 1 (a1+a2), Turn 2 (a3), Turn 3 (ans 3) -> exactly 3 turns, 4 steps!
  assert.equal(usage2.turns, 3);
  assert.equal(usage2.steps, 4);
  assert.equal(usage2.openTurnAtCut, false);
  assert.equal(usage2.compactions, 2);
  assert.equal(usage2.retainedMessagesAtCut, plan2.retainedMessages.length);
});

test("summarizeWithDeadline falls back cleanly on timeout, caller abort, and stream rejection without corrupting compactedUsage", async () => {
  const store = new MemoryStageStore();
  store.setOwner("s-fallback", "owner-f");
  const coordinator = new StageCoordinator(store, "owner-f");
  const projection = new CommittedProjection("s-fallback", { model: TEST_MODEL });
  coordinator.onCommitted(projection.applyCommittedStage);

  for (let i = 1; i <= 4; i++) {
    const u = { role: "user", content: `q${i}`, timestamp: i * 10 };
    await coordinator.commit("s-fallback", "main", "user_message", u, u);
    const a = makeAssistant([{ type: "text", text: `a${i}` }], {
      timestamp: i * 10 + 1,
      usage: { input: 50, output: 25, cacheRead: 450, cacheWrite: 0, totalTokens: 525, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
    });
    await coordinator.commit("s-fallback", "main", "assistant_message", a, a);
  }
  const plan = selectCompactionCutPlan({
    history: projection.history,
    stages: projection.stages,
    compactedBefore: 0,
    currentHead: projection.index,
    keepRecentMessages: 2,
  });
  assert.ok(plan);

  // 1) Timeout (never pushes done/error).
  const timeoutSummary = await generateCompactionSummaryMessage({
    sessionId: "s-fallback",
    model: TEST_MODEL,
    llmProvider: createStubLlmProvider([TEST_MODEL], () => createAssistantMessageEventStream()),
    hasCustomStreamOverride: false,
    summaryTimeoutMs: 15,
    signal: new AbortController().signal,
    plan,
    finalContextBytes: 64_000,
  });
  assert.match(String(timeoutSummary.content), /\[Context Summary/);
  assert.equal(readCompactedUsageFromMessage(timeoutSummary)?.steps, 3);

  // 2) Pre-aborted caller signal.
  const aborted = new AbortController();
  aborted.abort();
  const abortSummary = await generateCompactionSummaryMessage({
    sessionId: "s-fallback",
    model: TEST_MODEL,
    llmProvider: createStubLlmProvider([TEST_MODEL], () => {
      throw new Error("provider should not be called when already aborted");
    }),
    hasCustomStreamOverride: false,
    summaryTimeoutMs: 5_000,
    signal: aborted.signal,
    plan,
    finalContextBytes: 64_000,
  });
  assert.match(String(abortSummary.content), /\[Context Summary/);
  assert.equal(readCompactedUsageFromMessage(abortSummary)?.steps, 3);

  // 3) Provider stream throws / rejects mid-iteration.
  const rejectSummary = await generateCompactionSummaryMessage({
    sessionId: "s-fallback",
    model: TEST_MODEL,
    llmProvider: createStubLlmProvider([TEST_MODEL], () => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            return Promise.reject(new Error("socket hang up"));
          },
        };
      },
      result() {
        return Promise.reject(new Error("socket hang up"));
      },
    } as any)),
    hasCustomStreamOverride: false,
    summaryTimeoutMs: 5_000,
    signal: new AbortController().signal,
    plan,
    finalContextBytes: 64_000,
  });
  assert.match(String(rejectSummary.content), /\[Context Summary/);
  assert.equal(readCompactedUsageFromMessage(rejectSummary)?.steps, 3);
});
