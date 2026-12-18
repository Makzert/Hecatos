import assert from "node:assert/strict";
import test from "node:test";
import { createGatewayServices } from "./runtime.ts";
import { buildGatewayTools } from "./tools/index.ts";
import type { SessionEventWaitSource as ExtensionAPI } from "./tools/session.ts";
import { createSessionWaitTool } from "./tools/session.ts";
const ctx = (calls: string[], activeTools?: readonly string[]) => ({
  sessionId: "wait-owner",
  ...(activeTools !== undefined ? { activeTools } : {}),
  getBranch: () => [{ type: "message", message: { role: "assistant", content: calls.map((name) => ({ type: "toolCall", name })) } }],
}) as any;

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

test("session_wait timeout guides against polling node_bg status only when node_bg is active and preserves details and other reasons", async () => {
  const waitSource = (reason: "timeout" | "event" | "user_input"): ExtensionAPI => ({
    waitForSessionEvent: async () => ({ reason, waitedMs: 10 }),
  });

  const timeoutTool = createSessionWaitTool(waitSource("timeout"));
  const withNodeBg = await timeoutTool.execute("t1", { timeoutMs: 10 }, undefined, undefined, ctx(["session_wait"], ["session_wait", "node_bg"]));
  assert.equal((withNodeBg as any).isError, undefined);
  assert.equal(
    (withNodeBg.content[0] as any).text,
    "Session wait timed out. No job was canceled or restarted. Continue independent work or call session_wait again if a result is still needed (avoid polling node_bg status unless you need live output; tracked jobs deliver final receipts automatically).",
  );
  assert.deepEqual(withNodeBg.details, { reason: "timeout", waitedMs: 10 });

  for (const activeTools of [["session_wait"] as const, undefined]) {
    const withoutNodeBg = await timeoutTool.execute("t2", { timeoutMs: 10 }, undefined, undefined, ctx(["session_wait"], activeTools));
    const text = (withoutNodeBg.content[0] as any).text as string;
    assert.equal(
      text,
      "Session wait timed out. No job was canceled or restarted. Continue independent work or call session_wait again if a result is still needed (tracked jobs deliver final receipts automatically).",
    );
    assert.doesNotMatch(text, /node_bg/);
    assert.deepEqual(withoutNodeBg.details, { reason: "timeout", waitedMs: 10 });
  }

  const eventRes = await createSessionWaitTool(waitSource("event")).execute("e1", { timeoutMs: 10 }, undefined, undefined, ctx(["session_wait"], ["session_wait", "node_bg"]));
  assert.equal(
    (eventRes.content[0] as any).text,
    "Session wait ended: background tool event(s) are ready. The actual event(s) are delivered into this continuation; analyze them without restarting the original task.",
  );
  assert.deepEqual(eventRes.details, { reason: "event", waitedMs: 10 });

  const steerRes = await createSessionWaitTool(waitSource("user_input")).execute("u1", { timeoutMs: 10 }, undefined, undefined, ctx(["session_wait"], ["session_wait", "node_bg"]));
  assert.equal(
    (steerRes.content[0] as any).text,
    "Session wait ended: a user steering message was accepted. Process the new instruction.",
  );
  assert.deepEqual(steerRes.details, { reason: "user_input", waitedMs: 10 });

  const services = createGatewayServices();
  try {
    const wrapped = buildGatewayTools(services, waitSource("timeout")).find((tool) => tool.name === "session_wait")!;
    const wrappedWithBg = await wrapped.execute("w1", { timeoutMs: 10 }, undefined, undefined, ctx(["session_wait"], ["session_wait", "node_bg"]));
    assert.match((wrappedWithBg.content[0] as any).text, /avoid polling node_bg status/);
    assert.deepEqual(wrappedWithBg.details, { reason: "timeout", waitedMs: 10 });
    const wrappedWithoutBg = await wrapped.execute("w2", { timeoutMs: 10 }, undefined, undefined, ctx(["session_wait"], ["session_wait"]));
    assert.doesNotMatch((wrappedWithoutBg.content[0] as any).text, /node_bg/);
    assert.deepEqual(wrappedWithoutBg.details, { reason: "timeout", waitedMs: 10 });
  } finally {
    services.watchers.reset();
  }
});
