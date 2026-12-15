import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import test from "node:test";
import {
  isSameOriginProxyRequest,
  parseHttpOrigin,
  resolveTailscaleIp,
  resolveViteHost,
} from "./vite-tailscale.ts";

function makeIface(address: string, family: "IPv4" | "IPv6", internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: family === "IPv4" ? "255.192.0.0" : "ffff:ffff:ffff::",
    family,
    mac: "00:00:00:00:00:00",
    internal,
    cidr: null,
    ...(family === "IPv6" ? { scopeid: 0 } : {}),
  } as NetworkInterfaceInfo;
}

test("resolveTailscaleIp prioritizes named tailscale interfaces, then ULA-paired utun, never physical/docker CGNAT", () => {
  // Non-tunnel physical/docker CGNAT IPv4 must be ignored
  assert.equal(
    resolveTailscaleIp({
      eth0: [makeIface("100.64.10.20", "IPv4")],
      docker0: [makeIface("100.65.0.1", "IPv4")],
    }),
    undefined,
  );

  // Tier 1: explicit tailscale interface wins over utun
  assert.equal(
    resolveTailscaleIp({
      utun4: [makeIface("100.64.1.2", "IPv4"), makeIface("fd7a:115c:a1e0::2", "IPv6")],
      tailscale0: [makeIface("100.101.20.30", "IPv4")],
    }),
    "100.101.20.30",
  );

  // Tier 2: macOS utun paired with Tailscale ULA beats another VPN utun with CGNAT IPv4
  assert.equal(
    resolveTailscaleIp({
      utun2: [makeIface("100.96.0.5", "IPv4")],
      utun5: [makeIface("100.88.12.34", "IPv4"), makeIface("fd7a:115c:a1e0::1234", "IPv6")],
    }),
    "100.88.12.34",
  );

  // Quad100 IPv4 and IPv6 (compressed and full forms) are excluded; valid node ULA is accepted
  assert.equal(
    resolveTailscaleIp({
      tailscale0: [
        makeIface("100.100.100.100", "IPv4"),
        makeIface("fd7a:115c:a1e0::53", "IPv6"),
        makeIface("fd7a:115c:a1e0:0:0:0:0:0053", "IPv6"),
      ],
    }),
    undefined,
  );

  // ULA-verified IPv6 tunnel beats unverified plain CGNAT utun (e.g., WARP/OpenVPN)
  assert.equal(
    resolveTailscaleIp({
      utun1: [makeIface("100.96.5.5", "IPv4")],
      utun4: [makeIface("fd7a:115c:a1e0::9", "IPv6")],
    }),
    "fd7a:115c:a1e0::9",
  );

  // Internal interfaces are skipped; Windows "Tailscale" interface is matched
  assert.equal(
    resolveTailscaleIp({
      tailscale0: [makeIface("100.64.1.1", "IPv4", true)],
      Tailscale: [makeIface("100.64.9.9", "IPv4", false)],
    }),
    "100.64.9.9",
  );

  // Tier 3: unique Tailscale IPv6 ULA fallback
  assert.equal(
    resolveTailscaleIp({
      en0: [makeIface("fd7a:115c:a1e0::abcd%en0", "IPv6")],
    }),
    "fd7a:115c:a1e0::abcd",
  );
});

test("resolveViteHost is lazy on build and fail-closed on serve with VITE_HOST=tailscale", () => {
  assert.equal(resolveViteHost("tailscale", "build", {}), undefined);
  assert.equal(resolveViteHost("   ", "serve", {}), undefined);
  assert.equal(resolveViteHost("0.0.0.0", "serve", {}), "0.0.0.0");
  assert.equal(
    resolveViteHost("Tailscale", "serve", { tailscale0: [makeIface("100.77.88.99", "IPv4")] }),
    "100.77.88.99",
  );
  assert.throws(() => resolveViteHost("tailscale", "serve", {}), /Unable to resolve local Tailscale/);
});

test("parseHttpOrigin and isSameOriginProxyRequest allow same-origin Tailscale/proxy requests and block CSRF", () => {
  assert.equal(parseHttpOrigin("http://100.64.1.2:5173")?.origin, "http://100.64.1.2:5173");
  assert.equal(parseHttpOrigin("http://100.64.1.2:5173/"), undefined);
  assert.equal(parseHttpOrigin("http://100.64.1.2:5173?"), undefined);
  assert.equal(parseHttpOrigin("http://evil@100.64.1.2:5173"), undefined);
  assert.equal(parseHttpOrigin("http://0x64.64.1.2:5173"), undefined);

  // Direct Tailscale IP HTTP (IPv4 & IPv6)
  assert.equal(isSameOriginProxyRequest("http://100.64.1.2:5173", "100.64.1.2:5173", undefined), true);
  assert.equal(isSameOriginProxyRequest("http://[fd7a:115c:a1e0::1]:5173", "[fd7a:115c:a1e0::1]:5173", undefined), true);
  assert.equal(isSameOriginProxyRequest("https://[fd7a:115c:a1e0::1]", "[fd7a:115c:a1e0::1]:443", "https"), true);
  assert.equal(isSameOriginProxyRequest("http://[fd7a:115c:a1e0::2]:5173", "[fd7a:115c:a1e0::1]:5173", undefined), false);
  // tailscale serve HTTPS MagicDNS (including explicit :443 normalization)
  assert.equal(isSameOriginProxyRequest("https://mac.tailnet.ts.net", "mac.tailnet.ts.net", "https"), true);
  assert.equal(isSameOriginProxyRequest("https://mac.tailnet.ts.net", "mac.tailnet.ts.net:443", ["https", "http"]), true);
  // Cross-origin CSRF blocked
  assert.equal(isSameOriginProxyRequest("https://evil.example", "mac.tailnet.ts.net", "https"), false);
  // Scheme downgrade and unrecognized x-forwarded-proto blocked
  assert.equal(isSameOriginProxyRequest("http://mac.tailnet.ts.net", "mac.tailnet.ts.net", "https"), false);
  assert.equal(isSameOriginProxyRequest("https://mac.tailnet.ts.net", "mac.tailnet.ts.net", undefined), false);
  assert.equal(isSameOriginProxyRequest("http://100.64.1.2:5173", "100.64.1.2:5173", "ftp"), false);
  assert.equal(isSameOriginProxyRequest("http://100.64.1.2:5173", "100.64.1.2:5173", ""), false);
  // Malformed and delimiter-poisoned Host blocked
  assert.equal(isSameOriginProxyRequest("http://100.64.1.2:5173", "evil@100.64.1.2:5173", undefined), false);
  assert.equal(isSameOriginProxyRequest("http://100.64.1.2:5173", "@100.64.1.2:5173", undefined), false);
  assert.equal(isSameOriginProxyRequest("http://100.64.1.2:5173", "100.64.1.2:5173/", undefined), false);
  assert.equal(isSameOriginProxyRequest("http://100.64.1.2:5173", "100.64.1.2:5173?", undefined), false);
  assert.equal(isSameOriginProxyRequest("http://100.64.1.2:5173", "100.64.1.2:5173#", undefined), false);
});
