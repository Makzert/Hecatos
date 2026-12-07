import { getSharedGatewayServices } from "../node-gateway.ts";
import {
  getNodesConfigProvider,
  loadLocalNodesConfig,
  setNodesConfigProvider,
  type NodesConfig,
} from "../gateway/nodes-config.ts";
import {
  enterClusterManagedNodesMode,
  getBootstrapConfig,
  getNodesConfigMutator,
  leaveClusterManagedNodesMode,
  setNodesConfigMutator,
  type NodesConfigMutator,
} from "../gateway/onboarding/config.ts";
import type { BrainLeadership, BrainStageStore, ReplicatedNodesRegistry } from "./http-stage-store.ts";
import type { ReplicaRuntime } from "./replica-runtime.ts";
import { StageConflictError } from "./stage-store.ts";

/** Tracks which HostNodesController owns the process-level shared onboarding server (multi-host safe). */
let activeOnboardingOwner: symbol | undefined;

export interface HostNodesContext {
  readonly store: BrainStageStore;
  readonly runtime: ReplicaRuntime;
  readonly agentDir?: string;
}

export class HostNodesController {
  private readonly clusterManagedOwner = Symbol("managed-brain-host");
  private replicatedNodes?: ReplicatedNodesRegistry;
  private replicatedNodesIndex = 0;
  private localBootstrapDefaults?: NodesConfig;
  private mountedNodesProvider?: () => NodesConfig;
  private mountedNodesMutator?: NodesConfigMutator;
  private nodesMutationChain: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: HostNodesContext) {}

  get supportsNodesRegistry(): boolean {
    return typeof this.ctx.store.getNodesRegistry === "function";
  }

  enterClusterModeOnStart(): void {
    if (this.supportsNodesRegistry) {
      // Fail closed immediately (covers cold-start followers & unreachable brain-service at boot).
      // Released after start only if leadership explicitly advertises a legacy server without nodes-registry-v1.
      enterClusterManagedNodesMode(this.clusterManagedOwner);
    }
  }

  syncClusterModeAfterStart(leadership?: BrainLeadership): void {
    if (
      this.supportsNodesRegistry &&
      leadership &&
      !leadership.capabilities?.includes("nodes-registry-v1")
    ) {
      leaveClusterManagedNodesMode(this.clusterManagedOwner);
    }
  }

  syncClusterModeForReconcile(stopped: boolean, info?: BrainLeadership): void {
    if (!stopped && info && this.supportsNodesRegistry) {
      if (info.capabilities?.includes("nodes-registry-v1")) {
        enterClusterManagedNodesMode(this.clusterManagedOwner);
      } else {
        leaveClusterManagedNodesMode(this.clusterManagedOwner);
      }
    }
  }

  leaveClusterMode(): void {
    leaveClusterManagedNodesMode(this.clusterManagedOwner);
  }

  claimOnboardingOwnership(): void {
    activeOnboardingOwner = this.clusterManagedOwner;
  }

  stopOwnedOnboarding(): void {
    if (activeOnboardingOwner === this.clusterManagedOwner) {
      activeOnboardingOwner = undefined;
      try {
        getSharedGatewayServices().onboarding.stop();
      } catch {
        // Best-effort shutdown on leadership loss / host stop.
      }
    }
  }

  applyReplicatedNodes(reg: ReplicatedNodesRegistry, fallbackIndex = 0): void {
    const idx = typeof reg.index === "number" && Number.isSafeInteger(reg.index) ? reg.index : fallbackIndex;
    if (this.replicatedNodes && idx > 0 && idx < this.replicatedNodesIndex) {
      return;
    }
    this.replicatedNodes = structuredClone(reg);
    if (idx > this.replicatedNodesIndex) {
      this.replicatedNodesIndex = idx;
    }
  }

  unmount(): void {
    if (this.mountedNodesProvider && getNodesConfigProvider() === this.mountedNodesProvider) {
      setNodesConfigProvider(undefined);
    }
    if (this.mountedNodesMutator && getNodesConfigMutator() === this.mountedNodesMutator) {
      setNodesConfigMutator(undefined);
    }
    this.mountedNodesProvider = undefined;
    this.mountedNodesMutator = undefined;
    this.replicatedNodes = undefined;
    this.replicatedNodesIndex = 0;
    this.localBootstrapDefaults = undefined;
  }

  async hydrate(info: BrainLeadership, token: string): Promise<void> {
    if (!info.capabilities?.includes("nodes-registry-v1") || !this.ctx.store.getNodesRegistry) {
      return;
    }
    // Load static local defaults ONCE per activation (no sync disk I/O on hot-path getNode()!).
    const localDefaults = loadLocalNodesConfig(this.ctx.agentDir);
    this.localBootstrapDefaults = structuredClone(localDefaults);

    let reg = await this.ctx.store.getNodesRegistry();
    if (!reg.nodesMigrated && reg.nodes.length === 0 && this.ctx.store.importNodesIfEmpty) {
      const localBootstrap = getBootstrapConfig(localDefaults);
      const localInvites = localBootstrap.invites ?? [];
      const localInviteExpiries = localBootstrap.inviteExpiries;
      const localPort = typeof localBootstrap.port === "number" && localBootstrap.port > 0 ? localBootstrap.port : undefined;
      if (localDefaults.nodes.length > 0 || localInvites.length > 0 || localPort !== undefined) {
        reg = await this.ctx.store.importNodesIfEmpty(
          localDefaults.nodes,
          localInvites,
          token,
          localPort,
          localInviteExpiries,
        );
      }
    }
    this.applyReplicatedNodes(reg);

    const buildProjectedConfig = (source: ReplicatedNodesRegistry): NodesConfig => {
      const base = this.localBootstrapDefaults ? structuredClone(this.localBootstrapDefaults) : ({ nodes: [] } as NodesConfig);
      const baseBootstrap = structuredClone(getBootstrapConfig(base));
      return {
        ...base,
        nodes: structuredClone(source.nodes),
        bootstrap: {
          ...baseBootstrap,
          ...(source.bootstrapPort && source.bootstrapPort > 0 ? { port: source.bootstrapPort } : {}),
          invites: [...source.bootstrapInvites],
          // Explicitly overwrite so Go omitempty never resurrects stale localBootstrapDefaults.inviteExpiries.
          inviteExpiries: source.bootstrapInviteExpiries ? { ...source.bootstrapInviteExpiries } : {},
        },
      } as NodesConfig;
    };

    const provider = (): NodesConfig => {
      const cur = this.replicatedNodes;
      if (!cur) {
        return this.localBootstrapDefaults ? structuredClone(this.localBootstrapDefaults) : ({ nodes: [] } as NodesConfig);
      }
      return buildProjectedConfig(cur);
    };

    const mutator: NodesConfigMutator = async (mutate) => {
      const run = this.nodesMutationChain.catch(() => {}).then(async () => {
        const maxCasAttempts = 5;
        for (let attempt = 0; attempt < maxCasAttempts; attempt++) {
          this.ctx.runtime.assertExecution();
          const activeToken = this.ctx.runtime.ownerToken;
          if (!activeToken || !this.ctx.store.getNodesRegistry) {
            throw new Error("Brain leader activation is unavailable for node registry mutation");
          }
          const currentReg = await this.ctx.store.getNodesRegistry();
          const draft = buildProjectedConfig(currentReg);
          // Business errors thrown by mutate(draft) (e.g. invite revoked, node conflict) propagate without retry.
          mutate(draft);

          const nextNodes = draft.nodes ?? [];
          const nextBootstrap = getBootstrapConfig(draft);
          const nextInvites = nextBootstrap.invites ?? [];
          const nextInviteExpiries = nextBootstrap.inviteExpiries;
          const nextPort = typeof nextBootstrap.port === "number" && nextBootstrap.port > 0 ? nextBootstrap.port : undefined;

          if (this.ctx.store.replaceNodesRegistry) {
            try {
              const latest = await this.ctx.store.replaceNodesRegistry(
                {
                  expectedNodesVersion: currentReg.nodesVersion ?? 0,
                  nodes: nextNodes,
                  bootstrapInvites: nextInvites,
                  ...(nextInviteExpiries && Object.keys(nextInviteExpiries).length > 0
                    ? { bootstrapInviteExpiries: nextInviteExpiries }
                    : {}),
                  ...(nextPort !== undefined ? { bootstrapPort: nextPort } : {}),
                },
                activeToken,
              );
              this.applyReplicatedNodes(latest);
              return;
            } catch (err) {
              if (
                err instanceof StageConflictError &&
                /nodes registry version conflict/i.test(err.message) &&
                attempt + 1 < maxCasAttempts
              ) {
                continue;
              }
              throw err;
            }
          }

          // Fallback for minimal test stores that do not implement replaceNodesRegistry.
          const beforeNodes = new Map(currentReg.nodes.map((n) => [n.name, n]));
          const beforeInvites = [...currentReg.bootstrapInvites];
          let latest = currentReg;
          const afterNodes = new Map(nextNodes.map((n) => [n.name, n]));
          try {
            for (const name of beforeNodes.keys()) {
              if (!afterNodes.has(name) && this.ctx.store.deleteNode) {
                latest = await this.ctx.store.deleteNode(name, activeToken);
              }
            }
            for (const [name, nextNode] of afterNodes) {
              const prevNode = beforeNodes.get(name);
              if (!prevNode || JSON.stringify(prevNode) !== JSON.stringify(nextNode)) {
                if (this.ctx.store.upsertNode) {
                  const sameToken = Boolean(prevNode && prevNode.token.length > 0 && prevNode.token === nextNode.token);
                  const approvalUnchanged = Boolean(prevNode && Boolean(prevNode.approval) === Boolean(nextNode.approval));
                  latest = await this.ctx.store.upsertNode(nextNode, activeToken, {
                    ...(sameToken ? { requireTokenMatch: true } : {}),
                    ...(sameToken && approvalUnchanged ? { preserveApproval: true } : {}),
                  });
                }
              }
            }
            if (
              (JSON.stringify(beforeInvites) !== JSON.stringify(nextInvites) ||
                JSON.stringify(currentReg.bootstrapInviteExpiries ?? {}) !== JSON.stringify(nextInviteExpiries ?? {})) &&
              this.ctx.store.setBootstrapInvites
            ) {
              latest = await this.ctx.store.setBootstrapInvites(nextInvites, activeToken, nextInviteExpiries);
            }
          } finally {
            if (latest !== currentReg) this.applyReplicatedNodes(latest);
          }
          return;
        }
      });
      this.nodesMutationChain = run.catch(() => {});
      await run;
    };

    this.mountedNodesProvider = provider;
    this.mountedNodesMutator = mutator;
    setNodesConfigProvider(provider);
    setNodesConfigMutator(mutator);
  }
}
