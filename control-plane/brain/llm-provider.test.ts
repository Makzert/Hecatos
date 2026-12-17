import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
  createPiAiLlmProvider,
  createStubLlmProvider,
  decryptCredentialRecord,
  encryptCredentialRecord,
  FileCredentialStore,
  loadCredentialsMasterKey,
  parseCredentialsMasterKey,
  RaftCredentialStore,
  ReadOnlyClusterFallbackCredentialStore,
} from "./llm-provider.ts";
import { ManagedBrainHost } from "./host.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { StageCommitUnavailableError, StageConflictError } from "./stage-store.ts";
import { acquireOsLock } from "../gateway/os-lock.ts";

test("FileCredentialStore reads, serializes concurrent OAuth/API-key updates, lists, and deletes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-cred-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authPath = join(dir, "auth.json");
  const store = new FileCredentialStore(authPath);

  assert.equal(await store.read("deepseek"), undefined);
  assert.deepEqual(await store.list(), []);

  await Promise.all([
    store.modify("deepseek", async () => ({ type: "api_key", key: "sk-deep-1" })),
    store.modify("openai-codex", async () => ({
      type: "oauth",
      access: "acc-1",
      refresh: "ref-1",
      expires: Date.now() + 60_000,
    })),
  ]);

  const list = await store.list();
  assert.equal(list.length, 2);
  assert.equal((await store.read("deepseek"))?.type, "api_key");
  assert.equal((await store.read("openai-codex"))?.type, "oauth");

  // Serialized modify sees latest credential on OAuth rotation.
  await store.modify("openai-codex", async (cur) => {
    assert.equal(cur?.type, "oauth");
    return { ...cur!, access: "acc-2" };
  });
  const rotated = await store.read("openai-codex");
  assert.equal(rotated?.type === "oauth" ? rotated.access : "", "acc-2");

  const raw = JSON.parse(await readFile(authPath, "utf8"));
  assert.equal(raw["openai-codex"].access, "acc-2");

  await store.delete("deepseek");
  assert.equal(await store.read("deepseek"), undefined);
});

test("createPiAiLlmProvider loads built-ins, models.json custom providers, modelOverrides, and auth.json", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-llm-provider-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const authPath = join(dir, "auth.json");
  const modelsPath = join(dir, "models.json");
  await writeFile(authPath, JSON.stringify({
    deepseek: { type: "api_key", key: "sk-test-deepseek" },
    "openai-codex": { type: "oauth", access: "tok", refresh: "ref", expires: Date.now() + 3_600_000 },
  }));
  await writeFile(modelsPath, JSON.stringify({
    providers: {
      "custom-gw": {
        api: "openai-completions",
        baseUrl: "https://gateway.example.test/v1",
        apiKey: "sk-custom-inline",
        models: [
          { id: "my-fast-model", reasoning: true, input: ["text", "image"], contextWindow: 64000, maxTokens: 8192 },
        ],
      },
      "openai-codex": {
        modelOverrides: {
          "gpt-5.4": { contextWindow: 256000 },
        },
      },
    },
  }));

  const provider = await createPiAiLlmProvider({ authPath, modelsPath });
  const custom = provider.getModel("custom-gw", "my-fast-model");
  assert.ok(custom);
  assert.equal(custom.api, "openai-completions");
  assert.equal(custom.baseUrl, "https://gateway.example.test/v1");
  assert.equal(custom.reasoning, true);
  assert.deepEqual(custom.input, ["text", "image"]);
  assert.equal(await provider.checkAuth("custom-gw"), true);
  assert.equal((await provider.getAuth(custom))?.auth.apiKey, "sk-custom-inline");

  assert.equal(await provider.checkAuth("deepseek"), true);
  assert.equal(await provider.checkAuth("openai-codex"), true);

  const codexModels = provider.listModels("openai-codex");
  assert.ok(codexModels.length > 0);
  const gpt54 = provider.getModel("openai-codex", "gpt-5.4");
  if (gpt54) {
    assert.equal(gpt54.contextWindow, 256000);
  }
});

test("createStubLlmProvider serves deterministic streams with zero external dependencies", async () => {
  const model: Model<any> = {
    id: "stub-1",
    name: "Stub",
    api: "openai-completions",
    provider: "stub",
    baseUrl: "https://invalid.local",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32000,
    maxTokens: 1000,
  };
  const provider = createStubLlmProvider([model], () => {
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const msg: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "stub-ok" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      s.push({ type: "done", reason: "stop", message: msg });
    });
    return s;
  });

  assert.equal(provider.getModel("stub", "stub-1")?.id, "stub-1");
  assert.equal(await provider.checkAuth("stub"), true);
  const res = await provider.stream(model, { messages: [] }).result();
  assert.equal(res.content[0]?.type === "text" ? res.content[0].text : "", "stub-ok");
});

test("os-lock AbortSignal cancels waiting lock acquisition cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-oslock-abort-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "auth.json");
  const held = await acquireOsLock({ scope: "test.abort.v1", canonicalTarget: target, lockBase: target, timeoutMs: 2000 });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("caller-aborted")), 40);
    await assert.rejects(
      () => acquireOsLock({ scope: "test.abort.v1", canonicalTarget: target, lockBase: target, timeoutMs: 5000, signal: ac.signal }),
      /caller-aborted/,
    );
  } finally {
    await held.release();
  }
});

test("createPiAiLlmProvider inherits built-in capabilities for custom providers while respecting explicit overrides and API boundaries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-custom-cap-inherit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FileCredentialStore(join(dir, "auth.json"));
  await store.modify("relay-openai", async () => ({ type: "api_key", key: "sk-test" }));
  await store.modify("relay-google", async () => ({ type: "api_key", key: "sk-test" }));

  // Discover a built-in google-generative-ai model with thinkingLevelMap that has no openai-completions entry
  const baseline = await createPiAiLlmProvider({ agentDir: dir, credentials: store });
  const allBuiltin = baseline.listModels();
  const googleWithMap = allBuiltin.find(
    (m) =>
      m.api === "google-generative-ai" &&
      Boolean((m as any).thinkingLevelMap) &&
      !allBuiltin.some(
        (other) =>
          other.api === "openai-completions" &&
          (other.id.toLowerCase() === m.id.toLowerCase() ||
            other.id.toLowerCase().endsWith(`/${m.id.toLowerCase()}`)),
      ),
  );
  assert.ok(googleWithMap, "expected at least one built-in google-generative-ai model with thinkingLevelMap");

  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        "relay-openai": {
          api: "openai-completions",
          baseUrl: "https://relay.example.com/v1",
          models: [
            { id: "deepseek-flash" },
            { id: "anthropic/claude-sonnet-4-6" },
            { id: "gpt-5.4", reasoning: false },
            { id: "my-custom-reasoner", reasoning: true, input: ["text", "image"] },
            { id: "trailing-slash/" },
            { id: null },
            { id: googleWithMap.id },
          ],
        },
        "relay-google": {
          api: "google-generative-ai",
          baseUrl: "https://google-relay.example.com/v1beta",
          models: [{ id: googleWithMap.id }],
        },
      },
    }),
    "utf8",
  );

  const provider = await createPiAiLlmProvider({ agentDir: dir, credentials: store });

  // Exact match inherits reasoning + contextWindow
  const dsFlash = provider.getModel("relay-openai", "deepseek-flash");
  assert.ok(dsFlash);
  assert.equal(dsFlash.reasoning, true);
  assert.ok(provider.getSupportedThinkingLevels(dsFlash).length > 1);

  // Vendor-prefixed suffix match inherits reasoning + vision
  const claude = provider.getModel("relay-openai", "anthropic/claude-sonnet-4-6");
  assert.ok(claude);
  assert.equal(claude.reasoning, true);
  assert.equal(claude.input.includes("image"), true);
  assert.ok(provider.getSupportedThinkingLevels(claude).length > 1);

  // Explicit reasoning: false overrides built-in inference and suppresses thinking levels
  const gptOff = provider.getModel("relay-openai", "gpt-5.4");
  assert.ok(gptOff);
  assert.equal(gptOff.reasoning, false);
  assert.equal((gptOff as any).thinkingLevelMap, undefined);
  assert.deepEqual(provider.getSupportedThinkingLevels(gptOff), ["off"]);

  // Explicit reasoning: true and input on unknown model
  const customReasoner = provider.getModel("relay-openai", "my-custom-reasoner");
  assert.ok(customReasoner);
  assert.equal(customReasoner.reasoning, true);
  assert.deepEqual(customReasoner.input, ["text", "image"]);
  assert.ok(provider.getSupportedThinkingLevels(customReasoner).length > 1);

  // Unknown and trailing-slash IDs fall back safely
  const trailing = provider.getModel("relay-openai", "trailing-slash/");
  assert.ok(trailing);
  assert.equal(trailing.reasoning, false);
  assert.deepEqual(trailing.input, ["text"]);
  assert.equal(trailing.contextWindow, 128_000);
  assert.equal(trailing.maxTokens, 16_384);

  // Cross-API thinkingLevelMap isolation: google-generative-ai map is NOT copied to openai-completions,
  // while same-API custom google-generative-ai provider DOES inherit it.
  const crossApi = provider.getModel("relay-openai", googleWithMap.id);
  assert.ok(crossApi);
  assert.equal((crossApi as any).thinkingLevelMap, undefined);

  const sameApi = provider.getModel("relay-google", googleWithMap.id);
  assert.ok(sameApi);
  assert.deepEqual((sameApi as any).thinkingLevelMap, (googleWithMap as any).thinkingLevelMap);
});


