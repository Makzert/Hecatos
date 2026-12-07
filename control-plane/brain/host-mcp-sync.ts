import { randomUUID } from "node:crypto";
import type { McpToggleController } from "../gateway/mcp-config.ts";
import { stageHash, type CommittedStage, type Stage } from "./stage-store.ts";

const MCP_RUNTIME_SESSION_ID = "runtime:mcp";

export class LeaderActivationUnavailableError extends Error {
  readonly code = "LEADER_NOT_READY";
  constructor() {
    super("Host leader activation is unavailable");
    this.name = "LeaderActivationUnavailableError";
  }
}

export interface ReplicatedMcpStageStore {
  listSessions(): Promise<Array<{ sessionId: string }>>;
  createSession(sessionId: string, config: Record<string, unknown>, ownerToken: string): Promise<unknown>;
  readStages(sessionId: string, branchId: string): Promise<readonly CommittedStage[]>;
  readHistory(sessionId: string, branchId: string): Promise<{ head: number }>;
  commit(stage: Stage, expectedHead: number, ownerToken: string): Promise<unknown>;
}

export interface HostMcpSyncHost {
  readonly options?: {
    readonly store?: unknown;
    readonly allowLocalResources?: boolean;
  };
  readonly runtime: {
    readonly executable: boolean;
    readonly activationId?: string;
    readonly ownerToken?: string;
    readonly observedRemoteLeader?: boolean;
    readonly leadership?: {
      readonly role?: string;
      readonly leaderUrl?: string;
      readonly leaderHostUrl?: string;
    };
    onChange?(fn: () => void): () => void;
  };
  onEvent?(fn: (ev: any) => void): () => void;
}

export function hasReplicatedStageStore(host: HostMcpSyncHost): boolean {
  const store = host.options?.store as Record<string, unknown> | undefined;
  return Boolean(
    store &&
      typeof store.listSessions === "function" &&
      typeof store.createSession === "function" &&
      typeof store.readStages === "function" &&
      typeof store.readHistory === "function" &&
      typeof store.commit === "function",
  );
}

export async function persistReplicatedMcpState(host: HostMcpSyncHost, enabled: boolean): Promise<void> {
  if (!hasReplicatedStageStore(host)) return;
  const ownerToken = host.runtime.ownerToken;
  if (!host.runtime.executable || !ownerToken) {
    throw new LeaderActivationUnavailableError();
  }
  const store = host.options!.store as ReplicatedMcpStageStore;
  const sessions = await store.listSessions();
  if (!sessions.some((item) => item.sessionId === MCP_RUNTIME_SESSION_ID)) {
    try {
      await store.createSession(MCP_RUNTIME_SESSION_ID, { kind: "mcp_state" }, ownerToken);
    } catch {
      // Another concurrent call may have created runtime:mcp first; continue to commit.
    }
  }
  const history = await store.readHistory(MCP_RUNTIME_SESSION_ID, "main");
  const unsigned: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: randomUUID(),
    sessionId: MCP_RUNTIME_SESSION_ID,
    branchId: "main",
    kind: "context_change",
    payload: { action: "mcp_toggle", enabled },
  };
  const stage: Stage = { ...unsigned, contentHash: stageHash(unsigned) };
  await store.commit(stage, history.head, ownerToken);
}

export interface HostMcpSyncState {
  syncedActivationId: string | undefined;
  syncInFlight: Promise<void> | undefined;
  explicitBootOverridePending: boolean;
}

export function hasRemoteLeader(host: HostMcpSyncHost): boolean {
  return (
    Boolean(host.runtime.observedRemoteLeader) ||
    (!host.runtime.executable &&
      host.runtime.leadership?.role !== "leader" &&
      Boolean(host.runtime.leadership?.leaderUrl || host.runtime.leadership?.leaderHostUrl))
  );
}

export async function ensureMcpSynced(
  host: HostMcpSyncHost,
  mcpController: McpToggleController,
  state: HostMcpSyncState,
  explicitMcpEnabled: boolean | undefined,
): Promise<void> {
  const useReplicatedMcpState = hasReplicatedStageStore(host);
  while (useReplicatedMcpState && host.runtime.executable) {
    const activationId = host.runtime.activationId;
    if (!activationId) break;
    if (state.syncedActivationId === activationId) return;
    if (state.syncInFlight) {
      await state.syncInFlight;
      continue;
    }
    const task = (async () => {
      if (hasRemoteLeader(host)) state.explicitBootOverridePending = false;
      if (state.explicitBootOverridePending && explicitMcpEnabled !== undefined) {
        await persistReplicatedMcpState(host, explicitMcpEnabled);
        state.explicitBootOverridePending = false;
        if (!host.runtime.executable || host.runtime.activationId !== activationId) return;
        mcpController.applyAuthoritativeState(explicitMcpEnabled);
        state.syncedActivationId = activationId;
        return;
      }
      const store = host.options!.store as ReplicatedMcpStageStore;
      const sessions = await store.listSessions();
      if (!sessions.some((item) => item.sessionId === MCP_RUNTIME_SESSION_ID)) {
        if (host.runtime.executable && host.runtime.activationId === activationId) {
          state.syncedActivationId = activationId;
        }
        return;
      }
      const stages = await store.readStages(MCP_RUNTIME_SESSION_ID, "main");
      let latestEnabled: boolean | undefined;
      for (const { stage } of stages) {
        const p = stage.payload as any;
        if (stage.kind === "context_change" && p?.action === "mcp_toggle" && typeof p.enabled === "boolean") {
          latestEnabled = p.enabled;
        }
      }
      if (!host.runtime.executable || host.runtime.activationId !== activationId) return;
      if (latestEnabled !== undefined) {
        mcpController.applyAuthoritativeState(latestEnabled);
      }
      state.syncedActivationId = activationId;
    })();
    state.syncInFlight = task;
    try {
      await task;
    } finally {
      if (state.syncInFlight === task) state.syncInFlight = undefined;
    }
  }
  if (
    !host.runtime.executable ||
    (useReplicatedMcpState && (!host.runtime.activationId || state.syncedActivationId !== host.runtime.activationId))
  ) {
    throw new LeaderActivationUnavailableError();
  }
}

export interface HostMcpSyncController {
  readonly useReplicatedMcpState: boolean;
  ensureMcpSynced(): Promise<void>;
  isActivationSynced(): boolean;
  bindLifecycle(onDemote: () => void): () => void;
}

export function createHostMcpSyncController(
  host: HostMcpSyncHost,
  mcpController: McpToggleController,
  options: { mcpEnabled?: boolean; hasCustomController: boolean },
): HostMcpSyncController {
  const useReplicatedMcpState = hasReplicatedStageStore(host);
  const state: HostMcpSyncState = {
    syncedActivationId: undefined,
    syncInFlight: undefined,
    explicitBootOverridePending: options.mcpEnabled !== undefined && !hasRemoteLeader(host),
  };

  if (useReplicatedMcpState && !options.hasCustomController) {
    mcpController.bindRuntimeHooks({
      persistenceAdapter: { save: (enabled) => persistReplicatedMcpState(host, enabled) },
    });
  }

  const sync = (): Promise<void> => ensureMcpSynced(host, mcpController, state, options.mcpEnabled);

  return {
    useReplicatedMcpState,
    ensureMcpSynced: sync,
    isActivationSynced: () =>
      host.runtime.executable &&
      (!useReplicatedMcpState ||
        (Boolean(host.runtime.activationId) && state.syncedActivationId === host.runtime.activationId)),
    bindLifecycle(onDemote: () => void): () => void {
      const offRole =
        typeof host.runtime?.onChange === "function"
          ? host.runtime.onChange(() => {
              if (!host.runtime.executable) {
                state.syncedActivationId = undefined;
                if (hasRemoteLeader(host)) state.explicitBootOverridePending = false;
                onDemote();
              } else {
                void sync().catch(() => {});
              }
            })
          : () => {};

      const offHostEvent =
        useReplicatedMcpState && typeof host.onEvent === "function"
          ? host.onEvent((ev: any) => {
              if (ev?.type === "leader_ready" && host.runtime.executable) {
                void sync().catch(() => {});
              }
            })
          : () => {};

      if (host.runtime.executable) {
        void sync().catch(() => {});
      }

      return () => {
        offRole();
        offHostEvent();
      };
    },
  };
}
