import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline, Readable } from "node:stream";
import { RequestBodyTooLargeError } from "../gateway/http-json.ts";
import { callNodeMediaTicket, validateNodeTransport } from "../gateway/node-client.ts";
import { getNode } from "../gateway/nodes-config.ts";
import { createEnvHecatosFetch } from "./tls-fetch.ts";
import { isProviderLeaderRoute, providerForwardOriginHeader } from "./provider-management.ts";

const MCP_FORWARD_TIMEOUT_MS = 310_000;
const NODES_UPGRADE_FORWARD_TIMEOUT_MS = 600_000;
export const MAX_FORWARD_INFLIGHT = 64;
export const MAX_FORWARD_RESPONSE_BYTES = 16 * 1024 * 1024;

export class UpstreamResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`forwarded leader response exceeded ${maxBytes} bytes`);
    this.name = "UpstreamResponseTooLargeError";
  }
}

export async function readBoundedResponseBuffer(upstream: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = Number(upstream.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await upstream.body?.cancel().catch(() => {});
    throw new UpstreamResponseTooLargeError(maxBytes);
  }
  if (!upstream.body) {
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.length > maxBytes) throw new UpstreamResponseTooLargeError(maxBytes);
    return buf;
  }
  const reader = upstream.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new UpstreamResponseTooLargeError(maxBytes);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function readRawForwardBody(request: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    size += buf.length;
    if (size > 4 * 1024 * 1024) throw new RequestBodyTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface HostLeaderProxyHost {
  readonly options: {
    readonly peerHosts?: Record<string, string>;
  };
  readonly runtime: {
    readonly executable: boolean;
    readonly leadership?: {
      readonly leaderUrl?: string;
      readonly leaderHostUrl?: string;
    };
  };
  hasConfirmedMedia(sessionId: string, node: string, remotePath: string): Promise<boolean>;
}

export interface HostLeaderProxy {
  handleFollowerForwarding(ctx: {
    request: IncomingMessage;
    response: ServerResponse;
    url: URL;
    corsHeaders: Record<string, string>;
    send: (status: number, value: unknown) => void;
  }): Promise<boolean>;
  proxySessionMedia(ctx: {
    sessionId: string;
    request: IncomingMessage;
    response: ServerResponse;
    url: URL;
    corsHeaders: Record<string, string>;
    send: (status: number, value: unknown) => void;
  }): Promise<void>;
}

export function createHostLeaderProxy(
  host: HostLeaderProxyHost,
  options: { caFile?: string; clientCertFile?: string; clientKeyFile?: string } = {},
): HostLeaderProxy {
  // Keep peer Brain forwarding (mTLS when configured) strictly isolated from
  // Node Agent media streaming (never sends Brain mTLS client cert to Node Agents).
  const forwardFetch = createEnvHecatosFetch({
    caFile: options.caFile,
    clientCertFile: options.clientCertFile,
    clientKeyFile: options.clientKeyFile,
    includeClientCert: true,
  });
  const mediaFetch = createEnvHecatosFetch({
    caFile: options.caFile,
    includeClientCert: false,
  });

  let forwardInflight = 0;

  async function handleFollowerForwarding(ctx: {
    request: IncomingMessage;
    response: ServerResponse;
    url: URL;
    corsHeaders: Record<string, string>;
    send: (status: number, value: unknown) => void;
  }): Promise<boolean> {
    if (host.runtime.executable) return false;
    const { request, response, url, corsHeaders, send } = ctx;
    const leader = host.runtime.leadership?.leaderUrl;
    const peer =
      host.runtime.leadership?.leaderHostUrl ??
      (leader ? host.options.peerHosts?.[leader.replace(/\/$/, "")] : undefined);
    const isStreamingOrBinary = /^\/sessions\/[^/]+\/(events|media)$/.test(url.pathname);
    const isMcpRoute =
      url.pathname === "/mcp" ||
      url.pathname === "/mcp/status" ||
      url.pathname === "/mcp/toggle" ||
      url.pathname === "/mcp/unresolved" ||
      url.pathname === "/mcp/reconcile";
    const isProviderRoute = isProviderLeaderRoute(request.method, url.pathname);
    if (
      peer &&
      !isStreamingOrBinary &&
      request.headers["x-hecatos-forwarded"] !== "1" &&
      (url.pathname.startsWith("/sessions") ||
        url.pathname === "/models" ||
        url.pathname === "/models/default" ||
        url.pathname === "/nodes" ||
        url.pathname === "/nodes/upgrade" ||
        url.pathname.startsWith("/onboard/") ||
        isMcpRoute ||
        isProviderRoute)
    ) {
      if (forwardInflight >= MAX_FORWARD_INFLIGHT) {
        send(429, { error: "too_many_forwarded_requests", message: "Too many concurrent leader-forwarded requests" });
        return true;
      }
      forwardInflight++;
      const forwardAbort = new AbortController();
      const socket = request.socket;
      const onClose = () => {
        if (!response.writableEnded) forwardAbort.abort();
      };
      response.once("close", onClose);
      request.once("aborted", onClose);
      socket?.once("close", onClose);
      try {
        if (response.destroyed || (request.destroyed && !request.complete)) {
          forwardAbort.abort();
          return true;
        }
        const forwardMethod = request.method ?? "GET";
        const hasBody = forwardMethod !== "GET" && forwardMethod !== "HEAD" && forwardMethod !== "DELETE";
        let body: string | undefined;
        if (hasBody) {
          try {
            body = await readRawForwardBody(request);
          } catch (error) {
            if (error instanceof RequestBodyTooLargeError) {
              send(413, { error: "request_too_large" });
              return true;
            }
            send(400, { error: error instanceof Error ? error.message : String(error) });
            return true;
          }
        }
        if (forwardAbort.signal.aborted || response.destroyed) {
          return true;
        }
        const isCompactSessionRoute = /^\/sessions\/[^/]+\/compact$/.test(url.pathname);
        const timeoutMs =
          url.pathname === "/nodes/upgrade"
            ? NODES_UPGRADE_FORWARD_TIMEOUT_MS
            : url.pathname === "/mcp"
              ? MCP_FORWARD_TIMEOUT_MS
              : isCompactSessionRoute
                ? 45_000
                : url.pathname === "/mcp/unresolved" || url.pathname === "/mcp/reconcile"
                  ? 30_000
                  : url.pathname === "/nodes" ||
                      url.pathname === "/models/default" ||
                      url.pathname === "/providers/custom" ||
                      url.pathname === "/providers/custom/models" ||
                      url.pathname === "/providers/custom/refresh"
                    ? 15_000
                    : 10_000;
        const forwardHeaders: Record<string, string> = {
          "x-hecatos-forwarded": "1",
          ...(hasBody && typeof request.headers["content-type"] === "string"
            ? { "content-type": request.headers["content-type"] }
            : hasBody && !isMcpRoute && url.pathname !== "/models/default" && !isCompactSessionRoute
              ? { "content-type": "application/json" }
              : {}),
          ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
          ...(isProviderRoute ? providerForwardOriginHeader(request.headers.origin) : {}),
        };
        if (typeof request.headers["mcp-session-id"] === "string") {
          forwardHeaders["mcp-session-id"] = request.headers["mcp-session-id"];
        }
        if (typeof request.headers["mcp-protocol-version"] === "string") {
          forwardHeaders["mcp-protocol-version"] = request.headers["mcp-protocol-version"];
        }
        try {
          const upstream = await forwardFetch(`${peer.replace(/\/$/, "")}${url.pathname}${url.search}`, {
            method: forwardMethod,
            body,
            headers: forwardHeaders,
            redirect: "error",
            signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), forwardAbort.signal]),
          });
          const outHeaders: Record<string, string> = {
            ...corsHeaders,
          };
          const upstreamContentType = upstream.headers.get("content-type");
          if (upstreamContentType) outHeaders["content-type"] = upstreamContentType;
          const upstreamMcpSid = upstream.headers.get("mcp-session-id");
          if (upstreamMcpSid) outHeaders["mcp-session-id"] = upstreamMcpSid;
          const upstreamMcpProto = upstream.headers.get("mcp-protocol-version");
          if (upstreamMcpProto) outHeaders["mcp-protocol-version"] = upstreamMcpProto;
          const upstreamAllow = upstream.headers.get("allow");
          if (upstreamAllow) outHeaders["allow"] = upstreamAllow;
          const payload = await readBoundedResponseBuffer(upstream, MAX_FORWARD_RESPONSE_BYTES);
          if (!response.destroyed && !response.writableEnded) {
            response.writeHead(upstream.status, outHeaders);
            response.end(payload);
          }
          return true;
        } catch (error) {
          if (!response.destroyed && !response.writableEnded) {
            send(502, {
              error: "leader_forward_failed",
              message: error instanceof Error ? error.message : String(error),
              leaderHostUrl: peer,
            });
          }
          return true;
        }
      } finally {
        response.off("close", onClose);
        request.off("aborted", onClose);
        socket?.off("close", onClose);
        forwardInflight--;
      }
    }
    send(503, {
      error: "leader_not_ready",
      leadership: host.runtime.leadership,
      ...(peer ? { leaderHostUrl: peer } : {}),
    });
    return true;
  }

  async function proxySessionMedia(ctx: {
    sessionId: string;
    request: IncomingMessage;
    response: ServerResponse;
    url: URL;
    corsHeaders: Record<string, string>;
    send: (status: number, value: unknown) => void;
  }): Promise<void> {
    const { sessionId, request, response, url, corsHeaders, send } = ctx;
    const nodeName = url.searchParams.get("node") ?? "";
    const remotePath = url.searchParams.get("path") ?? "";
    if (!nodeName || !remotePath) {
      send(400, { error: "node and path query parameters are required" });
      return;
    }
    if (!(await host.hasConfirmedMedia(sessionId, nodeName, remotePath))) {
      send(403, { error: "media reference is not confirmed in this session" });
      return;
    }
    const cfg = getNode(nodeName);
    if (!cfg) {
      send(404, { error: `unknown node: ${nodeName}` });
      return;
    }
    validateNodeTransport(cfg);
    const ticketResult = await callNodeMediaTicket(cfg, remotePath, 15_000);
    const ticket = typeof ticketResult?.ticket === "string" ? ticketResult.ticket : "";
    if (!ticket) {
      send(502, { error: "node did not return a media ticket" });
      return;
    }
    const mediaUrl = `${cfg.url.replace(/\/+$/, "")}/media?ticket=${encodeURIComponent(ticket)}`;
    const upstreamHeaders: Record<string, string> = {};
    if (typeof request.headers.range === "string") upstreamHeaders.range = request.headers.range;
    const upstreamAbort = new AbortController();
    const abortUpstream = () => upstreamAbort.abort();
    response.once("close", abortUpstream);
    request.once("aborted", abortUpstream);
    const headerTimer = setTimeout(() => upstreamAbort.abort(), 15_000);
    let upstream: Response;
    try {
      upstream = await mediaFetch(mediaUrl, {
        method: "GET",
        headers: upstreamHeaders,
        signal: upstreamAbort.signal,
        redirect: "error",
      });
    } finally {
      clearTimeout(headerTimer);
    }
    if (!upstream.ok && upstream.status !== 206) {
      await upstream.body?.cancel().catch(() => {});
      response.off("close", abortUpstream);
      request.off("aborted", abortUpstream);
      send(upstream.status, { error: `node media fetch failed (${upstream.status})` });
      return;
    }
    const outHeaders: Record<string, string> = {
      "cache-control": "private, max-age=300",
      ...corsHeaders,
    };
    for (const headerName of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const val = upstream.headers.get(headerName);
      if (val) outHeaders[headerName] = val;
    }
    response.writeHead(upstream.status, outHeaders);
    if (upstream.body) {
      const nodeStream = Readable.fromWeb(upstream.body as any);
      pipeline(nodeStream, response, (err) => {
        response.off("close", abortUpstream);
        request.off("aborted", abortUpstream);
        if (err && !response.destroyed) {
          response.destroy();
        }
      });
    } else {
      response.off("close", abortUpstream);
      request.off("aborted", abortUpstream);
      response.end();
    }
  }

  return {
    handleFollowerForwarding,
    proxySessionMedia,
  };
}
