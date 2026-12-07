import assert from "node:assert/strict";
import test from "node:test";
import { assertSafeBindAuth } from "../gateway/http-routes.ts";
import { parseHostArgs, resolveHostBearerToken } from "./host-cli.ts";

test("resolveHostBearerToken isolates BRAIN_TOKEN from non-local hosts and rejects equal cluster tokens", () => {
  const localParsed = parseHostArgs(["--local"], {});
  assert.equal(
    resolveHostBearerToken(localParsed, { BRAIN_HOST_TOKEN: "host-1", BRAIN_TOKEN: "brain-1" }),
    "host-1",
  );
  assert.equal(
    resolveHostBearerToken(localParsed, { BRAIN_TOKEN: "brain-only" }),
    "brain-only",
  );
  assert.equal(
    resolveHostBearerToken(parseHostArgs(["--local", "--token", "cli-tok"], {}), {
      BRAIN_HOST_TOKEN: "host-1",
      BRAIN_TOKEN: "brain-1",
    }),
    "cli-tok",
  );
  assert.equal(
    resolveHostBearerToken(localParsed, { BRAIN_HOST_TOKEN: "same", BRAIN_TOKEN: "same" }),
    "same",
  );
  assert.equal(resolveHostBearerToken(localParsed, {}), undefined);

  const gwParsed = parseHostArgs(["--gateway-only"], {});
  assert.equal(resolveHostBearerToken(gwParsed, { BRAIN_TOKEN: "brain-only" }), undefined);
  assert.equal(resolveHostBearerToken(gwParsed, { BRAIN_HOST_TOKEN: "", BRAIN_TOKEN: "brain-only" }), undefined);
  assert.equal(resolveHostBearerToken(gwParsed, { BRAIN_HOST_TOKEN: "gw-tok", BRAIN_TOKEN: "brain-only" }), "gw-tok");
  assert.equal(
    resolveHostBearerToken(parseHostArgs(["--gateway-only", "--token", "cli-gw"], {}), { BRAIN_TOKEN: "brain-only" }),
    "cli-gw",
  );

  const clusterParsed = parseHostArgs([], {});
  assert.equal(resolveHostBearerToken(clusterParsed, { BRAIN_TOKEN: "brain-only" }), undefined);
  assert.equal(resolveHostBearerToken(clusterParsed, { BRAIN_HOST_TOKEN: "", BRAIN_TOKEN: "brain-only" }), undefined);
  assert.equal(
    resolveHostBearerToken(clusterParsed, { BRAIN_HOST_TOKEN: "host-secret", BRAIN_TOKEN: "brain-secret" }),
    "host-secret",
  );
  assert.equal(
    resolveHostBearerToken(parseHostArgs(["--token", "cli-host"], {}), {
      BRAIN_HOST_TOKEN: "host-secret",
      BRAIN_TOKEN: "brain-secret",
    }),
    "cli-host",
  );

  assert.throws(
    () => resolveHostBearerToken(clusterParsed, { BRAIN_HOST_TOKEN: "shared-secret", BRAIN_TOKEN: "shared-secret" }),
    /BRAIN_HOST_TOKEN must be distinct from BRAIN_TOKEN in cluster mode/,
  );
  assert.throws(
    () => resolveHostBearerToken(parseHostArgs(["--token", "shared-secret"], {}), { BRAIN_TOKEN: "shared-secret" }),
    /BRAIN_HOST_TOKEN must be distinct from BRAIN_TOKEN in cluster mode/,
  );

  // Non-loopback bind in cluster mode with only BRAIN_TOKEN must fail closed in assertSafeBindAuth.
  const clusterToken = resolveHostBearerToken(clusterParsed, { BRAIN_TOKEN: "brain-only" });
  assert.throws(() => assertSafeBindAuth("0.0.0.0", clusterToken, "cluster host"), /Refusing to bind/);
});
