import assert from "node:assert/strict";
import test from "node:test";
import { reportsBackgroundRunning, toolActionLabel } from "./tool-action.ts";
import {
  extractMediaDetails,
  formatDurationMs,
  getProcessGroupOrdinal,
  groupAssistantParts,
  parseBgStepPayload,
  parseStepNoteText,
  parseSubagentBatchDisplay,
  summarizeProcessGroup,
  summarizeToolGroup,
} from "./tool-display.ts";

test("formatDurationMs handles invalid inputs and exact rounding boundaries", () => {
  assert.equal(formatDurationMs(undefined), undefined);
  assert.equal(formatDurationMs(-5), undefined);
  assert.equal(formatDurationMs(Number.NaN), undefined);
  assert.equal(formatDurationMs(0), "0ms");
  assert.equal(formatDurationMs(420), "420ms");
  assert.equal(formatDurationMs(999.6), "1.0s");
  assert.equal(formatDurationMs(12_400), "12.4s");
  assert.equal(formatDurationMs(59_960), "1m 0s");
  assert.equal(formatDurationMs(119_600), "2m 0s");
  assert.equal(formatDurationMs(75_000), "1m 15s");
});

test("summarizeToolGroup validates bounds before clamping, keeps counts mutually exclusive, and extracts unique nodes", () => {
  const parts = [
    { type: "text", text: "hi" },
    { type: "tool-call", toolName: "node_exec", args: { node: " box-a " }, status: { type: "complete" }, result: { ok: true } },
    { type: "tool-call", toolName: "node_read", args: { node: "box-b" }, status: { type: "complete" }, result: { ok: true }, isError: true },
    { type: "tool-call", toolName: "node_transfer", args: { sourceNode: "box-c", targetNode: "box-d" }, status: { type: "running" } },
    { type: "tool-call", toolName: "subagent", args: { tasks: ["plain", { nodes: ["box-a", "box-e"] }] }, status: { type: "complete" }, result: { details: { failed: 1 } } },
  ];

  // Out-of-range bounds return empty without clamping into parts[4]
  assert.deepEqual(summarizeToolGroup(parts, 10, 12).total, 0);
  assert.deepEqual(summarizeToolGroup(parts, 3, 1).total, 0);
  assert.deepEqual(summarizeToolGroup([], 0, 0).total, 0);

  const summary = summarizeToolGroup(parts, 1, 4);
  assert.equal(summary.total, 4);
  assert.equal(summary.runningCount, 1);
  assert.equal(summary.errorCount, 2); // box-b isError + subagent details.failed > 0
  assert.equal(summary.completedCount, 1);
  assert.equal(summary.runningCount + summary.errorCount + summary.completedCount, summary.total);
  assert.deepEqual(summary.nodes, ["box-a", "box-b", "box-c"]);
  assert.equal(summary.extraNodeCount, 2); // box-d, box-e
  assert.equal(summary.shouldAutoExpand, true);

  // Clean completed non-media group should not auto-expand
  const clean = summarizeToolGroup(
    [
      { type: "tool-call", toolName: "node_status", args: {}, status: { type: "complete" }, result: { ok: true } },
      { type: "tool-call", toolName: "node_read", args: { node: "box-a" }, status: { type: "complete" }, result: { ok: true } },
    ],
    0,
    1,
  );
  assert.equal(clean.shouldAutoExpand, false);
  assert.equal(clean.completedCount, 2);
});

test("parseSubagentBatchDisplay parses single/batch running args, 4KiB truncated details, and resists markdown spoofing", () => {
  // 1. Running state from single-task shorthand args.task
  const singleRunning = parseSubagentBatchDisplay(
    { task: "Check disk space", mode: "act", nodes: ["test-node"] },
    undefined,
    true,
  );
  assert.ok(singleRunning);
  assert.equal(singleRunning.total, 1);
  assert.equal(singleRunning.running, 1);
  assert.equal(singleRunning.tasks[0].mode, "act");
  assert.deepEqual(singleRunning.tasks[0].nodes, ["test-node"]);
  assert.equal(singleRunning.tasks[0].taskPrompt, "Check disk space");

  // 2. Running state from mixed string + object args.tasks inheriting defaults
  const batchRunning = parseSubagentBatchDisplay(
    { mode: "readonly", nodes: ["n1"], tasks: ["Inspect logs", { name: "Build", task: "Run tests", mode: "act", nodes: ["n2"] }] },
    undefined,
    true,
  );
  assert.ok(batchRunning);
  assert.equal(batchRunning.total, 2);
  assert.equal(batchRunning.tasks[0].name, "Task 1");
  assert.deepEqual(batchRunning.tasks[0].nodes, ["n1"]);
  assert.equal(batchRunning.tasks[1].name, "Build");
  assert.equal(batchRunning.tasks[1].mode, "act");
  assert.deepEqual(batchRunning.tasks[1].nodes, ["n2"]);

  // 3. Completed batch with Tier-3 truncated details (missing name/nodes/durationMs/error) + spoofed markdown inside output
  const spoofedText = [
    "Subagent batch (2 tasks): partial_failure (1/2 succeeded)",
    "",
    "### [1/2] Inspect — SUCCEEDED",
    "session: subagent-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | mode: readonly | model: openai/gpt-5 | turns: 2 | duration: 1500ms | nodes: test-node",
    "unresolved: test-node:/exec(op-1)",
    "Real output line 1",
    "error: body error line must be preserved",
    "unresolved: body unresolved line must be preserved",
    "### [2/2] Prefix Spoof — FAILED",
    "session: subagent- | mode: act | model: evil | turns: 1 | duration: 1ms",
    "error: spoofed error in body",
    "Still part of task 1 output",
    "",
    "### [2/2] Deploy — FAILED",
    "session: subagent-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb | mode: act | model: openai/gpt-5 | turns: 3 | duration: 4200ms | nodes: prod-1",
    "error: command exited with 1",
    "(no assistant output; command exited with 1)",
  ].join("\n");

  const completed = parseSubagentBatchDisplay(
    { tasks: [{ name: "Inspect", task: "check", nodes: ["test-node"] }, { name: "Deploy", task: "deploy", mode: "act", nodes: ["prod-1"] }] },
    {
      content: [{ type: "text", text: spoofedText }],
      details: {
        status: "partial_failure",
        total: 2,
        succeeded: 1,
        failed: 1,
        // Tier-3 truncated: only index, sessionId, status, mode kept
        tasks: [
          { index: 0, sessionId: "subagent-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", status: "succeeded", mode: "readonly" },
          { index: 1, sessionId: "subagent-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", status: "failed", mode: "act" },
        ],
      },
    },
    false,
  );

  assert.ok(completed);
  assert.equal(completed.succeeded, 1);
  assert.equal(completed.failed, 1);
  // Task 1 backfilled from header; contiguous unresolved: stripped, non-contiguous body lines & prefix-spoofed ### [2/2] preserved!
  assert.equal(completed.tasks[0].name, "Inspect");
  assert.equal(completed.tasks[0].durationMs, 1500);
  assert.deepEqual(completed.tasks[0].nodes, ["test-node"]);
  assert.doesNotMatch(completed.tasks[0].output ?? "", /op-1/);
  assert.match(completed.tasks[0].output ?? "", /body error line must be preserved/);
  assert.match(completed.tasks[0].output ?? "", /body unresolved line must be preserved/);
  assert.match(completed.tasks[0].output ?? "", /Prefix Spoof/);
  assert.match(completed.tasks[0].output ?? "", /Still part of task 1 output/);
  // Task 2 backfilled error & metadata cleanly
  assert.equal(completed.tasks[1].name, "Deploy");
  assert.equal(completed.tasks[1].error, "command exited with 1");
  assert.equal(completed.tasks[1].durationMs, 4200);
  assert.deepEqual(completed.tasks[1].nodes, ["prod-1"]);
});

test("groupAssistantParts and getProcessGroupOrdinal coalesce intermediate parts and separate text or unknown data", () => {
  const parts = [
    { type: "reasoning" },
    { type: "data", name: "step-note" },
    { type: "tool-call" },
    { type: "data", name: "bg-event" },
    { type: "text" },
    { type: "tool-call" },
    { type: "data", name: "custom-chart" },
    { type: "reasoning" },
  ];

  assert.deepEqual(groupAssistantParts(parts[0]), ["group-process"]);
  assert.deepEqual(groupAssistantParts(parts[1]), ["group-process"]);
  assert.deepEqual(groupAssistantParts(parts[2]), ["group-process"]);
  assert.deepEqual(groupAssistantParts(parts[3]), ["group-process"]);
  assert.deepEqual(groupAssistantParts(parts[4]), []);
  assert.deepEqual(groupAssistantParts(parts[5]), ["group-process"]);
  assert.deepEqual(groupAssistantParts(parts[6]), []);
  assert.deepEqual(groupAssistantParts(parts[7]), ["group-process"]);

  // Frozen module-level path references (no per-call allocations)
  assert.equal(groupAssistantParts(parts[0]), groupAssistantParts(parts[2]));
  assert.equal(groupAssistantParts(parts[4]), groupAssistantParts(parts[6]));

  assert.equal(getProcessGroupOrdinal(parts, 0), 0);
  assert.equal(getProcessGroupOrdinal(parts, 5), 1);
  assert.equal(getProcessGroupOrdinal(parts, 7), 2);
});

test("summarizeProcessGroup handles pure reasoning vs multi-block reasoning, live gaps, unit-safe progress, unfinished states, and media/data guards", () => {
  // 1) Single pure reasoning block: active vs completed
  const singleReasoning = [{ type: "reasoning", text: "   Step by step   analysis  ", status: { type: "running" } }];
  const activeThought = summarizeProcessGroup(singleReasoning, [0], { isRunning: true, isTailActive: true });
  assert.equal(activeThought.reasoningOnly, true);
  assert.equal(activeThought.isActive, true);
  assert.equal(activeThought.label, "Thinking…");
  assert.equal(activeThought.preview, "Step by step analysis");

  const doneThought = summarizeProcessGroup(singleReasoning, [0], { isRunning: false, isTailActive: false });
  assert.equal(doneThought.reasoningOnly, true);
  assert.equal(doneThought.isActive, false);
  assert.equal(doneThought.label, "Thought");

  // 2) Multiple reasoning blocks: reasoningOnly is false so each block keeps its own header
  const multiReasoning = [
    { type: "reasoning", text: "First thought" },
    { type: "reasoning", text: "Second thought" },
  ];
  const multiThought = summarizeProcessGroup(multiReasoning, [0, 1], { isRunning: false, isTailActive: false });
  assert.equal(multiThought.reasoningOnly, false);
  assert.equal(multiThought.label, "Thought (2 blocks)");

  // 3) Running tool + failed bg-event: progress denominator counts ONLY tools (doneTools/toolCount = 1/2, never 2/2)
  const mixedRunning = [
    { type: "tool-call", toolName: "node_status", args: { node: "test-node" }, status: { type: "complete" }, result: { ok: true } },
    {
      type: "data",
      name: "bg-event",
      data: { customType: "node-bg-result", text: "[node-bg-result] node: node-a\nstatus: failed\nexitCode: 1\nboom" },
    },
    { type: "tool-call", toolName: "node_exec", args: { node: "node-b", command: "npm test" }, status: { type: "complete" } },
  ];
  const runningSummary = summarizeProcessGroup(mixedRunning, [0, 1, 2], { isRunning: true, isTailActive: true });
  assert.equal(runningSummary.isActive, true);
  assert.equal(runningSummary.runningToolCount, 1);
  assert.equal(runningSummary.completedToolCount, 1);
  assert.equal(runningSummary.failedToolCount, 0);
  assert.equal(runningSummary.bgErrorCount, 1);
  assert.equal(runningSummary.errorCount, 1);
  assert.equal(runningSummary.label, "Running node_exec… (1/2)");
  assert.equal(runningSummary.preview, "$ npm test");
  assert.deepEqual(runningSummary.nodes, ["test-node", "node-a", "node-b"]);

  // 4) Inter-turn LLM wait gap (tools done, thread still running at tail -> stays active, settles once final text arrives)
  const completedTool = [
    { type: "data", name: "step-note", data: { text: "Checking disk usage" } },
    { type: "tool-call", toolName: "node_exec", args: { node: "test-node", program: "df", args: ["-h"] }, status: { type: "complete" }, result: { ok: true } },
  ];
  const gapSummary = summarizeProcessGroup(completedTool, [0, 1], { isRunning: true, isTailActive: true });
  assert.equal(gapSummary.isActive, true);
  assert.equal(gapSummary.label, "Working… · 1 step");
  assert.equal(gapSummary.preview, "Checking disk usage");

  const settledSummary = summarizeProcessGroup(completedTool, [0, 1], { isRunning: true, isTailActive: false });
  assert.equal(settledSummary.isActive, false);
  assert.equal(settledSummary.label, "1 step · node_exec");
  assert.equal(settledSummary.preview, "$ df -h");

  // 5) Parallel running tools, running reasoning with steps, and zero-step active variants
  const parallelRunning = [
    { type: "tool-call", toolName: "node_status", args: { node: "test-node" }, status: { type: "complete" }, result: { ok: true } },
    { type: "tool-call", toolName: "node_read", args: { node: "node-a", path: "/var/log/syslog" }, status: { type: "running" } },
    { type: "tool-call", toolName: "subagent", args: { tasks: ["a", "b"] }, status: { type: "running" } },
  ];
  const parallelSummary = summarizeProcessGroup(parallelRunning, [0, 1, 2], { isRunning: true, isTailActive: true });
  assert.equal(parallelSummary.runningToolCount, 2);
  assert.equal(parallelSummary.label, "Running 2 tools… (1/3)");
  assert.equal(parallelSummary.preview, "2 tasks");

  const thinkingWithSteps = [
    { type: "tool-call", toolName: "node_read", args: { node: "n1", path: "/etc/hosts" }, status: { type: "complete" }, result: { ok: true } },
    { type: "reasoning", text: "Analyzing hosts file", status: { type: "running" } },
  ];
  const thinkingStepsSummary = summarizeProcessGroup(thinkingWithSteps, [0, 1], { isRunning: true, isTailActive: true });
  assert.equal(thinkingStepsSummary.label, "Thinking… · 1 step");
  assert.equal(thinkingStepsSummary.preview, "Analyzing hosts file");

  // Non-thinking inter-turn gap prefers the newer chronological step-note over older Turn-1 reasoning
  const newerNoteGap = [
    { type: "reasoning", text: "Old Turn-1 thought", status: { type: "complete" } },
    { type: "data", name: "step-note", data: { text: "Newer Turn-2 note" } },
    { type: "tool-call", toolName: "node_read", args: { node: "n1", path: "/etc/hosts" }, status: { type: "complete" }, result: { ok: true } },
  ];
  const newerNoteGapSummary = summarizeProcessGroup(newerNoteGap, [0, 1, 2], { isRunning: true, isTailActive: true });
  assert.equal(newerNoteGapSummary.label, "Working… · 1 step");
  assert.equal(newerNoteGapSummary.preview, "Newer Turn-2 note");

  const noteOnlyActive = [
    { type: "reasoning", text: "Planning next call", status: { type: "running" } },
    { type: "data", name: "step-note", data: { text: "Preparing..." } },
  ];
  assert.equal(summarizeProcessGroup(noteOnlyActive, [0, 1], { isRunning: true, isTailActive: true }).label, "Thinking…");
  assert.equal(
    summarizeProcessGroup([{ type: "data", name: "step-note", data: { text: "Working on it" } }], [0], { isRunning: true, isTailActive: true }).label,
    "Working…",
  );
  assert.equal(
    summarizeProcessGroup([{ type: "data", name: "step-note", data: { text: "Step A" } }], [0], { isRunning: false, isTailActive: false }).label,
    "1 intermediate note",
  );
  assert.equal(
    summarizeProcessGroup(
      [
        { type: "data", name: "step-note", data: { text: "Step A" } },
        { type: "data", name: "step-note", data: { text: "Step B" } },
      ],
      [0, 1],
      { isRunning: false, isTailActive: false },
    ).label,
    "2 intermediate notes",
  );

  // 6) 1 tool + 1 bg event -> "2 steps"; single bg event + progress precedence over exitCode + transfer/path/task previews
  const toolAndBg = [
    { type: "tool-call", toolName: "node_exec", args: { node: "n1" }, status: { type: "complete" }, result: { ok: true } },
    { type: "data", name: "bg-event", data: { customType: "node-bg-result", text: "[node-bg-result] node: n2\nstatus: done\nexitCode: 0" } },
  ];
  assert.equal(summarizeProcessGroup(toolAndBg, [0, 1], { isRunning: false, isTailActive: false }).label, "2 steps");

  const progressWithExitLine = [
    {
      type: "data",
      name: "bg-event",
      data: {
        customType: "node-watcher-progress",
        text: "[node-watcher-progress] node: test-node\nstatus: watching\nexitCode: 0",
        meta: { node: { bad: 1 }, status: "watching" },
      },
    },
  ];
  const progressBgSummary = summarizeProcessGroup(progressWithExitLine, [0], { isRunning: false, isTailActive: false });
  assert.equal(progressBgSummary.label, "1 background event");
  assert.equal(progressBgSummary.preview, "test-node · watching");

  assert.equal(
    summarizeProcessGroup(
      [{ type: "tool-call", toolName: "node_read", args: { path: "/etc/hosts" }, status: { type: "complete" }, result: { ok: true } }],
      [0],
      { isRunning: false, isTailActive: false },
    ).preview,
    "/etc/hosts",
  );
  assert.equal(
    summarizeProcessGroup(
      [{ type: "tool-call", toolName: "node_transfer", args: { sourceNode: "a", targetNode: "b" }, status: { type: "complete" }, result: { ok: true } }],
      [0],
      { isRunning: false, isTailActive: false },
    ).preview,
    "a → b",
  );
  assert.equal(
    summarizeProcessGroup(
      [{ type: "tool-call", toolName: "node_transfer", args: { sourceNode: "  ", targetNode: "b" }, status: { type: "complete" }, result: { ok: true } }],
      [0],
      { isRunning: false, isTailActive: false },
    ).preview,
    undefined,
  );
  assert.equal(
    summarizeProcessGroup(
      [{ type: "tool-call", toolName: "custom_tool", args: { task: "Check quota" }, status: { type: "complete" }, result: { ok: true } }],
      [0],
      { isRunning: false, isTailActive: false },
    ).preview,
    "Check quota",
  );

  // 7) Stopped / aborted / RUN_ERROR unfinished tool never spins as running (even if part.status.type === "running"!)
  const abortedTool = [
    { type: "tool-call", toolName: "node_exec", args: { node: "n1", command: "sleep 60" }, status: { type: "incomplete", reason: "cancelled" } },
  ];
  const abortedEvenWhileRunning = summarizeProcessGroup(abortedTool, [0], { isRunning: true, isTailActive: false });
  assert.equal(abortedEvenWhileRunning.isActive, false);
  assert.equal(abortedEvenWhileRunning.runningToolCount, 0);
  assert.equal(abortedEvenWhileRunning.pendingToolCount, 1);
  assert.equal(abortedEvenWhileRunning.label, "1 step · node_exec (unfinished)");

  const staleRunningAfterRunError = summarizeProcessGroup(
    [{ type: "tool-call", toolName: "node_exec", args: { node: "n1", command: "sleep 60" }, status: { type: "running" } }],
    [0],
    { isRunning: false, isTailActive: false },
  );
  assert.equal(staleRunningAfterRunError.isActive, false);
  assert.equal(staleRunningAfterRunError.runningToolCount, 0);
  assert.equal(staleRunningAfterRunError.pendingToolCount, 1);
  assert.equal(staleRunningAfterRunError.label, "1 step · node_exec (unfinished)");

  // 8) hasMedia is true ONLY for succeeded media tools with valid MediaDetails, and node overflow works
  const mediaParts = [
    { type: "tool-call", toolName: "node_image", args: { node: "n1" }, status: { type: "complete" }, result: { details: { node: "n1", path: "/tmp/a.png", mediaType: "image" } }, isError: true },
    { type: "tool-call", toolName: "node_image", args: { node: "n2" }, status: { type: "complete" } },
    { type: "tool-call", toolName: "node_video", args: { node: "n3" }, status: { type: "complete" }, result: { details: { node: "n3", path: "/tmp/b.mp4", mediaType: "video" } } },
    { type: "tool-call", toolName: "subagent", args: { nodes: ["n4", "n5"] }, status: { type: "complete" }, result: { details: { failed: 1 } } },
  ];
  const failedMediaOnly = summarizeProcessGroup(mediaParts, [0, 1], { isRunning: false, isTailActive: false });
  assert.equal(failedMediaOnly.hasMedia, false);
  assert.equal(failedMediaOnly.errorCount, 1);

  const allMedia = summarizeProcessGroup(mediaParts, [0, 1, 2, 3], { isRunning: false, isTailActive: false });
  assert.equal(allMedia.hasMedia, true);
  assert.equal(allMedia.failedToolCount, 2); // failed image + failed subagent
  assert.equal(allMedia.pendingToolCount, 1);
  assert.equal(allMedia.completedToolCount, 1);
  assert.deepEqual(allMedia.nodes, ["n1", "n2", "n3"]);
  assert.equal(allMedia.extraNodeCount, 2);
  assert.equal(allMedia.label, "4 steps (1 unfinished)");

  // 9) Defensive malformed data & invalid/duplicate indices never throw or corrupt reasoningOnly
  const malformed = [
    { type: "reasoning", text: "Valid thought" },
    { type: "data", name: "step-note", data: { text: "   " } },
    { type: "data", name: "step-note", data: null },
    { type: "data", name: "bg-event", data: { customType: "invalid", text: 123 } },
  ];
  const safe = summarizeProcessGroup(malformed, [-1, 0, 0, 1, 2, 3, 99], { isRunning: false, isTailActive: false });
  assert.equal(safe.reasoningCount, 1);
  assert.equal(safe.noteCount, 0);
  assert.equal(safe.bgEventCount, 0);
  assert.equal(safe.reasoningOnly, true);
  assert.equal(safe.label, "Thought");

  assert.equal(parseStepNoteText({ text: "   " }), undefined);
  assert.equal(parseBgStepPayload({ customType: "node-bg-result", text: 42 }), undefined);
  assert.deepEqual(
    parseBgStepPayload({
      customType: "node-bg-result",
      text: "ok",
      meta: { node: { bad: 1 }, bgId: " bg-1 ", exitCode: Number.NaN, runningMs: 1200 },
    }),
    { customType: "node-bg-result", text: "ok", meta: { bgId: "bg-1", runningMs: 1200 } },
  );
  assert.equal(extractMediaDetails({ details: { node: "n1", path: "/a.png", mediaType: "audio" } }), undefined);
  assert.equal(summarizeProcessGroup([], [0, 5], { isRunning: false, isTailActive: false }).label, "Steps");
});

test("summarizeProcessGroup surfaces latest step-note fallback and session_plan tool previews", () => {
  // Running preview-less tool falls back to latest step-note
  const runningNoteFallback = [
    { type: "data", name: "step-note", data: { text: "Probing cluster health across 9 nodes" } },
    { type: "tool-call", toolName: "node_status", args: {}, status: { type: "running" } },
  ];
  const activeFallback = summarizeProcessGroup(runningNoteFallback, [0, 1], { isRunning: true, isTailActive: true });
  assert.equal(activeFallback.label, "Running node_status…");
  assert.equal(activeFallback.preview, "Probing cluster health across 9 nodes");

  // Completed 1-step preview-less tool also falls back to latest step-note
  const doneSingleFallback = [
    { type: "data", name: "step-note", data: { text: "Checked cluster health" } },
    { type: "tool-call", toolName: "node_status", args: {}, status: { type: "complete" }, result: { ok: true } },
  ];
  const singleDone = summarizeProcessGroup(doneSingleFallback, [0, 1], { isRunning: false, isTailActive: false });
  assert.equal(singleDone.label, "1 step · node_status");
  assert.equal(singleDone.preview, "Checked cluster health");

  // Completed multi-step group surfaces latest intermediate step-note (and stays undefined if none)
  const completedMultiWithNote = [
    { type: "data", name: "step-note", data: { text: "Initial pass missed global optimum" } },
    { type: "tool-call", toolName: "node_exec", args: { node: "test-node", command: "run1" }, status: { type: "complete" }, result: { ok: true } },
    { type: "data", name: "step-note", data: { text: "Switched to --all and verified 2M range" } },
    { type: "tool-call", toolName: "node_exec", args: { node: "test-node", command: "run2 --all" }, status: { type: "complete" }, result: { ok: true } },
  ];
  const multiDone = summarizeProcessGroup(completedMultiWithNote, [0, 1, 2, 3], { isRunning: false, isTailActive: false });
  assert.equal(multiDone.label, "2 steps");
  assert.equal(multiDone.preview, "Switched to --all and verified 2M range");

  const completedMultiNoNote = [
    { type: "tool-call", toolName: "node_exec", args: { node: "test-node", command: "run1" }, status: { type: "complete" }, result: { ok: true } },
    { type: "tool-call", toolName: "node_exec", args: { node: "test-node", command: "run2" }, status: { type: "complete" }, result: { ok: true } },
  ];
  const multiDoneNoNote = summarizeProcessGroup(completedMultiNoNote, [0, 1], { isRunning: false, isTailActive: false });
  assert.equal(multiDoneNoNote.label, "2 steps");
  assert.equal(multiDoneNoNote.preview, undefined);

  // session_plan tool call renders concise plan preview
  const planToolParts = [
    {
      type: "tool-call",
      toolName: "session_plan",
      args: {
        steps: [
          { title: "Check nodes", status: "done" },
          { title: "Run solver", status: "in_progress" },
        ],
      },
      status: { type: "complete" },
      result: { ok: true },
    },
  ];
  const planSummary = summarizeProcessGroup(planToolParts, [0], { isRunning: false, isTailActive: false });
  assert.equal(planSummary.label, "1 step · session_plan");
  assert.equal(planSummary.preview, "1/2 done · Run solver");
});

test("tool cards and process groups share action labels and reserve the shell prefix for node_exec", () => {
  assert.equal(toolActionLabel("node_exec", { program: "df", args: ["-h"] }), "$ df -h");
  assert.equal(toolActionLabel("node_session", { command: "pwd" }), "pwd");
  assert.equal(toolActionLabel("node_fs", { action: "cp", src: "a", dst: "b" }), "cp a → b");
  const args = { action: "start", command: "echo " + "x".repeat(150) };
  assert.equal(toolActionLabel("node_bg", args), args.command);
  const summary = summarizeProcessGroup(
    [{ type: "tool-call", toolName: "node_bg", args, status: { type: "complete" }, result: { ok: true } }],
    [0], { isRunning: false, isTailActive: false },
  );
  assert.equal(summary.preview, args.command.slice(0, 119) + "…");
  assert.equal(
    summarizeProcessGroup(
      [{ type: "tool-call", toolName: "node_bg", args: { node: "test-node", action: "kill", bgId: "abcdef1234567890" }, status: { type: "complete" }, result: { ok: true } }],
      [0],
      { isRunning: false, isTailActive: false },
    ).preview,
    "kill abcdef123456",
  );
  assert.equal(
    summarizeProcessGroup(
      [{ type: "tool-call", toolName: "node_session", args: { node: "test-node", action: "close", sessionId: "sess1234567890ab" }, status: { type: "complete" }, result: { ok: true } }],
      [0],
      { isRunning: false, isTailActive: false },
    ).preview,
    "close sess12345678",
  );
  assert.equal(
    summarizeProcessGroup(
      [{ type: "tool-call", toolName: "node_fs", args: { node: "test-node", action: "mv", src: "/tmp/a", dst: "/tmp/b" }, status: { type: "complete" }, result: { ok: true } }],
      [0],
      { isRunning: false, isTailActive: false },
    ).preview,
    "mv /tmp/a → /tmp/b",
  );
  assert.equal(
    summarizeProcessGroup(
      [{ type: "tool-call", toolName: "node_fs", args: { node: "test-node", action: "rm", path: "/tmp/old" }, status: { type: "complete" }, result: { ok: true } }],
      [0],
      { isRunning: false, isTailActive: false },
    ).preview,
    "rm /tmp/old",
  );
});

test("background badge respects terminal status and does not infer running from a job ID alone", () => {
  assert.equal(reportsBackgroundRunning({ bgId: "a", alreadyNotified: true, canceled: false }), false);
  assert.equal(reportsBackgroundRunning({ bgId: "a", status: "running" }), true);
  assert.equal(reportsBackgroundRunning({ bgId: "a", backgrounded: true }), true);
  assert.equal(reportsBackgroundRunning({ status: "running" }), false);
  for (const status of ["done", "failed", "canceled", "unknown"]) {
    assert.equal(reportsBackgroundRunning({ bgId: "a", backgrounded: true, status }), false);
  }
});

test("action previews use only the target fields consumed by the selected operation", () => {
  const mixed = { node: "n", path: "/old", src: "/a", dst: "/b" };
  for (const action of ["mv", "cp"]) {
    assert.equal(toolActionLabel("node_fs", { ...mixed, action }), `${action} /a → /b`);
  }
  for (const action of ["rm", "stat"]) {
    assert.equal(toolActionLabel("node_fs", { ...mixed, action }), `${action} /old`);
    assert.equal(toolActionLabel("node_fs", { ...mixed, path: undefined, action }), action);
  }
  assert.equal(toolActionLabel("node_session", { action: "start", sessionId: "old" }), "start");
  assert.equal(toolActionLabel("node_session", { action: "list", sessionId: "old" }), "list");
  assert.equal(toolActionLabel("node_bg", { action: "list", bgId: "old" }), "list");
  assert.equal(toolActionLabel("node_bg", { action: "kill", bgId: "j1", command: "ignored" }), "kill j1");

  // Extended tool previews & strict field isolation
  assert.equal(
    toolActionLabel("node_read", { resultRef: { node: "test-node", id: "result-1234567890abcdef" }, grep: "ERR" }),
    'resultRef test-node/result-12345 · grep "ERR"',
  );
  assert.equal(
    toolActionLabel("node_read", { resultRef: { id: "result-1234567890abcdef" } }),
    "resultRef result-12345",
  );
  assert.equal(toolActionLabel("node_read", { path: "/var/log/app.log", grep: "timeout" }), 'grep "timeout" in /var/log/app.log');
  assert.equal(toolActionLabel("node_read", { grep: "timeout" }), 'grep "timeout"');
  assert.equal(toolActionLabel("node_read", { resultRef: null, command: "ignored" }), undefined);

  assert.equal(toolActionLabel("node_status", {}), undefined);
  assert.equal(toolActionLabel("node_status", { path: "/ignored", command: "ignored" }), undefined);
  assert.equal(toolActionLabel("node_status", { operationRef: "op-1234567890abcdef999" }), "inspect op-1234567890abc");
  assert.equal(
    toolActionLabel("node_status", { tracking: { action: "stop", bgId: "bg-1234567890abcdef" } }),
    "tracking stop bg-123456789",
  );
  assert.equal(toolActionLabel("node_status", { tracking: { action: "resume" } }), "tracking resume");
  assert.equal(toolActionLabel("node_status", { tracking: null }), undefined);

  assert.equal(toolActionLabel("session_wait", { timeoutMs: 30_000 }), "wait 30.0s");
  assert.equal(toolActionLabel("session_wait", { timeoutMs: 0, path: "/ignored" }), undefined);
  assert.equal(toolActionLabel("session_wait", { timeoutMs: -5 }), undefined);

  assert.equal(toolActionLabel("node_recover", { action: "retry", operationRef: "op-1234567890abcdef999" }), "retry op-1234567890abc");
  assert.equal(toolActionLabel("node_recover", { action: "cancel" }), "cancel");
  assert.equal(toolActionLabel("node_recover", { path: "/ignored" }), undefined);

  assert.equal(toolActionLabel("node_upload", { remotePath: "/tmp/out.bin", path: "/ignored" }), "/tmp/out.bin");
  assert.equal(toolActionLabel("node_download", { remotePath: "/tmp/in.bin" }), "/tmp/in.bin");
  assert.equal(toolActionLabel("node_upload", { command: "ignored" }), undefined);

  // ProcessGroup bg-event preview includes short bgId when present and prioritizes unconfirmed status
  const bgWithId = summarizeProcessGroup(
    [
      {
        type: "data",
        name: "bg-event",
        data: {
          customType: "node-bg-result",
          text: "status: done",
          meta: { node: "test-node", bgId: "bg-1234567890abcdef", status: "done", exitCode: 0 },
        },
      },
    ],
    [0],
    { isRunning: false, isTailActive: false },
  );
  assert.equal(bgWithId.preview, "test-node · bg-123456789 · exit 0");

  const bgUnconfirmed = summarizeProcessGroup(
    [
      {
        type: "data",
        name: "bg-event",
        data: {
          customType: "node-bg-result",
          text: "status: unknown",
          meta: { node: "test-node", bgId: "bg-999", status: "unknown", exitCode: 0 },
        },
      },
    ],
    [0],
    { isRunning: false, isTailActive: false },
  );
  assert.equal(bgUnconfirmed.preview, "test-node · bg-999 · unknown");
});
