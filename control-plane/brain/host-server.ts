import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readJson, readJsonObject, RequestBodyTooLargeError } from "../gateway/http-json.ts";
import {
  buildCorsHeaders,
  handleSharedGatewayRoutes,
  isHostAllowedForRequest,
  isOriginAllowed,
  isWildcardCorsOrigin,
  matchesBearer,
  parseRequestUrl,
  resolveCorsOrigin,
} from "../gateway/http-routes.ts";
import { McpToggleController, resolveInitialMcpEnabled } from "../gateway/mcp-config.ts";
import { createMcpGatewayHandler } from "../gateway/mcp-server.ts";
import { NodeHttpError } from "../gateway/node-client.ts";
import { NodesRegistryReadOnlyError } from "../gateway/onboarding/config.ts";
import { getSharedGatewayServices } from "../node-gateway.ts";
import {
  isInternalSessionId,
  isSubagentSessionId,
  type ManagedSubagentConfigMeta,
} from "../subagents/types.ts";
import { parseDefaultModelRef, type DefaultModelRef } from "./host-lifecycle.ts";
import {
  createHostSseController,
  MAX_SESSION_SSE_SUBSCRIBERS,
  MAX_SNAPSHOT_FRAME_BYTES,
  MAX_SSE_SUBSCRIBERS,
  MAX_TOTAL_SNAPSHOT_INFLIGHT_BYTES,
} from "./host-sse.ts";
import type { BrainLeadership, BrainSessionInfo, BrainStageStore } from "./http-stage-store.ts";
import { sessionIsRecovering } from "./managed-runtime.ts";
import {
  createHostLeaderProxy,
  MAX_FORWARD_INFLIGHT,
  MAX_FORWARD_RESPONSE_BYTES,
  UpstreamResponseTooLargeError,
} from "./host-leader-proxy.ts";
import {
  createHostMcpSyncController,
  hasReplicatedStageStore,
  LeaderActivationUnavailableError,
} from "./host-mcp-sync.ts";
import {
  createClusterMcpFencer,
  listUnresolvedMcpOperations,
  OperatorInputError,
  reconcileMcpOperationByOperator,
} from "./mcp-fencing.ts";
import { StageCommitUnavailableError } from "./stage-store.ts";
import { dispatchProviderRoute, isProviderLeaderRoute, type ProviderRouteHost } from "./provider-management.ts";

export interface BrainHostServerHost extends ProviderRouteHost {
  readonly options: {
    readonly store: BrainStageStore;
    readonly allowLocalResources?: boolean;
    readonly identity?: { readonly expectedClusterId?: string; readonly expectedReplicaId?: string };
    readonly peerHosts?: Record<string, string>;
    readonly onError?: (err: unknown) => void;
  };
  readonly runtime: {
    readonly executable: boolean;
    readonly activationId?: string;
    readonly ownerToken?: string;
    readonly fenceToken?: string;
    readonly observedRemoteLeader?: boolean;
    readonly leadership?: BrainLeadership;
    readonly assertExecution: () => void;
    readonly assertBackendReady: () => Promise<void>;
    onChange?(fn: () => void): () => void;
  };
  readonly sessions: ReadonlyMap<
    string,
    {
      readonly session: { readonly isStreaming: boolean; abort(): Promise<void> };
      readonly projection: { readonly history: readonly any[] };
    }
  >;
  onEvent(fn: (event: any) => void): () => void;
  acquireSessionSubscriber(sessionId: string): () => void;
  captureState(
    sessionId: string,
    head?: number,
    config?: Record<string, any>,
  ): {
    config: Record<string, any>;
    viewStamp: { runtimeSeq: number; [key: string]: unknown };
    runtime: Record<string, any>;
    [key: string]: unknown;
  };
  hasConfirmedMedia(sessionId: string, node: string, remotePath: string): Promise<boolean>;
  hasKnownSession(sessionId: string): boolean;
  ensureSessionLoaded(sessionId: string): Promise<unknown>;
  deleteSession(sessionId: string): Promise<unknown>;
  createSession(config: Record<string, any> | undefined, sessionId?: string): Promise<string>;
  admit(
    sessionId: string,
    text: string,
    operationId: string,
    timestamp?: number,
    lane?: "steer" | "followUp",
    images?: any[],
  ): Promise<void>;
  resume(sessionId: string): Promise<void>;
  dismissRecovery?(sessionId: string): Promise<{ dismissed: number }>;
  compactSession?(sessionId: string, options?: { instructions?: unknown }): Promise<unknown>;
  readResult(
    sessionId: string,
    input: { node: string; resultId: string; section?: string; offset?: number; limit?: number },
  ): Promise<unknown>;
  configure(sessionId: string, changes: Record<string, any>): Promise<Record<string, any>>;
  clearQueue(sessionId: string, operationId?: string): Promise<unknown>;
  catalog(): Promise<unknown>;
  setDefaultModel?(modelRef: DefaultModelRef | null): Promise<unknown>;
}

export {
  MAX_FORWARD_INFLIGHT,
  MAX_FORWARD_RESPONSE_BYTES,
  MAX_SSE_SUBSCRIBERS,
  MAX_SESSION_SSE_SUBSCRIBERS,
  MAX_SNAPSHOT_FRAME_BYTES,
  MAX_TOTAL_SNAPSHOT_INFLIGHT_BYTES,
};

export interface BrainHostServerOptions {
  /** Explicit CORS Access-Control-Allow-Origin override. By default, loopback origins are permitted. */
  corsOrigin?: string;
  /** Initial MCP enabled state override (undefined = resolve from env / nodes.json / default false). */
  mcpEnabled?: boolean;
  /** Persist MCP toggle updates into nodes.json (default true). */
  persistMcpConfig?: boolean;
  /** Optional custom McpToggleController (for tests or shared lifecycle control). */
  mcpController?: McpToggleController;
  /** Optional CA PEM file trusted when forwarding requests to HTTPS peer Brain Hosts. */
  caFile?: string;
  /** Optional mTLS client certificate PEM when forwarding to HTTPS peer Brain Hosts. */
  clientCertFile?: string;
  /** Optional mTLS client key PEM when forwarding to HTTPS peer Brain Hosts. */
  clientKeyFile?: string;
  /** Optional server TLS certificate PEM to serve BrainHostServer over native HTTPS. */
  tlsCertFile?: string;
  /** Optional server TLS key PEM to serve BrainHostServer over native HTTPS. */
  tlsKeyFile?: string;
  /** Optional SSE snapshot frame byte limit override (defaults to MAX_SNAPSHOT_FRAME_BYTES). */
  maxSnapshotFrameBytes?: number;
  /** Optional controller-wide in-flight SSE snapshot memory budget override. */
  maxTotalSnapshotInflightBytes?: number;
  /** Optional SSE snapshot socket drain timeout override in ms (defaults to 15_000). */
  snapshotDrainTimeoutMs?: number;
}

function formatSessionListItem(host: BrainHostServerHost, item: BrainSessionInfo) {
  const hosted = host.sessions.get(item.sessionId);
  const sub = item.config?.subagent as Partial<ManagedSubagentConfigMeta> | undefined;
  const subagentMeta = {
    ...(sub?.parentSessionId ? { parentSessionId: sub.parentSessionId } : {}),
    ...(sub?.terminalStatus ? { terminalStatus: sub.terminalStatus } : {}),
    ...(sub?.state ? { subagentState: sub.state } : {}),
  };
  if (!hosted && sub && isSubagentSessionId(item.sessionId)) {
    return {
      ...item,
      ...subagentMeta,
      runtime: { isStreaming: false, recovering: sub.state === "unresolved" },
      summary: {
        messageCount: typeof sub.turnsUsed === "number" ? sub.turnsUsed * 2 + 2 : 0,
        firstMessage:
          typeof sub.summary === "string"
            ? sub.summary.slice(0, 256)
            : typeof sub.name === "string"
              ? sub.name
              : "",
        created: sub.createdAt,
        modified: sub.completedAt ?? sub.createdAt,
      },
    };
  }
  const summaryFlags = item.summary
    ? {
        ...(typeof item.summary.hasPendingQueue === "boolean"
          ? { hasPendingQueue: item.summary.hasPendingQueue }
          : {}),
        ...(typeof item.summary.hasOpenToolCall === "boolean"
          ? { hasOpenToolCall: item.summary.hasOpenToolCall }
          : {}),
        ...(typeof item.summary.needsContinuation === "boolean"
          ? { needsContinuation: item.summary.needsContinuation }
          : {}),
        ...(typeof item.summary.hasActiveBgWatcher === "boolean"
          ? { hasActiveBgWatcher: item.summary.hasActiveBgWatcher }
          : {}),
        ...(typeof item.summary.hasActiveHold === "boolean"
          ? { hasActiveHold: item.summary.hasActiveHold }
          : {}),
      }
    : {};
  if (!hosted && item.summary) {
    return {
      ...item,
      ...subagentMeta,
      runtime: {
        isStreaming: false,
        recovering: sessionIsRecovering(item.sessionId) || Boolean(item.summary.hasOpenToolCall),
      },
      summary: {
        ...summaryFlags,
        messageCount: item.summary.messageCount,
        firstMessage: (item.summary.firstMessage ?? "").slice(0, 256),
        created: item.summary.createdAt,
        modified: item.summary.updatedAt ?? item.summary.createdAt,
      },
    };
  }
  const history = hosted?.projection.history ?? [];
  const first = history.find((message) => message.role === "user");
  const text = Array.isArray(first?.content)
    ? first.content
        .filter((part: any) => part.type === "text")
        .map((part: any) => part.text)
        .join(" ")
    : first?.content;
  return {
    ...item,
    ...subagentMeta,
    runtime: {
      isStreaming: hosted?.session.isStreaming ?? false,
      recovering: sessionIsRecovering(item.sessionId),
    },
    summary: {
      ...summaryFlags,
      messageCount: history.length,
      firstMessage: typeof text === "string" ? text.slice(0, 256) : "",
      created: history[0]?.timestamp ?? item.summary?.createdAt,
      modified: history.at(-1)?.timestamp ?? item.summary?.updatedAt ?? item.summary?.createdAt,
    },
  };
}

export function createBrainHostServer(
  host: BrainHostServerHost,
  bearerToken?: string,
  consensusBearerToken?: string,
  options: BrainHostServerOptions = {},
) {
  const services = getSharedGatewayServices();
  const useReplicatedMcpState = hasReplicatedStageStore(host);
  const mcpController =
    options.mcpController ??
    new McpToggleController({
      mode: "full",
      initialEnabled: resolveInitialMcpEnabled({
        mode: "full",
        explicit: options.mcpEnabled,
        envValue: process.env.HECATOS_MCP_ENABLED,
      }),
      allowLocalResources: Boolean(host.options.allowLocalResources),
      persistConfig: options.persistMcpConfig ?? !useReplicatedMcpState,
    });
  const mcpSync = createHostMcpSyncController(host, mcpController, {
    mcpEnabled: options.mcpEnabled,
    hasCustomController: Boolean(options.mcpController),
  });
  const leaderProxy = createHostLeaderProxy(host, {
    caFile: options.caFile,
    clientCertFile: options.clientCertFile,
    clientKeyFile: options.clientKeyFile,
  });
  const sseController = createHostSseController(host, {
    maxSnapshotFrameBytes: options.maxSnapshotFrameBytes,
    maxTotalSnapshotInflightBytes: options.maxTotalSnapshotInflightBytes,
    snapshotDrainTimeoutMs: options.snapshotDrainTimeoutMs,
  });
  const mcpFencer = mcpSync.useReplicatedMcpState ? createClusterMcpFencer(host) : undefined;
  const mcpHandler = createMcpGatewayHandler(services, mcpController, {
    ...(mcpFencer ? { wrapToolCall: mcpFencer.wrapToolCall } : {}),
    ensureReady: mcpSync.ensureMcpSynced,
  });

  const tlsCertFile = options.tlsCertFile?.trim() ?? "";
  const tlsKeyFile = options.tlsKeyFile?.trim() ?? "";
  if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) {
    throw new Error("BrainHostServer TLS requires both tlsCertFile and tlsKeyFile");
  }

  const requestListener = async (request: IncomingMessage, response: ServerResponse) => {
    const hasBearerToken = Boolean(bearerToken);
    const corsOrigin = resolveCorsOrigin(request, options.corsOrigin, { hasBearerToken });
    const corsHeaders = buildCorsHeaders(corsOrigin);

    const send = (status: number, value: unknown, extraHeaders?: Record<string, string>) => {
      if (response.destroyed || response.writableEnded || response.headersSent) return;
      response.writeHead(status, { "content-type": "application/json", ...corsHeaders, ...extraHeaders });
      response.end(JSON.stringify(value));
    };

    if (!isOriginAllowed(request, options.corsOrigin, { hasBearerToken })) {
      send(
        403,
        { error: "forbidden_origin", message: "Origin header is not allowed" },
        !isWildcardCorsOrigin(options.corsOrigin) ? { vary: "Origin" } : undefined,
      );
      return;
    }

    if (
      !isHostAllowedForRequest(request, {
        hasBearerToken,
        configuredOrigin: options.corsOrigin,
      })
    ) {
      send(403, { error: "forbidden_host", message: "Host header is not allowed for loopback listener" });
      return;
    }

    if (request.method === "OPTIONS") {
      if (!response.destroyed && !response.writableEnded && !response.headersSent) {
        response.writeHead(204, corsHeaders);
        response.end();
      }
      return;
    }

    const url = parseRequestUrl(request);
    if (!url) {
      send(400, { error: "invalid_url" });
      return;
    }

    if (
      bearerToken &&
      !matchesBearer(request.headers.authorization, bearerToken) &&
      !(
        request.method === "GET" &&
        url.pathname === "/health" &&
        matchesBearer(request.headers.authorization, consensusBearerToken)
      )
    ) {
      send(401, { error: "unauthorized" });
      return;
    }

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        const leader = host.runtime.leadership?.leaderUrl;
        let mcpSyncError: string | undefined;
        if (host.runtime.executable) {
          try {
            await mcpSync.ensureMcpSynced();
          } catch (err) {
            mcpSyncError = err instanceof Error ? err.message : String(err);
            host.options.onError?.(err);
          }
        }
        const mcpSynced = !mcpSyncError && mcpSync.isActivationSynced();
        const mcpHealth = mcpSynced
          ? (() => {
              const mcp = mcpController.status();
              return {
                enabled: mcp.enabled,
                authoritative: true,
                endpoint: mcp.endpoint,
                activeSessions: mcp.activeSessions,
                allowLocalResources: mcp.allowLocalResources,
              };
            })()
          : {
              enabled: null,
              authoritative: false,
              endpoint: "/mcp",
              ...(mcpSyncError ? { syncError: mcpSyncError } : {}),
            };
        send(200, {
          mode: "full",
          clusterId: host.runtime.leadership?.clusterId ?? host.options.identity?.expectedClusterId,
          replicaId: host.runtime.leadership?.replicaId ?? host.options.identity?.expectedReplicaId,
          executable: host.runtime.executable,
          activationId: host.runtime.activationId,
          leadership: host.runtime.leadership,
          mcp: mcpHealth,
          leaderHostUrl:
            host.runtime.leadership?.leaderHostUrl ??
            (leader ? host.options.peerHosts?.[leader.replace(/\/$/, "")] : undefined),
          peerHostUrls: [
            ...new Set([
              ...(host.runtime.leadership?.peerHostUrls ?? []),
              ...Object.values(host.options.peerHosts ?? {}),
            ]),
          ],
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/events") {
        sseController.serveGlobalEvents({ request, response, url, corsHeaders, send });
        return;
      }

      if (await leaderProxy.handleFollowerForwarding({ request, response, url, corsHeaders, send })) {
        return;
      }

      if (request.method === "GET" && url.pathname === "/mcp/unresolved") {
        if (!mcpSync.useReplicatedMcpState) {
          send(200, { unresolved: [] });
          return;
        }
        send(200, { unresolved: await listUnresolvedMcpOperations(host) });
        return;
      }

      if (request.method === "POST" && url.pathname === "/mcp/reconcile") {
        if (!mcpSync.useReplicatedMcpState) {
          send(400, { error: "cluster MCP reconciliation is only available on managed Raft hosts" });
          return;
        }
        const body = await readJsonObject(request, send, { invalidJsonEnvelope: "simple" });
        if (!body) return;
        const result = await reconcileMcpOperationByOperator(host, {
          node: typeof body.node === "string" ? body.node : "",
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          callInstanceId: typeof body.callInstanceId === "string" ? body.callInstanceId : "",
          decision: body.decision,
          acknowledgeUnreached: body.acknowledgeUnreached === true,
          acknowledgeEpochReset: body.acknowledgeEpochReset === true,
          acknowledgeNodeRemoved: body.acknowledgeNodeRemoved === true,
          reason: typeof body.reason === "string" ? body.reason : undefined,
        });
        send(200, result);
        return;
      }

      const handledGatewayRoute = await handleSharedGatewayRoutes({
        request,
        response,
        url,
        corsHeaders,
        send,
        services,
        mcpController,
        mcpHandler,
        ensureMcpSynced: mcpSync.ensureMcpSynced,
      });
      if (handledGatewayRoute) return;

      if (request.method === "GET" && url.pathname === "/providers") {
        const result = await dispatchProviderRoute(request.method, url.pathname, host);
        if (result) send(result.status, result.body);
        return;
      }

      if (request.method === "POST" && isProviderLeaderRoute(request.method, url.pathname)) {
        const body = await readJsonObject(request, (status, value) => {
          const error = value && typeof value === "object" && "error" in value ? (value as any).error : "invalid_request";
          send(status, { error: typeof error === "string" ? error : "invalid_request" });
        }, { invalidJsonEnvelope: "simple" });
        if (!body) return;
        const reqAbort = new AbortController();
        const onDisconnect = () => {
          if (!response.writableEnded) reqAbort.abort();
        };
        request.once("aborted", onDisconnect);
        response.once("close", onDisconnect);
        try {
          const result = await dispatchProviderRoute(request.method, url.pathname, host, body, reqAbort.signal);
          if (result && !response.writableEnded) send(result.status, result.body);
        } finally {
          request.off("aborted", onDisconnect);
          response.off("close", onDisconnect);
        }
        return;
      }

      if (request.method === "GET" && url.pathname === "/sessions") {
        const includeSubagents =
          url.searchParams.get("includeSubagents") === "1" || url.searchParams.get("includeSubagents") === "true";
        const parentFilter = url.searchParams.get("parentSessionId") ?? undefined;
        const sessions = await host.options.store.listSessions();
        const filtered = sessions.filter((item) => {
          if (item.sessionId.startsWith("runtime:") || item.sessionId.startsWith("mcp:")) return false;
          if (parentFilter !== undefined) {
            return isSubagentSessionId(item.sessionId) && item.config?.subagent?.parentSessionId === parentFilter;
          }
          if (!includeSubagents && isInternalSessionId(item.sessionId)) return false;
          return true;
        });
        send(200, { sessions: filtered.map((item) => formatSessionListItem(host, item)) });
        return;
      }

      if (request.method === "GET" && url.pathname === "/models") {
        send(200, await host.catalog());
        return;
      }

      if (request.method === "POST" && url.pathname === "/models/default") {
        const body = await readJsonObject(request, send, { invalidJsonEnvelope: "simple" });
        if (!body) return;
        if (!host.setDefaultModel) {
          send(501, { error: "default_model_unsupported" });
          return;
        }
        if (!Object.hasOwn(body, "modelRef")) {
          throw new OperatorInputError("invalid_default_model");
        }
        const defaultModel = await host.setDefaultModel(parseDefaultModelRef(body.modelRef));
        send(200, { defaultModel });
        return;
      }

      if (request.method === "POST" && url.pathname === "/sessions") {
        const input = await readJson(request);
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          send(400, { error: "JSON object body is required" });
          return;
        }
        if (
          typeof input.sessionId === "string" &&
          (input.sessionId.length === 0 ||
            input.sessionId.trim() !== input.sessionId ||
            /[\x00-\x1f\x7f]/.test(input.sessionId))
        ) {
          send(400, { error: "invalid sessionId: must not be empty, have leading/trailing whitespace, or contain control characters" });
          return;
        }
        if (
          typeof input.sessionId === "string" &&
          (isInternalSessionId(input.sessionId) || input.sessionId.startsWith("subagent-"))
        ) {
          send(409, { error: "internal session namespace is reserved" });
          return;
        }
        send(201, { sessionId: await host.createSession(input.config, input.sessionId) });
        return;
      }

      const session =
        /^\/sessions\/([^/]+)(?:\/(input|resume|dismiss-recovery|compact|abort|result|config|clear-queue|state|events|media))?$/.exec(
          url.pathname,
        );
      if (session) {
        let id: string;
        try {
          id = decodeURIComponent(session[1]);
        } catch {
          send(400, { error: "invalid session URI" });
          return;
        }

        if (id.startsWith("runtime:") || id.startsWith("mcp:")) {
          send(404, { error: "unknown session" });
          return;
        }

        if (
          (isSubagentSessionId(id) || id.startsWith("subagent-")) &&
          request.method === "POST" &&
          ["input", "resume", "dismiss-recovery", "compact", "abort", "config", "clear-queue"].includes(session[2] ?? "")
        ) {
          send(409, { error: "subagent sessions are closed to external mutation" });
          return;
        }

        if (request.method === "GET" && session[2] === "events") {
          await sseController.serveSessionEvents({ sessionId: id, request, response, url, corsHeaders, send });
          return;
        }

        if (request.method === "GET" && session[2] === "media") {
          await leaderProxy.proxySessionMedia({ sessionId: id, request, response, url, corsHeaders, send });
          return;
        }

        if (request.method === "GET" && session[2] === "state") {
          try {
            await host.ensureSessionLoaded(id);
          } catch (err) {
            if (err instanceof Error && err.message === "unknown session") {
              send(404, { error: "unknown session" });
              return;
            }
            throw err;
          }
          send(200, host.captureState(id));
          return;
        }

        if (request.method === "DELETE" && !session[2]) {
          send(200, await host.deleteSession(id));
          return;
        }

        if (request.method === "GET" && !session[2]) {
          const activation = host.runtime.activationId;
          const view = await host.options.store.recoveryView(id);
          if (activation !== host.runtime.activationId) throw new Error("Host activation changed during snapshot");
          const captured = host.captureState(id, view.history.head, view.config);
          send(200, { ...view, leadership: host.runtime.leadership, viewStamp: captured.viewStamp, runtime: captured.runtime });
          return;
        }

        if (request.method === "POST" && session[2] === "input") {
          const rejectInput = (status: number, value: any) => send(status, { ...value, admission: "rejected" });
          const input = await readJsonObject(request, rejectInput, { invalidJsonEnvelope: "detailed" });
          if (!input) return;
          if (typeof input.text !== "string" || typeof input.operationId !== "string" || !input.operationId) {
            rejectInput(400, { error: "text and stable operationId required" });
            return;
          }
          if (input.lane !== undefined && !["steer", "followUp"].includes(input.lane)) {
            rejectInput(400, { error: "invalid input lane" });
            return;
          }
          await host.admit(id, input.text, input.operationId, input.timestamp, input.lane, input.images);
          send(202, { accepted: true, operationId: input.operationId });
          return;
        }

        if (request.method === "POST" && session[2] === "resume") {
          await host.resume(id);
          send(202, { accepted: true });
          return;
        }

        if (request.method === "POST" && session[2] === "dismiss-recovery") {
          if (!host.dismissRecovery) {
            send(501, { error: "dismiss_recovery_unsupported" });
            return;
          }
          send(200, await host.dismissRecovery(id));
          return;
        }

        if (request.method === "POST" && session[2] === "compact") {
          if (!host.compactSession) {
            send(501, { error: "compact_session_unsupported" });
            return;
          }
          const input = await readJsonObject(request, send, { invalidJsonEnvelope: "detailed" });
          if (!input) return;
          const opts = Object.hasOwn(input, "instructions") ? { instructions: input.instructions } : {};
          send(200, await host.compactSession(id, opts));
          return;
        }

        if (request.method === "POST" && session[2] === "result") {
          const input = await readJsonObject(request, send, { invalidJsonEnvelope: "detailed" });
          if (!input) return;
          send(200, await host.readResult(id, input as { node: string; resultId: string; section?: string; offset?: number; limit?: number }));
          return;
        }

        if (request.method === "POST" && session[2] === "config") {
          const input = await readJsonObject(request, send, { invalidJsonEnvelope: "detailed" });
          if (!input) return;
          send(200, await host.configure(id, input));
          return;
        }

        if (request.method === "POST" && session[2] === "clear-queue") {
          const input = await readJsonObject(request, send, { invalidJsonEnvelope: "detailed" });
          if (!input) return;
          send(200, await host.clearQueue(id, input.operationId));
          return;
        }

        if (request.method === "POST" && session[2] === "abort") {
          const hosted = host.sessions.get(id);
          if (!hosted) {
            if (host.hasKnownSession(id)) {
              send(200, { stopped: true });
              return;
            }
            send(404, { error: "unknown session" });
            return;
          }
          await hosted.session.abort();
          send(200, { stopped: true });
          return;
        }
      }

      send(404, { error: "not_found" });
    } catch (error) {
      if (response.headersSent) {
        try {
          host.options.onError?.(error);
        } catch {
          // Ignore error reporter failure.
        }
        if (!response.destroyed && !response.writableEnded) {
          response.destroy();
        }
        return;
      }
      if (error instanceof LeaderActivationUnavailableError) {
        send(503, { error: "leader_not_ready", leadership: host.runtime.leadership });
      } else if (error instanceof StageCommitUnavailableError || error instanceof NodesRegistryReadOnlyError) {
        send(503, { error: error.message });
      } else if (error instanceof SyntaxError) {
        send(400, { error: "invalid_json", message: error.message });
      } else if (error instanceof OperatorInputError) {
        send(400, { error: error.message });
      } else if (error instanceof RequestBodyTooLargeError) {
        send(413, { error: "request_too_large" });
      } else if (error instanceof UpstreamResponseTooLargeError) {
        send(502, { error: error.message });
      } else if (error instanceof NodeHttpError) {
        send(error.status, error.body);
      } else if (
        error instanceof Error &&
        (error.message === "unknown session" || error.message.startsWith("unknown session:"))
      ) {
        send(404, { error: "unknown session" });
      } else {
        send(409, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  const safeRequestListener = (request: IncomingMessage, response: ServerResponse) => {
    void requestListener(request, response).catch((err) => {
      try {
        host.options.onError?.(err);
      } catch {
        // Ignore error reporter failure.
      }
      try {
        if (!response.destroyed && !response.writableEnded) {
          if (!response.headersSent) {
            response.writeHead(500, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "internal_server_error" }));
          } else {
            response.destroy();
          }
        }
      } catch {
        try {
          if (!response.destroyed) response.destroy();
        } catch {
          // Ignore final destroy failure.
        }
      }
    });
  };

  const server = tlsCertFile
    ? createHttpsServer(
        {
          cert: readFileSync(tlsCertFile, "utf8"),
          key: readFileSync(tlsKeyFile, "utf8"),
          minVersion: "TLSv1.2",
        },
        safeRequestListener,
      )
    : createServer(safeRequestListener);

  const unbindSync = mcpSync.bindLifecycle(() => mcpHandler.closeAllSessions());

  server.once("close", () => {
    unbindSync();
    mcpHandler.closeAllSessions();
  });

  return server;
}
