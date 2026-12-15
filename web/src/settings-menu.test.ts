import assert from "node:assert/strict";
import test from "node:test";
import { WebBrainAuthError, WebBrainConnectError } from "./brain-api.ts";
import {
  DISABLED_PROVIDERS_STORAGE_KEY,
  MAX_DISABLED_PROVIDERS,
  applyUpdatedProviderStatus,
  closeSettingsMenu,
  filterCatalogByProviders,
  formatProviderAuthError,
  formatProviderMutationError,
  getConnectionSummary,
  getModelSummary,
  filterProviderEntries,
  groupModelsByProvider,
  getSessionConfigLockReason,
  initialSettingsMenuState,
  isProviderConfigured,
  isProviderEnabled,
  isThinkingConfigurable,
  loadDisabledProviders,
  navigateSettingsMenu,
  normalizeConnectionDraft,
  openSettingsMenu,
  saveDisabledProviders,
  setProviderEnabled,
  shouldRestoreSettingsOpener,
  toggleSettingsMenu,
} from "./settings-menu.ts";

test("openSettingsMenu syncs connection draft only when entering connection from non-connection state", () => {
  const fromClosed = openSettingsMenu(initialSettingsMenuState, "connection");
  assert.deepEqual(fromClosed.next, { open: true, page: "connection" });
  assert.equal(fromClosed.shouldSyncConnectionDraft, true);

  // Clicking Open Settings while already editing connection must preserve in-progress draft
  const alreadyConnection = openSettingsMenu(fromClosed.next, "connection");
  assert.deepEqual(alreadyConnection.next, { open: true, page: "connection" });
  assert.equal(alreadyConnection.shouldSyncConnectionDraft, false);

  // Opening root does not sync connection draft
  const toRoot = openSettingsMenu(initialSettingsMenuState, "root");
  assert.deepEqual(toRoot.next, { open: true, page: "root" });
  assert.equal(toRoot.shouldSyncConnectionDraft, false);

  // Opening connection directly from an open non-connection page syncs draft
  const rootToConn = openSettingsMenu(toRoot.next, "connection");
  assert.deepEqual(rootToConn.next, { open: true, page: "connection" });
  assert.equal(rootToConn.shouldSyncConnectionDraft, true);
});

test("navigateSettingsMenu resets connection draft when backing out and re-entering connection", () => {
  const opened = openSettingsMenu(initialSettingsMenuState, "root").next;
  const enterConn = navigateSettingsMenu(opened, "connection");
  assert.deepEqual(enterConn.next, { open: true, page: "connection" });
  assert.equal(enterConn.shouldSyncConnectionDraft, true);

  // Re-navigating to connection while already on connection preserves draft
  const stayConn = navigateSettingsMenu(enterConn.next, "connection");
  assert.deepEqual(stayConn.next, { open: true, page: "connection" });
  assert.equal(stayConn.shouldSyncConnectionDraft, false);

  const backToRoot = navigateSettingsMenu(enterConn.next, "root");
  assert.deepEqual(backToRoot.next, { open: true, page: "root" });
  assert.equal(backToRoot.shouldSyncConnectionDraft, false);

  const reenterConn = navigateSettingsMenu(backToRoot.next, "connection");
  assert.deepEqual(reenterConn.next, { open: true, page: "connection" });
  assert.equal(reenterConn.shouldSyncConnectionDraft, true);

  // Navigating while closed is a no-op
  const whileClosed = navigateSettingsMenu(initialSettingsMenuState, "connection");
  assert.deepEqual(whileClosed.next, initialSettingsMenuState);
  assert.equal(whileClosed.shouldSyncConnectionDraft, false);
});

test("toggleSettingsMenu opens to root and closes back to initial state", () => {
  const opened = toggleSettingsMenu(initialSettingsMenuState);
  assert.deepEqual(opened.next, { open: true, page: "root" });
  assert.equal(opened.shouldSyncConnectionDraft, false);

  const onConnection = navigateSettingsMenu(opened.next, "connection").next;
  const closed = toggleSettingsMenu(onConnection);
  assert.deepEqual(closed.next, closeSettingsMenu());
  assert.equal(closed.shouldSyncConnectionDraft, false);
});

test("settings drawer keeps connection subpage and moves model/thinking out of drawer", () => {
  const opened = openSettingsMenu(initialSettingsMenuState, "root").next;
  assert.deepEqual(navigateSettingsMenu(opened, "connection").next, { open: true, page: "connection" });
  assert.equal("providers" in opened, false);
});

test("provider directory search filters names case-insensitively and preserves source order", () => {
  const providers = [{ providerId: "OpenAI" }, { providerId: "anthropic" }, { providerId: "OpenRouter" }];
  assert.deepEqual(filterProviderEntries(providers, "  OPEN "), [providers[0], providers[2]]);
  assert.deepEqual(filterProviderEntries(providers, "  "), providers);
  assert.deepEqual(filterProviderEntries(providers, "missing"), []);
});

test("groupModelsByProvider merges interleaved providers, preserves order, and filters case-insensitively", () => {
  const models = [
    { provider: "openai-codex", id: "gpt-6-astra", name: "Flagship Coding" },
    { provider: "anthropic", id: "claude-sonnet-4", name: undefined },
    { provider: "openai-codex", id: "gpt-6.3-astra", name: "GPT-6.3 [beta]" },
    { provider: "google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    { provider: "", id: "local-1", name: undefined },
    { provider: "   ", id: "local-2", name: "Local Custom" },
  ];
  assert.deepEqual(groupModelsByProvider(models), [
    { provider: "openai-codex", models: [models[0], models[2]] },
    { provider: "anthropic", models: [models[1]] },
    { provider: "google", models: [models[3]] },
    { provider: "", models: [models[4], models[5]] },
  ]);
  assert.deepEqual(groupModelsByProvider(models, "   "), groupModelsByProvider(models));
  assert.deepEqual(groupModelsByProvider(models, "  OPENAI  "), [
    { provider: "openai-codex", models: [models[0], models[2]] },
  ]);
  // Matches strictly via model.name (not present in provider or id)
  assert.deepEqual(groupModelsByProvider(models, "flagship"), [
    { provider: "openai-codex", models: [models[0]] },
  ]);
  // Regex metacharacters match literally
  assert.deepEqual(groupModelsByProvider(models, "[beta]"), [
    { provider: "openai-codex", models: [models[2]] },
  ]);
  assert.deepEqual(groupModelsByProvider(models, "nonexistent"), []);
  assert.deepEqual(groupModelsByProvider([], "openai"), []);
});

test("settings dialog restores focus only to a connected opener that remains visible", () => {
  assert.equal(shouldRestoreSettingsOpener({
    connected: true,
    insideMobileSidebar: false,
    mobileSidebarOpen: false,
    intersectsViewport: true,
  }), true);
  assert.equal(shouldRestoreSettingsOpener({
    connected: true,
    insideMobileSidebar: true,
    mobileSidebarOpen: false,
    intersectsViewport: true,
  }), false);
  assert.equal(shouldRestoreSettingsOpener({
    connected: true,
    insideMobileSidebar: true,
    mobileSidebarOpen: true,
    intersectsViewport: true,
  }), true);
  assert.equal(shouldRestoreSettingsOpener({
    connected: true,
    insideMobileSidebar: false,
    mobileSidebarOpen: false,
    intersectsViewport: false,
  }), false);
});

test("normalizeConnectionDraft trims fields and falls back to /api", () => {
  assert.deepEqual(
    normalizeConnectionDraft({ url: "  ", token: " tok ", allowedPeers: " https://a:9080 " }),
    { url: "/api", token: "tok", allowedPeers: "https://a:9080" },
  );
  assert.deepEqual(
    normalizeConnectionDraft({ url: " http://127.0.0.1:9080 ", token: "  ", allowedPeers: "" }),
    { url: "http://127.0.0.1:9080", token: "", allowedPeers: "" },
  );
});

test("getSessionConfigLockReason gates missing session, running, recovering, and in-flight updates", () => {
  assert.equal(
    getSessionConfigLockReason({
      activeSessionId: null,
      hasSessionState: false,
      isRunning: false,
      recovering: false,
      isUpdatingConfig: false,
    }),
    "No active session",
  );
  assert.equal(
    getSessionConfigLockReason({
      activeSessionId: "s1",
      hasSessionState: false,
      isRunning: false,
      recovering: false,
      isUpdatingConfig: false,
    }),
    "No active session",
  );
  assert.equal(
    getSessionConfigLockReason({
      activeSessionId: "s1",
      hasSessionState: true,
      isRunning: true,
      recovering: false,
      isUpdatingConfig: false,
    }),
    "Turn in progress",
  );
  assert.equal(
    getSessionConfigLockReason({
      activeSessionId: "s1",
      hasSessionState: true,
      isRunning: false,
      recovering: true,
      isUpdatingConfig: false,
    }),
    "Session recovering",
  );
  assert.equal(
    getSessionConfigLockReason({
      activeSessionId: "s1",
      hasSessionState: true,
      isRunning: false,
      recovering: false,
      isUpdatingConfig: true,
    }),
    "Updating…",
  );
  assert.equal(
    getSessionConfigLockReason({
      activeSessionId: "s1",
      hasSessionState: true,
      isRunning: false,
      recovering: false,
      isUpdatingConfig: false,
    }),
    null,
  );
});

test("summary helpers handle null catalog, thinking levels, and attention states", () => {
  assert.equal(getModelSummary({ provider: "openai", id: "gpt-5.4" }, 0), "gpt-5.4");
  assert.equal(getModelSummary(undefined, 3), "Select…");
  assert.equal(getModelSummary(undefined, 0), "Unavailable");

  assert.equal(isThinkingConfigurable([]), false);
  assert.equal(isThinkingConfigurable(["off"]), false);
  assert.equal(isThinkingConfigurable(["off", "low", "high"]), true);

  assert.equal(getConnectionSummary("unauthorized", "/api", true), "Auth required");
  assert.equal(getConnectionSummary("offline", "https://brain:9080", true), "Check settings");
  assert.equal(getConnectionSummary("connected", "/api", false), "/api");
});

test("applyUpdatedProviderStatus patches only the updated provider immutably", () => {
  const initial = {
    credentialMode: "local-file" as const,
    writable: true,
    providers: [
      { providerId: "openai", credentialType: null, configured: false, writable: true, modelCount: 0 },
      { providerId: "anthropic", credentialType: "api_key" as const, configured: true, writable: true, modelCount: 2 },
    ],
  };
  const updated = { providerId: "openai", credentialType: "api_key" as const, configured: true, writable: true, modelCount: 5 };
  const next = applyUpdatedProviderStatus(initial, updated);
  assert.notEqual(next, initial);
  assert.deepEqual(next?.providers[0], updated);
  assert.equal(next?.providers[1], initial.providers[1]);
  assert.equal(applyUpdatedProviderStatus(null, updated), null);
  assert.equal(
    applyUpdatedProviderStatus(initial, { ...updated, providerId: "unknown" }),
    initial,
  );
});

test("formatProviderMutationError maps auth and backend error codes to actionable messages", () => {
  assert.match(formatProviderMutationError(new WebBrainAuthError(401, "unauthorized"), "save"), /Bearer token/i);
  assert.match(formatProviderAuthError(new WebBrainAuthError(403, "Origin blocked", "forbidden_origin")), /CORS \/ Origin/i);
  assert.match(formatProviderMutationError(new WebBrainAuthError(403, "Host blocked", "forbidden_host"), "save"), /Host-header/i);
  assert.equal(
    formatProviderMutationError(new WebBrainConnectError("Brain leader is unavailable or recovering", false), "save"),
    "Brain leader is unavailable or recovering",
  );
  assert.match(formatProviderMutationError(new Error("provider_credentials_oauth_present"), "save"), /OAuth/i);
  assert.match(formatProviderMutationError(new Error("provider_credentials_oauth_delete_unsupported"), "delete"), /OAuth/i);
  assert.match(formatProviderMutationError(new Error("provider_credentials_cluster_key_required"), "save"), /HECATOS_CREDENTIALS_KEY/);
  assert.match(formatProviderMutationError(new Error("provider_credentials_cluster_capability_required"), "save"), /credentials-registry-v1/);
  assert.match(formatProviderMutationError(new Error("provider_credential_not_found"), "delete"), /No stored API key/i);
  assert.match(formatProviderMutationError(new Error("invalid_api_key"), "save"), /Invalid API key/i);
  assert.match(formatProviderMutationError(new Error("leader_not_ready"), "save"), /leader is temporarily unavailable/i);
  assert.match(formatProviderMutationError(new Error("unexpected"), "save"), /Could not save/i);
  assert.match(formatProviderMutationError(new Error("unexpected"), "delete"), /Could not delete/i);
});

test("provider enable/disable persistence sanitizes corrupt data, rejects forbidden keys, and enforces cap", () => {
  const backing = new Map<string, string>();
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value); },
  };

  assert.deepEqual(loadDisabledProviders(null), []);
  backing.set(DISABLED_PROVIDERS_STORAGE_KEY, "{not-json");
  assert.deepEqual(loadDisabledProviders(storage), []);

  backing.set(
    DISABLED_PROVIDERS_STORAGE_KEY,
    JSON.stringify([" openai ", "", "__proto__", "constructor", "prototype", "openai", "anthropic", 123]),
  );
  assert.deepEqual(loadDisabledProviders(storage), ["openai", "anthropic"]);

  let state = loadDisabledProviders(storage);
  assert.equal(setProviderEnabled(state, "__proto__", false), state);
  assert.equal(setProviderEnabled(state, "   ", false), state);
  assert.equal(setProviderEnabled(state, "openai", false), state);
  state = setProviderEnabled(state, "openai", true);
  assert.deepEqual(state, ["anthropic"]);
  assert.equal(setProviderEnabled(state, "openai", true), state);

  saveDisabledProviders(storage, state);
  assert.deepEqual(loadDisabledProviders(storage), ["anthropic"]);

  // Cap enforcement: disabling a new provider at MAX_DISABLED_PROVIDERS is a same-ref no-op
  const full = Array.from({ length: MAX_DISABLED_PROVIDERS }, (_, i) => `p-${i}`);
  assert.equal(setProviderEnabled(full, "overflow-provider", false), full);
});

test("isProviderConfigured, isProviderEnabled, and filterCatalogByProviders hide unconfigured and disabled providers", () => {
  const providers = {
    credentialMode: "local-file" as const,
    writable: true,
    providers: [
      { providerId: "openai", credentialType: "api_key" as const, configured: true, writable: true, modelCount: 2 },
      { providerId: "openai-codex", credentialType: "oauth" as const, configured: true, writable: false, modelCount: 1 },
      { providerId: "openrouter", credentialType: null, configured: false, writable: true, modelCount: 1 }, // external env var
      { providerId: "anthropic", credentialType: null, configured: false, writable: true, modelCount: 0 }, // unconfigured
    ],
  };

  assert.equal(isProviderConfigured(providers.providers[0]), true);
  assert.equal(isProviderConfigured(providers.providers[2]), true);
  assert.equal(isProviderConfigured(providers.providers[3]), false);

  assert.equal(isProviderEnabled(providers.providers[0], []), true);
  assert.equal(isProviderEnabled(providers.providers[0], ["openai"]), false);
  assert.equal(isProviderEnabled(providers.providers[2], ["openrouter"]), false);
  assert.equal(isProviderEnabled(providers.providers[3], []), false);

  const catalog = {
    models: {
      "openai:gpt-5": "GPT-5",
      "openai-codex:gpt-6-astra": "GPT-6 Astra",
      "openrouter:deepseek-r1": "DeepSeek R1",
      "anthropic:claude-4": "Claude 4",
      "custom-local:my-model": "My Model",
    },
    modelList: [
      { provider: "openai", id: "gpt-5", name: "GPT-5" },
      { provider: "openai-codex", id: "gpt-6-astra", name: "GPT-6 Astra" },
      { provider: "openrouter", id: "deepseek-r1", name: "DeepSeek R1" },
      { provider: "anthropic", id: "claude-4", name: "Claude 4" },
      { provider: "custom-local", id: "my-model", name: "My Model" },
    ],
    thinkingLevels: {},
    defaultModel: { provider: "openai", id: "gpt-5", name: "GPT-5" },
  };

  // When providers is null (before Settings dialog opens), disabledProviders still filters catalog
  const preLoadFiltered = filterCatalogByProviders(catalog, null, ["openai"]);
  assert.deepEqual(preLoadFiltered?.modelList.map((m) => m.provider), ["openai-codex", "openrouter", "anthropic", "custom-local"]);
  assert.equal(preLoadFiltered?.defaultModel, null);
  assert.equal(preLoadFiltered?.models?.["openai:gpt-5"], undefined);

  // When providers is loaded, unconfigured built-in ("anthropic") AND disabled ("openai", "openrouter") are excluded, while custom-local stays
  const filtered = filterCatalogByProviders(catalog, providers, ["openai", "openrouter"]);
  assert.deepEqual(filtered?.modelList.map((m) => `${m.provider}:${m.id}`), [
    "openai-codex:gpt-6-astra",
    "custom-local:my-model",
  ]);
  assert.deepEqual(filtered?.models, {
    "openai-codex:gpt-6-astra": "GPT-6 Astra",
    "custom-local:my-model": "My Model",
  });
  assert.equal(filtered?.defaultModel, null);
  assert.equal(filterCatalogByProviders(null, providers, ["openai"]), null);
});
