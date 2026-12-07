import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryStageStore, StageConflictError, stageHash, type Stage, type StageKind } from "./stage-store.ts";

const makeStage = (stageId: string, kind: StageKind, payload: unknown): Stage => {
  const content = { schemaVersion: 1 as const, stageId, sessionId: "s", branchId: "main", kind, payload };
  return { ...content, contentHash: stageHash(content) };
};
const request = (id = "request", toolCallId = "call") => makeStage(id, "node_request", { toolCallId, pathname: "/write", serializedBody: '{"commandId":"original"}' });
const skipped = () => makeStage("skipped", "tool_result", { toolCallId: "call", details: { operationRef: "original-call", decision: "cancel", dispatchState: "not_dispatched" } });

for (const order of ["cancel-first", "request-first"] as const) {
  test(`new stages atomically reject the losing call-only recovery action: ${order}`, async () => {
    const store = new MemoryStageStore(); store.setOwner("s", "owner");
    const call = await store.commit(makeStage("original-call", "tool_call", { toolCallId: "call" }), 0, "owner");
    const first = order === "cancel-first" ? skipped() : request();
    const second = order === "cancel-first" ? request() : skipped();
    const receipt = await store.commit(first, call.head, "owner");
    await assert.rejects(store.commit(second, receipt.head, "owner"), StageConflictError);
    assert.deepEqual(await store.commit(first, 0, "owner"), receipt);
    assert.equal(await store.get(second.stageId), undefined);
    assert.equal((await store.readHistory("s", "main")).head, receipt.head);
  });
}

test("composite subrequests and real Node cancellation remain valid before the result", async () => {
  const store = new MemoryStageStore(); store.setOwner("s", "owner");
  let head = (await store.commit(makeStage("original-call", "tool_call", { toolCallId: "call" }), 0, "owner")).head;
  const first = request("file-1");
  const receipt = await store.commit(first, head, "owner"); head = receipt.head;
  head = (await store.commit(request("file-2"), head, "owner")).head;
  head = (await store.commit(makeStage("real-cancel", "tool_result", { toolCallId: "call", details: { operationRef: "file-1", decision: "cancel", status: "canceled" } }), head, "owner")).head;
  assert.deepEqual(await store.commit(first, 0, "owner"), receipt);
  await assert.rejects(store.commit(request("after-result"), head, "owner"), StageConflictError);
});

for (const declaration of ["tool_call", "assistant_message"] as const) {
  test(`a new ${declaration} declaration bounds a reused toolCallId instance`, async () => {
    const store = new MemoryStageStore(); store.setOwner("s", "owner");
    let head = (await store.commit(makeStage("old-call", "tool_call", { toolCallId: "call" }), 0, "owner")).head;
    head = (await store.commit(request("old-request"), head, "owner")).head;
    head = (await store.commit(makeStage("old-result", "tool_result", { toolCallId: "call" }), head, "owner")).head;
    const payload = declaration === "tool_call" ? { toolCallId: "call" } : { role: "assistant", content: [{ type: "toolCall", id: "call", name: "node_write", arguments: {} }] };
    head = (await store.commit(makeStage("new-call", declaration, payload), head, "owner")).head;
    await store.commit(request("new-request"), head, "owner");
  });
}

for (const order of ["cancel-first", "request-first"] as const) {
  test(`a late validated declaration cannot reopen its assistant call: ${order}`, async () => {
    const store = new MemoryStageStore(); store.setOwner("s", "owner");
    const declaration = { role: "assistant", content: [{ type: "toolCall", id: "call" }] };
    let head = (await store.commit(makeStage("assistant", "assistant_message", declaration), 0, "owner")).head;
    head = (await store.commit(order === "cancel-first" ? skipped() : request(), head, "owner")).head;
    head = (await store.commit(makeStage("late-validation", "tool_call", { toolCallId: "call" }), head, "owner")).head;
    await assert.rejects(store.commit(order === "cancel-first" ? request() : skipped(), head, "owner"), StageConflictError);
    head = (await store.commit(makeStage("next-assistant", "assistant_message", declaration), head, "owner")).head;
    await store.commit(request("next-call-request"), head, "owner");
    if (order === "cancel-first") assert.deepEqual(await store.commit(skipped(), 0, "owner"), (await store.get("skipped"))!.receipt);
  });
}

test("lone-surrogate tool call IDs normalize to U+FFFD under UTF-8 canonical semantics", async () => {
  const store = new MemoryStageStore(); store.setOwner("s", "owner");
  let head = (await store.commit(makeStage("surrogate-call", "tool_call", { toolCallId: "\ud800" }), 0, "owner")).head;
  head = (await store.commit(makeStage("surrogate-result", "tool_result", { toolCallId: "\ud800" }), head, "owner")).head;
  // Lone surrogates normalize to U+FFFD (matching Go encoding/json), so \ud801, \ufffd, and \ud800 share the completed identity.
  await assert.rejects(store.commit(request("other-surrogate", "\ud801"), head, "owner"), StageConflictError);
  await assert.rejects(store.commit(request("replacement-character", "\ufffd"), head, "owner"), StageConflictError);
  await assert.rejects(store.commit(request("completed-surrogate", "\ud800"), head, "owner"), StageConflictError);
  // Valid UTF-8 surrogate pairs (non-BMP characters) remain distinct from U+FFFD.
  head = (await store.commit(request("valid-emoji", "\ud83d\ude00"), head, "owner")).head;
  const committed = await store.get("surrogate-call");
  assert.equal((committed?.stage.payload as { toolCallId: string }).toolCallId, "\ufffd");
});

test("Fix 6: beforeDispatchCancel is rejected once a tool call already has a tool_result (with or without callInstanceId)", async () => {
  for (const withInstance of [false, true]) {
    const store = new MemoryStageStore(); store.setOwner("s", "owner");
    const callStage = makeStage("orig-call", "tool_call", { toolCallId: "call" });
    let head = (await store.commit(callStage, 0, "owner")).head;
    const extra = withInstance ? { callInstanceId: "orig-call" } : {};
    head = (await store.commit(makeStage("done-result", "tool_result", { toolCallId: "call", ...extra }), head, "owner")).head;
    for (const decision of ["cancel", "skip"] as const) {
      const lateCancel = makeStage(`late-${decision}`, "tool_result", {
        toolCallId: "call",
        ...extra,
        details: { operationRef: "orig-call", decision, dispatchState: "not_dispatched" },
      });
      await assert.rejects(store.commit(lateCancel, head, "owner"), (err: unknown) =>
        err instanceof StageConflictError && /already completed/.test(err.message));
    }
  }
});

test("Invariant 3: beforeDispatchCancel without operationRef and empty callInstanceId fallback cannot bypass preconditions", async () => {
  const store = new MemoryStageStore();
  store.setOwner("s", "owner");
  let head = (await store.commit(makeStage("asst-1", "assistant_message", { content: [{ type: "toolCall", id: "call", name: "node_exec" }] }), 0, "owner")).head;
  head = (await store.commit(request("req-1", "call"), head, "owner")).head;
  // An unrelated undeclared explicit callInstanceId must not hijack implicit lookup.
  head = (await store.commit(makeStage("orphan-call", "tool_call", { toolCallId: "call", callInstanceId: '["call","orphan","call"]' }), head, "owner")).head;
  for (const decision of ["cancel", "skip"] as const) {
    for (const callInstanceId of [undefined, ""]) {
      const bypass = makeStage(`bypass-${decision}-${callInstanceId ?? "undef"}`, "tool_result", {
        toolCallId: "call",
        ...(callInstanceId !== undefined ? { callInstanceId } : {}),
        details: { decision, dispatchState: "not_dispatched" },
      });
      await assert.rejects(store.commit(bypass, head, "owner"), (err: unknown) =>
        err instanceof StageConflictError && /confirmed Node request/.test(err.message));
    }
  }
});

test("Ext-1: late tool_call with explicit callInstanceId cannot reopen a canceled or completed invocation", async () => {
  const store = new MemoryStageStore();
  store.setOwner("s", "owner");
  const asst = makeStage("asst-reopen", "assistant_message", {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "node_exec" }],
  });
  let head = (await store.commit(asst, 0, "owner")).head;
  const inst1 = JSON.stringify(["call", "asst-reopen", "call-1"]);
  head = (await store.commit(
    makeStage("cancel-1", "tool_result", {
      toolCallId: "call-1",
      callInstanceId: inst1,
      isError: true,
      details: { decision: "cancel", dispatchState: "not_dispatched" },
    }),
    head,
    "owner",
  )).head;
  await assert.rejects(
    store.commit(
      makeStage("late-call-1", "tool_call", { toolCallId: "call-1", callInstanceId: inst1, toolName: "node_exec" }),
      head,
      "owner",
    ),
    (err: unknown) => err instanceof StageConflictError && /already completed; cannot reopen/.test(err.message),
  );

  // Also reject after normal tool_result completion.
  const asst2 = makeStage("asst-done", "assistant_message", {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-2", name: "node_write" }],
  });
  head = (await store.commit(asst2, head, "owner")).head;
  const inst2 = JSON.stringify(["call", "asst-done", "call-2"]);
  head = (await store.commit(
    makeStage("done-2", "tool_result", { toolCallId: "call-2", callInstanceId: inst2, isError: false }),
    head,
    "owner",
  )).head;
  await assert.rejects(
    store.commit(
      makeStage("late-call-2", "tool_call", { toolCallId: "call-2", callInstanceId: inst2, toolName: "node_write" }),
      head,
      "owner",
    ),
    (err: unknown) => err instanceof StageConflictError && /already completed; cannot reopen/.test(err.message),
  );
});

test("duplicate tool_result on completed invocation is rejected while same-stageId retry and new declaration succeed", async () => {
  for (const mode of ["explicit", "implicit"] as const) {
    const store = new MemoryStageStore();
    store.setOwner("s", "owner");
    const call1 = makeStage("call-inst-1", "tool_call", { toolCallId: "call-dup" });
    let head = (await store.commit(call1, 0, "owner")).head;
    const extra = mode === "explicit" ? { callInstanceId: "call-inst-1" } : {};
    const firstResult = makeStage("res-1", "tool_result", {
      toolCallId: "call-dup",
      ...extra,
      isError: false,
      content: [{ type: "text", text: "first" }],
    });
    const receipt = await store.commit(firstResult, head, "owner");
    head = receipt.head;

    // Same-stageId idempotent replay MUST still return the original receipt.
    assert.deepEqual(await store.commit(firstResult, 0, "owner"), receipt);

    // Second tool_result with a distinct stageId MUST be rejected with 409 conflict.
    const dupResult = makeStage("res-2", "tool_result", {
      toolCallId: "call-dup",
      ...extra,
      isError: true,
      content: [{ type: "text", text: "second" }],
    });
    await assert.rejects(
      store.commit(dupResult, head, "owner"),
      (err: unknown) => err instanceof StageConflictError && /already completed; cannot commit duplicate tool result/.test(err.message),
    );
    assert.equal(await store.get("res-2"), undefined);
    assert.equal((await store.readHistory("s", "main")).head, head);

    // Re-declaring a new call instance with the same toolCallId MUST accept its own tool_result,
    // and then reject a duplicate tool_result against the new instance as well.
    const call2 = makeStage("call-inst-2", "tool_call", { toolCallId: "call-dup" });
    head = (await store.commit(call2, head, "owner")).head;
    const extra2 = mode === "explicit" ? { callInstanceId: "call-inst-2" } : {};
    const resNew = makeStage("res-new-1", "tool_result", {
      toolCallId: "call-dup",
      ...extra2,
      isError: false,
      content: [{ type: "text", text: "new-instance" }],
    });
    head = (await store.commit(resNew, head, "owner")).head;
    await assert.rejects(
      store.commit(makeStage("res-new-dup", "tool_result", { toolCallId: "call-dup", ...extra2, isError: false }), head, "owner"),
      (err: unknown) => err instanceof StageConflictError && /already completed; cannot commit duplicate tool result/.test(err.message),
    );
  }
});
