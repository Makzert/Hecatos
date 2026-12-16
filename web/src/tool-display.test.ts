import assert from "node:assert/strict";
import test from "node:test";
import {
  formatDurationMs,
  parseSubagentBatchDisplay,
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
    { task: "Check disk space", mode: "act", nodes: ["bogon"] },
    undefined,
    true,
  );
  assert.ok(singleRunning);
  assert.equal(singleRunning.total, 1);
  assert.equal(singleRunning.running, 1);
  assert.equal(singleRunning.tasks[0].mode, "act");
  assert.deepEqual(singleRunning.tasks[0].nodes, ["bogon"]);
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
    "session: subagent-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | mode: readonly | model: openai/gpt-5 | turns: 2 | duration: 1500ms | nodes: bogon",
    "unresolved: bogon:/exec(op-1)",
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
    { tasks: [{ name: "Inspect", task: "check", nodes: ["bogon"] }, { name: "Deploy", task: "deploy", mode: "act", nodes: ["prod-1"] }] },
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
  assert.deepEqual(completed.tasks[0].nodes, ["bogon"]);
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
