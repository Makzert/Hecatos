import type { Tool } from "@earendil-works/pi-ai";
import { Type, type TSchema } from "typebox";

/**
 * Standard JSON Schema string enum backed by TypeBox's Type.String so wrapping
 * in Type.Optional(...) emits clean `{ type: "string", enum: [...] }` without
 * leaking TypeBox's internal `"~optional": true` marker into serialized schemas.
 */
export function stringEnum<const T extends readonly string[]>(
  values: T,
  options?: { description?: string },
): TSchema {
  return Type.String({
    ...(options?.description !== undefined ? { description: options.description } : {}),
    enum: [...values],
  } as Record<string, unknown>);
}

export interface HecatosTextContent {
  type: "text";
  text: string;
}

export interface HecatosImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type HecatosContentBlock = HecatosTextContent | HecatosImageContent;

export interface HecatosToolResult<TDetails = any> {
  content: HecatosContentBlock[];
  details?: TDetails;
  isError?: boolean;
}

export interface HecatosSessionWaitResult {
  reason: "event" | "user_input" | "timeout";
  waitedMs: number;
}

export interface HecatosToolContext {
  sessionId: string;
  activeTools?: readonly string[];
  cwd?: string;
  model?: any;
  thinkingLevel?: string;
  getBranch(): readonly any[];
  hasUI?: boolean;
  confirm?(title: string, message: string): Promise<boolean>;
  notify?(message: string, level?: "info" | "warning" | "error"): void;
  resolveModel?(provider: string, id: string): any;
  waitForSessionEvent?(timeoutMs: number, signal?: AbortSignal): Promise<HecatosSessionWaitResult>;
  onSteer?(listener: () => void): () => void;
  hasQueuedSteer?(): Promise<boolean>;
}

export interface HecatosToolModelScope {
  activeTools: ReadonlySet<string>;
  subagent?: { mode: "readonly" | "act"; allowedNodes?: readonly string[] };
  recovering: boolean;
}

export interface HecatosToolDefinition<TParams extends TSchema = TSchema> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: TParams;
  /** Optional legacy `{ recovery: { operationRef, action } }` schema validated separately so top-level `parameters` stays a flat object. */
  legacyRecoveryParameters?: TSchema;
  modelView?(scope: HecatosToolModelScope): Pick<Tool, "description" | "parameters">;
  /** Optional slimmed schema advertised via MCP tools/list while parameters validates legacy runtime aliases. */
  mcpInputSchema?: unknown;
  execute(
    toolCallId: string,
    params: any,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: HecatosToolResult<any>) => void) | undefined,
    ctx: HecatosToolContext,
  ): Promise<HecatosToolResult<any>>;
}

export function createHecatosToolContext(input: {
  sessionId: string;
  activeTools?: readonly string[];
  cwd?: string;
  model?: any;
  thinkingLevel?: string;
  getBranch?: () => readonly any[];
  hasUI?: boolean;
  confirm?: (title: string, message: string) => Promise<boolean>;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  resolveModel?: (provider: string, id: string) => any;
  waitForSessionEvent?: (timeoutMs: number, signal?: AbortSignal) => Promise<HecatosSessionWaitResult>;
  onSteer?: (listener: () => void) => () => void;
  hasQueuedSteer?: () => Promise<boolean>;
}): HecatosToolContext {
  const hasUI = Boolean(input.hasUI);
  const confirm = input.confirm ?? (async () => false);
  const notify = input.notify ?? (() => {});
  const getBranch = input.getBranch ?? (() => []);
  return {
    sessionId: input.sessionId,
    activeTools: input.activeTools,
    cwd: input.cwd,
    model: input.model,
    thinkingLevel: input.thinkingLevel,
    getBranch,
    hasUI,
    confirm,
    notify,
    resolveModel: input.resolveModel,
    waitForSessionEvent: input.waitForSessionEvent,
    onSteer: input.onSteer,
    hasQueuedSteer: input.hasQueuedSteer,
  };
}

export function toPiAiTool(tool: HecatosToolDefinition, scope?: HecatosToolModelScope): Tool {
  const view = scope && tool.modelView ? tool.modelView(scope) : tool;
  return {
    name: tool.name,
    description: view.description,
    parameters: view.parameters,
  };
}

/** Harness-independent tool registry for Hecatos's native Brain runtime and adapters. */
export class HecatosToolRegistry {
  private readonly tools = new Map<string, HecatosToolDefinition>();

  register(tool: HecatosToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  get(name: string): HecatosToolDefinition | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  list(filterNames?: readonly string[]): HecatosToolDefinition[] {
    if (!filterNames) return [...this.tools.values()];
    const selected: HecatosToolDefinition[] = [];
    for (const name of new Set(filterNames)) {
      const t = this.tools.get(name);
      if (t) selected.push(t);
    }
    return selected;
  }

  toPiAiTools(filterNames?: readonly string[], scope?: Omit<HecatosToolModelScope, "activeTools">): Tool[] {
    const modelScope = scope && { ...scope, activeTools: new Set(filterNames ?? this.names()) };
    return this.list(filterNames).map((tool) => toPiAiTool(tool, modelScope));
  }
}
