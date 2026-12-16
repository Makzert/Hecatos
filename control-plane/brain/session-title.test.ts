import assert from "node:assert/strict";
import test from "node:test";
import { ManagedBrainHost } from "./host.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { makeFakeLlmProvider } from "../test-helpers/brain-fixtures.ts";

test("ManagedBrainHost.configure persists, trims, clears, and validates session title", async () => {
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await host.start();
  try {
    const sessionId = await host.createSession({});

    // Set title with surrounding whitespace -> trimmed and reflected in store.listSessions()
    const updated = await host.configure(sessionId, { title: "  Deploy prod-1  " });
    assert.equal(updated.title, "Deploy prod-1");
    const listed1 = await store.listSessions();
    assert.equal(listed1.find((s) => s.sessionId === sessionId)?.config?.title, "Deploy prod-1");

    // Unrelated configure call preserves existing title (and explicit undefined is a no-op)
    const afterThinking = await host.configure(sessionId, { thinkingLevel: "off" });
    assert.equal(afterThinking.title, "Deploy prod-1");
    const afterUndef = await host.configure(sessionId, { title: undefined });
    assert.equal(afterUndef.title, "Deploy prod-1");

    // Reject control characters BEFORE trimming
    await assert.rejects(() => host.configure(sessionId, { title: "\n" }), /control characters/i);
    await assert.rejects(() => host.configure(sessionId, { title: "\t" }), /control characters/i);
    await assert.rejects(() => host.configure(sessionId, { title: "hello\u0000world" }), /control characters/i);
    await assert.rejects(() => host.configure(sessionId, { title: "line1\nline2" }), /control characters/i);

    // Reject non-string (other than null/undefined)
    await assert.rejects(() => host.configure(sessionId, { title: 123 as any }), /text or null/i);
    await assert.rejects(() => host.configure(sessionId, { title: {} as any }), /text or null/i);

    // Unicode codepoint length limit (80 accepted, 81 rejected)
    const ok80 = "🚀".repeat(80);
    const updated80 = await host.configure(sessionId, { title: ok80 });
    assert.equal(updated80.title, ok80);
    await assert.rejects(() => host.configure(sessionId, { title: "🚀".repeat(81) }), /80 characters/i);

    // Clear via null
    const clearedNull = await host.configure(sessionId, { title: null });
    assert.equal(clearedNull.title, undefined);
    assert.equal(Object.hasOwn(clearedNull, "title"), false);
    const listed2 = await store.listSessions();
    assert.equal(listed2.find((s) => s.sessionId === sessionId)?.config?.title, undefined);

    // Set again then clear via empty/whitespace string
    await host.configure(sessionId, { title: "Temp title" });
    const clearedEmpty = await host.configure(sessionId, { title: "   " });
    assert.equal(clearedEmpty.title, undefined);
    assert.equal(Object.hasOwn(clearedEmpty, "title"), false);
  } finally {
    await host.stop();
  }
});
