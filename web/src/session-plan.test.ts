import assert from "node:assert/strict";
import test from "node:test";
import { extractLatestSessionPlan, formatSessionPlanPreview } from "./session-plan.ts";

test("extractLatestSessionPlan derives committed plan across compaction, updates, errors, and clears", () => {
  assert.equal(extractLatestSessionPlan([]), null);

  const compactedPlan = {
    version: 1,
    goal: "Cluster verification",
    steps: [
      { title: "Check nodes", status: "done", note: "3 online" },
      { title: "Run solver", status: "in_progress" },
    ],
  };

  // Compaction checkpoint restores plan after history pruning
  const fromCompaction = extractLatestSessionPlan([
    {
      role: "custom",
      customType: "context-compaction",
      content: "Summary",
      details: { sessionPlan: compactedPlan },
    },
  ]);
  assert.ok(fromCompaction);
  assert.equal(fromCompaction.goal, "Cluster verification");
  assert.deepEqual(fromCompaction.counts, {
    total: 2,
    done: 1,
    inProgress: 1,
    blocked: 0,
    skipped: 0,
    pending: 0,
  });
  assert.equal(fromCompaction.summaryText, "Run solver");
  assert.equal(fromCompaction.hasBlocked, false);

  // Error or malformed session_plan toolResult does NOT clobber prior valid plan
  const withErrors = extractLatestSessionPlan([
    {
      role: "custom",
      customType: "context-compaction",
      content: "Summary",
      details: { sessionPlan: compactedPlan },
    },
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: true,
      details: { sessionPlan: { version: 1, steps: [] } },
    },
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: false,
      details: { sessionPlan: { version: 1, steps: [{ title: "bad", status: "unknown" }] } },
    },
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: false,
      details: { sessionPlan: { version: 1, goal: 123, steps: [] } },
    },
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: false,
      details: {
        sessionPlan: {
          version: 1,
          steps: Array.from({ length: 13 }, (_, i) => ({ title: `S${i}`, status: "pending" })),
        },
      },
    },
  ]);
  assert.equal(withErrors?.summaryText, "Run solver");

  // Subsequent valid session_plan toolResult supersedes a prior context-compaction plan
  const superseded = extractLatestSessionPlan([
    {
      role: "custom",
      customType: "context-compaction",
      content: "Summary",
      details: { sessionPlan: compactedPlan },
    },
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: false,
      details: {
        sessionPlan: {
          version: 1,
          goal: "Updated goal",
          steps: [
            { title: "Check nodes", status: "done" },
            { title: "Run solver", status: "done" },
            { title: "Summarize findings", status: "in_progress" },
          ],
        },
      },
    },
  ]);
  assert.equal(superseded?.goal, "Updated goal");
  assert.equal(superseded?.counts.done, 2);
  assert.equal(superseded?.summaryText, "Summarize findings");

  // Valid non-error clear (steps: []) clears active plan to null
  const cleared = extractLatestSessionPlan([
    {
      role: "custom",
      customType: "context-compaction",
      content: "Summary",
      details: { sessionPlan: compactedPlan },
    },
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: false,
      details: { sessionPlan: { version: 1, steps: [] }, cleared: true },
    },
  ]);
  assert.equal(cleared, null);
});

test("extractLatestSessionPlan enforces deterministic header summaryText priority", () => {
  // Blocked beats goal/pending when nothing is in_progress
  const blockedPlan = extractLatestSessionPlan([
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: false,
      details: {
        sessionPlan: {
          version: 1,
          goal: "Deploy release",
          steps: [
            { title: "Build artifact", status: "done" },
            { title: "Wait for approval", status: "blocked", note: "Guard denied" },
            { title: "Restart service", status: "pending" },
          ],
        },
      },
    },
  ]);
  assert.equal(blockedPlan?.summaryText, "Wait for approval");
  assert.equal(blockedPlan?.hasBlocked, true);

  // All done/skipped shows "All steps done"
  const donePlan = extractLatestSessionPlan([
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: false,
      details: {
        sessionPlan: {
          version: 1,
          goal: "Deploy release",
          steps: [
            { title: "Build artifact", status: "done" },
            { title: "Optional bench", status: "skipped" },
          ],
        },
      },
    },
  ]);
  assert.equal(donePlan?.summaryText, "All steps done");

  // Pending-only falls back to goal, then first pending step
  const goalFallback = extractLatestSessionPlan([
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: false,
      details: {
        sessionPlan: {
          version: 1,
          goal: "Audit logs",
          steps: [{ title: "Read node A", status: "pending" }],
        },
      },
    },
  ]);
  assert.equal(goalFallback?.summaryText, "Audit logs");

  const pendingFallback = extractLatestSessionPlan([
    {
      role: "toolResult",
      toolName: "session_plan",
      isError: false,
      details: {
        sessionPlan: {
          version: 1,
          steps: [{ title: "Read node A", status: "pending" }],
        },
      },
    },
  ]);
  assert.equal(pendingFallback?.summaryText, "Read node A");
});

test("formatSessionPlanPreview handles partial streaming args, clear, active/blocked steps, and singular/plural counts", () => {
  // Partial streaming JSON (`{}` with no steps array) must return undefined, never "Clear plan"
  assert.equal(formatSessionPlanPreview({}), undefined);
  assert.equal(formatSessionPlanPreview(null), undefined);
  assert.equal(formatSessionPlanPreview({ goal: "Streaming..." }), undefined);

  // Empty array -> Clear plan
  assert.equal(formatSessionPlanPreview({ steps: [] }), "Clear plan");

  // Active step + done fraction
  assert.equal(
    formatSessionPlanPreview({
      steps: [
        { title: "Locate shards", status: "done" },
        { title: "Re-run with --all", status: "in_progress" },
        { title: "Verify", status: "pending" },
      ],
    }),
    "1/3 done · Re-run with --all",
  );

  // Blocked step focus when no in_progress step exists
  assert.equal(
    formatSessionPlanPreview({
      steps: [
        { title: "Build", status: "done" },
        { title: "Await Guard approval", status: "blocked" },
        { title: "Deploy", status: "pending" },
      ],
    }),
    "1/3 done · Await Guard approval",
  );

  // Done > 0 without active/blocked falls back to "X/Y done"
  assert.equal(
    formatSessionPlanPreview({
      steps: [
        { title: "Step 1", status: "done" },
        { title: "Step 2", status: "pending" },
      ],
    }),
    "1/2 done",
  );

  // Singular vs plural when no step is done/active/blocked
  assert.equal(formatSessionPlanPreview({ steps: [{ title: "Single", status: "pending" }] }), "1 step");
  assert.equal(
    formatSessionPlanPreview({
      steps: [
        { title: "First", status: "pending" },
        { title: "Second", status: "pending" },
      ],
    }),
    "2 steps",
  );

  // Defensive against malformed streaming elements
  assert.equal(formatSessionPlanPreview({ steps: [null, "bad", 42] }), undefined);
});
