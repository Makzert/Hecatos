export interface BrainConnectionConfig {
  /** Base URL for Brain Host (defaults to "/api" which Vite proxies to http://127.0.0.1:9080). */
  baseUrl: string;
  token?: string;
  /** Explicitly trusted Brain Host peer origins allowed to receive Bearer tokens during failover. */
  allowedPeerOrigins?: string[];
}

export interface BrainHealth {
  clusterId?: string;
  replicaId?: string;
  executable?: boolean;
  activationId?: string;
  leaderHostUrl?: string;
  peerHostUrls?: string[];
  leadership?: {
    role?: string;
    term?: number;
    index?: number;
    appliedIndex?: number;
  };
}

export interface BrainSessionSummary {
  sessionId: string;
  branchId: string;
  config?: Record<string, any>;
  runtime?: { isStreaming?: boolean; recovering?: boolean };
  summary?: {
    messageCount?: number;
    firstMessage?: string;
    created?: number;
    modified?: number;
    hasPendingQueue?: boolean;
    hasOpenToolCall?: boolean;
    needsContinuation?: boolean;
    hasActiveBgWatcher?: boolean;
    hasActiveHold?: boolean;
  };
}

export interface BrainModelInfo {
  provider: string;
  id: string;
  name: string;
  reasoning?: boolean;
  vision?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export type BrainInputLane = "steer" | "followUp";

export interface BrainInputImage {
  type: "image";
  mimeType: string;
  data: string;
}

export interface BrainInput {
  text: string;
  lane: BrainInputLane;
  images: readonly BrainInputImage[];
}

export class WebInputNotAdmittedError extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

export interface BrainCatalog {
  models?: Record<string, string>;
  modelList: BrainModelInfo[];
  thinkingLevels: Record<string, string[]>;
  defaultModel?: BrainModelInfo | null;
}

export type ProviderCredentialType = "api_key" | "oauth";
export type ProviderCredentialMode = "raft" | "readonly-cluster" | "local-file" | "custom";

export interface BrainProviderPreset {
  providerId: string;
  apiKeySupported: boolean;
  oauthSupported: boolean;
}

export interface CustomProviderModelEntry {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
}

export interface CustomProviderDraftInput {
  providerId: string;
  name?: string;
  api: string;
  baseUrl: string;
  models: CustomProviderModelEntry[];
  apiKey?: string;
}

export interface BrainProviderStatus {
  providerId: string;
  kind?: "builtin" | "custom";
  name?: string;
  api?: string;
  baseUrl?: string;
  models?: CustomProviderModelEntry[];
  credentialType: ProviderCredentialType | null;
  configured: boolean;
  writable: boolean;
  modelCount: number;
}

export interface BrainProviders {
  credentialMode: ProviderCredentialMode | null;
  writable: boolean;
  customProvidersWritable?: boolean;
  providers: BrainProviderStatus[];
  presets?: BrainProviderPreset[];
  supportedApis?: string[];
}

export type BrainNodeUpdateState =
  | "up_to_date"
  | "outdated"
  | "rebuild_required"
  | "ahead_of_controller"
  | "no_local_binary"
  | "unknown";

export interface BrainNodeVersionStatus {
  state: BrainNodeUpdateState;
  nodeVersion: string;
  nodeBuildSeq?: number;
  nodeSha256?: string;
  targetVersion?: string;
  targetBuildSeq?: number;
  targetSha256?: string;
  missingCapabilities: string[];
  localBuildStale: boolean;
  canUpgrade: boolean;
  upgradeBlockedReason?: "local_resources_disabled" | "node_allowlist_mode" | "missing_update_signature";
  unsupportedPlatform?: boolean;
  reason: string;
}

export interface BrainNodeInfo {
  name: string;
  url: string;
  transport?: string;
  approval?: boolean;
  allowInsecureHttp?: boolean;
  online?: boolean;
  error?: string;
  health?: {
    hostname?: string;
    os?: string;
    arch?: string;
    version?: string;
    buildSeq?: number;
    binarySha256?: string;
    capabilities?: string[];
    mode?: string;
    uptime?: number;
    mutationLane?: {
      busy?: boolean;
      draining?: string;
      queueDepth?: number;
      holder?: {
        kind?: string;
        bgId?: string;
        elapsedMs?: number;
        preview?: string;
      };
    };
    runningBgCount?: number;
  };
  versionStatus?: BrainNodeVersionStatus;
}

export interface NodeUpgradeRequest {
  all?: boolean;
  nodes?: string[];
  force?: boolean;
  dryRun?: boolean;
  queueWaitMs?: number;
  stopOnError?: boolean;
}

export interface NodeUpgradeOutcome {
  node: string;
  status: string;
  previousVersion?: string;
  version?: string;
  targetVersion?: string;
  sha256?: string;
  queuedMs?: number;
  updateStatus?: string;
  reason?: string;
  error?: string;
}

export interface NodeUpgradeResponse {
  ok: boolean;
  dryRun: boolean;
  summary: {
    total: number;
    upgraded: number;
    upToDate: number;
    skipped: number;
    failed: number;
    wouldUpgrade?: number;
  };
  results: NodeUpgradeOutcome[];
}

export interface OnboardStatus {
  running: boolean;
  port: number;
  lanIP: string;
  agentDir: string;
  invites: string[];
  invitesCount: number;
  scheme?: "https" | "http";
  spkiPin?: string;
  certSha256?: string;
}

export interface OnboardInviteResult {
  invite: string;
  port: number;
  lanIP: string;
  running: boolean;
  scheme?: "https" | "http";
  spkiPin?: string;
  certSha256?: string;
  installShUrl: string;
  installPs1Url: string;
  curlCommand: string;
  psCommand: string;
}

export type ConnStatus = "connected" | "reconnecting" | "offline" | "unauthorized";

export interface SubscribeCallbacks {
  onStatus: (status: ConnStatus, health?: BrainHealth) => void;
  onEvent: (event: any) => void;
  onAuthError?: (err: WebBrainAuthError) => void;
  onConnectError?: (err: WebBrainConnectError) => void;
  onSessionNotFound?: (sessionId: string, reason: "deleted" | "not_found") => void;
}

export interface SubscribeSessionOptions {
  watchSessions?: boolean;
}

const MAX_LOCATE_PEERS = 16;
const MAX_PEER_SEEDS = 16;
const SSE_BACKOFF_INITIAL_MS = 250;
const SSE_BACKOFF_MAX_MS = 5000;

export interface CustomProviderDiscoveryDirectInput {
  api: string;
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
  models: CustomProviderModelEntry[];
  truncated?: boolean;
}

export class WebBrainHttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message?: string, code?: string) {
    const trimmed = message?.trim();
    super(trimmed || `HTTP ${status}`);
    this.name = "WebBrainHttpError";
    this.status = status;
    this.code = code?.trim() || undefined;
  }
}

/**
 * Non-retryable authentication/authorization failure (HTTP 401 or 403) from Brain Host.
 */
export class WebBrainAuthError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message?: string, code?: string) {
    const trimmed = message?.trim();
    super(trimmed || `Brain authentication failed (HTTP ${status})`);
    this.name = "WebBrainAuthError";
    this.status = status;
    this.code = code?.trim() || undefined;
  }
}

/**
 * Transient leader reachability or browser CORS failure. Keeps `this.name === "Error"`
 * for backwards-compatible string formatting while allowing structured reducer handling.
 */
export class WebBrainConnectError extends Error {
  readonly needsSettings: boolean;

  constructor(message: string, needsSettings = false) {
    super(message);
    this.needsSettings = needsSettings;
  }
}

const CORS_CONNECT_ERROR_MESSAGE =
  "Brain leader is unavailable or blocked by browser CORS policy (check Brain Host URL in Settings or --cors-origin)";
const UNAVAILABLE_CONNECT_ERROR_MESSAGE = "Brain leader is unavailable or recovering";

function isCrossOriginTarget(target: string): boolean {
  if (typeof window === "undefined" || typeof window.location?.origin !== "string") {
    return false;
  }
  try {
    return new URL(target, window.location.origin).origin !== window.location.origin;
  } catch {
    return false;
  }
}

function wrapFetchTypeError(err: unknown, target: string, signal?: AbortSignal): never {
  if (err instanceof TypeError && !signal?.aborted) {
    const crossOrigin = isCrossOriginTarget(target);
    throw new WebBrainConnectError(
      crossOrigin ? CORS_CONNECT_ERROR_MESSAGE : UNAVAILABLE_CONNECT_ERROR_MESSAGE,
      crossOrigin,
    );
  }
  throw err;
}

function isAuthStatus(status: number): boolean {
  return status === 401 || status === 403;
}

async function parseAuthErrorFromResponse(res: Response): Promise<WebBrainAuthError> {
  let parsed: { error?: unknown; message?: unknown } | undefined;
  try {
    const raw = (await res.json()) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw as { error?: unknown; message?: unknown };
    }
  } catch {
    await res.body?.cancel().catch(() => {});
  }
  const code = typeof parsed?.error === "string" ? parsed.error.trim() || undefined : undefined;
  const message =
    (typeof parsed?.message === "string" && parsed.message.trim()) ||
    (typeof parsed?.error === "string" && parsed.error.trim()) ||
    undefined;
  return new WebBrainAuthError(res.status, message, code);
}

/**
 * Validate an absolute Brain peer origin (scheme http/https only, no credentials,
 * no path/query/hash, and no HTTPS->HTTP downgrade when requireHttps is true).
 */
export function normalizePeerOrigin(raw: string, requireHttps: boolean): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (requireHttps && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password || trimmed.includes("@")) return undefined;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash || trimmed.includes("?") || trimmed.includes("#")) {
    return undefined;
  }
  const withoutScheme = trimmed.slice(parsed.protocol.length + 2);
  if (withoutScheme.endsWith("//")) return undefined;
  return parsed.origin;
}

/**
 * Normalize the initial user-configured baseUrl: accepts a safe same-origin
 * relative path (such as Vite proxy "/api") or a validated absolute origin.
 */
export function normalizeInitialBase(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/api";
  if (/^\/(?![/\\])[^\s?#@\\]*$/.test(trimmed)) {
    return trimmed.replace(/\/+$/, "");
  }
  const origin = normalizePeerOrigin(trimmed, false);
  if (origin) return origin;
  return "/api";
}

export class WebBrainClient {
  private baseUrl: string;
  private token?: string;
  private readonly requireHttps: boolean;
  private readonly seeds = new Set<string>();
  private readonly trustedOrigins = new Set<string>();

  constructor(config: BrainConnectionConfig) {
    this.baseUrl = normalizeInitialBase(config.baseUrl);
    this.token = config.token?.trim() || undefined;
    const loc = (globalThis as { location?: { protocol?: string; origin?: string } }).location;
    this.requireHttps = this.baseUrl.startsWith("https://") || ((this.baseUrl === "" || this.baseUrl.startsWith("/")) && loc?.protocol === "https:");
    this.seeds.add(this.baseUrl);
    if (this.baseUrl.startsWith("http://") || this.baseUrl.startsWith("https://")) {
      const ownOrigin = normalizePeerOrigin(this.baseUrl, this.requireHttps);
      if (ownOrigin) this.trustedOrigins.add(ownOrigin);
    } else if (loc?.origin) {
      const sameOrigin = normalizePeerOrigin(loc.origin, this.requireHttps);
      if (sameOrigin) this.trustedOrigins.add(sameOrigin);
    }
    for (const rawPeer of config.allowedPeerOrigins ?? []) {
      if (typeof rawPeer !== "string") continue;
      const norm = normalizePeerOrigin(rawPeer, this.requireHttps);
      if (norm) this.trustedOrigins.add(norm);
    }
  }

  get activeBaseUrl(): string {
    return this.baseUrl;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      ...extra,
    };
  }

  async locate(signal?: AbortSignal): Promise<BrainHealth> {
    const visited = new Set<string>();
    const pending: string[] = [];
    const queued = new Set<string>();
    let authError: WebBrainAuthError | null = null;
    const enqueue = (target: string, front = false) => {
      if (visited.has(target) || queued.has(target)) return;
      queued.add(target);
      if (front) pending.unshift(target);
      else pending.push(target);
    };
    const rememberSeed = (target: string) => {
      if (this.seeds.size < MAX_PEER_SEEDS) this.seeds.add(target);
    };

    enqueue(this.baseUrl);
    for (const seed of this.seeds) enqueue(seed);

    let sawCrossOriginNetworkError = false;
    while (pending.length > 0 && visited.size < MAX_LOCATE_PEERS) {
      signal?.throwIfAborted();
      const target = pending.shift()!;
      if (visited.has(target)) continue;
      visited.add(target);
      try {
        const res = await fetch(`${target}/health`, {
          headers: this.headers(),
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000),
        });
        if (!res.ok) {
          if (isAuthStatus(res.status) && !authError) {
            authError = await parseAuthErrorFromResponse(res);
          } else {
            await res.body?.cancel().catch(() => {});
          }
          continue;
        }
        const health = (await res.json()) as BrainHealth;
        if (typeof health.leaderHostUrl === "string" && health.leaderHostUrl) {
          const norm = normalizePeerOrigin(health.leaderHostUrl, this.requireHttps);
          if (norm && this.trustedOrigins.has(norm)) {
            rememberSeed(norm);
            enqueue(norm, true);
          }
        }
        for (const peer of health.peerHostUrls ?? []) {
          if (typeof peer === "string" && peer) {
            const norm = normalizePeerOrigin(peer, this.requireHttps);
            if (norm && this.trustedOrigins.has(norm)) {
              rememberSeed(norm);
              enqueue(norm);
            }
          }
        }
        if (health.executable && health.activationId) {
          this.baseUrl = target;
          return health;
        }
      } catch (err) {
        signal?.throwIfAborted();
        if (err instanceof TypeError && isCrossOriginTarget(target)) {
          sawCrossOriginNetworkError = true;
        }
        // Try next known peer
      }
    }
    if (authError !== null) {
      throw authError;
    }
    if (sawCrossOriginNetworkError) {
      throw new WebBrainConnectError(CORS_CONNECT_ERROR_MESSAGE, true);
    }
    throw new WebBrainConnectError(UNAVAILABLE_CONNECT_ERROR_MESSAGE, false);
  }

  private async jsonRequest<T>(
    path: string,
    body?: unknown,
    inputAdmission = false,
    signal?: AbortSignal,
    timeoutMs = 15_000,
    method?: "GET" | "POST" | "DELETE",
  ): Promise<T> {
    try {
      await this.locate(signal);
    } catch (error) {
      if (inputAdmission) throw new WebInputNotAdmittedError(error);
      throw error;
    }
    signal?.throwIfAborted();
    const url = `${this.baseUrl}${path}`;
    const resolvedMethod = method ?? (body === undefined ? "GET" : "POST");
    let res: Response;
    try {
      res = await fetch(url, {
        method: resolvedMethod,
        headers: this.headers(body === undefined ? {} : { "Content-Type": "application/json" }),
        redirect: "error",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      wrapFetchTypeError(err, url, signal);
    }
    if (isAuthStatus(res.status)) {
      const error = await parseAuthErrorFromResponse(res);
      if (res.status === 403 && error.code === "managed_local_resource_unsupported") {
        throw new WebBrainHttpError(403, error.message, error.code);
      }
      if (inputAdmission) throw new WebInputNotAdmittedError(error);
      throw error;
    }
    const parsed = await res.json().catch(() => ({}));
    if (!res.ok) {
      const code = typeof (parsed as any)?.error === "string" ? (parsed as any).error.trim() || undefined : undefined;
      const serverMsg =
        (typeof (parsed as any)?.message === "string" && (parsed as any).message.trim()) ||
        code ||
        undefined;
      const error = new WebBrainHttpError(res.status, serverMsg, code);
      if (inputAdmission && parsed?.admission === "rejected") throw new WebInputNotAdmittedError(error);
      throw error;
    }
    return parsed as T;
  }

  async listSessions(): Promise<BrainSessionSummary[]> {
    const res = await this.jsonRequest<{ sessions: BrainSessionSummary[] }>("/sessions");
    return res.sessions ?? [];
  }

  async createSession(config: Record<string, unknown> = {}): Promise<string> {
    const res = await this.jsonRequest<{ sessionId: string }>("/sessions", { config });
    return res.sessionId;
  }

  async sendInput(
    sessionId: string,
    input: BrainInput,
    operationId: string,
  ): Promise<void> {
    const acknowledgment = await this.jsonRequest<{ accepted?: boolean; operationId?: string }>(
      `/sessions/${encodeURIComponent(sessionId)}/input`,
      { ...input, operationId },
      true,
    );
    if (acknowledgment?.accepted !== true || acknowledgment.operationId !== operationId) {
      throw new Error("Input acknowledgment is missing");
    }
  }

  async hasInputReceipt(sessionId: string, operationId: string, input: BrainInput): Promise<boolean> {
    const view = await this.jsonRequest<{ sessionId?: string; branchId?: string; stages?: unknown[] }>(
      `/sessions/${encodeURIComponent(sessionId)}`,
    );
    if (view?.sessionId !== sessionId || view.branchId !== "main" || !Array.isArray(view.stages)) return false;
    const matches = (message: any) => message?.role === "user" && Array.isArray(message.content)
      && message.content.length === input.images.length + 1
      && message.content[0]?.type === "text" && message.content[0].text === input.text
      && input.images.every(({ data, mimeType }, index) => {
        const actual = message.content[index + 1];
        return actual?.type === "image" && actual.data === data && actual.mimeType === mimeType;
      });
    return view.stages.some((item: any) => {
      const stage = item?.stage;
      const receipt = item?.receipt;
      if (stage?.sessionId !== sessionId || stage.branchId !== view.branchId
        || typeof stage.stageId !== "string" || receipt?.stageId !== stage.stageId || !Number.isSafeInteger(receipt?.index)) return false;
      if (stage.kind === "queued_input" && stage.stageId === operationId) {
        return stage.payload?.lane === input.lane && matches(stage.payload?.message);
      }
      return stage.kind === "queue_take" && stage.payload?.lane === input.lane && receipt.queueEffect?.kind === "take"
        && Array.isArray(receipt.queueEffect.items) && receipt.queueEffect.items.some((entry: any) => entry?.itemId === operationId && matches(entry.message));
    });
  }

  async abortSession(sessionId: string): Promise<void> {
    await this.jsonRequest(`/sessions/${encodeURIComponent(sessionId)}/abort`, {});
  }

  async resumeSession(sessionId: string): Promise<void> {
    await this.jsonRequest(`/sessions/${encodeURIComponent(sessionId)}/resume`, {});
  }

  async dismissSessionRecovery(sessionId: string): Promise<{ dismissed: number }> {
    const result = await this.jsonRequest<{ dismissed?: unknown }>(
      `/sessions/${encodeURIComponent(sessionId)}/dismiss-recovery`,
      {},
    );
    if (typeof result?.dismissed !== "number" || !Number.isFinite(result.dismissed)) {
      throw new Error("Recovery dismissal acknowledgment is missing");
    }
    return { dismissed: result.dismissed };
  }

  async clearQueue(sessionId: string, operationId: string): Promise<{ steering: string[]; followUp: string[] }> {
    const result = await this.jsonRequest<{ steering?: string[]; followUp?: string[] }>(
      `/sessions/${encodeURIComponent(sessionId)}/clear-queue`,
      { operationId },
    );
    if (!Array.isArray(result?.steering) || !Array.isArray(result.followUp)) throw new Error("Queue clearing acknowledgment is missing");
    return { steering: result.steering, followUp: result.followUp };
  }

  async compactSession(
    sessionId: string,
    instructions?: string,
  ): Promise<{
    compacted: boolean;
    prunedMessages?: number;
    removedStages?: number;
    compactedBeforeIndex?: number;
    reason?: string;
  }> {
    const body = instructions && instructions.trim() ? { instructions: instructions.trim() } : {};
    const result = await this.jsonRequest<{
      compacted?: unknown;
      prunedMessages?: unknown;
      removedStages?: unknown;
      compactedBeforeIndex?: unknown;
      reason?: unknown;
    }>(
      `/sessions/${encodeURIComponent(sessionId)}/compact`,
      body,
      false,
      undefined,
      50_000,
    );
    if (typeof result?.compacted !== "boolean") {
      throw new Error("Compaction acknowledgment is missing");
    }
    return {
      compacted: result.compacted,
      ...(typeof result.prunedMessages === "number" ? { prunedMessages: result.prunedMessages } : {}),
      ...(typeof result.removedStages === "number" ? { removedStages: result.removedStages } : {}),
      ...(typeof result.compactedBeforeIndex === "number" ? { compactedBeforeIndex: result.compactedBeforeIndex } : {}),
      ...(typeof result.reason === "string" ? { reason: result.reason } : {}),
    };
  }

  async configureSession(sessionId: string, changes: Record<string, unknown>): Promise<Record<string, any>> {
    return this.jsonRequest(`/sessions/${encodeURIComponent(sessionId)}/config`, changes);
  }

  async deleteSession(sessionId: string): Promise<{ deleted: boolean }> {
    return this.jsonRequest<{ deleted: boolean }>(
      `/sessions/${encodeURIComponent(sessionId)}`,
      undefined,
      false,
      undefined,
      15_000,
      "DELETE",
    );
  }

  async fetchModels(signal?: AbortSignal): Promise<BrainCatalog> {
    return this.jsonRequest<BrainCatalog>("/models", undefined, false, signal);
  }

  async setDefaultModel(
    modelRef: { provider: string; id: string } | null,
    signal?: AbortSignal,
  ): Promise<BrainModelInfo | null> {
    const result = await this.jsonRequest<{ defaultModel?: unknown }>(
      "/models/default",
      { modelRef },
      false,
      signal,
    );
    if (!result || typeof result !== "object" || Array.isArray(result) || !Object.hasOwn(result, "defaultModel")) {
      throw new Error("Default model update acknowledgment is missing");
    }
    const ack = result.defaultModel;
    if (modelRef === null) {
      if (ack !== null) {
        throw new Error("Default model update acknowledgment is missing");
      }
      return null;
    }
    if (!ack || typeof ack !== "object" || Array.isArray(ack)) {
      throw new Error("Default model update acknowledgment is missing");
    }
    const candidate = ack as Record<string, unknown>;
    if (
      candidate.provider !== modelRef.provider.trim() ||
      candidate.id !== modelRef.id.trim() ||
      typeof candidate.name !== "string"
    ) {
      throw new Error("Default model update acknowledgment is missing");
    }
    return ack as BrainModelInfo;
  }

  async fetchProviders(signal?: AbortSignal): Promise<BrainProviders> {
    return this.jsonRequest<BrainProviders>("/providers", undefined, false, signal);
  }

  async setProviderApiKey(providerId: string, apiKey: string, signal?: AbortSignal): Promise<BrainProviderStatus> {
    const result = await this.jsonRequest<{ provider: BrainProviderStatus }>(
      "/providers/set",
      { providerId, apiKey },
      false,
      signal,
    );
    if (!result?.provider || result.provider.providerId !== providerId) {
      throw new Error("Provider update acknowledgment is missing");
    }
    return result.provider;
  }

  async deleteProviderCredential(providerId: string, confirmed: true, signal?: AbortSignal): Promise<BrainProviderStatus> {
    const result = await this.jsonRequest<{ provider: BrainProviderStatus }>(
      "/providers/delete",
      { providerId, confirmed },
      false,
      signal,
    );
    if (!result?.provider || result.provider.providerId !== providerId) {
      throw new Error("Provider deletion acknowledgment is missing");
    }
    return result.provider;
  }

  async saveCustomProvider(input: CustomProviderDraftInput, signal?: AbortSignal): Promise<BrainProviderStatus> {
    const result = await this.jsonRequest<{ provider: BrainProviderStatus }>(
      "/providers/custom",
      input,
      false,
      signal,
      25_000,
    );
    if (!result?.provider || result.provider.providerId !== input.providerId.trim()) {
      throw new Error("Custom provider acknowledgment is missing");
    }
    return result.provider;
  }

  async discoverCustomProviderModels(
    input: CustomProviderDiscoveryInput,
    signal?: AbortSignal,
  ): Promise<CustomProviderDiscoveryResult> {
    const result = await this.jsonRequest<CustomProviderDiscoveryResult>(
      "/providers/custom/models",
      input,
      false,
      signal,
      25_000,
    );
    if (!result || !Array.isArray(result.models)) {
      throw new Error("Provider models discovery response is missing");
    }
    return result;
  }

  async refreshCustomProviderModels(
    providerId: string,
    signal?: AbortSignal,
  ): Promise<{ provider: BrainProviderStatus; truncated?: boolean }> {
    const result = await this.jsonRequest<{ provider: BrainProviderStatus; truncated?: boolean }>(
      "/providers/custom/refresh",
      { providerId },
      false,
      signal,
      25_000,
    );
    if (!result?.provider || result.provider.providerId !== providerId) {
      throw new Error("Custom provider refresh acknowledgment is missing");
    }
    return result;
  }

  async deleteCustomProvider(providerId: string, confirmed: true, signal?: AbortSignal): Promise<void> {
    const result = await this.jsonRequest<{ deleted?: boolean; providerId?: string }>(
      "/providers/custom/delete",
      { providerId, confirmed },
      false,
      signal,
    );
    if (result?.deleted !== true || result.providerId !== providerId) {
      throw new Error("Custom provider deletion acknowledgment is missing");
    }
  }

  async fetchNodes(probe = true): Promise<BrainNodeInfo[]> {
    const res = await this.jsonRequest<{ nodes: BrainNodeInfo[] }>(`/nodes${probe ? "?probe=1" : ""}`);
    return res.nodes ?? [];
  }

  async upgradeNodes(input: NodeUpgradeRequest, signal?: AbortSignal): Promise<NodeUpgradeResponse> {
    return this.jsonRequest<NodeUpgradeResponse>("/nodes/upgrade", input, false, signal, 600_000);
  }

  async onboardStatus(): Promise<OnboardStatus> {
    return this.jsonRequest<OnboardStatus>("/onboard/status");
  }

  async onboardInvite(): Promise<OnboardInviteResult> {
    return this.jsonRequest<OnboardInviteResult>("/onboard/invite", {});
  }

  async onboardRevoke(invite?: string): Promise<OnboardStatus> {
    return this.jsonRequest<OnboardStatus>("/onboard/revoke", invite ? { invite } : { all: true });
  }

  async fetchMediaBlobUrl(sessionId: string, node: string, remotePath: string, signal?: AbortSignal): Promise<string> {
    await this.locate();
    const url = `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/media?node=${encodeURIComponent(node)}&path=${encodeURIComponent(remotePath)}`;
    let res: Response;
    try {
      res = await fetch(url, { headers: this.headers(), redirect: "error", signal });
    } catch (err) {
      wrapFetchTypeError(err, url, signal);
    }
    if (isAuthStatus(res.status)) {
      throw await parseAuthErrorFromResponse(res);
    }
    if (!res.ok) {
      throw new Error(`Media fetch failed (${res.status})`);
    }
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  }

  /**
   * Subscribe to the session's AG-UI SSE stream with automatic leader
   * discovery, activation monitoring, and failover reconnection.
   */
  subscribeSession(
    sessionId: string,
    callbacks: SubscribeCallbacks,
    options: SubscribeSessionOptions = {},
  ): () => void {
    return this.subscribeStream(
      { kind: "session", sessionId, watchSessions: options.watchSessions !== false },
      callbacks,
    );
  }

  /**
   * Subscribe to global lightweight cross-session summary updates (`GET /events?watchSessions=1`)
   * with the same leader discovery, activation monitoring, and failover reconnection as `subscribeSession`.
   */
  subscribeGlobalSessions(
    callbacks: Omit<SubscribeCallbacks, "onSessionNotFound">,
  ): () => void {
    return this.subscribeStream({ kind: "global" }, callbacks);
  }

  private subscribeStream(
    target:
      | { kind: "session"; sessionId: string; watchSessions: boolean }
      | { kind: "global" },
    callbacks: SubscribeCallbacks,
  ): () => void {
    const lifetime = new AbortController();

    let backoffMs = SSE_BACKOFF_INITIAL_MS;
    let reportedConnectErr: string | null = null;
    let reportedNotFound = false;

    const emitSessionNotFoundOnce = (reason: "deleted" | "not_found") => {
      if (target.kind !== "session") return;
      if (reportedNotFound || lifetime.signal.aborted) return;
      reportedNotFound = true;
      callbacks.onSessionNotFound?.(target.sessionId, reason);
    };

    void (async () => {
      while (!lifetime.signal.aborted) {
        const conn = new AbortController();
        const abortConn = () => conn.abort();
        lifetime.signal.addEventListener("abort", abortConn, { once: true });
        let monitor: ReturnType<typeof globalThis.setInterval> | undefined;
        let checking = false;
        let consecutiveHealthFailures = 0;
        let authFailedError: WebBrainAuthError | null = null;
        let reportedUnauthorized = false;
        let stopReconnectLoop = false;
        const MAX_TRANSIENT_HEALTH_FAILURES = 3;

        const emitUnauthorizedOnce = (err: WebBrainAuthError) => {
          stopReconnectLoop = true;
          if (reportedUnauthorized || lifetime.signal.aborted) return;
          reportedUnauthorized = true;
          callbacks.onStatus("unauthorized");
          callbacks.onAuthError?.(err);
        };

        try {
          callbacks.onStatus("reconnecting");
          const health = await this.locate();
          if (lifetime.signal.aborted) break;
          const activationId = health.activationId;
          const base = this.baseUrl;

          const eventsUrl =
            target.kind === "session"
              ? `${base}/sessions/${encodeURIComponent(target.sessionId)}/events${target.watchSessions ? "?watchSessions=1" : ""}`
              : `${base}/events?watchSessions=1`;
          let res: Response;
          try {
            res = await fetch(eventsUrl, {
              headers: this.headers(),
              redirect: "error",
              signal: conn.signal,
            });
          } catch (err) {
            wrapFetchTypeError(err, eventsUrl, conn.signal);
          }
          if (isAuthStatus(res.status)) {
            throw await parseAuthErrorFromResponse(res);
          }
          if (target.kind === "session" && res.status === 404) {
            const parsed = (await res.json().catch(() => null)) as { error?: unknown } | null;
            const errCode = typeof parsed?.error === "string" ? parsed.error.trim() : "";
            if (/^unknown session(?::|$)/i.test(errCode)) {
              stopReconnectLoop = true;
              emitSessionNotFoundOnce("not_found");
              break;
            }
            throw new Error(`SSE HTTP 404`);
          }
          if (!res.ok || !res.body) {
            await res.body?.cancel().catch(() => {});
            throw new Error(`SSE HTTP ${res.status}`);
          }
          if (conn.signal.aborted || lifetime.signal.aborted) {
            await res.body.cancel().catch(() => {});
            break;
          }

          reportedConnectErr = null;
          callbacks.onStatus("connected", health);
          const reader = res.body.getReader();
          const cancelReaderOnAbort = () => {
            void reader.cancel().catch(() => {});
          };
          conn.signal.addEventListener("abort", cancelReaderOnAbort, { once: true });
          if (conn.signal.aborted || lifetime.signal.aborted) {
            cancelReaderOnAbort();
          }

          monitor = globalThis.setInterval(() => {
            if (checking || conn.signal.aborted || lifetime.signal.aborted) return;
            checking = true;
            void fetch(`${base}/health`, { headers: this.headers(), redirect: "error", signal: AbortSignal.timeout(2000) })
              .then(async (r) => {
                if (conn.signal.aborted || lifetime.signal.aborted) return;
                if (isAuthStatus(r.status)) {
                  const err = await parseAuthErrorFromResponse(r);
                  if (!conn.signal.aborted && !lifetime.signal.aborted) {
                    authFailedError ??= err;
                    conn.abort();
                  }
                  return;
                }
                if (r.status === 503) {
                  conn.abort();
                  return;
                }
                if (!r.ok) {
                  consecutiveHealthFailures++;
                  if (consecutiveHealthFailures >= MAX_TRANSIENT_HEALTH_FAILURES) {
                    conn.abort();
                  }
                  return;
                }
                const cur = (await r.json()) as BrainHealth;
                if (conn.signal.aborted || lifetime.signal.aborted) return;
                consecutiveHealthFailures = 0;
                if (!cur.executable || cur.activationId !== activationId) {
                  conn.abort();
                }
              })
              .catch(() => {
                if (conn.signal.aborted || lifetime.signal.aborted) return;
                consecutiveHealthFailures++;
                if (consecutiveHealthFailures >= MAX_TRANSIENT_HEALTH_FAILURES) {
                  conn.abort();
                }
              })
              .finally(() => {
                checking = false;
              });
          }, 1500);

          const decoder = new TextDecoder();
          let pending = "";
          try {
            while (!conn.signal.aborted && !lifetime.signal.aborted) {
              const { value, done } = await reader.read();
              if (conn.signal.aborted || lifetime.signal.aborted) break;
              pending += decoder.decode(value, { stream: !done });
              let nl: number;
              while ((nl = pending.indexOf("\n")) >= 0) {
                const line = pending.slice(0, nl);
                pending = pending.slice(nl + 1);
                if (!line.startsWith("data: ")) continue;
                let parsed: any;
                try {
                  parsed = JSON.parse(line.slice(6));
                } catch {
                  // Ignore malformed frame
                  continue;
                }
                backoffMs = SSE_BACKOFF_INITIAL_MS;
                consecutiveHealthFailures = 0;
                if (
                  target.kind === "session" &&
                  parsed?.type === "CUSTOM" &&
                  parsed.name === "session_deleted" &&
                  (parsed.sessionId === target.sessionId || parsed.value?.sessionId === target.sessionId)
                ) {
                  stopReconnectLoop = true;
                  conn.abort();
                  emitSessionNotFoundOnce("deleted");
                  break;
                }
                callbacks.onEvent(parsed);
              }
              if (done || stopReconnectLoop) break;
            }
          } finally {
            conn.signal.removeEventListener("abort", cancelReaderOnAbort);
            let cancelTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
            await Promise.race([
              reader.cancel().catch(() => {}),
              new Promise<void>((resolve) => {
                cancelTimer = globalThis.setTimeout(resolve, 100);
              }),
            ]);
            if (cancelTimer !== undefined) globalThis.clearTimeout(cancelTimer);
          }

          if (authFailedError !== null) {
            emitUnauthorizedOnce(authFailedError);
            break;
          }
        } catch (err) {
          if (err instanceof WebBrainAuthError) {
            emitUnauthorizedOnce(err);
            break;
          }
          if (authFailedError !== null) {
            emitUnauthorizedOnce(authFailedError);
            break;
          }
          if (!lifetime.signal.aborted) {
            callbacks.onStatus("offline");
            if (err instanceof WebBrainConnectError && err.needsSettings && err.message !== reportedConnectErr) {
              reportedConnectErr = err.message;
              callbacks.onConnectError?.(err);
            }
          }
        } finally {
          if (monitor !== undefined) globalThis.clearInterval(monitor);
          conn.abort();
          lifetime.signal.removeEventListener("abort", abortConn);
        }

        if (stopReconnectLoop || authFailedError !== null) {
          if (authFailedError !== null) {
            emitUnauthorizedOnce(authFailedError);
          }
          break;
        }

        if (!lifetime.signal.aborted) {
          const delay = backoffMs;
          backoffMs = Math.min(SSE_BACKOFF_MAX_MS, backoffMs * 2);
          await new Promise<void>((resolve) => {
            const done = () => {
              globalThis.clearTimeout(timer);
              lifetime.signal.removeEventListener("abort", done);
              resolve();
            };
            const timer = globalThis.setTimeout(done, delay);
            lifetime.signal.addEventListener("abort", done, { once: true });
          });
        }
      }
    })();

    return () => {
      lifetime.abort();
    };
  }
}
