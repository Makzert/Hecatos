import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { createAgUiEventTranslator } from "./ag-ui.ts";
import { ManagedBrainHost } from "./host.ts";
import { hasFailedTakeoverTail } from "./host-recovery.ts";
import { createBrainHostServer } from "./host-server.ts";
import { createStubLlmProvider } from "./llm-provider.ts";
import { sessionIsRecovering } from "./managed-runtime.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { StageCoordinator } from "./stage-coordinator.ts";
import { invocationId } from "./tool-invocations.ts";

function makeModel(provider: string, id: string, reasoning = true): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl: "https://api.example.com/v1",
    reasoning,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
  };
}

function makeTextStream(model: Model<Api>, text: string) {
  const stream = createAssistantMessageEventStream();
  const msg: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: "start", partial: { ...msg, content: [] } });
    stream.push({ type: "text_start", contentIndex: 0, partial: { ...msg, content: [{ type: "text", text: "" }] } });
    stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: msg });
    stream.push({ type: "text_end", contentIndex: 0, content: text, partial: msg });
    stream.push({ type: "done", reason: "stop", message: msg });
    stream.end();
  });
  return stream;
}

async function seedFailedTakeoverSession(
  store: MemoryBrainStageStore,
  sessionId: string,
  model: Model<Api>,
): Promise<void> {
  const leadership = await store.leadership();
  const activation = await store.bindHost({
    clusterId: store.clusterId,
    replicaId: store.replicaId,
    hostInstanceId: "seed-host",
    leadershipIndex: leadership.index,
    term: leadership.term,
    bindNonce: "seed-nonce-1",
  });
  const ownerToken = activation.ownerToken!;
  try {
    await store.createSession(sessionId, { model, thinkingLevel: "off", tools: ["node_status"] }, ownerToken);
    const coordinator = new StageCoordinator(store, ownerToken);
    const userMsg = { role: "user", content: [{ type: "text", text: "check node" }], timestamp: 100 };
    await coordinator.commit(sessionId, "main", "user_message", userMsg, userMsg, `${sessionId}:u1`);
    const toolCallId = "tc-pending-1";
    const callInstanceId = invocationId(`${sessionId}:a1`, toolCallId);
    const assistantCall = {
      role: "assistant",
      content: [{ type: "toolCall", id: toolCallId, name: "node_exec", arguments: { node: "n1", command: "uptime" } }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: "toolUse",
      timestamp: 101,
    };
    await coordinator.commit(sessionId, "main", "assistant_message", assistantCall, assistantCall, `${sessionId}:a1`);
    await coordinator.commit(
      sessionId,
      "main",
      "tool_call",
      { toolCallId, callInstanceId, toolName: "node_exec", input: { node: "n1", command: "uptime" } },
      undefined,
      `${sessionId}:val1`,
    );
    await coordinator.commit(
      sessionId,
      "main",
      "node_request",
      {
        toolCallId,
        callInstanceId,
        toolName: "node_exec",
        node: "n1",
        targetUrl: "http://127.0.0.1:9999",
        pathname: "/exec",
        serializedBody: JSON.stringify({ command: "uptime" }),
      },
      undefined,
      `${sessionId}:req1`,
    );
    const takeoverMsg = {
      role: "custom",
      customType: "brain-takeover",
      content: "继续接替当前会话；先处理待核实操作。",
      display: true,
      timestamp: 102,
    };
    await coordinator.commit(sessionId, "main", "user_message", takeoverMsg, takeoverMsg, `${sessionId}:tk1`);
    const errAssistant = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: "error",
      errorMessage: "402 Insufficient Balance",
      timestamp: 103,
    };
    await coordinator.commit(sessionId, "main", "assistant_message", errAssistant, errAssistant, `${sessionId}:err1`);
  } finally {
    await store.retireHost(ownerToken);
  }
}

test("hasFailedTakeoverTail detects failed takeover tail and AG-UI translates recovery_state_changed and RUN_FINISHED.recovering", () => {
  assert.equal(hasFailedTakeoverTail([]), false);
  assert.equal(hasFailedTakeoverTail([{ role: "assistant", stopReason: "error" }]), false);
  assert.equal(
    hasFailedTakeoverTail([
      { role: "custom", customType: "brain-takeover" },
      { role: "assistant", stopReason: "stop" },
    ]),
    false,
  );
  assert.equal(
    hasFailedTakeoverTail([
      { role: "user", content: "hi" },
      { role: "assistant", stopReason: "error" },
    ]),
    false,
  );
  assert.equal(
    hasFailedTakeoverTail([
      { role: "custom", customType: "brain-takeover" },
      { role: "assistant", stopReason: "error", errorMessage: "402" },
    ]),
    true,
  );

  const translator = createAgUiEventTranslator("s-rec");
  const changed = translator.translate({
    type: "recovery_state_changed",
    sessionId: "s-rec",
    sequence: 5,
    recovering: false,
  });
  assert.deepEqual(
    changed.map((e) => ({ type: e.type, name: (e as any).name, value: (e as any).value })),
    [{ type: "CUSTOM", name: "recovery_state_changed", value: { recovering: false } }],
  );

  const finished = translator.translate({
    type: "agent_end",
    sessionId: "s-rec",
    sequence: 6,
    recovering: true,
  });
  assert.equal(finished.length, 1);
  assert.equal(finished[0].type, "RUN_FINISHED");
  assert.equal((finished[0] as any).recovering, true);
});

test("recovery control plane: pauses repeated failed takeover, allows safe config switch, supports manual resume and dismiss-recovery", async () => {
  const brokenModel = makeModel("deepseek", "deepseek-flash", true);
  const healthyModel = makeModel("lhy", "claude-sonnet-4-6", true);
  const store = new MemoryBrainStageStore();
  const sessionId = "s-recovery-loop";
  await seedFailedTakeoverSession(store, sessionId, brokenModel);

  const seenModels: string[] = [];
  const llmProvider = createStubLlmProvider([brokenModel, healthyModel], (model) => {
    seenModels.push(`${model.provider}:${model.id}`);
    return makeTextStream(model, "recovered turn ok");
  });

  const host = new ManagedBrainHost({ store, llmProvider });
  const events: any[] = [];
  host.onEvent((ev) => events.push(ev));
  const server = createBrainHostServer(host);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await host.start();
    // 1. Restart with failed takeover tail does NOT auto-invoke the broken LLM or append duplicate brain-takeover
    assert.equal(seenModels.length, 0);
    assert.equal(sessionIsRecovering(sessionId), true);
    const viewBefore = await store.recoveryView(sessionId);
    const takeoverCountBefore = viewBefore.history.entries.filter((m: any) => m?.customType === "brain-takeover").length;
    assert.equal(takeoverCountBefore, 1);

    // 2. While idle in recovering state, tools/systemPrompt and unknown fields are rejected,
    //    while modelRef/thinkingLevel/title are allowed!
    await assert.rejects(
      () => host.configure(sessionId, { bogusField: 1 }),
      /unsupported managed configuration field/,
    );
    await assert.rejects(
      () => host.configure(sessionId, { tools: ["node_status"] }),
      /recovery to complete before changing tools or systemPrompt/,
    );
    await assert.rejects(
      () => host.configure(sessionId, { systemPrompt: "override" }),
      /recovery to complete before changing tools or systemPrompt/,
    );

    const updatedCfg = await host.configure(sessionId, {
      modelRef: { provider: healthyModel.provider, id: healthyModel.id },
      thinkingLevel: "low",
      title: "Unblocked Session",
    });
    assert.equal(updatedCfg.model.provider, "lhy");
    assert.equal(updatedCfg.model.id, "claude-sonnet-4-6");
    assert.equal(updatedCfg.thinkingLevel, "low");
    assert.equal(updatedCfg.title, "Unblocked Session");

    // 3. Manual POST /sessions/:id/resume forces takeover with the newly switched model
    const resumeRes = await fetch(`${baseUrl}/sessions/${sessionId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(resumeRes.status, 202);
    // Wait for the takeover turn to finish
    for (let i = 0; i < 40 && seenModels.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const hosted = host.sessions.get(sessionId);
    if (hosted?.activating) await hosted.activating;
    assert.deepEqual(seenModels, ["lhy:claude-sonnet-4-6"]);
    // Pending op is still unverified (stub model didn't call node_recover), so recovering remains true
    assert.equal(sessionIsRecovering(sessionId), true);

    // 4. Subagent dismiss-recovery is rejected with 409
    const subRes = await fetch(`${baseUrl}/sessions/subagent-0123456789abcdef0123456789abcdef/dismiss-recovery`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(subRes.status, 409);

    // 5. User clicks Dismiss recovery -> commits tool_result, publishes message_end + recovery_state_changed, clears recovering
    events.length = 0;
    const dismissRes = await fetch(`${baseUrl}/sessions/${sessionId}/dismiss-recovery`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(dismissRes.status, 200);
    const dismissBody = (await dismissRes.json()) as { dismissed: number };
    assert.equal(dismissBody.dismissed, 1);
    assert.equal(sessionIsRecovering(sessionId), false);

    const msgEnd = events.find((e) => e.type === "message_end" && e.message?.role === "toolResult");
    assert.ok(msgEnd, "expected live message_end event for dismissed toolResult");
    assert.equal(typeof msgEnd.messageId, "string");
    assert.equal(typeof msgEnd.sequence, "number");
    assert.equal(msgEnd.message.details?.recoveredDismissed, true);

    const recCleared = events.find((e) => e.type === "recovery_state_changed" && e.recovering === false);
    assert.ok(recCleared, "expected live recovery_state_changed(false) event");
    assert.equal(typeof recCleared.sequence, "number");

    // Idempotent second dismiss-recovery returns { dismissed: 0 }
    const dismissAgain = await fetch(`${baseUrl}/sessions/${sessionId}/dismiss-recovery`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(dismissAgain.status, 200);
    assert.deepEqual(await dismissAgain.json(), { dismissed: 0 });

    // Concurrency guard: dismissRecovery and configure reject while hosted.draining is active
    if (hosted) {
      let releaseDrain!: () => void;
      hosted.draining = new Promise<void>((resolve) => {
        releaseDrain = resolve;
      });
      try {
        await assert.rejects(
          () => host.dismissRecovery(sessionId),
          /wait for this session's active turn before dismissing recovery/,
        );
        await assert.rejects(
          () => host.configure(sessionId, { title: "Blocked" }),
          /wait for this session's active turn before changing its configuration/,
        );
      } finally {
        hosted.draining = undefined;
        releaseDrain();
      }
    }

    // Now tools can be updated again because recovery is cleared
    const cfgAfter = await host.configure(sessionId, { tools: ["node_status"] });
    assert.deepEqual(cfgAfter.tools, ["node_status"]);
  } finally {
    server.close();
    await host.stop();
  }
});

test("explicit user admit() unblocks a session paused by hasFailedTakeoverTail after switching models", async () => {
  const brokenModel = makeModel("deepseek", "deepseek-flash", true);
  const healthyModel = makeModel("lhy", "claude-sonnet-4-6", true);
  const store = new MemoryBrainStageStore();
  const sessionId = "s-admit-after-pause";
  await seedFailedTakeoverSession(store, sessionId, brokenModel);

  const seenModels: string[] = [];
  const llmProvider = createStubLlmProvider([brokenModel, healthyModel], (model) => {
    seenModels.push(`${model.provider}:${model.id}`);
    return makeTextStream(model, "admit turn succeeded");
  });

  const host = new ManagedBrainHost({ store, llmProvider });
  try {
    await host.start();
    assert.equal(seenModels.length, 0);
    assert.equal(sessionIsRecovering(sessionId), true);

    await host.configure(sessionId, { modelRef: { provider: healthyModel.provider, id: healthyModel.id } });
    await host.admit(sessionId, "continue with new model", "op-admit-1", Date.now(), "steer");

    for (let i = 0; i < 40 && seenModels.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const hosted = host.sessions.get(sessionId);
    if (hosted?.draining) await hosted.draining;
    assert.deepEqual(seenModels, ["lhy:claude-sonnet-4-6"]);
  } finally {
    await host.stop();
  }
});
