import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryBranchManager } from "../brain/committed-projection.ts";
import { currentCommandTicket, withCommandTicket, type CommandTicket } from "../brain/command-ticket.ts";
import { HttpStageStore } from "../brain/http-stage-store.ts";
import {
  currentToolStageContext,
  registerSessionExecution,
  registerSessionStageCoordinator,
  unregisterSessionExecution,
  unregisterSessionStageCoordinator,
  withToolStageContext,
} from "../brain/managed-runtime.ts";
import { assertRecoveryActionAllowedForSession } from "../brain/recovery-actions.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { MemoryStageStore, StageConflictError } from "../brain/stage-store.ts";
import { withNodeRequestSignal } from "../gateway/node-client.ts";
import { currentNodeVerification, withNodeVerification } from "../gateway/node-verification.ts";
import { boundedToolResult, rememberNodeResult, withNodeResultContext } from "../gateway/result-envelope.ts";
import { runDetachedSubagentContext } from "./detached-context.ts";
import { SubagentAcquireError, SubagentSemaphore } from "./semaphore.ts";
import {
  deterministicSubagentSessionId,
  isInternalSessionId,
  isSubagentSessionId,
  MAX_ACTIVE_SUBAGENTS,
  randomSubagentSessionId,
  SUBAGENT_BATCH_OUTPUT_MAX_BYTES,
  SUBAGENT_DETAILS_MAX_BYTES,
  SUBAGENT_ITEM_OUTPUT_MAX_BYTES,
  type SubagentTaskOutcome,
} from "./types.ts";
import { formatSubagentBatchEnvelope, truncateUtf8 } from "./utf8.ts";

test("session ID generators and predicates strictly match /^subagent-[0-9a-f]{32}$/ and SDK validation", () => {
  const det0 = deterministicSubagentSessionId("parent-session-1", "call-inst-1", 0);
  const det0Again = deterministicSubagentSessionId("parent-session-1", "call-inst-1", 0);
  const det1 = deterministicSubagentSessionId("parent-session-1", "call-inst-1", 1);
  const rand = randomSubagentSessionId();

  assert.equal(det0, det0Again);
  assert.notEqual(det0, det1);
  assert.match(det0, /^subagent-[0-9a-f]{32}$/);
  assert.match(rand, /^subagent-[0-9a-f]{32}$/);

  assert.equal(isSubagentSessionId(det0), true);
  assert.equal(isSubagentSessionId(rand), true);
  assert.equal(isSubagentSessionId("subagent-0123456789abcdef0123456789abcdef"), true);

  // Rejects uppercase, wrong length, extra hyphens, or normal UUIDs
  assert.equal(isSubagentSessionId("subagent-0123456789ABCDEF0123456789abcdef"), false);
  assert.equal(isSubagentSessionId("subagent-0123456789abcdef"), false);
  assert.equal(isSubagentSessionId("subagent-01234567-89ab-cdef-0123-456789abcdef"), false);
  assert.equal(isSubagentSessionId("runtime:node:alpha"), false);
  assert.equal(isSubagentSessionId("f47ac10b-58cc-4372-a567-0e02b2c3d479"), false);

  assert.equal(isInternalSessionId(det0), true);
  assert.equal(isInternalSessionId(rand), true);
  assert.equal(isInternalSessionId("runtime:node:alpha"), true);
  assert.equal(isInternalSessionId("f47ac10b-58cc-4372-a567-0e02b2c3d479"), false);

  // Compatible with branch manager ID storage
  const detMgr = new InMemoryBranchManager(det0);
  const randMgr = new InMemoryBranchManager(rand);
  assert.equal(detMgr.getSessionId(), det0);
  assert.equal(randMgr.getSessionId(), rand);
});

test("truncateUtf8 preserves UTF-8 code-point boundaries, strips lone surrogates, and never emits U+FFFD", () => {
  // Exact fit
  const exact = truncateUtf8("hello", 5);
  assert.deepEqual(exact, { text: "hello", truncated: false, bytes: 5 });

  // Multi-byte CJK (3 bytes/char) + Emoji (4 bytes/codepoint, surrogate pair in UTF-16)
  const mixed = "诊断报告🚀🔥完成测试数据".repeat(20);
  for (const limit of [0, 1, 2, 3, 4, 7, 15, 16, 17, 31, 32, 33, 64, 128]) {
    const out = truncateUtf8(mixed, limit);
    const encoded = Buffer.from(out.text, "utf8");
    assert.ok(encoded.byteLength <= limit, `byteLength ${encoded.byteLength} exceeded ${limit}`);
    assert.equal(encoded.byteLength, out.bytes);
    assert.equal(encoded.toString("utf8").includes("\uFFFD"), false, `unexpected U+FFFD at limit=${limit}`);
  }

  // Lone UTF-16 surrogates are sanitized without producing replacement chars
  const malformed = `valid-\uD800-high-and-\uDC00-low-🚀-end`;
  const cleaned = truncateUtf8(malformed, 1024);
  assert.equal(cleaned.text, "valid--high-and--low-🚀-end");
  assert.equal(Buffer.from(cleaned.text, "utf8").toString("utf8").includes("\uFFFD"), false);
});

test("formatSubagentBatchEnvelope strictly enforces item (<=4KiB), batch (<=12KiB), and details (<=4KiB) budgets", () => {
  const hugeOutput = "📊节点日志分析与错误堆栈追踪🚀\n".repeat(400); // > 12 KiB per item
  const outcomes: SubagentTaskOutcome[] = [0, 1, 2, 3].map((index) => ({
    index,
    name: `investigator-node-${index + 1}-${"x".repeat(80)}`,
    sessionId: deterministicSubagentSessionId("parent-1", "call-1", index),
    status: index === 3 ? "unknown_outcome" : "succeeded",
    mode: "act",
    nodes: [`node-${index + 1}`],
    model: "anthropic/claude-sonnet-4-5",
    thinkingLevel: "medium",
    durationMs: 1234 + index,
    turnsUsed: 4,
    output: hugeOutput,
    error: index === 3 ? "Unverified write receipt ".repeat(25) : undefined,
    unresolvedOperations:
      index === 3
        ? Array.from({ length: 12 }, (_, k) => ({
            operationRef: `op-ref-${k}-${"a".repeat(32)}`,
            node: `node-${index + 1}`,
            pathname: "/write",
            toolName: "node_write",
          }))
        : undefined,
  }));

  const envelope = formatSubagentBatchEnvelope(outcomes);
  assert.equal(envelope.isError, true);
  assert.equal(envelope.details.status, "unknown_outcome");

  const textBytes = Buffer.byteLength(envelope.text, "utf8");
  const detailsBytes = Buffer.byteLength(JSON.stringify(envelope.details), "utf8");
  assert.ok(
    textBytes <= SUBAGENT_BATCH_OUTPUT_MAX_BYTES,
    `batch text ${textBytes} > ${SUBAGENT_BATCH_OUTPUT_MAX_BYTES}`,
  );
  assert.ok(
    detailsBytes <= SUBAGENT_DETAILS_MAX_BYTES,
    `details JSON ${detailsBytes} > ${SUBAGENT_DETAILS_MAX_BYTES}`,
  );
  assert.equal(Buffer.from(envelope.text, "utf8").toString("utf8").includes("\uFFFD"), false);

  // Single-item body cap <= 4 KiB + small header
  const single = formatSubagentBatchEnvelope([
    {
      ...outcomes[0],
      status: "succeeded",
      error: undefined,
      unresolvedOperations: undefined,
    },
  ]);
  assert.equal(single.isError, false);
  assert.ok(Buffer.byteLength(single.text, "utf8") <= SUBAGENT_ITEM_OUTPUT_MAX_BYTES + 512);
});

test("SubagentSemaphore enforces FIFO capacity, deadlineAt timed_out, and parentSignal canceled", async () => {
  assert.equal(MAX_ACTIVE_SUBAGENTS, 4);
  const sem = new SubagentSemaphore(2);

  const rel1 = await sem.acquire();
  const rel2 = await sem.acquire();
  assert.equal(sem.activeCount, 2);

  const order: string[] = [];
  const p3 = sem.acquire().then((rel) => {
    order.push("p3");
    return rel;
  });

  // Waiter that times out while queued
  const pTimeout = sem.acquire({ deadlineAt: Date.now() + 25 });
  await assert.rejects(pTimeout, (err: unknown) => {
    assert.ok(err instanceof SubagentAcquireError);
    assert.equal(err.reason, "timed_out");
    return true;
  });

  // Waiter canceled by parentSignal while queued
  const parentAbort = new AbortController();
  const pCancel = sem.acquire({ parentSignal: parentAbort.signal, deadlineAt: Date.now() + 5_000 });
  const p4 = sem.acquire().then((rel) => {
    order.push("p4");
    return rel;
  });
  parentAbort.abort(new Error("user pressed stop"));
  await assert.rejects(pCancel, (err: unknown) => {
    assert.ok(err instanceof SubagentAcquireError);
    assert.equal(err.reason, "canceled");
    return true;
  });

  // FIFO grant to p3 then p4 as slots release; double release is idempotent
  rel1();
  rel1();
  const rel3 = await p3;
  assert.deepEqual(order, ["p3"]);
  assert.equal(sem.activeCount, 2);

  rel2();
  const rel4 = await p4;
  assert.deepEqual(order, ["p3", "p4"]);
  assert.equal(sem.activeCount, 2);

  rel3();
  rel4();
  assert.equal(sem.activeCount, 0);
  assert.equal(sem.waitingCount, 0);
});

test("runDetachedSubagentContext exits all 5 AsyncLocalStorage stores and allows child session stage context", async () => {
  const store = new MemoryStageStore();
  store.setOwner("parent-sess", "token-1");
  store.setOwner("subagent-0123456789abcdef0123456789abcdef", "token-1");
  const parentCoord = new StageCoordinator(store, "token-1");
  const childId = "subagent-0123456789abcdef0123456789abcdef";
  const childCoord = new StageCoordinator(store, "token-1");

  registerSessionStageCoordinator("parent-sess", parentCoord);
  registerSessionStageCoordinator(childId, childCoord);
  const offParentExec = registerSessionExecution("parent-sess", {
    assertReady() {},
    recovering: false,
  });
  const offChildExec = registerSessionExecution(childId, {
    assertReady() {},
    recovering: false,
  });

  const dummyTicket: CommandTicket = {
    propose() {},
    submit() {},
    response() {},
  };
  const parentAbort = new AbortController();
  parentAbort.abort(new Error("parent request signal aborted"));

  try {
    await withToolStageContext("parent-sess", "parent-call-1", async () =>
      withCommandTicket(dummyTicket, async () =>
        withNodeRequestSignal(parentAbort.signal, async () =>
          withNodeResultContext(async () =>
            withNodeVerification({ kind: "operation", ref: "op-1", nodeName: "node-1" }, async () => {
              rememberNodeResult("parent-node", { resultRef: { id: "parent-result-ref" } });
              assert.equal(currentToolStageContext()?.sessionId, "parent-sess");
              assert.equal(currentCommandTicket(), dummyTicket);
              assert.equal(currentNodeVerification()?.ref, "op-1");

              // Without detaching, switching session in withToolStageContext throws StageCommitUnavailableError!
              await assert.rejects(
                () => withToolStageContext(childId, "child-call-1", async () => "bad"),
                (err: any) => {
                  assert.equal(err?.code, "STAGE_COMMIT_UNAVAILABLE");
                  assert.match(String(err?.cause?.message), /nested managed tool cannot switch sessions/);
                  return true;
                },
              );

              await runDetachedSubagentContext(async () => {
                assert.equal(currentToolStageContext(), undefined);
                assert.equal(currentCommandTicket(), undefined);
                assert.equal(currentNodeVerification(), undefined);

                // Parent's implicit resultRef must NOT leak into child's boundedToolResult
                const childEnvelope = boundedToolResult("ok", { node: "child-node" });
                assert.equal((childEnvelope.details as any).resultRef, undefined);

                // Child session can cleanly open its own ToolStageContext
                const childRes = await withToolStageContext(childId, "child-call-1", async () => {
                  return currentToolStageContext()?.sessionId;
                });
                assert.equal(childRes, childId);
              });

              // Parent contexts remain intact after detached block returns
              assert.equal(currentToolStageContext()?.sessionId, "parent-sess");
              assert.equal(currentCommandTicket(), dummyTicket);
              assert.equal(currentNodeVerification()?.ref, "op-1");
            }),
          ),
        ),
      ),
    );
  } finally {
    offChildExec();
    offParentExec();
    unregisterSessionStageCoordinator(childId, childCoord);
    unregisterSessionStageCoordinator("parent-sess", parentCoord);
  }
});

test("assertRecoveryActionAllowedForSession blocks new subagent execution while parent session is recovering", () => {
  const off = registerSessionExecution("recovering-parent", {
    assertReady() {},
    recovering: true,
  });
  try {
    assert.throws(
      () => assertRecoveryActionAllowedForSession("recovering-parent", "execute"),
      StageConflictError,
    );
    // Observation or explicit operationRef remains allowed
    assert.doesNotThrow(() => assertRecoveryActionAllowedForSession("recovering-parent", "observe"));
    assert.doesNotThrow(() => assertRecoveryActionAllowedForSession("recovering-parent", "execute", "op-123"));
  } finally {
    off();
  }
});

test("HttpStageStore retries HTTP 429 up to 4 times cancelling response bodies, and fails on 5th 429", async () => {
  let attempts = 0;
  let canceledBodies = 0;

  const storeOk = new HttpStageStore({
    baseUrl: "http://brain.invalid",
    timeoutMs: 2_000,
    fetchImpl: async () => {
      attempts++;
      if (attempts <= 4) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"error":"rate_limited"}'));
          },
          cancel() {
            canceledBodies++;
          },
        });
        return new Response(stream, { status: 429 });
      }
      return new Response(JSON.stringify({ sessions: [{ sessionId: "s1", branchId: "main", config: {} }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const list = await storeOk.listSessions();
  assert.equal(attempts, 5);
  assert.equal(canceledBodies, 4);
  assert.equal(list.length, 1);
  assert.equal(list[0].sessionId, "s1");

  let failAttempts = 0;
  const storeExhausted = new HttpStageStore({
    baseUrl: "http://brain.invalid",
    timeoutMs: 2_000,
    fetchImpl: async () => {
      failAttempts++;
      return new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    },
  });

  await assert.rejects(() => storeExhausted.listSessions(), /stage service HTTP 429/);
  assert.equal(failAttempts, 5); // initial + 4 retries
});
