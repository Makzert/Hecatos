import assert from "node:assert/strict";
import test from "node:test";
import {
  applyAgUiEvent,
  buildUiMessages,
  createInitialSessionState,
  MAX_SEEN_MESSAGE_IDS,
  recordSeenMessageId,
  toThreadMessageLike,
} from "./ag-ui-state.ts";

test("applyAgUiEvent reconciles STATE_SNAPSHOT and merges toolResult into assistant toolCall", () => {
  let state = createInitialSessionState("s-1");
  state = applyAgUiEvent(state, {
    type: "STATE_SNAPSHOT",
    snapshot: {
      sessionId: "s-1",
      index: 12,
      runtime: { isStreaming: false, recovering: false, model: { provider: "openai-codex", id: "gpt-5.4" }, thinkingLevel: "medium" },
      config: {},
      history: {
        head: 12,
        entries: [
          { role: "user", content: [{ type: "text", text: "check box1" }], timestamp: 1000 },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "let me probe box1" },
              { type: "text", text: "Checking now." },
              { type: "toolCall", id: "tc-1", name: "node_exec", arguments: { node: "box1", command: "uptime" } },
            ],
            timestamp: 1001,
          },
          {
            role: "toolResult",
            toolCallId: "tc-1",
            toolName: "node_exec",
            content: [{ type: "text", text: "up 3 days" }],
            isError: false,
            timestamp: 1002,
          },
          {
            role: "custom",
            customType: "node-bg-result",
            content: "background job finished",
            timestamp: 1003,
          },
        ],
      },
    },
  });

  assert.equal(state.index, 12);
  assert.equal(state.thinkingLevel, "medium");
  const msgs = buildUiMessages(state);
  assert.equal(msgs.length, 3); // user, assistant (with merged toolResult), custom system banner
  assert.equal(msgs[0].role, "user");
  assert.equal(msgs[1].role, "assistant");
  assert.equal(msgs[1].thinking, "let me probe box1");
  assert.equal(msgs[1].toolCalls.length, 1);
  assert.equal(msgs[1].toolCalls[0].isError, false);
  assert.ok(msgs[1].toolCalls[0].result);
  assert.equal(msgs[2].role, "system");
  assert.match(msgs[2].text, /node-bg-result/);

  const like = toThreadMessageLike(msgs[1]);
  assert.equal(like.role, "assistant");
  assert.ok(Array.isArray(like.content));
  assert.equal(like.content.length, 3); // reasoning + text + tool-call
});

test("applyAgUiEvent streams deltas, deduplicates message_committed, and resets cleanly on failover snapshot", () => {
  let state = createInitialSessionState("s-2");
  state = applyAgUiEvent(state, { type: "RUN_STARTED" });
  assert.equal(state.isRunning, true);

  state = applyAgUiEvent(state, { type: "TEXT_MESSAGE_START", messageId: "m-live" });
  state = applyAgUiEvent(state, { type: "TEXT_MESSAGE_CONTENT", messageId: "m-live", delta: "Hello " });
  state = applyAgUiEvent(state, { type: "TEXT_MESSAGE_CONTENT", messageId: "m-live", delta: "Hecatos" });
  state = applyAgUiEvent(state, { type: "TOOL_CALL_START", toolCallId: "tc-2", toolCallName: "node_status" });
  state = applyAgUiEvent(state, {
    type: "CUSTOM",
    name: "tool_execution_update",
    value: { toolCallId: "tc-2", partialResult: { content: [{ type: "text", text: "probing..." }] } },
  });

  let msgs = buildUiMessages(state);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, "Hello Hecatos");
  assert.equal(msgs[0].toolCalls[0].partialText, "probing...");

  // Commit same message twice -> deduplicated by messageId
  const committedEvent = {
    type: "CUSTOM",
    name: "message_committed",
    value: {
      messageId: "raft-m-1",
      index: 20,
      message: { role: "assistant", content: [{ type: "text", text: "Hello Hecatos" }] },
    },
  };
  state = applyAgUiEvent(state, committedEvent);
  state = applyAgUiEvent(state, committedEvent);
  state = applyAgUiEvent(state, { type: "RUN_FINISHED" });

  assert.equal(state.isRunning, false);
  assert.equal(state.committed.length, 1);

  // Failover STATE_SNAPSHOT replaces local state with server truth cleanly
  state = applyAgUiEvent(state, {
    type: "STATE_SNAPSHOT",
    snapshot: {
      sessionId: "s-2",
      index: 25,
      runtime: { isStreaming: false },
      config: {},
      history: {
        head: 25,
        entries: [{ role: "assistant", content: [{ type: "text", text: "Hello Hecatos" }] }],
      },
    },
  });
  msgs = buildUiMessages(state);
  assert.equal(msgs.length, 1);
  assert.equal(state.index, 25);
});

test("applyAgUiEvent suppresses duplicate TOOL_CALL_START for committed toolCall and displays stopReason=error", () => {
  let state = createInitialSessionState("s-3");
  state = applyAgUiEvent(state, {
    type: "STATE_SNAPSHOT",
    snapshot: {
      sessionId: "s-3",
      index: 5,
      runtime: { isStreaming: true },
      config: {},
      history: {
        head: 5,
        entries: [
          {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc-99", name: "node_exec", arguments: { node: "n1", command: "ls" } }],
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "" }],
            stopReason: "error",
            errorMessage: "401 unauthorized",
          },
        ],
      },
    },
  });

  // Synthetic TOOL_CALL_START for already-committed tc-99 must not create a ghost streamingMessage
  state = applyAgUiEvent(state, { type: "TOOL_CALL_START", toolCallId: "tc-99", toolCallName: "node_exec" });
  assert.equal(state.streamingMessage, undefined);

  const msgs = buildUiMessages(state);
  assert.equal(msgs.length, 2);
  assert.match(msgs[1].text, /401 unauthorized/);

  // Reused toolCallId AFTER a committed toolResult closes it must be allowed to start a new Turn 2 streaming tool call
  state = applyAgUiEvent(state, {
    type: "CUSTOM",
    name: "message_committed",
    value: {
      messageId: "tr-99",
      index: 6,
      message: { role: "toolResult", toolCallId: "tc-99", content: [{ type: "text", text: "done" }], isError: false },
    },
  });
  state = applyAgUiEvent(state, { type: "TOOL_CALL_START", toolCallId: "tc-99", toolCallName: "node_exec" });
  assert.ok(state.streamingMessage);
  assert.equal(state.streamingMessage?.toolCalls[0].toolCallId, "tc-99");
});

test("applyAgUiEvent ignores stale same-activation snapshots, accepts new-activation failover, and drops mismatched-activation live events", () => {
  let state = createInitialSessionState("s-ha");

  // Initial snapshot with activationId and server viewStamp
  state = applyAgUiEvent(state, {
    type: "STATE_SNAPSHOT",
    index: 20,
    activationId: "c:r1:1",
    snapshot: {
      sessionId: "s-ha",
      index: 20,
      activationId: "c:r1:1",
      viewStamp: { sessionId: "s-ha", activationId: "c:r1:1", branchHead: 20, runtimeSeq: 4 },
      runtime: { isStreaming: true },
      config: {},
      history: {
        head: 20,
        entries: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
      },
    },
  });

  assert.equal(state.activationId, "c:r1:1");
  assert.equal(state.index, 20);
  assert.deepEqual(state.viewStamp, {
    sessionId: "s-ha",
    activationId: "c:r1:1",
    branchHead: 20,
    runtimeSeq: 4,
    observedIndex: 20,
  });

  // Stale lower-index snapshot from the SAME activation must be ignored
  const afterStaleSnap = applyAgUiEvent(state, {
    type: "STATE_SNAPSHOT",
    activationId: "c:r1:1",
    snapshot: {
      sessionId: "s-ha",
      index: 15,
      activationId: "c:r1:1",
      viewStamp: { sessionId: "s-ha", activationId: "c:r1:1", branchHead: 15, runtimeSeq: 2 },
      runtime: { isStreaming: false },
      config: {},
      history: { head: 15, entries: [] },
    },
  });
  assert.equal(afterStaleSnap, state);
  assert.equal(afterStaleSnap.index, 20);
  assert.equal(afterStaleSnap.committed.length, 1);

  // Live delta from a mismatched activation must be ignored and must not advance observedIndex
  const afterWrongActDelta = applyAgUiEvent(state, {
    type: "TEXT_MESSAGE_CONTENT",
    activationId: "c:r0:0",
    index: 99,
    messageId: "m-stale",
    delta: "stale text",
  });
  assert.equal(afterWrongActDelta, state);
  assert.equal(afterWrongActDelta.streamingMessage, undefined);
  assert.equal(afterWrongActDelta.viewStamp?.observedIndex, 20);

  // Matching-activation live delta advances viewStamp.observedIndex monotonically
  state = applyAgUiEvent(state, {
    type: "TEXT_MESSAGE_CONTENT",
    activationId: "c:r1:1",
    index: 22,
    messageId: "m-live",
    delta: "live",
  });
  assert.equal(state.streamingMessage?.text, "live");
  assert.equal(state.viewStamp?.observedIndex, 22);

  // Lower ev.index on a subsequent live event must not regress observedIndex
  state = applyAgUiEvent(state, {
    type: "TEXT_MESSAGE_CONTENT",
    activationId: "c:r1:1",
    index: 21,
    messageId: "m-live",
    delta: " more",
  });
  assert.equal(state.streamingMessage?.text, "live more");
  assert.equal(state.viewStamp?.observedIndex, 22);

  // message_committed advances both state.index and viewStamp.observedIndex from value.index
  state = applyAgUiEvent(state, {
    type: "CUSTOM",
    name: "message_committed",
    activationId: "c:r1:1",
    value: {
      messageId: "cm-24",
      index: 24,
      message: { role: "assistant", content: [{ type: "text", text: "live more" }] },
    },
  });
  assert.equal(state.index, 24);
  assert.equal(state.viewStamp?.observedIndex, 24);
  assert.equal(state.committed.length, 2);

  // Failover STATE_SNAPSHOT from a NEW activation is accepted (even if index differs) and resets live state
  state = applyAgUiEvent(state, {
    type: "STATE_SNAPSHOT",
    snapshot: {
      sessionId: "s-ha",
      index: 23,
      viewStamp: { sessionId: "s-ha", activationId: "c:r2:2", branchHead: 23, runtimeSeq: 1 },
      runtime: { isStreaming: false },
      config: {},
      history: {
        head: 23,
        entries: [{ role: "user", content: [{ type: "text", text: "failover truth" }] }],
      },
    },
  });
  assert.equal(state.activationId, "c:r2:2");
  assert.equal(state.index, 23);
  assert.equal(state.viewStamp?.activationId, "c:r2:2");
  assert.equal(state.viewStamp?.branchHead, 23);
  assert.equal(state.viewStamp?.runtimeSeq, 1);
  assert.equal(state.viewStamp?.observedIndex, 23);
  assert.equal(state.committed.length, 1);
  assert.equal(state.seenMessageIds.size, 0);

  // Old activation live event after failover is now ignored
  const afterOldLeaderEvent = applyAgUiEvent(state, {
    type: "CUSTOM",
    name: "message_committed",
    activationId: "c:r1:1",
    value: {
      messageId: "late-old-leader",
      index: 30,
      message: { role: "assistant", content: [{ type: "text", text: "zombie" }] },
    },
  });
  assert.equal(afterOldLeaderEvent, state);
});

test("seenMessageIds is FIFO-bounded at MAX_SEEN_MESSAGE_IDS", () => {
  const direct = new Set<string>();
  for (let i = 0; i < MAX_SEEN_MESSAGE_IDS + 5; i++) {
    recordSeenMessageId(direct, `id-${i}`);
  }
  assert.equal(direct.size, MAX_SEEN_MESSAGE_IDS);
  assert.equal(direct.has("id-0"), false);
  assert.equal(direct.has("id-4"), false);
  assert.equal(direct.has("id-5"), true);
  assert.equal(direct.has(`id-${MAX_SEEN_MESSAGE_IDS + 4}`), true);

  let state = createInitialSessionState("s-cap");
  for (let i = 0; i < MAX_SEEN_MESSAGE_IDS + 3; i++) {
    state = applyAgUiEvent(state, {
      type: "CUSTOM",
      name: "message_committed",
      value: {
        messageId: `msg-${i}`,
        index: i + 1,
        message: { role: "user", content: [{ type: "text", text: `m${i}` }] },
      },
    });
  }
  assert.equal(state.seenMessageIds.size, MAX_SEEN_MESSAGE_IDS);
  assert.equal(state.seenMessageIds.has("msg-0"), false);
  assert.equal(state.seenMessageIds.has("msg-2"), false);
  assert.equal(state.seenMessageIds.has("msg-3"), true);
  assert.equal(state.seenMessageIds.has(`msg-${MAX_SEEN_MESSAGE_IDS + 2}`), true);
  assert.equal(state.viewStamp?.observedIndex, MAX_SEEN_MESSAGE_IDS + 3);
});
