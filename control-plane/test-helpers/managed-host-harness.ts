import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { createStubLlmProvider, type LlmProvider } from "../brain/llm-provider.ts";
import type { createBrainHostServer } from "../brain/host.ts";
import {
  HttpStageStore,
  type BrainLeadership,
  type BrainRecoveryView,
  type BrainSessionInfo,
  type HostActivation,
  type HostActivationRequest,
} from "../brain/http-stage-store.ts";
import { MemoryStageStore, type CommittedStage, type Stage, type StageReceipt } from "../brain/stage-store.ts";

export const hostModel: Model<any> = {
  id: "managed-model",
  name: "Managed Model",
  api: "openai-completions",
  provider: "managed-prov",
  baseUrl: "https://managed.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 64000,
  maxTokens: 2048,
};
Object.freeze(hostModel.input);
Object.freeze(hostModel.cost);
Object.freeze(hostModel);

export type ToolCallPart = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };
export type TextPart = { type: "text"; text: string };

export function streamResponse(parts: Array<ToolCallPart | TextPart>) {
  const stream = createAssistantMessageEventStream();
  const hasTool = parts.some((p) => p.type === "toolCall");
  queueMicrotask(() => {
    const message: AssistantMessage = {
      role: "assistant",
      content: parts as any,
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: hasTool ? "toolUse" : "stop",
      timestamp: Date.now(),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    stream.push({ type: "done", reason: hasTool ? "toolUse" : "stop", message });
  });
  return stream;
}

export class HostTestStore extends HttpStageStore {
  readonly backend = new MemoryStageStore();
  readonly info: BrainLeadership = {
    clusterId: `subagent-host-${randomUUID()}`,
    replicaId: "replica-1",
    role: "leader",
    ownerToken: "term-1",
    leaderUrl: "http://127.0.0.1:1",
    index: 1,
    term: 1,
    appliedIndex: 1,
    protocolVersion: 2,
    capabilities: ["host-activation-v1"],
  };
  readonly recoveryViewCalls: string[] = [];
  private readonly configurations = new Map<string, Record<string, any>>();

  constructor() {
    super({ baseUrl: "http://127.0.0.1:1" });
  }

  advanceTerm(newToken: string, newTerm: number): void {
    this.info.ownerToken = newToken;
    this.info.term = newTerm;
    this.info.index++;
    this.info.activation = undefined;
    for (const id of this.configurations.keys()) {
      this.backend.setOwner(id, newToken);
    }
  }

  override async leadership(): Promise<BrainLeadership> {
    return structuredClone(this.info);
  }

  override async bindHost(request: HostActivationRequest): Promise<HostActivation> {
    const current = this.info.activation;
    if (
      current &&
      !current.retired &&
      current.hostInstanceId !== request.hostInstanceId &&
      request.expectedActivationIndex !== current.activationIndex
    ) {
      throw new Error("another Host is active");
    }
    if (current?.hostInstanceId === request.hostInstanceId && !current.retired) {
      return { ...current, ownerToken: this.info.ownerToken };
    }
    const { bindNonce: _bindNonce, ...binding } = request;
    this.info.activation = { ...binding, activationIndex: (current?.activationIndex ?? 0) + 1 };
    return { ...this.info.activation, ownerToken: this.info.ownerToken };
  }

  override async retireHost(token: string): Promise<void> {
    if (this.info.activation && token === this.info.ownerToken) {
      this.info.activation.retired = true;
    }
  }

  override async listSessions(): Promise<BrainSessionInfo[]> {
    return [...this.configurations].map(([sessionId, config]) => ({
      sessionId,
      branchId: "main",
      config: structuredClone(config),
    }));
  }

  override async createSession(
    sessionId: string,
    config: Record<string, any>,
    ownerToken: string,
  ): Promise<BrainSessionInfo> {
    assert.equal(ownerToken, this.info.ownerToken);
    this.configurations.set(sessionId, structuredClone(config));
    this.backend.setOwner(sessionId, ownerToken);
    return { sessionId, branchId: "main", config: structuredClone(config) };
  }

  override async recoveryView(sessionId: string): Promise<BrainRecoveryView> {
    this.recoveryViewCalls.push(sessionId);
    const stages = await this.backend.readStages(sessionId, "main");
    const initial = this.configurations.get(sessionId);
    if (!initial) throw new Error(`unknown session ${sessionId}`);
    let config: Record<string, any> = initial;
    for (const { stage } of stages) {
      const payload = stage.payload as any;
      if (stage.kind === "context_change" && payload?.action === "set_config" && payload.config) {
        config = payload.config;
      }
    }
    return {
      sessionId,
      branchId: "main",
      config: structuredClone(config),
      stages,
      history: await this.backend.readHistory(sessionId, "main"),
      queue: await this.backend.readQueue(sessionId, "main"),
      index: stages.at(-1)?.receipt.index ?? 0,
      leadership: await this.leadership(),
    };
  }

  override async commit(stage: Stage, expectedHead: number, ownerToken: string): Promise<StageReceipt> {
    const receipt = await this.backend.commit(stage, expectedHead, ownerToken);
    const payload = stage.payload as any;
    if (stage.kind === "context_change" && payload?.action === "set_config" && payload.config && typeof payload.config === "object") {
      this.configurations.set(stage.sessionId, structuredClone(payload.config));
    } else if (stage.kind === "context_change" && (payload?.action === "set_model" || payload?.action === "cycle_model")) {
      const current = structuredClone(this.configurations.get(stage.sessionId) ?? {});
      current.model = structuredClone(payload.model);
      if (payload.thinkingLevel !== undefined) current.thinkingLevel = payload.thinkingLevel;
      this.configurations.set(stage.sessionId, current);
    }
    return receipt;
  }

  override async get(stageId: string, ownerToken?: string): Promise<CommittedStage | undefined> {
    return this.backend.get(stageId, ownerToken);
  }
  override readHistory(sessionId: string, branchId: string) {
    return this.backend.readHistory(sessionId, branchId);
  }
  override readStages(sessionId: string, branchId: string) {
    return this.backend.readStages(sessionId, branchId);
  }
  override readQueue(sessionId: string, branchId: string) {
    return this.backend.readQueue(sessionId, branchId);
  }
}

export async function createTestModels(_dir: string): Promise<LlmProvider> {
  return createStubLlmProvider([hostModel], () => createAssistantMessageEventStream());
}

/** Invoke createBrainHostServer handler in-memory without binding any TCP socket. */
export async function invokeServer(
  server: ReturnType<typeof createBrainHostServer>,
  method: string,
  urlPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")];
  const req = Object.assign(Readable.from(payload), {
    method,
    url: urlPath,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });

  return new Promise((resolve, reject) => {
    let statusCode = 200;
    const chunks: Buffer[] = [];
    const res: any = {
      destroyed: false,
      writableLength: 0,
      writeHead(code: number) {
        statusCode = code;
        return res;
      },
      setHeader() {},
      write(chunk: string | Buffer) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: string | Buffer) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: statusCode, body: raw ? JSON.parse(raw) : {} });
        } catch (err) {
          reject(err);
        }
      },
      once() {},
      destroy() {
        res.destroyed = true;
      },
    };
    server.emit("request", req as any, res);
  });
}
