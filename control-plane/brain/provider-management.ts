import type { KnownApi } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { LeaderActivationUnavailableError } from "./host-mcp-sync.ts";
import { SUPPORTED_CUSTOM_APIS } from "./llm-provider.ts";
import { StageCommitUnavailableError } from "./stage-store.ts";

export interface BuiltinProviderManagementInfo {
  providerId: string;
  apiKeySupported: boolean;
  oauthSupported: boolean;
}

export interface CustomProviderModelInput {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
}

export interface CustomProviderInput {
  providerId: string;
  name?: string;
  api: KnownApi;
  baseUrl: string;
  models: CustomProviderModelInput[];
  apiKey?: string;
}

export interface CustomProviderDiscoveryDirectInput {
  api: KnownApi;
  baseUrl: string;
  apiKey?: string;
}

export interface CustomProviderDiscoveryByIdInput {
  providerId: string;
}

export type CustomProviderDiscoveryInput =
  | CustomProviderDiscoveryDirectInput
  | CustomProviderDiscoveryByIdInput;

export interface CustomProviderDiscoveryResult {
  models: CustomProviderModelInput[];
  truncated?: boolean;
}

export interface CustomProviderSummary {
  providerId: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  models: CustomProviderModelInput[];
}

export const MAX_CUSTOM_MODELS = 200;
export const MAX_DISCOVERY_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DISCOVERY_TIMEOUT_MS = 10_000;
export const MIN_CONTEXT_WINDOW = 1024;
export const MAX_CONTEXT_WINDOW = 10_000_000;
export const MIN_MAX_TOKENS = 256;
export const MAX_MAX_TOKENS = 1_000_000;

export function isValidContextWindow(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_CONTEXT_WINDOW &&
    value <= MAX_CONTEXT_WINDOW
  );
}

export function isValidMaxTokens(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_MAX_TOKENS &&
    value <= MAX_MAX_TOKENS
  );
}

const FORBIDDEN_PROVIDER_IDS = new Set(["__proto__", "constructor", "prototype"]);
const SUPPORTED_CUSTOM_API_SET = new Set<string>(SUPPORTED_CUSTOM_APIS);
const UNSUPPORTED_DISCOVERY_APIS = new Set<string>(["bedrock-converse-stream", "google-vertex"]);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const PROVIDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const BUILTIN_PROVIDER_INFO: readonly BuiltinProviderManagementInfo[] = builtinProviders().map((provider) => ({
  providerId: provider.id,
  apiKeySupported: Boolean(provider.auth.apiKey?.login),
  oauthSupported: Boolean(provider.auth.oauth),
}));

export function listBuiltinProviderManagementInfo(): readonly BuiltinProviderManagementInfo[] {
  return BUILTIN_PROVIDER_INFO;
}

export function listSupportedCustomApis(): readonly KnownApi[] {
  return SUPPORTED_CUSTOM_APIS;
}

export function getBuiltinProviderManagementInfo(providerId: string): BuiltinProviderManagementInfo | undefined {
  return BUILTIN_PROVIDER_INFO.find((provider) => provider.providerId === providerId);
}

export function isValidProviderId(providerId: string): boolean {
  return PROVIDER_ID_RE.test(providerId) && !FORBIDDEN_PROVIDER_IDS.has(providerId);
}

export interface ProviderRouteHost {
  providerStatus?(): Promise<unknown>;
  setProviderApiKey?(providerId: string, apiKey: string): Promise<void>;
  deleteProviderCredential?(providerId: string): Promise<"deleted" | "missing" | "wrong_type">;
  saveCustomProvider?(input: CustomProviderInput, signal?: AbortSignal): Promise<CustomProviderDiscoveryResult | void>;
  deleteCustomProvider?(providerId: string): Promise<"deleted" | "missing">;
  discoverCustomProviderModels?(input: CustomProviderDiscoveryInput, signal?: AbortSignal): Promise<CustomProviderDiscoveryResult>;
  refreshCustomProviderModels?(providerId: string, signal?: AbortSignal): Promise<CustomProviderDiscoveryResult>;
}

export interface ProviderRouteResult {
  status: number;
  body: unknown;
}

export function validateBaseUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password || !parsed.hostname) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

export function buildDiscoveryModelsUrl(api: string, baseUrl: string): string {
  const url = new URL(baseUrl);
  url.hash = "";
  const path = url.pathname.replace(/\/+$/, "");
  if (api === "anthropic-messages") {
    if (!path.endsWith("/models")) {
      url.pathname = path === "/v1" || path.endsWith("/v1") ? `${path}/models` : `${path}/v1/models`;
    }
  } else if (!path.endsWith("/models")) {
    url.pathname = `${path}/models`;
  }
  return url.toString();
}

function isAbortOrTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declaredLen = response.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error("provider_models_response_too_large");
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("provider_models_response_too_large");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("provider_models_response_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function parseDiscoveredModels(api: string, payload: unknown): CustomProviderDiscoveryResult {
  const isGoogle = api === "google-generative-ai" || api === "google-interactions";
  let rawItems: unknown[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.data)) {
      rawItems = record.data;
    } else if (Array.isArray(record.models)) {
      rawItems = record.models;
    }
  }

  const seen = new Set<string>();
  const models: CustomProviderModelInput[] = [];
  let truncated = false;

  for (const item of rawItems) {
    let rawId: unknown;
    let rawName: unknown;
    let discoveredReasoning: boolean | undefined;
    let discoveredInput: ("text" | "image")[] | undefined;
    let discoveredContextWindow: number | undefined;
    let discoveredMaxTokens: number | undefined;
    if (typeof item === "string") {
      rawId = item;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      if (isGoogle) {
        rawId = typeof rec.name === "string" ? rec.name : rec.id;
        rawName = rec.displayName ?? rec.display_name;
      } else {
        rawId = rec.id ?? rec.model ?? rec.name;
        rawName = rec.display_name ?? rec.displayName ?? rec.name;
      }
      if (
        rec.reasoning === true ||
        (Array.isArray(rec.supported_parameters) &&
          rec.supported_parameters.some((param) => param === "reasoning" || param === "include_reasoning"))
      ) {
        discoveredReasoning = true;
      }
      const arch = rec.architecture && typeof rec.architecture === "object" && !Array.isArray(rec.architecture)
        ? (rec.architecture as Record<string, unknown>)
        : undefined;
      if (
        (Array.isArray(rec.input) && rec.input.includes("image")) ||
        (arch && Array.isArray(arch.input_modalities) && arch.input_modalities.includes("image"))
      ) {
        discoveredInput = ["text", "image"];
      }
      const topProvider =
        rec.top_provider && typeof rec.top_provider === "object" && !Array.isArray(rec.top_provider)
          ? (rec.top_provider as Record<string, unknown>)
          : undefined;
      for (const candidate of [
        rec.context_length,
        rec.context_window,
        rec.inputTokenLimit,
        topProvider?.context_length,
      ]) {
        if (isValidContextWindow(candidate)) {
          discoveredContextWindow = candidate;
          break;
        }
      }
      for (const candidate of [
        rec.max_completion_tokens,
        rec.max_output_tokens,
        rec.outputTokenLimit,
        topProvider?.max_completion_tokens,
      ]) {
        if (isValidMaxTokens(candidate)) {
          discoveredMaxTokens = candidate;
          break;
        }
      }
      if (
        discoveredContextWindow !== undefined &&
        discoveredMaxTokens !== undefined &&
        discoveredMaxTokens > discoveredContextWindow
      ) {
        discoveredMaxTokens = undefined;
      }
    } else {
      continue;
    }
    if (typeof rawId !== "string") continue;
    let candidateId = rawId.trim();
    if (isGoogle && candidateId.startsWith("models/")) {
      candidateId = candidateId.slice("models/".length).trim();
    }
    if (
      !candidateId ||
      candidateId.length > 256 ||
      CONTROL_CHAR_RE.test(candidateId) ||
      FORBIDDEN_PROVIDER_IDS.has(candidateId) ||
      seen.has(candidateId)
    ) {
      continue;
    }
    if (models.length >= MAX_CUSTOM_MODELS) {
      truncated = true;
      break;
    }
    seen.add(candidateId);
    let name: string | undefined;
    if (typeof rawName === "string") {
      const trimmedName = rawName.trim();
      if (
        trimmedName &&
        trimmedName !== candidateId &&
        trimmedName.length <= 256 &&
        !CONTROL_CHAR_RE.test(trimmedName)
      ) {
        name = trimmedName;
      }
    }
    models.push({
      id: candidateId,
      ...(name ? { name } : {}),
      ...(discoveredReasoning !== undefined ? { reasoning: discoveredReasoning } : {}),
      ...(discoveredInput ? { input: discoveredInput } : {}),
      ...(discoveredContextWindow !== undefined ? { contextWindow: discoveredContextWindow } : {}),
      ...(discoveredMaxTokens !== undefined ? { maxTokens: discoveredMaxTokens } : {}),
    });
  }

  if (models.length === 0) {
    throw new Error("provider_models_empty");
  }
  return truncated ? { models, truncated: true } : { models };
}

export async function discoverProviderModels(input: {
  api: string;
  baseUrl: string;
  apiKey?: string;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<CustomProviderDiscoveryResult> {
  const api = typeof input.api === "string" ? input.api.trim() : "";
  if (!SUPPORTED_CUSTOM_API_SET.has(api)) {
    throw new Error("unsupported_api");
  }
  if (UNSUPPORTED_DISCOVERY_APIS.has(api)) {
    throw new Error("provider_models_not_supported");
  }
  const baseUrl = validateBaseUrl(input.baseUrl);
  if (!baseUrl) {
    throw new Error("invalid_base_url");
  }
  const endpoint = buildDiscoveryModelsUrl(api, baseUrl);
  const headers: Record<string, string> = { accept: "application/json" };
  const trimmedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (api === "anthropic-messages") {
    headers["anthropic-version"] = "2023-06-01";
    if (trimmedKey) headers["x-api-key"] = trimmedKey;
  } else if (api === "google-generative-ai" || api === "google-interactions") {
    if (trimmedKey) headers["x-goog-api-key"] = trimmedKey;
  } else if (trimmedKey) {
    headers.authorization = `Bearer ${trimmedKey}`;
  }

  const timeoutSignal = AbortSignal.timeout(input.timeoutMs ?? DISCOVERY_TIMEOUT_MS);
  const combinedSignal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const doFetch = input.fetchFn ?? globalThis.fetch;

  let response: Response;
  try {
    response = await doFetch(endpoint, {
      method: "GET",
      headers,
      redirect: "error",
      signal: combinedSignal,
    });
  } catch (error) {
    if (timeoutSignal.aborted || (isAbortOrTimeoutError(error) && !input.signal?.aborted)) {
      throw new Error("provider_models_timeout");
    }
    if (input.signal?.aborted) {
      throw new Error("provider_models_timeout");
    }
    throw new Error("provider_models_fetch_failed");
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new Error("provider_models_unauthorized");
    }
    throw new Error("provider_models_fetch_failed");
  }

  let text: string;
  try {
    text = await readBoundedText(response, MAX_DISCOVERY_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof Error && error.message === "provider_models_response_too_large") {
      throw error;
    }
    if (timeoutSignal.aborted || input.signal?.aborted || isAbortOrTimeoutError(error)) {
      throw new Error("provider_models_timeout");
    }
    throw new Error("provider_models_fetch_failed");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("provider_models_fetch_failed");
  }
  return parseDiscoveredModels(api, parsed);
}

function validateCustomModels(raw: unknown): CustomProviderModelInput[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CUSTOM_MODELS) return undefined;
  const seen = new Set<string>();
  const out: CustomProviderModelInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const rawId = (item as Record<string, unknown>).id;
    if (typeof rawId !== "string") return undefined;
    const id = rawId.trim();
    if (!id || id.length > 256 || CONTROL_CHAR_RE.test(id) || FORBIDDEN_PROVIDER_IDS.has(id) || seen.has(id)) {
      return undefined;
    }
    seen.add(id);
    const rawName = (item as Record<string, unknown>).name;
    let name: string | undefined;
    if (rawName !== undefined) {
      if (typeof rawName !== "string") return undefined;
      const trimmedName = rawName.trim();
      if (trimmedName.length > 256 || CONTROL_CHAR_RE.test(trimmedName)) return undefined;
      if (trimmedName) name = trimmedName;
    }
    const rawReasoning = (item as Record<string, unknown>).reasoning;
    let reasoning: boolean | undefined;
    if (rawReasoning !== undefined) {
      if (typeof rawReasoning !== "boolean") return undefined;
      reasoning = rawReasoning;
    }
    const rawInput = (item as Record<string, unknown>).input;
    let input: ("text" | "image")[] | undefined;
    if (rawInput !== undefined) {
      if (!Array.isArray(rawInput) || rawInput.length === 0 || rawInput.length > 8) return undefined;
      const deduped: ("text" | "image")[] = [];
      for (const modality of rawInput) {
        if (modality !== "text" && modality !== "image") return undefined;
        if (!deduped.includes(modality)) deduped.push(modality);
      }
      input = deduped;
    }
    const rawContextWindow = (item as Record<string, unknown>).contextWindow;
    let contextWindow: number | undefined;
    if (rawContextWindow !== undefined) {
      if (!isValidContextWindow(rawContextWindow)) return undefined;
      contextWindow = rawContextWindow;
    }
    const rawMaxTokens = (item as Record<string, unknown>).maxTokens;
    let maxTokens: number | undefined;
    if (rawMaxTokens !== undefined) {
      if (!isValidMaxTokens(rawMaxTokens)) return undefined;
      maxTokens = rawMaxTokens;
    }
    if (contextWindow !== undefined && maxTokens !== undefined && maxTokens > contextWindow) {
      return undefined;
    }
    out.push({
      id,
      ...(name ? { name } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(input ? { input } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    });
  }
  return out;
}

function parseOptionalApiKey(body: Record<string, unknown>): { ok: true; apiKey?: string } | { ok: false } {
  if (body.apiKey === undefined) return { ok: true };
  if (typeof body.apiKey !== "string") return { ok: false };
  const rawApiKey = body.apiKey;
  const trimmedKey = rawApiKey.trim();
  if (rawApiKey.length > 16_384 || (trimmedKey && CONTROL_CHAR_RE.test(trimmedKey))) {
    return { ok: false };
  }
  return trimmedKey ? { ok: true, apiKey: trimmedKey } : { ok: true };
}

export async function dispatchProviderRoute(
  method: string,
  pathname: string,
  host: ProviderRouteHost,
  body: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<ProviderRouteResult | undefined> {
  if (method === "GET" && pathname === "/providers") {
    if (!host.providerStatus) return { status: 501, body: { error: "providers_unsupported" } };
    try {
      return { status: 200, body: await host.providerStatus() };
    } catch (error) {
      if (
        error instanceof LeaderActivationUnavailableError ||
        (error instanceof StageCommitUnavailableError && error.stageId === "leadership")
      ) {
        return { status: 503, body: { error: "leader_not_ready" } };
      }
      return { status: 503, body: { error: "providers_unavailable" } };
    }
  }
  if (
    method !== "POST" ||
    (pathname !== "/providers/set" &&
      pathname !== "/providers/delete" &&
      pathname !== "/providers/custom" &&
      pathname !== "/providers/custom/delete" &&
      pathname !== "/providers/custom/models" &&
      pathname !== "/providers/custom/refresh")
  ) {
    return undefined;
  }

  try {
    if (pathname === "/providers/custom/models") {
      if (!host.discoverCustomProviderModels) {
        return { status: 501, body: { error: "providers_unsupported" } };
      }
      const hasProviderId = body.providerId !== undefined;
      const hasDirectFields = body.api !== undefined || body.baseUrl !== undefined || body.apiKey !== undefined;
      if (hasProviderId && hasDirectFields) {
        return { status: 400, body: { error: "invalid_discovery_request" } };
      }
      if (hasProviderId) {
        const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
        if (!isValidProviderId(providerId)) {
          return { status: 400, body: { error: "invalid_provider_id" } };
        }
        if (getBuiltinProviderManagementInfo(providerId)) {
          return { status: 400, body: { error: "provider_not_supported" } };
        }
        try {
          const discovered = await host.discoverCustomProviderModels({ providerId }, signal);
          return { status: 200, body: discovered };
        } catch (error) {
          return providerWriteError(error);
        }
      }
      const api = typeof body.api === "string" ? body.api.trim() : "";
      if (!SUPPORTED_CUSTOM_API_SET.has(api)) {
        return { status: 400, body: { error: "unsupported_api" } };
      }
      if (UNSUPPORTED_DISCOVERY_APIS.has(api)) {
        return { status: 400, body: { error: "provider_models_not_supported" } };
      }
      const baseUrl = validateBaseUrl(body.baseUrl);
      if (!baseUrl) {
        return { status: 400, body: { error: "invalid_base_url" } };
      }
      const parsedKey = parseOptionalApiKey(body);
      if (!parsedKey.ok) {
        return { status: 400, body: { error: "invalid_api_key" } };
      }
      if (typeof body.apiKey === "string") body.apiKey = "";
      try {
        const discovered = await host.discoverCustomProviderModels(
          {
            api: api as KnownApi,
            baseUrl,
            ...(parsedKey.apiKey ? { apiKey: parsedKey.apiKey } : {}),
          },
          signal,
        );
        return { status: 200, body: discovered };
      } catch (error) {
        return providerWriteError(error);
      }
    }

    const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
    if (!isValidProviderId(providerId)) {
      return { status: 400, body: { error: "invalid_provider_id" } };
    }

    if (pathname === "/providers/custom/refresh") {
      if (!host.refreshCustomProviderModels) {
        return { status: 501, body: { error: "providers_unsupported" } };
      }
      if (getBuiltinProviderManagementInfo(providerId)) {
        return { status: 400, body: { error: "provider_not_supported" } };
      }
      try {
        const refreshed = await host.refreshCustomProviderModels(providerId, signal);
        return {
          status: 200,
          body: {
            provider: await providerAcknowledgment(host, providerId, null, false, {
              kind: "custom",
              models: refreshed.models,
              modelCount: refreshed.models.length,
            }),
            ...(refreshed.truncated ? { truncated: true } : {}),
          },
        };
      } catch (error) {
        return providerWriteError(error);
      }
    }

    if (pathname === "/providers/custom") {
      if (!host.saveCustomProvider) {
        return { status: 501, body: { error: "providers_unsupported" } };
      }
      if (getBuiltinProviderManagementInfo(providerId)) {
        return { status: 409, body: { error: "provider_id_reserved" } };
      }
      const rawName = body.name;
      let name: string | undefined;
      if (rawName !== undefined) {
        if (typeof rawName !== "string") {
          return { status: 400, body: { error: "invalid_provider_name" } };
        }
        const trimmedName = rawName.trim();
        if (trimmedName.length > 256 || CONTROL_CHAR_RE.test(trimmedName)) {
          return { status: 400, body: { error: "invalid_provider_name" } };
        }
        if (trimmedName) name = trimmedName;
      }
      const api = typeof body.api === "string" ? body.api.trim() : "";
      if (!SUPPORTED_CUSTOM_API_SET.has(api)) {
        return { status: 400, body: { error: "unsupported_api" } };
      }
      const baseUrl = validateBaseUrl(body.baseUrl);
      if (!baseUrl) {
        return { status: 400, body: { error: "invalid_base_url" } };
      }
      let models: CustomProviderModelInput[];
      if (body.models === undefined || (Array.isArray(body.models) && body.models.length === 0)) {
        models = [];
      } else {
        const validated = validateCustomModels(body.models);
        if (!validated) {
          return { status: 400, body: { error: "invalid_models" } };
        }
        models = validated;
      }
      const parsedKey = parseOptionalApiKey(body);
      if (!parsedKey.ok) {
        return { status: 400, body: { error: "invalid_api_key" } };
      }
      const apiKey = parsedKey.apiKey;
      if (typeof body.apiKey === "string") body.apiKey = "";
      try {
        const savedResult = await host.saveCustomProvider(
          {
            providerId,
            ...(name ? { name } : {}),
            api: api as KnownApi,
            baseUrl,
            models,
            ...(apiKey ? { apiKey } : {}),
          },
          signal,
        );
        const finalModels = savedResult?.models ?? models;
        return {
          status: 200,
          body: {
            provider: await providerAcknowledgment(host, providerId, apiKey ? "api_key" : null, Boolean(apiKey), {
              kind: "custom",
              ...(name ? { name } : {}),
              api,
              baseUrl,
              models: finalModels,
              modelCount: finalModels.length,
            }),
            ...(savedResult?.truncated ? { truncated: true } : {}),
          },
        };
      } catch (error) {
        return providerWriteError(error);
      }
    }

    if (pathname === "/providers/custom/delete") {
      if (!host.deleteCustomProvider) return { status: 501, body: { error: "providers_unsupported" } };
      if (getBuiltinProviderManagementInfo(providerId)) {
        return { status: 400, body: { error: "provider_not_supported" } };
      }
      if (body.confirmed !== true) return { status: 400, body: { error: "confirmation_required" } };
      try {
        const deleted = await host.deleteCustomProvider(providerId);
        if (deleted === "missing") {
          return { status: 404, body: { error: "custom_provider_not_found" } };
        }
        return { status: 200, body: { deleted: true, providerId } };
      } catch (error) {
        return providerWriteError(error);
      }
    }

    const providerInfo = getBuiltinProviderManagementInfo(providerId);
    if (providerInfo && !providerInfo.apiKeySupported) {
      return { status: 400, body: { error: "provider_not_supported" } };
    }
    if (pathname === "/providers/set") {
      if (!host.setProviderApiKey) {
        return { status: 501, body: { error: "providers_unsupported" } };
      }
      const rawApiKey = typeof body.apiKey === "string" ? body.apiKey : "";
      const apiKey = rawApiKey.trim();
      if (!apiKey || rawApiKey.length > 16_384 || CONTROL_CHAR_RE.test(apiKey)) {
        return { status: 400, body: { error: "invalid_api_key" } };
      }
      body.apiKey = "";
      try {
        await host.setProviderApiKey(providerId, apiKey);
        return { status: 200, body: { provider: await providerAcknowledgment(host, providerId, "api_key", true) } };
      } catch (error) {
        return providerWriteError(error);
      }
    }
    if (!host.deleteProviderCredential) return { status: 501, body: { error: "providers_unsupported" } };
    if (body.confirmed !== true) return { status: 400, body: { error: "confirmation_required" } };
    try {
      const deleteResult = await host.deleteProviderCredential(providerId);
      if (deleteResult === "wrong_type") {
        return { status: 409, body: { error: "provider_credentials_oauth_delete_unsupported" } };
      }
      if (deleteResult === "missing") {
        return { status: 404, body: { error: "provider_credential_not_found" } };
      }
      return { status: 200, body: { provider: await providerAcknowledgment(host, providerId, null, false) } };
    } catch (error) {
      return providerWriteError(error);
    }
  } finally {
    if (typeof body.apiKey === "string") body.apiKey = "";
  }
}

async function providerAcknowledgment(
  host: ProviderRouteHost,
  providerId: string,
  credentialType: "api_key" | "oauth" | null,
  configured: boolean,
  fallbackExtra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  try {
    const result = await host.providerStatus?.() as { providers?: Array<Record<string, unknown>> } | undefined;
    const provider = result?.providers?.find((item) => item.providerId === providerId);
    if (provider) return provider;
  } catch {
    // The mutation has committed. The client can refresh status separately.
  }
  return {
    providerId,
    kind: getBuiltinProviderManagementInfo(providerId) ? "builtin" : "custom",
    credentialType,
    configured,
    writable: true,
    modelCount: 0,
    ...fallbackExtra,
  };
}

function providerWriteError(error: unknown): ProviderRouteResult {
  if (error instanceof LeaderActivationUnavailableError) {
    return { status: 503, body: { error: "leader_not_ready" } };
  }
  if (error instanceof StageCommitUnavailableError) {
    return {
      status: 503,
      body: { error: error.stageId === "leadership" ? "leader_not_ready" : "providers_unavailable" },
    };
  }
  const code = error instanceof Error ? error.message : "provider_operation_failed";
  const safeErrors = new Set([
    "provider_not_supported",
    "provider_id_reserved",
    "custom_providers_local_only",
    "custom_provider_not_found",
    "custom_provider_changed",
    "models_config_corrupt",
    "unsupported_api",
    "invalid_base_url",
    "invalid_discovery_request",
    "provider_models_not_supported",
    "provider_models_empty",
    "provider_models_unauthorized",
    "provider_models_fetch_failed",
    "provider_models_response_too_large",
    "provider_models_timeout",
    "provider_credentials_cluster_key_required",
    "provider_credentials_cluster_capability_required",
    "provider_credentials_not_managed",
    "provider_credentials_oauth_present",
  ]);
  const badRequest =
    code === "provider_not_supported" ||
    code === "unsupported_api" ||
    code === "invalid_base_url" ||
    code === "invalid_discovery_request" ||
    code === "provider_models_not_supported";
  const conflict =
    code === "provider_id_reserved" ||
    code === "custom_providers_local_only" ||
    code === "custom_provider_changed" ||
    code === "models_config_corrupt" ||
    code === "provider_credentials_cluster_key_required" ||
    code === "provider_credentials_cluster_capability_required" ||
    code === "provider_credentials_not_managed" ||
    code === "provider_credentials_oauth_present";
  const badGateway =
    code === "provider_models_unauthorized" ||
    code === "provider_models_fetch_failed" ||
    code === "provider_models_response_too_large";
  const status =
    code === "custom_provider_not_found"
      ? 404
      : code === "provider_models_empty"
        ? 422
        : code === "provider_models_timeout"
          ? 504
          : badGateway
            ? 502
            : conflict
              ? 409
              : badRequest
                ? 400
                : 500;
  return {
    status,
    body: {
      error: safeErrors.has(code) ? code : "provider_operation_failed",
      ...(code === "provider_credentials_cluster_key_required"
        ? { message: "Provider credentials are read-only. Configure HECATOS_CREDENTIALS_KEY on every Brain node to enable writes." }
        : code === "provider_credentials_cluster_capability_required"
          ? { message: "Provider credentials are read-only until every Brain node supports credentials-registry-v1." }
          : code === "custom_providers_local_only"
            ? { message: "Custom providers can only be managed on a local single-node Brain host." }
            : {}),
    },
  };
}

export function isProviderLeaderRoute(method: string | undefined, pathname: string): boolean {
  return (pathname === "/providers" && method === "GET") ||
    ((pathname === "/providers/set" ||
      pathname === "/providers/delete" ||
      pathname === "/providers/custom" ||
      pathname === "/providers/custom/delete" ||
      pathname === "/providers/custom/models" ||
      pathname === "/providers/custom/refresh") &&
      method === "POST");
}

export function providerForwardOriginHeader(origin: string | string[] | undefined): Record<string, string> {
  return typeof origin === "string" ? { origin } : {};
}
