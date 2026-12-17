import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isHostAllowedForRequest, isOriginAllowed } from "../gateway/http-routes.ts";
import { createBrainHostServer } from "./host-server.ts";
import { HostCredentialsController } from "./host-credentials.ts";
import { createPiAiLlmProvider } from "./llm-provider.ts";
import { LeaderActivationUnavailableError } from "./host-mcp-sync.ts";
import { StageCommitUnavailableError } from "./stage-store.ts";
import {
  buildDiscoveryModelsUrl,
  discoverProviderModels,
  dispatchProviderRoute,
  getBuiltinProviderManagementInfo,
  isProviderLeaderRoute,
  listBuiltinProviderManagementInfo,
  MAX_CUSTOM_MODELS,
  providerForwardOriginHeader,
} from "./provider-management.ts";

test("provider management exposes only built-in provider IDs", () => {
  const providers = listBuiltinProviderManagementInfo();
  assert.ok(providers.length > 0);
  assert.equal(providers.some(({ providerId }) => providerId === "custom-provider"), false);
  assert.equal(getBuiltinProviderManagementInfo("openai")?.providerId, "openai");
  assert.equal(getBuiltinProviderManagementInfo("openai")?.apiKeySupported, true);
  assert.equal(getBuiltinProviderManagementInfo("custom-provider"), undefined);
});

test("OAuth-only built-in providers cannot be configured through the API-key path", () => {
  const oauthOnly = listBuiltinProviderManagementInfo().find((provider) => provider.oauthSupported && !provider.apiKeySupported);
  assert.ok(oauthOnly);
  assert.equal(getBuiltinProviderManagementInfo(oauthOnly.providerId)?.apiKeySupported, false);
});

test("provider handlers validate inputs, redact errors, and return matching mutation acknowledgments", async () => {
  const savedKeys: string[] = [];
  const deletedIds: string[] = [];
  let deleteResult: "deleted" | "missing" | "wrong_type" = "deleted";
  const host = {
    providerStatus: async () => ({ providers: [{ providerId: "openai", credentialType: "api_key", configured: true, writable: true, modelCount: 3 }] }),
    setProviderApiKey: async (providerId: string, apiKey: string) => {
      if (providerId !== "openai") throw new Error("provider_not_supported");
      savedKeys.push(apiKey);
    },
    deleteProviderCredential: async (providerId: string) => {
      if (providerId !== "openai") throw new Error("provider_not_supported");
      if (deleteResult === "deleted") deletedIds.push(providerId);
      return deleteResult;
    },
  };
  const key = "test-only-provider-secret";
  const body = { providerId: "openai", apiKey: key };
  const result = await dispatchProviderRoute("POST", "/providers/set", host, body);
  assert.equal(result?.status, 200);
  assert.equal((result?.body as any).provider.providerId, "openai");
  assert.equal(JSON.stringify(result?.body).includes(key), false);
  assert.deepEqual(savedKeys, [key]);
  assert.equal(body.apiKey, "");

  const custom = await dispatchProviderRoute("POST", "/providers/set", host, { providerId: "custom-target", apiKey: key });
  assert.equal(custom?.status, 400);
  assert.deepEqual(savedKeys, [key]);

  const unconfirmed = await dispatchProviderRoute("POST", "/providers/delete", host, { providerId: "openai" });
  assert.equal(unconfirmed?.status, 400);
  assert.deepEqual(deletedIds, []);
  const deleted = await dispatchProviderRoute("POST", "/providers/delete", host, { providerId: "openai", confirmed: true });
  assert.equal(deleted?.status, 200);
  assert.equal((deleted?.body as any).provider.providerId, "openai");
  assert.deepEqual(deletedIds, ["openai"]);

  deleteResult = "wrong_type";
  const oauthDelete = await dispatchProviderRoute("POST", "/providers/delete", host, { providerId: "openai", confirmed: true });
  assert.equal(oauthDelete?.status, 409);
  assert.deepEqual(oauthDelete?.body, { error: "provider_credentials_oauth_delete_unsupported" });
  assert.deepEqual(deletedIds, ["openai"]);

  deleteResult = "missing";
  const absentDelete = await dispatchProviderRoute("POST", "/providers/delete", host, { providerId: "openai", confirmed: true });
  assert.equal(absentDelete?.status, 404);
  assert.deepEqual(absentDelete?.body, { error: "provider_credential_not_found" });
  assert.deepEqual(deletedIds, ["openai"]);
});

test("provider delete reports an atomic credential type race instead of success", async () => {
  const result = await dispatchProviderRoute("POST", "/providers/delete", {
    deleteProviderCredential: async () => "wrong_type",
  }, { providerId: "openai", confirmed: true });
  assert.equal(result?.status, 409);
  assert.deepEqual(result?.body, { error: "provider_credentials_oauth_delete_unsupported" });
});

test("provider delete rejects built-ins without API-key authentication support", async () => {
  const oauthOnly = listBuiltinProviderManagementInfo().find((provider) => provider.oauthSupported && !provider.apiKeySupported);
  assert.ok(oauthOnly);
  let deleteCalled = false;
  const result = await dispatchProviderRoute("POST", "/providers/delete", {
    deleteProviderCredential: async () => { deleteCalled = true; return "deleted"; },
  }, { providerId: oauthOnly.providerId, confirmed: true });
  assert.equal(result?.status, 400);
  assert.deepEqual(result?.body, { error: "provider_not_supported" });
  assert.equal(deleteCalled, false);
});

test("provider handlers hide credential store errors and report stale status safely", async () => {
  const key = "test-only-error-secret";
  const failedWrite = await dispatchProviderRoute("POST", "/providers/set", {
    providerStatus: async () => { throw new Error(key); },
    setProviderApiKey: async () => { throw new Error(`store rejected ${key}`); },
  }, { providerId: "openai", apiKey: key });
  assert.equal(failedWrite?.status, 500);
  assert.equal(JSON.stringify(failedWrite?.body).includes(key), false);
  assert.deepEqual(failedWrite?.body, { error: "provider_operation_failed" });

  const failedStatus = await dispatchProviderRoute("GET", "/providers", {
    providerStatus: async () => { throw new Error(key); },
  });
  assert.equal(failedStatus?.status, 503);
  assert.deepEqual(failedStatus?.body, { error: "providers_unavailable" });
});

test("provider leader proxy forwards only the exact supported route methods", () => {
  assert.equal(isProviderLeaderRoute("GET", "/providers"), true);
  assert.equal(isProviderLeaderRoute("POST", "/providers/set"), true);
  assert.equal(isProviderLeaderRoute("POST", "/providers/delete"), true);
  assert.equal(isProviderLeaderRoute("GET", "/providers/set"), false);
  assert.equal(isProviderLeaderRoute("POST", "/providers/test"), false);
  assert.equal(isProviderLeaderRoute("POST", "/providers/set/extra"), false);
  assert.deepEqual(providerForwardOriginHeader("https://console.example"), { origin: "https://console.example" });
  assert.deepEqual(providerForwardOriginHeader(undefined), {});
  assert.deepEqual(providerForwardOriginHeader(["https://console.example", "https://other.example"]), {});
});

test("Brain Host origin and host checks reject hostile request metadata", () => {
  const request = {
    headers: { origin: "https://attacker.example", host: "attacker.example" },
    socket: { localAddress: "127.0.0.1" },
  } as any;
  assert.equal(isOriginAllowed(request, "https://console.example", { hasBearerToken: true }), false);
  assert.equal(isHostAllowedForRequest(request, { hasBearerToken: false }), false);
  assert.equal(isHostAllowedForRequest(request, { hasBearerToken: true }), true);
});

test("provider set trims surrounding whitespace/newlines and rejects embedded control characters", async () => {
  const savedKeys: string[] = [];
  const host = {
    providerStatus: async () => ({ providers: [{ providerId: "openai", credentialType: "api_key", configured: true, writable: true, modelCount: 1 }] }),
    setProviderApiKey: async (_providerId: string, apiKey: string) => { savedKeys.push(apiKey); },
  };
  const paddedBody = { providerId: "openai", apiKey: "  sk-test-trimmed\n" };
  const ok = await dispatchProviderRoute("POST", "/providers/set", host, paddedBody);
  assert.equal(ok?.status, 200);
  assert.deepEqual(savedKeys, ["sk-test-trimmed"]);
  assert.equal(paddedBody.apiKey, "");

  for (const badKey of ["sk-bad\nline2", "sk-bad\rline2", "sk-bad\0null"]) {
    const body = { providerId: "openai", apiKey: badKey };
    const rejected = await dispatchProviderRoute("POST", "/providers/set", host, body);
    assert.equal(rejected?.status, 400);
    assert.deepEqual(rejected?.body, { error: "invalid_api_key" });
    assert.equal(body.apiKey, "");
  }
  assert.deepEqual(savedKeys, ["sk-test-trimmed"]);
});

test("provider write routes return 503 when leader activation or Raft commit is unavailable", async () => {
  const leaderDown = await dispatchProviderRoute("POST", "/providers/set", {
    setProviderApiKey: async () => { throw new LeaderActivationUnavailableError(); },
  }, { providerId: "openai", apiKey: "sk-valid" });
  assert.equal(leaderDown?.status, 503);
  assert.deepEqual(leaderDown?.body, { error: "leader_not_ready" });

  const leadershipGate = await dispatchProviderRoute("POST", "/providers/delete", {
    deleteProviderCredential: async () => { throw new StageCommitUnavailableError("leadership", new Error("gate closed")); },
  }, { providerId: "openai", confirmed: true });
  assert.equal(leadershipGate?.status, 503);
  assert.deepEqual(leadershipGate?.body, { error: "leader_not_ready" });

  const commitUnavailable = await dispatchProviderRoute("POST", "/providers/set", {
    setProviderApiKey: async () => { throw new StageCommitUnavailableError("credentials-modify", new Error("quorum lost")); },
  }, { providerId: "openai", apiKey: "sk-valid" });
  assert.equal(commitUnavailable?.status, 503);
  assert.deepEqual(commitUnavailable?.body, { error: "providers_unavailable" });

  const statusLeaderDown = await dispatchProviderRoute("GET", "/providers", {
    providerStatus: async () => { throw new StageCommitUnavailableError("leadership", new Error("gate closed")); },
  });
  assert.equal(statusLeaderDown?.status, 503);
  assert.deepEqual(statusLeaderDown?.body, { error: "leader_not_ready" });

  const capabilityBlocked = await dispatchProviderRoute("POST", "/providers/set", {
    setProviderApiKey: async () => { throw new Error("provider_credentials_cluster_capability_required"); },
  }, { providerId: "openai", apiKey: "sk-valid" });
  assert.equal(capabilityBlocked?.status, 409);
  assert.equal((capabilityBlocked?.body as any).error, "provider_credentials_cluster_capability_required");
  assert.match((capabilityBlocked?.body as any).message, /credentials-registry-v1/);
});

test("createBrainHostServer enforces auth, Content-Type, and secret-free JSON errors on /providers routes", async (t) => {
  const stored = new Map<string, string>();
  const fakeHost = {
    options: { store: { listSessions: async () => [] } },
    runtime: { executable: true, activationId: "c1:1:1", leadership: { role: "leader", clusterId: "c1" } },
    onEvent: () => () => {},
    ensureSessionLoaded: async () => { throw new Error("unused"); },
    captureState: () => ({}),
    createSession: async () => "s1",
    deleteSession: async () => ({ deleted: false, reason: "not_found" }),
    hasConfirmedMedia: async () => false,
    admit: async () => {},
    configure: async () => ({}),
    clearQueue: async () => ({}),
    catalog: async () => ({ models: {}, modelList: [], defaultModel: null, thinkingLevels: {} }),
    providerStatus: async () => ({
      credentialMode: "local-file",
      writable: true,
      providers: [{
        providerId: "openai",
        credentialType: stored.has("openai") ? "api_key" : null,
        configured: stored.has("openai"),
        writable: true,
        modelCount: stored.has("openai") ? 2 : 0,
      }],
    }),
    setProviderApiKey: async (providerId: string, apiKey: string) => { stored.set(providerId, apiKey); },
    deleteProviderCredential: async (providerId: string) => (stored.delete(providerId) ? "deleted" : "missing"),
  } as any;

  const server = createBrainHostServer(fakeHost, "secret-bearer-token");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const authHeaders = { authorization: "Bearer secret-bearer-token" };

  // 401 without Bearer token
  const unauth = await fetch(`${base}/providers`);
  assert.equal(unauth.status, 401);

  // 415 without application/json Content-Type
  const badContentType = await fetch(`${base}/providers/set`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "text/plain" },
    body: JSON.stringify({ providerId: "openai", apiKey: "sk-plain" }),
  });
  assert.equal(badContentType.status, 415);

  // Malformed JSON must not echo the API key
  const leakSecret = "sk-must-not-appear-in-error-body";
  const badJson = await fetch(`${base}/providers/set`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: `{"providerId":"openai","apiKey":"${leakSecret}`,
  });
  assert.equal(badJson.status, 400);
  const badJsonText = await badJson.text();
  assert.equal(badJsonText.includes(leakSecret), false);

  // Valid set -> GET /providers -> delete
  const setRes = await fetch(`${base}/providers/set`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ providerId: "openai", apiKey: "  sk-e2e-ok\n" }),
  });
  assert.equal(setRes.status, 200);
  assert.equal(stored.get("openai"), "sk-e2e-ok");

  const getRes = await fetch(`${base}/providers`, { headers: authHeaders });
  assert.equal(getRes.status, 200);
  const statusBody = await getRes.json() as any;
  assert.equal(statusBody.providers[0].configured, true);

  const delRes = await fetch(`${base}/providers/delete`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ providerId: "openai", confirmed: true }),
  });
  assert.equal(delRes.status, 200);
  assert.equal(stored.has("openai"), false);
});

test("createPiAiLlmProvider registers google-interactions custom provider from models.json under pi-ai 1.10.0", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-pi-ai-interactions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "models.json"), JSON.stringify({
    providers: {
      "custom-interactions": {
        api: "google-interactions",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "test-interactions-key",
        models: [{ id: "gemini-interactions-test", name: "Gemini Interactions Test" }],
      },
    },
  }));
  const provider = await createPiAiLlmProvider({ agentDir: dir });
  const model = provider.getModel("custom-interactions", "gemini-interactions-test");
  assert.equal(model?.api, "google-interactions");
});

test("custom provider routes validate inputs, reject reserved/prototype IDs, and redact secrets", async () => {
  const saved: any[] = [];
  const deleted: string[] = [];
  const host = {
    providerStatus: async () => ({
      providers: saved.map((item) => ({
        providerId: item.providerId,
        kind: "custom",
        api: item.api,
        baseUrl: item.baseUrl,
        models: item.models,
        credentialType: item.apiKey ? "api_key" : null,
        configured: Boolean(item.apiKey),
        writable: true,
        modelCount: item.models.length,
      })),
    }),
    saveCustomProvider: async (input: any) => { saved.push(input); },
    deleteCustomProvider: async (providerId: string) => {
      const idx = saved.findIndex((s) => s.providerId === providerId);
      if (idx < 0) return "missing" as const;
      saved.splice(idx, 1);
      deleted.push(providerId);
      return "deleted" as const;
    },
  };

  // Reserved built-in ID -> 409
  const reserved = await dispatchProviderRoute("POST", "/providers/custom", host, {
    providerId: "openai",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    models: [{ id: "m1" }],
  });
  assert.equal(reserved?.status, 409);
  assert.deepEqual(reserved?.body, { error: "provider_id_reserved" });

  // Prototype key -> 400
  const proto = await dispatchProviderRoute("POST", "/providers/custom", host, {
    providerId: "__proto__",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    models: [{ id: "m1" }],
  });
  assert.equal(proto?.status, 400);
  assert.deepEqual(proto?.body, { error: "invalid_provider_id" });

  // Invalid baseUrl (control char / credentials / non-http)
  for (const badUrl of ["https://api.example.com/\nv1", "https://user:pass@api.example.com/v1", "file:///etc/passwd"]) {
    const res = await dispatchProviderRoute("POST", "/providers/custom", host, {
      providerId: "my-custom",
      api: "openai-completions",
      baseUrl: badUrl,
      models: [{ id: "m1" }],
    });
    assert.equal(res?.status, 400);
    assert.deepEqual(res?.body, { error: "invalid_base_url" });
  }

  // Duplicate model IDs -> 400
  const dupModels = await dispatchProviderRoute("POST", "/providers/custom", host, {
    providerId: "my-custom",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    models: [{ id: "m1" }, { id: "m1" }],
  });
  assert.equal(dupModels?.status, 400);
  assert.deepEqual(dupModels?.body, { error: "invalid_models" });

  // Valid custom provider with apiKey (cleared from body and omitted from response)
  const secret = "sk-custom-secret-123";
  const createBody = {
    providerId: "my-custom",
    name: "My Custom",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    models: [{ id: "m1", name: "Model 1" }],
    apiKey: `  ${secret}\n`,
  };
  const created = await dispatchProviderRoute("POST", "/providers/custom", host, createBody);
  assert.equal(created?.status, 200);
  assert.equal(createBody.apiKey, "");
  assert.equal(JSON.stringify(created?.body).includes(secret), false);
  assert.equal(saved[0].apiKey, secret);

  // Leader proxy routes custom endpoints
  assert.equal(isProviderLeaderRoute("POST", "/providers/custom"), true);
  assert.equal(isProviderLeaderRoute("POST", "/providers/custom/delete"), true);

  // Delete requires confirmation and returns { deleted: true, providerId }
  const unconfirmed = await dispatchProviderRoute("POST", "/providers/custom/delete", host, { providerId: "my-custom" });
  assert.equal(unconfirmed?.status, 400);
  const removed = await dispatchProviderRoute("POST", "/providers/custom/delete", host, { providerId: "my-custom", confirmed: true });
  assert.equal(removed?.status, 200);
  assert.deepEqual(removed?.body, { deleted: true, providerId: "my-custom" });
  assert.deepEqual(deleted, ["my-custom"]);
  const missing = await dispatchProviderRoute("POST", "/providers/custom/delete", host, { providerId: "my-custom", confirmed: true });
  assert.equal(missing?.status, 404);

  // 501 early return still clears body.apiKey
  const unsupportedBody = {
    providerId: "my-custom",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    models: [{ id: "m1" }],
    apiKey: "sk-must-be-cleared-on-501",
  };
  const unsupported = await dispatchProviderRoute("POST", "/providers/custom", {}, unsupportedBody);
  assert.equal(unsupported?.status, 501);
  assert.equal(unsupportedBody.apiKey, "");
});

test("HostCredentialsController persists custom providers safely, rolls back on key failure, and rejects corrupt models.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-custom-providers-"));
  const makeController = () => new HostCredentialsController({
    options: { agentDir: dir, store: {} } as any,
    runtime: { observedRemoteLeader: false } as any,
    agentDir: dir,
    sessions: new Map(),
    isStopped: () => false,
    getIncarnationEpoch: () => 0,
    report: () => {},
  });

  try {
    // 1. Cold-start saveCustomProvider writes models.json without plaintext apiKey and stores apiKey in auth.json
    const ctrl = makeController();
    const secret = "sk-local-custom-secret";
    await ctrl.saveCustomProvider({
      providerId: "local-vllm",
      name: "Local vLLM",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8000/v1",
      models: [{ id: "qwen-2.5", name: "Qwen 2.5" }],
      apiKey: secret,
    });
    const rawModels = await readFile(join(dir, "models.json"), "utf8");
    assert.equal(rawModels.includes(secret), false);
    const parsedModels = JSON.parse(rawModels);
    assert.equal(parsedModels.providers["local-vllm"].baseUrl, "http://127.0.0.1:8000/v1");
    assert.equal(parsedModels.providers["local-vllm"].apiKey, undefined);

    const listed = await ctrl.listCustomProviders();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].providerId, "local-vllm");
    assert.equal(listed[0].name, "Local vLLM");
    assert.deepEqual(listed[0].models, [{ id: "qwen-2.5", name: "Qwen 2.5" }]);

    const creds = await ctrl.listCredentialInfo();
    assert.equal(creds.some((c) => c.providerId === "local-vllm" && c.type === "api_key"), true);

    // Prototype key rejected by setApiKey / deleteCredential
    await assert.rejects(() => ctrl.setApiKey("toString", "sk-proto"), /provider_not_supported/);
    await assert.rejects(() => ctrl.deleteCredential("toString"), /provider_not_supported/);

    // 2. Rollback models.json if auth.json has an OAuth credential for the target custom provider
    await writeFile(join(dir, "auth.json"), JSON.stringify({
      "oauth-custom": { type: "oauth", access: "tok", refresh: "ref", expires: Date.now() + 60_000 },
    }), "utf8");
    const ctrlRollback = makeController();
    await assert.rejects(
      () => ctrlRollback.saveCustomProvider({
        providerId: "oauth-custom",
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        models: [{ id: "m1" }],
        apiKey: "sk-should-rollback",
      }),
      /provider_credentials_oauth_present/,
    );
    const afterRollback = JSON.parse(await readFile(join(dir, "models.json"), "utf8"));
    assert.equal(afterRollback.providers["oauth-custom"], undefined);
    assert.ok(afterRollback.providers["local-vllm"]);

    // 3. listCustomProviders excludes built-in overlay and omits apiKey/headers
    afterRollback.providers["openai-codex"] = { baseUrl: "https://overlay.example.com", apiKey: "leaked", headers: { Authorization: "Bearer x" } };
    await writeFile(join(dir, "models.json"), JSON.stringify(afterRollback), "utf8");
    const filteredList = await ctrl.listCustomProviders();
    assert.deepEqual(filteredList.map((p) => p.providerId), ["local-vllm"]);

    // 4. deleteCustomProvider removes entry from models.json and stored api_key
    assert.equal(await ctrl.deleteCustomProvider("local-vllm"), "deleted");
    assert.equal(await ctrl.deleteCustomProvider("local-vllm"), "missing");
    const afterDeleteModels = JSON.parse(await readFile(join(dir, "models.json"), "utf8"));
    assert.equal(afterDeleteModels.providers["local-vllm"], undefined);

    // 5. Corrupt models.json (invalid JSON) fails closed with models_config_corrupt on cold start
    await writeFile(join(dir, "models.json"), "{corrupt-json", "utf8");
    const ctrlCorruptJson = makeController();
    await assert.rejects(
      () => ctrlCorruptJson.saveCustomProvider({
        providerId: "new-one",
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        models: [{ id: "m1" }],
      }),
      /models_config_corrupt/,
    );
    await assert.rejects(() => ctrlCorruptJson.deleteCustomProvider("new-one"), /models_config_corrupt/);

    // 6. Non-object provider entry in models.json fails closed with models_config_corrupt
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { bad: ["not-an-object"] } }), "utf8");
    const ctrlCorruptEntry = makeController();
    await assert.rejects(
      () => ctrlCorruptEntry.saveCustomProvider({
        providerId: "new-one",
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        models: [{ id: "m1" }],
      }),
      /models_config_corrupt/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildDiscoveryModelsUrl and discoverProviderModels normalize endpoints, sanitize models, and enforce bounds", async () => {
  assert.equal(
    buildDiscoveryModelsUrl("openai-completions", "https://api.example.com/v1///?api-version=2024#frag"),
    "https://api.example.com/v1/models?api-version=2024",
  );
  assert.equal(
    buildDiscoveryModelsUrl("openai-completions", "https://api.example.com/v1/models"),
    "https://api.example.com/v1/models",
  );
  assert.equal(
    buildDiscoveryModelsUrl("anthropic-messages", "https://api.anthropic.com"),
    "https://api.anthropic.com/v1/models",
  );
  assert.equal(
    buildDiscoveryModelsUrl("anthropic-messages", "https://proxy.example.com/v1"),
    "https://proxy.example.com/v1/models",
  );
  assert.equal(
    buildDiscoveryModelsUrl("google-generative-ai", "https://generativelanguage.googleapis.com/v1beta"),
    "https://generativelanguage.googleapis.com/v1beta/models",
  );

  // OpenAI-compatible discovery with Bearer auth + prototype filtering + truncation at MAX_CUSTOM_MODELS
  let seenAuth = "";
  const openaiRes = await discoverProviderModels({
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-discover-test",
    fetchFn: async (_url, init) => {
      seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? "");
      const data = [
        { id: "__proto__" },
        { id: "constructor" },
        ...Array.from({ length: MAX_CUSTOM_MODELS + 5 }, (_, i) => ({ id: `model-${i}`, name: `Model ${i}` })),
      ];
      return new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(seenAuth, "Bearer sk-discover-test");
  assert.equal(openaiRes.models.length, MAX_CUSTOM_MODELS);
  assert.equal(openaiRes.truncated, true);
  assert.equal(openaiRes.models.some((m) => m.id === "__proto__" || m.id === "constructor"), false);

  // Anthropic headers & display_name
  let seenAnthropicKey = "";
  let seenAnthropicVersion = "";
  const anthropicRes = await discoverProviderModels({
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    apiKey: "sk-ant-key",
    fetchFn: async (_url, init) => {
      const hdrs = init?.headers as Record<string, string>;
      seenAnthropicKey = hdrs["x-api-key"] ?? "";
      seenAnthropicVersion = hdrs["anthropic-version"] ?? "";
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4", display_name: "Claude Sonnet 4" }] }), { status: 200 });
    },
  });
  assert.equal(seenAnthropicKey, "sk-ant-key");
  assert.equal(seenAnthropicVersion, "2023-06-01");
  assert.deepEqual(anthropicRes.models, [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }]);

  // Google strips models/ prefix and sends key in x-goog-api-key header (never query param)
  let seenGoogleUrl = "";
  let seenGoogleKey = "";
  const googleRes = await discoverProviderModels({
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    apiKey: "goog-secret",
    fetchFn: async (url, init) => {
      seenGoogleUrl = String(url);
      seenGoogleKey = String((init?.headers as Record<string, string>)["x-goog-api-key"] ?? "");
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro" }] }), { status: 200 });
    },
  });
  assert.equal(seenGoogleUrl.includes("goog-secret"), false);
  assert.equal(seenGoogleKey, "goog-secret");
  assert.deepEqual(googleRes.models, [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }]);

  // Unsupported API, 401 -> unauthorized, empty, oversized Content-Length
  await assert.rejects(
    () => discoverProviderModels({ api: "bedrock-converse-stream", baseUrl: "https://bedrock.example.com" }),
    /provider_models_not_supported/,
  );
  await assert.rejects(
    () => discoverProviderModels({
      api: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      fetchFn: async () => new Response("nope", { status: 401 }),
    }),
    /provider_models_unauthorized/,
  );
  await assert.rejects(
    () => discoverProviderModels({
      api: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      fetchFn: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    }),
    /provider_models_empty/,
  );
  await assert.rejects(
    () => discoverProviderModels({
      api: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      fetchFn: async () => new Response("{}", { status: 200, headers: { "content-length": String(3 * 1024 * 1024) } }),
    }),
    /provider_models_response_too_large/,
  );
});

test("dispatchProviderRoute and HostCredentialsController handle auto-discovery on create, /models validation, and 3-phase /refresh", async () => {
  assert.equal(isProviderLeaderRoute("POST", "/providers/custom/models"), true);
  assert.equal(isProviderLeaderRoute("POST", "/providers/custom/refresh"), true);

  // Mixed providerId + baseUrl rejected and apiKey cleared
  const mixedBody = { providerId: "my-custom", baseUrl: "https://evil.example.com/v1", apiKey: "sk-leak" };
  const mixed = await dispatchProviderRoute("POST", "/providers/custom/models", {
    discoverCustomProviderModels: async () => ({ models: [{ id: "m1" }] }),
  }, mixedBody);
  assert.equal(mixed?.status, 400);
  assert.deepEqual(mixed?.body, { error: "invalid_discovery_request" });
  assert.equal(mixedBody.apiKey, "");

  // Upstream unauthorized maps to HTTP 502 (never 401) so Brain auth isn't tripped
  const unauth = await dispatchProviderRoute("POST", "/providers/custom/models", {
    discoverCustomProviderModels: async () => { throw new Error("provider_models_unauthorized"); },
  }, { api: "openai-completions", baseUrl: "https://api.example.com/v1" });
  assert.equal(unauth?.status, 502);
  assert.deepEqual(unauth?.body, { error: "provider_models_unauthorized" });

  // Auto-discovery on POST /providers/custom when models is omitted
  const autoCreate = await dispatchProviderRoute("POST", "/providers/custom", {
    saveCustomProvider: async (input) => {
      assert.deepEqual(input.models, []);
      return { models: [{ id: "auto-1" }, { id: "auto-2" }] };
    },
  }, { providerId: "auto-prov", api: "openai-completions", baseUrl: "https://api.example.com/v1" });
  assert.equal(autoCreate?.status, 200);
  assert.equal((autoCreate?.body as any).provider.modelCount, 2);

  // HostCredentialsController auto-discover on save + 3-phase refresh + TOCTOU protection
  const dir = await mkdtemp(join(tmpdir(), "hecatos-discover-refresh-"));
  const ctrl = new HostCredentialsController({
    options: { agentDir: dir, store: {} } as any,
    runtime: { observedRemoteLeader: false } as any,
    agentDir: dir,
    sessions: new Map(),
    isStopped: () => false,
    getIncarnationEpoch: () => 0,
    report: () => {},
  });
  try {
    const saved = await ctrl.saveCustomProvider(
      {
        providerId: "auto-local",
        name: "Auto Local",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8000/v1",
        models: [],
        apiKey: "sk-local-key",
      },
      undefined,
      async () => new Response(JSON.stringify({ data: [{ id: "m-initial" }] }), { status: 200 }),
    );
    assert.deepEqual(saved.models, [{ id: "m-initial" }]);

    // Refresh preserves name and updates models using stored key
    let refreshAuth = "";
    const refreshed = await ctrl.refreshCustomProviderModels(
      "auto-local",
      undefined,
      async (_url, init) => {
        refreshAuth = String((init?.headers as Record<string, string>)?.authorization ?? "");
        return new Response(JSON.stringify({ data: [{ id: "m-v2" }, { id: "m-v3" }] }), { status: 200 });
      },
    );
    assert.equal(refreshAuth, "Bearer sk-local-key");
    assert.deepEqual(refreshed.models, [{ id: "m-v2" }, { id: "m-v3" }]);
    const afterRefresh = await ctrl.listCustomProviders();
    assert.equal(afterRefresh[0].name, "Auto Local");
    assert.deepEqual(afterRefresh[0].models, [{ id: "m-v2" }, { id: "m-v3" }]);

    // Concurrent endpoint change during refresh fails closed with custom_provider_changed
    await assert.rejects(
      () => ctrl.refreshCustomProviderModels("auto-local", undefined, async () => {
        await ctrl.saveCustomProvider({
          providerId: "auto-local",
          name: "Auto Local",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9000/v1",
          models: [{ id: "m-new-endpoint" }],
        });
        return new Response(JSON.stringify({ data: [{ id: "m-stale" }] }), { status: 200 });
      }),
      /custom_provider_changed/,
    );

    // Concurrent delete during refresh fails closed with custom_provider_not_found (no resurrection)
    await assert.rejects(
      () => ctrl.refreshCustomProviderModels("auto-local", undefined, async () => {
        await ctrl.deleteCustomProvider("auto-local");
        return new Response(JSON.stringify({ data: [{ id: "m-zombie" }] }), { status: 200 });
      }),
      /custom_provider_not_found/,
    );
    assert.deepEqual(await ctrl.listCustomProviders(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("model discovery parses Layer-1 capabilities, validates reasoning/input, and refresh preserves explicit overrides", async () => {
  // Layer-1 capability extraction from OpenRouter/OpenAI-style metadata
  const discovered = await discoverProviderModels({
    api: "openai-completions",
    baseUrl: "https://openrouter.example.com/v1",
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "openrouter/r1",
              name: "R1",
              supported_parameters: ["temperature", "reasoning"],
              architecture: { input_modalities: ["text", "image"] },
            },
            {
              id: "openrouter/think-flag",
              reasoning: true,
              input: ["text", "image"],
            },
            {
              id: "openrouter/plain",
              reasoning: false,
              architecture: "not-an-object",
            },
          ],
        }),
        { status: 200 },
      ),
  });
  assert.deepEqual(discovered.models, [
    { id: "openrouter/r1", name: "R1", reasoning: true, input: ["text", "image"] },
    { id: "openrouter/think-flag", reasoning: true, input: ["text", "image"] },
    // reasoning: false from upstream is left undefined so Layer-2 builtin inference can still apply
    { id: "openrouter/plain" },
  ]);

  // Validation rejects invalid reasoning/input and deduplicates valid input
  const badReasoning = await dispatchProviderRoute("POST", "/providers/custom", {
    saveCustomProvider: async () => ({ models: [] }),
  }, {
    providerId: "cap-val",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    models: [{ id: "m1", reasoning: "yes" }],
  });
  assert.equal(badReasoning?.status, 400);
  assert.deepEqual(badReasoning?.body, { error: "invalid_models" });

  const badInputModality = await dispatchProviderRoute("POST", "/providers/custom", {
    saveCustomProvider: async () => ({ models: [] }),
  }, {
    providerId: "cap-val",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    models: [{ id: "m1", input: ["text", "audio"] }],
  });
  assert.equal(badInputModality?.status, 400);
  assert.deepEqual(badInputModality?.body, { error: "invalid_models" });

  const emptyInput = await dispatchProviderRoute("POST", "/providers/custom", {
    saveCustomProvider: async () => ({ models: [] }),
  }, {
    providerId: "cap-val",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    models: [{ id: "m1", input: [] }],
  });
  assert.equal(emptyInput?.status, 400);
  assert.deepEqual(emptyInput?.body, { error: "invalid_models" });

  let receivedModels: unknown;
  const goodCaps = await dispatchProviderRoute("POST", "/providers/custom", {
    saveCustomProvider: async (input) => {
      receivedModels = input.models;
      return { models: input.models };
    },
  }, {
    providerId: "cap-val",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    models: [{ id: "m1", reasoning: false, input: ["text", "image", "text"] }],
  });
  assert.equal(goodCaps?.status, 200);
  assert.deepEqual(receivedModels, [{ id: "m1", reasoning: false, input: ["text", "image"] }]);

  // Persistence + refresh merges and preserves explicit reasoning: false and input overrides
  const dir = await mkdtemp(join(tmpdir(), "hecatos-cap-persist-"));
  const ctrl = new HostCredentialsController({
    options: { agentDir: dir, store: {} } as any,
    runtime: { observedRemoteLeader: false } as any,
    agentDir: dir,
    sessions: new Map(),
    isStopped: () => false,
    getIncarnationEpoch: () => 0,
    report: () => {},
  });
  try {
    await ctrl.saveCustomProvider({
      providerId: "cap-local",
      name: "Cap Local",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8080/v1",
      models: [
        { id: "deepseek-reasoner", reasoning: false, input: ["text"] },
        { id: "custom-vision", reasoning: true, input: ["text", "image"] },
      ],
    });
    const listed = await ctrl.listCustomProviders();
    assert.deepEqual(listed[0].models, [
      { id: "deepseek-reasoner", reasoning: false, input: ["text"] },
      { id: "custom-vision", reasoning: true, input: ["text", "image"] },
    ]);

    const refreshed = await ctrl.refreshCustomProviderModels("cap-local", undefined, async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "deepseek-reasoner", supported_parameters: ["reasoning"], architecture: { input_modalities: ["text", "image"] } },
            { id: "custom-vision" },
            { id: "brand-new", reasoning: true },
          ],
        }),
        { status: 200 },
      ),
    );
    const expectedMerged = [
      { id: "deepseek-reasoner", reasoning: false, input: ["text"] },
      { id: "custom-vision", reasoning: true, input: ["text", "image"] },
      { id: "brand-new", reasoning: true },
    ];
    assert.deepEqual(refreshed.models, expectedMerged);
    const afterRefresh = await ctrl.listCustomProviders();
    assert.deepEqual(afterRefresh[0].models, expectedMerged);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("model contextWindow and maxTokens discovery, cross-field validation, persistence, and refresh conflict resolution", async () => {
  // Discovery iterates candidates (ignoring invalid 0/out-of-range) and drops maxTokens > contextWindow
  const discovered = await discoverProviderModels({
    api: "openai-completions",
    baseUrl: "https://openrouter.example.com/v1",
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "or/long-ctx",
              context_length: 0,
              top_provider: { context_length: 200_000, max_completion_tokens: 32_768 },
            },
            {
              id: "or/swapped",
              context_length: 8192,
              max_completion_tokens: 16_384,
            },
          ],
        }),
        { status: 200 },
      ),
  });
  assert.deepEqual(discovered.models, [
    { id: "or/long-ctx", contextWindow: 200_000, maxTokens: 32_768 },
    { id: "or/swapped", contextWindow: 8192 },
  ]);

  // Validation rejects out-of-range, non-integer, and maxTokens > contextWindow
  for (const badModel of [
    { id: "m1", contextWindow: 512 },
    { id: "m1", contextWindow: 128_000.5 },
    { id: "m1", maxTokens: 100 },
    { id: "m1", contextWindow: 8192, maxTokens: 16_384 },
  ]) {
    const res = await dispatchProviderRoute("POST", "/providers/custom", {
      saveCustomProvider: async () => ({ models: [] }),
    }, {
      providerId: "ctx-val",
      api: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      models: [badModel],
    });
    assert.equal(res?.status, 400);
    assert.deepEqual(res?.body, { error: "invalid_models" });
  }

  // Persistence + refresh preserves user overrides and resolves cross-field conflicts in favor of explicit override
  const dir = await mkdtemp(join(tmpdir(), "hecatos-ctx-persist-"));
  const ctrl = new HostCredentialsController({
    options: { agentDir: dir, store: {} } as any,
    runtime: { observedRemoteLeader: false } as any,
    agentDir: dir,
    sessions: new Map(),
    isStopped: () => false,
    getIncarnationEpoch: () => 0,
    report: () => {},
  });
  try {
    await ctrl.saveCustomProvider({
      providerId: "ctx-local",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8080/v1",
      models: [
        { id: "m-custom-ctx", contextWindow: 8192 },
        { id: "m-both", contextWindow: 256_000, maxTokens: 32_768 },
      ],
    });
    const listed = await ctrl.listCustomProviders();
    assert.deepEqual(listed[0].models, [
      { id: "m-custom-ctx", contextWindow: 8192 },
      { id: "m-both", contextWindow: 256_000, maxTokens: 32_768 },
    ]);

    const refreshed = await ctrl.refreshCustomProviderModels("ctx-local", undefined, async () =>
      new Response(
        JSON.stringify({
          data: [
            // Upstream max_completion_tokens (16384) > user's explicit contextWindow (8192) -> drop upstream maxTokens
            { id: "m-custom-ctx", context_length: 128_000, max_completion_tokens: 16_384 },
            { id: "m-both", context_length: 64_000, max_completion_tokens: 4096 },
            { id: "m-fresh", context_length: 1_000_000, max_completion_tokens: 65_536 },
          ],
        }),
        { status: 200 },
      ),
    );
    const expected = [
      { id: "m-custom-ctx", contextWindow: 8192 },
      { id: "m-both", contextWindow: 256_000, maxTokens: 32_768 },
      { id: "m-fresh", contextWindow: 1_000_000, maxTokens: 65_536 },
    ];
    assert.deepEqual(refreshed.models, expected);
    assert.deepEqual((await ctrl.listCustomProviders())[0].models, expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
