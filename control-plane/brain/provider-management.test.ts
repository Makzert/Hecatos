import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isHostAllowedForRequest, isOriginAllowed } from "../gateway/http-routes.ts";
import { createBrainHostServer } from "./host-server.ts";
import { createPiAiLlmProvider } from "./llm-provider.ts";
import { LeaderActivationUnavailableError } from "./host-mcp-sync.ts";
import { StageCommitUnavailableError } from "./stage-store.ts";
import {
  dispatchProviderRoute,
  getBuiltinProviderManagementInfo,
  isProviderLeaderRoute,
  listBuiltinProviderManagementInfo,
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
    setProviderApiKey: async (_providerId: string, apiKey: string) => { savedKeys.push(apiKey); },
    deleteProviderCredential: async (providerId: string) => {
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
