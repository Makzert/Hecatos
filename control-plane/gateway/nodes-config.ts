import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NodeConfig } from "./node-client.ts";

export interface NodesConfig {
  nodes: NodeConfig[];
  mcp?: { enabled?: boolean };
}

export type NodesConfigProvider = () => NodesConfig;

let activeNodesConfigProvider: NodesConfigProvider | undefined;

export function setNodesConfigProvider(provider: NodesConfigProvider | undefined): void {
  activeNodesConfigProvider = provider;
}

export function getNodesConfigProvider(): NodesConfigProvider | undefined {
  return activeNodesConfigProvider;
}

export function configCandidates(agentDir?: string): string[] {
  return [
    process.env.PI_NODES_CONFIG,
    agentDir ? join(agentDir, "nodes.json") : join(homedir(), ".pi", "agent", "nodes.json"),
    process.env.HECATOS_ALLOW_CWD_NODES_CONFIG === "1" ? join(process.cwd(), ".pi", "nodes.json") : undefined,
  ].filter((path): path is string => !!path);
}

export function loadLocalNodesConfig(agentDir?: string): NodesConfig {
  for (const file of configCandidates(agentDir)) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object") {
        if (!Array.isArray(parsed.nodes)) parsed.nodes = [];
        return parsed;
      }
    } catch (error) {
      console.warn(`[node-gateway] failed to parse ${file}: ${error instanceof Error ? error.message : error}`);
    }
  }
  return { nodes: [] };
}

export function loadConfig(): NodesConfig {
  if (activeNodesConfigProvider) {
    return activeNodesConfigProvider();
  }
  return loadLocalNodesConfig();
}

export function getNode(name: string): NodeConfig | undefined {
  return loadConfig().nodes.find((n) => n.name === name);
}

export function nodeNames(): string {
  const names = loadConfig().nodes.map((n) => n.name);
  return names.length ? names.join(", ") : "(none — create nodes.json)";
}
