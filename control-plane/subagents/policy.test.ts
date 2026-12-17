import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { registerSessionExecution, setTestStageCoordinator } from "../brain/managed-runtime.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { MemoryStageStore } from "../brain/stage-store.ts";
import type { NodeConfig } from "../gateway/node-types.ts";
import { SUBAGENT_UNTRUSTED_REMOTE_DATA_RULE, UNTRUSTED_REMOTE_EVENT_RULE } from "../hecatos-context.ts";
import {
  buildSubagentSystemPrompt,
  countExecutedToolTurns,
  countUsedToolTurns,
  createSubagentGateHandler,
  createSubagentTurnTransform,
  extractSubagentOutput,
  type SubagentGateHandler,
  validateSubagentBatch,
} from "./policy.ts";
import { MAX_TASK_PROMPT_BYTES, SUBAGENT_CANDIDATE_TOOLS } from "./types.ts";

const textModel: Model<any> = {
  id: "claude-sonnet",
  name: "Claude Sonnet",
  api: "openai-completions",
  provider: "anthropic",
  baseUrl: "https://invalid.local",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4096,
};

const nonReasoningVisionModel: Model<any> = {
  id: "gpt-vision-fast",
  name: "GPT Vision Fast",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "https://invalid.local",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4096,
};

const sampleNodes: NodeConfig[] = [
  { name: "node-a", url: "http://127.0.0.1:19101", token: "tok-a" },
  { name: "node-b", url: "http://127.0.0.1:19102", token: "tok-b" },
  { name: "prod-approval", url: "http://127.0.0.1:19103", token: "tok-p", approval: true },
];

const allParentTools = [...SUBAGENT_CANDIDATE_TOOLS, "subagent", "bash", "read", "write"];

function resolveTestModel(provider: string, id: string): Model<any> | undefined {
  if (provider === "anthropic" && id === "claude-sonnet") return textModel;
  if (provider === "openai" && id === "gpt-vision-fast") return nonReasoningVisionModel;
  return undefined;
}

type ContextTransform = (messages: any[], sessionId?: string) => any[];

function bindGateHarness(options: {
  gates?: SubagentGateHandler[];
  transforms?: ContextTransform[];
}) {
  const gates = options.gates ?? [];
  const transforms = options.transforms ?? [];
  return {
    async runToolCall(toolName: string, input: Record<string, any>, ctx: any) {
      for (const h of gates) {
        const res = await h({ toolName, toolCallId: "tc-1", input }, ctx);
        if (res !== undefined) return res;
      }
      return undefined;
    },
    async runContext(messages: any[], ctx: { sessionId: string }) {
      let current = messages;
      for (const transform of transforms) {
        current = transform(current, ctx.sessionId);
      }
      return current;
    },
  };
}

test("validateSubagentBatch enforces parameter bounds, mode/node disjointness, model resolution, and monotonic tools", () => {
  // Mutual exclusivity of task vs tasks
  assert.throws(
    () =>
      validateSubagentBatch(
        {},
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "high",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /Provide exactly one of 'task' or 'tasks'/,
  );

  assert.throws(
    () =>
      validateSubagentBatch(
        { task: "a", tasks: ["b"] },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "high",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /Provide exactly one of 'task' or 'tasks'/,
  );

  // Batch count 1..4
  assert.throws(
    () =>
      validateSubagentBatch(
        { tasks: ["1", "2", "3", "4", "5"] },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "high",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /between 1 and 4/,
  );

  // Prompt UTF-8 size <= 16 KiB
  assert.throws(
    () =>
      validateSubagentBatch(
        { task: "x".repeat(MAX_TASK_PROMPT_BYTES + 1) },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "high",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /prompt exceeds 16384 UTF-8 bytes/,
  );

  // mode="act" requires explicit non-empty nodes
  assert.throws(
    () =>
      validateSubagentBatch(
        { task: "deploy patch", mode: "act" },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "high",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /mode="act" and requires an explicit non-empty nodes allowlist/,
  );

  // Shared act nodes are allowed by default; allowSharedActNodes: false enforces disjoint nodes
  const defaultSharedBatch = validateSubagentBatch(
    {
      mode: "act",
      tasks: [
        { name: "t1", task: "step 1", nodes: ["node-a"] },
        { name: "t2", task: "step 2", nodes: ["node-a", "node-b"] },
      ],
    },
    {
      parentSessionId: "p1",
      parentModel: textModel,
      parentThinkingLevel: "high",
      parentActiveTools: allParentTools,
      resolveModel: resolveTestModel,
      configuredNodes: sampleNodes,
    },
  );
  assert.equal(defaultSharedBatch.length, 2);
  assert.deepEqual(defaultSharedBatch[0].allowedNodes, ["node-a"]);
  assert.deepEqual(defaultSharedBatch[1].allowedNodes, ["node-a", "node-b"]);

  assert.throws(
    () =>
      validateSubagentBatch(
        {
          mode: "act",
          allowSharedActNodes: false,
          tasks: [
            { name: "t1", task: "step 1", nodes: ["node-a"] },
            { name: "t2", task: "step 2", nodes: ["node-a", "node-b"] },
          ],
        },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "high",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /Conflicting mode="act" node "node-a"/,
  );

  // Explicit allowSharedActNodes: true also permits shared act nodes; model override & !reasoning clamps thinkingLevel to "off"
  const sharedBatch = validateSubagentBatch(
    {
      mode: "act",
      allowSharedActNodes: true,
      tasks: [
        { name: "t1", task: "step 1", nodes: ["node-a", "node-a"], model: "openai/gpt-vision-fast", thinkingLevel: "high" },
        { name: "t2", task: "step 2", nodes: ["node-a"], model: { provider: "anthropic", id: "claude-sonnet" } },
      ],
    },
    {
      parentSessionId: "p1",
      parentModel: textModel,
      parentThinkingLevel: "max",
      parentActiveTools: allParentTools,
      resolveModel: resolveTestModel,
      configuredNodes: sampleNodes,
    },
  );
  assert.equal(sharedBatch.length, 2);
  assert.deepEqual(sharedBatch[0].allowedNodes, ["node-a"]);
  assert.equal(sharedBatch[0].thinkingLevel, "off"); // clamped because reasoning === false
  assert.equal(sharedBatch[1].thinkingLevel, "xhigh"); // normalized from parent "max"
  assert.equal(sharedBatch[0].effectiveTools.includes("subagent"), false);
  assert.equal(sharedBatch[0].effectiveTools.includes("bash"), false);
  assert.equal(sharedBatch[0].effectiveTools.includes("node_exec"), true);

  // Readonly default strips mutating tools; explicit forbidden/inactive tools fail fast
  const roBatch = validateSubagentBatch(
    { task: "inspect logs" },
    {
      parentSessionId: "p1",
      parentModel: textModel,
      parentThinkingLevel: "medium",
      parentActiveTools: allParentTools,
      resolveModel: resolveTestModel,
      configuredNodes: sampleNodes,
    },
  );
  assert.equal(roBatch[0].mode, "readonly");
  assert.equal(roBatch[0].effectiveTools.includes("node_exec"), false);
  assert.equal(roBatch[0].effectiveTools.includes("node_write"), false);
  assert.equal(roBatch[0].effectiveTools.includes("node_read"), true);

  assert.throws(
    () =>
      validateSubagentBatch(
        { task: "bad tool", mode: "readonly", tools: ["node_read", "node_exec"] },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "medium",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /forbidden in mode="readonly"/,
  );

  assert.throws(
    () =>
      validateSubagentBatch(
        { task: "recursive", tools: ["subagent"] },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "medium",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /disallowed or unknown subagent tool "subagent"/,
  );

  assert.throws(
    () =>
      validateSubagentBatch(
        { task: "inactive in parent", tools: ["node_read"] },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "medium",
          parentActiveTools: ["node_list"], // node_read not active in parent
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /not active in the parent session/,
  );
});

test("createSubagentGateHandler enforces recovery priority, node scopes, approval=true, media, and exec clamping", async () => {
  const nodeMap = new Map(sampleNodes.map((n) => [n.name, n]));
  const sessionId = "subagent-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const deadlineAt = Date.now() + 15_000;

  const actHarness = bindGateHarness({
    gates: [
      createSubagentGateHandler({
        sessionId,
        mode: "act",
        allowedNodes: ["node-a", "prod-approval"],
        effectiveTools: [...SUBAGENT_CANDIDATE_TOOLS],
        maxTurns: 6,
        deadlineAt,
        getNodeConfig: (name) => nodeMap.get(name),
      }),
    ],
  });

  const baseCtx = {
    sessionId,
    model: textModel,
    getBranch: () => [],
  };

  // 1. Recovery parameters blocked when NOT recovering
  const nonRecRes = await actHarness.runToolCall(
    "node_write",
    { recovery: { operationRef: "op-1", action: "adopt" } },
    baseCtx,
  );
  assert.equal(nonRecRes?.block, true);
  const nonRecObs = await actHarness.runToolCall("node_status", { operationRef: "op-1" }, baseCtx);
  assert.equal(nonRecObs?.block, true);

  // When session IS recovering: single-key recovery & node_status({ operationRef }) pass even past deadline/turns!
  const offRecovering = registerSessionExecution(sessionId, { assertReady() {}, recovering: true });
  try {
    const expiredGate = bindGateHarness({
      gates: [
        createSubagentGateHandler({
          sessionId,
          mode: "act",
          allowedNodes: ["node-a"],
          effectiveTools: ["node_status", "node_write"],
          maxTurns: 1,
          deadlineAt: Date.now() - 5_000,
          getNodeConfig: (name) => nodeMap.get(name),
        }),
      ],
    });
    const overTurnCtx = {
      sessionId,
      model: textModel,
      getBranch: () => [
        { role: "assistant", content: [{ type: "toolCall", id: "1", name: "node_write", arguments: {} }] },
        { role: "assistant", content: [{ type: "toolCall", id: "2", name: "node_write", arguments: {} }] },
        { role: "assistant", content: [{ type: "toolCall", id: "3", name: "node_write", arguments: {} }] },
      ],
    };
    assert.equal(
      await expiredGate.runToolCall("node_status", { operationRef: "op-1" }, overTurnCtx),
      undefined,
    );
    assert.equal(
      await expiredGate.runToolCall("node_write", { recovery: { operationRef: "op-1", action: "adopt" } }, overTurnCtx),
      undefined,
    );
    // Mixed recovery + normal arguments blocked
    const mixed = await expiredGate.runToolCall(
      "node_write",
      { recovery: { operationRef: "op-1", action: "adopt" }, path: "/etc/hosts" },
      overTurnCtx,
    );
    assert.equal(mixed?.block, true);
  } finally {
    offRecovering();
  }

  // 2. node_read: node vs resultRef.node + image guard
  assert.equal(
    (await actHarness.runToolCall("node_read", { node: "node-a", resultRef: { node: "node-a", id: "r1" } }, baseCtx))
      ?.block,
    true,
  );
  assert.equal(
    (await actHarness.runToolCall("node_read", { resultRef: { node: "node-b", id: "r1" } }, baseCtx))?.block,
    true,
  );
  assert.equal(
    await actHarness.runToolCall("node_read", { resultRef: { node: "node-a", id: "r1" } }, baseCtx),
    undefined,
  );
  // Whole-file image blocked on text-only model, allowed with offset/limit or vision model
  assert.equal(
    (await actHarness.runToolCall("node_read", { node: "node-a", path: "/tmp/screen.png" }, baseCtx))?.block,
    true,
  );
  assert.equal(
    await actHarness.runToolCall("node_read", { node: "node-a", path: "/tmp/screen.png", offset: 0, limit: 64 }, baseCtx),
    undefined,
  );
  assert.equal(
    await actHarness.runToolCall(
      "node_read",
      { node: "node-a", path: "/tmp/screen.png" },
      { ...baseCtx, model: nonReasoningVisionModel },
    ),
    undefined,
  );

  // 3. node_status: tracking blocked; when allowedNodes is set, node_status({}) is blocked while allowed node passes
  assert.equal(
    (await actHarness.runToolCall("node_status", { tracking: { action: "stop" } }, baseCtx))?.block,
    true,
  );
  assert.equal(
    (await actHarness.runToolCall("node_status", {}, baseCtx))?.block,
    true,
  );
  assert.equal(
    await actHarness.runToolCall("node_status", { node: "node-a" }, baseCtx),
    undefined,
  );
  assert.equal(
    (await actHarness.runToolCall("node_status", { node: "node-b" }, baseCtx))?.block,
    true,
  );
  const unrestrictedStatusHarness = bindGateHarness({
    gates: [
      createSubagentGateHandler({
        sessionId,
        mode: "readonly",
        effectiveTools: ["node_status"],
        maxTurns: 4,
        deadlineAt: Date.now() + 60_000,
      }),
    ],
  });
  assert.equal(
    await unrestrictedStatusHarness.runToolCall("node_status", {}, baseCtx),
    undefined,
  );

  // 4. approval=true fail-closed on mutations, allowed on readonly stat
  assert.equal(
    await actHarness.runToolCall("node_fs", { node: "prod-approval", action: "stat", path: "/app" }, baseCtx),
    undefined,
  );
  assert.equal(
    (await actHarness.runToolCall("node_fs", { node: "prod-approval", action: "rm", path: "/app/tmp" }, baseCtx))
      ?.block,
    true,
  );
  assert.equal(
    (await actHarness.runToolCall("node_write", { node: "prod-approval", path: "/a", content: "x" }, baseCtx))?.block,
    true,
  );
  assert.equal(
    (
      await actHarness.runToolCall(
        "node_transfer",
        { sourceNode: "node-a", sourcePath: "/a", targetNode: "prod-approval", targetPath: "/b" },
        baseCtx,
      )
    )?.block,
    true,
  );
  assert.equal(
    (
      await actHarness.runToolCall(
        "node_transfer",
        { sourceNode: "node-a", sourcePath: "/a", targetNode: "node-b", targetPath: "/b" },
        baseCtx,
      )
    )?.block,
    true,
  );

  // 5. node_exec: sessionId forbidden, waitTimeout<=0 forbidden, budgets clamped to remainingMs
  assert.equal(
    (await actHarness.runToolCall("node_exec", { node: "node-a", command: "ls", sessionId: "s1" }, baseCtx))?.block,
    true,
  );
  assert.equal(
    (await actHarness.runToolCall("node_exec", { node: "node-a", command: "ls", waitTimeout: 0 }, baseCtx))?.block,
    true,
  );
  const execInput: Record<string, any> = {
    node: "node-a",
    command: "pytest",
    timeout: 600_000,
    waitTimeout: 120_000,
    waitTimeoutMs: 90_000,
  };
  assert.equal(await actHarness.runToolCall("node_exec", execInput, baseCtx), undefined);
  assert.ok(execInput.timeout <= 15_000 && execInput.timeout > 0);
  assert.ok(execInput.waitTimeout <= 15_000 && execInput.waitTimeout > 0);
  assert.ok(execInput.waitTimeoutMs <= 15_000 && execInput.waitTimeoutMs > 0);
});

test("stateless turn horizon (maxTurns=1) allows parallel batch on turn 1, warns on turn 2, terminates on turn 3, and preserves Turn notice order", async () => {
  const sessionId = "subagent-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const branch: any[] = [{ role: "user", content: "check cluster" }];

  // Earlier context transform (simulating host.ts buildRecoveryContext) returns a cloned array
  const earlierContextTransform: ContextTransform = (messages) => [...messages];

  const harness = bindGateHarness({
    gates: [
      createSubagentGateHandler({
        sessionId,
        mode: "readonly",
        effectiveTools: ["node_list", "node_read"],
        maxTurns: 1,
        deadlineAt: Date.now() + 60_000,
      }),
    ],
    transforms: [
      earlierContextTransform,
      createSubagentTurnTransform({ sessionId, maxTurns: 1 }),
    ],
  });

  const ctx = {
    sessionId,
    model: textModel,
    getBranch: () => branch,
  };

  // Before any assistant toolCall turn: no budget notice injected
  const preContext = await harness.runContext(branch, ctx);
  assert.equal(preContext.length, 1);

  // Turn 1: SDK persists assistant message with 2 parallel toolCalls BEFORE tool_call fires
  branch.push({
    role: "assistant",
    content: [
      { type: "toolCall", id: "c1", name: "node_list", arguments: { node: "node-a" } },
      { type: "toolCall", id: "c2", name: "node_read", arguments: { node: "node-a", path: "/var/log/syslog" } },
    ],
  });
  assert.equal(countUsedToolTurns(branch), 1);
  assert.equal(await harness.runToolCall("node_list", { node: "node-a" }, ctx), undefined);
  assert.equal(await harness.runToolCall("node_read", { node: "node-a", path: "/var/log/syslog" }, ctx), undefined);

  // Synthesis turn context: Turn extension runs LAST and appends budget notice without being overwritten
  const synthContext = await harness.runContext(branch, ctx);
  assert.equal(synthContext.length, 3);
  assert.match(JSON.stringify(synthContext.at(-1)), /Subagent Budget Notice/);

  // Turn 2 (usedToolTurns === maxTurns + 1 === 2): disobedient parallel batch -> blocked WITHOUT terminate
  branch.push({
    role: "assistant",
    content: [
      { type: "toolCall", id: "c3", name: "node_list", arguments: { node: "node-a" } },
      { type: "toolCall", id: "c4", name: "node_list", arguments: { node: "node-b" } },
    ],
  });
  const block1 = await harness.runToolCall("node_list", { node: "node-a" }, ctx);
  const block2 = await harness.runToolCall("node_list", { node: "node-b" }, ctx);
  assert.equal(block1?.block, true);
  assert.equal(block1?.terminate, undefined);
  assert.equal(block2?.block, true);
  assert.equal(block2?.terminate, undefined);

  // Turn 3 (usedToolTurns === maxTurns + 2 === 3): hard ceiling -> blocked WITH terminate: true on ALL calls
  branch.push({
    role: "assistant",
    content: [
      { type: "toolCall", id: "c5", name: "node_list", arguments: { node: "node-a" } },
      { type: "toolCall", id: "c6", name: "bad_tool", arguments: {} },
    ],
  });
  const hard1 = await harness.runToolCall("node_list", { node: "node-a" }, ctx);
  const hard2 = await harness.runToolCall("bad_tool", {}, ctx);
  assert.deepEqual(hard1, { block: true, terminate: true, reason: "Hard turn ceiling reached." });
  assert.deepEqual(hard2, { block: true, terminate: true, reason: "Hard turn ceiling reached." });
  assert.equal(countExecutedToolTurns(branch, 1), 1);
});

test("extractSubagentOutput skips empty aborted assistant messages and tool-only turns", () => {
  const entries = [
    { type: "message", message: { role: "user", content: "diagnose" } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Root cause: disk /dev/nvme0n1p1 is at 99% inode usage." },
          { type: "toolCall", id: "t1", name: "node_list", arguments: { node: "node-a" } },
        ],
      },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "t2", name: "node_list", arguments: { node: "node-a" } }],
      },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        stopReason: "aborted",
        content: [{ type: "text", text: "   " }],
      },
    },
  ];
  assert.equal(extractSubagentOutput(entries), "Root cause: disk /dev/nvme0n1p1 is at 99% inode usage.");
});

test("policy audit regressions: plain-object checks, Object.hasOwn recovery, strict numeric bounds, timeout>=1, image-model gate, act+node_status, and recovery turn accounting", async () => {
  // 1. Strict typeof === "number" for maxTurns and timeoutMs (reject booleans/strings)
  assert.throws(
    () =>
      validateSubagentBatch(
        { task: "check", maxTurns: true as any },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "off",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /maxTurns must be an integer number/,
  );

  assert.throws(
    () =>
      validateSubagentBatch(
        { task: "check", timeoutMs: "10000" as any },
        {
          parentSessionId: "p1",
          parentModel: textModel,
          parentThinkingLevel: "off",
          parentActiveTools: allParentTools,
          resolveModel: resolveTestModel,
          configuredNodes: sampleNodes,
        },
      ),
    /timeoutMs must be a number/,
  );

  // 2. mode="act" auto-includes node_status when parent has it, and fails in Managed Brain if parent lacks node_status
  const actNarrowed = validateSubagentBatch(
    { task: "write file", mode: "act", nodes: ["node-a"], tools: ["node_write"] },
    {
      parentSessionId: "p1",
      parentModel: textModel,
      parentThinkingLevel: "off",
      parentActiveTools: ["node_write", "node_status"],
      resolveModel: resolveTestModel,
      configuredNodes: sampleNodes,
    },
  );
  assert.deepEqual(actNarrowed[0].effectiveTools, ["node_write", "node_status"]);

  const dummyCoord = new StageCoordinator(new MemoryStageStore(), "tok");
  setTestStageCoordinator(dummyCoord);
  try {
    assert.throws(
      () =>
        validateSubagentBatch(
          { task: "write file", mode: "act", nodes: ["node-a"], tools: ["node_write"] },
          {
            parentSessionId: "p-no-status",
            parentModel: textModel,
            parentThinkingLevel: "off",
            parentActiveTools: ["node_write"], // missing node_status!
            resolveModel: resolveTestModel,
            configuredNodes: sampleNodes,
          },
        ),
      /requires "node_status" to be active in the parent session/,
    );
  } finally {
    setTestStageCoordinator(undefined);
  }

  // 3. Gate plain-object, Object.hasOwn("recovery"), node_image_model vision check, and timeout/waitTimeout < 1
  const sessionId = "subagent-cccccccccccccccccccccccccccccccc";
  const nodeMap = new Map(sampleNodes.map((n) => [n.name, n]));
  const gate = bindGateHarness({
    gates: [
      createSubagentGateHandler({
        sessionId,
        mode: "act",
        allowedNodes: ["node-a"],
        effectiveTools: ["node_status", "node_write", "node_exec", "node_image_model"],
        maxTurns: 2,
        deadlineAt: Date.now() + 30_000,
        getNodeConfig: (name) => nodeMap.get(name),
      }),
    ],
  });
  const ctx = {
    sessionId,
    model: textModel,
    getBranch: () => [] as any[],
  };

  // Non-plain input rejected
  assert.equal((await gate.runToolCall("node_write", ["not-plain"] as any, ctx))?.block, true);
  assert.equal((await gate.runToolCall("node_write", new Date() as any, ctx))?.block, true);

  // Object.hasOwn({ recovery: undefined }, "recovery") blocked when not recovering
  assert.equal((await gate.runToolCall("node_write", { recovery: undefined }, ctx))?.block, true);

  // node_image_model blocked on text-only model, allowed on vision model
  assert.equal(
    (await gate.runToolCall("node_image_model", { node: "node-a", path: "/a.png" }, ctx))?.block,
    true,
  );
  assert.equal(
    await gate.runToolCall(
      "node_image_model",
      { node: "node-a", path: "/a.png" },
      { ...ctx, model: nonReasoningVisionModel },
    ),
    undefined,
  );

  // node_exec timeout: 0.5 / waitTimeout: 0.5 / timeout: "100" / detached: true rejected
  assert.equal(
    (await gate.runToolCall("node_exec", { node: "node-a", command: "ls", timeout: 0.5 }, ctx))?.block,
    true,
  );
  assert.equal(
    (await gate.runToolCall("node_exec", { node: "node-a", command: "ls", waitTimeout: 0.5 }, ctx))?.block,
    true,
  );
  assert.equal(
    (await gate.runToolCall("node_exec", { node: "node-a", command: "ls", timeout: "100" as any }, ctx))?.block,
    true,
  );
  assert.equal(
    (await gate.runToolCall("node_exec", { node: "node-a", command: "ls", detached: true }, ctx))?.block,
    true,
  );
  assert.equal(
    (await gate.runToolCall("node_exec", { node: "node-a", command: "ls", detached: "true" as any }, ctx))?.block,
    true,
  );

  // 4. Recovery schema validation, countUsedToolTurns ignoring recovery calls, and maxTurns + 8 ceiling
  const branchWithRecovery = [
    { role: "assistant", content: [{ type: "toolCall", id: "b1", name: "node_write", arguments: { node: "node-a", path: "/x", content: "1" } }] },
    { role: "assistant", content: [{ type: "toolCall", id: "r1", name: "node_status", arguments: { operationRef: "op-1" } }] },
    { role: "assistant", content: [{ type: "toolCall", id: "r2", name: "node_write", arguments: { recovery: { operationRef: "op-1", action: "adopt" } } }] },
  ];
  assert.equal(countUsedToolTurns(branchWithRecovery), 1, "pure recovery turns must not consume maxTurns");

  const offRec = registerSessionExecution(sessionId, { assertReady() {}, recovering: true });
  try {
    assert.equal(
      (await gate.runToolCall("node_write", { recovery: { operationRef: "", action: "adopt" } }, ctx))?.block,
      true,
    );
    assert.equal(
      (await gate.runToolCall("node_write", { recovery: { operationRef: "op-1", action: "bogus" } }, ctx))?.block,
      true,
    );
    assert.equal(
      (await gate.runToolCall("node_write", { recovery: { operationRef: "op-1", action: "adopt", extra: 1 } }, ctx))?.block,
      true,
    );
    // Exceeding maxTurns + 8 total assistant tool turns during recovery triggers terminate: true
    const runawayBranch = Array.from({ length: 10 }, (_, i) => ({
      role: "assistant",
      content: [{ type: "toolCall", id: `loop-${i}`, name: "node_status", arguments: { operationRef: "op-1" } }],
    }));
    const ceilingRes = await gate.runToolCall(
      "node_status",
      { operationRef: "op-1" },
      { ...ctx, sessionId, getBranch: () => runawayBranch },
    );
    assert.deepEqual(ceilingRes, {
      block: true,
      terminate: true,
      reason: "Recovery turn safety ceiling reached.",
    });
  } finally {
    offRec();
  }
});

test("N6 buildSubagentSystemPrompt includes UNTRUSTED_REMOTE_EVENT_RULE for readonly and act subagents", () => {
  const roPrompt = buildSubagentSystemPrompt({
    name: "inspector",
    mode: "readonly",
    maxTurns: 4,
    timeoutMs: 30_000,
  });
  assert.ok(roPrompt.includes('You are Hecatos Subagent "inspector"'));
  assert.ok(roPrompt.includes(SUBAGENT_UNTRUSTED_REMOTE_DATA_RULE));
  assert.ok(!roPrompt.includes(UNTRUSTED_REMOTE_EVENT_RULE));
  assert.doesNotMatch(roPrompt, /## Hecatos identity and remote-work rules/);

  const actPrompt = buildSubagentSystemPrompt({
    name: "deployer",
    mode: "act",
    allowedNodes: ["node-a"],
    maxTurns: 3,
    timeoutMs: 45_000,
  });
  assert.ok(actPrompt.includes("Allowed target nodes: node-a."));
  assert.ok(actPrompt.includes(SUBAGENT_UNTRUSTED_REMOTE_DATA_RULE));
  assert.ok(!actPrompt.includes(UNTRUSTED_REMOTE_EVENT_RULE));
  assert.doesNotMatch(actPrompt, /## Hecatos identity and remote-work rules/);
});

test("subagent gate allows valid node_recover during recovery (even past deadline/turns) and blocks it outside recovery", async () => {
  const sessionId = "subagent-gate-node-recover";
  const offRecovering = registerSessionExecution(sessionId, { assertReady() {}, recovering: true });
  try {
    const expiredGate = bindGateHarness({
      gates: [
        createSubagentGateHandler({
          sessionId,
          mode: "act",
          allowedNodes: ["node-a"],
          effectiveTools: ["node_write", "node_status"],
          maxTurns: 1,
          deadlineAt: Date.now() - 1000,
        }),
      ],
    });
    const overTurnCtx = {
      sessionId,
      model: textModel,
      getBranch: () => [
        { role: "assistant", content: [{ type: "toolCall", id: "b1", name: "node_write", arguments: { node: "node-a", path: "/a", content: "x" } }] },
        { role: "assistant", content: [{ type: "toolCall", id: "r1", name: "node_recover", arguments: { operationRef: "op-1", action: "adopt" } }] },
      ],
    };
    assert.equal(countUsedToolTurns(overTurnCtx.getBranch()), 1, "node_recover turns must not consume business maxTurns");
    assert.equal(
      await expiredGate.runToolCall("node_recover", { operationRef: "op-1", action: "adopt" }, overTurnCtx),
      undefined,
    );
    assert.equal(
      (await expiredGate.runToolCall("node_recover", { operationRef: "", action: "adopt" }, overTurnCtx))?.block,
      true,
    );
    assert.equal(
      (await expiredGate.runToolCall("node_recover", { operationRef: "op-1", action: "adopt", extra: 1 }, overTurnCtx))?.block,
      true,
    );
  } finally {
    offRecovering();
  }

  const nonRecoveringGate = bindGateHarness({
    gates: [
      createSubagentGateHandler({
        sessionId: "subagent-gate-non-recovering",
        mode: "act",
        allowedNodes: ["node-a"],
        effectiveTools: ["node_write", "node_status"],
        maxTurns: 3,
        deadlineAt: Date.now() + 60_000,
      }),
    ],
  });
  const blocked = await nonRecoveringGate.runToolCall(
    "node_recover",
    { operationRef: "op-1", action: "cancel" },
    { sessionId: "subagent-gate-non-recovering", model: textModel, getBranch: () => [] },
  );
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /only valid when recovering/);
});

test("subagent gate closes whole-file image bypass and maxTurns bypass under optional null arguments", async () => {
  const nodeMap = new Map(sampleNodes.map((n) => [n.name, n]));
  const sessionId = "subagent-null-safety-gate";
  const textModel = { provider: "anthropic", id: "claude", input: ["text"] };
  const gate = bindGateHarness({
    gates: [
      createSubagentGateHandler({
        sessionId,
        mode: "act",
        allowedNodes: ["node-a"],
        effectiveTools: ["node_read", "node_status", "node_exec"],
        maxTurns: 2,
        deadlineAt: Date.now() + 60_000,
        getNodeConfig: (name) => nodeMap.get(name),
      }),
    ],
  });
  const baseCtx = { sessionId, model: textModel, getBranch: () => [] };

  // 1. Whole-file image gate MUST block node_read on .png even when optional params are explicit null!
  for (const args of [
    { node: "node-a", path: "/secret.png", offset: null },
    { node: "node-a", path: "/secret.png", grep: null, limit: null },
    { node: "node-a", path: "/secret.png", resultRef: null, text: null },
  ]) {
    const verdict = await gate.runToolCall("node_read", args, baseCtx);
    assert.equal(verdict?.block, true, `image gate must block ${JSON.stringify(args)}`);
    assert.match(verdict?.reason ?? "", /image/i);
  }

  // 2. Valid optional null arguments on node_read, node_status, and node_exec must NOT be falsely blocked.
  assert.equal(
    await gate.runToolCall("node_read", { node: null, path: null, resultRef: { node: "node-a", id: "r1" } }, baseCtx),
    undefined,
  );
  assert.equal(
    await gate.runToolCall("node_status", { node: "node-a", operationRef: null, tracking: null }, baseCtx),
    undefined,
  );
  assert.equal(
    await gate.runToolCall("node_exec", { node: "node-a", command: "echo ok", sessionId: null, detached: null, keepStdin: null, timeout: null }, baseCtx),
    undefined,
  );

  // 3. Committed assistant history with node_status({ node: "node-a", operationRef: null }) or recovery: null MUST consume maxTurns!
  const historyWithNullOpRef = [
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "node_status", arguments: { node: "node-a", operationRef: null } }] },
    { role: "assistant", content: [{ type: "toolCall", id: "t2", name: "node_status", arguments: { node: "node-a", operationRef: null } }] },
    { role: "assistant", content: [{ type: "toolCall", id: "t3", name: "node_read", arguments: { node: "node-a", path: "/a", recovery: null } }] },
  ];
  assert.equal(countUsedToolTurns(historyWithNullOpRef), 3, "operationRef: null and recovery: null must not be counted as free recovery turns");
  const blockedNullRecovery = await gate.runToolCall("node_read", { node: "node-a", path: "/a", recovery: null }, baseCtx);
  assert.equal(blockedNullRecovery?.block, true);
  assert.match(blockedNullRecovery?.reason ?? "", /only valid when recovering/);
  const overBudget = await gate.runToolCall(
    "node_status",
    { node: "node-a", operationRef: null },
    { sessionId, model: textModel, getBranch: () => historyWithNullOpRef },
  );
  assert.equal(overBudget?.block, true);
  assert.match(overBudget?.reason ?? "", /Tool budget exhausted/);

  // 4. During recovery, node_status({ operationRef: "op-1", node: null }) and node_status({ node: "node-a", operationRef: null }) both succeed.
  const offRecovering = registerSessionExecution(sessionId, { assertReady: () => {}, recovering: true });
  try {
    assert.equal(
      await gate.runToolCall("node_status", { operationRef: "op-1", node: null }, baseCtx),
      undefined,
    );
    assert.equal(
      await gate.runToolCall("node_status", { node: "node-a", operationRef: null }, baseCtx),
      undefined,
    );
  } finally {
    offRecovering();
  }
});
