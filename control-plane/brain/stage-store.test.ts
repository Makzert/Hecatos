import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmStage, MemoryStageStore, serializeCanonicalJson, stageHash, StageCommitUnavailableError, StageConflictError, type Stage, type StageStore } from "./stage-store.ts";
import { StageCoordinator } from "./stage-coordinator.ts";

const stage = (stageId: string, payload: unknown, historyDelta?: unknown): Stage => {
  const content = {
    schemaVersion: 1 as const, stageId, sessionId: "session-1", branchId: "main",
    kind: "user_message" as const, payload,
    ...(historyDelta === undefined ? {} : { historyDelta }),
  };
  return { ...content, contentHash: stageHash(content) };
};

test("commit atomically advances the branch and its history view", async () => {
  const store = new MemoryStageStore();
  store.setOwner("session-1", "owner-1");
  const first = stage("stage-1", { text: "hello" }, { role: "user", content: "hello" });
  const receipt = await store.commit(first, 0, "owner-1");
  assert.equal(receipt.head, receipt.index);
  assert.deepEqual(await store.readHistory("session-1", "main"), {
    head: receipt.index,
    entries: [{ role: "user", content: "hello" }],
  });
  assert.deepEqual(await store.commit(first, 0, "owner-1"), receipt);
  await assert.rejects(store.commit(stage("stage-1", { text: "different" }), 0, "owner-1"), StageConflictError);
  await assert.rejects(store.commit(stage("stage-2", {}), 0, "owner-1"), StageConflictError);
});

test("invalid stage data cannot advance history without storing the stage", async () => {
  const store = new MemoryStageStore();
  store.setOwner("session-1", "owner-1");
  await assert.rejects(store.commit({ ...stage("forged", { text: "safe" }), payload: { text: "changed" } }, 0, "owner-1"), StageConflictError);
  assert.throws(() => stage("nan", { value: NaN }), StageConflictError);
  assert.throws(() => stage("infinite", { value: Infinity }), StageConflictError);
  assert.throws(() => stage("negative-zero", { value: -0 }), StageConflictError);
  assert.throws(() => stage("date", { value: new Date("2026-01-01") }), StageConflictError);
  assert.throws(() => stage("function", { callback: () => {} }), StageConflictError);
  assert.throws(() => stage("sparse", { values: [, 1] }), StageConflictError);
  assert.deepEqual(await store.readHistory("session-1", "main"), { head: 0, entries: [] });
  assert.deepEqual(await store.readStages("session-1", "main"), []);
});

test("optional undefined fields are removed from the committed canonical stage", async () => {
  const store = new MemoryStageStore();
  store.setOwner("session-1", "owner-1");
  const record = stage("stage-1", { text: "hello", optional: undefined });
  const receipt = await store.commit(record, 0, "owner-1");
  const committed = await store.get(record.stageId);
  assert.deepEqual(committed?.stage.payload, { text: "hello" });
  assert.equal(committed?.receipt.contentHash, receipt.contentHash);
  assert.deepEqual(await store.commit(stage("stage-1", { text: "hello" }), 0, "owner-1"), receipt);
});

test("a same-ID retry cannot substitute a non-JSON value with the same JSON spelling", async () => {
  const store = new MemoryStageStore();
  store.setOwner("session-1", "owner-1");
  const record = stage("stage-1", { value: null });
  await store.commit(record, 0, "owner-1");
  await assert.rejects(store.commit({ ...record, payload: { value: NaN } }, 0, "owner-1"), StageConflictError);
  assert.deepEqual((await store.get(record.stageId))?.stage.payload, { value: null });
});

test("stale owner cannot commit or replay a stage", async () => {
  const store = new MemoryStageStore();
  store.setOwner("session-1", "owner-1");
  const committed = stage("stage-1", {});
  await store.commit(committed, 0, "owner-1");
  store.setOwner("session-1", "owner-2");
  await assert.rejects(store.commit(committed, 0, "owner-1"), StageConflictError);
  await assert.rejects(store.commit(stage("stage-2", {}), 1, "owner-1"), StageConflictError);
  await assert.rejects(store.get(committed.stageId, "owner-1"), StageConflictError);
});

test("a lost receipt cannot be confirmed after its owner is fenced", async () => {
  const backend = new MemoryStageStore();
  backend.setOwner("session-1", "owner-1");
  const record = stage("stage-1", { operation: "write" });
  const store: StageStore = {
    commit: async (input, head, owner) => {
      await backend.commit(input, head, owner);
      backend.setOwner("session-1", "owner-2");
      throw new Error("response lost");
    },
    get: (id, owner) => backend.get(id, owner),
    readHistory: (session, branch) => backend.readHistory(session, branch),
    readStages: (session, branch) => backend.readStages(session, branch),
    readQueue: (session, branch) => backend.readQueue(session, branch),
  };
  await assert.rejects(confirmStage(store, record, 0, "owner-1"), StageConflictError);
});

test("lost acknowledgement resolves by the same stage ID", async () => {
  const backend = new MemoryStageStore();
  backend.setOwner("session-1", "owner-1");
  const record = stage("stage-1", { operation: "write" });
  const uncertain: StageStore = {
    ...backend,
    commit: async (input, head, owner) => {
      await backend.commit(input, head, owner);
      throw new Error("response lost");
    },
    get: (id, owner) => backend.get(id, owner),
    readHistory: (sessionId, branchId) => backend.readHistory(sessionId, branchId),
    readStages: (sessionId, branchId) => backend.readStages(sessionId, branchId),
    readQueue: (session, branch) => backend.readQueue(session, branch),
  };
  const receipt = await confirmStage(uncertain, record, 0, "owner-1");
  assert.equal(receipt.stageId, record.stageId);
  assert.equal((await backend.readHistory("session-1", "main")).head, receipt.head);
});

test("lookup cannot confirm a different committed payload", async () => {
  const expected = stage("stage-1", { operation: "write" });
  const different = stage("stage-1", { operation: "delete" });
  const store: StageStore = {
    commit: async () => { throw new Error("response lost"); },
    get: async () => ({ stage: different, receipt: {
      stageId: expected.stageId, index: 1, term: 1, head: 1, contentHash: expected.contentHash,
    } }),
    readHistory: async () => ({ head: 0, entries: [] }),
    readStages: async () => [],
    readQueue: async () => new MemoryStageStore().readQueue("session-1", "main"),
  };
  await assert.rejects(confirmStage(store, expected, 0, "owner-1"), StageConflictError);
});

test("unresolved acknowledgement suspends the stage", async () => {
  const unavailable: StageStore = {
    commit: async () => { throw new Error("timeout"); },
    get: async () => undefined,
    readHistory: async () => ({ head: 0, entries: [] }),
    readStages: async () => [],
    readQueue: async () => new MemoryStageStore().readQueue("session-1", "main"),
  };
  await assert.rejects(confirmStage(unavailable, stage("stage-1", {}), 0, "owner-1"), StageCommitUnavailableError);
});

test("coordinator keeps its head after a same-ID retry", async () => {
  const store = new MemoryStageStore();
  store.setOwner("session-1", "owner-1");
  const coordinator = new StageCoordinator(store, "owner-1");
  await coordinator.commit("session-1", "main", "user_message", { text: "a" }, undefined, "stage-a");
  await coordinator.commit("session-1", "main", "user_message", { text: "b" }, undefined, "stage-b");
  await coordinator.commit("session-1", "main", "user_message", { text: "a" }, undefined, "stage-a");
  await coordinator.commit("session-1", "main", "user_message", { text: "c" }, undefined, "stage-c");
  assert.equal((await store.readStages("session-1", "main")).length, 3);
});

test("same-ID retry resolves an unknown prior receipt without creating another stage", async () => {
  const backend = new MemoryStageStore();
  backend.setOwner("session-1", "owner-1");
  let lookupAvailable = false;
  const store: StageStore = {
    commit: async (input, head, owner) => {
      const receipt = await backend.commit(input, head, owner);
      if (!lookupAvailable) throw new Error("receipt lost");
      return receipt;
    },
    get: (id, owner) => lookupAvailable ? backend.get(id, owner) : Promise.reject(new Error("lookup unavailable")),
    readHistory: (sessionId, branchId) => backend.readHistory(sessionId, branchId),
    readStages: (sessionId, branchId) => backend.readStages(sessionId, branchId),
    readQueue: (session, branch) => backend.readQueue(session, branch),
  };
  const coordinator = new StageCoordinator(store, "owner-1");
  await assert.rejects(coordinator.commit("session-1", "main", "external_event", { text: "done" }, undefined, "delivery-1"), StageCommitUnavailableError);
  lookupAvailable = true;
  await coordinator.commit("session-1", "main", "external_event", { text: "done" }, undefined, "delivery-1");
  assert.equal((await backend.readStages("session-1", "main")).length, 1);
});

test("unavailable initial head lookup is a suspended stage, not an ordinary error", async () => {
  const backend = new MemoryStageStore();
  backend.setOwner("session-1", "owner-1");
  let available = false;
  const store: StageStore = {
    commit: (input, head, owner) => backend.commit(input, head, owner),
    get: (id, owner) => backend.get(id, owner),
    readHistory: (sessionId, branchId) => available ? backend.readHistory(sessionId, branchId) : Promise.reject(new Error("offline")),
    readStages: (sessionId, branchId) => backend.readStages(sessionId, branchId),
    readQueue: (session, branch) => backend.readQueue(session, branch),
  };
  const coordinator = new StageCoordinator(store, "owner-1");
  let stageId = "";
  await assert.rejects(coordinator.commit("session-1", "main", "user_message", { text: "a" }), (error: unknown) => {
    assert.ok(error instanceof StageCommitUnavailableError);
    stageId = error.stageId;
    return true;
  });
  available = true;
  await coordinator.retryUnresolved(stageId);
  assert.equal((await backend.readStages("session-1", "main"))[0].stage.stageId, stageId);
});

test("serializeCanonicalJson matches Go 1.26.5 encoding/json UTF-8 canonical encoding", () => {
  // UTF-8 byte order for object keys (no V8 array-index reordering: "01" < "10" < "2" < "a", U+E000 < U+1F600).
  assert.equal(
    serializeCanonicalJson({ "2": "two", "10": "ten", "01": "one", a: 1, "\ud83d\ude00": "emoji", "\ue000": "pua" }),
    '{"01":"one","10":"ten","2":"two","a":1,"\ue000":"pua","\ud83d\ude00":"emoji"}',
  );
  // String escaping: \b, \f, \n, \r, \t, \u0000-\u001f, \u2028, \u2029, unescaped <>&, literal U+FFFD for lone surrogates.
  assert.equal(
    serializeCanonicalJson({ text: "\b\f\n\r\t\x00\x1f<>&\u2028\u2029\ud800" }),
    '{"text":"\\b\\f\\n\\r\\t\\u0000\\u001f<>&\\u2028\\u2029\ufffd"}',
  );
  // Key toWellFormed() normalization + last-wins deduplication (matching Go map[string]any), omitting undefined.
  assert.equal(
    serializeCanonicalJson({ "\ud800": "first", "\ud801": "second", "\ud802": undefined }),
    '{"\ufffd":"second"}',
  );
  // Strict validation preserved: -0, non-finite numbers, cycles, sparse arrays, extra array props, symbols, hidden/accessor props.
  assert.throws(() => serializeCanonicalJson(-0), StageConflictError);
  assert.throws(() => serializeCanonicalJson({ x: -0 }), StageConflictError);
  assert.throws(() => serializeCanonicalJson(NaN), StageConflictError);
  assert.throws(() => serializeCanonicalJson(Infinity), StageConflictError);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => serializeCanonicalJson(cyclic), StageConflictError);
  const sparse = [1, , 3];
  assert.throws(() => serializeCanonicalJson(sparse), StageConflictError);
  const arrWithProp = Object.assign([1], { extra: 2 });
  assert.throws(() => serializeCanonicalJson(arrWithProp), StageConflictError);
  assert.throws(() => serializeCanonicalJson({ [Symbol("k")]: 1 }), StageConflictError);
  const hidden = {};
  Object.defineProperty(hidden, "secret", { value: 1, enumerable: false });
  assert.throws(() => serializeCanonicalJson(hidden), StageConflictError);
  const accessor = { get x() { return 1; } };
  assert.throws(() => serializeCanonicalJson(accessor), StageConflictError);
});

test("MemoryStageStore persists toWellFormed-normalized strings matching Go FSM", async () => {
  const store = new MemoryStageStore();
  store.setOwner("session-1", "owner-1");
  const raw = stage("surrogate-stage", { "\ud800": "old", "\ud801": "new", val: "a\ud800b" });
  const normalized = stage("surrogate-stage", { "\ufffd": "new", val: "a\ufffdb" });
  assert.equal(raw.contentHash, normalized.contentHash);
  await store.commit(raw, 0, "owner-1");
  const stored = await store.get("surrogate-stage");
  assert.deepEqual(stored?.stage.payload, { "\ufffd": "new", val: "a\ufffdb" });
});
