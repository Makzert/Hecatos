import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { NetworkInterfaceInfo } from "node:os";
import { dirname } from "node:path";
import {
  evaluateNodeVersionStatus,
  inspectControllerAgentRelease,
  serializeControllerRelease,
} from "./agent-release.ts";
import { normalizeQueueWaitMs } from "./execution-policy.ts";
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
    const release = probe
      ? await inspectControllerAgentRelease(cfg, { allowLocalResources: mcpController.allowLocalResources })
      : undefined;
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
          const versionStatus = release
            ? evaluateNodeVersionStatus(health, release, { allowLocalResources: mcpController.allowLocalResources })
            : undefined;
          return { ...safeNode, online: true, health, ...(versionStatus ? { versionStatus } : {}) };
        } catch (error) {
          return {
            ...safeNode,
            online: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    send(
      200,
      release
        ? { nodes, controllerRelease: serializeControllerRelease(release, mcpController.allowLocalResources) }
        : { nodes },
    );
    return true;
  }

  if (request.method === "POST" && url.pathname === "/nodes/upgrade") {
    const input = await readJsonObject(request, send);
    if (!input) return true;
    if (ensureMcpSynced) await ensureMcpSynced();
    if (!mcpController.allowLocalResources) {
      send(403, {
        error: "managed_local_resource_unsupported",
        message: "Local host resources (node_update / /nodes/upgrade) are not enabled on this host.",
      });
      return true;
    }

    const all = input.all === true;
    if (input.all !== undefined && typeof input.all !== "boolean") {
      send(400, { error: "all must be a boolean when provided" });
      return true;
    }
    if (input.force !== undefined && typeof input.force !== "boolean") {
      send(400, { error: "force must be a boolean when provided" });
      return true;
    }
    if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") {
      send(400, { error: "dryRun must be a boolean when provided" });
      return true;
    }
    if (input.stopOnError !== undefined && typeof input.stopOnError !== "boolean") {
      send(400, { error: "stopOnError must be a boolean when provided" });
      return true;
    }
    let queueWaitMs: number | undefined;
    if (input.queueWaitMs !== undefined) {
      if (typeof input.queueWaitMs !== "number" || !Number.isFinite(input.queueWaitMs) || input.queueWaitMs < 0 || input.queueWaitMs > 25_000) {
        send(400, { error: "queueWaitMs must be a number between 0 and 25000" });
        return true;
      }
      queueWaitMs = normalizeQueueWaitMs(input.queueWaitMs);
    }

    const hasNodesParam = input.nodes !== undefined;
    if (all && hasNodesParam) {
      send(400, { error: "all and nodes cannot be combined" });
      return true;
    }
    if (!all && !hasNodesParam) {
      send(400, { error: "specify either all: true or a non-empty nodes array" });
      return true;
    }

    const cfg = loadConfig();
    const configuredByName = new Map(cfg.nodes.map((n) => [n.name, n] as const));
    let targetNodes = cfg.nodes;
    if (hasNodesParam) {
      if (!Array.isArray(input.nodes) || input.nodes.length === 0) {
        send(400, { error: "nodes must be a non-empty array of node names" });
        return true;
      }
      const seen = new Set<string>();
      const resolvedTargets = [];
      for (const rawName of input.nodes) {
        if (typeof rawName !== "string" || !rawName.trim()) {
          send(400, { error: "nodes must contain non-empty node name strings" });
          return true;
        }
        const name = rawName.trim();
        if (seen.has(name)) {
          send(400, { error: `duplicate node name in request: ${name}` });
          return true;
        }
        seen.add(name);
        const found = configuredByName.get(name);
        if (!found) {
          send(400, { error: `Unknown node "${name}"` });
          return true;
        }
        resolvedTargets.push(found);
      }
      targetNodes = resolvedTargets;
    }

    const force = input.force === true;
    const dryRun = input.dryRun === true;
    const stopOnError = input.stopOnError === true;

    const reqAbort = new AbortController();
    const socket = request.socket;
    const onDisconnect = () => {
      if (!response.writableEnded) reqAbort.abort(new Error("client disconnected"));
    };
    request.once("aborted", onDisconnect);
    response.once("close", onDisconnect);
    socket?.once("close", onDisconnect);

    try {
      if (response.destroyed || (request.destroyed && !request.complete) || socket?.destroyed) {
        reqAbort.abort(new Error("client disconnected"));
        return true;
      }
      const release = await inspectControllerAgentRelease(cfg, { allowLocalResources: true });
      const serializedRelease = serializeControllerRelease(release, true);

      const probed = await Promise.all(
        targetNodes.map(async (node) => {
          try {
            const health = await callNodeHostReconcileProbe(node, "/health", {}, 4_000);
            const versionStatus = evaluateNodeVersionStatus(health, release, { allowLocalResources: true });
            return { node, online: true as const, health, versionStatus };
          } catch (error) {
            return {
              node,
              online: false as const,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      );

      type UpgradeNodeOutcome = {
        node: string;
        status:
          | "upgraded"
          | "would_upgrade"
          | "up_to_date"
          | "offline"
          | "unsupported_platform"
          | "no_local_binary"
          | "blocked_allowlist"
          | "blocked_missing_signature"
          | "rebuild_required"
          | "skipped_ahead"
          | "skipped_unknown"
          | "skipped_stopped"
          | "skipped_aborted"
          | "failed";
        previousVersion?: string;
        version?: string;
        targetVersion?: string;
        sha256?: string;
        queuedMs?: number;
        updateStatus?: string;
        reason?: string;
        error?: string;
      };

      const results: UpgradeNodeOutcome[] = [];
      const summary = {
        total: targetNodes.length,
        upgraded: 0,
        upToDate: 0,
        skipped: 0,
        failed: 0,
        ...(dryRun ? { wouldUpgrade: 0 } : {}),
      };

      let haltedByError = false;

      for (const item of probed) {
        const name = item.node.name;
        if (haltedByError) {
          summary.skipped++;
          results.push({ node: name, status: "skipped_stopped", reason: "skipped after earlier failure (stopOnError)" });
          continue;
        }
        if (reqAbort.signal.aborted) {
          summary.skipped++;
          results.push({ node: name, status: "skipped_aborted", reason: "client disconnected" });
          continue;
        }
        if (!item.online) {
          summary.failed++;
          results.push({ node: name, status: "offline", error: item.error });
          if (stopOnError && !dryRun) haltedByError = true;
          continue;
        }

        const vs = item.versionStatus;
        if (vs.unsupportedPlatform) {
          summary.failed++;
          results.push({ node: name, status: "unsupported_platform", version: vs.nodeVersion, error: vs.reason });
          if (stopOnError && !dryRun) haltedByError = true;
          continue;
        }
        if (vs.state === "no_local_binary") {
          summary.failed++;
          results.push({ node: name, status: "no_local_binary", version: vs.nodeVersion, error: vs.reason });
          if (stopOnError && !dryRun) haltedByError = true;
          continue;
        }
        if (vs.state === "rebuild_required" && !force) {
          summary.skipped++;
          results.push({ node: name, status: "rebuild_required", version: vs.nodeVersion, reason: vs.reason });
          continue;
        }
        if (vs.state === "up_to_date" && !force) {
          summary.upToDate++;
          results.push({
            node: name,
            status: "up_to_date",
            version: vs.nodeVersion,
            ...(vs.nodeSha256 ? { sha256: vs.nodeSha256 } : {}),
            reason: vs.reason,
          });
          continue;
        }
        if (vs.state === "ahead_of_controller" && !force) {
          summary.skipped++;
          results.push({
            node: name,
            status: "skipped_ahead",
            version: vs.nodeVersion,
            ...(vs.targetVersion ? { targetVersion: vs.targetVersion } : {}),
            reason: vs.reason,
          });
          continue;
        }
        if (vs.state === "unknown" && !force) {
          summary.skipped++;
          results.push({
            node: name,
            status: "skipped_unknown",
            version: vs.nodeVersion,
            reason: vs.reason,
          });
          continue;
        }
        if (item.health?.mode === "allowlist") {
          if (dryRun) {
            summary.skipped++;
            results.push({
              node: name,
              status: "blocked_allowlist",
              version: vs.nodeVersion,
              reason: "update is not permitted when --allowlist is configured",
            });
          } else {
            summary.failed++;
            results.push({
              node: name,
              status: "blocked_allowlist",
              version: vs.nodeVersion,
              error: "update is not permitted when --allowlist is configured",
            });
            if (stopOnError) haltedByError = true;
          }
          continue;
        }
        const nodeCaps = Array.isArray(item.health?.capabilities)
          ? item.health.capabilities.map((c: unknown) => String(c))
          : [];
        const platKey = `${typeof item.health?.os === "string" ? item.health.os.trim() : ""}/${typeof item.health?.arch === "string" ? item.health.arch.trim() : ""}`;
        const platArtifact = Object.hasOwn(release.artifacts, platKey)
          ? release.artifacts[platKey as keyof typeof release.artifacts]
          : undefined;
        const missingSig =
          vs.upgradeBlockedReason === "missing_update_signature" ||
          (nodeCaps.includes("update-signature-v3") && !platArtifact?.signed);
        if (missingSig) {
          const msg = "target node enforces update-signature-v3 but no valid matching .sig sidecar was found";
          if (dryRun) {
            summary.skipped++;
            results.push({ node: name, status: "blocked_missing_signature", version: vs.nodeVersion, reason: msg });
          } else {
            summary.failed++;
            results.push({ node: name, status: "blocked_missing_signature", version: vs.nodeVersion, error: msg });
            if (stopOnError) haltedByError = true;
          }
          continue;
        }

        if (dryRun) {
          summary.wouldUpgrade = (summary.wouldUpgrade ?? 0) + 1;
          results.push({
            node: name,
            status: "would_upgrade",
            previousVersion: vs.nodeVersion,
            ...(vs.targetVersion ? { targetVersion: vs.targetVersion } : {}),
            ...(vs.targetSha256 ? { sha256: vs.targetSha256 } : {}),
            reason: vs.reason,
          });
          continue;
        }

        try {
          const toolRes = await mcpHandler.executeInternalTool(
            "node_update",
            {
              node: name,
              ...(force ? { force: true } : {}),
              ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
            },
            reqAbort.signal,
          );
          const details = (toolRes.details && typeof toolRes.details === "object" ? toolRes.details : {}) as Record<string, any>;
          const text = Array.isArray(toolRes.content)
            ? toolRes.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).filter(Boolean).join("\n")
            : "";
          if (toolRes.isError) {
            summary.failed++;
            results.push({
              node: name,
              status: "failed",
              previousVersion: vs.nodeVersion,
              ...(typeof details.updateStatus === "string" ? { updateStatus: details.updateStatus } : {}),
              error: text || "node_update failed",
            });
            if (stopOnError) haltedByError = true;
          } else if (details.updateStatus === "up_to_date") {
            summary.upToDate++;
            results.push({
              node: name,
              status: "up_to_date",
              version: typeof details.version === "string" ? details.version : vs.nodeVersion,
              ...(typeof details.sha256 === "string" ? { sha256: details.sha256 } : {}),
              reason: "already running target binary",
            });
          } else {
            summary.upgraded++;
            results.push({
              node: name,
              status: "upgraded",
              previousVersion: typeof details.previousVersion === "string" ? details.previousVersion : vs.nodeVersion,
              version: typeof details.version === "string" ? details.version : vs.targetVersion,
              ...(typeof details.sha256 === "string" ? { sha256: details.sha256 } : {}),
              ...(typeof details.queuedMs === "number" ? { queuedMs: details.queuedMs } : {}),
              updateStatus: typeof details.updateStatus === "string" ? details.updateStatus : "verified",
            });
          }
        } catch (error) {
          const code = (error as { code?: unknown })?.code;
          if (code === "LEADER_NOT_READY" || code === "STAGE_COMMIT_UNAVAILABLE") {
            throw error;
          }
          summary.failed++;
          results.push({
            node: name,
            status: "failed",
            previousVersion: vs.nodeVersion,
            ...(code === "NODE_OUTCOME_UNKNOWN" ? { updateStatus: "unknown" } : {}),
            error: error instanceof Error ? error.message : String(error),
          });
          if (stopOnError) haltedByError = true;
        }
      }

      if (!response.destroyed && !response.writableEnded) {
        send(200, {
          ok: summary.failed === 0,
          dryRun,
          controllerRelease: serializedRelease,
          summary,
          results,
        });
      }
    } finally {
      request.off("aborted", onDisconnect);
      response.off("close", onDisconnect);
      socket?.off("close", onDisconnect);
    }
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
