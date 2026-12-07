import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "@earendil-works/pi-ai";
import { createHecatosToolContext, HecatosToolRegistry } from "./tool-contract.ts";

test("HecatosToolRegistry registers, filters, exports pi-ai tools, and executes with HecatosToolContext", async () => {
  const registry = new HecatosToolRegistry();
  registry.register({
    name: "echo_tool",
    label: "Echo",
    description: "Echoes text",
    parameters: Type.Object({ text: Type.String() }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return {
        content: [{ type: "text", text: `${ctx.sessionId}:${params.text}` }],
        details: { branchLen: ctx.getBranch().length },
      };
    },
  });
  registry.register({
    name: "other_tool",
    label: "Other",
    description: "Other tool",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "other" }] };
    },
  });

  assert.deepEqual(registry.names(), ["echo_tool", "other_tool"]);
  assert.equal(registry.toPiAiTools(["echo_tool"]).length, 1);
  assert.equal(registry.toPiAiTools(["echo_tool"])[0].name, "echo_tool");

  const ctx = createHecatosToolContext({
    sessionId: "sess-1",
    cwd: "/tmp",
    getBranch: () => [{ id: "m1" }],
  });
  assert.equal(ctx.sessionId, "sess-1");
  assert.equal(await ctx.confirm!("t", "m"), false);

  const out = await registry.get("echo_tool")!.execute("call-1", { text: "hi" }, undefined, undefined, ctx);
  assert.equal(out.content[0].type === "text" ? out.content[0].text : "", "sess-1:hi");
  assert.equal(out.details?.branchLen, 1);
});
