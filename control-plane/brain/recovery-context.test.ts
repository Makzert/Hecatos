import assert from "node:assert/strict";
import test from "node:test";
import { buildRecoveryContext } from "./recovery-context.ts";

test("takeover preserves completed A and exposes original B without inventing a failed tool result", () => {
  const history = [
    { role: "user", content: [{ type: "text", text: "run A and B" }], timestamp: 1 },
    { role: "assistant", content: [
      { type: "toolCall", id: "A", name: "node_exec", arguments: { command: "printf A" } },
      { type: "toolCall", id: "B", name: "node_write", arguments: { path: "/out", content: "original" } },
    ], timestamp: 2 },
    { role: "toolResult", toolCallId: "A", toolName: "node_exec", content: [{ type: "text", text: "A complete" }], timestamp: 3 },
  ];
  const view = buildRecoveryContext(history, [{ operationRef: "req-B", toolCallId: "B", node: "n", pathname: "/write", serializedBody: '{"commandId":"B","seq":7}', toolName: "node_write" }], { ownerToken: "term-2", index: 8 });
  assert.equal(JSON.stringify(history).includes("takeover"), false);
  assert.equal(view.recovering, true);
  assert.deepEqual((view.messages[1] as any).content.map((part: any) => part.id), ["A"]);
  assert.equal((view.messages[2] as any).content[0].text, "A complete");
  const notice = JSON.stringify(view.messages.at(-1));
  assert.match(notice, /req-B/);
  assert.match(notice, /original/);
  assert.match(notice, /unknown/);
  assert.doesNotMatch(notice, /No result provided/);
});

test("confirmed recovered results are paired with the original assistant despite later recovery turns", () => {
  const history = [
    { role: "assistant", content: [{ type: "toolCall", id: "old", name: "node_exec", arguments: {} }] },
    { role: "user", content: "takeover" },
    { role: "assistant", content: [{ type: "text", text: "checked" }] },
    { role: "toolResult", toolCallId: "old", content: [{ type: "text", text: "original result" }] },
  ];
  const view = buildRecoveryContext(history, [], { ownerToken: "term-2", index: 9 });
  assert.equal(view.recovering, false);
  assert.equal((view.messages[1] as any).toolCallId, "old");
  assert.equal(view.messages.length, 4);
});
