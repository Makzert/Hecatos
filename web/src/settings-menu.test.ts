import assert from "node:assert/strict";
import test from "node:test";
import { WebBrainAuthError, WebBrainConnectError, WebBrainHttpError } from "./brain-api.ts";
import {
  DEFAULT_WELCOME_BG_ANIMATED,
  DEFAULT_WELCOME_BG_PATTERN,
  DISABLED_PROVIDERS_STORAGE_KEY,
  MAX_DISABLED_PROVIDERS,
  MODEL_CONTEXT_WINDOW_MAX,
  MODEL_CONTEXT_WINDOW_MIN,
  MODEL_MAX_TOKENS_MAX,
  MODEL_MAX_TOKENS_MIN,
  WELCOME_BG_ANIMATED_STORAGE_KEY,
  WELCOME_BG_STORAGE_KEY,
  applyUpdatedProviderStatus,
  classifyModelFamily,
  closeSettingsMenu,
  filterCatalogByProviders,
  formatDefaultModelError,
  formatProviderAuthError,
  formatProviderMutationError,
  formatTokenCount,
  getConnectionSummary,
  getModelSummary,
  filterProviderEntries,
  groupModelsByFamily,
  groupModelsByProvider,
  getSessionConfigLockReason,
  initialSettingsMenuState,
  isDiscoveryFallbackError,
  isProviderConfigured,
  isProviderEnabled,
  isThinkingConfigurable,
  isWelcomeBgPattern,
  loadDisabledProviders,
  loadWelcomeBgAnimated,
  loadWelcomeBgPattern,
  navigateSettingsMenu,
  normalizeConnectionDraft,
  openSettingsMenu,
  parseCustomModelList,
  parseOptionalTokenLimit,
  pickFallbackChatModel,
  removeProviderStatus,
  resolveNewSessionModelRef,
  saveDisabledProviders,
  saveWelcomeBgAnimated,
  saveWelcomeBgPattern,
  setProviderEnabled,
  shouldRestoreSettingsOpener,
  toggleSettingsMenu,
  validateCustomBaseUrl,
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

test("provider directory search filters IDs and display names case-insensitively and preserves source order", () => {
  const providers = [
    { providerId: "OpenAI" },
    { providerId: "anthropic" },
    { providerId: "OpenRouter" },
    { providerId: "local-vllm", name: "Internal Qwen Cluster" },
  ];
  assert.deepEqual(filterProviderEntries(providers, "  OPEN "), [providers[0], providers[2]]);
  assert.deepEqual(filterProviderEntries(providers, "  qwen "), [providers[3]]);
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

test("getSessionConfigLockReason gates missing session, running, and in-flight config/recovery updates while unlocking idle recovery", () => {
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
      recovering: true,
      isUpdatingConfig: false,
    }),
    "Turn in progress",
  );
  // Idle recovering session allows switching models/thinking levels
  assert.equal(
    getSessionConfigLockReason({
      activeSessionId: "s1",
      hasSessionState: true,
      isRunning: false,
      recovering: true,
      isUpdatingConfig: false,
    }),
    null,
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
      recovering: true,
      isUpdatingConfig: false,
      isRecoveryActionPending: true,
    }),
    "Updating…",
  );
  assert.equal(
    getSessionConfigLockReason({
      activeSessionId: "s1",
      hasSessionState: true,
      hydrated: false,
      isRunning: false,
      recovering: false,
      isUpdatingConfig: false,
    }),
    "Loading session…",
  );
  assert.equal(
    getSessionConfigLockReason({
      activeSessionId: "s1",
      hasSessionState: true,
      hydrated: true,
      isRunning: false,
      recovering: false,
      isUpdatingConfig: false,
    }),
    null,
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

test("applyUpdatedProviderStatus upserts configured/custom providers and removes deleted built-ins under presets contract", () => {
  const initial = {
    credentialMode: "local-file" as const,
    writable: true,
    customProvidersWritable: true,
    presets: [
      { providerId: "openai", apiKeySupported: true, oauthSupported: false },
      { providerId: "anthropic", apiKeySupported: true, oauthSupported: false },
    ],
    providers: [
      { providerId: "anthropic", kind: "builtin" as const, credentialType: "api_key" as const, configured: true, writable: true, modelCount: 2 },
    ],
  };
  const addedPreset = { providerId: "openai", kind: "builtin" as const, credentialType: "api_key" as const, configured: true, writable: true, modelCount: 5 };
  const afterAdd = applyUpdatedProviderStatus(initial, addedPreset);
  assert.notEqual(afterAdd, initial);
  assert.deepEqual(afterAdd?.providers.map((p) => p.providerId), ["anthropic", "openai"]);

  // Deleting built-in key removes it from explicit directory
  const afterDelete = applyUpdatedProviderStatus(afterAdd, { ...addedPreset, credentialType: null, configured: false, modelCount: 0 });
  assert.deepEqual(afterDelete?.providers.map((p) => p.providerId), ["anthropic"]);

  // Custom keyless provider is upserted and removeProviderStatus removes it
  const custom = { providerId: "local-ollama", kind: "custom" as const, credentialType: null, configured: false, writable: true, modelCount: 1 };
  const afterCustom = applyUpdatedProviderStatus(afterDelete, custom);
  assert.deepEqual(afterCustom?.providers.map((p) => p.providerId), ["anthropic", "local-ollama"]);
  const afterRemove = removeProviderStatus(afterCustom, "local-ollama");
  assert.deepEqual(afterRemove?.providers.map((p) => p.providerId), ["anthropic"]);

  assert.equal(applyUpdatedProviderStatus(null, addedPreset), null);
  assert.deepEqual(parseCustomModelList("  m1, m2\nm1\n , m3 "), [{ id: "m1" }, { id: "m2" }, { id: "m3" }]);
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
  assert.match(formatProviderMutationError(new WebBrainHttpError(502, "Upstream 401", "provider_models_unauthorized"), "discover_models"), /rejected authentication/i);
  assert.match(formatProviderMutationError(new WebBrainHttpError(504, "timeout", "provider_models_timeout"), "refresh_models"), /Timed out/i);
  assert.match(formatProviderMutationError(new WebBrainHttpError(404, "Not found"), "discover_models"), /does not support automatic model fetching/i);
  const timeoutErr = new Error("aborted");
  timeoutErr.name = "TimeoutError";
  assert.match(formatProviderMutationError(timeoutErr, "discover_models"), /Timed out fetching models/i);
  assert.match(formatProviderMutationError(timeoutErr, "save"), /Request timed out/i);
  assert.equal(isDiscoveryFallbackError(new WebBrainHttpError(404, "Not found")), true);
  assert.equal(isDiscoveryFallbackError(new WebBrainHttpError(400, "nope", "provider_models_not_supported")), true);
  assert.equal(isDiscoveryFallbackError(new WebBrainHttpError(502, "auth", "provider_models_unauthorized")), false);
  assert.equal(validateCustomBaseUrl("https://api.example.com/v1"), null);
  assert.notEqual(validateCustomBaseUrl("not-a-url"), null);
  assert.notEqual(validateCustomBaseUrl("https://user:pass@api.example.com/v1"), null);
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

  // When providers is loaded and defaultModel's provider is enabled, defaultModel is preserved
  const preserved = filterCatalogByProviders(catalog, providers, []);
  assert.deepEqual(preserved?.defaultModel, { provider: "openai", id: "gpt-5", name: "GPT-5" });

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

  // Under the new explicit directory contract (presets present), providers not in providers.providers are hidden immediately
  const explicitProviders = {
    ...providers,
    presets: [{ providerId: "openai", apiKeySupported: true, oauthSupported: false }],
    providers: [
      { providerId: "openai-codex", kind: "builtin" as const, credentialType: "oauth" as const, configured: true, writable: false, modelCount: 1 },
    ],
  };
  const explicitFiltered = filterCatalogByProviders(catalog, explicitProviders, []);
  assert.deepEqual(explicitFiltered?.modelList.map((m) => m.provider), ["openai-codex"]);
  assert.equal(explicitFiltered?.defaultModel, null);
});

test("welcome background pattern persistence validates allowlist and handles corrupt or throwing storage", () => {
  assert.equal(isWelcomeBgPattern("none"), true);
  assert.equal(isWelcomeBgPattern("dots"), true);
  assert.equal(isWelcomeBgPattern("grid"), true);
  assert.equal(isWelcomeBgPattern("mesh"), true);
  assert.equal(isWelcomeBgPattern("toString"), false);
  assert.equal(isWelcomeBgPattern("__proto__"), false);
  assert.equal(isWelcomeBgPattern(""), false);
  assert.equal(isWelcomeBgPattern(" dots "), false);

  const backing = new Map<string, string>();
  const storage = {
    getItem(key: string) {
      return backing.has(key) ? backing.get(key)! : null;
    },
    setItem(key: string, value: string) {
      backing.set(key, value);
    },
  };

  assert.equal(loadWelcomeBgPattern(null), DEFAULT_WELCOME_BG_PATTERN);
  assert.equal(loadWelcomeBgPattern(storage), DEFAULT_WELCOME_BG_PATTERN);

  backing.set(WELCOME_BG_STORAGE_KEY, "invalid-pattern");
  assert.equal(loadWelcomeBgPattern(storage), DEFAULT_WELCOME_BG_PATTERN);

  backing.set(WELCOME_BG_STORAGE_KEY, "constructor");
  assert.equal(loadWelcomeBgPattern(storage), DEFAULT_WELCOME_BG_PATTERN);

  saveWelcomeBgPattern(storage, "mesh");
  assert.equal(loadWelcomeBgPattern(storage), "mesh");

  saveWelcomeBgPattern(storage, "bogus" as any);
  assert.equal(loadWelcomeBgPattern(storage), "mesh");

  const throwing = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  assert.equal(loadWelcomeBgPattern(throwing), DEFAULT_WELCOME_BG_PATTERN);
  assert.doesNotThrow(() => saveWelcomeBgPattern(throwing, "grid"));
});

test("classifyModelFamily and groupModelsByFamily normalize vendor prefixes, respect Image precedence, and filter cleanly", () => {
  assert.equal(classifyModelFamily("anthropic/claude-sonnet-4-6"), "Claude");
  assert.equal(classifyModelFamily("openai/gpt-5.4"), "GPT");
  assert.equal(classifyModelFamily("chatgpt-4o-latest"), "GPT");
  assert.equal(classifyModelFamily("gpt-image-1"), "Image");
  assert.equal(classifyModelFamily("gemini-2.5-flash-image"), "Image");
  assert.equal(classifyModelFamily("nano-banana-pro"), "Image");
  assert.equal(classifyModelFamily("o3-mini"), "o-series");
  assert.equal(classifyModelFamily("openai/o4-mini"), "o-series");
  assert.equal(classifyModelFamily("gpt-4o"), "GPT");
  assert.equal(classifyModelFamily("google/gemini-2.5-pro"), "Gemini");
  assert.equal(classifyModelFamily("accounts/fireworks/models/deepseek-r1"), "DeepSeek");
  assert.equal(classifyModelFamily("qwen/qwq-32b"), "Qwen");
  assert.equal(classifyModelFamily("meta-llama/llama-3.3-70b"), "Llama");
  assert.equal(classifyModelFamily("codestral-latest"), "Mistral");
  assert.equal(classifyModelFamily("x-ai/grok-3"), "Grok");
  assert.equal(classifyModelFamily("custom-internal-v1"), "Other");
  assert.equal(classifyModelFamily("trailing-slash/"), "Other");

  const models = [
    { id: "custom-model", name: "Custom" },
    { id: "deepseek/deepseek-v4", name: "DeepSeek V4" },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { id: "deepseek-flash", name: "DeepSeek Flash" },
    { id: "gpt-image-1", name: "GPT Image 1" },
  ];
  const grouped = groupModelsByFamily(models);
  assert.deepEqual(
    grouped.map((g) => ({ family: g.family, ids: g.models.map((m) => m.id) })),
    [
      { family: "Claude", ids: ["claude-sonnet-4-6"] },
      { family: "DeepSeek", ids: ["deepseek/deepseek-v4", "deepseek-flash"] },
      { family: "Image", ids: ["gpt-image-1"] },
      { family: "Other", ids: ["custom-model"] },
    ],
  );

  // Case-insensitive query matches both id and display name
  const filteredByName = groupModelsByFamily(models, "FLASH");
  assert.deepEqual(
    filteredByName.map((g) => ({ family: g.family, ids: g.models.map((m) => m.id) })),
    [{ family: "DeepSeek", ids: ["deepseek-flash"] }],
  );
  assert.deepEqual(groupModelsByFamily(models, "nonexistent"), []);
});

test("formatTokenCount and parseOptionalTokenLimit handle binary/decimal presets and validation bounds", () => {
  assert.equal(formatTokenCount(undefined), null);
  assert.equal(formatTokenCount(0), null);
  assert.equal(formatTokenCount(-100), null);
  assert.equal(formatTokenCount(Number.NaN), null);
  assert.equal(formatTokenCount(512), "512");
  assert.equal(formatTokenCount(4096), "4K");
  assert.equal(formatTokenCount(8192), "8K");
  assert.equal(formatTokenCount(16_384), "16K");
  assert.equal(formatTokenCount(32_768), "32K");
  assert.equal(formatTokenCount(65_536), "64K");
  assert.equal(formatTokenCount(128_000), "128K");
  assert.equal(formatTokenCount(131_072), "128K");
  assert.equal(formatTokenCount(200_000), "200K");
  assert.equal(formatTokenCount(256_000), "256K");
  assert.equal(formatTokenCount(1_000_000), "1M");
  assert.equal(formatTokenCount(1_048_576), "1M");
  assert.equal(formatTokenCount(1_500_000), "1.5M");

  assert.deepEqual(
    parseOptionalTokenLimit("   ", MODEL_CONTEXT_WINDOW_MIN, MODEL_CONTEXT_WINDOW_MAX, "Context window"),
    { ok: true, value: undefined },
  );
  assert.deepEqual(
    parseOptionalTokenLimit("200000", MODEL_CONTEXT_WINDOW_MIN, MODEL_CONTEXT_WINDOW_MAX, "Context window"),
    { ok: true, value: 200_000 },
  );
  assert.equal(
    parseOptionalTokenLimit("128.5", MODEL_CONTEXT_WINDOW_MIN, MODEL_CONTEXT_WINDOW_MAX, "Context window").ok,
    false,
  );
  assert.equal(
    parseOptionalTokenLimit("512", MODEL_CONTEXT_WINDOW_MIN, MODEL_CONTEXT_WINDOW_MAX, "Context window").ok,
    false,
  );
  assert.equal(
    parseOptionalTokenLimit("128", MODEL_MAX_TOKENS_MIN, MODEL_MAX_TOKENS_MAX, "Max output tokens").ok,
    false,
  );
});

test("pickFallbackChatModel skips image models and resolveNewSessionModelRef respects explicit default precedence", () => {
  const models = [
    { provider: "relay", id: "gpt-image-2", name: "GPT Image 2" },
    { provider: "relay", id: "google/imagen-3", name: "Imagen 3" },
    { provider: "relay", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
  ];

  assert.deepEqual(pickFallbackChatModel(models), models[2]);
  assert.deepEqual(pickFallbackChatModel([models[0], models[1]]), models[0]);
  assert.equal(pickFallbackChatModel([]), undefined);

  // Explicit configured defaultModel ALWAYS wins over preferredModel (current session model).
  const withDefault = {
    modelList: models,
    thinkingLevels: {},
    defaultModel: models[3],
  };
  assert.deepEqual(
    resolveNewSessionModelRef(withDefault, { provider: "relay", id: "deepseek-v4.1-flash" }),
    { provider: "anthropic", id: "claude-sonnet-4" },
  );

  // When defaultModel is not in visible modelList (e.g. stale/hidden), falls back to preferredModel then chat fallback.
  const withMissingDefault = {
    modelList: models,
    thinkingLevels: {},
    defaultModel: { provider: "openai", id: "gpt-5", name: "GPT-5" },
  };
  assert.deepEqual(
    resolveNewSessionModelRef(withMissingDefault, { provider: "relay", id: "deepseek-v4.1-flash" }),
    { provider: "relay", id: "deepseek-v4.1-flash" },
  );

  // Auto mode (defaultModel === null): preferredModel wins when present; otherwise pickFallbackChatModel skips images.
  const autoCatalog = {
    modelList: models,
    thinkingLevels: {},
    defaultModel: null,
  };
  assert.deepEqual(
    resolveNewSessionModelRef(autoCatalog, { provider: "anthropic", id: "claude-sonnet-4" }),
    { provider: "anthropic", id: "claude-sonnet-4" },
  );
  assert.deepEqual(
    resolveNewSessionModelRef(autoCatalog, { provider: "removed", id: "gone" }),
    { provider: "relay", id: "deepseek-v4.1-flash" },
  );
  assert.deepEqual(resolveNewSessionModelRef(autoCatalog), {
    provider: "relay",
    id: "deepseek-v4.1-flash",
  });
  assert.equal(resolveNewSessionModelRef(null), undefined);
});

test("formatDefaultModelError maps auth, network, timeout, legacy host, validation, and 503 errors", () => {
  assert.match(
    formatDefaultModelError(new WebBrainAuthError(401, "unauthorized", "unauthorized")),
    /authentication|token|unauthorized/i,
  );
  assert.equal(
    formatDefaultModelError(new WebBrainConnectError("Brain Host unreachable", false)),
    "Brain Host unreachable",
  );
  const timeoutErr = new Error("timed out");
  timeoutErr.name = "TimeoutError";
  assert.match(formatDefaultModelError(timeoutErr), /timed out/i);

  // Legacy Brain Host (404 not_found / empty code, 405, 501) vs non-legacy 404
  assert.match(
    formatDefaultModelError(new WebBrainHttpError(404, "not_found", "not_found")),
    /Upgrade the Brain Host/i,
  );
  assert.match(
    formatDefaultModelError(new WebBrainHttpError(404, "Not Found")),
    /Upgrade the Brain Host/i,
  );
  assert.match(
    formatDefaultModelError(new WebBrainHttpError(405, "Method Not Allowed")),
    /Upgrade the Brain Host/i,
  );
  assert.match(
    formatDefaultModelError(new WebBrainHttpError(501, "default_model_unsupported", "default_model_unsupported")),
    /Upgrade the Brain Host/i,
  );
  assert.equal(
    formatDefaultModelError(new WebBrainHttpError(404, "unknown session", "unknown session")),
    "Could not update default model. Retry in a moment.",
  );

  // Validation & availability errors
  assert.match(
    formatDefaultModelError(new WebBrainHttpError(400, "model_not_available", "model_not_available")),
    /no longer available/i,
  );
  assert.match(
    formatDefaultModelError(new WebBrainHttpError(400, "invalid_default_model", "invalid_default_model")),
    /Invalid default model/i,
  );

  // 503 leader_not_ready and generic Raft 503
  assert.match(
    formatDefaultModelError(new WebBrainHttpError(503, "leader_not_ready", "leader_not_ready")),
    /cluster leader is currently unavailable/i,
  );
  assert.match(
    formatDefaultModelError(new WebBrainHttpError(503, "stage commit unavailable")),
    /cluster leader is currently unavailable/i,
  );

  // Generic fallback
  assert.equal(
    formatDefaultModelError(new Error("boom")),
    "Could not update default model. Retry in a moment.",
  );
});

test("getSessionConfigLockReason unlocks idle Draft Mode and locks while creating session", () => {
  const base = {
    activeSessionId: null,
    hasSessionState: false,
    hydrated: false,
    isRunning: false,
    recovering: false,
    isUpdatingConfig: false,
  };
  assert.equal(getSessionConfigLockReason(base), "No active session");
  assert.equal(getSessionConfigLockReason({ ...base, isDraftMode: true, isCreatingDraftSession: false }), null);
  assert.equal(
    getSessionConfigLockReason({ ...base, isDraftMode: true, isCreatingDraftSession: true }),
    "Creating session…",
  );
});

test("welcome background animated preference defaults false, validates strictly, and tolerates throwing storage", () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => { data.set(k, v); },
  };

  assert.equal(loadWelcomeBgAnimated(null), DEFAULT_WELCOME_BG_ANIMATED);
  assert.equal(loadWelcomeBgAnimated(storage), false);

  saveWelcomeBgAnimated(storage, true);
  assert.equal(data.get(WELCOME_BG_ANIMATED_STORAGE_KEY), "true");
  assert.equal(loadWelcomeBgAnimated(storage), true);

  saveWelcomeBgAnimated(storage, false);
  assert.equal(data.get(WELCOME_BG_ANIMATED_STORAGE_KEY), "false");
  assert.equal(loadWelcomeBgAnimated(storage), false);

  data.set(WELCOME_BG_ANIMATED_STORAGE_KEY, "yes");
  assert.equal(loadWelcomeBgAnimated(storage), false);

  const throwing = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("quota"); },
  };
  assert.equal(loadWelcomeBgAnimated(throwing), false);
  assert.doesNotThrow(() => saveWelcomeBgAnimated(throwing, true));
});
