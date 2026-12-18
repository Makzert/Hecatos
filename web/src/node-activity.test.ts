import assert from "node:assert/strict";
import test from "node:test";
import { formatDurationMs } from "./duration.ts";
import { formatNodeActivity } from "./node-activity.ts";

test("formatDurationMs handles rounding carry boundaries cleanly", () => {
  assert.equal(formatDurationMs(undefined), undefined);
  assert.equal(formatDurationMs(-10), undefined);
  assert.equal(formatDurationMs(Number.NaN), undefined);
  assert.equal(formatDurationMs(999.4), "999ms");
  assert.equal(formatDurationMs(999.6), "1.0s");
  assert.equal(formatDurationMs(59_960), "1m 0s");
  assert.equal(formatDurationMs(119_600), "2m 0s");
});

test("formatNodeActivity enforces priority order, deduplicates counts, and tolerates malformed inputs", () => {
  // Legacy / missing / malformed health -> null
  assert.equal(formatNodeActivity(undefined), null);
  assert.equal(formatNodeActivity(null), null);
  assert.equal(formatNodeActivity("bad"), null);
  assert.equal(formatNodeActivity({}), null);
  assert.equal(formatNodeActivity({ mutationLane: null, runningBgCount: Number.NaN }), null);

  // Idle -> null
  assert.equal(formatNodeActivity({ mutationLane: { busy: false, queueDepth: 0 }, runningBgCount: 0 }), null);

  // Draining takes highest priority
  assert.deepEqual(
    formatNodeActivity({
      mutationLane: { busy: true, draining: "node-agent updating", queueDepth: 2.9 },
      runningBgCount: 1.7,
    }),
    {
      tone: "warn",
      label: "Draining",
      detail: "node-agent updating · 2 queued · 1 bg",
      title: "node-agent updating",
    },
  );

  // Busy with holder metadata + tooltip title
  assert.deepEqual(
    formatNodeActivity({
      mutationLane: {
        busy: true,
        queueDepth: 3,
        holder: { kind: "bg-start", bgId: "bg-abc", elapsedMs: 4200, preview: "npm run build" },
      },
      runningBgCount: 2,
    }),
    {
      tone: "busy",
      label: "Busy",
      detail: "bg-start (4.2s) · 3 queued · 2 bg",
      title: "[bg-abc] npm run build",
    },
  );

  // Busy with missing holder/kind/invalid elapsedMs falls back cleanly without empty parens
  assert.deepEqual(
    formatNodeActivity({
      mutationLane: { busy: true, holder: null, queueDepth: -5 },
      runningBgCount: -1,
    }),
    {
      tone: "busy",
      label: "Busy",
      detail: "mutation",
    },
  );

  // Active: both queued and bg -> label shows queued, detail shows bg (no duplication)
  assert.deepEqual(
    formatNodeActivity({
      mutationLane: { busy: false, queueDepth: 2 },
      runningBgCount: 3,
    }),
    {
      tone: "active",
      label: "2 queued",
      detail: "3 bg",
    },
  );

  // Active: only queued
  assert.deepEqual(
    formatNodeActivity({ mutationLane: { busy: false, queueDepth: 1 }, runningBgCount: 0 }),
    { tone: "active", label: "1 queued" },
  );

  // Active: only bg
  assert.deepEqual(
    formatNodeActivity({ mutationLane: { busy: false, queueDepth: 0 }, runningBgCount: 2 }),
    { tone: "active", label: "2 bg" },
  );
});
