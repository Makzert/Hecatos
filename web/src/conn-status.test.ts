import assert from "node:assert/strict";
import test from "node:test";
import { WebBrainAuthError, WebBrainConnectError, type BrainHealth } from "./brain-api.ts";
import {
  getClusterPillLabel,
  initialConnectionState,
  reduceConnectionState,
  shouldShowOpenSettingsButton,
} from "./conn-status.ts";

const sampleHealth: BrainHealth = {
  clusterId: "hecatos-prod",
  replicaId: "node-a",
  executable: true,
  activationId: "act-1",
  leadership: {
    role: "leader",
    term: 3,
    index: 42,
    appliedIndex: 41,
  },
};

test("initialConnectionState starts reconnecting with null health/errors and safe helper defaults", () => {
  assert.deepEqual(initialConnectionState, {
    status: "reconnecting",
    health: null,
    authError: null,
    bannerError: null,
  });
  assert.equal(getClusterPillLabel(initialConnectionState), "reconnecting");
  assert.equal(shouldShowOpenSettingsButton(initialConnectionState), false);
});

test("unauthorized state is immune to subscribe_status reconnecting and offline clobbering", () => {
  const err401 = new WebBrainAuthError(401, "invalid token", "unauthorized");
  let state = reduceConnectionState(
    { status: "connected", health: sampleHealth, authError: null, bannerError: null },
    { type: "auth_failure", error: err401 },
  );

  assert.equal(state.status, "unauthorized");
  assert.equal(state.health, null);
  assert.equal(state.authError, err401);
  assert.match(state.bannerError ?? "", /Authentication failed \(HTTP 401\)/);

  const afterReconnecting = reduceConnectionState(state, {
    type: "subscribe_status",
    status: "reconnecting",
    health: sampleHealth,
  });
  assert.equal(afterReconnecting, state);
  assert.equal(afterReconnecting.status, "unauthorized");
  assert.equal(afterReconnecting.health, null);
  assert.equal(afterReconnecting.authError, err401);
  assert.equal(afterReconnecting.bannerError, state.bannerError);

  const afterOffline = reduceConnectionState(afterReconnecting, {
    type: "subscribe_status",
    status: "offline",
    health: sampleHealth,
  });
  assert.equal(afterOffline, state);
  assert.equal(afterOffline.status, "unauthorized");
  assert.equal(afterOffline.health, null);
  assert.equal(afterOffline.authError, err401);
  assert.equal(afterOffline.bannerError, state.bannerError);

  const afterDuplicateUnauthorized = reduceConnectionState(afterOffline, {
    type: "subscribe_status",
    status: "unauthorized",
  });
  assert.equal(afterDuplicateUnauthorized, state);

  // Also ensure 403 forbidden state remains immune to reconnecting/offline.
  const err403 = new WebBrainAuthError(403, "Origin denied", "forbidden_origin");
  state = reduceConnectionState(initialConnectionState, { type: "auth_failure", error: err403 });
  assert.equal(reduceConnectionState(state, { type: "subscribe_status", status: "reconnecting" }), state);
  assert.equal(reduceConnectionState(state, { type: "subscribe_status", status: "offline" }), state);
});

test("401 vs 403 forbidden_origin / forbidden_host / generic 403 banners, pill labels, and Settings button visibility", () => {
  const err401 = new WebBrainAuthError(401, "unauthorized", "unauthorized");
  const s401 = reduceConnectionState(initialConnectionState, { type: "auth_failure", error: err401 });
  assert.equal(
    s401.bannerError,
    "Authentication failed (HTTP 401). Check or update your Bearer Token in Settings.",
  );
  assert.equal(getClusterPillLabel(s401), "unauthorized");
  assert.equal(shouldShowOpenSettingsButton(s401), true);

  const errOrigin = new WebBrainAuthError(403, "Origin header is not allowed", "forbidden_origin");
  const sOrigin = reduceConnectionState(initialConnectionState, { type: "auth_failure", error: errOrigin });
  assert.equal(
    sOrigin.bannerError,
    "Request blocked by server CORS policy (HTTP 403: forbidden_origin). Serve the Web UI from an allowed origin or update Brain Host CORS settings.",
  );
  assert.equal(getClusterPillLabel(sOrigin), "forbidden");
  assert.equal(shouldShowOpenSettingsButton(sOrigin), true);

  const errHost = new WebBrainAuthError(403, "Host header is not allowed", "forbidden_host");
  const sHost = reduceConnectionState(initialConnectionState, { type: "auth_failure", error: errHost });
  assert.equal(
    sHost.bannerError,
    "Request blocked by server Host policy (HTTP 403: forbidden_host). Access the Brain Host via its allowed Host header.",
  );
  assert.equal(getClusterPillLabel(sHost), "forbidden");
  assert.equal(shouldShowOpenSettingsButton(sHost), true);

  const errGeneric403 = new WebBrainAuthError(403, "missing scope", "forbidden");
  const sGeneric403 = reduceConnectionState(initialConnectionState, { type: "auth_failure", error: errGeneric403 });
  assert.equal(sGeneric403.bannerError, "Access forbidden (HTTP 403): missing scope");
  assert.equal(getClusterPillLabel(sGeneric403), "forbidden");
  assert.equal(shouldShowOpenSettingsButton(sGeneric403), true);
});

test("client_error routes WebBrainAuthError to auth_failure and sets bannerError cleanly for other errors", () => {
  const connected = reduceConnectionState(initialConnectionState, {
    type: "locate_success",
    health: sampleHealth,
  });

  const nonAuth = reduceConnectionState(connected, {
    type: "client_error",
    error: new Error("HTTP 503 service unavailable"),
  });
  assert.equal(nonAuth.status, "connected");
  assert.equal(nonAuth.health, sampleHealth);
  assert.equal(nonAuth.authError, null);
  assert.equal(nonAuth.bannerError, "HTTP 503 service unavailable");

  const stringErr = reduceConnectionState(connected, {
    type: "client_error",
    error: "raw string error",
  });
  assert.equal(stringErr.status, "connected");
  assert.equal(stringErr.bannerError, "raw string error");

  const emptyErr = reduceConnectionState(connected, {
    type: "client_error",
    error: new Error(""),
  });
  assert.equal(emptyErr.bannerError, "Error");

  const err401 = new WebBrainAuthError(401, "expired token", "unauthorized");
  const routed401 = reduceConnectionState(connected, { type: "client_error", error: err401 });
  assert.equal(routed401.status, "unauthorized");
  assert.equal(routed401.health, null);
  assert.equal(routed401.authError, err401);
  assert.equal(getClusterPillLabel(routed401), "unauthorized");
  assert.equal(shouldShowOpenSettingsButton(routed401), true);

  const errOrigin = new WebBrainAuthError(403, "Origin blocked", "forbidden_origin");
  const routed403 = reduceConnectionState(connected, { type: "client_error", error: errOrigin });
  assert.equal(routed403.status, "unauthorized");
  assert.equal(routed403.health, null);
  assert.equal(routed403.authError, errOrigin);
  assert.equal(getClusterPillLabel(routed403), "forbidden");
  assert.equal(shouldShowOpenSettingsButton(routed403), true);
});

test("clear_banner clears transient client_error banners while preserving active unauthorized auth banners", () => {
  const err401 = new WebBrainAuthError(401, "bad token");
  const unauthorized = reduceConnectionState(initialConnectionState, { type: "auth_failure", error: err401 });
  const clearedAuth = reduceConnectionState(unauthorized, { type: "clear_banner" });
  assert.equal(clearedAuth, unauthorized, "clear_banner must not hide auth banner or Open Settings button while unauthorized");
  const nonAuthWhileUnauth = reduceConnectionState(unauthorized, { type: "client_error", error: new Error("timeout") });
  assert.equal(nonAuthWhileUnauth, unauthorized, "non-auth error must not clobber active unauthorized banner");

  const connected = reduceConnectionState(initialConnectionState, { type: "locate_success", health: sampleHealth });
  const withClientErr = reduceConnectionState(connected, { type: "client_error", error: new Error("Failed to rename") });
  assert.equal(withClientErr.bannerError, "Failed to rename");
  const cleared = reduceConnectionState(withClientErr, { type: "clear_banner" });
  assert.equal(cleared.bannerError, null);
  assert.equal(reduceConnectionState(cleared, { type: "clear_banner" }), cleared);
});

test("reset, subscribe_status connected, and locate_success recover cleanly from unauthorized and offline", () => {
  const err401 = new WebBrainAuthError(401, "bad token");
  const unauthorized = reduceConnectionState(initialConnectionState, { type: "auth_failure", error: err401 });

  const afterReset = reduceConnectionState(unauthorized, { type: "reset" });
  assert.deepEqual(afterReset, initialConnectionState);

  const afterConnected = reduceConnectionState(unauthorized, {
    type: "subscribe_status",
    status: "connected",
    health: sampleHealth,
  });
  assert.deepEqual(afterConnected, {
    status: "connected",
    health: sampleHealth,
    authError: null,
    bannerError: null,
  });
  assert.equal(shouldShowOpenSettingsButton(afterConnected), false);

  const afterLocate = reduceConnectionState(unauthorized, {
    type: "locate_success",
    health: sampleHealth,
  });
  assert.deepEqual(afterLocate, {
    status: "connected",
    health: sampleHealth,
    authError: null,
    bannerError: null,
  });

  const offlineWithBanner = reduceConnectionState(
    reduceConnectionState(initialConnectionState, { type: "subscribe_status", status: "offline" }),
    { type: "client_error", error: new Error("Brain leader is unavailable or recovering") },
  );
  assert.equal(offlineWithBanner.status, "offline");
  assert.equal(offlineWithBanner.bannerError, "Brain leader is unavailable or recovering");

  const recoveredFromOffline = reduceConnectionState(offlineWithBanner, {
    type: "locate_success",
    health: sampleHealth,
  });
  assert.deepEqual(recoveredFromOffline, {
    status: "connected",
    health: sampleHealth,
    authError: null,
    bannerError: null,
  });
});

test("subscribe_status transitions preserve health across transient disconnects and clear health on unauthorized", () => {
  const connected = reduceConnectionState(initialConnectionState, {
    type: "locate_success",
    health: sampleHealth,
  });
  const withBanner = reduceConnectionState(connected, {
    type: "client_error",
    error: new Error("Temporary failure"),
  });

  const reconnecting = reduceConnectionState(withBanner, {
    type: "subscribe_status",
    status: "reconnecting",
  });
  assert.equal(reconnecting.status, "reconnecting");
  assert.equal(reconnecting.health, sampleHealth);
  assert.equal(reconnecting.bannerError, "Temporary failure");

  const offline = reduceConnectionState(reconnecting, {
    type: "subscribe_status",
    status: "offline",
  });
  assert.equal(offline.status, "offline");
  assert.equal(offline.health, sampleHealth);
  assert.equal(offline.bannerError, "Temporary failure");

  const backConnected = reduceConnectionState(offline, {
    type: "subscribe_status",
    status: "connected",
  });
  assert.equal(backConnected.status, "connected");
  assert.equal(backConnected.health, sampleHealth);
  assert.equal(backConnected.bannerError, "Temporary failure", "automatic SSE connected tick must not wipe an active client_error banner");

  const sseUnauthorized = reduceConnectionState(backConnected, {
    type: "subscribe_status",
    status: "unauthorized",
  });
  assert.equal(sseUnauthorized.status, "unauthorized");
  assert.equal(sseUnauthorized.health, null);
  assert.equal(
    sseUnauthorized.bannerError,
    "Authentication failed. Check or update your Bearer Token in Settings.",
    "subscribe_status(unauthorized) must replace stale client_error banner with auth guidance",
  );
  assert.equal(shouldShowOpenSettingsButton(sseUnauthorized), true);

  // Even when authError === null (status entered via subscribe_status), clear_banner and client_error must preserve auth banner!
  const afterClearOnNullAuthErr = reduceConnectionState(sseUnauthorized, { type: "clear_banner" });
  assert.equal(afterClearOnNullAuthErr.bannerError, sseUnauthorized.bannerError);
  assert.equal(shouldShowOpenSettingsButton(afterClearOnNullAuthErr), true);
  const afterClientErrOnNullAuthErr = reduceConnectionState(sseUnauthorized, {
    type: "client_error",
    error: new Error("timeout"),
  });
  assert.equal(afterClientErrOnNullAuthErr.bannerError, sseUnauthorized.bannerError);
});

test("WebBrainConnectError disconnect/CORS banners auto-clear on SSE connected recovery and avoid substring Settings false positives", () => {
  const offline = reduceConnectionState(initialConnectionState, { type: "subscribe_status", status: "offline" });
  const disconnectBanner = reduceConnectionState(offline, {
    type: "client_error",
    error: new WebBrainConnectError("Brain leader is unavailable or recovering", false),
  });
  assert.equal(disconnectBanner.bannerError, "Brain leader is unavailable or recovering");
  assert.equal(shouldShowOpenSettingsButton(disconnectBanner), false);

  const sseRecovered = reduceConnectionState(disconnectBanner, {
    type: "subscribe_status",
    status: "connected",
    health: sampleHealth,
  });
  assert.deepEqual(sseRecovered, {
    status: "connected",
    health: sampleHealth,
    authError: null,
    bannerError: null,
  });

  const corsBanner = reduceConnectionState(offline, {
    type: "client_error",
    error: new WebBrainConnectError(
      "Brain leader is unavailable or blocked by browser CORS policy (check Brain Host URL in Settings or --cors-origin)",
      true,
    ),
  });
  assert.equal(shouldShowOpenSettingsButton(corsBanner), true);
  const corsRecovered = reduceConnectionState(corsBanner, {
    type: "subscribe_status",
    status: "connected",
    health: sampleHealth,
  });
  assert.equal(corsRecovered.bannerError, null);
  assert.equal(shouldShowOpenSettingsButton(corsRecovered), false);

  // Arbitrary server/tool error mentioning "Settings" must NOT trigger Open Settings button
  const unrelatedSettingsWord = reduceConnectionState(sseRecovered, {
    type: "client_error",
    error: new Error("Tool output: Project Settings file not found"),
  });
  assert.equal(shouldShowOpenSettingsButton(unrelatedSettingsWord), false);
});

test("getClusterPillLabel formats replica info, sessionIndex override, raft fallback, and raw statuses", () => {
  const connected = reduceConnectionState(initialConnectionState, {
    type: "locate_success",
    health: sampleHealth,
  });
  assert.equal(getClusterPillLabel(connected), "hecatos-prod / node-a · #41");
  assert.equal(getClusterPillLabel(connected, 99), "hecatos-prod / node-a · #99");
  assert.equal(getClusterPillLabel(connected, 0), "hecatos-prod / node-a · #0");

  const minimalHealth = reduceConnectionState(initialConnectionState, {
    type: "locate_success",
    health: { replicaId: "node-b" },
  });
  assert.equal(getClusterPillLabel(minimalHealth), "raft / node-b · #0");

  const noReplica = reduceConnectionState(initialConnectionState, {
    type: "locate_success",
    health: { clusterId: "c1" },
  });
  assert.equal(getClusterPillLabel(noReplica), "connected");

  const offline = reduceConnectionState(initialConnectionState, {
    type: "subscribe_status",
    status: "offline",
  });
  assert.equal(getClusterPillLabel(offline), "offline");
});
