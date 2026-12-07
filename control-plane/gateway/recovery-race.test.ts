import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { MemoryStageStore, StageConflictError } from "../brain/stage-store.ts";
import { registerSessionExecution, setTestStageCoordinator, unregisterSessionExecution, withToolStageContext } from "../brain/managed-runtime.ts";
import { executeRecovery } from "./recovery.ts";

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
class PausingRecoveryStore extends MemoryStageStore {
  beforeRead?: () => Promise<void>;
  override async readStages(sessionId: string, branchId: string) {
    await this.beforeRead?.();
    return super.readStages(sessionId, branchId);
  }
}
async function setup(t: TestContext) {
  const store = new PausingRecoveryStore(); store.setOwner("session", "owner");
  const coordinator = new StageCoordinator(store, "owner");
  setTestStageCoordinator(coordinator);
  registerSessionExecution("session", { assertReady() {}, recovering: true });
  t.after(() => { setTestStageCoordinator(undefined); unregisterSessionExecution("session"); });
  await coordinator.commit("session", "main", "tool_call", { toolCallId: "original", toolName: "node_write", input: {} }, undefined, "original-call");
  let dispatched = 0;
  const dispatch = async () => {
    await coordinator.commit("session", "main", "node_request", { toolCallId: "original", node: "test", targetUrl: "http://not-called", pathname: "/write", method: "POST", serializedBody: '{"commandId":"original-command"}' }, undefined, "original-request");
    dispatched++;
    return { content: [{ type: "text", text: "actual result" }] };
  };
  const run = <T>(action: () => Promise<T>) => withToolStageContext("session", "recovery-action", action);
  const recover = (action: "retry" | "cancel", execute?: () => Promise<any>) => run(() => executeRecovery("node_write", { recovery: { operationRef: "original-call", action } }, execute));
  return { store, dispatch, recover, dispatched: () => dispatched };
}

test("parallel recovery: confirmed predispatch cancellation prevents the delayed first dispatch", async (t) => {
  const h = await setup(t), retryEntered = latch(), releaseRetry = latch();
  const retry = h.recover("retry", async () => { retryEntered.release(); await releaseRetry.promise; return h.dispatch(); });
  const retryOutcome = retry.then(() => undefined, (error: unknown) => error);
  try {
    await retryEntered.promise;
    await h.recover("cancel");
    releaseRetry.release();
    assert(await retryOutcome instanceof StageConflictError);
    assert.equal(h.dispatched(), 0, "a confirmed cancellation still allowed the original business request to dispatch");
    assert.equal((await h.store.readStages("session", "main")).filter(({ stage }) => stage.kind === "node_request").length, 0);
  } finally { releaseRetry.release(); await retryOutcome; }
});

test("parallel recovery: a confirmed first request prevents the paused predispatch cancellation from closing it", async (t) => {
  const h = await setup(t), cancelPaused = latch(), releaseCancel = latch(), requestConfirmed = latch(), releaseRetry = latch();
  let reads = 0;
  h.store.beforeRead = async () => {
    if (++reads === 3) { cancelPaused.release(); await releaseCancel.promise; }
  };
  const cancel = h.recover("cancel");
  const cancelOutcome = cancel.then(() => undefined, (error: unknown) => error);
  let retryOutcome: Promise<unknown> | undefined;
  try {
    await cancelPaused.promise; // get/confirmDecision saw call_only; completion has not reread yet.
    const retry = h.recover("retry", async () => { const result = await h.dispatch(); requestConfirmed.release(); await releaseRetry.promise; return result; });
    retryOutcome = retry.then(() => undefined, (error: unknown) => error);
    await requestConfirmed.promise;
    releaseCancel.release();
    assert(await cancelOutcome instanceof StageConflictError);
    const stages = await h.store.readStages("session", "main");
    assert.equal(stages.filter(({ stage }) => stage.kind === "node_request").length, 1);
    assert.equal(stages.filter(({ stage }) => stage.kind === "tool_result").length, 0, "not_dispatched cancellation falsely closed an already confirmed request");
    releaseRetry.release();
    assert.equal(await retryOutcome, undefined);
  } finally { releaseCancel.release(); releaseRetry.release(); await cancelOutcome; await retryOutcome; }
});
