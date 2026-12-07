import assert from "node:assert/strict";
import test from "node:test";
import { boundedToolResult, MODEL_RESULT_BYTES, modelResultBytes, rememberNodeResult, resultMetadata, unwrapNodeReplay, withNodeResultContext } from "./result-envelope.ts";

test("reference results preserve shell session identity through both envelope layers", async () => {
  const result = await withNodeResultContext(async () => {
    rememberNodeResult("build", { sessionId: "native-session", resultRef: { id: "large-env" }, resultMode: "reference" });
    return boundedToolResult("Session created: native-session", { node: "build", sessionId: "native-session" });
  });
  assert.equal(result.details.sessionId, "native-session");
  assert.equal(JSON.parse(result.content[0].text).sessionId, "native-session");
  assert(modelResultBytes(result) <= MODEL_RESULT_BYTES);
});

test("result compaction and replay preserve the BG termination reason", async () => {
  const summary = { bgId: "expired-bg", status: "canceled", stopReason: "lease_expired", resultRef: { id: "bg-result" }, resultMode: "reference", resultState: "expired" };
  const result = await withNodeResultContext(async () => {
    rememberNodeResult("build", summary);
    return boundedToolResult("log".repeat(4000), { node: "build" });
  });
  assert.equal(result.details.stopReason, "lease_expired");
  assert.equal(JSON.parse(result.content[0].text).stopReason, "lease_expired");
  assert.equal(unwrapNodeReplay({ ...summary, replayed: true }).stopReason, "lease_expired");
  assert(modelResultBytes(result) <= MODEL_RESULT_BYTES);
});

test("journal replay restores endpoint fields and rejects corrupted historical JSON", () => {
  const replay = unwrapNodeReplay({ replayed: true, status: "succeeded", result: '{"path":"/out/a","bytes":5}' });
  assert.equal(replay.path, "/out/a"); assert.equal(replay.bytes, 5);
  assert.throws(() => unwrapNodeReplay({ replayed: true, result: '{"path":...' }), /invalid result/);
});

test("large Unicode results produce valid bounded metadata with the actual Node reference", async () => {
  const result = await withNodeResultContext(async () => {
    rememberNodeResult("build", { resultRef: { id: "stable-result" }, resultMode: "reference", resultBytes: 30000, resultState: "ready", captureComplete: true, status: "succeeded" });
    return boundedToolResult("汉字\n\"😀".repeat(3000), { node: "build", secretLargeLog: "x".repeat(30000) });
  });
  assert(modelResultBytes(result) <= MODEL_RESULT_BYTES);
  assert.deepEqual(result.details.resultRef, { node: "build", id: "stable-result" });
  assert.equal(JSON.parse(result.content[0].text).resultBytes, 30000);
  assert(!("secretLargeLog" in result.details));
});

test("budget uses final serialized bytes, preserves small text, and never invents a result reference", () => {
  const prefix = modelResultBytes(boundedToolResult(""));
  const text = "x".repeat(MODEL_RESULT_BYTES - prefix);
  assert.equal(boundedToolResult(text).content[0].text, text);
  const larger = boundedToolResult(`${text}x`);
  assert(modelResultBytes(larger) <= MODEL_RESULT_BYTES); assert.equal(larger.isError, true);
  assert.equal(larger.details.resultRef, undefined);
  assert.equal(larger.details.errorCode, "result_reference_unavailable");
});

test("parallel tools cannot borrow another tool's persistent result reference", async () => {
  const [first, second] = await Promise.all([
    withNodeResultContext(async () => { rememberNodeResult("a", { resultRef: { id: "one" } }); await new Promise((r) => setImmediate(r)); return boundedToolResult("x".repeat(MODEL_RESULT_BYTES + 1000)); }),
    withNodeResultContext(async () => boundedToolResult("x".repeat(MODEL_RESULT_BYTES + 1000))),
  ]);
  assert.deepEqual(first.details.resultRef, { node: "a", id: "one" });
  assert.equal(second.details.resultRef, undefined);
});

test("large non-model details do not force a small visible body into reference mode", () => {
  const result = boundedToolResult("small visible answer", { resultRef: { node: "a", id: "actual" }, diagnostic: "x".repeat(MODEL_RESULT_BYTES + 1000) });
  assert.equal(result.content[0].text, "small visible answer");
  assert.deepEqual(result.details.resultRef, { node: "a", id: "actual" });
  assert(!("diagnostic" in result.details));
});

test("composite summaries do not inherit a last step's detail reference", async () => {
  const result = await withNodeResultContext(async () => {
    rememberNodeResult("a", { resultRef: { id: "one-step-only" }, resultMode: "reference" });
    return boundedToolResult("complete composite summary");
  }, false);
  assert.equal(result.content[0].text, "complete composite summary");
  assert.equal(result.details.resultRef, undefined);
});

test("resultMetadata preserves bounded mutation holder fields and strips unknown/oversized data", () => {
  const meta = resultMetadata({
    errorCode: "node_mutation_busy",
    retryable: true,
    waitedMs: 5000,
    queueDepth: 2,
    holder: {
      kind: "bg-start",
      bgId: "bg-42",
      commandId: "cmd-42",
      preview: "p".repeat(400),
      startedAt: 1700000000000,
      elapsedMs: 1234,
      ignoredSecret: "nope",
    },
  });
  assert.deepEqual(meta.holder, {
    kind: "bg-start",
    bgId: "bg-42",
    commandId: "cmd-42",
    preview: "p".repeat(256),
    startedAt: 1700000000000,
    elapsedMs: 1234,
  });
});
