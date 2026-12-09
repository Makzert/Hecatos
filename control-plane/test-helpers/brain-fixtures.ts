import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { LlmProvider } from "../brain/llm-provider.ts";
import { stageHash, type CommittedStage, type Stage } from "../brain/stage-store.ts";

export const TEST_MODEL: Model<Api> = {
  id: "claude-test",
  name: "Claude Test",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "http://127.0.0.1:1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
};
Object.freeze(TEST_MODEL.input);
Object.freeze(TEST_MODEL.cost);
Object.freeze(TEST_MODEL);

export function makeAssistantReply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

export function makeFakeLlmProvider(onStream?: (context: any) => string): LlmProvider {
  return {
    getModel: (provider, id) => (provider === TEST_MODEL.provider && id === TEST_MODEL.id ? TEST_MODEL : undefined),
    listModels: () => [TEST_MODEL],
    listAvailableModels: async () => [TEST_MODEL],
    checkAuth: async () => true,
    getAuth: async () => undefined,
    getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
    stream: (_model, context) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const text = onStream ? onStream(context) : "ok";
        const msg = makeAssistantReply(text);
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "stop", message: msg });
      });
      return stream;
    },
  };
}

export function makeStage(
  sessionId: string,
  stageId: string,
  kind: Stage["kind"],
  payload: unknown,
  historyDelta?: unknown,
): Stage {
  const base: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId,
    sessionId,
    branchId: "main",
    kind,
    payload,
    ...(historyDelta !== undefined ? { historyDelta } : {}),
  };
  return { ...base, contentHash: stageHash(base) };
}

export function makeCommitted(stage: Stage, index: number): CommittedStage {
  return {
    stage,
    receipt: { stageId: stage.stageId, index, term: 1, head: index, contentHash: stage.contentHash },
  };
}
