import {
  WebBrainAuthError,
  WebBrainConnectError,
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
  isRunning: boolean;
  recovering: boolean;
  isUpdatingConfig: boolean;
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
  if (!input.activeSessionId || !input.hasSessionState) return "No active session";
  if (input.isRunning) return "Turn in progress";
  if (input.recovering) return "Session recovering";
  if (input.isUpdatingConfig) return "Updating…";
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

export function filterProviderEntries<T extends { providerId: string }>(providers: readonly T[], query: string): T[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [...providers];
  return providers.filter((provider) => provider.providerId.toLocaleLowerCase().includes(normalizedQuery));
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
  let matched = false;
  const providers = current.providers.map((entry) => {
    if (entry.providerId !== updated.providerId) return entry;
    matched = true;
    return updated;
  });
  return matched ? { ...current, providers } : current;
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

  const isVisibleProvider = (rawProvider: string): boolean => {
    const id = rawProvider.trim();
    if (disabledSet.has(id)) return false;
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

export function formatProviderMutationError(error: unknown, action: "save" | "delete"): string {
  if (error instanceof WebBrainAuthError) {
    return formatProviderAuthError(error);
  }
  if (error instanceof WebBrainConnectError) {
    return error.message;
  }
  const message = error instanceof Error ? error.message.trim() : "";
  switch (message) {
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
    case "leader_not_ready":
    case "providers_unavailable":
      return "Brain leader is temporarily unavailable. Please retry.";
    default:
      if (message.includes("HECATOS_CREDENTIALS_KEY") || message.includes("credentials-registry-v1")) {
        return message;
      }
      return action === "save"
        ? "Could not save the API key. Check credential write access and retry."
        : "Could not delete the credential. Check credential write access and retry.";
  }
}
