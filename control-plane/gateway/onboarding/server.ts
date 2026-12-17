import { constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { lstat as lstatAsync, open as openAsync } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { cachedSha256File } from "../local-files.ts";
import { isValidDnsHostname, validateNodeTransport, type NodeConfig, type NodeTransport } from "../node-client.ts";
import { loadConfig } from "../nodes-config.ts";
import { bootstrapAgentDir, getBootstrapConfig, isInviteExpired, mutateConfig, type BootstrapConfig } from "./config.ts";
import { lanIP } from "./network.ts";
import { constantTimeEqual, verifyNodeAsset } from "./signing.ts";
import { parseIpOctets, resolveOnboardingTls, type OnboardingTlsInfo, type OnboardingTlsOptions } from "./tls.ts";

export type { OnboardingTlsInfo, OnboardingTlsOptions } from "./tls.ts";

export const REGISTER_BODY_MAX_BYTES = 64 * 1024;
export const MAX_BOOTSTRAP_INVITES = 64;

export interface CreateOnboardingOptions extends OnboardingTlsOptions {}

const PLATFORM_BINARY_NAME_RE = /^node-agent-(linux|darwin|windows)-(amd64|arm64)(\.exe)?$/;

export function isAllowedPlatformBinaryName(name: string): boolean {
  return PLATFORM_BINARY_NAME_RE.test(name);
}

export function isSafeServerHost(rawHost: string): boolean {
  const host = rawHost.trim();
  const match = /^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(host);
  if (!match) return false;
  if (match[1] !== undefined) {
    if (match[1].length > 1 && match[1].startsWith("0")) return false;
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  try {
    const u = new URL(`http://${host}`);
    if (!u.hostname || u.username || u.password || u.pathname !== "/" || u.search || u.hash) return false;
    if (host.startsWith("[")) {
      if (parseIpOctets(`[${u.hostname.replace(/^\[|\]$/g, "")}]`) === null) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const PLATFORM_BINARIES = [
  { name: "node-agent-linux-amd64", placeholder: "SHA256_LINUX_AMD64" },
  { name: "node-agent-linux-arm64", placeholder: "SHA256_LINUX_ARM64" },
  { name: "node-agent-darwin-amd64", placeholder: "SHA256_DARWIN_AMD64" },
  { name: "node-agent-darwin-arm64", placeholder: "SHA256_DARWIN_ARM64" },
  { name: "node-agent-windows-amd64.exe", placeholder: "SHA256_WINDOWS_AMD64" },
  { name: "node-agent-windows-arm64.exe", placeholder: "SHA256_WINDOWS_ARM64" },
] as const;

const AWS_IPV6_IMDS_OCTETS = Buffer.from("fd000ec2000000000000000000000254", "hex");
const TAILSCALE_QUAD100_IPV6_OCTETS = Buffer.from("fd7a115ca1e000000000000000000053", "hex");

function unmapIpv4(octets: Buffer): Buffer {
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

function parseCanonicalIp(rawIp: string, options: { allowZone?: boolean } = {}): Buffer | null {
  const trimmed = rawIp.trim();
  if (!trimmed) return null;
  if (!options.allowZone && trimmed.includes("%")) return null;
  const octets = parseIpOctets(trimmed);
  return octets ? unmapIpv4(octets) : null;
}

function isLoopbackIpBytes(ip: Buffer | null): boolean {
  if (!ip) return false;
  if (ip.length === 4) return ip[0] === 127;
  if (ip.length === 16) return ip.subarray(0, 15).every((b) => b === 0) && ip[15] === 1;
  return false;
}

function isLoopbackRegistrationHost(hostname: string, ip: Buffer | null): boolean {
  if (ip) return isLoopbackIpBytes(ip);
  if (!isValidDnsHostname(hostname)) return false;
  const dns = hostname.toLowerCase().replace(/\.$/, "");
  return dns === "localhost" || dns.endsWith(".localhost");
}

function isAlibabaImdsIpBytes(ip: Buffer): boolean {
  return ip.length === 4 && ip[0] === 100 && ip[1] === 100 && ip[2] === 100;
}

function isValidRemotePort(portStr: string): boolean {
  if (!/^[0-9]+$/.test(portStr)) return false;
  const n = Number(portStr);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function parsePeerIp(remoteAddr: string): Buffer | null {
  const s = remoteAddr.trim();
  if (!s) return null;
  if (s.startsWith("[")) {
    const closeIdx = s.indexOf("]");
    if (closeIdx <= 1) return null;
    const inner = s.slice(1, closeIdx);
    if (inner.includes("[") || inner.includes("]")) return null;
    const rest = s.slice(closeIdx + 1);
    if (rest !== "") {
      if (!rest.startsWith(":") || !isValidRemotePort(rest.slice(1))) return null;
    }
    const octets = parseIpOctets(`[${inner}]`);
    return octets ? unmapIpv4(octets) : null;
  }
  if (s.includes("[") || s.includes("]")) return null;
  const firstColon = s.indexOf(":");
  if (firstColon < 0) {
    if (s.includes("%")) return null;
    const octets = parseIpOctets(s);
    return octets && octets.length === 4 ? octets : null;
  }
  if (s.indexOf(":", firstColon + 1) < 0) {
    const hostPart = s.slice(0, firstColon);
    const portPart = s.slice(firstColon + 1);
    if (!isValidRemotePort(portPart) || hostPart.includes("%")) return null;
    const octets = parseIpOctets(hostPart);
    return octets && octets.length === 4 ? octets : null;
  }
  const octets = parseIpOctets(s);
  return octets ? unmapIpv4(octets) : null;
}

function isStrictDecimalIpv4(host: string): boolean {
  const parts = host.split(".");
  return (
    parts.length === 4 &&
    parts.every((p) => /^(?:0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)
  );
}

function isNonStandardNumericIPv4Host(rawHost: string): boolean {
  if (!rawHost || rawHost.startsWith("[")) return false;
  const trimmed = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
  if (!trimmed) return false;
  const parts = trimmed.split(".");
  if (parts.length < 1 || parts.length > 4) return false;
  if (!parts.every((p) => /^(?:0[xX][0-9a-fA-F]*|[0-9]+)$/.test(p))) return false;
  return !isStrictDecimalIpv4(rawHost);
}

function extractRawAuthorityHost(rawURL: string): string | null {
  const schemeMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(rawURL);
  if (!schemeMatch) return null;
  const afterScheme = rawURL.slice(schemeMatch[0].length);
  const authEnd = afterScheme.search(/[/?#\\]/);
  const authority = authEnd >= 0 ? afterScheme.slice(0, authEnd) : afterScheme;
  if (authority.includes("@")) {
    throw new Error("node URL must not contain credentials");
  }
  if (!authority) return null;
  if (authority.startsWith("[")) {
    const closeBracket = authority.indexOf("]");
    if (closeBracket <= 1) return null;
    const afterBracket = authority.slice(closeBracket + 1);
    if (afterBracket === ":") {
      throw new Error(`invalid node URL port: ${rawURL}`);
    }
    if (afterBracket !== "" && !afterBracket.startsWith(":")) {
      return null;
    }
    return authority.slice(0, closeBracket + 1);
  }
  if (authority.includes("[") || authority.includes("]")) {
    return null;
  }
  const colonIdx = authority.indexOf(":");
  if (colonIdx >= 0) {
    if (colonIdx === authority.length - 1) {
      throw new Error(`invalid node URL port: ${rawURL}`);
    }
    if (authority.indexOf(":", colonIdx + 1) >= 0) {
      return null;
    }
    return authority.slice(0, colonIdx);
  }
  return authority;
}

function isTailscaleIpBytes(ip: Buffer | null): boolean {
  if (!ip) return false;
  if (ip.length === 4) {
    if (isAlibabaImdsIpBytes(ip)) return false;
    return ip[0] === 100 && ip[1]! >= 64 && ip[1]! <= 127;
  }
  if (ip.length === 16) {
    if (ip.equals(TAILSCALE_QUAD100_IPV6_OCTETS)) return false;
    return (
      ip[0] === 0xfd &&
      ip[1] === 0x7a &&
      ip[2] === 0x11 &&
      ip[3] === 0x5c &&
      ip[4] === 0xa1 &&
      ip[5] === 0xe0
    );
  }
  return false;
}

function isUnsafeRegistrationTarget(hostname: string, ip: Buffer | null): boolean {
  if (ip) {
    if (ip.length === 4) {
      const b0 = ip[0]!;
      const b1 = ip[1]!;
      if (b0 === 0) return true;
      if (b0 === 127) return true;
      if (b0 === 169 && b1 === 254) return true;
      if (isAlibabaImdsIpBytes(ip)) return true;
      if (b0 >= 224) return true;
      return false;
    }
    if (ip.length === 16) {
      // Check ::/96 (unspecified + IPv4-compatible); ::1 must already be checked before this.
      if (ip.subarray(0, 12).every((b) => b === 0)) return true;
      if (ip[0] === 0xfe && (ip[1]! & 0xc0) === 0x80) return true;
      if (ip[0] === 0xff) return true;
      if (ip.equals(AWS_IPV6_IMDS_OCTETS) || ip.equals(TAILSCALE_QUAD100_IPV6_OCTETS)) return true;
      return false;
    }
    return true;
  }
  const dns = hostname.toLowerCase().replace(/\.$/, "");
  if (!isValidDnsHostname(hostname)) return true;
  return (
    dns === "metadata.google.internal" ||
    dns.endsWith(".metadata.google.internal") ||
    dns === "metadata.goog" ||
    dns.endsWith(".metadata.goog") ||
    dns === "instance-data" ||
    dns.endsWith(".instance-data") ||
    dns.endsWith(".internal")
  );
}

function formatCanonicalIp(octets: Buffer): string {
  if (octets.length === 4) {
    return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`;
  }
  if (isLoopbackIpBytes(octets)) return "::1";
  const groups: string[] = [];
  for (let i = 0; i < 8; i++) {
    groups.push(octets.readUInt16BE(i * 2).toString(16));
  }
  return groups.join(":");
}

export function canonicalizeRegistrationURL(rawURL: string): string {
  const parsed = new URL(rawURL);
  const urlIp = parseCanonicalIp(parsed.hostname);
  const host = urlIp && urlIp.length === 4
    ? `${urlIp[0]}.${urlIp[1]}.${urlIp[2]}.${urlIp[3]}`
    : parsed.hostname.toLowerCase().replace(/\.$/, "");
  const port = parsed.port ? `:${Number(parsed.port)}` : "";
  return `${parsed.protocol}//${host}${port}`;
}

export function validateRegistrationURL(
  rawURL: string,
  transport: NodeTransport | undefined,
  remoteAddr: string,
  nodeName = "node",
): void {
  if (rawURL.trim() !== rawURL || /[^\x20-\x7e]/.test(rawURL)) {
    throw new Error(`invalid node URL: ${rawURL}`);
  }
  if (rawURL.includes("\\")) {
    throw new Error(`invalid node URL: ${rawURL}`);
  }
  const schemePrefix = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#\\])/.exec(rawURL);
  if (!schemePrefix) {
    throw new Error(`invalid node URL: ${rawURL}`);
  }
  const rawScheme = schemePrefix[1]!.toLowerCase();
  if (rawScheme !== "http" && rawScheme !== "https") {
    throw new Error(`unsupported URL protocol for node "${nodeName}": ${schemePrefix[1]}:`);
  }
  const afterScheme = rawURL.slice(schemePrefix[1]!.length + 3);
  const pathIdx = afterScheme.search(/[/?#]/);
  if (pathIdx >= 0) {
    const tail = afterScheme.slice(pathIdx);
    if (tail.includes("?") || tail.includes("#") || (tail !== "" && tail !== "/")) {
      throw new Error("node URL must not contain a path, query, or fragment");
    }
  }
  // Extract raw authority host BEFORE WHATWG new URL() so hex/octal/shorthand IPv4
  // representations (e.g. 0xa9fea9fe, 2852039166, 0251.0376.0251.0376, 0x7f.1, 127.1, 127.0.1)
  // and percent-encoded authorities (0x7f%2e1) are rejected rather than silently canonicalized.
  const rawHost = extractRawAuthorityHost(rawURL);
  if (rawHost === null) {
    throw new Error(`invalid node URL: ${rawURL}`);
  }
  if (rawHost.includes("%")) {
    if (rawHost.startsWith("[")) {
      throw new Error("node URL host must not contain an IPv6 zone ID");
    }
    throw new Error(`invalid node URL host: ${rawHost}`);
  }
  if (isNonStandardNumericIPv4Host(rawHost)) {
    throw new Error(`refusing non-standard numeric IPv4 registration URL host: ${rawHost}`);
  }
  const rawPortMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:\[[^\]]+\]|[^/?#:]+):([0-9]+)(?:\/|$)/.exec(rawURL);
  if (rawPortMatch) {
    const portNum = Number(rawPortMatch[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`invalid node URL port: ${rawPortMatch[1]}`);
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(rawURL);
  } catch {
    throw new Error(`invalid node URL: ${rawURL}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`unsupported URL protocol for node "${nodeName}": ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password || /^https?:\/\/[^/?#]*@/i.test(rawURL)) {
    throw new Error("node URL must not contain credentials");
  }
  if (!parsed.hostname) {
    throw new Error(`invalid node URL: ${rawURL}`);
  }
  if (parsed.pathname !== "/" || parsed.search || parsed.hash || rawURL.includes("?") || rawURL.includes("#")) {
    throw new Error("node URL must not contain a path, query, or fragment");
  }
  if (parsed.port !== "") {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`invalid node URL port: ${parsed.port}`);
    }
  }
  // Check for % in parsed.hostname BEFORE calling parseIpOctets (which strips %zone).
  if (parsed.hostname.includes("%")) {
    throw new Error("node URL host must not contain an IPv6 zone ID");
  }

  const urlIp = parseCanonicalIp(parsed.hostname);
  if (!urlIp && !isValidDnsHostname(parsed.hostname)) {
    throw new Error(`invalid node URL host: ${parsed.hostname}`);
  }

  validateNodeTransport({
    name: nodeName,
    url: rawURL,
    ...(transport ? { transport } : {}),
    ...(transport === "legacy-http" ? { allowInsecureHttp: true } : {}),
  });

  const peerBytes = parsePeerIp(remoteAddr);
  if (!peerBytes) {
    throw new Error("cannot determine registration peer IP");
  }
  const peerIsLoopback = isLoopbackIpBytes(peerBytes);

  // Check loopback FIRST (before ::/96 IPv4-compatible ban), allowing ONLY when peer is also loopback.
  if (isLoopbackRegistrationHost(parsed.hostname, urlIp)) {
    if (!peerIsLoopback) {
      throw new Error("refusing loopback node URL from non-loopback peer");
    }
    return;
  }

  // Always reject unsafe targets (0.0.0.0/8, ::, multicast, 240.0.0.0/4, link-local, IMDS including 100.100.100.0/24, ::/96, metadata DNS).
  if (isUnsafeRegistrationTarget(parsed.hostname, urlIp)) {
    throw new Error(`refusing unsafe or metadata registration URL target: ${parsed.hostname}`);
  }

  // Loopback peers may ONLY register loopback targets (no blanket pass for external or Tailscale IPs).
  if (peerIsLoopback) {
    throw new Error("refusing non-loopback registration URL from loopback peer");
  }

  if (transport === "tailscale") {
    if (!urlIp || !isTailscaleIpBytes(urlIp)) {
      throw new Error("transport tailscale requires a Tailscale 100.64.0.0/10 or fd7a:115c:a1e0::/48 IP literal URL");
    }
    if (isTailscaleIpBytes(peerBytes) && !urlIp.equals(peerBytes)) {
      throw new Error("Tailscale node URL host must match Tailscale peer IP");
    }
    return;
  }

  if (!urlIp || !urlIp.equals(peerBytes)) {
    throw new Error("node URL host must match peer IP");
  }
}

/** HTTP/HTTPS server and invite rate limits belong to one gateway instance. */
export function createOnboarding(defaultOptions: CreateOnboardingOptions = {}) {
  let bootstrapServer: http.Server | https.Server | null = null;
  let bootstrapPort: number | null = null;
  let bootstrapTlsInfo: OnboardingTlsInfo | null = null;
  let generation = 0;
  let starting: Promise<void> | null = null;
  let startingServer: http.Server | https.Server | null = null;

  async function computeBinarySha256(file: string): Promise<string> {
    const info = await cachedSha256File(file, { followSymlinks: false });
    return info?.sha256 ?? "";
  }

  interface InviteRateState {
    windowStart: number;
    failures: number;
  }

  const inviteFailureWindowMs = 60_000;

  const inviteFailureLimit = 20;

  const inviteFailureMaxEntries = 4096;

  const inviteOverflowBucket = "__overflow__";

  const inviteFailures = new Map<string, InviteRateState>();

  function requestAddress(req: http.IncomingMessage): string {
    return req.socket.remoteAddress ?? "unknown";
  }

  function pruneExpiredInviteFailures(now: number): void {
    for (const [address, candidate] of inviteFailures) {
      if (now - candidate.windowStart >= inviteFailureWindowMs) inviteFailures.delete(address);
    }
  }

  function recordInviteFailure(req: http.IncomingMessage): boolean {
    const now = Date.now();
    let key = requestAddress(req);
    if (!inviteFailures.has(key) && inviteFailures.size >= inviteFailureMaxEntries) {
      pruneExpiredInviteFailures(now);
      if (inviteFailures.size >= inviteFailureMaxEntries) {
        key = inviteOverflowBucket;
      }
    }
    const current = inviteFailures.get(key);
    const state = !current || now - current.windowStart >= inviteFailureWindowMs
      ? { windowStart: now, failures: 0 }
      : current;
    if (state.failures >= inviteFailureLimit) {
      inviteFailures.set(key, state);
      return false;
    }
    state.failures++;
    inviteFailures.set(key, state);
    return true;
  }

  function inviteRateLimited(req: http.IncomingMessage): boolean {
    const now = Date.now();
    let key = requestAddress(req);
    let current = inviteFailures.get(key);
    if (!current && inviteFailures.size >= inviteFailureMaxEntries) {
      key = inviteOverflowBucket;
      current = inviteFailures.get(key);
    }
    if (!current) return false;
    if (now - current.windowStart >= inviteFailureWindowMs) {
      inviteFailures.delete(key);
      return false;
    }
    return current.failures >= inviteFailureLimit;
  }

  function inviteValid(req: http.IncomingMessage, bootstrap: BootstrapConfig, code: string, requireHeader: boolean): boolean {
    if (inviteRateLimited(req)) return false;
    if (!code || (requireHeader && req.headers["x-onboard-invite"] !== code)) {
      recordInviteFailure(req);
      return false;
    }
    const invites = (bootstrap.invites ?? []).slice(0, MAX_BOOTSTRAP_INVITES);
    const matched = invites.find((invite) => constantTimeEqual(invite, code));
    const valid = Boolean(matched) && !isInviteExpired(bootstrap, matched!);
    if (!valid) recordInviteFailure(req);
    return valid;
  }

  function closeServerHard(server: http.Server | https.Server): void {
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    server.close();
  }

  function createBootstrapHandler(
    port: number,
    expectedGeneration?: number,
    getTlsInfo?: () => OnboardingTlsInfo | null,
  ): http.RequestListener {
    const isStopped = () => expectedGeneration !== undefined && expectedGeneration !== generation;
    const rejectStopped = (res: http.ServerResponse) => {
      res.writeHead(503, { "content-type": "application/json", "connection": "close" });
      res.end(JSON.stringify({ error: "onboarding server stopped" }));
    };
    return async (req, res) => {
      try {
        if (isStopped()) {
          rejectStopped(res);
          return;
        }
        const url = new URL(req.url ?? "/", "http://localhost");
        const cfg = loadConfig();
        const bootstrap = getBootstrapConfig(cfg);
        const agentDir = bootstrapAgentDir(cfg);

        if (req.method === "GET" && url.pathname === "/health") {
          const tls = getTlsInfo?.() ?? { scheme: "http" as const };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              server: "node-onboard",
              scheme: tls.scheme,
              ...(tls.spkiPin ? { spkiPin: tls.spkiPin } : {}),
              ...(tls.certSha256 ? { certSha256: tls.certSha256 } : {}),
            }),
          );
          return;
        }

        if (req.method === "GET" && url.pathname.startsWith("/i/")) {
          let code: string;
          try {
            code = decodeURIComponent(url.pathname.slice(3));
          } catch {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid invite code" }));
            return;
          }
          let scriptName = "install.sh";
          if (code.endsWith(".ps1")) {
            code = code.slice(0, -4);
            scriptName = "install.ps1";
          }
          if (!inviteValid(req, bootstrap, code, false)) {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid invite code" }));
            return;
          }
          const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
          const serverHost = rawHost || `${lanIP()}:${port}`;
          if (!isSafeServerHost(serverHost)) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid Host header" }));
            return;
          }
          const shaEntries = await Promise.all(
            PLATFORM_BINARIES.map(async (entry) => [
              entry.placeholder,
              await computeBinarySha256(join(agentDir, entry.name)),
            ] as const),
          );
          const tls = getTlsInfo?.() ?? null;
          const scheme = tls?.scheme ?? "http";
          const tlsPin = scheme === "https" ? (tls?.spkiPin ?? "") : "";
          const certSha256 = scheme === "https" ? (tls?.certSha256 ?? "") : "";
          const replacements: Record<string, string> = {
            SERVER: serverHost,
            INVITE: code,
            SCHEME: scheme,
            TLS_PIN: tlsPin,
            CERT_SHA256: certSha256,
            ...Object.fromEntries(shaEntries),
          };
          const script = readFileSync(join(agentDir, scriptName), "utf8").replace(
            /\{\{(SERVER|INVITE|SCHEME|TLS_PIN|CERT_SHA256|SHA256_LINUX_AMD64|SHA256_LINUX_ARM64|SHA256_DARWIN_AMD64|SHA256_DARWIN_ARM64|SHA256_WINDOWS_AMD64|SHA256_WINDOWS_ARM64)\}\}/g,
            (_, key: string) => replacements[key] ?? "",
          );
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
          res.end(script);
          return;
        }

        if (req.method === "GET" && url.pathname === "/install") {
          res.writeHead(410, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "此安装入口已停用，请改用 /i/<邀请码>。" }));
          return;
        }

        if (req.method === "GET" && url.pathname === "/install.ps1") {
          res.writeHead(410, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "此安装入口已停用，请改用 /i/<邀请码>.ps1。" }));
          return;
        }

        if (req.method === "GET" && url.pathname.startsWith("/binary/")) {
          const name = url.pathname.slice("/binary/".length);
          const invite = req.headers["x-onboard-invite"];
          const authorized = (typeof invite === "string" && inviteValid(req, bootstrap, invite, true))
            || verifyNodeAsset(cfg, url.searchParams.get("node") ?? "", name, url.searchParams.get("exp") ?? "", url.searchParams.get("sig") ?? "");
          if (!authorized) {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "onboarding authorization required" }));
            return;
          }
          if (!isAllowedPlatformBinaryName(name)) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "unknown binary" }));
            return;
          }
          const file = join(agentDir, name);
          const hasNoFollow = typeof fsConstants.O_NOFOLLOW === "number" && fsConstants.O_NOFOLLOW !== 0;
          const openFlags = fsConstants.O_RDONLY | (hasNoFollow ? fsConstants.O_NOFOLLOW : 0);
          let fh: Awaited<ReturnType<typeof openAsync>> | undefined;
          let fileSize: bigint;
          try {
            fh = await openAsync(file, openFlags);
            const st = await fh.stat({ bigint: true });
            if (!st.isFile()) throw new Error("not a file");
            if (!hasNoFollow) {
              const ls = await lstatAsync(file, { bigint: true });
              if (!ls.isFile() || ls.dev !== st.dev || ls.ino !== st.ino) {
                throw new Error("symlink is not permitted");
              }
            }
            fileSize = st.size;
          } catch {
            await fh?.close().catch(() => {});
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: `not built: ${name} (run build-all.sh)` }));
            return;
          }
          let stream: ReturnType<typeof fh.createReadStream>;
          try {
            res.writeHead(200, { "content-type": "application/octet-stream", "content-length": fileSize.toString() });
            stream = fh.createReadStream({ autoClose: true });
          } catch {
            await fh.close().catch(() => {});
            if (!res.writableEnded) res.destroy();
            return;
          }
          res.on("close", () => {
            if (!stream.destroyed) stream.destroy();
          });
          await new Promise<void>((resolveStream) => {
            stream.on("error", () => {
              if (!res.writableEnded) res.destroy();
              resolveStream();
            });
            res.on("finish", () => resolveStream());
            res.on("close", () => resolveStream());
            stream.pipe(res);
          });
          return;
        }

        if (req.method === "GET" && url.pathname === "/welcome") {
          if (!inviteValid(req, bootstrap, req.headers["x-onboard-invite"]?.toString() ?? "", true)) {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "onboarding authorization required" }));
            return;
          }
          const welcomeFile = getBootstrapConfig(cfg).welcomeFile;
          if (!welcomeFile) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "welcome file not configured" }));
            return;
          }
          if (!existsSync(welcomeFile)) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "welcome file unreadable" }));
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(readFileSync(welcomeFile));
          return;
        }

        if (req.method === "POST" && url.pathname === "/register") {
          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > REGISTER_BODY_MAX_BYTES) {
              res.writeHead(413, { "content-type": "application/json", "connection": "close" });
              res.end(JSON.stringify({ error: "request body too large" }), () => req.destroy());
              return;
            }
            chunks.push(buffer);
          }
          const raw = Buffer.concat(chunks, bytes).toString("utf8");
          let data: any = {};
          try {
            data = JSON.parse(raw || "{}");
          } catch {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid JSON" }));
            return;
          }
          const inviteCode = String(data.invite ?? "");
          if (!inviteValid(req, bootstrap, inviteCode, true)) {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid invite code" }));
            return;
          }
          const name = String(data.name ?? "node").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 32) || "node";
          const token = String(data.token ?? "");
          if (!token) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "token is required" }));
            return;
          }
          const remoteAddr = req.socket.remoteAddress ?? "";
          const peerBytes = parsePeerIp(remoteAddr);
          let nodeUrl: string;
          if (data.url === undefined || data.url === null || data.url === "") {
            if (!peerBytes) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "cannot determine peer IP for default node URL" }));
              return;
            }
            const peerIp = formatCanonicalIp(peerBytes);
            const peerHost = peerIp.includes(":") ? `[${peerIp}]` : peerIp;
            nodeUrl = `http://${peerHost}:18789`;
          } else if (typeof data.url === "string") {
            nodeUrl = data.url;
          } else {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid node URL" }));
            return;
          }
          const requestedTransport = data.transport === undefined || data.transport === null || data.transport === ""
            ? undefined
            : String(data.transport);
          if (requestedTransport !== undefined && !["https", "tailscale", "legacy-http"].includes(requestedTransport)) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: `unsupported transport: ${requestedTransport}` }));
            return;
          }
          const transport = requestedTransport as NodeTransport | undefined;
          try {
            validateRegistrationURL(nodeUrl, transport, remoteAddr, name);
            nodeUrl = canonicalizeRegistrationURL(nodeUrl);
          } catch (e) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
            return;
          }
          const node: NodeConfig = { name, url: nodeUrl, token, approval: true, ...(transport ? { transport } : {}) };
          if (transport === "legacy-http") node.allowInsecureHttp = true;
          if (isStopped()) {
            rejectStopped(res);
            return;
          }
          try {
            await mutateConfig((current) => {
              // Validate again under the same transaction as registration:
              // an invite may have been revoked, consumed concurrently, or expired while reading the body.
              const now = Date.now();
              const b = ((current as any).bootstrap ??= {}) as BootstrapConfig;
              const currentInvites = Array.isArray(b.invites) ? b.invites : [];
              const matchedInvite = currentInvites.find((item) => typeof item === "string" && constantTimeEqual(item, inviteCode));
              if (!matchedInvite) throw new Error("invite revoked");
              if (isInviteExpired(b, matchedInvite, now)) throw new Error("invite expired");
              const existing = current.nodes.find((n) => n.name === name);
              if (
                existing &&
                !(existing.token.length > 0 && constantTimeEqual(existing.token, token))
              ) {
                throw new Error(`node "${name}" already exists and cannot be replaced`);
              }
              b.invites = currentInvites.filter((item) => item !== matchedInvite);
              if (b.inviteExpiries && typeof b.inviteExpiries === "object") {
                delete b.inviteExpiries[matchedInvite];
                if (Object.keys(b.inviteExpiries).length === 0) {
                  delete b.inviteExpiries;
                }
              }
              const nextNode: NodeConfig = { ...node, approval: existing ? existing.approval : true };
              current.nodes = [...current.nodes.filter((n) => n.name !== name), nextNode];
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            const status = msg === "invite revoked" || msg === "invite expired"
              ? 403
              : msg.includes("cannot be replaced")
                ? 409
                : 503;
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: msg }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, name, url: nodeUrl, ...(transport ? { transport } : {}) }));
          return;
        }

        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: String(e instanceof Error ? e.message : e) }));
        } else {
          res.end();
        }
      }
    };
  }

  function startBootstrapServer(port: number, startOptions?: CreateOnboardingOptions): Promise<void> {
    if (bootstrapServer) return Promise.resolve();
    if (starting) return starting;

    let resolvedTls: ReturnType<typeof resolveOnboardingTls>;
    try {
      const mergedOpts: CreateOnboardingOptions = { ...(defaultOptions ?? {}) };
      if (startOptions) {
        for (const [k, v] of Object.entries(startOptions) as [keyof CreateOnboardingOptions, unknown][]) {
          if (v !== undefined) (mergedOpts as Record<string, unknown>)[k] = v;
        }
      }
      const bootstrap = getBootstrapConfig(loadConfig());
      resolvedTls = resolveOnboardingTls(mergedOpts, bootstrap);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }

    const gen = ++generation;
    const serverTlsInfo = resolvedTls.info;
    const handler = createBootstrapHandler(port, gen, () => serverTlsInfo);
    const server: http.Server | https.Server =
      resolvedTls.mode === "https"
        ? https.createServer(
            {
              cert: resolvedTls.material.certPem,
              key: resolvedTls.material.keyPem,
              minVersion: "TLSv1.2",
            },
            handler,
          )
        : http.createServer(handler);
    if (resolvedTls.mode === "https") {
      server.on("tlsClientError", () => {});
    }
    startingServer = server;

    const startPromise = new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        server.off("listening", onListening);
        server.off("error", onError);
        server.off("close", onClose);
        if (startingServer === server) {
          startingServer = null;
          starting = null;
        }
      };

      const onListening = () => {
        cleanup();
        server.on("error", (err) => {
          console.warn("[onboarding] server error:", err.message);
        });
        if (gen !== generation) {
          closeServerHard(server);
          resolve();
          return;
        }
        bootstrapServer = server;
        const addr = server.address();
        bootstrapPort = typeof addr === "object" && addr ? addr.port : port;
        bootstrapTlsInfo = serverTlsInfo;
        resolve();
      };

      const onError = (err: Error) => {
        cleanup();
        if (server.listening) server.close();
        reject(err);
      };

      const onClose = () => {
        cleanup();
        resolve();
      };

      server.once("listening", onListening);
      server.once("error", onError);
      server.once("close", onClose);
      try {
        server.listen(port, "0.0.0.0");
      } catch (err) {
        onError(err instanceof Error ? err : new Error(String(err)));
      }
    });

    if (startingServer === server) {
      starting = startPromise;
    }
    return startPromise;
  }
  return {
    createBootstrapHandler,
    start: startBootstrapServer,
    isRunning: () => bootstrapServer !== null,
    activePort: () => bootstrapPort,
    tlsInfo: () => bootstrapTlsInfo,
    stop() {
      generation++;
      bootstrapTlsInfo = null;
      if (startingServer) {
        const pending = startingServer;
        startingServer = null;
        starting = null;
        closeServerHard(pending);
      }
      if (bootstrapServer) {
        const active = bootstrapServer;
        bootstrapServer = null;
        bootstrapPort = null;
        closeServerHard(active);
      }
    },
  };
}

export type Onboarding = ReturnType<typeof createOnboarding>;
