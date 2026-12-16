import assert from "node:assert/strict";
import test from "node:test";
import { toPiAiTool } from "../../runtime/tool-contract.ts";
import { createSubagentToolDefinition } from "../../subagents/tool.ts";
import { createGatewayServices } from "../runtime.ts";
import { buildGatewayTools } from "./index.ts";

test("all gateway + subagent modelView schemas are flat objects (zero top-level anyOf) and byte-identical across recovering", () => {
  const services = createGatewayServices();
  try {
    const tools = [
      ...buildGatewayTools(services),
      createSubagentToolDefinition({ getActiveTools: () => [], getThinkingLevel: () => "off" }),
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
    assert.doesNotMatch(bgOnlyView.description, /node_exec/);
    const fsView = toPiAiTool(tools.find((t) => t.name === "node_fs")!, { activeTools: new Set(["node_fs"]), recovering: false });
    assert.doesNotMatch(fsView.description, /mkdir/);
    const readOrch = toPiAiTool(tools.find((t) => t.name === "node_read")!, { activeTools: new Set(["node_read"]), recovering: false }).parameters as any;
    assert.equal(readOrch.properties.hash.description, "Also return file SHA-256");
    assert.equal(readOrch.properties.node.description, "Target node (with path)");
    const sessionOrch = toPiAiTool(tools.find((t) => t.name === "node_session")!, { activeTools: new Set(["node_session"]), recovering: false }).parameters as any;
    assert.equal(sessionOrch.properties.cwd.description, "Initial abs cwd (for start)");
    const updateOrch = toPiAiTool(tools.find((t) => t.name === "node_update")!, { activeTools: new Set(["node_update"]), recovering: false }).parameters as any;
    assert.equal(updateOrch.properties.queueWaitMs.description, "Queue wait ms (default 25000)");

    const subTool = createSubagentToolDefinition({ getActiveTools: () => [], getThinkingLevel: () => "off" });
    const subView = toPiAiTool(subTool, { activeTools: new Set(["subagent"]), recovering: false }).parameters as any;
    assert.equal(subView.additionalProperties, false);
    assert.equal(subView.properties.model.type, "string");
    const taskObjBranch = subView.properties.tasks.items.anyOf.find((b: any) => b.type === "object");
    assert.equal(taskObjBranch.properties.model.type, "string");
    assert.equal(taskObjBranch.additionalProperties, false);
  } finally {
    services.watchers.reset();
  }
});
