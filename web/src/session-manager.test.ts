import assert from "node:assert/strict";
import test from "node:test";
import type { BrainSessionSummary } from "./brain-api.ts";
import { DRAFT_SESSION_ID } from "./draft-session.ts";
import { assignSessionToGroup, createSessionGroup, EMPTY_SESSION_GROUP_STORE, toggleSessionGroupCollapsed } from "./session-groups.ts";
import { SessionInputs } from "./session-inputs.ts";
import {
  applyActiveSessionEventToSummary,
  applySessionSummaryChange,
  buildStatusGroupedSessions,
  buildUrlWithSession,
  computeSessionStatusCounts,
  DEFAULT_SESSION_VIEW_PREFS,
  filterSessionsByStatus,
  flattenStepSessionIds,
  formatDocumentTitle,
  formatRelativeTime,
  isFreshEmptySession,
  isSessionAttention,
  isSessionUnread,
  loadSessionViewPrefs,
  readSessionIdFromSearch,
  resolveSessionRowBadge,
  saveSessionViewPrefs,
  SESSION_VIEW_PREFS_STORAGE_KEY,
  sortSessionsByMode,
  sortSessionSummaries,
} from "./session-manager.ts";

function makeSession(id: string, overrides: Partial<BrainSessionSummary> = {}): BrainSessionSummary {
  return {
    sessionId: id,
    branchId: "main",
    config: {},
    runtime: { isStreaming: false, recovering: false },
    summary: { messageCount: 0, firstMessage: "", modified: 0 },
    ...overrides,
  };
}

test("applySessionSummaryChange patches known sessions, respects deletingIds, handles title null vs undefined, and flags needsFullRefresh", () => {
  const s1 = makeSession("s1", {
    config: { title: "Alpha" },
    summary: { messageCount: 2, firstMessage: "first", modified: 1000, hasPendingQueue: true },
  });
  const s2 = makeSession("s2", {
    summary: { messageCount: 0, firstMessage: "", modified: 500 },
  });

  // Unknown session triggers needsFullRefresh
  const unknown = applySessionSummaryChange([s1, s2], { sessionId: "s3", reason: "created", title: "New" });
  assert.equal(unknown.changed, false);
  assert.equal(unknown.needsFullRefresh, true);

  // Title undefined preserves existing title; title null clears it
  const runStart = applySessionSummaryChange([s1, s2], { sessionId: "s1", reason: "run_started", isStreaming: true });
  assert.equal(runStart.changed, true);
  assert.equal(runStart.sessions.find((s) => s.sessionId === "s1")?.config?.title, "Alpha");
  assert.equal(runStart.sessions.find((s) => s.sessionId === "s1")?.runtime?.isStreaming, true);

  const clearTitle = applySessionSummaryChange(runStart.sessions, { sessionId: "s1", reason: "config", title: null });
  assert.equal(clearTitle.sessions.find((s) => s.sessionId === "s1")?.config?.title, undefined);
  assert.equal(Object.hasOwn(clearTitle.sessions.find((s) => s.sessionId === "s1")?.config ?? {}, "title"), false);

  // Queue take when hasPendingQueue was true triggers needsFullRefresh without guessing false
  const queueTake = applySessionSummaryChange(clearTitle.sessions, { sessionId: "s1", reason: "queue" });
  assert.equal(queueTake.needsFullRefresh, true);
  assert.equal(queueTake.sessions.find((s) => s.sessionId === "s1")?.summary?.hasPendingQueue, true);

  // Committed user message increments messageCount, sets firstMessage ONLY if empty, updates modified, and re-sorts
  const msgOnS2 = applySessionSummaryChange(queueTake.sessions, {
    sessionId: "s2",
    reason: "message",
    messageDelta: 1,
    modified: 2000,
    firstMessage: "check nodes",
  });
  assert.equal(msgOnS2.sessions[0].sessionId, "s2");
  assert.equal(msgOnS2.sessions[0].summary?.messageCount, 1);
  assert.equal(msgOnS2.sessions[0].summary?.firstMessage, "check nodes");
  assert.equal(msgOnS2.sessions[0].summary?.modified, 2000);

  // Second message does NOT overwrite existing firstMessage
  const msg2OnS2 = applySessionSummaryChange(msgOnS2.sessions, {
    sessionId: "s2",
    reason: "message",
    messageDelta: 1,
    modified: 1500, // older timestamp never regresses modified
    firstMessage: "second prompt",
  });
  assert.equal(msg2OnS2.sessions[0].summary?.firstMessage, "check nodes");
  assert.equal(msg2OnS2.sessions[0].summary?.modified, 2000);

  // deletingIds blocks non-delete updates, but deleted=true still removes it
  const ignored = applySessionSummaryChange(
    msg2OnS2.sessions,
    { sessionId: "s1", reason: "run_finished", isStreaming: false },
    new Set(["s1"]),
  );
  assert.equal(ignored.changed, false);

  const deleted = applySessionSummaryChange(
    msg2OnS2.sessions,
    { sessionId: "s1", reason: "deleted", deleted: true },
    new Set(["s1"]),
  );
  assert.equal(deleted.changed, true);
  assert.deepEqual(deleted.sessions.map((s) => s.sessionId), ["s2"]);
});

test("applyActiveSessionEventToSummary mirrors active-session live events immediately", () => {
  const s1 = makeSession("s1");
  const started = applyActiveSessionEventToSummary([s1], "s1", { type: "RUN_STARTED" });
  assert.equal(started.changed, true);
  assert.equal(started.sessions[0].runtime?.isStreaming, true);

  const committed = applyActiveSessionEventToSummary(started.sessions, "s1", {
    type: "CUSTOM",
    name: "message_committed",
    value: {
      message: {
        role: "user",
        timestamp: 5000,
        content: [{ type: "text", text: "deploy service" }],
      },
    },
  });
  assert.equal(committed.sessions[0].summary?.messageCount, 1);
  assert.equal(committed.sessions[0].summary?.firstMessage, "deploy service");
  assert.equal(committed.sessions[0].summary?.modified, 5000);

  const finished = applyActiveSessionEventToSummary(committed.sessions, "s1", {
    type: "RUN_FINISHED",
    recovering: true,
  });
  assert.equal(finished.sessions[0].runtime?.isStreaming, false);
  assert.equal(finished.sessions[0].runtime?.recovering, true);
});

test("resolveSessionRowBadge enforces strict priority and ignores summary.hasOpenToolCall on hot sessions", () => {
  // Healthy hot streaming session with open tool call -> live, NOT Recovering
  const hotTool = makeSession("hot", {
    runtime: { isStreaming: true, recovering: false },
    summary: { hasOpenToolCall: true, hasPendingQueue: true },
  });
  assert.equal(isSessionAttention(hotTool), false);
  assert.deepEqual(resolveSessionRowBadge(hotTool, { hasDraft: true, hasSendError: false }), {
    kind: "running",
    label: "live",
  });

  // Priority: Recovering > Send error > live > queued > draft
  const rec = makeSession("rec", { runtime: { isStreaming: true, recovering: true } });
  assert.deepEqual(resolveSessionRowBadge(rec, { hasDraft: true, hasSendError: true }), {
    kind: "attention",
    label: "Recovering",
  });
  assert.deepEqual(resolveSessionRowBadge(hotTool, { hasDraft: true, hasSendError: true }), {
    kind: "error",
    label: "Send error",
  });
  const queued = makeSession("q", { summary: { hasPendingQueue: true } });
  assert.deepEqual(resolveSessionRowBadge(queued, { hasDraft: true, hasSendError: false }), {
    kind: "queued",
    label: "queued",
  });
  const idle = makeSession("idle");
  assert.deepEqual(resolveSessionRowBadge(idle, { hasDraft: true, hasSendError: false }), {
    kind: "draft",
    label: "draft",
  });
  assert.equal(resolveSessionRowBadge(idle), null);
});

test("canonical unread predicate, status counts, filtering, and document title stay aligned", () => {
  const sActive = makeSession("active", { runtime: { isStreaming: false, recovering: false } });
  const sRunningUnread = makeSession("run-u", { runtime: { isStreaming: true, recovering: false } });
  const sUnread = makeSession("unread", { runtime: { isStreaming: false, recovering: false } });
  const sAttn = makeSession("attn", { runtime: { isStreaming: false, recovering: true } });
  const unreadIds = new Set(["active", "run-u", "unread"]);
  const list = [sActive, sRunningUnread, sUnread, sAttn];

  assert.equal(isSessionUnread(sActive, "active", unreadIds), false);
  assert.equal(isSessionUnread(sRunningUnread, "active", unreadIds), false);
  assert.equal(isSessionUnread(sUnread, "active", unreadIds), true);

  const counts = computeSessionStatusCounts(list, "active", unreadIds);
  assert.deepEqual(counts, { running: 1, attention: 1, unread: 1 });

  assert.deepEqual(filterSessionsByStatus(list, "running", "active", unreadIds).map((s) => s.sessionId), ["run-u"]);
  assert.deepEqual(filterSessionsByStatus(list, "attention", "active", unreadIds).map((s) => s.sessionId), ["attn"]);
  assert.deepEqual(filterSessionsByStatus(list, "unread", "active", unreadIds).map((s) => s.sessionId), ["unread"]);

  assert.equal(formatDocumentTitle("Hecatos", { attention: 0, unread: 0 }), "Hecatos");
  assert.equal(formatDocumentTitle("Hecatos", { attention: 0, unread: 3 }), "(3) Hecatos");
  assert.equal(formatDocumentTitle("Hecatos", { attention: 2, unread: 0 }), "(!2) Hecatos");
  assert.equal(formatDocumentTitle("Hecatos", { attention: 2, unread: 3 }), "(!2 · 3) Hecatos");
});

test("formatRelativeTime clamps negative clock skew and formats compact durations", () => {
  const now = Date.UTC(2026, 5, 15, 12, 0, 0);
  assert.equal(formatRelativeTime(undefined, now), "");
  assert.equal(formatRelativeTime(0, now), "");
  assert.equal(formatRelativeTime(now + 120_000, now), "now");
  assert.equal(formatRelativeTime(now - 30_000, now), "now");
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), "5m");
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), "3h");
  assert.equal(formatRelativeTime(now - 2 * 86400_000, now), "2d");
  assert.equal(formatRelativeTime(Date.UTC(2026, 0, 4, 12, 0, 0), now), "Jan 4");
});

test("URL session query helpers validate security constraints and preserve subpaths/params/hash", () => {
  assert.equal(readSessionIdFromSearch("?session=abc-123"), "abc-123");
  assert.equal(readSessionIdFromSearch("?foo=1&session=sess_9"), "sess_9");
  assert.equal(readSessionIdFromSearch(""), null);
  assert.equal(readSessionIdFromSearch("?session="), null);
  assert.equal(readSessionIdFromSearch("?session=runtime:settings"), null);
  assert.equal(readSessionIdFromSearch("?session=mcp:exec-1"), null);
  assert.equal(readSessionIdFromSearch("?session=subagent-xyz"), null);
  assert.equal(readSessionIdFromSearch("?session=has%20space"), null);
  assert.equal(readSessionIdFromSearch("?session=a/b"), null);
  assert.equal(readSessionIdFromSearch("?session=bad%0Aline"), null);
  assert.equal(readSessionIdFromSearch(`?session=${"a".repeat(257)}`), null);

  assert.equal(
    buildUrlWithSession("https://host.example/hecatos/ui/?theme=dark#top", "s-1"),
    "/hecatos/ui/?theme=dark&session=s-1#top",
  );
  assert.equal(
    buildUrlWithSession("https://host.example/hecatos/ui/?theme=dark&session=s-1#top", null),
    "/hecatos/ui/?theme=dark#top",
  );
});

test("SessionInputs isolates DRAFT_SESSION_ID from metaSnapshot/send and guards clearDraft + submitDraft", async () => {
  const sent: Array<{ sessionId: string; text: string }> = [];
  const inputs = new SessionInputs({
    async sendInput(sessionId, input) {
      sent.push({ sessionId, text: input.text });
    },
    async hasInputReceipt() { return false; },
    async clearQueue() { return { steering: [], followUp: [] }; },
  });

  // Typing in DRAFT_SESSION_ID must never leak into sidebar metaSnapshot
  inputs.setDraft(DRAFT_SESSION_ID, { text: "draft hello" });
  assert.equal(inputs.getMetaSnapshot().has(DRAFT_SESSION_ID), false);
  assert.equal(inputs.get(DRAFT_SESSION_ID).draft.text, "draft hello");

  // submit(), submitDraft(), and clearQueue() must no-op on DRAFT_SESSION_ID (never POST /sessions/runtime:draft/*)
  let clearedQueues = 0;
  const inputsWithQueue = new SessionInputs({
    async sendInput(sessionId, input) {
      sent.push({ sessionId, text: input.text });
    },
    async hasInputReceipt() { return false; },
    async clearQueue() {
      clearedQueues += 1;
      return { steering: [], followUp: [] };
    },
  });
  await inputs.submit(DRAFT_SESSION_ID);
  await inputs.submitDraft(DRAFT_SESSION_ID, { text: "draft hello", lane: "steer", images: [] });
  await inputsWithQueue.clearQueue(DRAFT_SESSION_ID);
  assert.deepEqual(sent, []);
  assert.equal(clearedQueues, 0);

  // clearDraft with mismatched expectedDraft preserves newer draft edits
  const staleSnapshot = { text: "older text", lane: "steer" as const, images: [] };
  inputs.clearDraft(DRAFT_SESSION_ID, staleSnapshot);
  assert.equal(inputs.get(DRAFT_SESSION_ID).draft.text, "draft hello");

  // clearDraft with matching expectedDraft clears draft cleanly
  inputs.clearDraft(DRAFT_SESSION_ID, { text: "draft hello", lane: "steer", images: [] });
  assert.equal(inputs.get(DRAFT_SESSION_ID).draft.text, "");

  // submitDraft ignores empty drafts and dispatches valid drafts on real sessions
  await inputs.submitDraft("s-real", { text: "   ", lane: "steer", images: [] });
  assert.deepEqual(sent, []);
  await inputs.submitDraft("s-real", { text: "  first prompt  ", lane: "steer", images: [] });
  assert.deepEqual(sent, [{ sessionId: "s-real", text: "first prompt" }]);

  // confirmPending removes in-flight "sending" silently (no spurious recovery banner),
  // while confirming an "unknown" entry shows the confirmation banner.
  let resolveSlowSend!: () => void;
  const slowSendGate = new Promise<void>((resolve) => { resolveSlowSend = resolve; });
  let shouldFailSend = false;
  const confirmInputs = new SessionInputs({
    async sendInput() {
      if (shouldFailSend) throw new Error("network hiccup");
      await slowSendGate;
    },
    async hasInputReceipt() { return false; },
    async clearQueue() { return { steering: [], followUp: [] }; },
  });
  const inflight = confirmInputs.submitDraft("s-fast", { text: "hello", lane: "steer", images: [] });
  const sendingOpId = confirmInputs.get("s-fast").pending[0]!.operationId;
  assert.equal(confirmInputs.get("s-fast").pending[0]!.status, "sending");
  confirmInputs.confirmPending("s-fast", sendingOpId);
  assert.equal(confirmInputs.get("s-fast").pending.length, 0);
  assert.equal(confirmInputs.get("s-fast").feedback, undefined);
  resolveSlowSend();
  await inflight;

  shouldFailSend = true;
  await confirmInputs.submitDraft("s-unknown", { text: "hello again", lane: "steer", images: [] });
  const unknownPending = confirmInputs.get("s-unknown").pending[0]!;
  assert.equal(unknownPending.status, "unknown");
  confirmInputs.confirmPending("s-unknown", unknownPending.operationId);
  assert.equal(confirmInputs.get("s-unknown").pending.length, 0);
  assert.equal(confirmInputs.get("s-unknown").feedback, "Confirmed: original message was received.");
});

test("SessionInputs.getMetaSnapshot keeps reference stability on ordinary keystrokes and tracks hasLocalInput/deleteSession", async () => {
  let resolveSend!: () => void;
  const sendGate = new Promise<void>((resolve) => { resolveSend = resolve; });
  const inputs = new SessionInputs({
    async sendInput() { await sendGate; },
    async hasInputReceipt() { return false; },
    async clearQueue() { return { steering: [], followUp: [] }; },
  });

  const snap0 = inputs.getMetaSnapshot();
  assert.equal(snap0.size, 0);

  // Typing first character changes hasDraft false -> true (new snapshot)
  inputs.setDraft("s1", { text: "h" });
  const snap1 = inputs.getMetaSnapshot();
  assert.notEqual(snap1, snap0);
  assert.deepEqual(snap1.get("s1"), { hasDraft: true, hasSendError: false });

  // Subsequent keystrokes keep exact same Map reference!
  inputs.setDraft("s1", { text: "hello world" });
  assert.equal(inputs.getMetaSnapshot(), snap1);
  assert.equal(inputs.hasLocalInput("s1"), true);

  // Submitting clears draft and puts item in pending(status="sending"):
  // hasDraft=false, hasSendError=false, BUT hasLocalInput("s1") MUST stay true while sending!
  const submitPromise = inputs.submit("s1");
  assert.equal(inputs.getMetaSnapshot().has("s1"), false);
  assert.equal(inputs.hasLocalInput("s1"), true);

  resolveSend();
  await submitPromise;
  assert.equal(inputs.hasLocalInput("s1"), false);

  // deleteSession prunes metadata and draft
  inputs.setDraft("s2", { text: "keep" });
  assert.equal(inputs.getMetaSnapshot().has("s2"), true);
  inputs.deleteSession("s2");
  assert.equal(inputs.getMetaSnapshot().has("s2"), false);
  assert.equal(inputs.hasLocalInput("s2"), false);

  // In-flight clearQueue resolving after deleteSession must NOT resurrect the deleted session entry
  let resolveClear!: () => void;
  const clearGate = new Promise<void>((resolve) => { resolveClear = resolve; });
  const inputs2 = new SessionInputs({
    async sendInput() {},
    async hasInputReceipt() { return false; },
    async clearQueue() {
      await clearGate;
      return { steering: ["x"], followUp: [] };
    },
  });
  const clearingPromise = inputs2.clearQueue("s-del");
  assert.equal(inputs2.get("s-del").clearing, true);
  inputs2.deleteSession("s-del");
  resolveClear();
  await clearingPromise;
  assert.equal(inputs2.get("s-del").feedback, undefined);
  assert.equal(inputs2.get("s-del").clearing, false);
});

test("flattenStepSessionIds walks expanded groups + ungrouped and includes collapsed group if active", () => {
  let store = createSessionGroup(EMPTY_SESSION_GROUP_STORE, "Ops", "g1");
  store = assignSessionToGroup(store, "a", "g1");
  store = assignSessionToGroup(store, "b", "g1");
  store = toggleSessionGroupCollapsed(store, "g1");
  const list = [makeSession("a"), makeSession("b"), makeSession("c")];

  // Active outside collapsed group -> skips collapsed group
  assert.deepEqual(flattenStepSessionIds(list, store, "c"), ["c"]);
  // Active inside collapsed group -> includes collapsed group in place
  assert.deepEqual(flattenStepSessionIds(list, store, "a"), ["a", "b", "c"]);
});

test("loadSessionViewPrefs and saveSessionViewPrefs validate fields independently and tolerate corrupt/throwing storage", () => {
  const makeStorage = (initial: Record<string, string> = {}) => {
    const data = new Map(Object.entries(initial));
    return {
      getItem(k: string) {
        return data.has(k) ? data.get(k)! : null;
      },
      setItem(k: string, v: string) {
        data.set(k, v);
      },
      data,
    };
  };

  assert.deepEqual(loadSessionViewPrefs(null), DEFAULT_SESSION_VIEW_PREFS);
  assert.deepEqual(loadSessionViewPrefs(makeStorage({ [SESSION_VIEW_PREFS_STORAGE_KEY]: "{bad" })), DEFAULT_SESSION_VIEW_PREFS);
  assert.deepEqual(loadSessionViewPrefs(makeStorage({ [SESSION_VIEW_PREFS_STORAGE_KEY]: "[]" })), DEFAULT_SESSION_VIEW_PREFS);

  // Independent field validation: valid sortBy survives an unknown future groupBy and vice versa
  assert.deepEqual(
    loadSessionViewPrefs(
      makeStorage({ [SESSION_VIEW_PREFS_STORAGE_KEY]: JSON.stringify({ sortBy: "title", groupBy: "future_mode", extra: 1 }) }),
    ),
    { sortBy: "title", groupBy: "groups" },
  );
  assert.deepEqual(
    loadSessionViewPrefs(
      makeStorage({ [SESSION_VIEW_PREFS_STORAGE_KEY]: JSON.stringify({ sortBy: "bogus", groupBy: "status" }) }),
    ),
    { sortBy: "updated", groupBy: "status" },
  );

  // Round-trip save strips unknown keys
  const mem = makeStorage();
  saveSessionViewPrefs(mem, { sortBy: "created", groupBy: "none" });
  assert.deepEqual(loadSessionViewPrefs(mem), { sortBy: "created", groupBy: "none" });

  // Throwing storage does not throw
  const throwing = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  assert.deepEqual(loadSessionViewPrefs(throwing), DEFAULT_SESSION_VIEW_PREFS);
  assert.doesNotThrow(() => saveSessionViewPrefs(throwing, { sortBy: "title", groupBy: "status" }));
});

test("sortSessionsByMode floats fresh 0-msg sessions on updated/created, respects recentIds, handles NaN/0 created, and sorts titles numerically", () => {
  const emptyOld = makeSession("empty-a", { summary: { messageCount: 0, created: 0, modified: 0 } });
  const emptyNew = makeSession("empty-b", { summary: { messageCount: 0, created: 0, modified: 0 } });
  const olderCreatedNewerMod = makeSession("s-old-created", {
    config: { title: "Task 10" },
    summary: { messageCount: 3, created: 1000, modified: 5000 },
  });
  const newerCreatedOlderMod = makeSession("s-new-created", {
    config: { title: "Task 2" },
    summary: { messageCount: 1, created: 3000, modified: 3500 },
  });
  const missingCreated = makeSession("s-no-created", {
    config: { title: "alpha" },
    summary: { messageCount: 2, created: Number.NaN, modified: 4000 },
  });

  assert.equal(isFreshEmptySession(emptyOld), true);
  assert.equal(isFreshEmptySession(missingCreated), false);

  const list = [olderCreatedNewerMod, emptyOld, missingCreated, newerCreatedOlderMod, emptyNew];

  // Canonical sortSessionSummaries does NOT float empty sessions to the top
  assert.deepEqual(
    sortSessionSummaries(list).map((s) => s.sessionId),
    ["s-old-created", "s-no-created", "s-new-created", "empty-a", "empty-b"],
  );

  // Display sort: "updated" floats fresh empty sessions ordered by recentIds desc, then modified desc
  const recentIds = new Map([
    ["empty-a", 1],
    ["empty-b", 2],
  ]);
  assert.deepEqual(
    sortSessionsByMode(list, "updated", { recentIds }).map((s) => s.sessionId),
    ["empty-b", "empty-a", "s-old-created", "s-no-created", "s-new-created"],
  );

  // Display sort: "created" floats fresh empty sessions, then created (falling back to modified when created is 0/NaN) desc
  assert.deepEqual(
    sortSessionsByMode(list, "created", { recentIds }).map((s) => s.sessionId),
    ["empty-b", "empty-a", "s-no-created", "s-new-created", "s-old-created"],
  );

  // Display sort: "title" sorts alphabetically with numeric collation (alpha < Session empty-a < Session empty-b < Task 2 < Task 10)
  assert.deepEqual(
    sortSessionsByMode(list, "title", { recentIds }).map((s) => s.sessionId),
    ["s-no-created", "empty-a", "empty-b", "s-new-created", "s-old-created"],
  );
});

test("first-message created continuity in applySessionSummaryChange and missing-timestamp fallback in applyActiveSessionEventToSummary", () => {
  const fresh = makeSession("s-fresh", { summary: { messageCount: 0, firstMessage: "", created: 0, modified: 0 } });
  const afterFirst = applySessionSummaryChange([fresh], {
    sessionId: "s-fresh",
    reason: "message",
    messageDelta: 1,
    modified: 9000,
    firstMessage: "hello",
  });
  assert.equal(afterFirst.sessions[0].summary?.created, 9000);
  assert.equal(afterFirst.sessions[0].summary?.modified, 9000);

  // Subsequent message updates modified without overwriting created
  const afterSecond = applySessionSummaryChange(afterFirst.sessions, {
    sessionId: "s-fresh",
    reason: "message",
    messageDelta: 1,
    modified: 12000,
  });
  assert.equal(afterSecond.sessions[0].summary?.created, 9000);
  assert.equal(afterSecond.sessions[0].summary?.modified, 12000);

  // Active message_committed without msg.timestamp falls back to a valid timestamp > 0 (never drops to 0)
  const beforeNow = Date.now();
  const activeCommit = applyActiveSessionEventToSummary([fresh], "s-fresh", {
    type: "CUSTOM",
    name: "message_committed",
    value: {
      message: {
        role: "user",
        content: [{ type: "text", text: "hi without timestamp" }],
      },
    },
  });
  assert.equal(activeCommit.changed, true);
  assert.equal(activeCommit.sessions[0].summary?.messageCount, 1);
  assert.ok((activeCommit.sessions[0].summary?.modified ?? 0) >= beforeNow);
  assert.equal(activeCommit.sessions[0].summary?.created, activeCommit.sessions[0].summary?.modified);
});

test("buildStatusGroupedSessions enforces mutually exclusive priority order and omits empty buckets", () => {
  const sAttnStreaming = makeSession("attn-run", { runtime: { isStreaming: true, recovering: true } });
  const sRunUnread = makeSession("run-unread", { runtime: { isStreaming: true, recovering: false } });
  const sUnread = makeSession("unread-1", { runtime: { isStreaming: false, recovering: false } });
  const sActiveInUnreadSet = makeSession("active-1", { runtime: { isStreaming: false, recovering: false } });
  const sIdle = makeSession("idle-1", { runtime: { isStreaming: false, recovering: false } });

  const buckets = buildStatusGroupedSessions(
    [sIdle, sUnread, sRunUnread, sAttnStreaming, sActiveInUnreadSet],
    "active-1",
    new Set(["attn-run", "run-unread", "unread-1", "active-1"]),
  );
  assert.deepEqual(
    buckets.map((b) => ({ id: b.id, ids: b.sessions.map((s) => s.sessionId), hasActive: b.hasActive })),
    [
      { id: "attention", ids: ["attn-run"], hasActive: false },
      { id: "running", ids: ["run-unread"], hasActive: false },
      { id: "unread", ids: ["unread-1"], hasActive: false },
      { id: "idle", ids: ["idle-1", "active-1"], hasActive: true },
    ],
  );

  // Only idle sessions -> omits attention/running/unread buckets
  const idleOnly = buildStatusGroupedSessions([sIdle], null, new Set());
  assert.deepEqual(idleOnly.map((b) => b.id), ["idle"]);
});

test("flattenStepSessionIds mirrors viewPrefs sortBy, groupBy (groups/status/none), collapsedStatusBuckets, and recentIds", () => {
  const sRun = makeSession("s-run", {
    config: { title: "Zulu" },
    runtime: { isStreaming: true, recovering: false },
    summary: { messageCount: 2, created: 1000, modified: 2000 },
  });
  const sUnread = makeSession("s-unread", {
    config: { title: "Alpha" },
    summary: { messageCount: 1, created: 3000, modified: 3000 },
  });
  const sFresh = makeSession("s-fresh", {
    summary: { messageCount: 0, created: 0, modified: 0 },
  });
  const list = [sRun, sUnread, sFresh];
  const unreadIds = new Set(["s-unread"]);
  const recentIds = new Map([["s-fresh", 5]]);

  // groupBy = "none", sortBy = "title" -> Alpha, Session s-fresh, Zulu
  assert.deepEqual(
    flattenStepSessionIds(list, EMPTY_SESSION_GROUP_STORE, "s-run", {
      unreadIds,
      viewPrefs: { sortBy: "title", groupBy: "none" },
      recentIds,
    }),
    ["s-unread", "s-fresh", "s-run"],
  );

  // groupBy = "status", sortBy = "updated" with idle collapsed and active in running -> skips idle
  assert.deepEqual(
    flattenStepSessionIds(list, EMPTY_SESSION_GROUP_STORE, "s-run", {
      unreadIds,
      viewPrefs: { sortBy: "updated", groupBy: "status" },
      collapsedStatusBuckets: new Set(["idle"]),
      recentIds,
    }),
    ["s-run", "s-unread"],
  );

  // groupBy = "status" with idle collapsed BUT active is inside idle -> includes idle
  assert.deepEqual(
    flattenStepSessionIds(list, EMPTY_SESSION_GROUP_STORE, "s-fresh", {
      unreadIds,
      viewPrefs: { sortBy: "updated", groupBy: "status" },
      collapsedStatusBuckets: new Set(["idle"]),
      recentIds,
    }),
    ["s-run", "s-unread", "s-fresh"],
  );
});
