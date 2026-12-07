import { networkInterfaces } from "node:os";
import { request } from "node:https";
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
