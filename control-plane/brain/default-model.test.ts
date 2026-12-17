import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createBrainHostServer, ManagedBrainHost } from "./host.ts";
import { LeaderActivationUnavailableError } from "./host-mcp-sync.ts";
import {
  isImageGenerationModelId,
  parseDefaultModelRef,
  pickPreferredFallbackModel,
  RUNTIME_SETTINGS_SESSION_ID,
  tryParseDefaultModelRef,
} from "./host-lifecycle.ts";
import type { LlmProvider } from "./llm-provider.ts";
import { OperatorInputError } from "./mcp-fencing.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { stageHash, StageCommitUnavailableError, StageConflictError, type Stage } from "./stage-store.ts";
import { makeAssistantReply, TEST_MODEL } from "../test-helpers/brain-fixtures.ts";

function makeModel(provider: string, id: string, name: string, overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    ...TEST_MODEL,
    provider,
    id,
    name,
    ...overrides,
  };
}

function makeMultiModelProvider(
  models: Model<Api>[],
  options: { failListAvailable?: () => boolean } = {},
): LlmProvider {
  return {
    getModel: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
    listModels: () => [...models],
    listAvailableModels: async () => {
      if (options.failListAvailable?.()) {
        throw new Error("provider unavailable");
      }
      return [...models];
    },
    checkAuth: async () => true,
    getAuth: async () => undefined,
    getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
    stream: () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = makeAssistantReply("ok");
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "stop", message: msg });
      });
      return stream;
    },
  };
}

async function startServer(
  host: Parameters<typeof createBrainHostServer>[0],
  token?: string,
  options?: Parameters<typeof createBrainHostServer>[3],
) {
  const server = createBrainHostServer(host, token, undefined, options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
}

test("image model detection and preferred fallback selection skip image-generation models", () => {
  assert.equal(isImageGenerationModelId("gpt-image-2"), true);
  assert.equal(isImageGenerationModelId("openai/gpt-image-1"), true);
  assert.equal(isImageGenerationModelId("google/imagen-3.0"), true);
  assert.equal(isImageGenerationModelId("dall-e-3"), true);
  assert.equal(isImageGenerationModelId("black-forest/flux-pro"), true);
  assert.equal(isImageGenerationModelId("midjourney-v6"), true);
  assert.equal(isImageGenerationModelId("nano-banana-pro"), true);
  assert.equal(isImageGenerationModelId("gpt-image-2/"), true);
  assert.equal(isImageGenerationModelId("deepseek-v4.1-flash"), false);
  assert.equal(isImageGenerationModelId("claude-sonnet-4"), false);
  assert.equal(isImageGenerationModelId(""), false);

  const mixed = [
    { id: "gpt-image-2" },
    { id: "imagen-3" },
    { id: "deepseek-v4" },
    { id: "gpt-5" },
  ];
  assert.deepEqual(pickPreferredFallbackModel(mixed), { id: "deepseek-v4" });

  const allImages = [{ id: "gpt-image-2" }, { id: "flux-pro" }];
  assert.deepEqual(pickPreferredFallbackModel(allImages), { id: "gpt-image-2" });
  assert.equal(pickPreferredFallbackModel([]), undefined);
});

test("tryParseDefaultModelRef and parseDefaultModelRef enforce strict validation without throwing on replay", () => {
  assert.deepEqual(tryParseDefaultModelRef(null), { ok: true, value: null });
  assert.equal(parseDefaultModelRef(null), null);

  assert.deepEqual(tryParseDefaultModelRef({ provider: " openai ", id: " gpt-5 " }), {
    ok: true,
    value: { provider: "openai", id: "gpt-5" },
  });
  assert.deepEqual(parseDefaultModelRef({ provider: "openai", id: "gpt-5" }), {
    provider: "openai",
    id: "gpt-5",
  });

  const inherited = Object.create({ provider: "openai", id: "gpt-5" });
  class CustomRef {
    provider = "openai";
    id = "gpt-5";
  }

  const invalidCases: unknown[] = [
    undefined,
    "openai/gpt-5",
    123,
    [],
    {},
    { provider: "openai" },
    { id: "gpt-5" },
    inherited,
    new CustomRef(),
    { provider: "\nopenai", id: "gpt-5" },
    { provider: "openai", id: "gpt-5\t" },
    { provider: "openai", id: "gpt-5\u0000" },
    { provider: "openai", id: "gpt-5\u007f" },
    { provider: "__proto__", id: "gpt-5" },
    { provider: "openai", id: "__proto__" },
    { provider: "openai", id: "constructor" },
    { provider: "openai", id: "prototype" },
    { provider: "bad provider!", id: "gpt-5" },
    { provider: "openai", id: "   " },
    { provider: "openai", id: "x".repeat(257) },
  ];

  for (const raw of invalidCases) {
    assert.deepEqual(tryParseDefaultModelRef(raw), { ok: false });
    assert.throws(
      () => parseDefaultModelRef(raw),
      (err) => err instanceof OperatorInputError && err.message === "invalid_default_model",
    );
  }
});

test("POST /models/default persists, deduplicates, resets without provider listing, and hides runtime:settings", async () => {
  const imageModel = makeModel("relay", "gpt-image-2", "GPT Image 2");
  const deepseekModel = makeModel("relay", "deepseek-v4", "DeepSeek V4");
  const claudeModel = makeModel("anthropic", "claude-sonnet-4", "Claude Sonnet 4");
  let failProvider = false;

  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([imageModel, deepseekModel, claudeModel], {
      failListAvailable: () => failProvider,
    }),
  });
  await host.start();
  const srv = await startServer(host, "secret-token");
  const headers = {
    authorization: "Bearer secret-token",
    "content-type": "application/json",
  };
  try {
    // Unconfigured defaultModel is null, and new session skips gpt-image-2.
    const cat0Res = await fetch(`${srv.baseUrl}/models`, { headers: { authorization: "Bearer secret-token" } });
    assert.equal(cat0Res.status, 200);
    const cat0 = (await cat0Res.json()) as any;
    assert.equal(cat0.defaultModel, null);

    const s0Res = await fetch(`${srv.baseUrl}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ config: {} }),
    });
    assert.equal(s0Res.status, 201);
    const s0Id = ((await s0Res.json()) as any).sessionId as string;
    assert.equal(host.sessions.get(s0Id)?.projection.config?.model?.id, "deepseek-v4");

    // Configure claude-sonnet-4 as default model.
    const setRes = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: { provider: "anthropic", id: "claude-sonnet-4" } }),
    });
    assert.equal(setRes.status, 200);
    const setBody = (await setRes.json()) as any;
    assert.equal(setBody.defaultModel.provider, "anthropic");
    assert.equal(setBody.defaultModel.id, "claude-sonnet-4");
    assert.equal(setBody.defaultModel.name, "Claude Sonnet 4");

    // GET /models reflects the configured default.
    const cat1 = (await (await fetch(`${srv.baseUrl}/models`, { headers: { authorization: "Bearer secret-token" } })).json()) as any;
    assert.equal(cat1.defaultModel.provider, "anthropic");
    assert.equal(cat1.defaultModel.id, "claude-sonnet-4");

    // Repeated identical write deduplicates Raft commits.
    const stagesBefore = await store.readStages(RUNTIME_SETTINGS_SESSION_ID, "main");
    const dupRes = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: { provider: "anthropic", id: "claude-sonnet-4" } }),
    });
    assert.equal(dupRes.status, 200);
    const stagesAfter = await store.readStages(RUNTIME_SETTINGS_SESSION_ID, "main");
    assert.equal(stagesAfter.length, stagesBefore.length);

    // New session without modelRef picks configured default; explicit modelRef still overrides.
    const s1Res = await fetch(`${srv.baseUrl}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ config: {} }),
    });
    assert.equal(s1Res.status, 201);
    const s1Id = ((await s1Res.json()) as any).sessionId as string;
    assert.equal(host.sessions.get(s1Id)?.projection.config?.model?.id, "claude-sonnet-4");

    const s2Res = await fetch(`${srv.baseUrl}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ config: { modelRef: { provider: "relay", id: "deepseek-v4" } } }),
    });
    assert.equal(s2Res.status, 201);
    const s2Id = ((await s2Res.json()) as any).sessionId as string;
    assert.equal(host.sessions.get(s2Id)?.projection.config?.model?.id, "deepseek-v4");

    // runtime:settings is hidden from GET /sessions, blocked on POST /sessions (409), and 404 on /sessions/:id.
    const listedRes = await fetch(`${srv.baseUrl}/sessions`, { headers: { authorization: "Bearer secret-token" } });
    const listed = (await listedRes.json()) as { sessions: Array<{ sessionId: string }> };
    assert.equal(listed.sessions.some((s) => s.sessionId === RUNTIME_SETTINGS_SESSION_ID), false);

    const createReservedRes = await fetch(`${srv.baseUrl}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: RUNTIME_SETTINGS_SESSION_ID, config: {} }),
    });
    assert.equal(createReservedRes.status, 409);

    const getReservedRes = await fetch(`${srv.baseUrl}/sessions/${encodeURIComponent(RUNTIME_SETTINGS_SESSION_ID)}`, {
      headers: { authorization: "Bearer secret-token" },
    });
    assert.equal(getReservedRes.status, 404);

    // Resetting to null succeeds even when provider listing fails.
    failProvider = true;
    const clearRes = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: null }),
    });
    assert.equal(clearRes.status, 200);
    assert.deepEqual(await clearRes.json(), { defaultModel: null });
    failProvider = false;

    const cat2 = (await (await fetch(`${srv.baseUrl}/models`, { headers: { authorization: "Bearer secret-token" } })).json()) as any;
    assert.equal(cat2.defaultModel, null);
  } finally {
    await srv.close();
    await host.stop();
  }
});

test("default model re-hydrates across failover/restart and ignores corrupt future stages", async () => {
  const imageModel = makeModel("relay", "gpt-image-2", "GPT Image 2");
  const deepseekModel = makeModel("relay", "deepseek-v4", "DeepSeek V4");
  const claudeModel = makeModel("anthropic", "claude-sonnet-4", "Claude Sonnet 4");

  const store = new MemoryBrainStageStore();
  const host1 = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([imageModel, deepseekModel, claudeModel]),
  });
  await host1.start();
  try {
    const saved = await host1.setDefaultModel({ provider: "anthropic", id: "claude-sonnet-4" });
    assert.equal(saved?.id, "claude-sonnet-4");

    // Append a corrupt/future set_default_model stage directly to runtime:settings.
    const ownerToken = host1.runtime.ownerToken!;
    const hist = await store.readHistory(RUNTIME_SETTINGS_SESSION_ID, "main");
    const unsigned: Omit<Stage, "contentHash"> = {
      schemaVersion: 1,
      stageId: "corrupt-future-stage",
      sessionId: RUNTIME_SETTINGS_SESSION_ID,
      branchId: "main",
      kind: "context_change",
      payload: { action: "set_default_model", modelRef: { provider: "bad\nprovider", id: "__proto__" } },
    };
    await store.commit({ ...unsigned, contentHash: stageHash(unsigned) }, hist.head, ownerToken);
  } finally {
    await host1.stop();
  }

  // New host taking over the same store re-hydrates last valid default and survives corrupt stage.
  const host2 = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([imageModel, deepseekModel, claudeModel]),
  });
  await host2.start();
  try {
    const cat = (await host2.catalog()) as any;
    assert.equal(cat.defaultModel?.provider, "anthropic");
    assert.equal(cat.defaultModel?.id, "claude-sonnet-4");

    const sid = await host2.createSession({});
    assert.equal(host2.sessions.get(sid)?.projection.config?.model?.id, "claude-sonnet-4");
  } finally {
    await host2.stop();
  }
});

test("concurrent hydration cannot overwrite a concurrent setDefaultModel write", async () => {
  const deepseekModel = makeModel("relay", "deepseek-v4", "DeepSeek V4");
  const claudeModel = makeModel("anthropic", "claude-sonnet-4", "Claude Sonnet 4");
  const store = new MemoryBrainStageStore();

  // Seed initial default = deepseek-v4 on host1.
  const host1 = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([deepseekModel, claudeModel]),
  });
  await host1.start();
  await host1.setDefaultModel({ provider: "relay", id: "deepseek-v4" });
  await host1.stop();

  // Intercept readStages on host2 so hydration pauses before returning stale deepseek-v4.
  let enteredReadStages!: () => void;
  const readStagesEntered = new Promise<void>((resolve) => {
    enteredReadStages = resolve;
  });
  let releaseReadStages!: () => void;
  const readStagesGate = new Promise<void>((resolve) => {
    releaseReadStages = resolve;
  });
  let intercepted = false;
  const origReadStages = store.readStages.bind(store);
  store.readStages = async (sessionId, branchId) => {
    const result = await origReadStages(sessionId, branchId);
    if (sessionId === RUNTIME_SETTINGS_SESSION_ID && !intercepted) {
      intercepted = true;
      enteredReadStages();
      await readStagesGate;
    }
    return result;
  };

  const host2 = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([deepseekModel, claudeModel]),
  });
  await host2.start();
  try {
    const hydratePromise = host2.getDefaultModelRef();
    await readStagesEntered;

    // Concurrent write commits claude-sonnet-4 while stale hydration is paused.
    const saved = await host2.setDefaultModel({ provider: "anthropic", id: "claude-sonnet-4" });
    assert.equal(saved?.id, "claude-sonnet-4");

    releaseReadStages();
    const hydrated = await hydratePromise;
    assert.deepEqual(hydrated, { provider: "anthropic", id: "claude-sonnet-4" });
    assert.deepEqual(await host2.getDefaultModelRef(), { provider: "anthropic", id: "claude-sonnet-4" });
  } finally {
    store.readStages = origReadStages;
    await host2.stop();
  }
});

test("confirmStage reconciles lost commit ACKs and store outages fail closed with 503 + cache invalidation", async () => {
  const deepseekModel = makeModel("relay", "deepseek-v4", "DeepSeek V4");
  const claudeModel = makeModel("anthropic", "claude-sonnet-4", "Claude Sonnet 4");
  const store = new MemoryBrainStageStore();
  const origCommit = store.commit.bind(store);
  const origGet = store.get.bind(store);

  let mode: "normal" | "lost_ack" | "unconfirmed_lost_ack" | "fail_hard" | "stale_owner" | "lease_expired" | "head_conflict" = "normal";
  store.commit = async (stage, expectedHead, ownerToken) => {
    if (stage.sessionId === RUNTIME_SETTINGS_SESSION_ID) {
      if (mode === "lost_ack") {
        mode = "normal";
        await origCommit(stage, expectedHead, ownerToken);
        throw new Error("simulated socket reset after Raft commit");
      }
      if (mode === "unconfirmed_lost_ack") {
        await origCommit(stage, expectedHead, ownerToken);
        throw new Error("simulated socket reset after Raft commit");
      }
      if (mode === "fail_hard") {
        throw new Error("stage service HTTP 503: quorum unavailable");
      }
      if (mode === "stale_owner") {
        throw new StageConflictError("stale owner token");
      }
      if (mode === "lease_expired") {
        throw new StageConflictError("host activation lease has expired");
      }
      if (mode === "head_conflict") {
        throw new StageConflictError("branch head 2 != expected 1");
      }
    }
    return origCommit(stage, expectedHead, ownerToken);
  };
  store.get = async (stageId, ownerToken) => {
    if (mode === "unconfirmed_lost_ack") {
      throw new Error("stage service HTTP 503: get unavailable during confirmStage");
    }
    return origGet(stageId, ownerToken);
  };

  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([deepseekModel, claudeModel]),
  });
  await host.start();
  const srv = await startServer(host, "tok");
  const headers = { authorization: "Bearer tok", "content-type": "application/json" };
  try {
    // 1. Lost commit ACK -> confirmStage finds committed stage by stageId and succeeds cleanly.
    mode = "lost_ack";
    const res1 = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: { provider: "anthropic", id: "claude-sonnet-4" } }),
    });
    assert.equal(res1.status, 200);
    assert.equal(((await res1.json()) as any).defaultModel.id, "claude-sonnet-4");

    // 2. Unconfirmed lost ACK (commit persists deepseek-v4 in Raft, then both commit & store.get fail 503):
    //    endpoint returns 503 AND invalidates host cache so subsequent GET /models re-hydrates deepseek-v4 from Raft!
    mode = "unconfirmed_lost_ack";
    const resUnconfirmed = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: { provider: "relay", id: "deepseek-v4" } }),
    });
    assert.equal(resUnconfirmed.status, 503);

    mode = "normal";
    const catAfterUnconfirmed = (await (await fetch(`${srv.baseUrl}/models`, { headers: { authorization: "Bearer tok" } })).json()) as any;
    assert.equal(catAfterUnconfirmed.defaultModel.id, "deepseek-v4");

    // 3. Hard store outage (no Raft commit) -> 503 (never 409).
    mode = "fail_hard";
    const res2 = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: { provider: "anthropic", id: "claude-sonnet-4" } }),
    });
    assert.equal(res2.status, 503);

    mode = "normal";
    const catAfterFail = (await (await fetch(`${srv.baseUrl}/models`, { headers: { authorization: "Bearer tok" } })).json()) as any;
    assert.equal(catAfterFail.defaultModel.id, "deepseek-v4");

    // 4. Stale owner token & expired lease StageConflictError -> mapped to 503 leader_not_ready (never 409).
    mode = "stale_owner";
    const res3 = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: { provider: "anthropic", id: "claude-sonnet-4" } }),
    });
    assert.equal(res3.status, 503);
    assert.equal(((await res3.json()) as any).error, "leader_not_ready");

    mode = "lease_expired";
    const resLease = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: { provider: "anthropic", id: "claude-sonnet-4" } }),
    });
    assert.equal(resLease.status, 503);
    assert.equal(((await resLease.json()) as any).error, "leader_not_ready");

    // 5. Genuine branch head conflict preserves 409.
    mode = "head_conflict";
    const resConflict = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: { provider: "anthropic", id: "claude-sonnet-4" } }),
    });
    assert.equal(resConflict.status, 409);

    // 6. Input validation & availability checks fail closed with 400 / 415.
    mode = "normal";
    const badModel = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelRef: { provider: "openai", id: "non-existent" } }),
    });
    assert.equal(badModel.status, 400);
    assert.equal(((await badModel.json()) as any).error, "model_not_available");

    const missingKey = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(missingKey.status, 400);
    assert.equal(((await missingKey.json()) as any).error, "invalid_default_model");

    const missingCt = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers: { authorization: "Bearer tok" },
      body: JSON.stringify({ modelRef: null }),
    });
    assert.equal(missingCt.status, 415);
  } finally {
    store.commit = origCommit;
    store.get = origGet;
    await srv.close();
    await host.stop();
  }
});

test("non-executable host returns 503 leader_not_ready and unsupported host returns 501", async () => {
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([TEST_MODEL]),
  });
  // Not started -> non-executable (verify both direct host methods AND HTTP route)
  await assert.rejects(() => host.setDefaultModel(null), LeaderActivationUnavailableError);
  await assert.rejects(() => host.catalog(), LeaderActivationUnavailableError);
  const srv = await startServer(host, "tok");
  try {
    const res = await fetch(`${srv.baseUrl}/models/default`, {
      method: "POST",
      headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ modelRef: null }),
    });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as any).error, "leader_not_ready");
  } finally {
    await srv.close();
  }

  // Host stub without setDefaultModel -> 501 default_model_unsupported
  const stubHost = {
    options: { store: { listSessions: async () => [] } },
    runtime: {
      executable: true,
      activationId: "c:r:1",
      ownerToken: "tok",
      leadership: { role: "leader" },
      assertExecution: () => {},
      assertBackendReady: async () => {},
    },
    sessions: new Map(),
    onEvent: () => () => {},
    acquireSessionSubscriber: () => () => {},
    captureState: () => ({ config: {}, viewStamp: { runtimeSeq: 0 }, runtime: {} }),
    hasConfirmedMedia: async () => false,
    hasKnownSession: () => false,
    ensureSessionLoaded: async () => ({}),
    deleteSession: async () => ({}),
    createSession: async () => "s1",
    admit: async () => {},
    resume: async () => {},
    readResult: async () => ({}),
    configure: async () => ({}),
    clearQueue: async () => ({}),
    catalog: async () => ({ models: {}, modelList: [], defaultModel: null }),
  } as any;
  const stubSrv = await startServer(stubHost, "tok");
  try {
    const res = await fetch(`${stubSrv.baseUrl}/models/default`, {
      method: "POST",
      headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ modelRef: null }),
    });
    assert.equal(res.status, 501);
    assert.equal(((await res.json()) as any).error, "default_model_unsupported");
  } finally {
    await stubSrv.close();
  }
});

test("follower forwards POST /models/default without Origin and preserves 415 semantics", async () => {
  const claudeModel = makeModel("anthropic", "claude-sonnet-4", "Claude Sonnet 4");
  const store = new MemoryBrainStageStore();
  const leaderHost = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([claudeModel]),
  });
  await leaderHost.start();
  // Leader only accepts loopback CORS origins; follower allows https://tailnet.example
  const leaderSrv = await startServer(leaderHost, "tok");

  const followerStub = {
    options: {
      store: { listSessions: async () => [] },
      peerHosts: { "http://leader-raft": leaderSrv.baseUrl },
    },
    runtime: {
      executable: false,
      leadership: {
        role: "follower",
        leaderUrl: "http://leader-raft",
        leaderHostUrl: leaderSrv.baseUrl,
      },
      assertExecution: () => {
        throw new Error("not leader");
      },
      assertBackendReady: async () => {},
    },
    sessions: new Map(),
    onEvent: () => () => {},
    acquireSessionSubscriber: () => () => {},
    captureState: () => ({ config: {}, viewStamp: { runtimeSeq: 0 }, runtime: {} }),
    hasConfirmedMedia: async () => false,
    hasKnownSession: () => false,
    ensureSessionLoaded: async () => ({}),
    deleteSession: async () => ({}),
    createSession: async () => "s1",
    admit: async () => {},
    resume: async () => {},
    readResult: async () => ({}),
    configure: async () => ({}),
    clearQueue: async () => ({}),
    catalog: async () => ({}),
  } as any;
  const followerSrv = await startServer(followerStub, "tok", {
    corsOrigin: "https://tailnet.example",
  });
  try {
    // 1. Valid request from allowed follower origin succeeds because follower omits Origin when forwarding.
    const okRes = await fetch(`${followerSrv.baseUrl}/models/default`, {
      method: "POST",
      headers: {
        authorization: "Bearer tok",
        origin: "https://tailnet.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ modelRef: { provider: "anthropic", id: "claude-sonnet-4" } }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(((await okRes.json()) as any).defaultModel.id, "claude-sonnet-4");

    // 2. Missing Content-Type returns 415 (follower does NOT synthesize application/json).
    const noCtRes = await fetch(`${followerSrv.baseUrl}/models/default`, {
      method: "POST",
      headers: {
        authorization: "Bearer tok",
        origin: "https://tailnet.example",
      },
      body: JSON.stringify({ modelRef: null }),
    });
    assert.equal(noCtRes.status, 415);
  } finally {
    await followerSrv.close();
    await leaderSrv.close();
    await leaderHost.stop();
  }
});

test("same-activation re-reconcile invalidates cached default model and re-hydrates from Raft", async () => {
  const deepseekModel = makeModel("relay", "deepseek-v4", "DeepSeek V4");
  const claudeModel = makeModel("anthropic", "claude-sonnet-4", "Claude Sonnet 4");
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([deepseekModel, claudeModel]),
  });
  await host.start();
  try {
    await host.setDefaultModel({ provider: "relay", id: "deepseek-v4" });
    assert.deepEqual(await host.getDefaultModelRef(), { provider: "relay", id: "deepseek-v4" });

    // Simulate an external Raft update committed under the same activationId before a re-reconcile.
    const ownerToken = host.runtime.ownerToken!;
    const hist = await store.readHistory(RUNTIME_SETTINGS_SESSION_ID, "main");
    const unsigned: Omit<Stage, "contentHash"> = {
      schemaVersion: 1,
      stageId: "same-activation-reconcile-update",
      sessionId: RUNTIME_SETTINGS_SESSION_ID,
      branchId: "main",
      kind: "context_change",
      payload: {
        action: "set_default_model",
        modelRef: { provider: "anthropic", id: "claude-sonnet-4" },
      },
    };
    await store.commit({ ...unsigned, contentHash: stageHash(unsigned) }, hist.head, ownerToken);

    // Trigger same-activation re-reconcile (incarnationEpoch bumps while activationId stays identical).
    (host as any).requestReconcile();
    await (host as any).reconciliation;

    assert.deepEqual(await host.getDefaultModelRef(), { provider: "anthropic", id: "claude-sonnet-4" });
  } finally {
    await host.stop();
  }
});

test("synchronous store.listSessions throw does not poison settingsHydrating", async () => {
  const claudeModel = makeModel("anthropic", "claude-sonnet-4", "Claude Sonnet 4");
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([claudeModel]),
  });
  await host.start();
  const origListSessions = store.listSessions.bind(store);
  let throwSyncOnce = true;
  store.listSessions = (() => {
    if (throwSyncOnce) {
      throwSyncOnce = false;
      throw new Error("synchronous transport guard failure");
    }
    return origListSessions();
  }) as typeof store.listSessions;
  try {
    await assert.rejects(
      () => host.getDefaultModelRef(),
      (err) =>
        err instanceof StageCommitUnavailableError &&
        err.cause instanceof Error &&
        /synchronous transport guard failure/i.test(err.cause.message),
    );
    // Subsequent hydration succeeds cleanly rather than hanging or replaying a poisoned Promise.
    assert.equal(await host.getDefaultModelRef(), null);
  } finally {
    store.listSessions = origListSessions;
    await host.stop();
  }
});

test("getDefaultModelRef returns verified snapshot across microtask reconcile and catalog re-fences incarnation", async () => {
  const deepseekModel = makeModel("relay", "deepseek-v4", "DeepSeek V4");
  const claudeModel = makeModel("anthropic", "claude-sonnet-4", "Claude Sonnet 4");
  const store = new MemoryBrainStageStore();
  let onListModelsHook: (() => void) | undefined;
  const baseProvider = makeMultiModelProvider([deepseekModel, claudeModel]);
  const provider: LlmProvider = {
    ...baseProvider,
    listAvailableModels: async () => {
      const models = await baseProvider.listAvailableModels();
      onListModelsHook?.();
      return models;
    },
  };
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: provider,
  });
  await host.start();
  try {
    await host.setDefaultModel({ provider: "anthropic", id: "claude-sonnet-4" });

    // Start getDefaultModelRef() on already-hydrated incarnation, then immediately fire requestReconcile()
    // before the caller's await continuation runs — snapshot must still be claude-sonnet-4, never reset null.
    const refPromise = host.getDefaultModelRef();
    (host as any).requestReconcile();
    assert.deepEqual(await refPromise, { provider: "anthropic", id: "claude-sonnet-4" });
    await (host as any).reconciliation;

    // If requestReconcile() fires mid-catalog(), catalog() must re-fence and fail closed with LeaderActivationUnavailableError.
    onListModelsHook = () => {
      onListModelsHook = undefined;
      (host as any).requestReconcile();
    };
    await assert.rejects(() => host.catalog(), LeaderActivationUnavailableError);
    await (host as any).reconciliation;
  } finally {
    onListModelsHook = undefined;
    await host.stop();
  }
});

test("createSession stale-owner conflict fails immediately with LeaderActivationUnavailableError without recheck listSessions", async () => {
  const claudeModel = makeModel("anthropic", "claude-sonnet-4", "Claude Sonnet 4");
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeMultiModelProvider([claudeModel]),
  });
  await host.start();
  const origListSessions = store.listSessions.bind(store);
  const origCreateSession = store.createSession.bind(store);
  let listCalls = 0;
  store.listSessions = async () => {
    listCalls += 1;
    return origListSessions();
  };
  store.createSession = async (sessionId, config, ownerToken) => {
    if (sessionId === RUNTIME_SETTINGS_SESSION_ID) {
      throw new StageConflictError("stale owner token");
    }
    return origCreateSession(sessionId, config, ownerToken);
  };
  try {
    await assert.rejects(
      () => host.setDefaultModel({ provider: "anthropic", id: "claude-sonnet-4" }),
      LeaderActivationUnavailableError,
    );
    assert.equal(listCalls, 1, "must not call listSessions a second time after stale-owner StageConflictError");
  } finally {
    store.listSessions = origListSessions;
    store.createSession = origCreateSession;
    await host.stop();
  }
});
