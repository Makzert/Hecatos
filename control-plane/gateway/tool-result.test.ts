import assert from "node:assert/strict";
import test from "node:test";
import { NodeHttpError } from "./node-client.ts";
import { MODEL_RESULT_BYTES, modelResultBytes } from "./result-envelope.ts";
import { toolErrorResult } from "./tool-result.ts";

test("toolErrorResult formats NodeHttpError without raw journal envelope noise while preserving actionable fields", () => {
  // 1. Typical edit/validation 400 wrapped in journal result envelope
  const editErr = new NodeHttpError("test-node", 400, {
    captureComplete: true,
    error: "edit #0: oldText matches 2 times (must be unique)",
    resultBytes: 61,
    resultMode: "inline",
    resultRef: { id: "result-ed7753cb58d69a54ec80a99b457f21178baf0ac9db25e62f9dc69107119b9fd7" },
    resultState: "ready",
    status: "failed",
  });
  const editRes = toolErrorResult(editErr);
  assert.equal(editRes.isError, true);
  assert.equal(
    editRes.content[0].text,
    'node "test-node" HTTP 400: edit #0: oldText matches 2 times (must be unique)',
  );
  assert.doesNotMatch(editRes.content[0].text, /captureComplete|resultMode|resultBytes|resultRef|resultState/);

  // 2. Write conflict 409 preserves expectedSha256 and actualSha256
  const conflictErr = new NodeHttpError("test-node", 409, {
    error: "write conflict: /tmp/app.conf changed since expectedSha256",
    conflict: true,
    expectedSha256: "a".repeat(64),
    actualSha256: "b".repeat(64),
    captureComplete: true,
    resultMode: "inline",
    resultState: "ready",
    status: "failed",
  });
  const conflictRes = toolErrorResult(conflictErr);
  assert.equal(
    conflictRes.content[0].text,
    `node "test-node" HTTP 409: write conflict: /tmp/app.conf changed since expectedSha256 [conflict=true; expectedSha256=${"a".repeat(64)}; actualSha256=${"b".repeat(64)}]`,
  );

  // 3. Mutation queue busy 409 includes errorCode, retryable, waitedMs, queueDepth, and avoids duplicating hint already in error
  const busyHint = "Wait for background job bg-1 to finish, cancel/kill it, or pass concurrent: true for independent read-only commands.";
  const busyErr = new NodeHttpError("node-a", 409, {
    error: `node mutation queue busy: held by exec (bgId=bg-1, elapsed 5.1s). ${busyHint}`,
    errorCode: "node_mutation_busy",
    retryable: true,
    waitedMs: 5000,
    queueDepth: 2,
    hint: busyHint,
    holder: { kind: "exec", bgId: "bg-1", elapsedMs: 5100 },
  });
  const busyRes = toolErrorResult(busyErr);
  assert.equal(
    busyRes.content[0].text,
    `node "node-a" HTTP 409 (node_mutation_busy): node mutation queue busy: held by exec (bgId=bg-1, elapsed 5.1s). ${busyHint} [retryable=true; waitedMs=5000; queueDepth=2; holder={"kind":"exec","bgId":"bg-1","elapsedMs":5100}]`,
  );
  assert.equal((busyRes.details as any).errorCode, "node_mutation_busy");
  assert.equal((busyRes.details as any).retryable, true);
  assert.equal((busyRes.details as any).waitedMs, 5000);
  assert.equal((busyRes.details as any).queueDepth, 2);
  assert.deepEqual((busyRes.details as any).holder, { kind: "exec", bgId: "bg-1", elapsedMs: 5100 });

  // 4. Separate hint not in error message is surfaced
  const separateHintErr = new NodeHttpError("node-a", 409, {
    error: "node mutation queue busy",
    errorCode: "node_mutation_busy",
    retryable: true,
    hint: "Retry with higher queueWaitMs",
  });
  const separateHintRes = toolErrorResult(separateHintErr);
  assert.equal(
    separateHintRes.content[0].text,
    'node "node-a" HTTP 409 (node_mutation_busy): node mutation queue busy [hint: Retry with higher queueWaitMs; retryable=true]',
  );

  // 5. errorCode-only body (e.g. bg_not_found, stdin_closed, bg_read_metadata_exceeds_limit)
  const bgNotFound = toolErrorResult(new NodeHttpError("test-node", 404, { errorCode: "bg_not_found", thisAttemptAccepted: false }));
  assert.equal(
    bgNotFound.content[0].text,
    'node "test-node" HTTP 404 (bg_not_found) [thisAttemptAccepted=false]',
  );

  const bgLimit = toolErrorResult(new NodeHttpError("test-node", 413, { errorCode: "bg_read_metadata_exceeds_limit", minimum: 512 }));
  assert.equal(
    bgLimit.content[0].text,
    'node "test-node" HTTP 413 (bg_read_metadata_exceeds_limit) [minimum=512]',
  );

  // 6. Partial side-effect errors preserve side-effect flags (move_source_cleanup_failed, file_publication_unknown)
  const moveErr = toolErrorResult(new NodeHttpError("test-node", 500, {
    error: "cross-device move source cleanup failed: EACCES",
    errorCode: "move_source_cleanup_failed",
    moved: false,
    copied: true,
    sourceCleanupComplete: false,
    src: "/tmp/a",
    dst: "/mnt/b",
  }));
  assert.equal(
    moveErr.content[0].text,
    'node "test-node" HTTP 500 (move_source_cleanup_failed): cross-device move source cleanup failed: EACCES [moved=false; copied=true; sourceCleanupComplete=false; src=/tmp/a; dst=/mnt/b]',
  );

  // 7. Unsupported media type 415 includes path when not already in message
  const decodeErr = toolErrorResult(new NodeHttpError("test-node", 415, {
    error: "binary file contains NUL bytes; use text:false for raw byte reads",
    errorCode: "binary_file",
    path: "/tmp/bin.dat",
  }));
  assert.equal(
    decodeErr.content[0].text,
    'node "test-node" HTTP 415 (binary_file): binary file contains NUL bytes; use text:false for raw byte reads [path=/tmp/bin.dat]',
  );

  // 8. Non-object or unknown-shape body falls back cleanly to NodeHttpError.message
  const stringBodyRes = toolErrorResult(new NodeHttpError("test-node", 502, "bad gateway"));
  assert.equal(stringBodyRes.content[0].text, 'node "test-node" HTTP 502: "bad gateway"');

  const unknownShapeRes = toolErrorResult(new NodeHttpError("test-node", 400, { custom: 123 }));
  assert.equal(unknownShapeRes.content[0].text, 'node "test-node" HTTP 400: {"custom":123}');

  // 9. Plain Error passes through unchanged
  const plainRes = toolErrorResult(new Error("boom"), { extra: 1 });
  assert.equal(plainRes.content[0].text, "boom");
  assert.equal((plainRes.details as any).extra, 1);
});

test("toolErrorResult preserves epoch strings, uncertain outcomes and extension fields", () => {
  const epoch = toolErrorResult(new NodeHttpError("n", 409, {
    errorCode: "journal_epoch_mismatch", journalEpoch: "epoch-a",
  }));
  assert.equal(epoch.content[0].text, 'node "n" HTTP 409 (journal_epoch_mismatch) [journalEpoch=epoch-a]');

  const body = {
    error: "journal finish failed: disk full", errorCode: "command_journal_unavailable",
    status: "unknown", operationResult: { published: true }, futureField: ["a", false],
  };
  const err = new NodeHttpError("n", 503, Object.freeze(body));
  const result = toolErrorResult(err);
  assert.equal(result.content[0].text,
    'node "n" HTTP 503 (command_journal_unavailable): journal finish failed: disk full [status=unknown; operationResult={"published":true}; futureField=["a",false]]');
  assert.deepEqual(result.details, { errorCode: "command_journal_unavailable" });
  assert.equal(err.message, 'node "n" HTTP 503: ' + JSON.stringify(body));
});

test("toolErrorResult only folds complete inline failure envelopes and keeps the model budget", () => {
  const envelope = {
    error: "bad edit", status: "failed", captureComplete: true, resultMode: "inline",
    resultState: "ready", resultRef: { id: "r-1" }, resultBytes: 42,
  };
  for (const variation of [
    { captureComplete: false }, { resultState: "incomplete" }, { resultMode: "reference" },
    { status: "unknown" }, { resultState: undefined },
  ]) {
    const result = toolErrorResult(new NodeHttpError("n", 400, { ...envelope, ...variation }));
    assert.match(result.content[0].text, /resultRef=\{"id":"r-1"\}/);
    assert.match(result.content[0].text, /resultBytes=42/);
  }
  const big = toolErrorResult(new NodeHttpError("n", 400, { error: "failed", more: "测".repeat(MODEL_RESULT_BYTES) }));
  assert.equal(big.isError, true);
  assert.ok(modelResultBytes(big) <= MODEL_RESULT_BYTES);
  assert.equal(big.details.errorCode, "result_reference_unavailable");
});

test("toolErrorResult keeps unusual paths and remote field names JSON escaped", () => {
  for (const body of [
    { error: "not found: /tmp/a " },
    { error: "not found: /tmp/a\nnext\r\x1b[2J" },
    { message: "not found: /tmp/b\r" },
    { errorCode: "invalid\nresponse" },
    { error: "failed", hint: "\x1b[2J" },
    { error: "failed", "extra\nkey": true },
  ]) {
    const err = new NodeHttpError("n", 404, body);
    const text = toolErrorResult(err).content[0].text;
    assert.equal(text, err.message);
    assert.doesNotMatch(text, /[\r\n\x1b]/);
  }
});
