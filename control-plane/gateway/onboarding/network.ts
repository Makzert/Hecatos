import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { request } from "node:https";
import { isTailscaleHostname } from "../node-client.ts";
import type { BootstrapConfig } from "./config.ts";

function isVirtualInterface(name: string): boolean {
  // Never advertise VPN/tunnel addresses (notably OpenVPN's utun/tun/tap).
  return /^(lo|utun|tun|tap|tailscale|docker|bridge|br|awdl|llw|veth|virbr)/i.test(name)
    || /(openvpn|wireguard|zerotier|tailscale|vpn)/i.test(name);
}
export function lanIP(): string {
  for (const [name, ifaces] of Object.entries(networkInterfaces())) {
    if (isVirtualInterface(name)) continue;
    for (const i of ifaces ?? []) {
      if (i.family === "IPv4" && !i.internal && !i.address.startsWith("169.254.")) return i.address;
    }
  }
  // Fail closed instead of returning a VPN address when no physical LAN exists.
  return "127.0.0.1";
}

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

function extractTailscaleAddresses(infos: readonly NetworkInterfaceInfo[] | undefined): {
  ipv4?: string;
  ipv6?: string;
} {
  let ipv4: string | undefined;
  let ipv6: string | undefined;
  for (const info of infos ?? []) {
    if (info.internal) continue;
    const addr = stripZoneId(info.address);
    if (!isTailscaleHostname(addr)) continue;
    if (info.family === "IPv4" && !ipv4) {
      ipv4 = addr;
    } else if (info.family === "IPv6" && !ipv6) {
      ipv6 = addr;
    }
  }
  return { ipv4, ipv6 };
}

/**
 * Resolve this machine's local Tailscale interface IP (preferring IPv4 over IPv6).
 * Uses strict 3-tier selection so non-Tailscale CGNAT/Docker/ISP interfaces are never bound:
 * 1. Interfaces explicitly named `*tailscale*` (Linux `tailscale0`, Windows `Tailscale`)
 * 2. Tunnel interfaces (`utun*`/`tun*`), preferring one paired with Tailscale's unique IPv6 ULA (`fd7a:115c:a1e0::/48`)
 * 3. Any non-internal interface holding Tailscale's globally unique IPv6 ULA
 */
export function tailscaleIP(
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

export async function daemonHealth(port: number, config?: BootstrapConfig): Promise<boolean> {
  try {
    if (config?.registryURL) {
      const origin = new URL(config.registryURL);
      if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) return false;
      return await new Promise<boolean>(resolve => {
        const req = request(new URL("/health", origin), { method: "GET", ca: config.registryCertPem, rejectUnauthorized: true,
          ...(config.registryServerName ? { servername: config.registryServerName } : {}), signal: AbortSignal.timeout(2000) }, res => {
          let data = "";
          res.on("data", chunk => { data += chunk; if (Buffer.byteLength(data) > 8192) res.destroy(new Error("registry health exceeds budget")); });
          res.on("error", () => resolve(false));
          res.on("end", () => { try { resolve(res.statusCode === 200 && JSON.parse(data)?.server === "gateway-bootstrap"); } catch { resolve(false); } });
        });
        req.on("error", () => resolve(false)); req.end();
      });
    }
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return false;
    const body: any = await res.json();
    return body?.server === "gateway-bootstrap";
  } catch {
    return false;
  }
}
