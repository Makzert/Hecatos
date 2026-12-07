import { loadConfig, type NodesConfig } from "./nodes-config.ts";
import { mutateConfig } from "./onboarding/config.ts";

export type HecatosHostMode = "full" | "gateway-only";

export interface McpConfig {
  enabled?: boolean;
}

export interface McpStatusSnapshot {
  enabled: boolean;
  mode: HecatosHostMode;
  endpoint: string;
  activeSessions: number;
  allowLocalResources: boolean;
  tools: string[];
  persisted?: boolean;
}

export interface McpPersistenceAdapter {
  save(enabled: boolean): Promise<void>;
}

function getMcpConfig(cfg: NodesConfig): McpConfig {
  const raw = cfg.mcp;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {};
}

function parseEnvBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

export function resolveInitialMcpEnabled(options: {
  mode: HecatosHostMode;
  explicit?: boolean;
  envValue?: string;
  config?: NodesConfig;
}): boolean {
  if (typeof options.explicit === "boolean") return options.explicit;
  const fromEnv = parseEnvBoolean(options.envValue);
  if (fromEnv !== undefined) return fromEnv;
  if (options.mode === "gateway-only") return true;
  const cfg = options.config ?? loadConfig();
  const fromConfig = getMcpConfig(cfg).enabled;
  if (fromConfig !== undefined) return fromConfig;
  return false;
}

export interface McpToggleControllerOptions {
  mode: HecatosHostMode;
  initialEnabled: boolean;
  allowLocalResources: boolean;
  /**
   * Persist toggle updates when true. Defaults to true for "full" mode and false
   * for "gateway-only" mode (so temporary runtime toggles in --gateway-only do not
   * silently contradict its boot default or overwrite full mode's nodes.json).
   */
  persistConfig?: boolean;
  /** Optional custom persistence adapter (e.g. Raft-replicated state in cluster mode). */
  persistenceAdapter?: McpPersistenceAdapter;
  /** Invoked when MCP transitions from enabled to disabled (e.g., to close live MCP sessions). */
  onDisable?: () => void;
  /** Dynamic getters for live status reporting. */
  getActiveSessions?: () => number;
  getToolNames?: () => string[];
}

export class McpToggleController {
  private enabled: boolean;
  private authoritativeEpoch = 0;
  private toggleChain: Promise<void> = Promise.resolve();
  readonly mode: HecatosHostMode;
  readonly allowLocalResources: boolean;
  readonly persistConfig: boolean;
  private persistenceAdapter?: McpPersistenceAdapter;
  private onDisableHook?: () => void;
  private getActiveSessionsHook?: () => number;
  private getToolNamesHook?: () => string[];

  constructor(options: McpToggleControllerOptions) {
    this.enabled = options.initialEnabled;
    this.mode = options.mode;
    this.allowLocalResources = options.allowLocalResources;
    this.persistConfig = options.persistConfig ?? options.mode === "full";
    this.persistenceAdapter = options.persistenceAdapter;
    this.onDisableHook = options.onDisable;
    this.getActiveSessionsHook = options.getActiveSessions;
    this.getToolNamesHook = options.getToolNames;
  }

  bindRuntimeHooks(hooks: {
    onDisable?: () => void;
    getActiveSessions?: () => number;
    getToolNames?: () => string[];
    persistenceAdapter?: McpPersistenceAdapter;
  }): void {
    if (hooks.onDisable) this.onDisableHook = hooks.onDisable;
    if (hooks.getActiveSessions) this.getActiveSessionsHook = hooks.getActiveSessions;
    if (hooks.getToolNames) this.getToolNamesHook = hooks.getToolNames;
    if (hooks.persistenceAdapter) this.persistenceAdapter = hooks.persistenceAdapter;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Apply authoritative replicated state (e.g. on Raft leader activation) without re-persisting. */
  applyAuthoritativeState(enabled: boolean): void {
    this.authoritativeEpoch++;
    const wasEnabled = this.enabled;
    this.enabled = enabled;
    if (wasEnabled && !enabled) {
      this.onDisableHook?.();
    }
  }

  status(): McpStatusSnapshot {
    return {
      enabled: this.enabled,
      mode: this.mode,
      endpoint: "/mcp",
      activeSessions: this.getActiveSessionsHook?.() ?? 0,
      allowLocalResources: this.allowLocalResources,
      tools: this.getToolNamesHook?.() ?? [],
    };
  }

  async setEnabled(enabled: boolean, options: { persist?: boolean } = {}): Promise<McpStatusSnapshot> {
    let result!: McpStatusSnapshot;
    const task = this.toggleChain.then(async () => {
      const epochBefore = this.authoritativeEpoch;
      const allowPersist = options.persist !== false;
      let persisted = false;
      const applyInMemory = () => {
        if (this.authoritativeEpoch !== epochBefore) return;
        const wasEnabled = this.enabled;
        this.enabled = enabled;
        if (wasEnabled && !enabled) {
          this.onDisableHook?.();
        }
      };

      if (allowPersist && this.persistenceAdapter) {
        await this.persistenceAdapter.save(enabled);
        persisted = true;
        // Apply immediately after authoritative commit so active MCP traffic stops
        // before any slow local nodes.json mirror write runs.
        applyInMemory();
        if (this.persistConfig) {
          try {
            await mutateConfig((cfg) => {
              cfg.mcp = {
                ...(cfg.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {}),
                enabled,
              };
            });
          } catch (error) {
            console.warn(
              `[hecatos-mcp] failed to mirror mcp.enabled to nodes.json after authoritative commit: ${error instanceof Error ? error.message : error}`,
            );
          }
        }
      } else {
        if (allowPersist && this.persistConfig) {
          await mutateConfig((cfg) => {
            cfg.mcp = {
              ...(cfg.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {}),
              enabled,
            };
          });
          persisted = true;
        }
        applyInMemory();
      }
      result = { ...this.status(), persisted };
    });
    this.toggleChain = task.catch(() => undefined);
    await task;
    return result;
  }
}
