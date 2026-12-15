import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { NetworkInterfaceInfo } from "node:os";
import { dirname } from "node:path";
import type { McpToggleController } from "./mcp-config.ts";
import type { McpGatewayHandler } from "./mcp-server.ts";
import { callNodeHostReconcileProbe, isTailscaleHostname } from "./node-client.ts";
import { loadConfig } from "./nodes-config.ts";
import {
  activeInvites,
  bootstrapAgentDir,
  configFilePath,
  DEFAULT_INVITE_TTL_MS,
  getBootstrapConfig,
  mutateConfig,
  pruneExpiredInvites,
  type BootstrapConfig,
} from "./onboarding/config.ts";
import { lanIP, tailscaleIP } from "./onboarding/network.ts";
import { MAX_BOOTSTRAP_INVITES } from "./onboarding/server.ts";
import { constantTimeEqual } from "./onboarding/signing.ts";
import type { OnboardingTlsInfo } from "./onboarding/tls.ts";

class BootstrapInviteLimitError extends Error {
  constructor() {
    super(`Maximum ${MAX_BOOTSTRAP_INVITES} active bootstrap invites reached; revoke unused invites first`);
    this.name = "BootstrapInviteLimitError";
  }
}
import type { GatewayServices } from "./runtime.ts";
import {
  isJsonContentType,
  readJson,
  readJsonObject,
  RequestBodyTooLargeError,
} from "./http-json.ts";

export { isJsonContentType, readJson, readJsonObject, RequestBodyTooLargeError };

export function normalizeBindHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function resolveBindHost(
  rawHost: string,
  ifaces?: NodeJS.Dict<NetworkInterfaceInfo[]>,
): string {
  const normalized = normalizeBindHost(rawHost);
  if (normalized.toLowerCase() === "tailscale") {
    const ip = tailscaleIP(ifaces);
    if (!ip) {
      throw new Error(
        "Unable to resolve local Tailscale interface IP for --bind tailscale; ensure Tailscale is running and connected",
      );
    }
    return ip;
  }
  return normalized;
}

export function formatUrlHost(host: string): string {
  const bare = normalizeBindHost(host);
  return bare.includes(":") ? `[${bare}]` : bare;
}

export function isLoopbackAddress(host: string | undefined): boolean {
  if (!host) return false;
  const bare = normalizeBindHost(host).toLowerCase();
  return bare === "127.0.0.1" || bare === "localhost" || bare === "::1" || bare === "::ffff:127.0.0.1";
}

export function assertSafeBindAuth(bind: string, token: string | undefined, modeLabel: string): void {
  if (!token?.trim() && !isLoopbackAddress(bind)) {
    throw new Error(`Refusing to bind ${modeLabel} to non-loopback address ${bind} without --token / BRAIN_HOST_TOKEN`);
  }
}

export function parseRequestUrl(request: IncomingMessage): URL | undefined {
  try {
    return new URL(request.url ?? "/", "http://localhost");
  } catch {
    return undefined;
  }
}

export function parseHttpOrigin(raw: string): URL | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.origin !== raw) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function parseConfiguredOrigins(configuredOrigin?: string): string[] {
  if (!configuredOrigin) return [];
  return configuredOrigin
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function isWildcardCorsOrigin(configuredOrigin?: string): boolean {
  return parseConfiguredOrigins(configuredOrigin).includes("*");
}

export function resolveCorsOrigin(
  request: IncomingMessage,
  configuredOrigin?: string,
  options: { hasBearerToken?: boolean } = {},
): string | undefined {
  const origin = request.headers.origin;
  if (!origin || typeof origin !== "string") return undefined;

  const entries = parseConfiguredOrigins(configuredOrigin);
  if (entries.length > 0) {
    if (entries.includes("*")) return "*";
    if (entries.some((entry) => entry.toLowerCase() !== "tailscale" && entry === origin)) return origin;
    if (entries.some((entry) => entry.toLowerCase() === "tailscale")) {
      const parsed = parseHttpOrigin(origin);
      if (parsed && isTailscaleHostname(normalizeBindHost(parsed.hostname))) {
        return origin;
      }
    }
    return undefined;
  }

  const parsed = parseHttpOrigin(origin);
  if (!parsed) return undefined;
  const host = normalizeBindHost(parsed.hostname);
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return origin;
  }
  if (
    options.hasBearerToken === true &&
    isTailscaleHostname(normalizeBindHost(request.socket?.localAddress ?? "")) &&
    isTailscaleHostname(host)
  ) {
    return origin;
  }
  return undefined;
}

export function isOriginAllowed(
  request: IncomingMessage,
  configuredOrigin?: string,
  options: { hasBearerToken?: boolean } = {},
): boolean {
  if (!request.headers.origin) return true;
  return resolveCorsOrigin(request, configuredOrigin, options) !== undefined;
}

/**
 * Mitigates DNS rebinding against unauthenticated loopback listeners:
 * when no Bearer token is configured and the socket is bound to loopback,
 * require the Host header hostname to be loopback (or an explicitly configured
 * concrete CORS origin's hostname, unless corsOrigin includes "*").
 * Note: the `"tailscale"` CORS keyword intentionally does NOT wildcard-allow
 * arbitrary `*.ts.net` Host headers on unauthenticated loopback listeners.
 */
export function isHostAllowedForRequest(
  request: IncomingMessage,
  options: { hasBearerToken: boolean; configuredOrigin?: string },
): boolean {
  const entries = parseConfiguredOrigins(options.configuredOrigin);
  if (options.hasBearerToken || entries.includes("*")) return true;
  if (!isLoopbackAddress(request.socket?.localAddress)) return true;
  const rawHost = request.headers.host;
  if (!rawHost || typeof rawHost !== "string") return false;
  try {
    const parsed = new URL(`http://${rawHost}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return false;
    }
    if (isLoopbackAddress(parsed.hostname)) return true;
    const reqHostLower = normalizeBindHost(parsed.hostname).toLowerCase();
    for (const entry of entries) {
      if (entry === "*" || entry.toLowerCase() === "tailscale") continue;
      const originUrl = parseHttpOrigin(entry);
      if (originUrl && normalizeBindHost(originUrl.hostname).toLowerCase() === reqHostLower) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function buildCorsHeaders(corsOrigin: string | undefined): Record<string, string> {
  if (!corsOrigin) return {};
  return {
    "access-control-allow-origin": corsOrigin,
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, range, mcp-session-id, mcp-protocol-version",
    "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
    vary: "Origin",
  };
}

export function matchesBearer(header: string | undefined, expected: string | undefined): boolean {
  if (!expected || typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  return constantTimeEqual(header.slice("Bearer ".length), expected);
}

function validatePort(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("port must be an integer between 1 and 65535");
  }
  return value;
}

function buildOnboardPayload(
  port: number,
  invites: string[],
  running: boolean,
  agentDir: string,
  tls: OnboardingTlsInfo | null,
) {
  const hostIp = lanIP();
  return {
    running,
    port,
    lanIP: hostIp,
    agentDir,
    invites,
    invitesCount: invites.length,
    ...(tls
      ? {
          scheme: tls.scheme,
          ...(tls.spkiPin ? { spkiPin: tls.spkiPin } : {}),
          ...(tls.certSha256 ? { certSha256: tls.certSha256 } : {}),
        }
      : {}),
  };
}

function buildPinnedPsCommand(installPs1Url: string, certSha256: string): string {
  const cs7 =
    'using System;using System.Net.Http;using System.Net.Security;using System.Security.Cryptography;using System.Security.Cryptography.X509Certificates;public static class HecatosFetch7{public static string Get(string u,string p){if(string.IsNullOrEmpty(p))throw new ArgumentException("pin");var h=new HttpClientHandler();h.AllowAutoRedirect=false;h.ServerCertificateCustomValidationCallback=(r,c,ch,e)=>{if(c==null)return false;using(var a=SHA256.Create())return BitConverter.ToString(a.ComputeHash(c.GetRawCertData())).Replace("-","").Equals(p,StringComparison.OrdinalIgnoreCase);};using(h)using(var cl=new HttpClient(h))return cl.GetStringAsync(u).GetAwaiter().GetResult();}}';
  const cs5 =
    'using System;using System.Net;using System.Net.Security;using System.Security.Cryptography;using System.Security.Cryptography.X509Certificates;public sealed class HecatosPin5{readonly string _p;public HecatosPin5(string p){_p=p;}public bool Check(object s,X509Certificate c,X509Chain ch,SslPolicyErrors e){if(c==null||string.IsNullOrEmpty(_p))return false;using(var a=SHA256.Create())return BitConverter.ToString(a.ComputeHash(c.GetRawCertData())).Replace("-","").Equals(_p,StringComparison.OrdinalIgnoreCase);}}';
  return `$s=if($PSVersionTable.PSVersion.Major -ge 6){if(-not('HecatosFetch7'-as[type])){Add-Type '${cs7}'};[HecatosFetch7]::Get('${installPs1Url}','${certSha256}')}else{if(-not('HecatosPin5'-as[type])){Add-Type '${cs5}'};$prevProto=[Net.ServicePointManager]::SecurityProtocol;$prev=[Net.ServicePointManager]::ServerCertificateValidationCallback;try{[Net.ServicePointManager]::SecurityProtocol=$prevProto -bor [Net.SecurityProtocolType]::Tls12;[Net.ServicePointManager]::ServerCertificateValidationCallback=[Net.Security.RemoteCertificateValidationCallback][Delegate]::CreateDelegate([Net.Security.RemoteCertificateValidationCallback],(New-Object HecatosPin5 '${certSha256}'),'Check');irm -MaximumRedirection 0 '${installPs1Url}'}finally{[Net.ServicePointManager]::ServerCertificateValidationCallback=$prev;[Net.ServicePointManager]::SecurityProtocol=$prevProto}};iex $s`;
}

export interface SharedGatewayRouteContext {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  corsHeaders: Record<string, string>;
  send: (status: number, value: unknown) => void;
  services: GatewayServices;
  mcpController: McpToggleController;
  mcpHandler: McpGatewayHandler;
  /** Optional hook to sync authoritative replicated MCP state before serving MCP routes. */
  ensureMcpSynced?: () => Promise<void>;
}

/**
 * Handles shared gateway endpoints:
 * - GET /nodes
 * - /onboard/{status,start,stop,invite,revoke}
 * - GET /mcp/status
 * - POST /mcp/toggle
 * - POST|GET|DELETE /mcp
 * Returns true if the request was handled.
 */
export async function handleSharedGatewayRoutes(ctx: SharedGatewayRouteContext): Promise<boolean> {
  const { request, response, url, corsHeaders, send, services, mcpController, mcpHandler, ensureMcpSynced } = ctx;

  if (url.pathname === "/mcp") {
    if (ensureMcpSynced) await ensureMcpSynced();
    await mcpHandler.handleRequest(request, response, corsHeaders);
    return true;
  }

  if (request.method === "GET" && url.pathname === "/mcp/status") {
    if (ensureMcpSynced) await ensureMcpSynced();
    send(200, mcpController.status());
    return true;
  }

  if (request.method === "POST" && url.pathname === "/mcp/toggle") {
    const input = await readJsonObject(request, send);
    if (!input) return true;
    if (typeof input.enabled !== "boolean") {
      send(400, { error: "enabled (boolean) is required" });
      return true;
    }
    if (input.persist !== undefined && typeof input.persist !== "boolean") {
      send(400, { error: "persist must be a boolean when provided" });
      return true;
    }
    if (ensureMcpSynced) await ensureMcpSynced();
    try {
      const status = await mcpController.setEnabled(input.enabled, { persist: input.persist });
      send(200, status);
    } catch (error) {
      if ((error as { code?: string })?.code === "LEADER_NOT_READY") throw error;
      send(500, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  if (request.method === "GET" && url.pathname === "/nodes") {
    const probe = url.searchParams.get("probe") === "1" || url.searchParams.get("probe") === "true";
    const cfg = loadConfig();
    const nodes = await Promise.all(
      cfg.nodes.map(async (node) => {
        const safeNode = {
          name: node.name,
          url: node.url,
          transport: node.transport,
          approval: Boolean(node.approval),
          allowInsecureHttp: Boolean(node.allowInsecureHttp),
        };
        if (!probe) return safeNode;
        try {
          const health = await callNodeHostReconcileProbe(node, "/health", {}, 2500);
          return { ...safeNode, online: true, health };
        } catch (error) {
          return {
            ...safeNode,
            online: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    send(200, { nodes });
    return true;
  }

  if (url.pathname.startsWith("/onboard/")) {
    const cfg = loadConfig();
    const bootstrap = getBootstrapConfig(cfg);
    const defaultPort = bootstrap.port || 9200;
    const agentDir = bootstrapAgentDir(cfg);

    if (request.method === "GET" && url.pathname === "/onboard/status") {
      const running = services.onboarding.isRunning();
      const activePort = services.onboarding.activePort() ?? defaultPort;
      const tls = running ? (services.onboarding.tlsInfo?.() ?? null) : null;
      send(200, buildOnboardPayload(activePort, activeInvites(bootstrap), running, agentDir, tls));
      return true;
    }
    if (request.method === "POST" && url.pathname === "/onboard/start") {
      const input = await readJsonObject(request, send);
      if (!input) return true;
      let port: number;
      try {
        port = validatePort(input.port, defaultPort);
      } catch (error) {
        send(400, { error: error instanceof Error ? error.message : String(error) });
        return true;
      }
      if (!services.onboarding.isRunning()) {
        await services.onboarding.start(port, { tlsDir: dirname(configFilePath()) });
      }
      const running = services.onboarding.isRunning();
      const activePort = services.onboarding.activePort() ?? port;
      const tls = running ? (services.onboarding.tlsInfo?.() ?? null) : null;
      send(200, buildOnboardPayload(activePort, activeInvites(bootstrap), running, agentDir, tls));
      return true;
    }
    if (request.method === "POST" && url.pathname === "/onboard/stop") {
      services.onboarding.stop();
      send(200, buildOnboardPayload(defaultPort, activeInvites(bootstrap), false, agentDir, null));
      return true;
    }
    if (request.method === "POST" && url.pathname === "/onboard/invite") {
      const input = await readJsonObject(request, send);
      if (!input) return true;
      let requestedPort: number;
      try {
        requestedPort = validatePort(input.port, defaultPort);
      } catch (error) {
        send(400, { error: error instanceof Error ? error.message : String(error) });
        return true;
      }
      if (activeInvites(bootstrap).length >= MAX_BOOTSTRAP_INVITES) {
        send(409, {
          error: "too_many_bootstrap_invites",
          message: `Maximum ${MAX_BOOTSTRAP_INVITES} active bootstrap invites reached; revoke unused invites first`,
        });
        return true;
      }
      // Start the onboarding server BEFORE persisting the invite/port so a bind failure
      // never leaves behind an orphaned invite or mismatched port config.
      if (!services.onboarding.isRunning()) {
        await services.onboarding.start(requestedPort, { tlsDir: dirname(configFilePath()) });
      }
      const activePort = services.onboarding.activePort() ?? requestedPort;
      const invite = randomBytes(12).toString("base64url");
      try {
        await mutateConfig((current) => {
          const now = Date.now();
          const b = ((current as any).bootstrap ??= {}) as BootstrapConfig;
          const existing = pruneExpiredInvites(b, now);
          if (existing.length >= MAX_BOOTSTRAP_INVITES) {
            throw new BootstrapInviteLimitError();
          }
          b.port = activePort;
          b.invites = [...existing, invite];
          b.inviteExpiries = {
            ...(b.inviteExpiries && typeof b.inviteExpiries === "object" ? b.inviteExpiries : {}),
            [invite]: now + DEFAULT_INVITE_TTL_MS,
          };
        });
      } catch (error) {
        if (error instanceof BootstrapInviteLimitError) {
          send(409, { error: "too_many_bootstrap_invites", message: error.message });
          return true;
        }
        throw error;
      }
      const tls = services.onboarding.tlsInfo?.() ?? null;
      const scheme: "https" | "http" = tls?.scheme ?? "http";
      if (scheme === "https" && (!tls?.spkiPin || !tls?.certSha256)) {
        throw new Error("onboarding HTTPS server missing TLS pin metadata");
      }
      const hostIp = lanIP();
      const urlHost = formatUrlHost(hostIp);
      const installShUrl = `${scheme}://${urlHost}:${activePort}/i/${encodeURIComponent(invite)}`;
      const installPs1Url = `${scheme}://${urlHost}:${activePort}/i/${encodeURIComponent(invite)}.ps1`;
      const curlCommand =
        scheme === "https"
          ? `curl -fsS -k --pinnedpubkey '${tls!.spkiPin}' ${installShUrl} | bash`
          : `curl -fsSL ${installShUrl} | bash`;
      const psCommand =
        scheme === "https"
          ? buildPinnedPsCommand(installPs1Url, tls!.certSha256!)
          : `irm ${installPs1Url} | iex`;
      send(201, {
        invite,
        port: activePort,
        lanIP: hostIp,
        running: services.onboarding.isRunning(),
        scheme,
        ...(tls?.spkiPin ? { spkiPin: tls.spkiPin } : {}),
        ...(tls?.certSha256 ? { certSha256: tls.certSha256 } : {}),
        installShUrl,
        installPs1Url,
        curlCommand,
        psCommand,
      });
      return true;
    }
    if (request.method === "POST" && url.pathname === "/onboard/revoke") {
      const input = await readJsonObject(request, send);
      if (!input) return true;
      let remaining: string[] = [];
      await mutateConfig((current) => {
        const b = ((current as any).bootstrap ??= {}) as BootstrapConfig;
        const currentInvites: string[] = Array.isArray(b.invites) ? b.invites : [];
        if (input.all) {
          b.invites = [];
          delete b.inviteExpiries;
        } else {
          b.invites = currentInvites.filter((item) => item !== input.invite);
          if (b.inviteExpiries && typeof b.inviteExpiries === "object" && typeof input.invite === "string") {
            delete b.inviteExpiries[input.invite];
            if (Object.keys(b.inviteExpiries).length === 0) {
              delete b.inviteExpiries;
            }
          }
        }
        remaining = activeInvites(b);
      });
      const running = services.onboarding.isRunning();
      const activePort = services.onboarding.activePort() ?? defaultPort;
      const tls = running ? (services.onboarding.tlsInfo?.() ?? null) : null;
      send(200, buildOnboardPayload(activePort, remaining, running, agentDir, tls));
      return true;
    }
  }

  return false;
}
