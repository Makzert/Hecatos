import assert from "node:assert/strict";
import test from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { toPiAiTool } from "../../runtime/tool-contract.ts";
import { createSessionPlanToolDefinition } from "../../brain/session-plan.ts";
import { createSubagentToolDefinition } from "../../subagents/tool.ts";
import { buildMcpToolList, toMcpAdvertisedSchema } from "../mcp-protocol.ts";
import { createGatewayServices } from "../runtime.ts";
import { buildGatewayTools } from "./index.ts";

test("all gateway + subagent modelView schemas are flat objects (zero top-level anyOf) and byte-identical across recovering", () => {
  const services = createGatewayServices();
  try {
    const tools = [
      ...buildGatewayTools(services),
      createSubagentToolDefinition({ getActiveTools: () => [], getThinkingLevel: () => "off" }),
      createSessionPlanToolDefinition(),
    ];
    const active = new Set(tools.map((t) => t.name));

    for (const tool of tools) {
      const normal = toPiAiTool(tool, { activeTools: active, recovering: false });
      const recovering = toPiAiTool(tool, { activeTools: active, recovering: true });
      assert.equal(
        JSON.stringify(normal),
        JSON.stringify(recovering),
        `tool ${tool.name} modelView must stay byte-identical across recovering transitions for prompt cache stability`,
      );
      assert.equal(
        (normal.parameters as any).anyOf,
        undefined,
        `tool ${tool.name} modelView must not emit top-level anyOf`,
      );
      assert.equal((normal.parameters as any).type, "object");
    }

    // Subagent scopes are also byte-identical across recovering transitions
    for (const tool of tools.filter((t) => t.name !== "subagent")) {
      const subNormal = toPiAiTool(tool, {
        activeTools: active,
        subagent: { mode: "readonly", allowedNodes: ["n1", "n2"] },
        recovering: false,
      });
      const subRecovering = toPiAiTool(tool, {
        activeTools: active,
        subagent: { mode: "readonly", allowedNodes: ["n1", "n2"] },
        recovering: true,
      });
      assert.equal(JSON.stringify(subNormal), JSON.stringify(subRecovering));
      assert.equal((subNormal.parameters as any).anyOf, undefined);
    }
  } finally {
    services.watchers.reset();
  }
});

test("node_read flattens to single object with StringEnum section and optional/required node scoping", () => {
  const services = createGatewayServices();
  try {
    const nodeRead = buildGatewayTools(services).find((t) => t.name === "node_read")!;
    const active = new Set(["node_read"]);
    const view = toPiAiTool(nodeRead, {
      activeTools: active,
      subagent: { mode: "readonly", allowedNodes: ["alpha", "beta"] },
      recovering: false,
    });
    const schema = view.parameters as any;
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.anyOf, undefined);
    assert.deepEqual(schema.properties.section.enum, ["payload", "stdout", "stderr"]);
    assert.match(schema.properties.node.description, /^Target node in delegation scope/);
    assert.match(schema.properties.resultRef.properties.node.description, /^Required node in delegation scope/);
    assert.equal(schema.properties.resultRef.additionalProperties, false);
  } finally {
    services.watchers.reset();
  }
});

test("node_bg omits legacy action=start fields in modelView and subagent node_status keeps node optional with operationRef", () => {
  const services = createGatewayServices();
  try {
    const tools = buildGatewayTools(services);
    const active = new Set(tools.map((t) => t.name));

    const nodeBg = tools.find((t) => t.name === "node_bg")!;
    const bgOrch = toPiAiTool(nodeBg, { activeTools: active, recovering: false }).parameters as any;
    assert.deepEqual(Object.keys(bgOrch.properties).sort(), ["action", "bgId", "cursor", "eof", "input", "limit", "node"]);
    assert.equal(bgOrch.properties.command, undefined);

    const bgSub = toPiAiTool(nodeBg, {
      activeTools: active,
      subagent: { mode: "readonly", allowedNodes: ["n1"] },
      recovering: false,
    }).parameters as any;
    assert.deepEqual(Object.keys(bgSub.properties).sort(), ["action", "bgId", "cursor", "limit", "node"]);
    assert.deepEqual(bgSub.properties.action.enum, ["status", "list", "read"]);

    const nodeStatus = tools.find((t) => t.name === "node_status")!;
    const statusSub = toPiAiTool(nodeStatus, {
      activeTools: active,
      subagent: { mode: "act", allowedNodes: ["n1", "n2"] },
      recovering: false,
    }).parameters as any;
    assert.equal(statusSub.additionalProperties, false);
    assert.equal(statusSub.properties.tracking, undefined);
    assert.ok(statusSub.properties.operationRef);
    assert.ok(!Array.isArray(statusSub.required) || !statusSub.required.includes("node"));
  } finally {
    services.watchers.reset();
  }
});

test("conditional descriptions never leak disabled tool names and subagent modelView flattens model spec", () => {
  const services = createGatewayServices();
  try {
    const tools = buildGatewayTools(services);
    const minimal = new Set(["node_exec", "node_image", "node_video"]);
    const execView = toPiAiTool(tools.find((t) => t.name === "node_exec")!, { activeTools: minimal, recovering: false });
    assert.doesNotMatch(JSON.stringify(execView), /node_bg|node_session/);
    const imgView = toPiAiTool(tools.find((t) => t.name === "node_image")!, { activeTools: minimal, recovering: false });
    assert.doesNotMatch(imgView.description, /node_image_model/);
    const vidView = toPiAiTool(tools.find((t) => t.name === "node_video")!, { activeTools: minimal, recovering: false });
    assert.doesNotMatch(vidView.description, /node_video_model/);
    const bgOnlyView = toPiAiTool(tools.find((t) => t.name === "node_bg")!, { activeTools: new Set(["node_bg"]), recovering: false });
    assert.doesNotMatch(JSON.stringify(bgOnlyView), /node_exec|session_wait/);
    const bgWithWaitNormal = toPiAiTool(tools.find((t) => t.name === "node_bg")!, { activeTools: new Set(["node_bg", "session_wait"]), recovering: false });
    const bgWithWaitRecovering = toPiAiTool(tools.find((t) => t.name === "node_bg")!, { activeTools: new Set(["node_bg", "session_wait"]), recovering: true });
    assert.equal(JSON.stringify(bgWithWaitNormal), JSON.stringify(bgWithWaitRecovering));
    assert.doesNotMatch(JSON.stringify(bgWithWaitNormal), /node_exec|node_status|node_read/);
    const bgWaitAction = (bgWithWaitNormal.parameters as any).properties.action;
    assert.deepEqual(bgWaitAction.enum, ["status", "read", "write", "kill", "cancel", "list"]);
    assert.match(bgWaitAction.description, /status snapshots state\/output.*prefer session_wait over polling status to avoid duplicate receipts/);
    assert.match(bgWaitAction.description, /read pages incremental output via cursor/);
    const bgSubWithWait = toPiAiTool(tools.find((t) => t.name === "node_bg")!, {
      activeTools: new Set(["node_bg", "session_wait"]),
      subagent: { mode: "readonly", allowedNodes: ["n1"] },
      recovering: false,
    });
    assert.doesNotMatch(JSON.stringify(bgSubWithWait), /session_wait/);
    assert.deepEqual((bgSubWithWait.parameters as any).properties.action.enum, ["status", "list", "read"]);
    const fsView = toPiAiTool(tools.find((t) => t.name === "node_fs")!, { activeTools: new Set(["node_fs"]), recovering: false });
    assert.doesNotMatch(fsView.description, /mkdir/);
    const transferWithFs = toPiAiTool(tools.find((t) => t.name === "node_transfer")!, { activeTools: new Set(["node_transfer", "node_fs"]), recovering: false });
    assert.match(transferWithFs.description, /two different remote nodes.*node_fs cp/);
    const transferOnly = toPiAiTool(tools.find((t) => t.name === "node_transfer")!, { activeTools: new Set(["node_transfer"]), recovering: false });
    assert.match(transferOnly.description, /two different remote nodes/);
    assert.doesNotMatch(transferOnly.description, /node_fs/);
    const videoModelWithVideo = toPiAiTool(tools.find((t) => t.name === "node_video_model")!, { activeTools: new Set(["node_video_model", "node_video"]), recovering: false });
    assert.match(videoModelWithVideo.description, /metadata only.*use node_video/);
    const videoModelOnly = toPiAiTool(tools.find((t) => t.name === "node_video_model")!, { activeTools: new Set(["node_video_model"]), recovering: false });
    assert.match(videoModelOnly.description, /metadata only/);
    assert.doesNotMatch(videoModelOnly.description, /node_video/);
    const readOrch = toPiAiTool(tools.find((t) => t.name === "node_read")!, { activeTools: new Set(["node_read"]), recovering: false }).parameters as any;
    assert.equal(readOrch.properties.hash.description, "Also return file SHA-256 (exclusive with grep/resultRef)");
    assert.equal(readOrch.properties.node.description, "Target node (with path; exclusive with resultRef)");
    assert.match(readOrch.properties.path.description, /directory path with grep/);
    assert.ok(readOrch.properties.matchOffset);
    const readSub = toPiAiTool(tools.find((t) => t.name === "node_read")!, {
      activeTools: new Set(["node_read"]),
      subagent: { mode: "readonly", allowedNodes: ["alpha", "beta"] },
      recovering: false,
    }).parameters as any;
    assert.match(readSub.properties.node.description, /^Target node in delegation scope \(with path; exclusive with resultRef\)\.$/);
    assert.doesNotMatch(JSON.stringify(readSub), /node_status/);
    const sessionOrch = toPiAiTool(tools.find((t) => t.name === "node_session")!, { activeTools: new Set(["node_session"]), recovering: false }).parameters as any;
    assert.equal(sessionOrch.properties.cwd.description, "Initial abs cwd (for start)");
    const updateOrch = toPiAiTool(tools.find((t) => t.name === "node_update")!, { activeTools: new Set(["node_update"]), recovering: false }).parameters as any;
    assert.equal(updateOrch.properties.queueWaitMs.description, "Queue wait ms (default 25000)");

    const subTool = createSubagentToolDefinition({ getActiveTools: () => [], getThinkingLevel: () => "off" });
    const subView = toPiAiTool(subTool, { activeTools: new Set(["subagent"]), recovering: false }).parameters as any;
    assert.equal(subView.additionalProperties, false);
    assert.equal(subView.properties.model.type, "string");
    const taskObjBranch = subView.properties.tasks.items;
    assert.equal(taskObjBranch.type, "object");
    assert.equal(taskObjBranch.anyOf, undefined);
    assert.equal(taskObjBranch.properties.model.type, "string");
    assert.equal(taskObjBranch.additionalProperties, false);
    // Runtime validation keeps backward compatibility for string-array shorthand tasks.
    assert.deepEqual(
      validateToolArguments(toPiAiTool(subTool), {
        type: "toolCall",
        id: "sub-str-tasks",
        name: "subagent",
        arguments: { tasks: ["inspect logs", "check config"] },
      }),
      { tasks: ["inspect logs", "check config"] },
    );
  } finally {
    services.watchers.reset();
  }
});

test("node_status tracking matches runtime object contract, zero ~optional leakage, and flat schemas preserve null-dropping", () => {
  const services = createGatewayServices();
  try {
    const tools = [
      ...buildGatewayTools(services),
      createSubagentToolDefinition({ getActiveTools: () => [], getThinkingLevel: () => "off" }),
      createSessionPlanToolDefinition(),
    ];
    const active = new Set(tools.map((t) => t.name));

    // 1. Zero "~optional" leakage across orchestrator, subagent, raw, and MCP schemas.
    for (const tool of tools) {
      assert.equal(JSON.stringify(tool.parameters).includes("~optional"), false, `${tool.name} raw parameters leaked ~optional`);
      const orch = toPiAiTool(tool, { activeTools: active, recovering: false });
      const orchJson = JSON.stringify(orch.parameters);
      assert.equal(orchJson.includes("~optional"), false, `${tool.name} orch modelView leaked ~optional`);
      assert.equal(orchJson.includes('"anyOf"'), false, `${tool.name} orch modelView must not emit anyOf`);
      assert.equal(orchJson.includes('"oneOf"'), false, `${tool.name} orch modelView must not emit oneOf`);
      if (tool.name !== "subagent" && tool.name !== "session_plan") {
        const sub = toPiAiTool(tool, {
          activeTools: active,
          subagent: { mode: "readonly", allowedNodes: ["alpha"] },
          recovering: false,
        });
        const subJson = JSON.stringify(sub.parameters);
        assert.equal(subJson.includes("~optional"), false, `${tool.name} subagent modelView leaked ~optional`);
        assert.equal(subJson.includes('"anyOf"'), false, `${tool.name} subagent modelView must not emit anyOf`);
        assert.equal(subJson.includes('"oneOf"'), false, `${tool.name} subagent modelView must not emit oneOf`);
      }
      // Every gateway tool's runtime parameters is a flat object (zero top-level anyOf),
      // while recoverable tools expose legacyRecoveryParameters separately.
      assert.equal((tool.parameters as any).anyOf, undefined, `${tool.name} runtime parameters must not wrap top-level anyOf`);
    }
    for (const mcpTool of buildMcpToolList(services, true)) {
      const adv = toMcpAdvertisedSchema(mcpTool);
      assert.equal(JSON.stringify(adv).includes("~optional"), false, `MCP ${mcpTool.name} leaked ~optional`);
    }

    // 2. node_status.tracking modelView matches runtime object schema (stop | resume) and never mentions disabled node_bg.
    const nodeStatus = tools.find((t) => t.name === "node_status")!;
    const statusOrch = toPiAiTool(nodeStatus, { activeTools: new Set(["node_status"]), recovering: false });
    assert.doesNotMatch(JSON.stringify(statusOrch), /node_bg/);
    const trackingSchema = (statusOrch.parameters as any).properties.tracking;
    assert.equal(trackingSchema.type, "object");
    assert.equal(trackingSchema.additionalProperties, false);
    assert.deepEqual(trackingSchema.properties.action.enum, ["stop", "resume"]);
    assert.equal(trackingSchema.properties.kind.const, "bg");
    assert.deepEqual(
      validateToolArguments(toPiAiTool(nodeStatus), {
        type: "toolCall", id: "st-stop", name: "node_status",
        arguments: { tracking: { action: "stop", node: "test-node", kind: "bg", bgId: "bg-1" } },
      }),
      { tracking: { action: "stop", node: "test-node", kind: "bg", bgId: "bg-1" } },
    );
    assert.deepEqual(
      validateToolArguments(toPiAiTool(nodeStatus), {
        type: "toolCall", id: "st-resume", name: "node_status",
        arguments: { tracking: { action: "resume", node: "test-node", kind: "bg", bgId: "bg-1" } },
      }),
      { tracking: { action: "resume", node: "test-node", kind: "bg", bgId: "bg-1" } },
    );
    assert.throws(
      () => validateToolArguments(toPiAiTool(nodeStatus), {
        type: "toolCall", id: "st-bad", name: "node_status",
        arguments: { tracking: { action: "status", node: "test-node", kind: "bg", bgId: "bg-1" } },
      }),
      /expected one of \["stop","resume"\]/,
    );

    // 3. Flat runtime schemas restore pi-schema Pass 1 dropOptionalNulls across all recoverable tools
    //    and eliminate bogus "recovery: missing" errors on node_read!
    const nodeRead = tools.find((t) => t.name === "node_read")!;
    const nodeExec = tools.find((t) => t.name === "node_exec")!;
    const nodeBg = tools.find((t) => t.name === "node_bg")!;

    assert.deepEqual(
      validateToolArguments(toPiAiTool(nodeRead), {
        type: "toolCall", id: "nr-1", name: "node_read",
        arguments: { node: null, path: null, resultRef: { node: "test-node", id: "res-1" }, section: "stdout" },
      }),
      { resultRef: { node: "test-node", id: "res-1" }, section: "stdout" },
    );
    assert.deepEqual(
      validateToolArguments(toPiAiTool(nodeRead), {
        type: "toolCall", id: "nr-2", name: "node_read",
        arguments: { node: "test-node", path: "/tmp/a.log", grep: null, offset: null },
      }),
      { node: "test-node", path: "/tmp/a.log" },
    );
    assert.throws(
      () => validateToolArguments(toPiAiTool(nodeRead), {
        type: "toolCall", id: "nr-bad", name: "node_read",
        arguments: { node: "test-node", path: "/tmp/a.log", offset: -1 },
      }),
      (err: any) => !/recovery:\s*missing/i.test(String(err?.message)) && /offset/.test(String(err?.message)),
    );
    assert.deepEqual(
      validateToolArguments(toPiAiTool(nodeExec), {
        type: "toolCall", id: "ne-1", name: "node_exec",
        arguments: { node: "test-node", command: "echo ok", timeout: null, cwd: null, program: null },
      }),
      { node: "test-node", command: "echo ok" },
    );
    assert.deepEqual(
      validateToolArguments(toPiAiTool(nodeBg), {
        type: "toolCall", id: "nb-1", name: "node_bg",
        arguments: { action: "write", node: "test-node", bgId: "b1", input: null, eof: true },
      }),
      { action: "write", node: "test-node", bgId: "b1", eof: true },
    );
    const sessionPlanTool = tools.find((t) => t.name === "session_plan")!;
    assert.deepEqual(
      validateToolArguments(toPiAiTool(sessionPlanTool), {
        type: "toolCall", id: "sp-1", name: "session_plan",
        arguments: { goal: null, steps: [{ title: "Inspect", status: "in_progress", note: null }] },
      }),
      { steps: [{ title: "Inspect", status: "in_progress" }] },
    );

    // 4. Legacy recovery schema stays available and fail-closed on legacyRecoveryParameters.
    assert.ok(nodeRead.legacyRecoveryParameters);
    const legacyTool = { name: nodeRead.name, description: nodeRead.description, parameters: nodeRead.legacyRecoveryParameters! };
    assert.deepEqual(
      validateToolArguments(legacyTool, {
        type: "toolCall", id: "rec-ok", name: "node_read",
        arguments: { recovery: { operationRef: "op-1", action: "adopt" } },
      }),
      { recovery: { operationRef: "op-1", action: "adopt" } },
    );
    assert.throws(
      () => validateToolArguments(legacyTool, {
        type: "toolCall", id: "rec-mix", name: "node_read",
        arguments: { recovery: { operationRef: "op-1", action: "adopt" }, node: "test-node" },
      }),
      /node: unknown field/,
    );
    assert.throws(
      () => validateToolArguments(legacyTool, {
        type: "toolCall", id: "rec-bad-act", name: "node_read",
        arguments: { recovery: { operationRef: "op-1", action: "bogus" } },
      }),
      /expected one of \["retry","adopt","cancel"\]/,
    );
  } finally {
    services.watchers.reset();
  }
});
