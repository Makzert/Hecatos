import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createProvider,
  defaultProviderAuthContext,
  getSupportedThinkingLevels,
  type Api,
  type AssistantMessageEventStream,
  type AuthContext,
  type AuthResult,
  type Context,
  type CredentialStore,
  type KnownApi,
  type Model,
  type ModelThinkingLevel,
  type MutableModels,
  type Provider,
  type ProviderHeaders,
  type ProviderStreams,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { builtinModels, builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleInteractionsApi } from "@earendil-works/pi-ai/api/google-interactions.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { piMessagesApi } from "@earendil-works/pi-ai/api/pi-messages.lazy";
import { FileCredentialStore } from "./credentials/file-store.ts";

export * from "./credentials/index.ts";

export interface LlmStreamOptions {
  reasoning?: ThinkingLevel;
  signal?: AbortSignal;
  apiKey?: string;
  sessionId?: string;
  headers?: ProviderHeaders;
  maxTokens?: number;
  temperature?: number;
}

export type LlmStreamFn = (
  model: Model<Api>,
  context: Context,
  options?: LlmStreamOptions,
) => AssistantMessageEventStream;

export interface LlmProvider {
  getModel(provider: string, id: string): Model<Api> | undefined;
  listModels(provider?: string): readonly Model<Api>[];
  listAvailableModels(provider?: string): Promise<readonly Model<Api>[]>;
  checkAuth(providerId: string): Promise<boolean>;
  getAuth(modelOrProvider: Model<Api> | string): Promise<AuthResult | undefined>;
  getSupportedThinkingLevels(model: Model<Api>): readonly ModelThinkingLevel[];
  stream(model: Model<Api>, context: Context, options?: LlmStreamOptions): AssistantMessageEventStream;
}

const LAZY_APIS: Record<KnownApi, () => ProviderStreams> = {
  "anthropic-messages": anthropicMessagesApi,
  "azure-openai-responses": azureOpenAIResponsesApi,
  "bedrock-converse-stream": bedrockConverseStreamApi,
  "google-generative-ai": googleGenerativeAIApi,
  "google-interactions": googleInteractionsApi,
  "google-vertex": googleVertexApi,
  "mistral-conversations": mistralConversationsApi,
  "openai-codex-responses": openAICodexResponsesApi,
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "pi-messages": piMessagesApi,
};

export const SUPPORTED_CUSTOM_APIS: readonly KnownApi[] = Object.keys(LAZY_APIS) as KnownApi[];

function resolveLazyApi(api: Api): ProviderStreams {
  const factory = (LAZY_APIS as Partial<Record<Api, () => ProviderStreams>>)[api];
  if (!factory) {
    throw new Error(`Unsupported LLM API "${String(api)}"`);
  }
  return factory();
}

function buildApiMap(apis: Iterable<Api>): Partial<Record<Api, ProviderStreams>> {
  const map: Partial<Record<Api, ProviderStreams>> = {};
  for (const api of apis) {
    if (api && !map[api] && (LAZY_APIS as Partial<Record<Api, () => ProviderStreams>>)[api]) {
      map[api] = resolveLazyApi(api);
    }
  }
  return map;
}

interface CustomModelConfig {
  id: string;
  name?: string;
  api?: Api;
  baseUrl?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
  headers?: ProviderHeaders;
  compat?: Record<string, any>;
  thinkingLevelMap?: Record<string, any>;
}

interface CustomProviderConfig {
  name?: string;
  api?: Api;
  baseUrl?: string;
  apiKey?: string;
  headers?: ProviderHeaders;
  models?: CustomModelConfig[];
  modelOverrides?: Record<string, Partial<CustomModelConfig>>;
}

function resolveConfiguredApiKey(raw: string | undefined, envLookup: (name: string) => Promise<string | undefined>): Promise<string | undefined> {
  if (!raw || typeof raw !== "string") return Promise.resolve(undefined);
  const trimmed = raw.trim();
  if (!trimmed) return Promise.resolve(undefined);
  if (/^[A-Z_][A-Z0-9_]*$/.test(trimmed)) {
    return envLookup(trimmed).then((val) => (val && val.trim() ? val.trim() : undefined));
  }
  return Promise.resolve(trimmed);
}

function stringHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

interface BuiltinCapEntry {
  api: Api;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: Record<string, any>;
}

interface BuiltinCapIndex {
  byKeyAndApi: Map<string, BuiltinCapEntry>;
  byKeyAny: Map<string, BuiltinCapEntry>;
}

let builtinCapIndex: BuiltinCapIndex | undefined;

function getBuiltinCapIndex(): BuiltinCapIndex {
  if (builtinCapIndex) return builtinCapIndex;
  const byKeyAndApi = new Map<string, BuiltinCapEntry>();
  const byKeyAny = new Map<string, BuiltinCapEntry>();

  const register = (key: string, entry: BuiltinCapEntry): void => {
    if (!key) return;
    const apiKey = `${key}\0${entry.api}`;
    const existingApi = byKeyAndApi.get(apiKey);
    if (!existingApi || (!existingApi.reasoning && entry.reasoning)) {
      byKeyAndApi.set(apiKey, entry);
    }
    const existingAny = byKeyAny.get(key);
    if (!existingAny || (!existingAny.reasoning && entry.reasoning)) {
      byKeyAny.set(key, entry);
    }
  };

  for (const provider of builtinProviders()) {
    for (const model of provider.getModels()) {
      const entry: BuiltinCapEntry = {
        api: model.api,
        reasoning: Boolean(model.reasoning),
        input: Array.isArray(model.input) && model.input.length > 0 ? [...model.input] : ["text"],
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        ...((model as any).thinkingLevelMap ? { thinkingLevelMap: { ...(model as any).thinkingLevelMap } } : {}),
      };
      const exactKey = model.id.trim().toLowerCase();
      register(exactKey, entry);
      const slashIdx = exactKey.lastIndexOf("/");
      if (slashIdx >= 0 && slashIdx + 1 < exactKey.length) {
        register(exactKey.slice(slashIdx + 1), entry);
      }
    }
  }

  builtinCapIndex = { byKeyAndApi, byKeyAny };
  return builtinCapIndex;
}

function lookupBuiltinModelCapabilities(modelId: string, api: Api): BuiltinCapEntry | undefined {
  if (typeof modelId !== "string") return undefined;
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return undefined;
  const index = getBuiltinCapIndex();
  const slashIdx = normalized.lastIndexOf("/");
  const suffix = slashIdx >= 0 && slashIdx + 1 < normalized.length ? normalized.slice(slashIdx + 1) : "";

  return (
    index.byKeyAndApi.get(`${normalized}\0${api}`) ??
    (suffix ? index.byKeyAndApi.get(`${suffix}\0${api}`) : undefined) ??
    index.byKeyAny.get(normalized) ??
    (suffix ? index.byKeyAny.get(suffix) : undefined)
  );
}

function normalizeCustomModel(providerId: string, providerCfg: CustomProviderConfig, item: CustomModelConfig): Model<Api> {
  const api = (item.api ?? providerCfg.api ?? "openai-completions") as Api;
  const baseUrl = item.baseUrl ?? providerCfg.baseUrl ?? "";
  const mergedHeaders =
    providerCfg.headers || item.headers
      ? { ...(stringHeaders(providerCfg.headers) ?? {}), ...(stringHeaders(item.headers) ?? {}) }
      : undefined;
  const headers = mergedHeaders && Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined;
  const inferred = lookupBuiltinModelCapabilities(item.id, api);
  const reasoning = item.reasoning !== undefined ? Boolean(item.reasoning) : Boolean(inferred?.reasoning);
  const input: ("text" | "image")[] =
    Array.isArray(item.input) && item.input.length > 0
      ? [...item.input]
      : inferred && inferred.input.length > 0
        ? [...inferred.input]
        : ["text"];
  const contextWindow =
    Number.isFinite(item.contextWindow) && Number(item.contextWindow) > 0
      ? Number(item.contextWindow)
      : inferred && Number.isFinite(inferred.contextWindow) && inferred.contextWindow > 0
        ? inferred.contextWindow
        : 128_000;
  const maxTokens =
    Number.isFinite(item.maxTokens) && Number(item.maxTokens) > 0
      ? Number(item.maxTokens)
      : inferred && Number.isFinite(inferred.maxTokens) && inferred.maxTokens > 0
        ? inferred.maxTokens
        : 16_384;
  const thinkingLevelMap = item.thinkingLevelMap
    ? item.thinkingLevelMap
    : reasoning && inferred && inferred.api === api && inferred.thinkingLevelMap
      ? { ...inferred.thinkingLevelMap }
      : undefined;

  return {
    id: item.id,
    name: item.name ?? item.id,
    api,
    provider: providerId,
    baseUrl,
    reasoning,
    input,
    cost: item.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
    ...(headers ? { headers } : {}),
    ...(item.compat ? { compat: item.compat as any } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap: thinkingLevelMap as any } : {}),
  };
}

function applyProviderOverlay(models: MutableModels, providerId: string, cfg: CustomProviderConfig): void {
  const existing = models.getProvider(providerId);
  if (existing) {
    const overrides = cfg.modelOverrides ?? {};
    const existingModels = existing.getModels().map((m) => {
      const ov = overrides[m.id];
      const mergedHeaders = (cfg.headers || ov?.headers)
        ? { ...(m.headers ?? {}), ...(cfg.headers ?? {}), ...(ov?.headers ?? {}) }
        : m.headers;
      return {
        ...m,
        ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
        ...(ov ? ov : {}),
        ...(mergedHeaders ? { headers: mergedHeaders } : {}),
      } as Model<Api>;
    });
    const extraModels = (cfg.models ?? []).map((item) => normalizeCustomModel(providerId, {
      ...cfg,
      api: cfg.api ?? existing.getModels()[0]?.api,
      baseUrl: cfg.baseUrl ?? existing.baseUrl,
    }, item));
    const mergedById = new Map<string, Model<Api>>();
    for (const m of existingModels) mergedById.set(m.id, m);
    for (const m of extraModels) mergedById.set(m.id, m);
    const mergedList = [...mergedById.values()];
    const mergedHeaders = (existing.headers || cfg.headers)
      ? { ...(existing.headers ?? {}), ...(cfg.headers ?? {}) }
      : undefined;
    const baseAuth = existing.auth;
    const wrapped: Provider<Api> = {
      id: existing.id,
      name: cfg.name ?? existing.name,
      baseUrl: cfg.baseUrl ?? existing.baseUrl,
      ...(mergedHeaders ? { headers: mergedHeaders } : {}),
      auth: cfg.apiKey
        ? {
            ...baseAuth,
            apiKey: {
              name: baseAuth.apiKey?.name ?? `${providerId} API key`,
              resolve: async (req) => {
                if (req.credential?.type === "api_key" && req.credential.key) {
                  return { auth: { apiKey: req.credential.key }, source: "auth.json" };
                }
                const fromCfg = await resolveConfiguredApiKey(cfg.apiKey, req.ctx.env);
                if (fromCfg) return { auth: { apiKey: fromCfg }, source: "models.json" };
                return baseAuth.apiKey?.resolve(req);
              },
            },
          }
        : baseAuth,
      getModels: () => mergedList,
      refreshModels: existing.refreshModels ? existing.refreshModels.bind(existing) : undefined,
      filterModels: existing.filterModels ? existing.filterModels.bind(existing) : undefined,
      stream: existing.stream.bind(existing),
      streamSimple: existing.streamSimple.bind(existing),
      fetchDeferred: existing.fetchDeferred ? existing.fetchDeferred.bind(existing) : undefined,
      cancelDeferred: existing.cancelDeferred ? existing.cancelDeferred.bind(existing) : undefined,
    };
    models.setProvider(wrapped);
    return;
  }

  const normalizedModels = (cfg.models ?? []).map((item) => normalizeCustomModel(providerId, cfg, item));
  const apis = new Set<Api>();
  if (cfg.api) apis.add(cfg.api);
  for (const m of normalizedModels) apis.add(m.api);
  if (apis.size === 0) apis.add("openai-completions");

  const customProvider = createProvider({
    id: providerId,
    name: cfg.name ?? providerId,
    baseUrl: cfg.baseUrl,
    headers: cfg.headers,
    models: normalizedModels,
    api: buildApiMap(apis),
    auth: {
      apiKey: {
        name: `${cfg.name ?? providerId} API key`,
        resolve: async (req) => {
          if (req.credential?.type === "api_key" && req.credential.key) {
            return { auth: { apiKey: req.credential.key }, source: "auth.json" };
          }
          const fromCfg = await resolveConfiguredApiKey(cfg.apiKey, req.ctx.env);
          if (fromCfg) return { auth: { apiKey: fromCfg }, source: "models.json" };
          return undefined;
        },
      },
    },
  });
  models.setProvider(customProvider);
}

export interface PiAiLlmProviderOptions {
  agentDir?: string;
  authPath?: string;
  modelsPath?: string | null;
  credentials?: CredentialStore;
  authContext?: AuthContext;
  extraModels?: readonly Model<Api>[];
  streamOverride?: LlmStreamFn;
}

export class PiAiLlmProvider implements LlmProvider {
  private readonly extraByKey = new Map<string, Model<Api>>();
  private streamOverride?: LlmStreamFn;

  constructor(
    readonly models: MutableModels,
    extraModels: readonly Model<Api>[] = [],
    streamOverride?: LlmStreamFn,
  ) {
    for (const m of extraModels) {
      this.extraByKey.set(`${m.provider}/${m.id}`, m);
    }
    this.streamOverride = streamOverride;
  }

  setStreamOverride(fn: LlmStreamFn | undefined): void {
    this.streamOverride = fn;
  }

  registerModel(model: Model<Api>): void {
    this.extraByKey.set(`${model.provider}/${model.id}`, model);
  }

  getModel(provider: string, id: string): Model<Api> | undefined {
    return this.extraByKey.get(`${provider}/${id}`) ?? this.models.getModel(provider, id);
  }

  listModels(provider?: string): readonly Model<Api>[] {
    const out = new Map<string, Model<Api>>();
    for (const m of this.models.getModels(provider)) {
      out.set(`${m.provider}/${m.id}`, m);
    }
    for (const m of this.extraByKey.values()) {
      if (!provider || m.provider === provider) {
        out.set(`${m.provider}/${m.id}`, m);
      }
    }
    return [...out.values()];
  }

  async listAvailableModels(provider?: string): Promise<readonly Model<Api>[]> {
    const out = new Map<string, Model<Api>>();
    for (const m of await this.models.getAvailable(provider)) {
      out.set(`${m.provider}/${m.id}`, m);
    }
    for (const m of this.extraByKey.values()) {
      if (!provider || m.provider === provider) {
        out.set(`${m.provider}/${m.id}`, m);
      }
    }
    return [...out.values()];
  }

  async checkAuth(providerId: string): Promise<boolean> {
    if ([...this.extraByKey.values()].some((m) => m.provider === providerId)) {
      return true;
    }
    return Boolean(await this.models.checkAuth(providerId));
  }

  async getAuth(modelOrProvider: Model<Api> | string): Promise<AuthResult | undefined> {
    if (typeof modelOrProvider === "string") {
      return this.models.getAuth(modelOrProvider);
    }
    return this.models.getAuth(modelOrProvider);
  }

  getSupportedThinkingLevels(model: Model<Api>): readonly ModelThinkingLevel[] {
    return getSupportedThinkingLevels(model);
  }

  stream(model: Model<Api>, context: Context, options?: LlmStreamOptions): AssistantMessageEventStream {
    if (this.streamOverride) {
      return this.streamOverride(model, context, options);
    }
    return this.models.streamSimple(model, context, {
      reasoning: options?.reasoning,
      signal: options?.signal,
      apiKey: options?.apiKey,
      sessionId: options?.sessionId,
      headers: options?.headers,
      maxTokens: options?.maxTokens,
      temperature: options?.temperature,
    });
  }
}

export async function createPiAiLlmProvider(options: PiAiLlmProviderOptions = {}): Promise<PiAiLlmProvider> {
  const agentDir = options.agentDir ?? join(homedir(), ".pi", "agent");
  const authPath = options.authPath ?? join(agentDir, "auth.json");
  const modelsPath = options.modelsPath === undefined ? join(agentDir, "models.json") : options.modelsPath;
  const credentials = options.credentials ?? new FileCredentialStore(authPath);
  const authContext = options.authContext ?? defaultProviderAuthContext();

  const models = builtinModels({ credentials, authContext });

  if (modelsPath) {
    try {
      const raw = await readFile(modelsPath, "utf8");
      const parsed = JSON.parse(raw);
      const providers = parsed?.providers;
      if (providers && typeof providers === "object" && !Array.isArray(providers)) {
        for (const [providerId, cfg] of Object.entries(providers)) {
          if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) {
            applyProviderOverlay(models, providerId, cfg as CustomProviderConfig);
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
    }
  }

  return new PiAiLlmProvider(models, options.extraModels, options.streamOverride);
}

/** Deterministic in-memory LlmProvider for unit and integration tests. */
export function createStubLlmProvider(
  models: readonly Model<Api>[],
  streamFn: LlmStreamFn,
): PiAiLlmProvider {
  const empty = builtinModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
  empty.clearProviders();
  return new PiAiLlmProvider(empty, models, streamFn);
}
