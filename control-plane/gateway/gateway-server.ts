import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  buildCorsHeaders,
  handleSharedGatewayRoutes,
  isHostAllowedForRequest,
  isOriginAllowed,
  isWildcardCorsOrigin,
  matchesBearer,
  parseRequestUrl,
  RequestBodyTooLargeError,
  resolveCorsOrigin,
} from "./http-routes.ts";
import { McpToggleController, resolveInitialMcpEnabled } from "./mcp-config.ts";
import { createMcpGatewayHandler, type McpGatewayHandler } from "./mcp-server.ts";
import { NodeHttpError } from "./node-client.ts";
import { loadConfig } from "./nodes-config.ts";
import { createGatewayServices, type GatewayServices } from "./runtime.ts";

export interface GatewayServerOptions {
  /** Bearer token required on all requests when set. */
  bearerToken?: string;
  /** Explicit CORS Access-Control-Allow-Origin override (defaults to loopback origins). */
  corsOrigin?: string;
  /** Allow controller-local resource tools (node_upload/node_download/node_update). Default true. */
  allowLocalResources?: boolean;
  /** Initial MCP enabled state (default true in gateway-only mode). */
  mcpEnabled?: boolean;
  /** Persist MCP toggle changes into nodes.json (default false in gateway-only mode). */
  persistMcpConfig?: boolean;
  /** Optional custom McpToggleController (shared across lifecycle/tests). */
  mcpController?: McpToggleController;
  /** Optional custom GatewayServices (defaults to a fresh createGatewayServices() instance). */
  services?: GatewayServices;
  /** Optional MCP session idle cache TTL override in ms (defaults to 2 hours). */
  mcpSessionIdleTtlMs?: number;
}

export interface GatewayServerHandle {
  server: Server;
  mcpController: McpToggleController;
  mcpHandler: McpGatewayHandler;
  services: GatewayServices;
  close(): Promise<void>;
}

/**
 * Lightweight Brain-free HTTP server for `--gateway-only` mode.
 * Serves `/health`, `/nodes`, `/onboard/*`, `/mcp`, `/mcp/status`, `/mcp/toggle`
 * without instantiating ManagedBrainHost, embedded Go Raft, or LlmProvider.
 */
export function createGatewayServer(options: GatewayServerOptions = {}): GatewayServerHandle {
  const services = options.services ?? createGatewayServices();
  const allowLocalResources = options.allowLocalResources ?? true;
  const mcpController =
    options.mcpController ??
    new McpToggleController({
      mode: "gateway-only",
      initialEnabled: resolveInitialMcpEnabled({
        mode: "gateway-only",
        explicit: options.mcpEnabled,
        envValue: process.env.HECATOS_MCP_ENABLED,
      }),
      allowLocalResources,
      persistConfig: options.persistMcpConfig ?? false,
    });
  const mcpHandler = createMcpGatewayHandler(
    services,
    mcpController,
    options.mcpSessionIdleTtlMs !== undefined ? { sessionIdleTtlMs: options.mcpSessionIdleTtlMs } : {},
  );

  const requestListener = async (request: IncomingMessage, response: ServerResponse) => {
    const hasBearerToken = Boolean(options.bearerToken);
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

    if (options.bearerToken && !matchesBearer(request.headers.authorization, options.bearerToken)) {
      send(401, { error: "unauthorized" });
      return;
    }

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        const cfg = loadConfig();
        const mcp = mcpController.status();
        send(200, {
          ok: true,
          mode: "gateway-only",
          executable: true,
          nodesCount: cfg.nodes.length,
          mcp: {
            enabled: mcp.enabled,
            authoritative: true,
            endpoint: mcp.endpoint,
            activeSessions: mcp.activeSessions,
            allowLocalResources: mcp.allowLocalResources,
          },
        });
        return;
      }

      const handled = await handleSharedGatewayRoutes({
        request,
        response,
        url,
        corsHeaders,
        send,
        services,
        mcpController,
        mcpHandler,
      });
      if (handled) return;

      if (
        url.pathname === "/models" ||
        url.pathname === "/events" ||
        url.pathname === "/sessions" ||
        url.pathname.startsWith("/sessions/")
      ) {
        send(503, {
          error: "gateway_only_mode",
          message: "Brain endpoints are disabled in --gateway-only mode. Start Hecatos without --gateway-only for full Brain sessions.",
        });
        return;
      }

      send(404, { error: "not_found" });
    } catch (error) {
      if (response.headersSent) {
        try {
          console.error(error);
        } catch {
          // Ignore console error failure.
        }
        if (!response.destroyed && !response.writableEnded) {
          response.destroy();
        }
        return;
      }
      if (error instanceof RequestBodyTooLargeError) send(413, { error: "request_too_large" });
      else if (error instanceof NodeHttpError) send(error.status, error.body);
      else send(409, { error: error instanceof Error ? error.message : String(error) });
    }
  };

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void requestListener(request, response).catch((err) => {
      try {
        console.error(err);
      } catch {
        // Ignore console error failure.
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
  });

  return {
    server,
    mcpController,
    mcpHandler,
    services,
    async close() {
      mcpHandler.closeAllSessions();
      services.onboarding.stop();
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
