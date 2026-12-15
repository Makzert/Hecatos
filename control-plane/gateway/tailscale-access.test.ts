import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import test from "node:test";
import { createGatewayServer } from "./gateway-server.ts";
import {
  assertSafeBindAuth,
  isHostAllowedForRequest,
  isOriginAllowed,
  parseConfiguredOrigins,
  parseHttpOrigin,
  resolveBindHost,
  resolveCorsOrigin,
} from "./http-routes.ts";
import { tailscaleIP } from "./onboarding/network.ts";
import { createGatewayServices } from "./runtime.ts";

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

test("tailscaleIP and resolveBindHost enforce tiered interface selection and fail-closed errors", () => {
  // Never binds to non-tunnel physical or Docker CGNAT interfaces
  assert.equal(
    tailscaleIP({
      eth0: [makeIface("100.64.1.10", "IPv4")],
      docker0: [makeIface("100.70.0.1", "IPv4")],
    }),
    undefined,
  );
  assert.throws(() => resolveBindHost("tailscale", { eth0: [makeIface("100.64.1.10", "IPv4")] }), /Unable to resolve local Tailscale/);

  // Tier 1 named tailscale interface wins
  assert.equal(
    resolveBindHost("tailscale", {
      utun3: [makeIface("100.64.1.2", "IPv4"), makeIface("fd7a:115c:a1e0::2", "IPv6")],
      Tailscale: [makeIface("100.101.2.3", "IPv4")],
    }),
    "100.101.2.3",
  );

  // Tier 2 macOS utun with Tailscale ULA beats another VPN utun
  assert.equal(
    tailscaleIP({
      utun1: [makeIface("100.96.5.5", "IPv4")],
      utun4: [makeIface("100.88.9.10", "IPv4"), makeIface("fd7a:115c:a1e0::9", "IPv6")],
    }),
    "100.88.9.10",
  );

  // ULA-verified IPv6 tunnel and Tier 3 ULA beat unverified plain CGNAT utun (e.g., OpenVPN/WARP)
  assert.equal(
    tailscaleIP({
      utun1: [makeIface("100.96.5.5", "IPv4")],
      utun4: [makeIface("fd7a:115c:a1e0::9", "IPv6")],
    }),
    "fd7a:115c:a1e0::9",
  );
  assert.equal(
    tailscaleIP({
      utun1: [makeIface("100.96.5.5", "IPv4")],
      en0: [makeIface("fd7a:115c:a1e0::abcd%en0", "IPv6")],
    }),
    "fd7a:115c:a1e0::abcd",
  );

  // Quad100 IPv4 and IPv6 excluded
  assert.equal(
    tailscaleIP({
      tailscale0: [
        makeIface("100.100.100.100", "IPv4"),
        makeIface("fd7a:115c:a1e0::53", "IPv6"),
      ],
    }),
    undefined,
  );

  // Non-tailscale bind passes through normalized; assertSafeBindAuth stays fail-closed for Tailscale IPs
  assert.equal(resolveBindHost(" [::1] "), "::1");
  const tsBind = resolveBindHost("tailscale", { tailscale0: [makeIface("100.64.1.5", "IPv4")] });
  assert.throws(() => assertSafeBindAuth(tsBind, undefined, "--local"), /Refusing to bind/);
  assert.throws(() => assertSafeBindAuth(tsBind, "   ", "--local"), /Refusing to bind/);
  assert.doesNotThrow(() => assertSafeBindAuth(tsBind, "secret-token", "--local"));
  assert.doesNotThrow(() => assertSafeBindAuth("[::1]", undefined, "--local"));
  assert.doesNotThrow(() => assertSafeBindAuth("::ffff:127.0.0.1", undefined, "--local"));
});

test("parseHttpOrigin rejects trailing slashes, empty query/hash, userinfo, whitespace, and non-canonical IPs", () => {
  assert.equal(parseHttpOrigin("http://localhost:5173")?.origin, "http://localhost:5173");
  assert.equal(parseHttpOrigin("https://mac.tailnet.ts.net")?.origin, "https://mac.tailnet.ts.net");
  assert.equal(parseHttpOrigin("http://100.64.1.2:5173/") , undefined);
  assert.equal(parseHttpOrigin("http://100.64.1.2:5173?"), undefined);
  assert.equal(parseHttpOrigin("http://100.64.1.2:5173#"), undefined);
  assert.equal(parseHttpOrigin(" http://100.64.1.2:5173 "), undefined);
  assert.equal(parseHttpOrigin("http://evil.com@localhost:5173"), undefined);
  assert.equal(parseHttpOrigin("http://0x64.64.1.2:5173"), undefined);
  assert.equal(parseHttpOrigin("ftp://100.64.1.2:5173"), undefined);
});

test("resolveCorsOrigin and isOriginAllowed support Tailscale auto-CORS, comma lists, and explicit precedence", () => {
  const mkReq = (origin: string, localAddress = "127.0.0.1") =>
    ({ headers: { origin }, socket: { localAddress } }) as any;

  assert.deepEqual(parseConfiguredOrigins(" https://a.ts.net , , tailscale "), ["https://a.ts.net", "tailscale"]);

  // Default loopback denies Tailscale origins even with bearer token
  assert.equal(resolveCorsOrigin(mkReq("https://mac.tailnet.ts.net", "127.0.0.1"), undefined, { hasBearerToken: true }), undefined);
  assert.equal(isOriginAllowed(mkReq("http://evil.com@localhost:5173", "127.0.0.1")), false);

  // Bound to Tailscale IP WITH bearer token automatically allows well-formed Tailscale origins
  assert.equal(
    resolveCorsOrigin(mkReq("http://100.64.2.3:5173", "100.64.2.1"), undefined, { hasBearerToken: true }),
    "http://100.64.2.3:5173",
  );
  assert.equal(
    resolveCorsOrigin(mkReq("https://mac.tailnet.ts.net", "::ffff:100.64.2.1"), undefined, { hasBearerToken: true }),
    "https://mac.tailnet.ts.net",
  );
  assert.equal(
    resolveCorsOrigin(mkReq("http://[fd7a:115c:a1e0::1]:5173", "fd7a:115c:a1e0::2"), undefined, { hasBearerToken: true }),
    "http://[fd7a:115c:a1e0::1]:5173",
  );
  // Without bearer token, Tailscale socket does NOT auto-allow
  assert.equal(
    resolveCorsOrigin(mkReq("http://100.64.2.3:5173", "100.64.2.1"), undefined, { hasBearerToken: false }),
    undefined,
  );
  // Non-Tailscale origins remain rejected on Tailscale socket
  assert.equal(
    resolveCorsOrigin(mkReq("https://evil.example", "100.64.2.1"), undefined, { hasBearerToken: true }),
    undefined,
  );
  assert.equal(
    resolveCorsOrigin(mkReq("http://100.100.100.100:5173", "100.64.2.1"), undefined, { hasBearerToken: true }),
    undefined,
  );
  assert.equal(
    resolveCorsOrigin(mkReq("https://ts.net", "100.64.2.1"), undefined, { hasBearerToken: true }),
    undefined,
  );

  // Explicit BRAIN_CORS_ORIGIN is NEVER widened by automatic Tailscale CORS
  assert.equal(
    resolveCorsOrigin(mkReq("https://other.tailnet.ts.net", "100.64.2.1"), "https://only-me.tailnet.ts.net", { hasBearerToken: true }),
    undefined,
  );
  assert.equal(
    resolveCorsOrigin(mkReq("https://only-me.tailnet.ts.net", "100.64.2.1"), "https://only-me.tailnet.ts.net", { hasBearerToken: true }),
    "https://only-me.tailnet.ts.net",
  );

  // Explicit "tailscale" token and comma-separated lists work
  assert.equal(
    resolveCorsOrigin(mkReq("https://mac.tailnet.ts.net", "127.0.0.1"), "https://app.example, tailscale"),
    "https://mac.tailnet.ts.net",
  );
  assert.equal(
    resolveCorsOrigin(mkReq("https://app.example", "127.0.0.1"), "https://app.example, tailscale"),
    "https://app.example",
  );
  assert.equal(
    resolveCorsOrigin(mkReq("https://evil.example", "127.0.0.1"), "https://app.example, tailscale"),
    undefined,
  );
  assert.equal(resolveCorsOrigin(mkReq("https://any.example", "127.0.0.1"), " https://a.ts.net , * "), "*");
});

test("isHostAllowedForRequest keeps unauthenticated loopback fail-closed for tailscale keyword and supports concrete comma lists", () => {
  const mkReq = (host: string) => ({ headers: { host }, socket: { localAddress: "127.0.0.1" } }) as any;

  // "tailscale" CORS keyword must NOT wildcard-allow arbitrary *.ts.net Host on unauthenticated loopback
  assert.equal(
    isHostAllowedForRequest(mkReq("mac.tailnet.ts.net"), { hasBearerToken: false, configuredOrigin: "tailscale" }),
    false,
  );
  // Explicit concrete origins in comma list ARE allowed
  assert.equal(
    isHostAllowedForRequest(mkReq("mac.tailnet.ts.net"), {
      hasBearerToken: false,
      configuredOrigin: "https://mac.tailnet.ts.net, http://100.64.1.2:5173",
    }),
    true,
  );
  assert.equal(
    isHostAllowedForRequest(mkReq("100.64.1.2:9080"), {
      hasBearerToken: false,
      configuredOrigin: "https://mac.tailnet.ts.net, http://100.64.1.2:5173",
    }),
    true,
  );
  assert.equal(
    isHostAllowedForRequest(mkReq("[fd7a:115c:a1e0::1]:9080"), {
      hasBearerToken: false,
      configuredOrigin: "http://[fd7a:115c:a1e0::1]:5173",
    }),
    true,
  );
  assert.equal(
    isHostAllowedForRequest(mkReq("other.tailnet.ts.net"), {
      hasBearerToken: false,
      configuredOrigin: "https://mac.tailnet.ts.net, tailscale",
    }),
    false,
  );
});

test("createGatewayServer emits Vary: Origin on 403 forbidden_origin", async () => {
  const gw = createGatewayServer({
    services: createGatewayServices(),
    bearerToken: "secret",
    corsOrigin: "https://allowed.tailnet.ts.net",
  });
  await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", r));
  const { port } = gw.server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: {
        authorization: "Bearer secret",
        origin: "https://evil.example",
      },
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("vary"), "Origin");
  } finally {
    await gw.close();
  }
});

test("resolveCorsOrigin does not match the literal tailscale keyword as an HTTP Origin", () => {
  const req = {
    headers: { origin: "tailscale" },
    socket: { localAddress: "100.80.1.2" },
  } as any;
  assert.equal(resolveCorsOrigin(req, "tailscale", { hasBearerToken: true }), undefined);
  assert.equal(isOriginAllowed(req, "tailscale", { hasBearerToken: true }), false);
});
