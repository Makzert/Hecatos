import {
  WebBrainAuthError,
  WebBrainConnectError,
  WebBrainHttpError,
  type BrainCatalog,
  type BrainProviderStatus,
  type BrainProviders,
  type ConnStatus,
} from "./brain-api.ts";

export const DISABLED_PROVIDERS_STORAGE_KEY = "hecatos.ui.disabledProviders.v1";
export const MAX_DISABLED_PROVIDERS = 256;
const FORBIDDEN_PROVIDER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type SettingsMenuPage = "root" | "connection";

export interface SettingsMenuState {
  open: boolean;
  page: SettingsMenuPage;
}

export interface SettingsMenuTransition {
  next: SettingsMenuState;
  shouldSyncConnectionDraft: boolean;
}

export interface ConnectionDraft {
  url: string;
  token: string;
  allowedPeers: string;
}

export interface SessionConfigLockInput {
  activeSessionId: string | null;
  hasSessionState: boolean;
  hydrated?: boolean;
  isRunning: boolean;
  recovering: boolean;
  isUpdatingConfig: boolean;
  isRecoveryActionPending?: boolean;
  isDraftMode?: boolean;
  isCreatingDraftSession?: boolean;
}

export const initialSettingsMenuState: SettingsMenuState = {
  open: false,
  page: "root",
};

function isEnteringConnection(prev: SettingsMenuState, next: SettingsMenuState): boolean {
  return next.open && next.page === "connection" && (!prev.open || prev.page !== "connection");
}

export function openSettingsMenu(
  state: SettingsMenuState,
  page: SettingsMenuPage = "root",
): SettingsMenuTransition {
  const next: SettingsMenuState = { open: true, page };
  return {
    next,
    shouldSyncConnectionDraft: isEnteringConnection(state, next),
  };
}

export function navigateSettingsMenu(
  state: SettingsMenuState,
  page: SettingsMenuPage,
): SettingsMenuTransition {
  if (!state.open) {
    return { next: state, shouldSyncConnectionDraft: false };
  }
  const next: SettingsMenuState = { open: true, page };
  return {
    next,
    shouldSyncConnectionDraft: isEnteringConnection(state, next),
  };
}

export function toggleSettingsMenu(state: SettingsMenuState): SettingsMenuTransition {
  if (state.open) {
    return { next: initialSettingsMenuState, shouldSyncConnectionDraft: false };
  }
  return openSettingsMenu(state, "root");
}

export function closeSettingsMenu(): SettingsMenuState {
  return initialSettingsMenuState;
}

export function normalizeConnectionDraft(draft: ConnectionDraft): ConnectionDraft {
  return {
    url: draft.url.trim() || "/api",
    token: draft.token.trim(),
    allowedPeers: draft.allowedPeers.trim(),
  };
}

export function getSessionConfigLockReason(input: SessionConfigLockInput): string | null {
  if (input.isDraftMode) {
    return input.isCreatingDraftSession ? "Creating session…" : null;
  }
  if (!input.activeSessionId || !input.hasSessionState) return "No active session";
  if (input.hydrated === false) return "Loading session…";
  if (input.isRunning) return "Turn in progress";
  if (input.isUpdatingConfig || input.isRecoveryActionPending) return "Updating…";
  return null;
}

export function getModelSummary(
  model: { provider: string; id: string; name?: string } | undefined,
  catalogCount: number,
): string {
  if (model?.id) return model.id;
  return catalogCount > 0 ? "Select…" : "Unavailable";
}

export interface ModelProviderGroup<T extends { provider: string; id: string; name?: string }> {
  provider: string;
  models: T[];
}

export function groupModelsByProvider<T extends { provider: string; id: string; name?: string }>(
  models: readonly T[],
  query = "",
): ModelProviderGroup<T>[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const grouped = new Map<string, T[]>();
  for (const model of models) {
    if (normalizedQuery) {
      const matches =
        model.id.toLocaleLowerCase().includes(normalizedQuery) ||
        model.provider.toLocaleLowerCase().includes(normalizedQuery) ||
        Boolean(model.name?.toLocaleLowerCase().includes(normalizedQuery));
      if (!matches) continue;
    }
    const providerKey = model.provider.trim();
    const existing = grouped.get(providerKey);
    if (existing) existing.push(model);
    else grouped.set(providerKey, [model]);
  }
  return Array.from(grouped, ([provider, items]) => ({ provider, models: items }));
}

export function filterProviderEntries<T extends { providerId: string; name?: string }>(
  providers: readonly T[],
  query: string,
): T[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [...providers];
  return providers.filter(
    (provider) =>
      provider.providerId.toLocaleLowerCase().includes(normalizedQuery) ||
      Boolean(provider.name?.toLocaleLowerCase().includes(normalizedQuery)),
  );
}

export function shouldRestoreSettingsOpener(input: {
  connected: boolean;
  insideMobileSidebar: boolean;
  mobileSidebarOpen: boolean;
  intersectsViewport: boolean;
}): boolean {
  return input.connected && input.intersectsViewport && (!input.insideMobileSidebar || input.mobileSidebarOpen);
}

export function isThinkingConfigurable(supportedThinking: readonly string[]): boolean {
  return supportedThinking.length > 1;
}

export function getConnectionSummary(
  status: ConnStatus,
  baseUrl: string,
  needsAttention: boolean,
): string {
  if (needsAttention) {
    return status === "unauthorized" ? "Auth required" : "Check settings";
  }
  return baseUrl || "/api";
}

export function applyUpdatedProviderStatus(
  current: BrainProviders | null,
  updated: BrainProviderStatus,
): BrainProviders | null {
  if (!current) return current;
  const usesExplicitDirectory = Array.isArray(current.presets);
  const shouldKeep = !usesExplicitDirectory || updated.kind === "custom" || isProviderConfigured(updated);
  let matched = false;
  const nextProviders: BrainProviderStatus[] = [];
  for (const entry of current.providers) {
    if (entry.providerId === updated.providerId) {
      matched = true;
      if (shouldKeep) nextProviders.push(updated);
    } else {
      nextProviders.push(entry);
    }
  }
  if (!matched) {
    if (!shouldKeep) return current;
    nextProviders.push(updated);
  }
  return { ...current, providers: nextProviders };
}

export function removeProviderStatus(
  current: BrainProviders | null,
  providerId: string,
): BrainProviders | null {
  if (!current) return current;
  const nextProviders = current.providers.filter((entry) => entry.providerId !== providerId);
  return nextProviders.length === current.providers.length ? current : { ...current, providers: nextProviders };
}

export function parseCustomModelList(raw: string): Array<{ id: string }> {
  const seen = new Set<string>();
  const out: Array<{ id: string }> = [];
  for (const part of raw.split(/[\n,]+/)) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id });
  }
  return out;
}

function isSafeProviderId(providerId: string): boolean {
  return providerId.length > 0 && !FORBIDDEN_PROVIDER_KEYS.has(providerId);
}

function sanitizeDisabledProviders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = item.trim();
    if (!isSafeProviderId(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_DISABLED_PROVIDERS) break;
  }
  return out;
}

export function loadDisabledProviders(
  storage: Pick<Storage, "getItem"> | null | undefined,
): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(DISABLED_PROVIDERS_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeDisabledProviders(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveDisabledProviders(
  storage: Pick<Storage, "setItem"> | null | undefined,
  disabledProviders: readonly string[],
): void {
  if (!storage) return;
  try {
    storage.setItem(
      DISABLED_PROVIDERS_STORAGE_KEY,
      JSON.stringify(sanitizeDisabledProviders(disabledProviders)),
    );
  } catch {
    // Ignore storage quota or private-browsing errors.
  }
}

export function isProviderConfigured(
  provider: Pick<BrainProviderStatus, "configured" | "modelCount">,
): boolean {
  return provider.configured || provider.modelCount > 0;
}

export function isProviderEnabled(
  provider: Pick<BrainProviderStatus, "providerId" | "configured" | "modelCount">,
  disabledProviders: readonly string[],
): boolean {
  const id = provider.providerId.trim();
  return isProviderConfigured(provider) && !disabledProviders.includes(id);
}

export function setProviderEnabled(
  disabledProviders: readonly string[],
  providerId: string,
  enabled: boolean,
): string[] {
  const normalized = providerId.trim();
  if (!isSafeProviderId(normalized)) return disabledProviders as string[];
  const isDisabled = disabledProviders.includes(normalized);
  if (enabled) {
    if (!isDisabled) return disabledProviders as string[];
    return disabledProviders.filter((id) => id !== normalized);
  }
  if (isDisabled || disabledProviders.length >= MAX_DISABLED_PROVIDERS) {
    return disabledProviders as string[];
  }
  return [...disabledProviders, normalized];
}

export function filterCatalogByProviders(
  catalog: BrainCatalog | null,
  providers: BrainProviders | null,
  disabledProviders: readonly string[],
): BrainCatalog | null {
  if (!catalog) return null;
  const disabledSet = new Set(disabledProviders.map((id) => id.trim()).filter(isSafeProviderId));
  const knownProviderSet = new Set<string>();
  const configuredSet = new Set<string>();
  if (providers) {
    for (const provider of providers.providers) {
      const id = provider.providerId.trim();
      if (!id) continue;
      knownProviderSet.add(id);
      if (isProviderConfigured(provider)) configuredSet.add(id);
    }
  }

  const usesExplicitDirectory = Boolean(providers && Array.isArray(providers.presets));
  const isVisibleProvider = (rawProvider: string): boolean => {
    const id = rawProvider.trim();
    if (disabledSet.has(id)) return false;
    if (usesExplicitDirectory) {
      return configuredSet.has(id);
    }
    if (providers && knownProviderSet.has(id) && !configuredSet.has(id)) return false;
    return true;
  };

  const modelList = catalog.modelList.filter((m) => isVisibleProvider(m.provider));
  const keptKeys = new Set(modelList.map((m) => `${m.provider}:${m.id}`));

  let models: Record<string, string> | undefined;
  if (catalog.models && typeof catalog.models === "object") {
    models = {};
    for (const [key, value] of Object.entries(catalog.models)) {
      if (keptKeys.has(key) && !FORBIDDEN_PROVIDER_KEYS.has(key)) {
        models[key] = value;
      }
    }
  }

  const defaultModel =
    catalog.defaultModel &&
    isVisibleProvider(catalog.defaultModel.provider) &&
    keptKeys.has(`${catalog.defaultModel.provider}:${catalog.defaultModel.id}`)
      ? catalog.defaultModel
      : null;

  return {
    ...catalog,
    ...(models !== undefined ? { models } : {}),
    modelList,
    defaultModel,
  };
}

export function formatProviderAuthError(error: WebBrainAuthError): string {
  if (error.status === 403 && error.code === "forbidden_origin") {
    return "Request blocked by Brain Host CORS / Origin policy.";
  }
  if (error.status === 403 && error.code === "forbidden_host") {
    return "Request blocked by Brain Host Host-header check.";
  }
  return "Authentication failed. Update your Bearer token in Connection settings.";
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function validateCustomBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHAR_RE.test(trimmed)) {
    return "Enter a valid http:// or https:// Base URL.";
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "Base URL must start with http:// or https://.";
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return "Base URL must not contain embedded credentials.";
    }
    return null;
  } catch {
    return "Enter a valid http:// or https:// Base URL.";
  }
}

export function isDiscoveryFallbackError(error: unknown): boolean {
  if (error instanceof WebBrainHttpError) {
    if (error.status === 404 || error.status === 501) return true;
    const code = error.code ?? error.message.trim();
    return (
      code === "provider_models_not_supported" ||
      code === "provider_models_empty" ||
      code === "provider_models_fetch_failed" ||
      code === "invalid_models"
    );
  }
  const msg = error instanceof Error ? error.message.trim() : "";
  return (
    msg === "provider_models_not_supported" ||
    msg === "provider_models_empty" ||
    msg === "provider_models_fetch_failed" ||
    msg === "invalid_models"
  );
}

export function formatProviderMutationError(
  error: unknown,
  action: "save" | "delete" | "create_custom" | "delete_custom" | "discover_models" | "refresh_models",
): string {
  if (error instanceof WebBrainAuthError) {
    return formatProviderAuthError(error);
  }
  if (error instanceof WebBrainConnectError) {
    return error.message;
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return action === "discover_models" || action === "refresh_models" || action === "create_custom"
      ? "Timed out fetching models from the provider."
      : "Request timed out. Please retry.";
  }
  if (
    error instanceof WebBrainHttpError &&
    (error.status === 404 || error.status === 501) &&
    (action === "discover_models" || action === "refresh_models") &&
    error.code !== "custom_provider_not_found"
  ) {
    return "This Brain host does not support automatic model fetching yet. Enter model IDs manually or update Brain host.";
  }
  const code =
    error instanceof WebBrainHttpError && error.code
      ? error.code
      : error instanceof Error
        ? error.message.trim()
        : "";
  const message = error instanceof Error ? error.message.trim() : "";
  switch (code) {
    case "provider_credentials_oauth_present":
      return "This provider uses OAuth. API key changes are blocked.";
    case "provider_credentials_oauth_delete_unsupported":
      return "OAuth credentials cannot be deleted here.";
    case "provider_credentials_cluster_key_required":
      return "Credentials are read-only. Configure HECATOS_CREDENTIALS_KEY on every Brain node.";
    case "provider_credentials_cluster_capability_required":
      return "Provider credentials are read-only until every Brain node supports credentials-registry-v1.";
    case "provider_credentials_not_managed":
      return "Provider credentials are not managed in the current host mode.";
    case "provider_credential_not_found":
      return "No stored API key was found for this provider.";
    case "invalid_api_key":
      return "Invalid API key. Check for empty input or unsupported control characters.";
    case "invalid_provider_id":
      return "Invalid provider ID. Use letters, digits, dots, hyphens, or underscores.";
    case "invalid_provider_name":
      return "Invalid display name. Remove control characters and keep it under 256 characters.";
    case "provider_id_reserved":
      return "That provider ID is reserved by a built-in preset. Add it from the Preset tab instead.";
    case "unsupported_api":
      return "Unsupported API protocol. Choose one of the supported protocols.";
    case "invalid_base_url":
      return "Invalid Base URL. Enter a valid http:// or https:// URL without embedded credentials.";
    case "invalid_models":
      return "Invalid model list. Enter at least one unique model ID.";
    case "custom_providers_local_only":
      return "Custom providers can only be managed on a local single-node Brain host.";
    case "custom_provider_not_found":
      return "Custom provider was not found.";
    case "custom_provider_changed":
      return "This provider's endpoint changed while refreshing. Retry to fetch models for the updated endpoint.";
    case "models_config_corrupt":
      return "Local models.json is invalid JSON. Fix it manually before editing custom providers.";
    case "provider_models_unauthorized":
      return "Provider rejected authentication (401/403). Check your API key.";
    case "provider_models_timeout":
      return "Timed out fetching models from the provider.";
    case "provider_models_fetch_failed":
      return "Could not fetch models from the provider. Check the Base URL or enter model IDs manually.";
    case "provider_models_empty":
      return "Provider returned no models. Check the Base URL or enter model IDs manually.";
    case "provider_models_not_supported":
      return "This API protocol does not support automatic model listing. Enter model IDs manually.";
    case "provider_models_response_too_large":
      return "Provider model list response exceeded the 2 MiB safety limit.";
    case "leader_not_ready":
    case "providers_unavailable":
      return "Brain leader is temporarily unavailable. Please retry.";
    default:
      if (
        message.includes("HECATOS_CREDENTIALS_KEY") ||
        message.includes("credentials-registry-v1") ||
        message.includes("local single-node Brain host")
      ) {
        return message;
      }
      if (action === "discover_models") {
        return "Could not fetch models from the provider. Check the Base URL or enter model IDs manually.";
      }
      if (action === "refresh_models") {
        return "Could not refresh models from the provider. Retry or check the endpoint.";
      }
      if (action === "create_custom") {
        return "Could not save the custom provider. Check your fields and retry.";
      }
      if (action === "delete_custom") {
        return "Could not remove the custom provider. Retry.";
      }
      return action === "save"
        ? "Could not save the API key. Check credential write access and retry."
        : "Could not delete the credential. Check credential write access and retry.";
  }
}

export function formatDefaultModelError(error: unknown): string {
  if (error instanceof WebBrainAuthError) {
    return formatProviderAuthError(error);
  }
  if (error instanceof WebBrainConnectError) {
    return error.message;
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return "Request timed out while saving default model. Retry in a moment.";
  }
  if (error instanceof WebBrainHttpError) {
    if (
      error.status === 405 ||
      error.status === 501 ||
      (error.status === 404 && (!error.code || error.code === "not_found"))
    ) {
      return "This Brain Host does not support saving a default model yet. Upgrade the Brain Host and retry.";
    }
    if (error.code === "model_not_available") {
      return "That model is no longer available on the Brain Host. Refresh models and try again.";
    }
    if (error.code === "invalid_default_model") {
      return "Invalid default model selection.";
    }
    if (error.status === 503) {
      return "Brain cluster leader is currently unavailable. Retry in a moment.";
    }
  }
  return "Could not update default model. Retry in a moment.";
}

export function pickFallbackChatModel<T extends { id: string }>(models: readonly T[]): T | undefined {
  return models.find((model) => classifyModelFamily(model.id) !== "Image") ?? models[0];
}

export function resolveNewSessionModelRef(
  visibleCatalog: BrainCatalog | null,
  preferredModel?: { provider: string; id: string } | null,
): { provider: string; id: string } | undefined {
  const list = visibleCatalog?.modelList;
  if (!visibleCatalog || !Array.isArray(list) || list.length === 0) return undefined;
  if (
    visibleCatalog.defaultModel &&
    list.some(
      (m) =>
        m.provider === visibleCatalog.defaultModel!.provider &&
        m.id === visibleCatalog.defaultModel!.id,
    )
  ) {
    return {
      provider: visibleCatalog.defaultModel.provider,
      id: visibleCatalog.defaultModel.id,
    };
  }
  if (
    preferredModel &&
    list.some(
      (m) => m.provider === preferredModel.provider && m.id === preferredModel.id,
    )
  ) {
    return { provider: preferredModel.provider, id: preferredModel.id };
  }
  const fallback = pickFallbackChatModel(list);
  return fallback ? { provider: fallback.provider, id: fallback.id } : undefined;
}

export type WelcomeBgPattern = "none" | "dots" | "grid" | "mesh";

export const WELCOME_BG_STORAGE_KEY = "hecatos.ui.welcomeBg";
export const DEFAULT_WELCOME_BG_PATTERN: WelcomeBgPattern = "dots";
export const WELCOME_BG_ANIMATED_STORAGE_KEY = "hecatos.ui.welcomeBgAnimated";
export const DEFAULT_WELCOME_BG_ANIMATED = false;

export const WELCOME_BG_OPTIONS: readonly { id: WelcomeBgPattern; label: string }[] = [
  { id: "none", label: "None" },
  { id: "dots", label: "Dots" },
  { id: "grid", label: "Grid" },
  { id: "mesh", label: "Mesh" },
];

const VALID_WELCOME_BG_PATTERNS = new Set<string>(WELCOME_BG_OPTIONS.map((opt) => opt.id));

export function isWelcomeBgPattern(value: unknown): value is WelcomeBgPattern {
  return typeof value === "string" && VALID_WELCOME_BG_PATTERNS.has(value);
}

export function loadWelcomeBgPattern(
  storage: Pick<Storage, "getItem"> | null | undefined,
): WelcomeBgPattern {
  if (!storage) return DEFAULT_WELCOME_BG_PATTERN;
  let raw: string | null;
  try {
    raw = storage.getItem(WELCOME_BG_STORAGE_KEY);
  } catch {
    return DEFAULT_WELCOME_BG_PATTERN;
  }
  return isWelcomeBgPattern(raw) ? raw : DEFAULT_WELCOME_BG_PATTERN;
}

export function saveWelcomeBgPattern(
  storage: Pick<Storage, "setItem"> | null | undefined,
  pattern: WelcomeBgPattern,
): void {
  if (!storage || !isWelcomeBgPattern(pattern)) return;
  try {
    storage.setItem(WELCOME_BG_STORAGE_KEY, pattern);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function loadWelcomeBgAnimated(
  storage: Pick<Storage, "getItem"> | null | undefined,
): boolean {
  if (!storage) return DEFAULT_WELCOME_BG_ANIMATED;
  let raw: string | null;
  try {
    raw = storage.getItem(WELCOME_BG_ANIMATED_STORAGE_KEY);
  } catch {
    return DEFAULT_WELCOME_BG_ANIMATED;
  }
  return raw === "true";
}

export function saveWelcomeBgAnimated(
  storage: Pick<Storage, "setItem"> | null | undefined,
  animated: boolean,
): void {
  if (!storage) return;
  try {
    storage.setItem(WELCOME_BG_ANIMATED_STORAGE_KEY, animated ? "true" : "false");
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export const MODEL_FAMILY_ORDER: readonly string[] = [
  "Claude",
  "GPT",
  "o-series",
  "Gemini",
  "DeepSeek",
  "Qwen",
  "Llama",
  "Mistral",
  "Grok",
  "Image",
  "Other",
];

const MODEL_FAMILY_RANK = new Map<string, number>(
  MODEL_FAMILY_ORDER.map((family, idx) => [family, idx]),
);

const IMAGE_MODEL_RE = /(?:^|[-_/])(?:image|imagen|dall-e|flux|midjourney|banana)(?:[-_/]|$)/i;
const O_SERIES_MODEL_RE = /^o[134](?:[-.]|$)/i;

export function classifyModelFamily(modelId: string): string {
  const trimmed = modelId.trim();
  const slashIdx = trimmed.lastIndexOf("/");
  const base = (slashIdx >= 0 && slashIdx + 1 < trimmed.length ? trimmed.slice(slashIdx + 1) : trimmed).toLowerCase();
  if (!base) return "Other";
  if (IMAGE_MODEL_RE.test(base)) return "Image";
  if (base.includes("claude")) return "Claude";
  if (base.includes("gpt-") || base.includes("chatgpt") || base === "gpt") return "GPT";
  if (O_SERIES_MODEL_RE.test(base)) return "o-series";
  if (base.includes("gemini") || base.includes("gemma")) return "Gemini";
  if (base.includes("deepseek")) return "DeepSeek";
  if (base.includes("qwen") || base.includes("qwq")) return "Qwen";
  if (base.includes("llama")) return "Llama";
  if (base.includes("mistral") || base.includes("codestral") || base.includes("pixtral") || base.includes("ministral")) {
    return "Mistral";
  }
  if (base.includes("grok")) return "Grok";
  return "Other";
}

export interface ModelFamilyGroup<T> {
  family: string;
  models: T[];
}

export function groupModelsByFamily<T extends { id: string; name?: string }>(
  models: readonly T[],
  query?: string,
): ModelFamilyGroup<T>[] {
  const normalizedQuery = query?.trim().toLowerCase() ?? "";
  const buckets = new Map<string, T[]>();

  for (const model of models) {
    if (normalizedQuery) {
      const idMatch = model.id.toLowerCase().includes(normalizedQuery);
      const nameMatch = typeof model.name === "string" && model.name.toLowerCase().includes(normalizedQuery);
      if (!idMatch && !nameMatch) continue;
    }
    const family = classifyModelFamily(model.id);
    const list = buckets.get(family);
    if (list) list.push(model);
    else buckets.set(family, [model]);
  }

  return [...buckets.entries()]
    .sort(([a], [b]) => (MODEL_FAMILY_RANK.get(a) ?? 999) - (MODEL_FAMILY_RANK.get(b) ?? 999))
    .map(([family, items]) => ({ family, models: items }));
}

export const MODEL_CONTEXT_WINDOW_MIN = 1024;
export const MODEL_CONTEXT_WINDOW_MAX = 10_000_000;
export const MODEL_MAX_TOKENS_MIN = 256;
export const MODEL_MAX_TOKENS_MAX = 1_000_000;

export function formatTokenCount(tokens: number | undefined): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) {
    return `${tokens / 1_000_000}M`;
  }
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) {
    return `${tokens / 1_048_576}M`;
  }
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    const formatted = millions.toFixed(1).replace(/\.0$/, "");
    return `${formatted}M`;
  }
  if (tokens >= 1000 && tokens % 1000 === 0) {
    return `${tokens / 1000}K`;
  }
  if (tokens >= 1024 && tokens % 1024 === 0) {
    return `${tokens / 1024}K`;
  }
  if (tokens >= 1000) {
    const thousands = tokens / 1000;
    const formatted = thousands >= 10 ? String(Math.round(thousands)) : thousands.toFixed(1).replace(/\.0$/, "");
    return `${formatted}K`;
  }
  return String(Math.round(tokens));
}

export function parseOptionalTokenLimit(
  raw: string,
  min: number,
  max: number,
  label: string,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: `${label} must be a whole number.` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return {
      ok: false,
      error: `${label} must be between ${min.toLocaleString("en-US")} and ${max.toLocaleString("en-US")}.`,
    };
  }
  return { ok: true, value };
}
