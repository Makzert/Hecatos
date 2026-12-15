import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

function isTailscaleNamedInterface(name: string): boolean {
  return /(?:^|[^a-z])tailscale/i.test(name);
}

function isGenericTunnelInterface(name: string): boolean {
  return /^(?:utun|tun)\d*$/i.test(name);
}

function stripZoneId(address: string): string {
  const idx = address.indexOf("%");
  return idx >= 0 ? address.slice(0, idx) : address;
}

function isTailscaleIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  if (nums[0] === 100 && nums[1] === 100 && nums[2] === 100) return false;
  return nums[0] === 100 && nums[1]! >= 64 && nums[1]! <= 127;
}

function expandIpv6(address: string): number[] | null {
  const lower = address.toLowerCase();
  if (lower.includes(".")) return null;
  const halves = lower.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const full = halves.length === 2 ? [...left, ...Array<string>(missing).fill("0"), ...right] : left;
  if (full.length !== 8) return null;
  const words: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    words.push(Number.parseInt(part, 16));
  }
  return words;
}

const QUAD100_IPV6_WORDS = [0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 0x0053];

function isTailscaleIpv6(address: string): boolean {
  const words = expandIpv6(address);
  if (!words) return false;
  if (words[0] !== 0xfd7a || words[1] !== 0x115c || words[2] !== 0xa1e0) return false;
  return !words.every((w, idx) => w === QUAD100_IPV6_WORDS[idx]);
}

function extractTailscaleAddresses(infos: readonly NetworkInterfaceInfo[] | undefined): {
  ipv4?: string;
  ipv6?: string;
} {
  let ipv4: string | undefined;
  let ipv6: string | undefined;
  for (const info of infos ?? []) {
    if (info.internal) continue;
    const addr = stripZoneId(info.address);
    if (info.family === "IPv4" && !ipv4 && isTailscaleIpv4(addr)) {
      ipv4 = addr;
    } else if (info.family === "IPv6" && !ipv6 && isTailscaleIpv6(addr)) {
      ipv6 = addr;
    }
  }
  return { ipv4, ipv6 };
}

/**
 * Resolve this machine's local Tailscale interface IP using the same 3-tier
 * priority as control-plane/gateway/onboarding/network.ts.
 */
export function resolveTailscaleIp(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | undefined {
  let tier1Ipv6: string | undefined;
  let tier2UlaIpv4: string | undefined;
  let tier2UlaIpv6: string | undefined;
  let tier2PlainIpv4: string | undefined;
  let tier3Ipv6: string | undefined;

  for (const [name, infos] of Object.entries(ifaces)) {
    const { ipv4, ipv6 } = extractTailscaleAddresses(infos);
    if (!ipv4 && !ipv6) continue;

    if (isTailscaleNamedInterface(name)) {
      if (ipv4) return ipv4;
      if (ipv6 && !tier1Ipv6) tier1Ipv6 = ipv6;
      continue;
    }

    if (isGenericTunnelInterface(name)) {
      if (ipv6) {
        if (ipv4 && !tier2UlaIpv4) tier2UlaIpv4 = ipv4;
        if (!tier2UlaIpv6) tier2UlaIpv6 = ipv6;
      } else if (ipv4 && !tier2PlainIpv4) {
        tier2PlainIpv4 = ipv4;
      }
      continue;
    }

    if (ipv6 && !tier3Ipv6) {
      tier3Ipv6 = ipv6;
    }
  }

  return tier1Ipv6 ?? tier2UlaIpv4 ?? tier2UlaIpv6 ?? tier3Ipv6 ?? tier2PlainIpv4;
}

export function resolveViteHost(
  rawHost: string | undefined,
  command: "serve" | "build",
  ifaces?: NodeJS.Dict<NetworkInterfaceInfo[]>,
): string | undefined {
  if (command !== "serve") return undefined;
  const trimmed = rawHost?.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase() === "tailscale") {
    const ip = resolveTailscaleIp(ifaces);
    if (!ip) {
      throw new Error(
        "Unable to resolve local Tailscale interface IP for VITE_HOST=tailscale; ensure Tailscale is running and connected",
      );
    }
    return ip;
  }
  return trimmed;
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

/**
 * Returns true ONLY when the incoming browser `Origin` is strictly same-origin
 * with the Vite request's validated `Host` header and scheme (`x-forwarded-proto`
 * when served behind `tailscale serve`, otherwise `http:`).
 * Cross-origin requests return false so Vite leaves `Origin` untouched and
 * Brain Host / Gateway rejects them fail-closed with `403 forbidden_origin`.
 */
export function isSameOriginProxyRequest(
  originHeader: string | string[] | undefined,
  hostHeader: string | string[] | undefined,
  forwardedProto: string | string[] | undefined,
): boolean {
  if (typeof originHeader !== "string" || typeof hostHeader !== "string") return false;
  const parsedOrigin = parseHttpOrigin(originHeader);
  if (!parsedOrigin) return false;

  const rawProto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  let expectedProtocol: "http:" | "https:" = "http:";
  if (rawProto !== undefined) {
    const firstProto = rawProto.split(",")[0]?.trim().toLowerCase();
    if (firstProto !== "http" && firstProto !== "https") return false;
    expectedProtocol = `${firstProto}:`;
  }
  if (parsedOrigin.protocol !== expectedProtocol) return false;

  const trimmedHost = hostHeader.trim();
  if (!trimmedHost || /[/?#@\\\s]/.test(trimmedHost)) return false;
  try {
    const parsedHost = new URL(`${expectedProtocol}//${trimmedHost}`);
    if (parsedHost.username || parsedHost.password || parsedHost.pathname !== "/" || parsedHost.search || parsedHost.hash) {
      return false;
    }
    return parsedOrigin.host.toLowerCase() === parsedHost.host.toLowerCase();
  } catch {
    return false;
  }
}
