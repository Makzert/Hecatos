import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import { createEnvHecatosFetch } from "../brain/tls-fetch.ts";
import { assertManagedDispatchReady, assertManagedExecution, assertNodeOutcomeKnown, commitNodeRequest, currentNodeFenceToken, currentToolStageContext, exitDirectGatewayContext, exitNodeFenceToken, exitToolStageContext, isDirectGatewayExecution, isManagedBrain, isProductionManagedExecution, JOURNALED_MUTATION_PATHS, markNodeOutcomeUnknown, RECONCILE_PROBE_PATHS, releaseUndispatchedNodeRequest } from "../brain/managed-runtime.ts";
import { StageCommitUnavailableError } from "../brain/stage-store.ts";
import { currentCommandTicket, exitCommandTicket } from "../brain/command-ticket.ts";
import { sleep } from "./execution-policy.ts";
import { currentNodeVerification, exitNodeVerification, NODE_VERIFICATION_PATHS } from "./node-verification.ts";
import { clearNodeResult, exitNodeResultContext, rememberNodeResult, unwrapNodeReplay } from "./result-envelope.ts";

export type { NodeConfig, NodeTransport } from "./node-types.ts";
import type { NodeConfig } from "./node-types.ts";

const nodeFetch = createEnvHecatosFetch({ includeClientCert: false });
const requestSignals = new AsyncLocalStorage<AbortSignal | undefined>();
export function currentNodeRequestSignal(): AbortSignal | undefined { return requestSignals.getStore(); }
export function withNodeRequestSignal<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> { return requestSignals.run(signal, run); }
export function exitNodeRequestSignal<T>(run: () => T): T { return requestSignals.exit(run); }

const TAILSCALE_QUAD100_IPV6 = Buffer.from("fd7a115ca1e000000000000000000053", "hex");

export function parseIpOctets(rawIp: string): Buffer | null {
  const trimmed = rawIp.trim();
  const hasOpen = trimmed.startsWith("[");
  const hasClose = trimmed.endsWith("]");
  if (hasOpen !== hasClose) return null;
  const unbracketed = hasOpen ? trimmed.slice(1, -1) : trimmed;
  if (unbracketed.includes("[") || unbracketed.includes("]")) return null;
  const pct = unbracketed.indexOf("%");
  if (pct >= 0 && pct === unbracketed.length - 1) return null;
  const bare = pct >= 0 ? unbracketed.slice(0, pct) : unbracketed;
  const family = isIP(bare);
  if (family === 4) {
    if (hasOpen || pct >= 0) return null;
    return Buffer.from(bare.split(".").map((part) => Number(part)));
  }
  if (family !== 6) return null;

  const halves = bare.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpOctets(tok);
        if (!v4 || v4.length !== 4) return null;
        groups.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseGroups(halves[0]!);
  if (!left) return null;
  let allGroups: number[];
  if (halves.length === 2) {
    const right = parseGroups(halves[1]!);
    if (!right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    allGroups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    allGroups = left;
  }

  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    out.writeUInt16BE(allGroups[i]!, i * 2);
  }
  return out;
}

function unmapIpv4Octets(octets: Buffer): Buffer {
  if (
    octets.length === 16 &&
    octets.subarray(0, 10).every((b) => b === 0) &&
    octets[10] === 0xff &&
    octets[11] === 0xff
  ) {
    return octets.subarray(12, 16);
  }
  return octets;
}

export function isValidDnsHostname(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase();
  if (!raw || raw.includes("[") || raw.includes("]") || raw.includes("%")) return false;
  const norm = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  if (norm.length < 1 || norm.length > 253) return false;
  const labels = norm.split(".");
  for (const label of labels) {
    if (label.length < 1 || label.length > 63) return false;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false;
    if (label.startsWith("xn--")) return false;
  }
  const tld = labels[labels.length - 1]!;
  if (/^(?:[0-9]+|0x[0-9a-f]*)$/.test(tld)) return false;
  return true;
}

function isLoopbackHostname(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase();
  if (!trimmed || trimmed.includes("%")) return false;
  const rawOctets = parseIpOctets(trimmed);
  if (rawOctets) {
    const ip = unmapIpv4Octets(rawOctets);
    if (ip.length === 4) return ip[0] === 127;
    return ip.length === 16 && ip.subarray(0, 15).every((b) => b === 0) && ip[15] === 1;
  }
  if (!isValidDnsHostname(trimmed)) return false;
  const norm = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  return norm === "localhost" || norm.endsWith(".localhost");
}

export function isTailscaleHostname(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase();
  if (!trimmed || trimmed.includes("%")) return false;
  const rawOctets = parseIpOctets(trimmed);
  if (rawOctets) {
    const ip = unmapIpv4Octets(rawOctets);
    if (ip.length === 4) {
      if (ip[0] === 100 && ip[1] === 100 && ip[2] === 100) return false;
      return ip[0] === 100 && ip[1]! >= 64 && ip[1]! <= 127;
    }
    return (
      ip.length === 16 &&
      !ip.equals(TAILSCALE_QUAD100_IPV6) &&
      ip[0] === 0xfd &&
      ip[1] === 0x7a &&
      ip[2] === 0x11 &&
      ip[3] === 0x5c &&
      ip[4] === 0xa1 &&
      ip[5] === 0xe0
    );
  }
  if (!isValidDnsHostname(trimmed)) return false;
  const norm = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  return norm.endsWith(".ts.net") && norm.length > ".ts.net".length;
}

export function validateNodeTransport(cfg: Pick<NodeConfig, "name" | "url" | "transport" | "allowInsecureHttp">): void {
  let parsed: URL;
  try {
    parsed = new URL(cfg.url);
  } catch {
    throw new Error(`invalid URL for node "${cfg.name}": ${cfg.url}`);
  }
  const rawTransport = cfg.transport as string | undefined;
  if (
    rawTransport !== undefined &&
    rawTransport !== "" &&
    rawTransport !== "https" &&
    rawTransport !== "tailscale" &&
    rawTransport !== "legacy-http"
  ) {
    throw new Error(`unsupported transport for node "${cfg.name}": ${rawTransport}`);
  }
  if (cfg.transport === "https") {
    if (parsed.protocol !== "https:") throw new Error(`node "${cfg.name}" uses transport https but URL is not https://`);
    return;
  }
  if (cfg.transport === "tailscale") {
    if (parsed.protocol === "http:" && isTailscaleHostname(parsed.hostname)) return;
    if (parsed.protocol !== "http:") throw new Error(`node "${cfg.name}" uses transport tailscale but URL protocol is ${parsed.protocol}; use transport https for HTTPS`);
    throw new Error(`node "${cfg.name}" uses transport tailscale but URL is not a Tailscale IP or MagicDNS hostname`);
  }
  if (cfg.transport === "legacy-http") {
    if (parsed.protocol !== "http:") throw new Error(`node "${cfg.name}" uses transport legacy-http but URL is not http://`);
    return;
  }
  if (parsed.protocol === "https:") return;
  if (parsed.protocol === "http:" && (cfg.transport === "legacy-http" || cfg.allowInsecureHttp === true || isLoopbackHostname(parsed.hostname))) return;
  if (parsed.protocol === "http:") {
    throw new Error(`refusing insecure HTTP for remote node "${cfg.name}"; use https://, transport: "tailscale", or explicit legacy-http`);
  }
  throw new Error(`unsupported URL protocol for node "${cfg.name}": ${parsed.protocol}`);
}

export class NodeHttpError extends Error {
  constructor(readonly node: string, readonly status: number, readonly body: any) {
    super(`node "${node}" HTTP ${status}: ${JSON.stringify(body)}`);
    this.name = "NodeHttpError";
  }
}

export type NodeTransportErrorKind =
  | "connect_failed"
  | "tls_error"
  | "connection_reset"
  | "request_timeout"
  | "caller_aborted";

export class NodeTransportError extends Error {
  readonly node: string;
  readonly url: string;
  readonly pathname: string;
  readonly kind: NodeTransportErrorKind;
  readonly retryable: boolean;
  readonly timeoutMs?: number;
  readonly attempts: number;
  readonly dispatched: boolean;

  constructor(params: {
    node: string;
    url: string;
    pathname: string;
    kind: NodeTransportErrorKind;
    retryable: boolean;
    message: string;
    timeoutMs?: number;
    attempts: number;
    dispatched: boolean;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = "NodeTransportError";
    this.node = params.node;
    this.url = params.url;
    this.pathname = params.pathname;
    this.kind = params.kind;
    this.retryable = params.retryable;
    this.timeoutMs = params.timeoutMs;
    this.attempts = params.attempts;
    this.dispatched = params.dispatched;
  }
}

export function isDeterministicQueueReject(error: unknown): boolean {
  if (!(error instanceof NodeHttpError)) return false;
  const code = typeof error.body?.errorCode === "string" ? error.body.errorCode : "";
  if (error.status === 409 && (code === "node_mutation_busy" || code === "node_draining" || code === "session_busy")) return true;
  if (error.status === 429 && code === "node_mutation_queue_full") return true;
  return false;
}

const RETRYABLE_READONLY_PATHS: ReadonlySet<string> = new Set([
  "/health",
  "/read",
  "/list",
  "/fs/stat",
  "/bg/status",
  "/bg/list",
  "/bg/read",
  "/job/status",
  "/session/state",
  "/session/list",
  "/result/status",
  "/result/read",
  "/command/head",
  "/command/status",
  "/command/list",
  "/transfer/upload/status",
]);

const READONLY_RETRY_BACKOFFS_MS = [200, 500] as const;
const READONLY_RETRY_MIN_REMAINING_MS = 500;

const TLS_ERROR_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "CERT_SIGNATURE_FAILURE",
  "CERT_CHAIN_TOO_LONG",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  "HOSTNAME_MISMATCH",
]);

const TIMEOUT_ERROR_CODES = new Set([
  "TimeoutError",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const RESET_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
]);

function collectErrorSignals(error: unknown, outCodes: Set<string>, outMessages: string[], seen = new Set<unknown>()): void {
  if (!error || typeof error !== "object" || seen.has(error)) return;
  seen.add(error);
  const rec = error as Record<string, unknown>;
  if (typeof rec.code === "string" && rec.code) outCodes.add(rec.code);
  if (typeof rec.name === "string" && rec.name) outCodes.add(rec.name);
  if (typeof rec.message === "string" && rec.message) outMessages.push(rec.message);
  if ("cause" in rec && rec.cause !== undefined) collectErrorSignals(rec.cause, outCodes, outMessages, seen);
  if (Array.isArray(rec.errors)) {
    for (const inner of rec.errors) collectErrorSignals(inner, outCodes, outMessages, seen);
  }
}

export function classifyTransportError(params: {
  error: unknown;
  cfg: NodeConfig;
  pathname: string;
  timeoutMs: number;
  attempts: number;
  dispatched: boolean;
  requestSignal?: AbortSignal;
  timeoutSignal?: AbortSignal;
}): NodeTransportError {
  const { error, cfg, pathname, timeoutMs, attempts, dispatched, requestSignal, timeoutSignal } = params;
  if (error instanceof NodeTransportError) return error;

  if (requestSignal?.aborted) {
    return new NodeTransportError({
      node: cfg.name,
      url: cfg.url,
      pathname,
      kind: "caller_aborted",
      retryable: false,
      timeoutMs,
      attempts,
      dispatched,
      message: `request to node "${cfg.name}" (${pathname}) was aborted by caller`,
      cause: error,
    });
  }

  const codes = new Set<string>();
  const messages: string[] = [];
  collectErrorSignals(error, codes, messages);
  const rawDetail = messages[messages.length - 1] ?? (error instanceof Error ? error.message : String(error));

  let hasTimeoutCode = false;
  for (const code of codes) {
    if (TIMEOUT_ERROR_CODES.has(code)) {
      hasTimeoutCode = true;
      break;
    }
  }
  if (timeoutSignal?.aborted || hasTimeoutCode || messages.some((m) => /aborted due to timeout/i.test(m))) {
    return new NodeTransportError({
      node: cfg.name,
      url: cfg.url,
      pathname,
      kind: "request_timeout",
      retryable: true,
      timeoutMs,
      attempts,
      dispatched,
      message: `request to node "${cfg.name}" (${pathname}) timed out after ${timeoutMs}ms (node may be busy, not confirmed unreachable)`,
      cause: error,
    });
  }

  for (const code of codes) {
    if (TLS_ERROR_CODES.has(code) || code.startsWith("ERR_TLS_")) {
      return new NodeTransportError({
        node: cfg.name,
        url: cfg.url,
        pathname,
        kind: "tls_error",
        retryable: false,
        timeoutMs,
        attempts,
        dispatched,
        message: `TLS error connecting to node "${cfg.name}" at ${cfg.url} (${pathname}): ${rawDetail}`,
        cause: error,
      });
    }
  }

  for (const code of codes) {
    if (RESET_ERROR_CODES.has(code)) {
      return new NodeTransportError({
        node: cfg.name,
        url: cfg.url,
        pathname,
        kind: "connection_reset",
        retryable: true,
        timeoutMs,
        attempts,
        dispatched,
        message: `connection to node "${cfg.name}" at ${cfg.url} (${pathname}) was reset (${code}): ${rawDetail}`,
        cause: error,
      });
    }
  }

  if (messages.some((m) => /socket hang up|other side closed|terminated/i.test(m))) {
    return new NodeTransportError({
      node: cfg.name,
      url: cfg.url,
      pathname,
      kind: "connection_reset",
      retryable: true,
      timeoutMs,
      attempts,
      dispatched,
      message: `connection to node "${cfg.name}" at ${cfg.url} (${pathname}) was dropped: ${rawDetail}`,
      cause: error,
    });
  }

  return new NodeTransportError({
    node: cfg.name,
    url: cfg.url,
    pathname,
    kind: "connect_failed",
    retryable: true,
    timeoutMs,
    attempts,
    dispatched,
    message: `cannot reach node "${cfg.name}" at ${cfg.url} (${pathname}): ${rawDetail}`,
    cause: error,
  });
}

const CAPABILITIES_CACHE_TTL_MS = 60_000;
const STALE_HEALTH_MAX_AGE_MS = 5 * 60_000;
const STALE_HEALTH_COOLDOWN_MS = 10_000;

interface ObservedEpochEntry {
  epoch: string;
  token: string;
  fetchRef: typeof globalThis.fetch;
}

interface CachedNodeHealth {
  token: string;
  fetchRef: typeof globalThis.fetch;
  epoch?: string;
  capabilities: string[];
  health: Record<string, any>;
  fetchedAt: number;
  staleCooldownUntil?: number;
}

const observedEpochs = new Map<string, ObservedEpochEntry>();
const observedCapabilities = new Map<string, CachedNodeHealth>();
const inFlightHealth = new Map<string, Promise<any>>();

function nodeBaseCacheKey(cfg: Pick<NodeConfig, "name" | "url">): string {
  return `${cfg.name}\0${cfg.url}`;
}

export function nodeJournalEpoch(cfg: NodeConfig): string | undefined {
  const entry = observedEpochs.get(nodeBaseCacheKey(cfg));
  if (!entry || entry.token !== cfg.token || entry.fetchRef !== globalThis.fetch) return undefined;
  return entry.epoch;
}

export function invalidateNodeHealthCache(cfg?: Pick<NodeConfig, "name" | "url">): void {
  if (!cfg) {
    observedCapabilities.clear();
    inFlightHealth.clear();
    return;
  }
  const baseKey = nodeBaseCacheKey(cfg);
  observedCapabilities.delete(baseKey);
  const flightPrefix = `${baseKey}\0`;
  for (const k of inFlightHealth.keys()) {
    if (k.startsWith(flightPrefix)) inFlightHealth.delete(k);
  }
}

function raceWithCallerSignal<T>(promise: Promise<T>, cfg: NodeConfig, timeoutMs: number): Promise<T> {
  const signal = currentNodeRequestSignal();
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      classifyTransportError({
        error: signal.reason,
        cfg,
        pathname: "/health",
        timeoutMs,
        attempts: 0,
        dispatched: false,
        requestSignal: signal,
      }),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        classifyTransportError({
          error: signal.reason,
          cfg,
          pathname: "/health",
          timeoutMs,
          attempts: 0,
          dispatched: false,
          requestSignal: signal,
        }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function resolveCachedNodeHealth(
  cfg: NodeConfig,
  options: { requiredJournalEpoch?: string; allowStaleOnBusy?: boolean; timeoutMs?: number } = {},
): Promise<any> {
  const { requiredJournalEpoch, allowStaleOnBusy = true, timeoutMs = 6_000 } = options;
  assertNodeOutcomeKnown();
  const verification = currentNodeVerification();
  if (verification?.nodeName && cfg.name !== verification.nodeName) {
    throw new Error("verification reference belongs to another node");
  }
  validateNodeTransport(cfg);
  const callerSignal = currentNodeRequestSignal();
  if (callerSignal?.aborted) {
    throw classifyTransportError({
      error: callerSignal.reason,
      cfg,
      pathname: "/health",
      timeoutMs,
      attempts: 0,
      dispatched: false,
      requestSignal: callerSignal,
    });
  }

  const baseKey = nodeBaseCacheKey(cfg);
  const observedEpoch = nodeJournalEpoch(cfg);
  const cached = observedCapabilities.get(baseKey);
  const now = Date.now();
  const entryMatches =
    cached !== undefined &&
    cached.token === cfg.token &&
    cached.fetchRef === globalThis.fetch &&
    (observedEpoch === undefined || cached.epoch === observedEpoch) &&
    (requiredJournalEpoch === undefined || cached.epoch === requiredJournalEpoch);

  if (
    entryMatches &&
    (now - cached.fetchedAt < CAPABILITIES_CACHE_TTL_MS ||
      (allowStaleOnBusy &&
        cached.staleCooldownUntil !== undefined &&
        now < cached.staleCooldownUntil &&
        now - cached.fetchedAt < STALE_HEALTH_MAX_AGE_MS))
  ) {
    return structuredClone(cached.health);
  }

  const flightKey = `${baseKey}\0${cfg.token}`;
  let shared = inFlightHealth.get(flightKey);
  if (!shared) {
    shared = exitAllRuntimeContexts(() => callAgentStatus(cfg, timeoutMs)).finally(() => {
      if (inFlightHealth.get(flightKey) === shared) {
        inFlightHealth.delete(flightKey);
      }
    });
    // Suppress unhandledRejection if all waiting callers abort early via raceWithCallerSignal.
    shared.catch(() => {});
    inFlightHealth.set(flightKey, shared);
  }

  try {
    const fresh = await raceWithCallerSignal(shared, cfg, timeoutMs);
    return structuredClone(fresh);
  } catch (err) {
    if (
      allowStaleOnBusy &&
      requiredJournalEpoch === undefined &&
      err instanceof NodeTransportError &&
      err.kind === "request_timeout"
    ) {
      const latestObserved = nodeJournalEpoch(cfg);
      const fallback = observedCapabilities.get(baseKey);
      const fallbackNow = Date.now();
      if (
        fallback &&
        fallback.token === cfg.token &&
        fallback.fetchRef === globalThis.fetch &&
        (latestObserved === undefined || fallback.epoch === latestObserved) &&
        fallbackNow - fallback.fetchedAt < STALE_HEALTH_MAX_AGE_MS
      ) {
        fallback.staleCooldownUntil = fallbackNow + STALE_HEALTH_COOLDOWN_MS;
        return structuredClone(fallback.health);
      }
    }
    throw err;
  }
}

export function getCachedNodeHealth(cfg: NodeConfig): Promise<any> {
  return resolveCachedNodeHealth(cfg, { allowStaleOnBusy: true });
}

export const FENCED_NODE_PATHS: ReadonlySet<string> = new Set([
  "/exec",
  "/write",
  "/edit",
  "/fs/rm",
  "/fs/mv",
  "/fs/cp",
  "/bg/start",
  "/bg/write",
  "/bg/kill",
  "/job/cancel",
  "/session/create",
  "/session/exec",
  "/session/close",
  "/transfer/upload/start",
  "/transfer/upload/part",
  "/transfer/upload/commit",
  "/transfer/upload/abort",
  "/command/reconcile",
  "/update",
  "/uninstall",
]);

export interface SerializedNodeOptions {
  journalEpoch?: string;
  /** Confirmed original node_request being retried or controlled. */
  operationRef?: string;
  /** Only the recovery adapter may set this after confirming its original-operation decision. */
  confirmedRecovery?: boolean;
  /** Disable automatic readonly transport retries for this call. */
  noRetry?: boolean;
  /** Explicit Brain -> Node fencing token (<clusterId>:<term>:<activationIndex>) overriding ALS lookup. */
  fenceToken?: string;
  /** Invoked immediately before dispatching the underlying HTTP request. */
  onDispatch?: () => void;
  /** Permit node_update /update stage commit on legacy nodes lacking persistent-results-v1/journal-epoch-v1. */
  allowLegacyBootstrapUpdate?: boolean;
}

async function requestSerializedNode(cfg: NodeConfig, pathname: string, serializedBody: string, timeoutMs: number, skipManaged: boolean, options: SerializedNodeOptions = {}): Promise<any> {
  // A catch inside a composite tool cannot authorize more requests after an
  // earlier dispatch lost its outcome. A new recovery tool gets a fresh context.
  if (!skipManaged) assertNodeOutcomeKnown();
  const requestSignal = requestSignals.getStore();
  if (requestSignal?.aborted) {
    throw classifyTransportError({ error: requestSignal.reason, cfg, pathname, timeoutMs, attempts: 0, dispatched: false, requestSignal });
  }
  const control = ["/job/cancel", "/command/reconcile"].includes(pathname);
  const resource = pathname === "/bg/read" || pathname === "/bg/write";
  const verification = currentNodeVerification();
  if (verification && !NODE_VERIFICATION_PATHS.has(pathname)) throw new Error("verification authority permits readonly queries only");
  if (verification?.nodeName && cfg.name !== verification.nodeName) throw new Error("verification reference belongs to another node");
  validateNodeTransport(cfg);
  const mutation = JOURNALED_MUTATION_PATHS.has(pathname);
  const resultBearing = !resource && !["/health", "/command/head"].includes(pathname) && !pathname.startsWith("/transfer/") && !pathname.startsWith("/result/");
  if (resultBearing) clearNodeResult();
  const key = `${cfg.name}\0${cfg.url}`;
  let epoch = options.journalEpoch ?? nodeJournalEpoch(cfg);
  const legacyBootstrapUpdate =
    !skipManaged &&
    pathname === "/update" &&
    options.allowLegacyBootstrapUpdate === true &&
    !options.confirmedRecovery;
  if (legacyBootstrapUpdate) {
    epoch = undefined;
  }
  const baseHeaders = { "content-type": "application/json", authorization: `Bearer ${cfg.token}` };
  if (!skipManaged && mutation && !options.confirmedRecovery) assertManagedExecution();

  if (!legacyBootstrapUpdate && !skipManaged && !isDirectGatewayExecution() && mutation && !control && !resource && (process.env.HECATOS_MANAGED_BRAIN === "1" || isProductionManagedExecution())) {
    const healthObj = await resolveCachedNodeHealth(cfg, {
      requiredJournalEpoch: options.journalEpoch,
      allowStaleOnBusy: options.journalEpoch === undefined,
      timeoutMs: Math.min(timeoutMs, 15_000),
    });
    const caps = Array.isArray(healthObj?.capabilities) ? healthObj.capabilities : [];
    const healthEpoch = typeof healthObj?.journalEpoch === "string" ? healthObj.journalEpoch : undefined;
    if (!caps.includes("journal-epoch-v1") || !caps.includes("persistent-results-v1") || !healthEpoch) {
      throw new Error(`node "${cfg.name}" lacks persistent-results-v1/journal-epoch-v1 required for managed execution`);
    }
    if (options.journalEpoch !== undefined) {
      if (options.journalEpoch !== healthEpoch) {
        throw new Error(`node "${cfg.name}" journal epoch differs from the confirmed original request`);
      }
      epoch = options.journalEpoch;
    } else {
      epoch = healthEpoch;
    }
  }
  if (requestSignal?.aborted) {
    throw classifyTransportError({ error: requestSignal.reason, cfg, pathname, timeoutMs, attempts: 0, dispatched: false, requestSignal });
  }
  const operationRef = !skipManaged && !options.confirmedRecovery
    ? await commitNodeRequest(cfg.name, cfg.url, pathname, serializedBody, mutation || resource ? epoch : undefined)
    : options.operationRef;
  if (!skipManaged && mutation) {
    if (options.confirmedRecovery) await assertManagedDispatchReady();
    else assertManagedExecution();
  }
  const unknown = (cause: unknown): never => {
    if (!skipManaged && mutation && operationRef) markNodeOutcomeUnknown(cause, operationRef);
    throw cause;
  };
  const abortBeforeDispatch = async (classified: NodeTransportError): Promise<never> => {
    if (options.confirmedRecovery === true) {
      throw classified;
    }
    if (!skipManaged && mutation && operationRef) {
      let released = false;
      try {
        released = await releaseUndispatchedNodeRequest(operationRef, classified.kind);
      } catch {
        return unknown(classified);
      }
      if (released === true) {
        currentCommandTicket()?.released?.(cfg.name, cfg.url, serializedBody);
        throw classified;
      }
    }
    return unknown(classified);
  };
  if (requestSignal?.aborted) {
    return await abortBeforeDispatch(classifyTransportError({ error: requestSignal.reason, cfg, pathname, timeoutMs, attempts: 0, dispatched: false, requestSignal }));
  }

  const canRetryReadonly = !mutation && !options.noRetry && RETRYABLE_READONLY_PATHS.has(pathname);
  const maxAttempts = canRetryReadonly ? 1 + READONLY_RETRY_BACKOFFS_MS.length : 1;
  const overallDeadline = Date.now() + Math.max(1, timeoutMs);

  let res!: Response;
  let text!: string;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remainingOverallMs = Math.max(1, overallDeadline - Date.now());
    const perAttemptCapMs =
      canRetryReadonly && timeoutMs >= 2_500 && timeoutMs <= 15_000
        ? Math.max(1_000, Math.floor((timeoutMs - READONLY_RETRY_BACKOFFS_MS[0]) / 2))
        : remainingOverallMs;
    const attemptTimeoutMs = attempt < maxAttempts
      ? Math.min(remainingOverallMs, perAttemptCapMs)
      : remainingOverallMs;
    const timeoutSignal = AbortSignal.timeout(attemptTimeoutMs);
    const effectiveSignal = requestSignal ? AbortSignal.any([timeoutSignal, requestSignal]) : timeoutSignal;
    let dispatched = false;
    try {
      if (requestSignal?.aborted) {
        throw classifyTransportError({ error: requestSignal.reason, cfg, pathname, timeoutMs, attempts: attempt, dispatched: false, requestSignal });
      }
      dispatched = true;
      options.onDispatch?.();
      currentCommandTicket()?.dispatch?.(cfg.name, cfg.url, serializedBody);
      const fenceToken = options.fenceToken ?? currentNodeFenceToken();
      res = await nodeFetch(cfg.url + pathname, {
        method: "POST",
        headers: {
          ...baseHeaders,
          ...(mutation && epoch ? { "x-hecatos-journal-epoch": epoch } : {}),
          ...(fenceToken && FENCED_NODE_PATHS.has(pathname) ? { "x-hecatos-fence": fenceToken } : {}),
          ...(verification ? { "x-hecatos-verification-ref": Buffer.from(JSON.stringify(verification)).toString("base64url") } : {}),
        },
        body: serializedBody,
        signal: effectiveSignal,
        redirect: "error",
      });
      text = await res.text();
      break;
    } catch (e) {
      const classified = classifyTransportError({
        error: e,
        cfg,
        pathname,
        timeoutMs,
        attempts: attempt,
        dispatched,
        requestSignal,
        timeoutSignal,
      });
      const backoffMs = READONLY_RETRY_BACKOFFS_MS[attempt - 1];
      const remainingAfterError = overallDeadline - Date.now();
      if (
        canRetryReadonly &&
        classified.retryable &&
        attempt < maxAttempts &&
        backoffMs !== undefined &&
        !requestSignal?.aborted &&
        remainingAfterError - backoffMs >= READONLY_RETRY_MIN_REMAINING_MS
      ) {
        await sleep(backoffMs, requestSignal);
        if (requestSignal?.aborted) {
          return unknown(classifyTransportError({
            error: requestSignal.reason,
            cfg,
            pathname,
            timeoutMs,
            attempts: attempt,
            dispatched: true,
            requestSignal,
          }));
        }
        if (overallDeadline - Date.now() >= READONLY_RETRY_MIN_REMAINING_MS) {
          continue;
        }
      }
      if (!classified.dispatched) {
        return await abortBeforeDispatch(classified);
      }
      return unknown(classified);
    }
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
    if (mutation && (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))) throw new Error("Node mutation response is not an object");
  } catch (error) {
    if (mutation && (res.ok || (!skipManaged && operationRef && res.status >= 500))) {
      unknown(new Error(`node "${cfg.name}" returned an unreadable execution result`, { cause: error }));
    }
    parsed = { raw: text.slice(0, 500) };
  }
  if (!skipManaged && mutation && operationRef && (isUnverifiedOutcome(parsed)
    || !res.ok && ["accepted", "running"].includes(parsed?.status))) unknown(new NodeHttpError(cfg.name, res.status, parsed));
  if (!res.ok) {
    if (parsed?.errorCode === "journal_epoch_mismatch") {
      observedCapabilities.delete(key);
      if (typeof parsed?.journalEpoch === "string") {
        observedEpochs.set(key, { epoch: parsed.journalEpoch, token: cfg.token, fetchRef: globalThis.fetch });
      } else {
        observedEpochs.delete(key);
      }
    }
    if (resultBearing) rememberNodeResult(cfg.name, parsed);
    if (res.status >= 500 && !hasTerminalJournalResult(parsed, serializedBody)) unknown(new NodeHttpError(cfg.name, res.status, parsed));
    currentCommandTicket()?.response(cfg.name, cfg.url, serializedBody);
    throw new NodeHttpError(cfg.name, res.status, parsed);
  }
  if (pathname === "/health") {
    const freshEpoch = typeof parsed?.journalEpoch === "string" ? parsed.journalEpoch : undefined;
    if (freshEpoch) observedEpochs.set(key, { epoch: freshEpoch, token: cfg.token, fetchRef: globalThis.fetch });
    else observedEpochs.delete(key);
    observedCapabilities.set(key, {
      token: cfg.token,
      fetchRef: globalThis.fetch,
      epoch: freshEpoch,
      capabilities: Array.isArray(parsed?.capabilities) ? [...parsed.capabilities] : [],
      health: structuredClone(parsed && typeof parsed === "object" ? parsed : {}),
      fetchedAt: Date.now(),
    });
  } else if (typeof parsed?.journalEpoch === "string") {
    observedEpochs.set(key, { epoch: parsed.journalEpoch, token: cfg.token, fetchRef: globalThis.fetch });
  }
  if (mutation && parsed?.journalBypassed !== "disk_full") {
    currentCommandTicket()?.seqConsumed?.(cfg.name, cfg.url, serializedBody);
  }
  let value: any;
  try { value = unwrapNodeReplay(parsed); }
  catch (error) { unknown(error); }
  if (resultBearing) rememberNodeResult(cfg.name, value);
  currentCommandTicket()?.response(cfg.name, cfg.url, serializedBody);
  return value;
}

function isUnverifiedOutcome(value: any): boolean {
  return value?.status === "unknown" || value?.errorCode === "file_publication_unknown"
    || value?.errorCode === "command_journal_unavailable" || value?.errorCode === "command_observation_required";
}

/** A 5xx alone says nothing about execution. Require an actual journal result. */
function hasTerminalJournalResult(value: any, serializedBody: string): boolean {
  if (!["succeeded", "failed", "canceled", "timed_out", "done", "error"].includes(value?.status)) return false;
  if (typeof value?.resultRef?.id === "string" && ["ready", "incomplete", "expired"].includes(value.resultState)) return true;
  let body: any;
  try { body = JSON.parse(serializedBody); } catch { return false; }
  return typeof body.commandId === "string" && value.commandId === body.commandId && typeof value.requestHash === "string";
}

export function callNode(cfg: NodeConfig, pathname: string, body: unknown, timeoutMs = 60_000): Promise<any> {
  return requestSerializedNode(cfg, pathname, JSON.stringify(body ?? {}), timeoutMs, false);
}

/** The serialized request is immutable recovery material; do not parse/re-encode it here. */
export function callNodeSerialized(cfg: NodeConfig, pathname: string, serializedBody: string, timeoutMs = 60_000, options: SerializedNodeOptions = {}): Promise<any> {
  return requestSerializedNode(cfg, pathname, serializedBody, timeoutMs, false, options);
}

export function callAgentStatus(cfg: NodeConfig, timeoutMs = 6_000): Promise<any> { return callNode(cfg, "/health", {}, timeoutMs); }
export function nodeFailureKind(error: unknown): string {
  if (error instanceof NodeHttpError) {
    if (
      error.body?.errorCode === "fencing_token_stale" ||
      error.body?.errorCode === "fencing_token_required" ||
      error.body?.errorCode === "fencing_cluster_mismatch"
    ) return "fenced";
    if (error.status === 401 || error.status === 403) return "unauthorized";
    if (error.status === 429 || isDeterministicQueueReject(error)) return "busy";
    if (error.status >= 500) return "degraded";
    return "protocol_error";
  }
  if (error instanceof NodeTransportError) {
    if (error.kind === "request_timeout") return "timeout";
    if (error.kind === "tls_error") return "tls_error";
    if (error.kind === "caller_aborted") return "aborted";
    if (error.kind === "connection_reset") return "connection_reset";
    return "unreachable";
  }
  return "unreachable";
}

/**
 * Exit all 7 runtime AsyncLocalStorage contexts so detached probes, subagents,
 * and background queue drains never inherit caller stage, gateway, fence, ticket,
 * signal, result-envelope, or verification stores.
 */
export function exitAllRuntimeContexts<T>(fn: () => T): T {
  return exitDirectGatewayContext(() =>
    exitNodeFenceToken(() =>
      exitToolStageContext(() =>
        exitCommandTicket(() =>
          exitNodeRequestSignal(() =>
            exitNodeResultContext(() =>
              exitNodeVerification(fn),
            ),
          ),
        ),
      ),
    ),
  );
}

/** Best-effort control-channel job cancel without stage side effects or caller ALS inheritance. */
export function callNodeBestEffortCancel(
  cfg: NodeConfig,
  target: { jobId?: string; commandId?: string },
  timeoutMs = 3_000,
): Promise<any> {
  const fenceToken = currentNodeFenceToken();
  return exitAllRuntimeContexts(() =>
    requestSerializedNode(cfg, "/job/cancel", JSON.stringify(target), timeoutMs, true, {
      confirmedRecovery: true,
      ...(fenceToken ? { fenceToken } : {}),
    }),
  );
}

/** Detached upload cleanup probe/abort keeping x-hecatos-fence without mutating stage or CommandTicket ALS. */
export function callNodeUploadCleanup(
  cfg: NodeConfig,
  pathname: "/command/status" | "/transfer/upload/abort",
  body: unknown,
  timeoutMs = 10_000,
): Promise<any> {
  const fenceToken = currentNodeFenceToken();
  return exitAllRuntimeContexts(() =>
    requestSerializedNode(cfg, pathname, JSON.stringify(body ?? {}), timeoutMs, true, {
      confirmedRecovery: true,
      ...(fenceToken ? { fenceToken } : {}),
    }),
  );
}

/** Read-only / cancel host probe used during subagent retirement without mutating stage or ALS state. */
export function callNodeHostReconcileProbe(
  cfg: NodeConfig,
  pathname: string,
  body: unknown,
  timeoutMs = 5_000,
): Promise<any> {
  if (!RECONCILE_PROBE_PATHS.has(pathname)) {
    throw new Error(`Host reconcile probe only allows observation or cancel paths, got ${pathname}`);
  }
  const fenceToken = currentNodeFenceToken();
  return exitAllRuntimeContexts(() =>
    requestSerializedNode(cfg, pathname, JSON.stringify(body ?? {}), timeoutMs, true, {
      confirmedRecovery: true,
      ...(fenceToken ? { fenceToken } : {}),
    }),
  );
}

/** Mint a short-lived read-only media ticket for an already-confirmed media path. */
export function callNodeMediaTicket(cfg: NodeConfig, remotePath: string, timeoutMs = 15_000): Promise<any> {
  return exitAllRuntimeContexts(() =>
    requestSerializedNode(cfg, "/media/ticket", JSON.stringify({ path: remotePath }), timeoutMs, true, { confirmedRecovery: true }),
  );
}

export type BootstrapStagingPath = "/transfer/upload/start" | "/transfer/upload/commit" | "/command/reconcile";

const BOOTSTRAP_STAGING_PATHS: ReadonlySet<string> = new Set<BootstrapStagingPath>([
  "/transfer/upload/start",
  "/transfer/upload/commit",
  "/command/reconcile",
]);

/**
 * Fenced bootstrap staging/reconcile call used strictly inside node_update before /update.
 * Preserves leadership check, x-hecatos-fence, caller AbortSignal, and CommandTicket callbacks
 * without committing unrecoverable pre-update node_request stages to Raft.
 */
export function callNodeBootstrapStaging(
  cfg: NodeConfig,
  pathname: BootstrapStagingPath,
  serializedBody: string,
  timeoutMs = 60_000,
  options: SerializedNodeOptions = {},
): Promise<any> {
  if (!BOOTSTRAP_STAGING_PATHS.has(pathname)) {
    throw new Error(`Bootstrap staging only allows upload start/commit or reconcile paths, got ${pathname}`);
  }
  if (isManagedBrain() && !currentToolStageContext()) {
    throw new StageCommitUnavailableError(pathname, new Error("effect has no managed tool context"));
  }
  assertNodeOutcomeKnown();
  assertManagedExecution();
  return requestSerializedNode(cfg, pathname, serializedBody, timeoutMs, true, options);
}
