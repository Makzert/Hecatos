import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createGatewayServer } from "../gateway/gateway-server.ts";
import { assertSafeBindAuth, formatUrlHost, normalizeBindHost, resolveBindHost } from "../gateway/http-routes.ts";
import { loadConfig } from "../gateway/nodes-config.ts";
import { configFilePath, getBootstrapConfig } from "../gateway/onboarding/config.ts";
import { startEmbeddedBrain, type EmbeddedBrainExitInfo, type EmbeddedBrainHandle } from "./embedded-brain.ts";
import { createBrainHostServer } from "./host-server.ts";
import { HttpStageStore } from "./http-stage-store.ts";
import type { BrainHostOptions, ManagedBrainHost } from "./host.ts";

export const LOCAL_HOST_LEASE_TTL_MS = 60_000;
export const LOCAL_HOST_LEASE_RENEW_INTERVAL_MS = 20_000;

export interface ParsedHostArgs {
  gatewayOnly: boolean;
  localMode: boolean;
  mcpEnabled?: boolean;
  allowLocalResources?: boolean;
  port?: number;
  bind?: string;
  token?: string;
  tlsCertFile?: string;
  tlsKeyFile?: string;
}

export interface BrainHostCliFactory {
  createHost(options: BrainHostOptions): ManagedBrainHost;
}

export function parseHostArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedHostArgs {
  let gatewayOnly = env.HECATOS_MODE === "gateway-only" || env.BRAIN_MODE === "gateway-only";
  let localMode = env.HECATOS_MODE === "local" || env.BRAIN_MODE === "local";
  let mcpEnabled: boolean | undefined;
  let allowLocalResources: boolean | undefined;
  let port: number | undefined;
  let bind: string | undefined;
  let token: string | undefined;
  let tlsCertFile: string | undefined = env.BRAIN_HOST_TLS_CERT?.trim() || undefined;
  let tlsKeyFile: string | undefined = env.BRAIN_HOST_TLS_KEY?.trim() || undefined;

  const requireFlagValue = (flag: string, index: number, rejectDash = true): string => {
    if (index + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    const val = argv[index + 1];
    if (!val || (rejectDash && val.startsWith("-"))) {
      throw new Error(`Invalid value for ${flag}: ${val || "(empty)"}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--gateway-only") gatewayOnly = true;
    else if (arg === "--local") localMode = true;
    else if (arg === "--mcp") {
      if (mcpEnabled === false) throw new Error("Cannot combine --mcp and --no-mcp");
      mcpEnabled = true;
    } else if (arg === "--no-mcp") {
      if (mcpEnabled === true) throw new Error("Cannot combine --mcp and --no-mcp");
      mcpEnabled = false;
    } else if (arg === "--allow-local-resources") {
      allowLocalResources = true;
    } else if (arg === "--no-local-resources") {
      allowLocalResources = false;
    } else if (arg === "--port") {
      const raw = requireFlagValue("--port", i);
      i++;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid --port value: ${raw}`);
      }
      port = parsed;
    } else if (arg === "--bind") {
      const normalized = normalizeBindHost(requireFlagValue("--bind", i));
      if (!normalized) throw new Error(`Invalid value for --bind: ${argv[i + 1]}`);
      bind = normalized;
      i++;
    } else if (arg === "--token") {
      token = requireFlagValue("--token", i, false);
      i++;
    } else if (arg === "--tls-cert") {
      tlsCertFile = requireFlagValue("--tls-cert", i, false);
      i++;
    } else if (arg === "--tls-key") {
      tlsKeyFile = requireFlagValue("--tls-key", i, false);
      i++;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (gatewayOnly && localMode) {
    throw new Error("Cannot combine --gateway-only and --local");
  }
  if (Boolean(tlsCertFile) !== Boolean(tlsKeyFile)) {
    throw new Error("Brain Host TLS requires both --tls-cert (BRAIN_HOST_TLS_CERT) and --tls-key (BRAIN_HOST_TLS_KEY)");
  }
  if (gatewayOnly && (tlsCertFile || tlsKeyFile)) {
    throw new Error("--tls-cert/--tls-key (BRAIN_HOST_TLS_CERT/BRAIN_HOST_TLS_KEY) is not supported with --gateway-only");
  }
  return { gatewayOnly, localMode, mcpEnabled, allowLocalResources, port, bind, token, tlsCertFile, tlsKeyFile };
}

function resolveEnvPort(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid BRAIN_HOST_PORT: ${raw}`);
  }
  return parsed;
}

export function resolveHostBearerToken(
  parsed: ParsedHostArgs,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (parsed.localMode) {
    return parsed.token ?? (env.BRAIN_HOST_TOKEN || undefined) ?? (env.BRAIN_TOKEN || undefined);
  }
  const hostToken = parsed.token ?? (env.BRAIN_HOST_TOKEN || undefined);
  if (!parsed.gatewayOnly && hostToken && env.BRAIN_TOKEN && hostToken === env.BRAIN_TOKEN) {
    throw new Error("BRAIN_HOST_TOKEN must be distinct from BRAIN_TOKEN in cluster mode");
  }
  return hostToken;
}

export async function runBrainHostMain(factory: BrainHostCliFactory): Promise<void> {
  const parsed = parseHostArgs(process.argv.slice(2), process.env);
  const port = parsed.port ?? resolveEnvPort(process.env.BRAIN_HOST_PORT, 9080);
  const bind = resolveBindHost(parsed.bind ?? process.env.BRAIN_HOST_BIND ?? "") || "127.0.0.1";
  const displayHost = formatUrlHost(bind);
  const hostToken = resolveHostBearerToken(parsed, process.env);
  assertSafeBindAuth(
    bind,
    hostToken,
    parsed.gatewayOnly ? "--gateway-only" : parsed.localMode ? "--local" : "cluster host",
  );

  if (parsed.gatewayOnly) {
    const allowLocalResources = parsed.allowLocalResources ?? process.env.HECATOS_ALLOW_LOCAL_RESOURCES !== "0";
    const gateway = createGatewayServer({
      bearerToken: hostToken,
      corsOrigin: process.env.BRAIN_CORS_ORIGIN,
      allowLocalResources,
      mcpEnabled: parsed.mcpEnabled,
    });
    const cfg = loadConfig();
    const bootstrap = getBootstrapConfig(cfg);
    if (bootstrap.autoStart && !gateway.services.onboarding.isRunning()) {
      try {
        const onboardPort = bootstrap.port ?? 9200;
        await gateway.services.onboarding.start(onboardPort, { tlsDir: dirname(configFilePath()) });
        const onboardScheme = gateway.services.onboarding.tlsInfo?.()?.scheme ?? "https";
        console.log(`[hecatos-gateway] onboarding server (${onboardScheme}) on :${onboardPort}`);
      } catch (error) {
        console.warn(`[hecatos-gateway] onboarding auto-start failed: ${error instanceof Error ? error.message : error}`);
      }
    }
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        gateway.server.once("error", rejectListen);
        gateway.server.listen(port, bind, () => {
          gateway.server.off("error", rejectListen);
          resolveListen();
        });
      });
    } catch (error) {
      await gateway.close().catch(() => {});
      throw error;
    }
    const mcp = gateway.mcpController.status();
    console.log(
      `Hecatos Gateway host (gateway-only) listening on http://${displayHost}:${port} · MCP: ${mcp.enabled ? `enabled at http://${displayHost}:${port}/mcp` : "disabled"}`,
    );
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await gateway.close();
    };
    process.once("SIGINT", () => { void stop(); });
    process.once("SIGTERM", () => { void stop(); });
    return;
  }

  const localMode = parsed.localMode;
  process.env.HECATOS_MANAGED_BRAIN = "1";
  let embeddedBrain: EmbeddedBrainHandle | undefined;
  let host: ManagedBrainHost | undefined;
  let server: ReturnType<typeof createBrainHostServer> | undefined;
  let started = false;
  let stopping = false;
  let unexpectedBrainExit: EmbeddedBrainExitInfo | undefined;
  let offRuntimeChange: (() => void) | undefined;
  let retiredReported = false;
  const onSignal = () => {
    void stop();
  };
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    offRuntimeChange?.();
    offRuntimeChange = undefined;
    if (server) {
      server.closeAllConnections();
      server.close();
    }
    if (host) await host.stop().catch(() => {});
    if (embeddedBrain) await embeddedBrain.close().catch(() => {});
  };
  const formatUnexpectedBrainExit = (info: EmbeddedBrainExitInfo): string =>
    `embedded brain-service exited unexpectedly (code=${info.code}, signal=${info.signal})${info.stderr ? `\n${info.stderr}` : ""}`;
  const handleRuntimeChange = () => {
    if (stopping || !host?.runtime.isRetired || retiredReported) return;
    retiredReported = true;
    console.error("[hecatos-brain] host runtime retired; execution gate permanently closed");
    if (localMode) {
      process.exitCode = 1;
      if (started) void stop();
    }
  };
  try {
    if (localMode) {
      const agentDir = process.env.BRAIN_AGENT_DIR ?? join(homedir(), ".pi", "agent");
      const stateDir = process.env.BRAIN_STATE_DIR ?? join(agentDir, "hecatos-local-brain");
      embeddedBrain = await startEmbeddedBrain({
        stateDir,
        onUnexpectedExit: (info) => {
          if (stopping) return;
          unexpectedBrainExit = info;
          console.error(`[hecatos-brain] ${formatUnexpectedBrainExit(info)}`);
          process.exitCode = 1;
          if (started) void stop();
        },
      });
      host = factory.createHost({
        store: embeddedBrain.store,
        identity: {
          leaseTtlMs: LOCAL_HOST_LEASE_TTL_MS,
          leaseRenewIntervalMs: LOCAL_HOST_LEASE_RENEW_INTERVAL_MS,
          autoRebindOnLeaseExpiry: true,
        },
        agentDir,
        allowLocalResources: parsed.allowLocalResources ?? process.env.HECATOS_ALLOW_LOCAL_RESOURCES !== "0",
        onError: (error) => console.error(error),
      });
    } else {
      if (!process.env.BRAIN_URL || !process.env.BRAIN_TOKEN || !process.env.BRAIN_CLUSTER_ID || !process.env.BRAIN_REPLICA_ID) {
        throw new Error("BRAIN_URL, BRAIN_TOKEN, BRAIN_CLUSTER_ID and BRAIN_REPLICA_ID are required (or pass --local / --gateway-only)");
      }
      host = factory.createHost({
        store: new HttpStageStore({ baseUrl: process.env.BRAIN_URL, bearerToken: process.env.BRAIN_TOKEN, timeoutMs: 10_000 }),
        identity: {
          expectedClusterId: process.env.BRAIN_CLUSTER_ID,
          expectedReplicaId: process.env.BRAIN_REPLICA_ID,
          replaceActivationIndex: process.env.BRAIN_REPLACE_ACTIVATION_INDEX ? Number(process.env.BRAIN_REPLACE_ACTIVATION_INDEX) : undefined,
        },
        agentDir: process.env.BRAIN_AGENT_DIR,
        allowLocalResources: parsed.allowLocalResources ?? process.env.HECATOS_ALLOW_LOCAL_RESOURCES === "1",
        peerHosts: process.env.BRAIN_HOST_PEERS ? JSON.parse(process.env.BRAIN_HOST_PEERS) : undefined,
        onError: (error) => console.error(error),
      });
    }
    offRuntimeChange = host.runtime.onChange(handleRuntimeChange);
    await host.start();
    handleRuntimeChange();
    if (unexpectedBrainExit) {
      throw new Error(formatUnexpectedBrainExit(unexpectedBrainExit));
    }
    if (localMode && host.runtime.isRetired) {
      throw new Error("local Brain host runtime retired during startup");
    }
    server = createBrainHostServer(host, hostToken, process.env.BRAIN_TOKEN, {
      corsOrigin: process.env.BRAIN_CORS_ORIGIN,
      mcpEnabled: parsed.mcpEnabled,
      tlsCertFile: parsed.tlsCertFile,
      tlsKeyFile: parsed.tlsKeyFile,
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server!.once("error", rejectListen);
      server!.listen(port, bind, () => {
        server!.off("error", rejectListen);
        resolveListen();
      });
    });
    if (unexpectedBrainExit) {
      throw new Error(formatUnexpectedBrainExit(unexpectedBrainExit));
    }
    if (localMode && host.runtime.isRetired) {
      throw new Error("local Brain host runtime retired during startup");
    }
    started = true;
  } catch (error) {
    stopping = true;
    offRuntimeChange?.();
    offRuntimeChange = undefined;
    if (server) {
      server.closeAllConnections();
      server.close();
    }
    if (host) await host.stop().catch(() => {});
    if (embeddedBrain) await embeddedBrain.close().catch(() => {});
    throw error;
  }
  const hostScheme = parsed.tlsCertFile ? "https" : "http";
  console.log(
    `Hecatos Brain host (${localMode ? "local" : "cluster"}) listening on ${hostScheme}://${displayHost}:${port} · MCP endpoint: /mcp (toggle via POST /mcp/toggle)`,
  );
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}
