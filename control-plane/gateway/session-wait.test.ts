import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEventWaitSource as ExtensionAPI } from "./tools/session.ts";
import { createSessionWaitTool } from "./tools/session.ts";
const ctx = (calls: string[]) => ({ sessionId: "wait-owner", getBranch: () => [{ type: "message", message: { role: "assistant", content: calls.map((name) => ({ type: "toolCall", name })) } }] }) as any;

test("session_wait is a standalone control tool and forwards only timeout/signal to the bound session", async () => {
  const seen: any[] = []; const controller = new AbortController();
  const tool = createSessionWaitTool({ waitForSessionEvent: async (...args: any[]) => { seen.push(args); return { reason: "timeout", waitedMs: 10 }; } } as unknown as ExtensionAPI);
  const result = await tool.execute("id", { timeoutMs: 10 }, controller.signal, undefined, ctx(["session_wait"]));
  assert.equal(tool.name, "session_wait");
  assert.deepEqual(seen, [[10, controller.signal]]);
  assert.deepEqual(result.details, { reason: "timeout", waitedMs: 10 });
  assert.doesNotMatch(JSON.stringify(tool.parameters), /"node"|"bgId"|"sessionId"/);
});

test("session_wait rejects mixed tool batches before entering a wait", async () => {
  let called = false;
  const tool = createSessionWaitTool({ waitForSessionEvent: async () => { called = true; return {}; } } as unknown as ExtensionAPI);
  await assert.rejects(tool.execute("id", { timeoutMs: 10 }, undefined, undefined, ctx(["session_wait", "node_exec"])), /only tool call/);
  assert.equal(called, false);
});

test("a host missing the new SDK contract fails explicitly rather than silently polling", async () => {
  const tool = createSessionWaitTool({} as ExtensionAPI);
  await assert.rejects(tool.execute("id", { timeoutMs: 10 }, undefined, undefined, ctx(["session_wait"])), /event-inbox/);
});

test("an already aborted session_wait does not enter the SDK wait", async () => {
  const controller = new AbortController(); controller.abort();
  const tool = createSessionWaitTool({ waitForSessionEvent: async () => { assert.fail("must not wait"); } } as unknown as ExtensionAPI);
  await assert.rejects(tool.execute("id", { timeoutMs: 10 }, controller.signal, undefined, ctx(["session_wait"])), { name: "AbortError" });
});
